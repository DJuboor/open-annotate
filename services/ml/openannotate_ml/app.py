"""The model server: what it can do, and which model answers which request."""

import io
import logging
import re
from collections.abc import Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from itertools import chain
from pathlib import Path
from typing import Any

import numpy as np
import torch
import transformers
from fastapi import FastAPI, HTTPException
from PIL import Image

from openannotate_ml import alike, media, pages, shapes, speech
from openannotate_ml.detect import Detector, Found, objects_in
from openannotate_ml.embed import Embedder
from openannotate_ml.entities import NameFinder, Wanted, parts_of
from openannotate_ml.files import Files, open_image
from openannotate_ml.first_start import Downloads, card
from openannotate_ml.hear import AnimalListener, Listener
from openannotate_ml.layout import Layout
from openannotate_ml.ocr import Line, Reader, Word
from openannotate_ml.phrases import SentenceReader, is_sentence
from openannotate_ml.protocol import (
    Capability,
    ClassHint,
    EmbedRequest,
    EmbedResponse,
    Finding,
    Findings,
    ItemRef,
    PredictedLabel,
    PredictRequest,
    PredictResponse,
    Prompt,
)
from openannotate_ml.reading import LocalReader, RemoteReader
from openannotate_ml.registry import models_in_use
from openannotate_ml.runtime import Runtime, is_run
from openannotate_ml.sam import ImageSegmenter, Size, VideoSegmenter
from openannotate_ml.serving import create_app, stop_if_nobody_waits
from openannotate_ml.settings import Settings
from openannotate_ml.shapes import Bitmap, Data
from openannotate_ml.tracks import TrackBuilder
from openannotate_ml.trained import LICENSE, ZIP, TrainedDetector, as_model
from openannotate_ml.trainings import Trainings
from openannotate_ml.transcribe import Transcriber
from openannotate_ml.verbatim import VerbatimTranscriber
from openannotate_ml.voices import TurnFinder, VoiceReader
from openannotate_ml.words import Stretch

transformers.logging.set_verbosity_error()
transformers.logging.disable_progress_bar()
log = logging.getLogger("openannotate_ml")
SHAPES = ("mask", "polygon", "bbox")
_LONGEST_TRACK = 1000  # frames per request
_LONG = ("transcribe", "ocr", "layout", "read")  # a recording or document can take many minutes
_HEARS = ("animals", "hear")  # the roles that find sounds by their names

# Which model does each task, and what the task takes and gives.
TASKS: dict[str, tuple[str, list[str], list[str]]] = {
    "segment": ("segment", ["image", "video"], list(SHAPES)),
    "track": ("segment", ["video"], list(SHAPES)),
    "detect": ("detect", ["image", "video"], ["bbox", "polygon", "mask"]),
    "embed": ("embed", ["image", "text"], []),
    "transcribe": ("transcribe", ["audio", "video"], ["segment"]),
    "layout": ("layout", ["document"], ["bbox"]),
    "read": ("read", ["document"], ["bbox", "table"]),
    "ocr": ("ocr", ["image", "document"], ["bbox", "polygon"]),
}


class ModelServer:
    """Answers the requests of protocol.py with the models of models.yaml."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._files = Files(settings.allowed_hosts)
        self._models = models_in_use(settings)
        self.runtime = Runtime(settings)
        self._card = card(self.runtime.device)
        self._downloads = Downloads(self._models.values(), settings)
        loaders = {
            "segment": ImageSegmenter,
            "track": VideoSegmenter,
            "detect": Detector,
            "embed": Embedder,
            "transcribe": Transcriber,
            "ocr": Reader,
            "layout": Layout,
            "read": LocalReader,
        }
        for task, loader in loaders.items():
            if model := self._models.get(TASKS[task][0]):
                self.runtime.register(
                    task,
                    model,
                    lambda folder, device, loader=loader: loader(self.runtime, folder, device),
                )
        there = settings.reader_url and RemoteReader(settings.reader_url)
        self._pages = pages.Pages(self.runtime, self._files, there or None)
        helpers = {
            "phrases": SentenceReader,
            "names": NameFinder,
            "verbatim": VerbatimTranscriber,
            "turns": lambda runtime, folder, _: TurnFinder(runtime, folder),
            "voices": lambda runtime, folder, _: VoiceReader(runtime, folder),
            "hear": Listener,
            "animals": AnimalListener,
        }
        for role, loader in helpers.items():
            if self._can_use(role):  # without one of them, the others do what they can
                self.runtime.register(
                    role,
                    self._models[role],
                    lambda folder, device, loader=loader: loader(self.runtime, folder, device),
                )
        can_train = "train" in self._models
        self.trainer = Trainer(settings, self.runtime, self._files) if can_train else None

    def capabilities(self) -> list[Capability]:
        """List what the server can do. Without internet, models that are missing do not count."""
        found = []
        can_outline = self._can_use("segment")
        for task, (role, modalities, kinds) in TASKS.items():
            if self._can_use(role):
                model = self._models[role]
                if task == "detect":
                    kinds = _kinds_of_found(can_outline)
                able = {"modalities": modalities, "kinds": kinds, "model": model.name}
                able["by_example"] = task == "detect"
                if task == "detect" and self._can_use("phrases"):
                    able["sentences"] = self._models["phrases"].name
                if task == "transcribe" and self._can_use("verbatim"):
                    able["model"] = f"{self._models['verbatim'].name}, {model.name}"
                interactive = self._is_interactive(task)
                found.append(
                    Capability(
                        task=task,
                        interactive=interactive,
                        license=model.license,
                        at_once=self._at_once(task),
                        **able,
                    )
                )
        for able in found:
            if able.task == "layout":
                able.classes = pages.CLASSES
        if reader := self._other_reader():
            found = [able for able in found if able.task != "read"] + [reader]
        found += self._can_hear()
        if self._can_use("names"):
            found.append(
                Capability(
                    task="detect",
                    modalities=["text", "chat"],
                    kinds=["span"],
                    interactive=self.runtime.is_quick("names", expected=True),
                    model=self._models["names"].name,
                    license=self._models["names"].license,
                    at_once=16,  # short texts are read together
                )
            )
        return found + (self.trainer.capabilities(can_outline) if self.trainer else [])

    def _other_reader(self) -> Capability | None:
        """Describe who reads blocks when it is not the model for that: another server, or OCR."""
        if self._settings.reader_url:
            kinds = TASKS["read"][2]
            about = {"model": "PaddleOCR-VL", "interactive": True, "license": "Apache-2.0"}
        elif self._can_use("ocr") and not self._can_use("read"):
            model = self._models["ocr"]
            kinds, quick = ["bbox"], self._is_interactive("ocr")
            about = {"model": model.name, "interactive": quick, "license": model.license}
        else:
            return None
        return Capability(task="read", modalities=TASKS["read"][1], kinds=kinds, at_once=2, **about)

    def _can_hear(self) -> list[Capability]:
        """Finding sounds is one thing, also with two models. Names of animals go to theirs."""
        models = [self._models[role] for role in _HEARS if self._can_use(role)]
        if not models:
            return []
        return [
            Capability(
                task="detect",
                modalities=["audio"],
                kinds=["segment"],
                model=" and ".join(model.name for model in models),
                license=", ".join(dict.fromkeys(model.license for model in models)),
                at_once=2,
            )
        ]

    def _can_use(self, role: str) -> bool:
        model = self._models.get(role)
        return bool(model) and (not self._settings.offline or model.is_installed(self._settings))

    def warn_about_missing_models(self) -> None:
        """Say in the log which models are chosen but not there and cannot be fetched."""
        for role, model in self._models.items():
            if self._settings.offline and not model.is_installed(self._settings):
                log.warning(
                    "%s is not in %s, so %s is off. Run `openannotate-ml download` where there "
                    "is internet access and copy the folder here.",
                    model.name,
                    self._settings.models_dir,
                    role,
                )

    def _is_interactive(self, task: str) -> bool:
        device = self.runtime.device.type
        if task == "transcribe":
            return False  # recordings are long, whatever the device
        if task == "track":
            # Per frame. The GPU of a Mac takes 0.6 seconds.
            return self.runtime.is_quick(task, expected=device == "cuda", within=0.25)
        light = task in ("segment", "embed", "ocr", "layout")
        return self.runtime.is_quick(task, expected=light or device != "cpu")

    def _at_once(self, task: str) -> int:
        """Return how many requests keep the device busy, with no more of them waiting."""
        if task in _LONG:
            return 2
        return 16 if self.runtime.device.type == "cuda" else 4

    def health(self) -> dict[str, Any]:
        """Say where the models run, which of them are in memory, and what is still downloaded."""
        return {
            "device": self.runtime.device.type,
            "card": self._card,
            "loaded": self.runtime.loaded(),
            "memory_mb": self.runtime.memory_mb(),
            "downloading": self._downloads.state(),
        }

    def predict(self, request: PredictRequest) -> PredictResponse:
        """Answer POST /predict."""
        is_run.set(request.is_run)
        answer = {
            "segment": self._segment,
            "track": self._track,
            "detect": self._detect,
            "transcribe": self._transcribe,
            "ocr": self._ocr,
            "layout": self._pages.layout,
            "read": self._pages.read,
        }.get(request.task)
        if answer is None:
            raise HTTPException(422, "Vectors come from POST /embed.")
        if request.task == "detect" and request.item.modality in ("text", "chat"):
            answer = self._find_names
        return answer(request)

    # --- Images and videos ---------------------------------------------------------------

    def _segment(self, request: PredictRequest) -> PredictResponse:
        label, kind = what_to_return(request.classes, SHAPES)
        item, frame = request.item, request.prompt.frame
        key = f"{item.id} {frame or 0}"
        with self.runtime.use("segment") as model:
            look = model.remembered(key) or model.look_at(key, self._picture(item, frame))
            size = (item.height or look.size[0], item.width or look.size[1])
            bitmap, score = model.mask_at(look, request.prompt, size)
        return PredictResponse(labels=labels_of(label, kind, bitmap, score))

    def _detect(self, request: PredictRequest) -> PredictResponse:
        if request.item.modality == "audio":
            return self._hear(request)
        if request.model:
            return self._detect_as_trained(request, request.model)
        classes = request.classes or [ClassHint(id="", name=request.prompt.text or "")]
        names = [c.name for c in classes]  # the description is an instruction for people
        if not any(name.strip() for name in names):
            raise HTTPException(422, "Say what to look for: choose classes or write it down.")
        item, frame = request.item, request.prompt.frame
        image = self._picture(item, frame)
        size = (item.height or image.height, item.width or image.width)
        examples = [e.model_dump() for e in request.prompt.examples]
        if examples:
            scale = np.array([image.width / size[1], image.height / size[0]] * 2)
            corners = np.array([shapes.around_turned(e) for e in examples]) * scale
            with self.runtime.use("detect") as model:
                found = model.like(image, names[0], corners)
            found = [f for f in found if f.confidence >= request.min_confidence]
        else:
            found = self._look_for(f"{item.id} {frame or 0}", image, names, request.min_confidence)
        turned = next((e for e in reversed(examples) if e["r"]), None)
        answers = [(one, None) for one in found]
        return self._labels_in(item, frame, image, size, classes, answers, turned)

    def _look_for(
        self, key: str, image: Image.Image, names: Sequence[str], least: float
    ) -> list[Found]:
        """Return what has one of these names, or is described by one that is a sentence."""
        can_read = self._can_use("phrases")
        sentences = {i: name for i, name in enumerate(names) if can_read and is_sentence(name)}
        found = []
        others = ["" if i in sentences else name for i, name in enumerate(names)]
        if any(name.strip() for name in others):
            with self.runtime.use("detect") as model:
                found = model(image, others, least)
        if not sentences:
            return found
        with self.runtime.use("phrases") as model:
            places = list(sentences)
            by = self._models["phrases"].name
            for one in model(key, image, list(sentences.values()), least):
                found.append(Found(places[one.name], one.box, one.confidence, by))
        x, y, w, h = torch.tensor([one.box for one in found]).reshape(-1, 4).T
        corners = torch.stack([x, y, x + w, y + h], 1)
        sure = torch.tensor([one.confidence for one in found])
        keep = objects_in(corners, sure, torch.tensor([one.name for one in found]))
        return [found[i] for i in keep.tolist()]

    def _detect_as_trained(self, request: PredictRequest, id_: str) -> PredictResponse:
        """Find what a trained model knows, under the ids of the classes that were asked for."""
        if self.trainer is None:
            raise HTTPException(422, "This server has no trained models.")
        about = self.trainer.model(id_)
        ids = {c.id: c for c in request.classes}
        names = {c.name.casefold(): c for c in request.classes}
        # Classes can have been made again in another project, with other ids.
        wanted = [ids.get(c.id) or names.get(c.name.casefold()) for c in about.classes]
        if not request.classes:
            wanted = list(about.classes)
        item, frame = request.item, request.prompt.frame
        image = self._picture(item, frame)
        size = (item.height or image.height, item.width or image.width)
        found = self.trainer.look(id_, image, request.min_confidence, size)
        known = [(one, bitmap) for one, bitmap in found if wanted[one.name]]
        return self._labels_in(item, frame, image, size, wanted, known)

    def _labels_in(
        self,
        item: ItemRef,
        frame: int | None,
        image: Image.Image,
        size: Size,
        classes: Sequence[ClassHint | None],
        answers: Sequence[tuple[Found, Bitmap | None]],
        turned: Data | None = None,
    ) -> PredictResponse:
        """Make labels of what was found. Where a class takes outlines, SAM draws missing ones.

        Boxes get outlines too when the example was a box that is turned, to be turned like them.
        """
        found = [one for one, _ in answers]
        can_outline = self._can_use("segment")
        kinds = []
        for one, bitmap in answers:
            offered = _kinds_of_found(can_outline or bitmap is not None)
            kinds.append(what_to_return([classes[one.name]], offered)[1])
        drawn = {i: b for i, (_, b) in enumerate(answers) if b is not None and kinds[i] != "bbox"}
        outlined = [
            i for i, kind in enumerate(kinds) if (kind != "bbox" or turned) and i not in drawn
        ]
        if outlined and not can_outline:
            raise HTTPException(422, "Turned boxes need the segment model, which is not there.")
        labels: dict[int, list[PredictedLabel]] = {}
        outlines = self._outlines(f"{item.id} {frame or 0}", image, found, outlined, size)
        for i, bitmap in chain(drawn.items(), outlines):
            one = found[i]
            labels[i] = labels_of(
                classes[one.name].id, kinds[i], bitmap, one.confidence, turned_like=turned
            )
        for i, (one, kind) in enumerate(zip(found, kinds, strict=True)):
            x, y, w, h = one.box
            box = {"x": x * size[1], "y": y * size[0], "w": w * size[1], "h": h * size[0]}
            if i not in labels and min(box["w"], box["h"]) > 0:
                labels[i] = [_label(classes[one.name].id, kind, _rounded(box), one.confidence)]
            for label in labels.get(i, []):
                label.model = one.model
        return PredictResponse(labels=[label for i in sorted(labels) for label in labels[i]])

    def _outlines(
        self, key: str, image: Image.Image, found: list[Found], wanted: list[int], size: Size
    ) -> Iterator[tuple[int, Bitmap]]:
        """Return what is in each box, one after the other. Small things are seen from close up."""
        if not wanted:
            return
        height, width = size
        boxes = np.array([found[i].box for i in wanted]) * [width, height, width, height]
        boxes[:, 2:] += boxes[:, :2]
        across, down = image.width / width, image.height / height
        for (x0, y0, x1, y1), inside in alike.close_ups(boxes, (width, height)):
            is_whole = (x1 - x0, y1 - y0) == (width, height)
            part = (x0 * across, y0 * down, x1 * across, y1 * down)
            seen = image if is_whole else image.crop([round(edge) for edge in part])
            shares = (boxes[inside] - [x0, y0, x0, y0]) / [x1 - x0, y1 - y0, x1 - x0, y1 - y0]
            own = [(a, b, c - a, d - b) for a, b, c, d in shares.tolist()]
            own_key = key if is_whole else f"{key} {x0} {y0} {x1} {y1}"
            with self.runtime.use("segment") as segmenter:
                look = segmenter.look_at(own_key, seen)
                bitmaps = segmenter.masks_in(look, own, (y1 - y0, x1 - x0))
            for i, bitmap in zip(inside, bitmaps, strict=True):
                if not is_whole:
                    bitmap = np.pad(bitmap, ((y0, height - y1), (x0, width - x1)))
                yield wanted[i], bitmap

    def _track(self, request: PredictRequest) -> PredictResponse:
        label, kind = what_to_return(request.classes, SHAPES)
        item, prompt = request.item, request.prompt
        if prompt.frame is None or prompt.track_to is None:
            raise HTTPException(422, "Say in which frame the object is and where to follow it to.")
        step = 1 if prompt.track_to >= prompt.frame else -1
        if abs(prompt.track_to - prompt.frame) >= _LONGEST_TRACK:
            raise HTTPException(
                422,
                f"Follow an object over at most {_LONGEST_TRACK} frames at a time, here up to "
                f"frame {prompt.frame + step * (_LONGEST_TRACK - 1)}. Then continue from there.",
            )
        track = TrackBuilder(kind)
        sureness = []
        video = media.Video(self._files.path(item))
        count = abs(prompt.track_to - prompt.frame) + 1
        with self.runtime.use("track", parts=count) as model:
            tracker = None
            for i, image in enumerate(video.frames(prompt.frame, prompt.track_to)):
                if tracker is None:
                    size = (item.height or image.height, item.width or image.width)
                    tracker = model.start(prompt, size)
                bitmap, present = tracker.next(image)
                track.add(prompt.frame + i * step, bitmap)
                if bitmap.any():
                    sureness.append(present)
        data = track.build()
        if data is None:
            return PredictResponse()
        return PredictResponse(labels=[_label(label, kind, data, sum(sureness) / len(sureness))])

    def _picture(self, item: ItemRef, frame: int | None) -> Image.Image:
        """Return an image, or a frame of a video."""
        if item.modality != "video":
            return self._files.image(item)
        return media.Video(self._files.path(item)).frame(frame or 0)

    # --- Sound and text ------------------------------------------------------------------

    def _transcribe(self, request: PredictRequest) -> PredictResponse:
        label, _ = what_to_return(request.classes, ["segment"])
        if sum(not c.kinds or "segment" in c.kinds for c in request.classes) > 1:
            label = ""  # which of them speaks, the sound does not say
        start, end = _part_of(request.prompt)
        path = self._files.path(request.item)
        said = speech.said_in(self.runtime, path, start, end, request.prompt.text)
        said = [s for s in said if s.confidence >= request.min_confidence]
        labels = [_label(label, "segment", _as_segment(one, start), one.confidence) for one in said]
        return PredictResponse(labels=labels, text=" ".join(s.text for s in said))

    def _hear(self, request: PredictRequest) -> PredictResponse:
        """Find sounds. Animals that their model knows are its work, and the rest of the other."""
        prompt = request.prompt
        classes = request.classes or [ClassHint(id="", name=prompt.text or "")]
        waiting = [c for c in classes if c.name.strip()]
        if not waiting:
            raise HTTPException(422, "Say what to look for: choose classes or write it down.")
        start, end = _part_of(prompt)
        path = self._files.path(request.item)
        labels = []
        for role in filter(self._can_use, _HEARS):
            with self.runtime.use(role) as model:
                own = [c for c in waiting if model.knows(c.name)]
                waiting = [c for c in waiting if c not in own]
                sound = media.sound(path, start, end, rate=model.rate)
                names = [c.name for c in own]
                for one in model(sound, names, request.min_confidence) if own else []:
                    place = {"start_ms": start + one.start_ms, "end_ms": start + one.end_ms}
                    labels.append(_label(own[one.name].id, "segment", place, one.confidence))
        if len(waiting) == len(classes):
            raise HTTPException(
                422,
                f"{self._models['animals'].name} knows animals by their names, and none of these "
                "is one. For other sounds, set OA_ML_HEAR on the model server.",
            )
        return PredictResponse(labels=sorted(labels, key=lambda label: label.data["start_ms"]))

    def _ocr(self, request: PredictRequest) -> PredictResponse:
        label, kind = what_to_return(request.classes, TASKS["ocr"][2])
        item = request.item
        labels, texts = [], []

        def read(image: Image.Image, scale: tuple[float, float], page: int | None) -> None:
            with self.runtime.use("ocr") as model:
                found = model.words(image) if request.prompt.words else model(image)
                lines = [li for li in found if li.confidence >= request.min_confidence]
            for line in lines:
                if isinstance(line, Word):
                    labels.append(_word(label, line, scale, page))
                    continue
                data = _place(line, kind, scale)
                if data is not None:
                    data |= {} if page is None else {"page": page}
                    labels.append(_label(label, kind, data, line.confidence, text=line.text))
                    texts.append(line.text)

        if item.modality == "document":
            for page, image, scale in media.pages(self._files.path(item), request.prompt.page):
                stop_if_nobody_waits()
                read(image, (1 / scale, 1 / scale), page)
        else:
            image = self._files.image(item)
            across = (item.width or image.width) / image.width
            down = (item.height or image.height) / image.height
            read(image, (across, down), None)
        return PredictResponse(labels=labels, text="\n".join(texts))

    def _find_names(self, request: PredictRequest) -> PredictResponse:
        classes = [c for c in request.classes if c.name.strip()]
        if not classes:
            raise HTTPException(422, "Say what to look for: choose classes.")
        wanted = [Wanted(c.name.strip(), (c.description or "").strip()) for c in classes]
        parts = parts_of(request.item)
        with self.runtime.use("names") as model:
            found = model(list(parts.values()), wanted, request.min_confidence)
        labels = []
        for target, mentions in zip(parts, found, strict=True):
            for one in mentions:
                data = {"start": one.start, "end": one.end} | ({"target": target} if target else {})
                labels.append(_label(classes[one.name].id, "span", data, one.confidence))
        return PredictResponse(labels=labels)

    # --- Vectors -------------------------------------------------------------------------

    def embed(self, request: EmbedRequest) -> EmbedResponse:
        """Answer POST /embed. An image that cannot be read gives null and does not stop others."""
        is_run.set(len(request.images) > 1)  # nobody searches with more than one
        if "embed" not in self._models:
            raise HTTPException(422, "This server has no model for vectors.")
        with ThreadPoolExecutor(8) as threads:
            images = list(threads.map(self._image_or_none, request.images))
        good = [image for image in images if image is not None]
        with self.runtime.use("embed", parts=len(images) + len(request.texts) or 1) as model:
            vectors = iter(model.images(good))
            texts = model.texts(request.texts)
        return EmbedResponse(
            model=self._models["embed"].name,
            images=[None if image is None else next(vectors) for image in images],
            texts=texts,
        )

    def _image_or_none(self, url: str) -> Image.Image | None:
        try:
            return self._files.image_at(url, at_least=448)
        except HTTPException as error:
            log.warning("an image could not be read: %s", error.detail)
            return None


class Trainer(Trainings):
    """Makes models from labels, and has them answer."""

    def __init__(self, settings: Settings, runtime: Runtime, files: Files) -> None:
        super().__init__(settings, str(runtime.device))
        self._runtime, self._files = runtime, files

    def capabilities(self, can_outline: bool) -> list[Capability]:
        """List the trained models. Some draw outlines, and SAM can do it for the others."""
        return [
            Capability(
                task="detect",
                modalities=["image", "video"],
                kinds=_kinds_of_found(can_outline or about.outlines),
                interactive=self._is_quick(about.id),
                model=about.name,
                license=LICENSE,
                id=about.id,
                classes=about.classes,
            )
            for about in self.models()
        ]

    def look(
        self, id_: str, image: Image.Image, min_confidence: float, size: tuple[int, int]
    ) -> list[tuple[Found, Bitmap | None]]:
        """Return what a model finds, and the outlines it draws, for a height and width."""
        self._know(id_)
        with self._runtime.use(id_) as model:
            return model(image, min_confidence, size)

    def find(self, id_: str, picture: bytes, min_confidence: float | None) -> Findings:
        """Answer POST /models/{id}/find."""
        about = self.model(id_)
        image = open_image(io.BytesIO(picture))
        least = about.score.min_confidence if min_confidence is None else min_confidence
        across, down = image.size
        objects = []
        for one, bitmap in self.look(id_, image, least, (down, across)):
            x, y, w, h = one.box
            box = (x * across, y * down, w * across, h * down)
            outline = None if bitmap is None else shapes.to_polygon(bitmap)["rings"]
            objects.append(
                Finding(
                    name=about.classes[one.name].name,
                    confidence=round(one.confidence, 4),
                    box=tuple(round(v, 2) for v in box),
                    outline=outline,
                )
            )
        return Findings(width=across, height=down, objects=objects)

    def file(self, id_: str) -> tuple[Path, str]:
        """Return the ZIP of a model, and what to call it."""
        name = re.sub(r"[^\w-]+", "-", self.model(id_).name).strip("-") or "model"
        return self.folder(id_) / ZIP, f"{name}.zip"

    def delete(self, id_: str) -> None:
        """Remove a model from memory and from the disk."""
        super().delete(id_)
        self._runtime.forget(id_)

    def _know(self, id_: str) -> None:
        if not self._runtime.knows(id_):
            self._runtime.register(
                id_,
                as_model(id_, self.folder(id_)),
                lambda folder, device: TrainedDetector(self._runtime, folder, device),
            )

    def _is_quick(self, id_: str) -> bool:
        return not self._runtime.knows(id_) or self._runtime.is_quick(id_, expected=True)


# --- Labels ------------------------------------------------------------------------------


def _kinds_of_found(can_outline: bool) -> list[str]:
    """Return what labels of found objects can be. Finding gives boxes; outlines take a model."""
    return TASKS["detect"][2] if can_outline else ["bbox"]


def what_to_return(classes: Sequence[ClassHint], able: Sequence[str]) -> tuple[str, str]:
    """Return the class and the kind of the label: the first that the model can make.

    Without classes, or with classes that leave the kind open, it is the first kind in able.
    """
    if not classes:
        return "", able[0]
    for hint in classes:
        if not hint.kinds:
            return hint.id, able[0]
        for kind in hint.kinds:
            if kind in able:
                return hint.id, kind
    raise HTTPException(
        422, f"The model returns {' or '.join(able)}, and none of the classes takes that."
    )


def _as_segment(one: Stretch, start: int) -> Data:
    """Return what somebody says, with the time of each word, as the label contract has it."""
    words = [
        {
            "start_ms": start + word.start_ms,
            "end_ms": start + word.end_ms,
            "text": word.text.strip(),
            "confidence": round(word.confidence, 2),
        }
        for word in one.words
    ]
    data = {"start_ms": start + one.start_ms, "end_ms": start + one.end_ms, "text": one.text}
    return data | {"words": words} | ({} if one.voice is None else {"voice": one.voice + 1})


def _label(
    class_id: str, kind: str, data: Data, confidence: float, **attributes: Any
) -> PredictedLabel:
    confidence = round(min(max(confidence, 0.0), 1.0), 4)
    return PredictedLabel(
        class_id=class_id, kind=kind, data=data, attributes=attributes, confidence=confidence
    )


def labels_of(
    class_id: str,
    kind: str,
    bitmap: Bitmap,
    confidence: float,
    turned_like: Data | None = None,
) -> list[PredictedLabel]:
    """Return the label of a bitmap, or none when it is empty."""
    bitmap = shapes.clean(bitmap)
    if not bitmap.any():
        return []
    if turned_like and kind == "bbox":
        return [_label(class_id, kind, shapes.to_turned_box(bitmap, turned_like), confidence)]
    make = {"mask": shapes.to_mask, "polygon": shapes.to_polygon, "bbox": shapes.to_box}[kind]
    return [_label(class_id, kind, make(bitmap), confidence)]


def _part_of(prompt: Prompt) -> tuple[int, int | None]:
    """Return the start and the end of the part of a recording to listen to."""
    start = prompt.start_ms or 0
    if prompt.end_ms is not None and prompt.end_ms <= start:
        raise HTTPException(422, "The end of the time range must be after its start.")
    return start, prompt.end_ms


def _place(line: Line, kind: str, scale: tuple[float, float]) -> Data | None:
    """Return where a line of text is, as an outline or a box that is turned like the text."""
    corners = [(x * scale[0], y * scale[1]) for x, y in line.corners]
    if kind == "polygon":
        return {"rings": [[(round(x, 2), round(y, 2)) for x, y in corners]]}
    return shapes.box_of_text(corners)


def _word(
    class_id: str, word: Word, scale: tuple[float, float], page: int | None
) -> PredictedLabel:
    """Return a word with the upright box around it, and which way it reads: 1 is down, 3 is up."""
    corners = [(x * scale[0], y * scale[1]) for x, y in word.corners]
    xs, ys = zip(*corners, strict=True)
    box = {"x": min(xs), "y": min(ys), "w": max(xs) - min(xs), "h": max(ys) - min(ys)}
    (x0, y0), (x1, y1) = corners[0], corners[1]
    turn = round(np.arctan2(y1 - y0, x1 - x0) / (np.pi / 2)) % 4
    more = ({"joined": True} if word.is_joined else {}) | ({"turn": turn} if turn else {})
    data = _rounded(box) | ({} if page is None else {"page": page})
    return _label(class_id, "bbox", data, word.confidence, text=word.text, **more)


def _rounded(data: dict[str, float]) -> dict[str, float]:
    return {name: round(value, 2) for name, value in data.items()}


def build(settings: Settings | None = None) -> FastAPI:
    """Return the web app. This is what uvicorn starts."""
    settings = settings or Settings.from_env()
    server = ModelServer(settings)
    if server.runtime.device.type == "cpu":
        log.info("no GPU: running on %d CPU threads", torch.get_num_threads())
    server.warn_about_missing_models()
    app = create_app(
        server.capabilities,
        server.predict,
        server.embed,
        server.trainer,
        key=settings.key,
        health=server.health,
    )
    app.state.trainer = server.trainer
    return app
