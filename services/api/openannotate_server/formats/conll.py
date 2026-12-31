"""CoNLL: a word and its tag per line, with a blank line after each sentence.

Files of this family differ in everything else, so reading looks at the whole file first. It takes
columns with tabs or spaces between them, tags with prefixes (IOB1, IOB2, BIOES, BILOU) or without
(Few-NERD), and numbered words with one column of tags per level of nesting (GermEval 2014).
"""

import re
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from io import TextIOWrapper
from itertools import islice
from pathlib import PurePosixPath
from typing import Any

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import leave_out_others, stem
from openannotate_server.formats.language import (
    PART,
    PREFIXED,
    key_of,
    labeled_texts,
    parts_together,
    runs,
    split_of,
    without_overlaps,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.formats.spans import words_of
from openannotate_server.labels import Kind, Modality

# --- Writing -----------------------------------------------------------------------------


class _Writer:
    """Writes a word and its tag per line, with a blank line at each line break of the text."""

    kinds = frozenset({Kind.SPAN})

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        names = unique_names(info.schema.classes)
        self._tags = {i: re.sub(r"\s+", "_", name.strip()) for i, name in names.items()}

    def add(self, record: Record) -> None:
        leave_out_others(self._archive, record, self.kinds)
        target_file = self._archive.open(f"{split_of(record)}.conll")
        for target, text, spans in labeled_texts(record, self._archive):
            kept = without_overlaps(spans, self._archive)
            tokens, found = words_of(record, target, text, kept, self._archive)
            tags = ["O"] * len(tokens)
            for first, last, span in found:
                tag = self._tags.get(span.class_id, span.class_id)
                tags[first : last + 1] = [f"B-{tag}"] + [f"I-{tag}"] * (last - first)
            lines = [f"# id = {' '.join(key_of(record, target).split())}"]
            before = 0
            for (start, end), tag in zip(tokens, tags, strict=True):
                # A sentence ends where a line does, but never in the middle of a label.
                if "\n" in text[before:start] and before and not tag.startswith("I-"):
                    lines.append("")
                lines.append(f"{text[start:end]}\t{tag}")
                before = end
            target_file.write(("\n".join(lines) + "\n\n").encode())

    def finish(self) -> None:
        """Nothing is left to write."""


# --- Reading -----------------------------------------------------------------------------

_ENDINGS = (".conll", ".conll03", ".iob", ".iob2", ".bio", ".tsv", ".txt")
_ENDINGS += (".train", ".testa", ".testb")  # the parts of CoNLL-2002 and CoNLL-2003
_PREVIEW = 20_000  # lines a preview looks at to tell the columns
_ID = re.compile(r"#\s*(?:newdoc )?id = (.+)")


@dataclass
class _Columns:
    """How the lines of a file are to be read."""

    count: int
    has_tabs: bool
    is_numbered: bool  # the first column counts the words of a sentence
    tags: list[int]  # the columns with tags, outer labels first
    has_prefixes: bool
    has_documents: bool  # otherwise every sentence stands for itself

    def split(self, line: str) -> list[str]:
        return line.split("\t") if self.has_tabs else line.split()

    def is_comment(self, line: str) -> bool:
        """Tell a comment from the word "#"."""
        if not line.startswith("#"):
            return False
        is_other = len(self.split(line)) != self.count
        return self.is_numbered or is_other or _ID.fullmatch(line) is not None


def _lines(source: Source, name: str) -> Iterator[str]:
    """Yield all lines, also the empty ones, which end sentences."""
    with source.open(name) as f:
        for line in TextIOWrapper(f, "utf-8-sig"):
            yield line.rstrip("\r\n")


def _columns_of(source: Source, name: str) -> _Columns:
    """Look at a file to find out what its columns are.

    Raises:
        ValueError: If it does not have a word and a tag on each line.
    """
    first: list[str] | None = None
    has_tabs = has_documents = False
    is_numbered = True
    seen: list[Counter[str]] = []
    for line in islice(_lines(source, name), _PREVIEW if source.is_preview else None):
        if line.startswith("-DOCSTART-") or _ID.fullmatch(line):
            has_documents = True
        elif line.strip() and not line.startswith("#"):
            has_tabs = has_tabs if first else "\t" in line
            row = line.split("\t") if has_tabs else line.split()
            if first is None:
                first, seen = row, [Counter() for _ in row]
            if len(row) == len(first):
                is_numbered = is_numbered and row[0].isdecimal()
                for column, value in zip(seen[1:], row[1:], strict=True):
                    if len(column) < 10_000:  # those with more are words
                        column[value] += 1
    if first is None or len(first) < 2 or "O" not in seen[-1]:
        raise ValueError(f"{name} does not have a word and its tag on each line")
    is_numbered = is_numbered and len(first) > 2

    def has_only_tags(n: int) -> bool:
        return all(t == "O" or PREFIXED.fullmatch(t) for t in seen[n])

    tags = [len(first) - 1]
    # Files with numbers have a column for each level. In others, such as those of CoNLL-2003,
    # the column before the last one has tags of something else.
    while is_numbered and tags[0] > 2 and has_only_tags(tags[0] - 1):
        tags.insert(0, tags[0] - 1)
    if len(first) > int(is_numbered) + 1 + len(tags):
        source.warn("Read only the words and the tags of names. Other columns were left out")
    prefixes = all(has_only_tags(n) for n in tags)
    return _Columns(len(first), has_tabs, is_numbered, tags, prefixes, has_documents)


@dataclass
class _Text:
    """A text that is put together word by word."""

    key: str
    comments: list[str] = field(default_factory=list)
    lines: list[str] = field(default_factory=list)
    words: list[list[int]] = field(default_factory=list)
    labels: list[ImportLabel] = field(default_factory=list)
    length: int = 0

    def add(self, sentence: list[list[str]], columns: _Columns) -> None:
        """Append a sentence as a line of its own, with one space between words."""
        words = []
        at = self.length
        for row in sentence:
            word = row[int(columns.is_numbered)]
            words.append([at, at + len(word)])
            at += len(word) + 1
        for column in columns.tags:
            for first, last, name in runs([r[column] for r in sentence], columns.has_prefixes):
                place = {"start": words[first][0], "end": words[last][1]}
                self.labels.append(ImportLabel(name, Kind.SPAN, place))
        self.lines.append(" ".join(row[int(columns.is_numbered)] for row in sentence))
        self.words += words
        self.length = at

    def item(self) -> ImportItem:
        text = "\n".join(self.lines)
        about: dict[str, Any] = {"comment": "\n".join(self.comments)} if self.comments else {}
        if part := PART.fullmatch(self.key):
            labels = [
                ImportLabel(x.class_name, x.kind, x.data | {"target": part[2]}) for x in self.labels
            ]
            return ImportItem(part[1], labels, texts={part[2]: text})
        # The words are kept, so that an export has the same ones.
        content = {"text": text, "words": self.words}
        return ImportItem(self.key, self.labels, content=content, metadata=about)


def _texts(source: Source, name: str) -> Iterator[_Text]:
    columns = _columns_of(source, name)
    count = 1
    text = _Text(f"{stem(name)}-{count}")
    sentence: list[list[str]] = []

    def next_text(key: str | None = None) -> Iterator[_Text]:
        nonlocal text, count
        if text.words:
            yield text
            count += 1
        text = _Text(key or f"{stem(name)}-{count}")

    for n, line in enumerate(_lines(source, name), 1):
        given = _ID.fullmatch(line)
        is_start = given is not None or line.startswith("-DOCSTART-")
        if is_start or not line.strip():
            if sentence:
                text.add(sentence, columns)
                sentence = []
            if is_start or not columns.has_documents:
                yield from next_text(given[1].strip() if given else None)
        elif columns.is_comment(line):
            text.comments.append(line.lstrip("#").strip())
        else:
            row = columns.split(line)
            if len(row) != columns.count or not row[int(columns.is_numbered)]:
                raise ValueError(
                    f"{name}, line {n}: expected {columns.count} columns but found {len(row)}"
                )
            sentence.append(row)
    if sentence:
        text.add(sentence, columns)
    yield from next_text()


def _read(source: Source) -> Iterator[ImportItem]:
    names = [
        n
        for n in source.files(*_ENDINGS)
        if not PurePosixPath(n).name.casefold().startswith("readme")
    ]
    if not names:
        raise ValueError(f"there is no file in it that ends with {', '.join(_ENDINGS)}")
    for name in names:
        yield from parts_together(text.item() for text in _texts(source, name))


register(
    Format(
        id="conll",
        name="CoNLL (IOB2)",
        description="A word, a tab and its tag per line. Texts that came as CoNLL keep their "
        "words. In others, words are runs of letters and digits; every other sign, and every "
        "Chinese or Japanese character, is a word of its own. A blank line stands for a line "
        "break. Of overlapping labels, the longest is kept.",
        modalities=frozenset({Modality.TEXT, Modality.CHAT}),
        kinds=_Writer.kinds,
        writer=_Writer,
        reader=_read,
    )
)
