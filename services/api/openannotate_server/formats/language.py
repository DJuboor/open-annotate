"""What the formats for text, chats and audio share: texts with labels, offsets, and files."""

import json
import re
from bisect import bisect_left
from collections.abc import Iterable, Iterator, Sequence
from io import TextIOWrapper
from typing import Any

from openannotate_server.formats.base import (
    Archive,
    ExportLabel,
    ImportItem,
    ImportLabel,
    Record,
    Source,
)
from openannotate_server.labels import Kind, Modality

_CHUNK = 1 << 20
_BETWEEN = re.compile(r"[\s,\[\]]*")

# --- Files -------------------------------------------------------------------------------


def split_of(record: Record) -> str:
    """Return the name of the file a record goes to. Without splits, everything is for training."""
    return record.split or "train"


def write_line(archive: Archive, name: str, row: dict[str, Any]) -> None:
    """Append a row to a JSON Lines file."""
    archive.open(name).write(json.dumps(row, ensure_ascii=False).encode() + b"\n")


def json_objects(
    source: Source, name: str, starts: str = "{", errors: str = "strict"
) -> Iterator[Any]:
    """Yield the objects of a JSON array or JSON Lines file, without holding all of it.

    Args:
        source: Where the file is.
        name: What it is called.
        starts: How a value may begin. With a quotation mark in it, texts are yielded too, and
            [text, {...}] gives one after the other.
        errors: What happens to bytes that are not UTF-8, as in bytes.decode().

    Raises:
        ValueError: If the file holds anything else.
    """
    decoder = json.JSONDecoder()
    with source.open(name) as f:
        stream = TextIOWrapper(f, "utf-8-sig", errors)
        buffer, at, count = stream.read(_CHUNK), 0, 0
        while True:
            between = _BETWEEN.match(buffer, at)
            at = between.end() if between else at
            if at < len(buffer) and buffer[at] not in starts:
                raise ValueError(f"{name} is not a list of JSON objects")
            try:
                value, at = decoder.raw_decode(buffer, at)
            except json.JSONDecodeError as exc:
                # Usually the object only continues in the next chunk. Reading twice as much each
                # time keeps large objects cheap.
                more = stream.read(max(_CHUNK, 2 * (len(buffer) - at)))
                if more:
                    buffer, at = buffer[at:] + more, 0
                    continue
                if at < len(buffer):
                    message = f"{name} is not valid JSON after {count} objects: {exc.msg}"
                    raise ValueError(message) from exc
                return
            count += 1
            yield value


# --- Text --------------------------------------------------------------------------------


def plain_text(content: Any) -> str | None:
    """Return the content of a message as text, or None when it holds images or other parts."""
    if content is None or isinstance(content, str):
        return content or ""
    if all(isinstance(p, dict) and isinstance(p.get("text"), str) for p in content):
        return "\n".join(p["text"] for p in content)
    return None


def texts_in(content: dict[str, Any] | None) -> dict[str | None, str]:
    """Return every text of an item by the target its labels name; None is the item itself."""
    content = content or {}
    if isinstance(content.get("text"), str):
        return {None: content["text"]}
    found: dict[str | None, str] = {}
    for i, message in enumerate(content.get("messages") or []):
        found[f"messages/{i}"] = plain_text(message.get("content")) or ""
    for response in content.get("responses") or []:
        found[f"responses/{response['id']}"] = plain_text(response.get("content")) or ""
    for i, turn in enumerate(content.get("turns") or []):
        found[f"turns/{i}"] = turn["message"] or ""
        for response in turn["responses"]:
            found[f"turns/{i}/responses/{response['id']}"] = response.get("content") or ""
    for i, document in enumerate(content.get("context") or []):
        found[f"context/{i}"] = document.get("text") or ""
    return {target: text for target, text in found.items() if text}


def labeled_texts(
    record: Record, archive: Archive
) -> Iterator[tuple[str | None, str, list[ExportLabel]]]:
    """Yield each text of an item with the spans in it, in reading order."""
    texts = texts_in(record.item.content)
    if not texts:
        has_file = record.item.modality is Modality.TEXT
        what = "a text whose file has not been read" if has_file else "an item without text"
        # Whoever writes relations reports those that found no place.
        lost = sum(label.kind is not Kind.RELATION for label in record.labels)
        archive.leave_out(f"Left out: {what}", lost)
        return
    spans: dict[str | None, list[ExportLabel]] = {target: [] for target in texts}
    for label in record.labels:
        if label.kind is not Kind.SPAN:
            continue
        target = label.data.get("target")
        if target not in texts or label.data["end"] > len(texts[target]):
            archive.leave_out("Left out: a text label outside the text it belongs to")
            continue
        spans[target].append(label)
    for target, text in texts.items():
        yield target, text, sorted(spans[target], key=lambda s: (s.data["start"], -s.data["end"]))


def key_of(record: Record, target: str | None) -> str:
    """Return the name of one text: the key of its item, and the part when there are several."""
    return record.item.key if target is None else f"{record.item.key}#{target}"


# What key_of returns for one of several.
PART = re.compile(r"(.*)#((?:messages|context)/\d+|responses/.+|turns/\d+(?:/responses/.+)?)")


def part_of(source: Source, key: str) -> tuple[str, str | None]:
    """Return the item that a key from key_of names, and the part of it, when it is of a chat.

    Only the import of labels into chats knows that. Elsewhere each text is an item of its own.
    """
    part = PART.fullmatch(key) if source.modality is Modality.CHAT else None
    return (part[1], part[2]) if part else (key, None)


def new_in(labels: list[ImportLabel], known: list[ImportLabel]) -> list[ImportLabel]:
    """Return labels without known answers: those about a whole chat are with each of its parts."""
    return [x for x in labels if x.kind is not Kind.ANSWER or x not in known]


def parts_together(items: Iterable[ImportItem]) -> Iterator[ImportItem]:
    """Yield items, those that are parts of the same chat and follow each other as one."""
    chat: ImportItem | None = None
    for item in items:
        if chat and chat.texts and item.texts and chat.key == item.key:
            chat.labels += new_in(item.labels, chat.labels)
            chat.texts |= item.texts
            chat.is_unread |= item.is_unread
            continue
        if chat:
            yield chat
        chat = item
    if chat:
        yield chat


def without_overlaps(spans: list[ExportLabel], archive: Archive) -> list[ExportLabel]:
    """Keep the longest of overlapping spans, for formats where a word has one label."""
    kept: list[ExportLabel] = []
    for span in sorted(spans, key=lambda s: s.data["start"] - s.data["end"]):
        start, end = span.data["start"], span.data["end"]
        if any(start < k.data["end"] and k.data["start"] < end for k in kept):
            archive.leave_out("Left out: a text label that overlaps a longer one")
        else:
            kept.append(span)
    return sorted(kept, key=lambda s: s.data["start"])


# --- Tags of words ----------------------------------------------------------------------

PREFIXED = re.compile(r"[BIESLUM]-.+")


def runs(tags: Sequence[str], has_prefixes: bool) -> Iterator[tuple[int, int, str]]:
    """Yield the first and last word and the name of each label, as conlleval reads them."""
    first, before, name = 0, "O", ""
    for n, tag in enumerate([*tags, "O"]):
        prefix, now = (tag[0], tag[2:]) if has_prefixes and tag != "O" else ("I", tag)
        goes_on = tag != "O" and now == name and prefix not in "BSU" and before not in "ESL"
        if name and not goes_on:
            yield first, n - 1, name
        if tag == "O":
            before, name = "O", ""
        else:
            first = first if goes_on else n
            before, name = prefix, now


# --- Offsets -----------------------------------------------------------------------------


class Moved:
    """Finds places of one text in another that differs only in its spaces and line breaks.

    Files made of words do not say what was between them: "Acme ." may have been "Acme.".

    Raises:
        ValueError: If more than that is different.
    """

    def __init__(self, theirs: str, ours: str) -> None:
        self._theirs = [n for n, c in enumerate(theirs) if not c.isspace()]
        self._ours = [n for n, c in enumerate(ours) if not c.isspace()]
        if [theirs[n] for n in self._theirs] != [ours[n] for n in self._ours]:
            raise ValueError("the item has another text than the file")

    def place(self, start: int, end: int) -> tuple[int, int]:
        """Return where a range of their text is in ours."""
        first, after = bisect_left(self._theirs, start), bisect_left(self._theirs, end)
        if first >= after:
            raise ValueError("it is on nothing but spaces")
        return self._ours[first], self._ours[after - 1] + 1


def to_utf16(text: str, offset: int) -> int:
    """Turn an offset in code points into one in UTF-16 units, which browsers count."""
    return offset if text.isascii() else offset + sum(c > "\uffff" for c in text[:offset])


def from_utf16(text: str, offset: int) -> int:
    """Turn an offset in UTF-16 units into one in code points."""
    if text.isascii():
        return offset
    units = text.encode("utf-16-le", "surrogatepass")
    return len(units[: 2 * offset].decode("utf-16-le", "ignore"))


# --- Answers -----------------------------------------------------------------------------


def answers_of(record: Record) -> dict[tuple[str, str | None], dict[str, Any]]:
    """Return the answers of a record by question and by the part they are about."""
    return {
        (label.class_id, label.data.get("target")): label.data
        for label in record.labels
        if label.kind is Kind.ANSWER
    }


def criteria_text(criteria: list[dict[str, Any]]) -> str:
    """Return criteria that somebody wrote as text, a line for each: "-5: Names the freezer"."""
    return "\n".join(f"{c.get('points', 1):g}: {c['criterion']}" for c in criteria)
