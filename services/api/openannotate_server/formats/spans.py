"""Labeled text for training taggers: JSON Lines and the training format of spaCy.

spaCy, Prodigy and CoNLL (see conll.py) label words. A text that came in words, with "words" in its
content, keeps them. Other text is cut with the tokenizer below. It needs no model and no language:
a word is a run of letters, digits, marks and underscores; every other character that is not a
space is a word of its own, and so is every Chinese or Japanese character, because those scripts
put no spaces between words. A word is also cut where a label starts or ends, so labels never move.
"""

import re
import sys
import unicodedata
from bisect import bisect_left, bisect_right
from functools import lru_cache
from itertools import pairwise
from typing import Any

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    JsonList,
    Record,
    register,
)
from openannotate_server.formats.common import drop_attributes, leave_out_others
from openannotate_server.formats.language import (
    answers_of,
    key_of,
    labeled_texts,
    split_of,
    without_overlaps,
    write_line,
)
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.formats.span_files import read_labels
from openannotate_server.labels import Kind, Modality

_MODALITIES = frozenset({Modality.TEXT, Modality.CHAT})
# Han, Hiragana and Katakana.
_UNSPACED = "\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0003ffff"


@lru_cache
def _word() -> re.Pattern[str]:
    """Return what a word is. Vowel signs of Hindi, Thai and others belong to the word."""
    marks = "".join(
        chr(c) for c in range(0x300, sys.maxunicode) if unicodedata.category(chr(c))[0] == "M"
    )
    # Nothing before U+0300 is a mark. Saying so first makes the search ten times faster.
    mark = rf"(?![\0-\u02ff{_UNSPACED}])[{marks}]"
    return re.compile(
        rf"[{_UNSPACED}](?:(?![\0-\u02ff])[{marks}])*|(?:[^\W{_UNSPACED}]+|{mark})+|\S"
    )


def tokenize(text: str) -> list[tuple[int, int]]:
    """Return where each word starts and ends."""
    return [match.span() for match in _word().finditer(text)]


def words_in(tokens: list[tuple[int, int]], start: int, end: int) -> tuple[int, int] | None:
    """Return the first and last word inside a range of text, or None when it holds only spaces."""
    first = bisect_left(tokens, start, key=lambda t: t[0])
    last = bisect_right(tokens, end, key=lambda t: t[1]) - 1
    return (first, last) if first <= last else None


def _cut(tokens: list[tuple[int, int]], cuts: set[int]) -> list[tuple[int, int]]:
    """Return words that are also cut at the given offsets."""
    found = []
    for start, end in tokens:
        inside = sorted(c for c in range(start + 1, end) if c in cuts)
        found += pairwise([start, *inside, end])
    return found


def _own_words(record: Record, target: str | None, text: str) -> list[tuple[int, int]] | None:
    """Return the words that a text came with, or None when it has none or they do not fit it."""
    given = (record.item.content or {}).get("words") if target is None else None
    if not isinstance(given, list):
        return None
    words, before = [], 0
    for word in given:
        match word:
            case [int(start), int(end)] if before <= start < end <= len(text):
                words.append((start, end))
                before = end
            case _:
                return None
    return words


def words_of(
    record: Record, target: str | None, text: str, spans: list[ExportLabel], archive: Archive
) -> tuple[list[tuple[int, int]], list[tuple[int, int, ExportLabel]]]:
    """Return the words of one text of an item, and the first and last word of each span."""
    cuts = {s.data[edge] for s in spans for edge in ("start", "end")}
    words = _own_words(record, target, text) or tokenize(text)
    tokens, whole = _cut(words, cuts), set(words)
    found = []
    for span in spans:
        inside = words_in(tokens, span.data["start"], span.data["end"])
        if inside is None:
            archive.leave_out("Left out: a text label on nothing but spaces")
            continue
        drop_attributes(archive, span)
        if any(tokens[n] not in whole for n in inside):
            archive.warn("A label starts or ends inside a word, so the word was cut there")
        found.append((*inside, span))
    return tokens, found


# --- JSON Lines --------------------------------------------------------------------------


class _Lines:
    """Writes one object per text, with its entities and the relations between them."""

    kinds = frozenset({Kind.SPAN, Kind.RELATION})

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes) | unique_names(info.schema.relations)
        self._attributes = AttributeNames(info.schema)

    def add(self, record: Record) -> None:
        leave_out_others(self._archive, record, self.kinds)
        relations = [label for label in record.labels if label.kind is Kind.RELATION]
        placed = 0
        for target, text, spans in labeled_texts(record, self._archive):
            entities = []
            for span in spans:
                start, end = span.data["start"], span.data["end"]
                entity: dict[str, Any] = {
                    "start": start,
                    "end": end,
                    "label": self._names.get(span.class_id, span.class_id),
                    "text": text[start:end],
                }
                if span.attributes:
                    entity["attributes"] = self._attributes.of(span.class_id, span.attributes)
                entities.append(entity)
            index = {str(span.id): n for n, span in enumerate(spans)}
            links = [
                {
                    "source": index[str(r.data["source"])],
                    "target": index[str(r.data["target"])],
                    "label": self._names.get(r.class_id, r.class_id),
                }
                for r in relations
                if str(r.data["source"]) in index and str(r.data["target"]) in index
            ]
            placed += len(links)
            row = {"id": key_of(record, target), "text": text, "entities": entities}
            row["relations"] = links
            if record.canary:
                row["canary"] = record.canary
            write_line(self._archive, f"{split_of(record)}.jsonl", row)
        for _ in range(len(relations) - placed):
            self._archive.leave_out(
                "Left out: a relation between labels that are not in the same text"
            )

    def finish(self) -> None:
        """Nothing is left to write."""


# --- spaCy -------------------------------------------------------------------------------


class _Spacy:
    """Writes the JSON that "spacy convert" turns into .spacy files, one file per split."""

    kinds = frozenset({Kind.SPAN, Kind.ANSWER})

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._lists: dict[str, JsonList] = {}
        self._count = 0
        self._questions = [
            q
            for q in info.schema.questions
            if q.scope == "item" and q.type in ("select", "multiselect", "boolean")
        ]
        self._options = {q.id: unique_names(q.options) for q in self._questions}

    def add(self, record: Record) -> None:
        leave_out_others(self._archive, record, self.kinds)
        categories = self._categories(record)
        known = {q.id for q in self._questions}
        for label in record.labels:
            if label.kind is Kind.ANSWER and label.class_id not in known:
                self._archive.leave_out(
                    f"Left out: an answer to {label.class_id}, which has no options",
                    is_answer=True,
                )
        split = split_of(record)
        if split not in self._lists:
            self._lists[split] = JsonList(self._archive.open(f"{split}.json"))
        for target, text, spans in labeled_texts(record, self._archive):
            kept = without_overlaps(spans, self._archive)
            tokens, found = words_of(record, target, text, kept, self._archive)
            paragraph = {
                "raw": text,
                "sentences": [{"tokens": self._tokens(text, tokens, found), "brackets": []}],
                "cats": categories,
            }
            self._lists[split].add({"id": self._count, "paragraphs": [paragraph]})
            self._count += 1

    def _tokens(
        self,
        text: str,
        tokens: list[tuple[int, int]],
        found: list[tuple[int, int, ExportLabel]],
    ) -> list[dict[str, Any]]:
        """Return the words with BILUO tags. More than one space in a row is a word in spaCy."""
        tags = ["O"] * len(tokens)
        for first, last, span in found:
            name = self._names.get(span.class_id, span.class_id)
            tags[first : last + 1] = [f"I-{name}"] * (last - first + 1)
            tags[first], tags[last] = f"B-{name}", f"L-{name}"
            if first == last:
                tags[first] = f"U-{name}"
        words: list[dict[str, Any]] = []

        def write(word: str, tag: str, space: str = "") -> None:
            words.append({"id": len(words), "orth": word, "space": space, "ner": tag})

        at = 0
        for (start, end), tag in zip(tokens, tags, strict=True):
            if start > at:
                write(text[at:start], f"I-{tag[2:]}" if tag[:2] in ("I-", "L-") else "O")
            space = " " if text[end : end + 1] == " " else ""
            write(text[start:end], tag, space)
            at = end + len(space)
        if at < len(text):
            write(text[at:], "O")
        return words

    def _categories(self, record: Record) -> list[dict[str, Any]]:
        """Return a value from 0 to 1 for every option of every question that was answered."""
        answers = answers_of(record)
        found = []
        for question in self._questions:
            answer = answers.get((question.id, None))
            if answer is None:
                continue
            value = answer["value"]
            if question.type == "boolean":
                found.append({"label": question.id, "value": float(value)})
                continue
            chosen = value if isinstance(value, list) else [value]
            prefix = f"{question.id}: " if len(self._questions) > 1 else ""
            for option, name in self._options[question.id].items():
                found.append({"label": prefix + name, "value": float(option in chosen)})
        return found

    def finish(self) -> None:
        for items in self._lists.values():
            items.finish()


register(
    Format(
        id="ner_jsonl",
        name="Text labels (JSON)",
        description="JSON Lines: one text per line with the start, end and label of each entity, "
        "and relations. Offsets count Unicode code points, like Python. Importing also reads JSON "
        "and Parquet with a tag for each word, and the files of spaCy, GLiNER and Hugging Face.",
        modalities=_MODALITIES,
        kinds=_Lines.kinds,
        writer=_Lines,
        reader=read_labels,
    )
)
register(
    Format(
        id="spacy",
        name="spaCy training data",
        description='JSON for "spacy convert", which makes the .spacy file that '
        '"spacy train" reads. Text labels become entities, choices become categories.',
        modalities=_MODALITIES,
        kinds=_Spacy.kinds,
        uses_ids=True,
        writer=_Spacy,
        how_to_load="    python -m spacy convert train.json .",
    )
)
