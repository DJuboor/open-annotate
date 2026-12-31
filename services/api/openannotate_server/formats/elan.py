"""ELAN: tiers of annotations on sound and video, in one .eaf file for each recording."""

import posixpath
import re
from collections import defaultdict
from collections.abc import Iterator
from urllib.parse import unquote
from xml.etree import ElementTree
from xml.etree.ElementTree import Element

from openannotate_server.formats.base import Format, ImportItem, Source, register
from openannotate_server.formats.speech import RECORDINGS, add_tier
from openannotate_server.labels import Kind

_Times = tuple[float, float]  # in milliseconds


def _read(source: Source) -> Iterator[ImportItem]:
    """Read each tier as a class, and what its annotations say as transcripts."""
    files = source.files(".eaf")
    if not files:
        raise ValueError("there is no .eaf file in it")
    for name in files:
        try:
            with source.open(name) as file:
                root = ElementTree.parse(file).getroot()  # noqa: S314
        except ElementTree.ParseError as exc:
            raise ValueError(f"{name} is not valid XML: {exc}") from exc
        if root.tag != "ANNOTATION_DOCUMENT":
            raise ValueError(f"{name} is not a file of ELAN")
        header = root.find("HEADER")
        unit = "milliseconds" if header is None else header.get("TIME_UNITS", "milliseconds")
        if unit != "milliseconds":
            raise ValueError(f"{name} counts time in {unit}. Only milliseconds can be read")
        medium = _medium(source, root)
        item = ImportItem(_recording(name, medium), [])
        try:
            # Where the recording starts, when several were put on one time line.
            origin = int(medium.get("TIME_ORIGIN") or 0) if medium is not None else 0
            times = _times(source, root)
        except (KeyError, ValueError) as exc:
            raise ValueError(f"{name} is not complete: {exc} is not there or no time") from exc
        for tier in root.iterfind("TIER"):
            class_name = tier.get("TIER_ID") or "tier"
            who = tier.get("PARTICIPANT") or ""
            if who.casefold() not in class_name.casefold():
                source.warn("Left out who speaks in {n tiers} whose name does not say it")
            rows = [
                ((start + origin) / 1000, (end + origin) / 1000, _said(annotation))
                for annotation in tier.iterfind("ANNOTATION/*")
                if (at := times.get(annotation.get("ANNOTATION_ID", "")))
                for start, end in [at]
            ]
            add_tier(item, source, class_name, rows)
        yield item


def _said(annotation: Element) -> str:
    return (annotation.findtext("ANNOTATION_VALUE") or "").strip()


def _medium(source: Source, root: Element) -> Element | None:
    """Return the recording that a file is about: of the kind that is wanted, or the first."""
    media = root.findall("HEADER/MEDIA_DESCRIPTOR")
    wanted = [m for m in media if (m.get("MIME_TYPE") or "").startswith(source.modality or "")]
    return next(iter([*wanted, *media]), None)


def _recording(name: str, medium: Element | None) -> str:
    """Return the path of the recording, seen from where the .eaf file is."""
    if medium is None:
        return name.rpartition(".")[0]
    near = unquote(medium.get("RELATIVE_MEDIA_URL") or "").replace("\\", "/")
    if not near or ":" in near or near.startswith("/"):  # where it was on somebody's computer
        address = unquote(near or medium.get("MEDIA_URL") or "").replace("\\", "/")
        near = address.rpartition("/")[2] or name.rpartition(".")[0]
    path = posixpath.normpath(posixpath.join(posixpath.dirname(name), near))
    return re.sub(r"^(\.\./)+", "", path)


def _times(source: Source, root: Element) -> dict[str, _Times]:
    """Return when each annotation is, by its id.

    Annotations without times of their own share those of the annotation that they belong to, and
    neighbors without a time between them share theirs, as ELAN shows them.
    """
    slots = {
        slot.attrib["TIME_SLOT_ID"]: int(value) if (value := slot.get("TIME_VALUE")) else None
        for slot in root.iterfind("TIME_ORDER/TIME_SLOT")
    }
    found: dict[str, _Times] = {}
    belonging: list[tuple[str, list[str]]] = []  # what the annotations of a tier belong to

    def share(ids: list[str], start: float, end: float) -> None:
        step = (end - start) / len(ids)
        for i, id_ in enumerate(ids):
            found[id_] = (start + i * step, start + (i + 1) * step)
            if len(ids) > 1:
                source.warn("Gave {n annotations} without a time an equal share, as ELAN shows it")

    count = 0
    for tier in root.iterfind("TIER"):
        waiting: list[str] = []
        start: float | None = None
        for annotation in tier.iterfind("ANNOTATION/ALIGNABLE_ANNOTATION"):
            count += 1
            first, last = (slots[annotation.attrib[f"TIME_SLOT_REF{n}"]] for n in (1, 2))
            if first is not None:
                waiting, start = [], first
            waiting.append(annotation.attrib["ANNOTATION_ID"])
            if last is not None and start is not None:
                share(waiting, start, last)
                waiting, start = [], None
        parts: dict[str, list[str]] = defaultdict(list)
        for annotation in tier.iterfind("ANNOTATION/REF_ANNOTATION"):
            count += 1
            parts[annotation.attrib["ANNOTATION_REF"]].append(annotation.attrib["ANNOTATION_ID"])
        belonging += parts.items()
    while ready := [(whole, ids) for whole, ids in belonging if whole in found]:
        belonging = [(whole, ids) for whole, ids in belonging if whole not in found]
        for whole, ids in ready:
            share(ids, *found[whole])
    for _ in range(count - len(found)):
        source.warn("Left out {n annotations} whose time is not in the file")
    return found


register(
    Format(
        id="elan",
        name="ELAN",
        description="The .eaf file of each recording. Each tier becomes a class.",
        modalities=RECORDINGS,
        kinds=frozenset({Kind.SEGMENT}),
        reader=_read,
    )
)
