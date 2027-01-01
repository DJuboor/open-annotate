"""ELAN: tiers of annotations on sound and video, in one .eaf file for each recording.

A tier that lies in another becomes a class that does, see ObjectClass.within. ELAN has five kinds:

    Top level             a class
    Time subdivision      a class that fills the one it lies in
    Included in           a class that lies in another with gaps
    Symbolic subdivision  like a time subdivision, whose times nobody has said. Each part of a
                          sentence gets an equal share of it, and a class in which all have such
                          shares is written as one of these again
    Symbolic association  a text about each annotation of another tier, such as a translation,
                          which becomes an attribute. One that has tiers below it, as the
                          transcript of a numbered sentence has, is a class that fills the other

Whose voice a tier is becomes the heading of its class when a file has several. Lists of allowed
values are the options of an attribute, which has the name of the class when they are what the
annotations of the class say.
"""

import posixpath
import re
from collections import Counter, defaultdict
from collections.abc import Collection, Iterator, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from itertools import count, islice, pairwise
from pathlib import PurePosixPath
from typing import Any, Self
from urllib.parse import quote, unquote
from xml.etree import ElementTree
from xml.etree.ElementTree import Element, SubElement

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.names import AttributeNames, tier_names
from openannotate_server.formats.speech import (
    RECORDINGS,
    WORDS,
    _Segments,
    add_below,
    add_segment,
    texts_about,
    with_length,
)
from openannotate_server.labels import Attribute, Kind, LabelSchema, ObjectClass
from openannotate_server.tiers import in_order, shared_out

_Times = tuple[float, float]  # in milliseconds
_SUBDIVISION, _INCLUDED = "Time_Subdivision", "Included_In"
_SYMBOLIC, _ASSOCIATION = "Symbolic_Subdivision", "Symbolic_Association"
_WITHOUT_TIMES = (_SYMBOLIC, _ASSOCIATION)
_MOST_LETTERS = 200  # of a value to choose from. Longer ones are texts
# What the metadata of a recording that came with such a file says about its tiers, by their names:
# the type of each, its constraint, what it lies in and whose voice it is. Each recording of a
# corpus can have other tiers, and the classes are the same for all.
_ABOUT = "elan"


@dataclass
class _Tier:
    """A tier of a file, with the place that it has among the others."""

    name: str
    element: Element
    upper: str | None
    constraint: str | None
    allowed: list[str]
    type_: str
    has_tiers: bool = False  # below it

    @property
    def is_attribute(self) -> bool:
        return self.upper is not None and self.constraint == _ASSOCIATION and not self.has_tiers


def _tiers(root: Element) -> dict[str, _Tier]:
    """Return the tiers of a file by name, in its order."""
    types = {t.get("LINGUISTIC_TYPE_ID"): t for t in root.iterfind("LINGUISTIC_TYPE")}
    lists = {
        v.get("CV_ID"): [
            text
            for entry in v
            if entry.tag in ("CV_ENTRY", "CV_ENTRY_ML")
            if (text := (entry.findtext("CVE_VALUE") or entry.text or "").strip())
        ]
        for v in root.iterfind("CONTROLLED_VOCABULARY")
    }
    found: dict[str, _Tier] = {}
    for element in root.iterfind("TIER"):
        kind = types.get(element.get("LINGUISTIC_TYPE_REF"))
        about = {} if kind is None else kind.attrib
        allowed = lists.get(about.get("CONTROLLED_VOCABULARY_REF"), [])
        if any(len(value) > _MOST_LETTERS for value in allowed):
            allowed = []
        name = element.get("TIER_ID") or "tier"
        upper = element.get("PARENT_REF")
        type_ = about.get("LINGUISTIC_TYPE_ID", "")
        found[name] = _Tier(name, element, upper, about.get("CONSTRAINTS"), allowed, type_)
    for tier in found.values():
        above, seen = found.get(tier.upper or ""), {tier.name}
        while above is not None and above.name not in seen:
            seen.add(above.name)
            above = found.get(above.upper or "")
        if above is not None or tier.upper not in found:
            tier.upper = None
        else:
            found[tier.upper].has_tiers = True
    return found


def _read(source: Source) -> Iterator[ImportItem]:
    """Read what the annotations of each tier say, and which tier lies in which."""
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
        tiers = _tiers(root)
        _learn(source, tiers)
        made: dict[str, dict[str, ImportLabel]] = {}  # by tier and the id of the annotation
        for tier in tiers.values():
            if not tier.is_attribute and not _is_words(tier, tiers):
                own = _labels_of(item, source, tier, _class_of(tier.name, tiers), times, origin)
                made[tier.name] = own
        for tier in tiers.values():
            if tier.is_attribute and tier.upper in made:
                _add_values(tier, _title(tier, tiers), made[tier.upper])
            elif _is_words(tier, tiers) and tier.upper in made:
                _add_words(tier, made[tier.upper], times, origin)
        item.metadata[_ABOUT] = {
            t.name: {
                "type": t.type_,
                "constraint": t.constraint,
                "in": t.upper,
                "who": t.element.get("PARTICIPANT"),
                "place": place,
            }
            for place, t in enumerate(tiers.values())
        }
        yield item


def _learn(source: Source, tiers: dict[str, _Tier]) -> None:
    """Note what the tiers say about classes, whether something is labeled with them or not."""
    for tier in tiers.values():
        if _is_words(tier, tiers):
            continue
        if tier.is_attribute:
            assert tier.upper
            known = source.fields[_class_of(tier.upper, tiers)]
            title = _title(tier, tiers)
            known[title] = list(dict.fromkeys([*known.get(title, []), *tier.allowed]))
            continue
        name = _class_of(tier.name, tiers)
        source.classes.setdefault(name)
        if tier.allowed:
            known = source.fields[name]
            known[name] = list(dict.fromkeys([*known.get(name, []), *tier.allowed]))
        who = tier.element.get("PARTICIPANT") or ""
        if source.parents.setdefault(name, who) != who:
            source.parents[name] = ""  # the recordings say it, as other ones have others
        upper = _class_of(tier.upper, tiers) if tier.upper else ""
        fills = tier.constraint != _INCLUDED
        before, filled = source.layers.setdefault(name, (upper, fills))
        if before != upper:
            source.warn("{n tiers} lie in another one than in an earlier file, so now in none")
            before = ""
        source.layers[name] = (before, filled and fills)


def _class_of(tier: str, tiers: dict[str, _Tier]) -> str:
    """Return the class of a tier. A second one holds what overlaps, as _Elan writes it."""
    base = re.sub(r" \(\d+\)$", "", tier)
    return base if base in tiers else tier


def _title(tier: _Tier, tiers: dict[str, _Tier]) -> str:
    """Return the name of an attribute. Several classes can have the same one, and tiers cannot."""
    assert tier.upper
    return _class_of(tier.name, tiers).removesuffix(f"@{_class_of(tier.upper, tiers)}")


def _is_words(tier: _Tier, tiers: dict[str, _Tier]) -> bool:
    """Return whether a tier says when the words of another are said, as _Elan writes it."""
    return tier.upper in tiers and tier.name == f"{tier.upper} - {WORDS}" and not tier.has_tiers


def _labels_of(
    item: ImportItem,
    source: Source,
    tier: _Tier,
    name: str,
    times: dict[str, _Times],
    origin: int,
) -> dict[str, ImportLabel]:
    """Add what a tier says as labels of a class, and return them by the ids in the file."""
    made = {}
    for annotation in tier.element.iterfind("ANNOTATION/*"):
        id_, said = annotation.get("ANNOTATION_ID", ""), _said(annotation)
        if id_ not in times:
            continue
        start, end = ((ms + origin) / 1000 for ms in times[id_])
        before = len(item.labels)
        if tier.allowed:
            values = {name: said} if said else {}
            add_segment(item, source, name, start, end, attributes=values)
        else:
            add_segment(item, source, name, start, end, said)
        if len(item.labels) > before:
            made[id_] = item.labels[-1]
    return made


def _add_values(tier: _Tier, title: str, made: dict[str, ImportLabel]) -> None:
    """Add what a tier says about each annotation of another as an attribute."""
    for annotation in tier.element.iterfind("ANNOTATION/*"):
        label, said = made.get(annotation.get("ANNOTATION_REF", "")), _said(annotation)
        if label is not None and said:
            before = label.attributes.get(title)
            label.attributes[title] = f"{before} {said}" if before else said


def _add_words(
    tier: _Tier, made: dict[str, ImportLabel], times: dict[str, _Times], origin: int
) -> None:
    """Add when each word of an annotation is said."""
    rows = [
        ((start + origin) / 1000, (end + origin) / 1000, _said(annotation))
        for annotation in tier.element.iterfind("ANNOTATION/*")
        if (at := times.get(annotation.get("ANNOTATION_ID", "")))
        for start, end in [at]
    ]
    add_below(list(made.values()), WORDS, rows)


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


# --- Writing -----------------------------------------------------------------------------


@dataclass(frozen=True)
class _Before:
    """What the file that a recording came with says about a tier."""

    type_: str = ""
    constraint: str | None = None
    upper: str | None = None
    who: str = ""
    place: int | None = None

    @classmethod
    def of(cls, said: Any, who: str = "") -> Self:
        """Read it from the metadata, which people can change. who is the heading of its class."""
        said = said if isinstance(said, dict) else {}
        constraint = said.get("constraint")
        return cls(
            str(said.get("type") or ""),
            constraint if constraint in _CONSTRAINTS else None,
            said.get("in"),
            str(said.get("who") or who),
            place if isinstance(place := said.get("place"), int) else None,
        )


@dataclass
class _Row:
    """A tier that is being written."""

    name: str
    owner: ObjectClass
    upper: "_Row | None" = None
    labels: list[ExportLabel] = field(default_factory=list)
    constraint: str | None = None

    @property
    def suffix(self) -> str:
        """What tells it from the first tier of its class, " (2)"."""
        found = re.search(r" \(\d+\)$", self.name)
        return found[0] if found else ""

    def has_room(self, start: int) -> bool:
        return not self.labels or self.labels[-1].data["end_ms"] <= start


class _Elan(_Segments):
    """Writes a tier for each class, below the one that it lies in, and one for each attribute.

    ELAN allows no overlap in a tier, and nothing in a lower one that lies outside of the upper one.
    Such labels go to another tier of their class, "Words (2)", so that none is missing.
    """

    has_attributes = True
    has_moments = True

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        super().__init__(archive, info)
        self._tier_names = tier_names(info.schema)
        self._attribute_names = AttributeNames(info.schema)
        self._layers = [c for c, _ in info.schema.layers]
        self._whose = {c.id: _voice(c, info.schema) for c in self._layers}
        try:
            self._date = datetime.fromisoformat(info.created_at)
        except ValueError:
            self._date = datetime.now(UTC)

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        path, kind = self._path(record, "eaf"), record.item.media_type
        kind = "audio/x-wav" if kind == "audio/wav" else kind  # as ELAN calls it
        said = record.item.metadata.get(_ABOUT)
        before = said if isinstance(said, dict) else {}
        voices = {self._tier_names[c]: who for c, who in self._whose.items() if who}
        known = {name: _Before.of(before.get(name), who) for name, who in voices.items()}
        known = {name: _Before.of(about) for name, about in before.items()} | known
        rows = self._rows(segments, known)
        if before:  # other recordings may have tiers that this one never had
            rows = _wanted(rows, {n for n in before if known[n].constraint != _ASSOCIATION})
        document = _Document(self._attribute_names, self._date, known, only_known=bool(before))
        self._archive.write(path, document.write(_near(path, record), kind, rows))

    def _rows(self, segments: list[ExportLabel], known: dict[str, _Before]) -> list[_Row]:
        by_class: dict[str, list[ExportLabel]] = defaultdict(list)
        classes = {c.id for c in self._layers}
        for segment in in_order(self._with_length(segments)):
            if segment.class_id in classes:
                by_class[segment.class_id].append(segment)
            else:
                self._archive.leave_out("Left out {n segments} without a class")
        made: dict[str, list[_Row]] = {}
        for c in self._layers:
            made[c.id] = self._rows_of(c, by_class[c.id], made.get(c.within or "", []))
        rows = [row for own in made.values() for row in own]
        for c in reversed(self._layers):  # from the lowest, which decide about those above
            for row in made[c.id]:
                can_be = _constraints(row, [r for r in rows if r.upper is row])
                was = known[row.name].constraint if row.name in known else None
                row.constraint = was if was in can_be else can_be[0]
                if was in _WITHOUT_TIMES and row.constraint not in _WITHOUT_TIMES:
                    self._archive.warn(
                        "Gave {n tiers} times of their own. ELAN had equal shares there, and "
                        "somebody moved an edge"
                    )
        for row in rows:  # from the highest: below one without times, an empty one has none either
            if row.upper and row.upper.constraint in _WITHOUT_TIMES and not row.labels:
                row.constraint = _SYMBOLIC
        return rows

    def _rows_of(self, c: ObjectClass, labels: list[ExportLabel], uppers: list[_Row]) -> list[_Row]:
        """Share the labels of a class out among as many tiers as they need."""
        name = self._tier_names[c.id]

        def another(upper: _Row | None) -> _Row:
            title = name if not rows else f"{name} ({len(rows) + 1})"
            rows.append(_Row(title, c, upper))
            return rows[-1]

        rows: list[_Row] = []
        free: list[_Row] = []
        for upper in uppers:
            held, labels = shared_out(upper.labels, in_order(labels))
            own = another(upper) if any(held) or not rows else None
            for one in (x for some in held for x in some):
                assert own
                # What overlaps inside of its upper one has no place in a tier that lies in it.
                (own.labels if own.has_room(one.data["start_ms"]) else labels).append(one)
        for one in in_order(labels):
            row = next((r for r in free if r.has_room(one.data["start_ms"])), None)
            if row is None:
                if uppers:
                    self._archive.warn(
                        "Put {n segments} that lie in no other, or overlap, in tiers of their own"
                    )
                row = another(None)
                free.append(row)
            row.labels.append(one)
        return rows or [another(None)]

    def _with_length(self, segments: list[ExportLabel]) -> Iterator[ExportLabel]:
        """Give moments the shortest length, as ELAN has none. Reading it takes this away again."""
        for segment in segments:
            start, end = segment.data["start_ms"], segment.data["end_ms"]
            if start == end:
                self._archive.warn("Made {n moments} 1 ms long, because ELAN has none without one")
                segment = replace(segment, data=segment.data | {"end_ms": end + 1})
            yield segment


def _voice(c: ObjectClass, schema: LabelSchema) -> str:
    """Return whose voice a class is for: the heading of it or of what it lies in, or nobody's.

    A heading over classes that only tell speakers apart is not a person. Those classes are.
    """
    by_id = {x.id: x for x in schema.classes}
    while c.parent is None and c.within is not None:
        c = by_id[c.within]
    heading = by_id.get(c.parent or "")
    if heading is None or heading.kinds:
        return ""
    return c.name if heading.interchangeable else heading.name


def _wanted(rows: list[_Row], before: Collection[str]) -> list[_Row]:
    """Return the tiers that hold something or were in the file before, and those above them.

    What one recording has as texts about a tier can be a tier with others below it in the next.
    """
    wanted = {r.name for r in rows if r.labels or r.name in before}
    for row in reversed(rows):
        if row.name in wanted and row.upper:
            wanted.add(row.upper.name)
    return [r for r in rows if r.name in wanted]


def _constraints(row: _Row, below: Sequence[_Row]) -> list[str | None]:
    """Return the kinds of tier this can be with such annotations, the one that says most first.

    ELAN wants a subdivision to be without gaps. One whose parts all have equal shares has times
    that nobody chose, so it is a symbolic one, unless something below it has times of its own.
    """
    if row.upper is None:
        return [None]
    held, _ = shared_out(row.upper.labels, row.labels)
    shares = [(u, own) for u, own in zip(row.upper.labels, held, strict=True) if own]
    if not all(_fills(upper, own) for upper, own in shares):
        return [_INCLUDED]
    has_times = any(r.labels and r.constraint not in _WITHOUT_TIMES for r in below)
    found: list[str | None]
    if has_times or any("words" in x.data for x in row.labels):
        found = [_SUBDIVISION]
    elif all(len(own) == 1 for _, own in shares):
        found = [_SUBDIVISION, _SYMBOLIC, _ASSOCIATION]
        if any(r.labels for r in below):  # they have no times, so this should have none either
            found.reverse()
    elif all(_is_even(upper, own) for upper, own in shares):
        found = [_SYMBOLIC, _SUBDIVISION]
    else:
        found = [_SUBDIVISION]
    return [*found, _INCLUDED] if row.owner.fills else [_INCLUDED, *found]


def _fills(upper: ExportLabel, own: Sequence[ExportLabel]) -> bool:
    edges = [(x.data["start_ms"], x.data["end_ms"]) for x in own]
    ends = [upper.data["start_ms"], *(end for _, end in edges)]
    starts = [*(start for start, _ in edges), upper.data["end_ms"]]
    return ends == starts


def _is_even(upper: ExportLabel, own: Sequence[ExportLabel]) -> bool:
    start, end = upper.data["start_ms"], upper.data["end_ms"]
    share = (end - start) / len(own)
    return all(abs(x.data["start_ms"] - start - n * share) <= 1 for n, x in enumerate(own))


_CONSTRAINTS = {
    _SUBDIVISION: "Time subdivision of parent annotation's time interval, no time gaps allowed "
    "within this interval",
    _SYMBOLIC: "Symbolic subdivision of a parent annotation. Annotations refering to the same "
    "parent are ordered",
    _ASSOCIATION: "1-1 association with a parent annotation",
    _INCLUDED: "Time alignable annotations within the parent annotation's time interval, gaps are "
    "allowed",
}
_ANY_LANGUAGE = {
    "LANG_DEF": "http://cdb.iso.org/lg/CDB-00130975-001",
    "LANG_ID": "und",
    "LANG_LABEL": "undetermined (und)",
}
_NOT_IN_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


class _Document:
    """One .eaf file, with its parts in the order in which ELAN wants them."""

    def __init__(
        self,
        names: AttributeNames,
        date: datetime,
        known: dict[str, _Before],
        *,
        only_known: bool,
    ) -> None:
        """Only_known leaves out tiers of attributes that are empty and were not there before."""
        self._names, self._date = names, date
        self._known, self._only_known = known, only_known
        self._slots: list[tuple[int, bool]] = []  # the time of each, and whether something begins
        # The annotations of a tier: the id, and the slots where it begins and ends.
        self._made: dict[str, list[tuple[str, int, int]]] = {}
        self._types: dict[str, tuple[str | None, str | None]] = {}
        self._lists: dict[tuple[str, ...], str] = {}  # of allowed values, by what they are
        self._tiers: list[Element] = []
        self._count = 0

    def write(self, near: str, kind: str, rows: Sequence[_Row]) -> bytes:
        """Return the file of a recording, which lies near it and is of this kind."""
        about = [(row, a) for row in rows for a in self._attributes_of(row)]
        taken = Counter(f"{a.name}{row.suffix}" for row, a in about) + Counter(r.name for r in rows)
        for row in rows:
            self._add_row(row, taken)
        root = Element(
            "ANNOTATION_DOCUMENT",
            {
                "AUTHOR": "",
                "DATE": self._date.isoformat(timespec="seconds"),
                "FORMAT": "3.0",
                "VERSION": "3.0",
                "xmlns:xsi": "http://www.w3.org/2001/XMLSchema-instance",
                "xsi:noNamespaceSchemaLocation": "http://www.mpi.nl/tools/elan/EAFv3.0.xsd",
            },
        )
        header = SubElement(root, "HEADER", MEDIA_FILE="", TIME_UNITS="milliseconds")
        address = {"MEDIA_URL": near, "RELATIVE_MEDIA_URL": near, "MIME_TYPE": kind}
        SubElement(header, "MEDIA_DESCRIPTOR", address)
        SubElement(header, "PROPERTY", NAME="lastUsedAnnotationId").text = str(self._count)
        self._add_times(SubElement(root, "TIME_ORDER"))
        root.extend(self._in_order())
        self._add_types(root)
        ElementTree.indent(root, "    ")
        return ElementTree.tostring(root, encoding="UTF-8", xml_declaration=True)

    def _in_order(self) -> list[Element]:
        """Return the tiers as they came. A new one follows the one that is before it here."""
        places: list[int] = []
        for tier in self._tiers:
            before = self._known.get(tier.attrib["TIER_ID"])
            is_new = before is None or before.place is None
            places.append(places[-1] if is_new and places else 0 if is_new else before.place)
        by_place = sorted(zip(places, self._tiers, strict=True), key=lambda pair: pair[0])
        return [tier for _, tier in by_place]

    def _attributes_of(self, row: _Row) -> Iterator[Attribute]:
        """Yield what gets a tier of its own about the annotations of another.

        In a recording that came with tiers, an empty one is only there when it was before.
        """
        for a in row.owner.attributes:
            before = self._known.get(f"{a.name}{row.suffix}")
            was_there = before and (before.constraint, before.upper) == (_ASSOCIATION, row.name)
            is_said = any(x.attributes.get(a.id) not in (None, "", False, []) for x in row.labels)
            if not _is_itself(a, row.owner) and (is_said or was_there or not self._only_known):
                yield a

    def _add_row(self, row: _Row, taken: Counter[str]) -> None:
        """Add a tier and those that say something about its annotations."""
        c = row.owner
        first = row.name.removesuffix(row.suffix)
        who = next((k.who for n in (row.name, first) if (k := self._known.get(n)) and k.who), "")
        itself = next((a for a in c.attributes if _is_itself(a, c)), None)
        said = [dict(texts_about(self._names, x)) for x in row.labels]
        texts = [
            own.get(c.name, "") if itself else x.data.get("text") or ""
            for x, own in zip(row.labels, said, strict=True)
        ]
        upper = row.upper.name if row.upper else None
        tier = self._tier(row.name, upper, row.constraint, itself, who)
        self._made[row.name] = made = self._timed(row)
        for (id_, start, end), text in zip(made, texts, strict=True):
            times = {"TIME_SLOT_REF1": f"{start}", "TIME_SLOT_REF2": f"{end}"}
            _annotation(tier, "ALIGNABLE_ANNOTATION", {"ANNOTATION_ID": id_} | times, text)
        if row.constraint in _WITHOUT_TIMES:
            self._refer(tier, row)
        if any("words" in x.data for x in row.labels):
            self._add_words(row, who)
        for a in self._attributes_of(row):
            title = f"{a.name}{row.suffix}"
            title = title if taken[title] == 1 else f"{a.name}@{first}{row.suffix}"
            voice = self._known[title].who if title in self._known else who
            tier = self._tier(title, row.name, _ASSOCIATION, a, voice)
            for (whole, *_), own in zip(made, said, strict=True):
                if text := own.get(a.name):
                    about = {"ANNOTATION_ID": self._id(), "ANNOTATION_REF": whole}
                    _annotation(tier, "REF_ANNOTATION", about, text)

    def _tier(
        self, name: str, upper: str | None, constraint: str | None, of: Attribute | None, who: str
    ) -> Element:
        """Add a tier. Of is the attribute whose options its annotations can have."""
        names = tuple(o.name for o in of.options) if of else ()
        listed = None
        if of and names:
            if names not in self._lists:
                is_taken = of.name in self._lists.values()
                self._lists[names] = f"{of.name} {len(self._lists)}" if is_taken else of.name
            listed = self._lists[names]
        kind = constraint.replace("_", " ") if constraint else "Top level"
        type_ = f"{kind} ({listed})" if listed else kind
        before = self._known.get(name, _Before())
        if before.type_ and before.constraint == constraint:
            type_ = before.type_
        while self._types.setdefault(type_, (constraint, listed)) != (constraint, listed):
            type_ = f"{type_} 2"
        about = {"LINGUISTIC_TYPE_REF": type_, "TIER_ID": name}
        about |= {"PARENT_REF": upper} if upper else {}
        tier = Element("TIER", about | ({"PARTICIPANT": who} if who else {}))
        self._tiers.append(tier)
        return tier

    def _id(self) -> str:
        self._count += 1
        return f"a{self._count}"

    def _slot(self, ms: int, *, begins: bool) -> int:
        self._slots.append((ms, begins))
        return len(self._slots) - 1

    def _timed(self, row: _Row) -> list[tuple[str, int, int]]:
        """Return the id and the two slots of each annotation of a tier.

        Those of a subdivision are shared: with the one before, and with what they lie in.
        """
        held: list[tuple[int, int]] = []
        if row.upper and row.constraint == _SUBDIVISION:
            parts, _ = shared_out(row.upper.labels, row.labels)
            for (_, start, end), own in zip(self._made[row.upper.name], parts, strict=True):
                inner = [self._slot(x.data["end_ms"], begins=False) for x in own[:-1]]
                edges = [start, *inner, end]
                held += pairwise(edges) if own else []
        elif row.constraint not in _WITHOUT_TIMES:
            held = [
                (
                    self._slot(x.data["start_ms"], begins=True),
                    self._slot(x.data["end_ms"], begins=False),
                )
                for x in row.labels
            ]
        else:
            held = [(0, 0)] * len(row.labels)
        return [(self._id(), *slots) for slots in held]

    def _refer(self, tier: Element, row: _Row) -> None:
        """Turn the annotations of a tier into parts of others, which have no times."""
        assert row.upper
        parts, _ = shared_out(row.upper.labels, row.labels)
        annotations = tier.iterfind("ANNOTATION/*")
        for (whole, *_), own in zip(self._made[row.upper.name], parts, strict=True):
            before = None
            for one in islice(annotations, len(own)):
                one.tag = "REF_ANNOTATION"
                del one.attrib["TIME_SLOT_REF1"], one.attrib["TIME_SLOT_REF2"]
                one.set("ANNOTATION_REF", whole)
                if before:
                    one.set("PREVIOUS_ANNOTATION", before)
                before = one.attrib["ANNOTATION_ID"]

    def _add_words(self, row: _Row, who: str) -> None:
        """Add a tier that says when the words of each annotation are said."""
        tier = self._tier(f"{row.name} - {WORDS}", row.name, _INCLUDED, None, who)
        for label in row.labels:
            for start, end, text in with_length(label.data.get("words") or []):
                times = {
                    "TIME_SLOT_REF1": f"{self._slot(start, begins=True)}",
                    "TIME_SLOT_REF2": f"{self._slot(end, begins=False)}",
                }
                about = {"ANNOTATION_ID": self._id()} | times
                _annotation(tier, "ALIGNABLE_ANNOTATION", about, text)

    def _add_times(self, order: Element) -> None:
        """Add the slots in the order of time, and name them like that everywhere."""
        by_time = sorted(range(len(self._slots)), key=self._slots.__getitem__)
        names = {str(n): f"ts{i}" for i, n in enumerate(by_time, 1)}
        for n in by_time:
            time = str(self._slots[n][0])
            SubElement(order, "TIME_SLOT", TIME_SLOT_ID=names[str(n)], TIME_VALUE=time)
        for tier in self._tiers:
            for one in tier.iterfind("ANNOTATION/ALIGNABLE_ANNOTATION"):
                for ref in ("TIME_SLOT_REF1", "TIME_SLOT_REF2"):
                    one.set(ref, names[one.attrib[ref]])

    def _add_types(self, root: Element) -> None:
        for name, (constraint, listed) in self._types.items():
            about = {"GRAPHIC_REFERENCES": "false", "LINGUISTIC_TYPE_ID": name}
            about["TIME_ALIGNABLE"] = str(constraint not in _WITHOUT_TIMES).lower()
            about |= {"CONSTRAINTS": constraint} if constraint else {}
            about |= {"CONTROLLED_VOCABULARY_REF": listed} if listed else {}
            SubElement(root, "LINGUISTIC_TYPE", about)
        SubElement(root, "LANGUAGE", _ANY_LANGUAGE)
        for constraint, text in _CONSTRAINTS.items():
            SubElement(root, "CONSTRAINT", DESCRIPTION=text, STEREOTYPE=constraint)
        ids = count(1)
        for names, listed in self._lists.items():
            vocabulary = SubElement(root, "CONTROLLED_VOCABULARY", CV_ID=listed)
            SubElement(vocabulary, "DESCRIPTION", LANG_REF="und")
            for name in names:
                entry = SubElement(vocabulary, "CV_ENTRY_ML", CVE_ID=f"cveid{next(ids)}")
                value = SubElement(entry, "CVE_VALUE", DESCRIPTION="", LANG_REF="und")
                value.text = _NOT_IN_XML.sub("", name)


def _annotation(tier: Element, tag: str, about: dict[str, str], text: str) -> None:
    one = SubElement(SubElement(tier, "ANNOTATION"), tag, about)
    SubElement(one, "ANNOTATION_VALUE").text = _NOT_IN_XML.sub("", text)


def _is_itself(attribute: Attribute, owner: ObjectClass) -> bool:
    """Return whether options are what the annotations of a class say, as they have its name."""
    return bool(attribute.options) and attribute.name == owner.name


def _near(path: str, record: Record) -> str:
    """Return the address of the recording seen from its .eaf file, where ELAN looks for it."""
    if record.media_path is None:
        return quote(f"./{PurePosixPath(record.name).name}")
    return quote(posixpath.relpath(record.media_path, posixpath.dirname(path) or "."))


register(
    Format(
        id="elan",
        name="ELAN",
        description="The .eaf file of each recording. Each tier is a class, which lies in another "
        "as its tier does. One that says something about each annotation of another tier, such as "
        "a translation, is an attribute, and lists of values are its options.",
        modalities=RECORDINGS,
        kinds=frozenset({Kind.SEGMENT}),
        writer=_Elan,
        reader=_read,
    )
)
