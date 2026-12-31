"""Transcripts of whole recordings in a table, as speech recognition is trained on them.

Common Voice has the columns path and sentence, LJ Speech has lines such as LJ001-0001|Text|Text
with numbers in words, and people write tables of their own.
"""

import re
from collections.abc import Iterator
from itertools import chain

from openannotate_server.formats.base import Format, ImportItem, ImportLabel, Source, register
from openannotate_server.formats.speech import (
    FILE_COLUMNS,
    RECORDINGS,
    TEXT_COLUMNS,
    is_about_recordings,
    table_of,
)
from openannotate_server.labels import Kind

# The second column has letters. In lists for training voices it can be the number of a speaker.
_LJ_SPEECH = re.compile(r"[^|\s]+\|[^|]*[^\W\d_][^|]*(\|[^|]*)?")
_NOT_LABELS = "Columns that become metadata of new recordings, and are not read for others: "

# The recording, its transcript, and what else the table says about it.
_Row = tuple[str, str, dict[str, str]]


def _read(source: Source) -> Iterator[ImportItem]:
    """Read transcripts as answers to a question, like those in manifests of NeMo."""
    seen: dict[str, str] = {}
    others: dict[str, None] = {}
    is_one = False
    for name in source.files(".csv", ".tsv", ".txt"):
        rows = _rows_of(source, name)
        if rows is None:
            continue
        is_one = True
        for key, text, about in rows:
            if key in seen:  # Common Voice has those of train.tsv in validated.tsv again
                if seen[key] != text:
                    source.warn("Left out {n transcripts} of recordings that have another one")
                continue
            seen[key] = text
            others.update(dict.fromkeys(about))
            item = ImportItem(key, [], metadata=about)
            if text:
                answer = ImportLabel("transcript", Kind.ANSWER, {"value": text}, is_typed=True)
                item.labels.append(answer)
            else:
                source.warn("Left out {n recordings} without a transcript")
            yield item
    if not is_one:
        raise ValueError("there is no table with the columns file and transcript in it")
    if others:
        source.warn(_NOT_LABELS + ", ".join(list(others)[:10]))


def _rows_of(source: Source, name: str) -> Iterator[_Row] | None:
    """Return the rows of a table, or None when it has no transcripts of recordings."""
    table = table_of(source, name)
    file, text = table.first_of(FILE_COLUMNS), table.first_of(TEXT_COLUMNS)
    if not file or not text:
        line = next(source.lines(name), "").strip()
        is_plain = _LJ_SPEECH.fullmatch(line) and is_about_recordings(
            source, (), line.partition("|")[0]
        )
        return _without_header(source, name) if is_plain else None
    first = next(table.rows, None)
    if first is None or not is_about_recordings(source, table.titles, first[1].get(file, "")):
        return None

    def rows() -> Iterator[_Row]:
        for n, row in chain([first], table.rows):
            if not row.get(file):
                raise ValueError(f"{name}: line {n} does not name a recording")
            about = {table.titles[k]: v for k, v in row.items() if v and k not in (file, text)}
            yield row[file], row.get(text, ""), about

    return rows()


def _without_header(source: Source, name: str) -> Iterator[_Row]:
    """Yield the lines of LJ Speech, which has no names of columns and no quotation marks."""
    for n, line in enumerate(source.lines(name), 1):
        key, *texts = (cell.strip() for cell in line.split("|"))
        if not key or not 1 <= len(texts) <= 2:
            raise ValueError(f"{name}: line {n} is not a name and a transcript with | between them")
        in_words = texts[-1] if texts[-1] != texts[0] else ""
        yield key, texts[0], {"transcript with numbers in words": in_words} if in_words else {}


register(
    Format(
        id="transcripts",
        name="Table of transcripts",
        description="A row for each recording with its file and what is said in it, as in Common "
        "Voice and LJ Speech.",
        modalities=RECORDINGS,
        kinds=frozenset({Kind.ANSWER}),
        reader=_read,
    )
)
