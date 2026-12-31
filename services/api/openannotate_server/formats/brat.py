"""brat: a text in name.txt, and its labels in name.ann beside it.

Each line of name.ann is a label (T), an event (E), a relation (R or *), an attribute (A or M), a
link to a database (N) or a note (#). Places count the characters of name.txt.
"""

import re
import uuid
from collections.abc import Iterator
from itertools import pairwise
from pathlib import PurePosixPath

from openannotate_server.formats.base import (
    Format,
    ImportItem,
    ImportLabel,
    Source,
    register,
)
from openannotate_server.formats.span_files import ELSEWHERE, is_elsewhere
from openannotate_server.labels import Kind, Modality

_LABEL = re.compile(r"(T\S*)\t(\S+) (\d+ \d+(?:;\d+ \d+)*)(?:\t(.*))?")
_ABOUT = re.compile(r"(readme|licen[sc]e)", re.IGNORECASE)
_LEFT_OUT = {
    "E": "Left out {n events}. The words that name them stay as labels",
    "N": "Left out {n links} of labels to a database",
    "#": "Left out {n notes}",
}


def _read(source: Source) -> Iterator[ImportItem]:
    """Yield every text with its labels. Without its text, a file finds its item by its name."""
    labeled = {_stem(n): n for n in source.files(".ann")}
    if not labeled:
        raise ValueError("there is no file in it that ends with .ann")
    texts = {_stem(n): n for n in source.files(".txt") if not _ABOUT.match(PurePosixPath(n).name)}
    for name in source.files("annotation.conf"):
        source.classes |= dict.fromkeys(_classes_in(source.text(name)))
    for stem in sorted(labeled.keys() | texts.keys()):
        name = texts.get(stem)
        text = source.text(name) if name else None
        labels = _labels(source, labeled[stem], text) if stem in labeled else []
        is_unread = not labels and stem in labeled and "T" in source.text(labeled[stem])
        content = None if text is None else {"text": text}
        yield ImportItem(name or f"{stem}.txt", labels, content=content, is_unread=is_unread)


def _stem(name: str) -> str:
    return name.rpartition(".")[0]


def _classes_in(config: str) -> Iterator[str]:
    """Yield the names of the entities. Those with ! before them only group the ones below."""
    section = ""
    for line in config.splitlines():
        name = line.strip()
        if name.startswith("["):
            section = name
        elif section == "[entities]" and re.match(r"[\w-]*\w", name):
            yield name.split()[0]


def _labels(source: Source, name: str, text: str | None) -> list[ImportLabel]:
    """Return the labels in one file. Lines can speak of labels that come after them."""
    lines = [(n, x) for n, x in enumerate(source.text(name).split("\n"), 1) if x.strip()]
    labels: dict[str, ImportLabel] = {}
    links: list[ImportLabel] = []
    for n, line in lines:
        if not line.startswith("T"):
            continue
        found = _LABEL.fullmatch(line.rstrip("\r"))
        if found is None:
            raise ValueError(f"{name}, line {n} is not a label of brat: {line[:80]!r}")
        id_, class_name, places, said = found.groups()
        pieces = [tuple(map(int, p.split(" "))) for p in places.split(";")]
        start, end = min(a for a, _ in pieces), max(b for _, b in pieces)
        if text is not None:
            is_beyond = not all(a < b <= len(text) for a, b in pieces)
            if is_beyond or is_elsewhere(said, " ".join(text[a:b] for a, b in pieces)):
                source.warn(ELSEWHERE)
                continue
        if len(pieces) > 1:
            source.warn(
                "{n labels} had several pieces and became one, from the first piece to the last"
            )
        data = {"start": start, "end": end}
        labels[id_] = ImportLabel(class_name, Kind.SPAN, data, id=uuid.uuid4())

    def link(kind: str, a: str, b: str) -> None:
        if a not in labels or b not in labels:
            source.warn("Left out {n relations} of events, or of labels that were left out")
            return
        data = {"source": str(labels[a].id), "target": str(labels[b].id)}
        links.append(ImportLabel(kind, Kind.RELATION, data))

    for n, line in lines:
        fields = line.rstrip("\r").split("\t")
        said = fields[1].split() if len(fields) > 1 else []
        match line[0], said:
            case "T", _:
                pass
            case "R", [kind, a, b]:
                link(kind, a.rpartition(":")[2], b.rpartition(":")[2])
            case "*", [kind, *of]:
                for a, b in pairwise(of):
                    link(kind, a, b)
            case "A" | "M", [attribute, of, *value]:
                if of in labels:
                    labels[of].attributes[attribute] = " ".join(value) or True
                else:
                    source.warn(
                        "Left out {n attributes} of events, relations, or labels that were left out"
                    )
            case ("E" | "N" | "#") as kind, _:
                source.warn(_LEFT_OUT[kind])
            case _:
                raise ValueError(f"{name}, line {n} is not from brat: {line[:80]!r}")
    return [*labels.values(), *links]


register(
    Format(
        id="brat",
        name="brat",
        description="A folder or ZIP with a .txt and an .ann file for each text: labels with their "
        "attributes, and relations. annotation.conf adds classes that nothing is labeled with yet.",
        modalities=frozenset({Modality.TEXT}),
        kinds=frozenset({Kind.SPAN, Kind.RELATION}),
        reader=_read,
    )
)
