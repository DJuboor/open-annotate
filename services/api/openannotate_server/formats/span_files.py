"""Reading names in texts from JSON and Parquet, in the shapes that people have.

A row is a text, or its words as a list, with one of these:
    1. A tag for each word (ner_tags), as most public datasets have it.
    2. Labels with the characters where they start and end: spaCy, NER Annotator, displaCy,
       pipelines of Hugging Face, our own exports, and what people write themselves.
    3. Labels with their first and last word (GLiNER).
Each row is an item of its own, with the key that the same row gets when it is imported as data.
"""

import re
import uuid
from collections.abc import Iterator
from itertools import chain, islice
from typing import Any
from unicodedata import combining, normalize

from openannotate_server.formats.base import ImportItem, ImportLabel, Source
from openannotate_server.formats.common import Once
from openannotate_server.formats.language import (
    PREFIXED,
    from_utf16,
    part_of,
    parts_together,
    runs,
)
from openannotate_server.formats.training_files import rows_of
from openannotate_server.labels import Kind
from openannotate_server.messages import first
from openannotate_server.rows import FIELDS, WORDS, Columns, Report, is_words

Row = dict[str, Any]
_TAGS = ("ner_tags", "ner", "tags", "labels")
_LABELS = ("entities", "ents", "spans", "labels", "ner")
_NAMES = ("label", "type", "entity", "entity_group")
_SCORES = ("score", "confidence")
# What an entry has besides, and what says nothing that is not in the text already.
_KNOWN = {*_NAMES, *_SCORES, "start", "end", "text", "word", "attributes"}
_KNOWN |= {"id", "index", "token_start", "token_end"}
_PRODIGY = {"_input_hash", "_task_hash", "_view_id", "answer", "accept", "options", "audio_spans"}
_LOOK_AT = 100  # rows of a file, to see whether any has labels
_NOT_LETTERS = re.compile(r"[\s#\u2581\u0120]+")  # what tokenizers put before parts of words
ELSEWHERE = (
    "Left out {n labels}, because the text has other words at their place than the file says"
)
_EMPTY = "Left out {n texts} that nobody labeled, because the file has only null in their place"


def read_labels(source: Source) -> Iterator[ImportItem]:
    """Yield the texts of all files with their labels."""
    names = source.files(".parquet") or source.files(".jsonl", ".json")
    if not names:
        raise ValueError("there is no .jsonl, .json or .parquet file in it")
    once = Once(source)
    for name in names:
        yield from parts_together(_items(source, name, once))


def is_elsewhere(said: Any, text: str) -> bool:
    """Return whether a file names other words for a label than those at its place in the text."""
    if not isinstance(said, str):
        return False

    def letters(words: str) -> str:
        # Models without capitals and accents write words like that too.
        plain = "".join(c for c in normalize("NFKD", words.casefold()) if not combining(c))
        return _NOT_LETTERS.sub("", plain)

    return said != "[UNK]" and letters(said) != letters(text)


def _items(source: Source, name: str, once: Once) -> Iterator[ImportItem]:
    rows = enumerate(_rows(source, name), 1)
    start = list(islice(rows, _LOOK_AT))
    if not any(_has_labels(row) for _, row in start):
        raise ValueError(f"{name} has no labels in its texts")
    for n, row in chain(start, rows):
        if _is_of_others(row):
            raise ValueError(f"{name}, row {n} is from Prodigy or doccano")
        if any(row.get(c) == [] for c in WORDS) and _words_in(row) is None and "text" not in row:
            source.warn("Left out {n texts} without a word")
            continue
        try:
            item = _item(source, row, once)
        except ValueError as exc:
            raise ValueError(f"{name}, row {n}: {exc}") from exc
        of, part = part_of(source, item.key)
        if part is not None:
            for label in item.labels:
                if label.kind is Kind.SPAN:
                    label.data["target"] = part
            texts: dict[str | None, str] = {part: (item.content or {})["text"]}
            item = ImportItem(of, item.labels, texts=texts, is_unread=item.is_unread)
        yield item


def _rows(source: Source, name: str) -> Iterator[Row]:
    """Yield the rows of a file. spaCy writes [text, {"entities": [...]}] for each."""
    text = None
    for value in rows_of(source, name, '{"n'):
        if value is None:
            source.warn(_EMPTY)
        elif isinstance(value, str):
            if text is not None:
                raise ValueError(f"{name} has texts without labels")
            text = value
        elif text is not None:
            yield {"text": text} | value
            text = None
        elif isinstance(value.get("paragraphs"), list):
            yield from _paragraphs(value)
        elif isinstance(value.get("classes"), list) and isinstance(value.get("annotations"), list):
            yield from _of_ner_annotator(source, value)
        else:
            yield value


def _of_ner_annotator(source: Source, document: Row) -> Iterator[Row]:
    """Yield the texts of NER Annotator, which has null for each one that nobody labeled.

    It runs in browsers, where characters such as emoji count twice.
    """
    for name in document["classes"]:
        source.classes.setdefault(str(name), None)
    for n, entry in enumerate(document["annotations"], 1):
        match entry:
            case None:
                source.warn(_EMPTY)
            case [str(text), {"entities": [*found]}] if all(isinstance(e, list) for e in found):
                places = [[from_utf16(text, _whole(x)) for x in e[:2]] + e[2:] for e in found]
                yield {"text": text, "entities": places}
            case _:
                raise ValueError(f"annotation {n} is not a text and its entities")


def _paragraphs(document: Row) -> Iterator[Row]:
    """Yield the texts of a document in the JSON that "spacy convert" reads."""
    for paragraph in document["paragraphs"]:
        words = [w for s in paragraph["sentences"] for w in s["tokens"]]
        if "".join(w["orth"] + w.get("space", " ") for w in words) == paragraph.get("raw"):
            # Runs of spaces are words there, so only the characters say where a word is.
            places, at = [], 0
            for word in words:
                places.append((at, at + len(word["orth"])))
                at += len(word["orth"]) + len(word.get("space", " "))
            tags = [w.get("ner") for w in words]
            entities = [[places[a][0], places[b][1], x] for a, b, x in _tagged(tags)]
            row: Row = {"text": paragraph["raw"], "entities": entities}
        else:
            row = {"tokens": [w["orth"] for w in words], "ner": [w.get("ner") for w in words]}
        yield row | {"cats": {c["label"]: c["value"] for c in paragraph.get("cats") or []}}


# --- One text ----------------------------------------------------------------------------


def _is_of_others(row: Row) -> bool:
    """Return whether a row has marks of tools that have a reader of their own."""
    links = row.get("relations")
    has_heads = isinstance(links, list) and any(
        isinstance(x, dict) and "head_span" in x for x in links
    )
    is_of_doccano = isinstance(row.get("cats"), list) or bool({"Comments", "doc_id"} & row.keys())
    return bool(_PRODIGY & row.keys()) or has_heads or (is_of_doccano and _words_in(row) is None)


def _words_in(row: Row) -> str | None:
    return next((c for c in WORDS if is_words(row.get(c))), None)


def _tags_in(row: Row) -> str | None:
    """Return the column that has a tag for each word: a text or a number."""

    def are_tags(value: Any) -> bool:
        return isinstance(value, list) and all(v is None or isinstance(v, str | int) for v in value)

    return next((c for c in _TAGS if row.get(c) and are_tags(row[c])), None)


def _entries(value: Any) -> list[Any] | None:
    """Return the labels in a cell as a list, or None when it holds something else.

    Parquet files can have {"start": [...], "end": [...]}, and spaCy has groups of labels by name.
    """
    if isinstance(value, dict):
        if isinstance(value.get("start"), list):
            return [
                dict(zip(value, each, strict=True)) for each in zip(*value.values(), strict=True)
            ]
        if not all(isinstance(v, list) for v in value.values()):
            return None
        value = [*chain.from_iterable(value.values())]
    if not isinstance(value, list) or not all(isinstance(v, dict | list) for v in value):
        return None
    return value


def _labels_in(row: Row) -> str | None:
    """Return the column with labels that say where they are. One that has some comes first."""
    there = [c for c in _LABELS if row.get(c) is not None and _entries(row[c]) is not None]
    return next((c for c in there if row[c]), there[0] if there else None)


def _has_labels(row: Row) -> bool:
    return bool((_words_in(row) and _tags_in(row)) or _labels_in(row))


def _item(source: Source, row: Row, once: Once) -> ImportItem:
    """Return a row with its labels."""
    words, tags, marked = _words_in(row), _tags_in(row), _labels_in(row)
    column = next((c for c in FIELDS["text"] if isinstance(row.get(c), str)), None)
    if column is None and words is None:
        raise ValueError("it has neither a text nor words")
    read = {column, marked, "relations", "cats", *((*WORDS, tags) if words else ())}
    about = {k: v for k, v in row.items() if k not in read and v is not None}
    made = Columns({"text": "text"}, Report()).candidate(
        1, about | {"text": row[words] if column is None else row[column]}
    )
    content = made.item["content"]
    item = ImportItem(
        made.item["key"],
        [],
        content=content,
        metadata=made.item["metadata"],
        tags=made.item["tags"],
    )
    text: str = content["text"]
    found: list[ImportLabel] = []
    if words and (tags or marked == "ner"):
        places = _places(row[words], text)
        if tags:
            item.is_unread = not _read_tags(source, row[tags], tags, places, found)
            others = [k for k, v in about.items() if isinstance(v, list) and len(v) == len(places)]
            if others and not item.is_unread:
                once.warn(f"Read only the names in {tags}. Other tags of the words were left out")
            for other in others:
                item.metadata.pop(other, None)
        else:
            _read_words(source, _entries(row["ner"]) or [], places, found, row.get("relations"))
        item.is_checked = not item.is_unread
    elif marked and column is None:
        # Without the text, a number can count words or characters.
        if row[marked]:
            source.warn(
                "Left out the labels of {n texts}, because the file has only the words and does "
                "not say whether places count words or characters. Add the text to each row"
            )
            item.is_unread = True
    elif marked:
        _read_characters(source, _entries(row[marked]) or [], text, found, row.get("relations"))
        item.is_unread = bool(row[marked]) and not found
    item.labels = found
    spans = [x for x in found if x.kind is Kind.SPAN]
    # Only models write how sure they are.
    item.is_suggested = bool(spans) and all(x.confidence is not None for x in spans)
    unread = [c for c in _LABELS if c != marked and c in about and _entries(about[c])]
    if unread:
        once.warn(
            f"Read only the labels in {tags if words and tags else marked}, not in {unread[0]}"
        )
    chosen = _chosen(row.get("cats"))
    if chosen:
        found.append(ImportLabel("label", Kind.ANSWER, {"value": chosen}))
    return item


def _chosen(categories: Any) -> list[str]:
    """Return the categories of a text that spaCy gives more than half."""
    given = categories.items() if isinstance(categories, dict) else ()
    return [str(name) for name, value in given if isinstance(value, int | float) and value > 0.5]


# --- Words -------------------------------------------------------------------------------


def _places(words: list[str], text: str) -> list[tuple[int, int]]:
    """Return where words are in their text.

    Raises:
        ValueError: If one is not in it.
    """
    places, at = [], 0
    for word in words:
        start = text.find(word, at)
        if start < 0 or text[at:start].strip():
            raise ValueError(f"the word {word!r} is not where it belongs in the text")
        at = start + len(word)
        places.append((start, at))
    return places


def _tagged(tags: list[Any]) -> Iterator[tuple[int, int, str]]:
    """Yield the first and last word and the name of each label."""
    said = [t if isinstance(t, str) and t not in ("", "-", "_") else "O" for t in tags]
    return runs(said, all(t == "O" or PREFIXED.fullmatch(t) for t in said))


def _read_tags(
    source: Source,
    tags: list[Any],
    column: str,
    places: list[tuple[int, int]],
    found: list[ImportLabel],
) -> bool:
    """Read a tag for each word. Returns False when they are numbers that nothing explains."""
    if len(tags) != len(places):
        raise ValueError(f"it has {len(places)} words but {len(tags)} tags")
    # -100 is what training code writes for words that do not count.
    if any(isinstance(t, int) and t != -100 for t in tags):
        source.warn(
            f"Left out the labels of {{n texts}}, because {column} has numbers and this file does "
            "not say what they mean. Parquet files from the Hugging Face Hub have the names in "
            "them: add those, or write the names in place of the numbers"
        )
        return False
    for start, end, name in _tagged(tags):
        _add(source, found, name, places[start][0], places[end][1])
    return True


def _read_words(
    source: Source,
    entries: list[Any],
    places: list[tuple[int, int]],
    found: list[ImportLabel],
    relations: Any,
) -> None:
    """Read labels of GLiNER: the first word, the last one, and the name."""
    made: dict[Any, ImportLabel | None] = {}
    for n, entry in enumerate(entries):
        start, end, name = entry
        start, end = _whole(start), _whole(end)
        if not 0 <= start <= end < len(places):
            source.warn("Left out {n labels} on words that the text does not have")
            made[n] = None
            continue
        made[n] = _add(source, found, str(name), places[start][0], places[end][1])
    _read_relations(source, relations, made, found)


# --- Characters --------------------------------------------------------------------------


def _whole(value: Any) -> int:
    """Return a place. Raises ValueError when it is no whole number."""
    if isinstance(value, bool) or not isinstance(value, str | int | float) or value != value:
        raise ValueError(f"{value!r} is not a place in a text")
    try:
        number = float(value)
        if number.is_integer():
            return int(number)
    except (ValueError, OverflowError):
        pass
    raise ValueError(f"{value!r} is not a place in a text")


def _score(entry: Row) -> float | None:
    value = first(entry, *_SCORES)
    is_number = isinstance(value, int | float) and not isinstance(value, bool)
    return float(value) if is_number and 0 <= value <= 1 else None


def _add(
    source: Source, found: list[ImportLabel], name: str, start: int, end: int
) -> ImportLabel | None:
    if end <= start:
        source.warn("Left out {n labels} without a single character")
        return None
    label = ImportLabel(name, Kind.SPAN, {"start": start, "end": end}, id=uuid.uuid4())
    found.append(label)
    return label


def _read_characters(
    source: Source, entries: list[Any], text: str, found: list[ImportLabel], relations: Any
) -> None:
    """Read labels that say at which characters of the text they start and end."""
    made: dict[Any, ImportLabel | None] = {}
    before: ImportLabel | None = None
    scores: list[float] = []  # of the pieces of the label before
    for n, given in enumerate(entries):
        entry = given
        if isinstance(entry, list):
            if len(entry) < 3:
                raise ValueError(f"label {n + 1} is not [start, end, label]")
            entry = dict(zip(("start", "end", "label", "kb_id"), entry, strict=False))
        name = first(entry, *_NAMES)
        if name is None or "start" not in entry or "end" not in entry:
            raise ValueError(f"label {n + 1} does not say its name, its start and its end")
        start, end, score = _whole(entry["start"]), _whole(entry["end"]), _score(entry)
        key = entry.get("id", n)
        made[key] = None
        if not 0 <= start <= end <= len(text):
            source.warn("Left out {n labels}, because the text ends before their place")
            continue
        if is_elsewhere(first(entry, "word", "text"), text[start:end]):
            source.warn(ELSEWHERE)
            continue
        for extra in entry.keys() - _KNOWN:
            if entry[extra] not in (None, "", [], {}):
                source.warn(f"“{extra}” of {{n labels}} was left out")
        # Pipelines of Hugging Face give each piece of a word its own entry: B-PER, I-PER.
        name, is_piece = str(name), "entity" in entry and PREFIXED.fullmatch(str(name))
        if is_piece:
            goes_on = name[0] in "IEL" or str(entry.get("word", "")).startswith("##")
            name = name[2:]
            if (
                goes_on
                and before
                and before.class_name == name
                and not text[before.data["end"] : start].strip()
            ):
                before.data["end"] = end
                scores += [] if score is None else [score]
                before.confidence = sum(scores) / len(scores) if scores else None
                made[key] = before
                continue
        label = _add(source, found, name, start, end)
        if label:
            label.confidence = score
            label.attributes = dict(entry.get("attributes") or {})
        made[key] = label
        before, scores = (label if is_piece else None), ([] if score is None else [score])
    _read_relations(source, relations, made, found)


def _read_relations(
    source: Source, relations: Any, made: dict[Any, ImportLabel | None], found: list[ImportLabel]
) -> None:
    """Read links between labels, which are called by their place in the list or their id."""
    for link in relations if isinstance(relations, list) else ():
        if isinstance(link, dict):
            a, b, name = (
                first(link, "source", "head"),
                first(link, "target", "tail"),
                first(link, *_NAMES),
            )
        else:
            a, b, name = link
        ends = [made.get(x) if isinstance(x, str | int) else None for x in (a, b)]
        if not ends[0] or not ends[1]:
            source.warn("Left out {n relations} to labels that are not there")
            continue
        data = {"source": str(ends[0].id), "target": str(ends[1].id)}
        found.append(ImportLabel(str(name or ""), Kind.RELATION, data))
