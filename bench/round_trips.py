# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = [
#   "openannotate-server", "jiwer", "nibabel", "pyannote.metrics", "pycocotools", "seqeval", "trackeval",
#   "wfdb>=7",
# ]
# [tool.uv.sources]
# openannotate-server = { path = "../services/api", editable = true }
# ///
"""Do the labels of public benchmarks come out as they went in?

Gets the labels of benchmarks, without their pictures and sounds, reads them as the import does, writes them as the
export does, and scores the result against the original with the tool that is used for that benchmark:

    uv run round_trips.py                       # all of them, about 350 MB
    uv run round_trips.py coco kabr             # some
    uv run round_trips.py --json result.json    # for the public site

Every benchmark has a license that allows this for companies as well. Files are kept in .cache.
"""

import argparse
import contextlib
import csv
import gzip
import hashlib
import io
import itertools
import json
import logging
import math
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.request
import uuid
import zipfile
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Mapping
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

import numpy as np
from openannotate_server.checks import SchemaChecker
from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportItem,
    ExportLabel,
    ImportItem,
    Record,
    Source,
    describe,
)
from openannotate_server.label_imports import Fitter, Problems, Target, with_new_classes
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.media.volumes import measure_volume
from openannotate_server.voxels import Origin

log = logging.getLogger("round_trips")
CACHE = Path(__file__).parent / ".cache"
HUB = "https://huggingface.co/datasets"
BENCHMARKS: dict[str, Callable[[], dict[str, str]]] = {}


def benchmark(run: Callable[[], dict[str, str]]) -> Callable[[], dict[str, str]]:
    """Make a function one of the benchmarks, under its own name."""
    BENCHMARKS[run.__name__] = run
    return run


# --- Files --------------------------------------------------------------------------------


class Remote(io.RawIOBase):
    """A file on the web that is read in parts, so that a ZIP of many gigabytes gives one small file."""

    def __init__(self, url: str) -> None:
        self.url, self.at = url, 0
        with urllib.request.urlopen(urllib.request.Request(url, method="HEAD")) as answer:
            self.size = int(answer.headers["Content-Length"])

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        self.at = offset + {io.SEEK_SET: 0, io.SEEK_CUR: self.at, io.SEEK_END: self.size}[whence]
        return self.at

    def readinto(self, buffer: Any) -> int:
        end = min(self.at + len(buffer), self.size)
        if end <= self.at:
            return 0
        part = urllib.request.Request(self.url, headers={"Range": f"bytes={self.at}-{end - 1}"})
        with urllib.request.urlopen(part) as answer:
            content = answer.read()
        buffer[: len(content)] = content
        self.at += len(content)
        return len(content)


def get(url: str, member: str = "") -> Path:
    """Return a file of the web, or one file from a ZIP there. What is here already is not loaded again."""
    path = CACHE / hashlib.sha256(f"{url} {member}".encode()).hexdigest()[:10] / Path(member or url).name
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        part = path.with_suffix(".part")
        with contextlib.ExitStack() as stack, part.open("wb") as target:
            if member:
                archive = stack.enter_context(zipfile.ZipFile(io.BufferedReader(Remote(url), 1 << 22)))
                source = stack.enter_context(archive.open(member))
            else:
                source = stack.enter_context(urllib.request.urlopen(url))
            shutil.copyfileobj(source, target, 1 << 20)
        part.rename(path)
    return path


# --- In and out ---------------------------------------------------------------------------


def through(
    format_id: str,
    path: Path,
    modality: Modality,
    *,
    to: str = "",
    kinds: set[Kind] | None = None,
    sizes: Mapping[str, tuple[int, int]] | None = None,
    series: Mapping[str, dict[str, Any]] | None = None,
    origins: Mapping[str, Origin] | None = None,
) -> Path:
    """Read a file as an import that adds the classes it finds does, write it as an export does, and unpack that.

    Args:
        format_id: What the file is, and what to write.
        path: The file with the original labels.
        modality: What the labels are for.
        to: What to write instead.
        kinds: Which shape to take, for files that have an object as a box and an outline.
        sizes: Width and height of the items, where the file does not say them.
        series: The channels and clocks of the items, when they are recordings over time.
        origins: Where the voxels of the items are, for medical images.
    """
    source = Source(path, path.name)
    source.modality = modality
    items = list(FORMATS[format_id].reader(source))
    for label in (label for item in items for label in item.labels if kinds):
        label.kind, label.data = next(s for s in [(label.kind, label.data), *label.also] if s[0] in kinds)
        label.also = []
    problems = Problems()
    first = Fitter(SchemaChecker(LabelSchema(classes=[])), {}, problems, is_suggestion=False)
    for item in items:
        first.look(item)
    schema = LabelSchema.model_validate(with_new_classes({"classes": []}, list(first.new_classes.values()), source))
    fitter = Fitter(SchemaChecker(schema), {}, problems, is_suggestion=False)

    def record(item: ImportItem) -> Record:
        width, height = item.size or (None, None)
        if sizes:
            width, height = sizes[item.key]
        origin, slices = (origins or {}).get(item.key), None
        if origin:
            width, height, slices = origin.width, origin.height, origin.slices
        about = {"width": width, "height": height, "frame_count": slices, "content": item.content}
        about |= {"series": (series or {}).get(item.key), "origin": origin}
        labels = fitter.fit(item, Target(uuid.uuid4(), item.key, modality=modality, **about))
        return Record(
            ExportItem(uuid.uuid4(), item.key, modality, "", **about),
            [ExportLabel(label.id, label.class_id, label.kind, label.data, label.attributes) for label in labels],
        )

    out = write(to or format_id, schema, map(record, items))
    for sentence in [*describe(source.warnings), *problems.sentences()]:
        log.info("   reading: %s", sentence)
    return out


def write(format_id: str, schema: LabelSchema, records: Iterable[Record]) -> Path:
    """Write records in a format, and return the folder with the unpacked files."""
    folder = Path(tempfile.mkdtemp())
    archive = Archive(folder / "export.zip")
    writer = FORMATS[format_id].writer(archive, ExportInfo("Benchmark", "Labels", "2026-01-01T00:00:00Z", schema, 1))
    for record in records:
        writer.add(record)
    writer.finish()
    archive.close()
    for sentence in describe(archive.warnings):
        log.info("   writing: %s", sentence)
    with zipfile.ZipFile(folder / "export.zip") as zipped:
        zipped.extractall(folder / "files")
    return folder / "files"


# --- Pictures and documents ----------------------------------------------------------------


def average_precision(truth: dict[str, Any], found: dict[str, Any], kind: str) -> float:
    """Return the AP of COCO, which is 1 when every object is found with the same shape and class."""
    from pycocotools.coco import COCO
    from pycocotools.cocoeval import COCOeval

    with contextlib.redirect_stdout(io.StringIO()):
        right, ours = COCO(), COCO()
        right.dataset, ours.dataset = json.loads(json.dumps(truth)), json.loads(json.dumps(found))
        right.createIndex()
        ours.createIndex()
        rows = [
            {"image_id": a["image_id"], "category_id": a["category_id"], "score": 1.0}
            | ({"bbox": a["bbox"]} if kind == "bbox" else {"segmentation": ours.annToRLE(a)})
            for a in ours.dataset["annotations"]
            if not a.get("iscrowd")
        ]
        scorer = COCOeval(right, right.loadRes(rows), kind)
        scorer.params.maxDets = [1, 100, 1000]
        scorer.evaluate()
        scorer.accumulate()
    precision = scorer.eval["precision"][:, :, :, 0, -1]
    return float(precision[precision > -1].mean())


def coco_both_ways(original: dict[str, Any], written: Path, kind: str) -> float:
    """Return the lower AP of two: ours against the original, and the other way, where a lost crowd costs."""
    ours = json.loads((written / "annotations/instances.json").read_text())
    images = {i["file_name"]: i["id"] for i in original["images"]}
    classes = {c["name"]: c["id"] for c in original["categories"]}
    image_of = {i["id"]: images[i["file_name"]] for i in ours["images"]}
    class_of = {c["id"]: classes[c["name"]] for c in ours["categories"]}
    size_of = {i["id"]: (i["width"], i["height"]) for i in ours["images"]}
    theirs = {i["id"]: (i["width"], i["height"]) for i in original["images"]}
    for a in ours["annotations"]:
        # Boxes on pages come in points, and the original has them in the pixels of a picture of the page.
        (w, h), (width, height) = size_of[a["image_id"]], theirs[image_of[a["image_id"]]]
        a["bbox"] = [v * s for v, s in zip(a["bbox"], [width / w, height / h] * 2, strict=True)]
        a["image_id"], a["category_id"] = image_of[a["image_id"]], class_of[a["category_id"]]
    ours["images"], ours["categories"] = original["images"], original["categories"]
    return min(average_precision(original, ours, kind), average_precision(ours, original, kind))


@benchmark
def coco() -> dict[str, str]:
    """COCO val2017, https://cocodataset.org, CC BY 4.0."""
    file = get(
        "http://images.cocodataset.org/annotations/annotations_trainval2017.zip", "annotations/instances_val2017.json"
    )
    original = json.loads(file.read_text())
    boxes = coco_both_ways(original, through("coco", file, Modality.IMAGE, kinds={Kind.BBOX}), "bbox")
    outlines = through("coco", file, Modality.IMAGE, kinds={Kind.POLYGON, Kind.MASK})
    score = min(boxes, coco_both_ways(original, outlines, "segm"))
    what = f"{len(original['annotations']):,} boxes and outlines on {len(original['images']):,} photos"
    return {"set": "COCO", "what": what, "format": "COCO JSON", "score": f"{score:.3f}", "measure": "AP"}


@benchmark
def doclaynet() -> dict[str, str]:
    """DocLayNet, test part, https://github.com/DS4SD/DocLayNet, CDLA-Permissive-1.0."""
    store = "https://codait-cos-dax.s3.us.cloud-object-storage.appdomain.cloud/dax-doclaynet/1.0.0"
    file = get(f"{store}/DocLayNet_core.zip", "COCO/test.json")
    original = json.loads(file.read_text())
    # Boxes on the page of a PDF file are stored in points. Here they come in the pixels of a square picture of the
    # page, and the file does not say how large the page was, so all of them count as US letter.
    sizes = {i["file_name"]: (612, 792) for i in original["images"]}
    score = coco_both_ways(original, through("coco", file, Modality.DOCUMENT, kinds={Kind.BBOX}, sizes=sizes), "bbox")
    # How much a slip costs that nobody sees: 0.7 points of room around everything.
    x, y = 0.7 * 1025 / 612, 0.7 * 1025 / 792
    wider = [
        a | {"bbox": [a["bbox"][0] - x, a["bbox"][1] - y, a["bbox"][2] + 2 * x, a["bbox"][3] + 2 * y]}
        for a in original["annotations"]
    ]
    log.info("   with 0.7 points of room: %.3f", average_precision(original, original | {"annotations": wider}, "bbox"))
    what = f"{len(original['annotations']):,} parts of {len(original['images']):,} pages"
    return {"set": "DocLayNet", "what": what, "format": "COCO JSON", "score": f"{score:.3f}", "measure": "mAP"}


# --- Text and chats ------------------------------------------------------------------------


@benchmark
def few_nerd() -> dict[str, str]:
    """Few-NERD, validation part, https://github.com/thunlp/Few-NERD, CC BY-SA 4.0."""
    import pyarrow.parquet as pq
    from seqeval.metrics import f1_score
    from seqeval.scheme import IOB2

    url = f"{HUB}/DFKI-SLT/few-nerd/resolve/refs%2Fconvert%2Fparquet/supervised/validation/0000.parquet"
    table = pq.read_table(get(url))
    names = json.loads(table.schema.metadata[b"huggingface"])["info"]["features"]["fine_ner_tags"]["feature"]["names"]
    # The file of the original has a word and its class in each line, without where a name begins.
    rows = [
        [(word, names[tag]) for word, tag in zip(row["tokens"], row["fine_ner_tags"], strict=True)]
        for row in table.to_pylist()
    ]
    file = Path(tempfile.mkdtemp()) / "dev.txt"
    file.write_text("\n".join("".join(f"{word}\t{name}\n" for word, name in row) for row in rows), "utf-8")
    truth = [
        [
            "O" if name == "O" else ("I-" if n and row[n - 1][1] == name else "B-") + name
            for n, (_, name) in enumerate(row)
        ]
        for row in rows
    ]
    written = (through("conll", file, Modality.TEXT) / "train.conll").read_text("utf-8")
    found: list[list[list[str]]] = [[]]
    for line in written.split("\n"):
        if not line:
            found.append([])
        elif not line.startswith("# id = "):
            found[-1].append(line.split("\t"))
    found = [sentence for sentence in found if sentence]
    if [[word for word, *_ in s] for s in found] != [[word for word, _ in row] for row in rows]:
        raise ValueError("The words are not the same")
    score = f1_score(truth, [[line[1] for line in s] for s in found], mode="strict", scheme=IOB2)
    count = sum(tag.startswith("B-") for tags in truth for tag in tags)
    what = f"{count:,} names in {len(rows):,} sentences"
    return {"set": "Few-NERD", "what": what, "format": "CoNLL", "score": f"{score:.3f}", "measure": "F1"}


@benchmark
def helpsteer3() -> dict[str, str]:
    """HelpSteer3, preferences, validation part, https://huggingface.co/datasets/nvidia/HelpSteer3, CC BY 4.0."""
    commit = "f6d145777bcbde96137596340fab89793acd1031"
    with gzip.open(get(f"{HUB}/nvidia/HelpSteer3/resolve/{commit}/preference/validation.jsonl.gz")) as lines:
        rows = [json.loads(line) for line in lines]
    schema = LabelSchema.model_validate(
        {"questions": [{"id": "better", "title": "Which is better?", "type": "preference"}]}
    )

    def record(n: int, row: dict[str, Any]) -> Record:
        responses = [{"id": side, "content": row[f"response{i}"]} for i, side in ((1, "a"), (2, "b"))]
        content = {"messages": row["context"], "responses": responses}
        answer = {"value": row["overall_preference"]}
        return Record(
            ExportItem(uuid.uuid4(), str(n), Modality.CHAT, "application/json", content=content),
            [ExportLabel(uuid.uuid4(), "better", Kind.ANSWER, answer)],
        )

    folder = write("trl_preference", schema, itertools.starmap(record, enumerate(rows)))
    found = {}
    for line in (folder / "jsonl/train.jsonl").read_text("utf-8").split("\n")[:-1]:
        pair = json.loads(line)
        found[int(pair["item_key"])] = pair
    decided = {n: row for n, row in enumerate(rows) if row["overall_preference"]}
    same = 0
    for n, row in decided.items():
        better, worse = (1, 2) if row["overall_preference"] < 0 else (2, 1)
        pair = found.get(n, defaultdict(lambda: [{}]))
        same += (
            [m["content"] for m in pair["prompt"]] == [m["content"] for m in row["context"]]
            and pair["chosen"][-1]["content"] == row[f"response{better}"]
            and pair["rejected"][-1]["content"] == row[f"response{worse}"]
        )
    what = f"{len(decided):,} comparisons of two answers"
    return {
        "set": "HelpSteer3",
        "what": what,
        "format": "TRL preference",
        "score": f"{math.floor(1000 * same / len(decided)) / 10:g}%",
        "measure": "the same",
    }


# --- Sound --------------------------------------------------------------------------------


@benchmark
def speakers() -> dict[str, str]:
    """AMI, by its setup for diarization, and VoxConverse: who speaks when. Both CC BY 4.0."""
    from pyannote.core import Annotation, Segment, Timeline
    from pyannote.metrics.diarization import DiarizationErrorRate

    def turns(text: str) -> dict[str, Annotation]:
        found: dict[str, Annotation] = defaultdict(Annotation)
        for n, line in enumerate(text.splitlines()):
            kind, name, _, start, length, _, _, speaker, *_ = line.split()
            if kind == "SPEAKER" and float(length) > 0:
                found[name][Segment(float(start), float(start) + float(length)), n] = speaker
        return found

    files = {}
    for url, wanted in (
        ("https://codeload.github.com/pyannote/AMI-diarization-setup/zip/refs/heads/main", "/only_words/rttms/"),
        ("https://codeload.github.com/joonson/voxconverse/zip/refs/heads/master", "/"),
    ):
        with zipfile.ZipFile(get(url)) as zipped:
            files |= {n: zipped.read(n) for n in zipped.namelist() if wanted in n and n.endswith(".rttm")}
    path = Path(tempfile.mkdtemp()) / "rttm.zip"
    with zipfile.ZipFile(path, "w") as zipped:
        for name, content in files.items():
            zipped.writestr(name, content)
    truth = turns("\n".join(content.decode().strip() for content in files.values()))
    ours = turns(
        "\n".join(
            p.read_text().strip() for p in through("rttm", path, Modality.AUDIO).rglob("*.rttm") if p.stat().st_size
        )
    )
    score = DiarizationErrorRate(collar=0.0, skip_overlap=False)
    for name, spoken in truth.items():
        score(spoken, ours.get(name, Annotation()), uem=Timeline([spoken.get_timeline().extent()]))
    what = f"Who speaks when in {len(truth)} recordings"
    return {
        "set": "AMI, VoxConverse",
        "what": what,
        "format": "RTTM",
        "score": f"{100 * abs(score):.1f}%",
        "measure": "DER",
    }


@benchmark
def fleurs() -> dict[str, str]:
    """FLEURS, transcripts of all languages, https://huggingface.co/datasets/google/fleurs, CC BY 4.0."""
    import jiwer

    with urllib.request.urlopen("https://huggingface.co/api/datasets/google/fleurs/tree/main/data") as answer:
        languages = sorted(Path(e["path"]).name for e in json.load(answer) if e["type"] == "directory")
    with ThreadPoolExecutor(8) as pool:
        files = list(pool.map(lambda name: get(f"{HUB}/google/fleurs/resolve/main/data/{name}/dev.tsv"), languages))
    texts = {}
    for language, file in zip(languages, files, strict=True):
        with file.open(encoding="utf-8", newline="") as lines:
            for _, name, written, *_ in csv.reader(lines, delimiter="\t", quoting=csv.QUOTE_NONE):
                texts[f"{language}/{name}"] = written.strip()
    schema = LabelSchema.model_validate(
        {
            "classes": [
                {
                    "id": "speech",
                    "name": "Speech",
                    "color": "#111111",
                    "kinds": ["segment"],
                    "attributes": [{"id": "text", "name": "Text", "type": "text"}],
                }
            ]
        }
    )

    def record(key: str, text: str) -> Record:
        label = ExportLabel(uuid.uuid4(), "speech", Kind.SEGMENT, {"start_ms": 0, "end_ms": 9000, "text": text})
        return Record(ExportItem(uuid.uuid4(), key, Modality.AUDIO, "audio/wav", duration_ms=9000), [label])

    worst = 0.0
    for format_id in ("webvtt", "srt", "textgrid", "nemo"):
        folder = write(format_id, schema, itertools.starmap(record, texts.items()))
        source = Source(folder.parent / "export.zip", "export.zip")
        read = {i.key: " ".join(x.data.get("text", "") for x in i.labels) for i in FORMATS[format_id].reader(source)}
        found = [next((read[k] for k in (key, key.removesuffix(".wav")) if k in read), "") for key in texts]
        wrong = sum(a != b for a, b in zip(texts.values(), found, strict=True))
        error = jiwer.wer(list(texts.values()), found)
        log.info("   %s: WER %.6f, %s texts are not the same to the letter", format_id, error, wrong)
        worst = max(worst, error)
    what = f"{len(texts):,} transcripts in {len(languages)} languages"
    return {
        "set": "FLEURS",
        "what": what,
        "format": "WebVTT, SRT, TextGrid and NeMo",
        "score": f"{100 * worst:.1f}%",
        "measure": "WER",
    }


@benchmark
def words() -> dict[str, str]:
    """AMI, each word of its meetings with its time and who says it, https://groups.inf.ed.ac.uk/ami, CC BY 4.0."""
    manual = get("https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip")
    lines = []
    with zipfile.ZipFile(manual) as zipped:
        for name in sorted(n for n in zipped.namelist() if n.endswith(".words.xml")):
            meeting, person, *_ = Path(name).name.split(".")
            spoken: list[tuple[float, float, str]] = []
            for word in ElementTree.fromstring(zipped.read(name)).iter("w"):
                if word.get("punc") and spoken:
                    spoken[-1] = (*spoken[-1][:2], spoken[-1][2] + (word.text or ""))
                elif word.text and float(word.get("endtime", 0)) > float(word.get("starttime", 0)):
                    spoken.append((float(word.attrib["starttime"]), float(word.attrib["endtime"]), word.text))
            lines += [
                f"{meeting} 1 {start:.3f} {end - start:.3f} {text.replace(' ', '_')} NA lex Person_{person}"
                for start, end, text in spoken
            ]
    path = Path(tempfile.mkdtemp()) / "words.ctm"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    truth, worst = Counter(lines), 1.0
    for format_id in ("ctm", "textgrid", "whisper"):
        folder = through("ctm", path, Modality.AUDIO, to=format_id)
        if format_id != "ctm":
            folder = through(format_id, folder.parent / "export.zip", Modality.AUDIO, to="ctm")
        ours = Counter("\n".join(p.read_text(encoding="utf-8").strip() for p in folder.rglob("*.ctm")).splitlines())
        same = (truth & ours).total() / max(len(lines), ours.total())
        log.info("   %s: %s of %s words are the same", format_id, (truth & ours).total(), len(lines))
        worst = min(worst, same)
    return {
        "set": "AMI",
        "what": f"The time of {len(lines):,} words in {len({line.split()[0] for line in lines})} meetings",
        "format": "CTM, TextGrid and the JSON of Whisper",
        "score": f"{math.floor(1000 * worst) / 10:g}%",
        "measure": "the same",
    }


# --- Things that move, and 3D ---------------------------------------------------------------


@benchmark
def kabr() -> dict[str, str]:
    """KABR, first day of flights, https://huggingface.co/datasets/imageomics/KABR-mini-scene-raw-videos, CC0."""
    files = f"{HUB}/imageomics/KABR-mini-scene-raw-videos/resolve/main"
    root = Path(tempfile.mkdtemp())
    animals = boxes = 0
    sizes = {}
    for name in ("DJI_0488", "DJI_0977", "DJI_0978", "DJI_0979", "DJI_0980"):
        tree = ElementTree.parse(get(f"{files}/11_01_23-{name}/metadata/{name}_tracks.xml"))
        lines = []
        for number, track in enumerate(tree.iter("track"), 1):
            animals += 1
            for box in (b for b in track.iter("box") if b.get("outside") != "1"):
                x0, y0, x1, y1 = (float(box.get(k, 0)) for k in ("xtl", "ytl", "xbr", "ybr"))
                if x1 > x0 and y1 > y0:
                    place = f"{x0 + 1:g},{y0 + 1:g},{x1 - x0:g},{y1 - y0:g}"
                    lines.append(f"{int(box.get('frame', 0)) + 1},{number},{place},1,1,1\n")
        boxes += len(lines)
        width, height = (int(tree.findtext(f".//original_size/{side}") or 0) for side in ("width", "height"))
        sizes[name] = (width, height)
        folder = root / "gt/mot_challenge/MOT17-train" / name
        (folder / "gt").mkdir(parents=True)
        (folder / "gt/gt.txt").write_text("".join(lines))
        (folder / "seqinfo.ini").write_text(
            f"[Sequence]\nname={name}\nimDir=img1\nframeRate=30\nseqLength={tree.findtext('.//size')}\n"
            f"imWidth={width}\nimHeight={height}\nimExt=.jpg\n"
        )
    packed = Path(shutil.make_archive(str(root / "mot"), "zip", root / "gt/mot_challenge/MOT17-train"))
    ours = through("mot", packed, Modality.VIDEO)
    (root / "gt/mot_challenge/seqmaps").mkdir()
    (root / "gt/mot_challenge/seqmaps/MOT17-train.txt").write_text("name\n" + "\n".join(sizes) + "\n")
    results = root / "trackers/MOT17-train/ours/data"
    results.mkdir(parents=True)
    for name in sizes:
        rows = [line.split(",")[:6] for line in next(ours.rglob(f"{name}/gt/gt.txt")).read_text().split()]
        (results / f"{name}.txt").write_text("".join(",".join([*row, "1", "-1", "-1", "-1"]) + "\n" for row in rows))
    score = tracking_score(root)
    what = f"{animals} animals in the videos of a drone, {boxes:,} boxes"
    return {"set": "KABR", "what": what, "format": "MOT Challenge", "score": f"{score:.4g}", "measure": "HOTA"}


def tracking_score(root: Path) -> float:
    """Return the HOTA of the results in a folder, as TrackEval expects it."""
    import trackeval

    quiet = ("PRINT_CONFIG", "PRINT_RESULTS", "TIME_PROGRESS", "OUTPUT_SUMMARY", "OUTPUT_DETAILED", "PLOT_CURVES")
    files = trackeval.datasets.MotChallenge2DBox(
        {
            "GT_FOLDER": str(root / "gt/mot_challenge"),
            "TRACKERS_FOLDER": str(root / "trackers"),
            "TRACKERS_TO_EVAL": ["ours"],
            "BENCHMARK": "MOT17",
            "SPLIT_TO_EVAL": "train",
            "PRINT_CONFIG": False,
        }
    )
    evaluator = trackeval.Evaluator(dict.fromkeys(quiet, False) | {"BREAK_ON_ERROR": True})
    with contextlib.redirect_stdout(io.StringIO()):
        results, _ = evaluator.evaluate([files], [trackeval.metrics.HOTA()])
    return 100 * float(np.mean(results["MotChallenge2DBox"]["ours"]["COMBINED_SEQ"]["pedestrian"]["HOTA"]["HOTA"]))


@benchmark
def mitdb() -> dict[str, str]:
    """MIT-BIH Arrhythmia Database, 48 ECGs of half an hour, https://physionet.org/content/mitdb/1.0.0/, ODC-BY 1.0."""
    import wfdb

    files = "https://physionet.org/files/mitdb/1.0.0"
    names = get(f"{files}/RECORDS").read_text().split()
    with ThreadPoolExecutor(2) as pool:
        headers = list(pool.map(lambda name: get(f"{files}/{name}.hea"), names))
        notes = list(pool.map(lambda name: get(f"{files}/{name}.atr"), names))
    packed = Path(tempfile.mkdtemp()) / "mitdb.zip"
    recordings = {}
    with zipfile.ZipFile(packed, "w") as archive:
        for name, header, file in zip(names, headers, notes, strict=True):
            archive.write(file, f"{name}.atr")
            head = wfdb.rdheader(str(header.with_suffix("")))
            recordings[name] = {
                "axis": {"kind": "time", "name": "Time", "unit": "s", "ms": 1000, "start": 0},
                "channels": [{"name": channel, "unit": "mV", "clock": 0} for channel in head.sig_name],
                "clocks": [{"count": head.sig_len, "step": 1000 / head.fs, "gap": None}],
                "length": 1000 * head.sig_len / head.fs,
                "reversed": False,
            }
    ours = through("wfdb", packed, Modality.SERIES, series=recordings)
    beats = same = added = 0
    kinds = wfdb.io.annotation
    marks = {kind.symbol for kind in kinds.ann_labels if kinds.is_qrs[kind.label_store]}
    for name, file in zip(names, notes, strict=True):
        was, now = (wfdb.read_annotations(f) for f in (file, ours / f"{name}.atr"))
        truth, found = ({(s, m) for s, m in zip(a.sample, a.symbol, strict=True) if m in marks} for a in (was, now))
        beats += len(truth)
        same += len(truth & found)
        added += len(found - truth)
    log.info("   %d of %d beats at the same sample with the same kind, %d added", same, beats, added)
    what = f"{beats:,} beats in {len(names)} ECGs of half an hour"
    score = f"{math.floor(10_000 * same / (beats + added)) / 100:g}%"
    return {"set": "MIT-BIH Arrhythmia", "what": what, "format": "WFDB", "score": score, "measure": "the same"}


@benchmark
def boreas() -> dict[str, str]:
    """Boreas-Objects-V1, cuboids in 50 scans, https://www.boreas.utias.utoronto.ca, CC BY 4.0."""
    store = "https://boreas.s3.amazonaws.com"
    prefix = "boreas-objects-v1/labels_tracking/"
    names: list[str] = []
    more = ""
    while True:
        with urllib.request.urlopen(f"{store}/?list-type=2&prefix={prefix}{more}") as answer:
            page = answer.read().decode()
        names += re.findall(r"<Key>([^<]+\.txt)</Key>", page)
        token = re.search(r"<NextContinuationToken>([^<]+)<", page)
        if not token:
            break
        more = f"&continuation-token={urllib.request.quote(token[1], safe='')}"
    with ThreadPoolExecutor(8) as pool:
        files = list(pool.map(lambda name: get(f"{store}/{name}"), names[:: len(names) // 50][:50]))
    truth = {}
    for file in files:
        rows = [line.split() for line in file.read_text().splitlines()]
        # Boreas counts a turn from y toward x, and we from x toward y.
        truth[file.stem] = [
            (kind, *map(float, values[:6]), -math.degrees(float(values[6]))) for _, kind, *values in rows
        ]
    kinds = sorted({row[0] for rows in truth.values() for row in rows})
    schema = LabelSchema.model_validate(
        {"classes": [{"id": k.lower(), "name": k, "color": "#111111", "kinds": ["cuboid"]} for k in kinds]}
    )

    def record(key: str, rows: list[Any]) -> Record:
        labels = [
            ExportLabel(
                uuid.uuid4(),
                kind.lower(),
                Kind.CUBOID,
                {"center": [x, y, z], "size": [length, width, height], "rotation": [0, 0, yaw]},
            )
            for kind, length, width, height, x, y, z, yaw in rows
        ]
        return Record(ExportItem(uuid.uuid4(), f"{key}.bin", Modality.POINTCLOUD, ""), labels)

    folder = write("kitti", schema, itertools.starmap(record, truth.items()))
    source = Source(folder.parent / "export.zip", "export.zip")
    source.modality = Modality.POINTCLOUD
    found = {item.key: item.labels for item in FORMATS["kitti"].reader(source)}
    far = turned = 0.0
    for key, rows in truth.items():
        for (kind, _, _, _, x, y, z, yaw), label in zip(rows, found[key], strict=True):
            if label.class_name != kind:
                raise ValueError(f"A {kind} came back as {label.class_name}")
            far = max(far, math.dist((x, y, z), label.data["center"]))
            turned = max(turned, abs(math.remainder(yaw - label.data["rotation"][2], 360)))
    log.info("   the farthest center is off by %.4f mm, the largest turn by %.5f degrees", 1000 * far, turned)
    what = f"{sum(map(len, truth.values())):,} vehicles, cyclists and pedestrians in 3D"
    # Rounded up, so that it is never better than measured.
    score = f"{math.ceil(100_000 * far) / 100:g} mm"
    return {"set": "Boreas", "what": what, "format": "KITTI", "score": score, "measure": "off, at most"}


@benchmark
def hippocampus() -> dict[str, str]:
    """Task 4 of the Medical Segmentation Decathlon, 260 MR scans, http://medicaldecathlon.com, CC BY-SA 4.0."""
    import nibabel

    files = Path(tempfile.mkdtemp())
    with tarfile.open(get("https://msd-for-monai.s3-us-west-2.amazonaws.com/Task04_Hippocampus.tar")) as archive:
        archive.extractall(files, filter="data")
    root = files / "Task04_Hippocampus"
    scans = [p for p in sorted((root / "imagesTr").glob("*.nii.gz")) if not p.name.startswith(".")]
    origins = {}
    for scan in scans:
        folder = Path(tempfile.mkdtemp())
        origin = measure_volume(scan, folder).files["origin_key"].read_text()
        origins[f"labelsTr/{scan.name.removesuffix('.nii.gz')}"] = Origin.model_validate_json(origin)
        shutil.rmtree(folder)
    given = files / "labels.zip"
    with zipfile.ZipFile(given, "w") as zipped:
        zipped.write(root / "dataset.json", "dataset.json")
        for scan in scans:
            zipped.write(root / "labelsTr" / scan.name, f"labelsTr/{scan.name}")
    written = through("nifti", given, Modality.VOLUME, origins=origins) / "labelsTr"
    worst, moved, voxels = 1.0, 0.0, 0
    for scan in scans:
        truth = nibabel.load(root / "labelsTr" / scan.name)
        ours = nibabel.load(written / f"labelsTr_{scan.name}")
        a, b = np.asarray(truth.dataobj), np.asarray(ours.dataobj)
        worst = min(worst, *(2 * ((a == n) & (b == n)).sum() / ((a == n).sum() + (b == n).sum()) for n in (1, 2)))
        moved = max(moved, float(np.abs(truth.affine - ours.affine).max()))
        voxels += int((a > 0).sum())
    log.info("   the lowest Dice of a scan is %.6f, the largest difference of an affine %.6f", worst, moved)
    what = f"{2 * len(scans)} parts of the brain in {len(scans)} MR scans, {voxels:,} voxels"
    score = f"{math.floor(1000 * worst) / 1000:.3f}"  # of the worst scan, and rounded down
    return {"set": "Medical Segmentation Decathlon", "what": what, "format": "NIfTI", "score": score, "measure": "Dice"}


def main() -> None:
    """Run the benchmarks that were asked for."""
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    parser.add_argument("names", nargs="*", metavar="name", help=f"some of {', '.join(BENCHMARKS)}")
    parser.add_argument("--json", type=Path, help="write the results here as well")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(message)s", stream=sys.stdout)
    CACHE.mkdir(exist_ok=True)
    results = []
    for name in args.names or BENCHMARKS:
        with tempfile.TemporaryDirectory(dir=CACHE) as tempfile.tempdir:
            row = BENCHMARKS[name]()
        results.append(row)
        log.info("%s: %s, as %s: %s %s", row["set"], row["what"], row["format"], row["score"], row["measure"])
    if args.json:
        args.json.write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    main()
