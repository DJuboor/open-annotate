"""Reading preferences, verdicts and judged steps from the files that TRL trains with.

Rows of our own exports say which item, question and response they come from, so the answers come
back as they were. In other files each row is an item of its own, with the key that the same row
gets when it is imported as data.
"""

import base64
import json
import re
from collections.abc import Iterator
from itertools import groupby
from pathlib import PurePosixPath
from typing import Any, BinaryIO, cast

from openannotate_server.formats.base import ImportItem, ImportLabel, Source
from openannotate_server.formats.language import json_objects, plain_text
from openannotate_server.labels import Kind
from openannotate_server.messages import image_part, messages_of
from openannotate_server.rows import BadFile, Columns, Report, content_key, read_parquet, sniff

Row = dict[str, Any]
_ADDRESS = re.compile(r"[a-z][a-z0-9+.-]*://", re.IGNORECASE)
_CLEAR = 2  # what counts as the strength of a choice that comes without one


def _rows(source: Source, *needed: str) -> Iterator[Row]:
    """Yield the rows of a file that has these columns.

    Our archives hold the same rows as Parquet and as JSON Lines, so only one kind is read.
    """
    names = source.files(".jsonl", ".json") or source.files(".parquet")
    if not names:
        raise ValueError("there is no .jsonl, .json or .parquet file in it")
    for name in names:
        for row in rows_of(source, name):
            if missing := [c for c in needed if row.get(c) is None]:
                raise ValueError(f"{name} has rows without {missing[0]!r}")
            if row.get("images"):
                _put_back(row, source, PurePosixPath(name).parent)
            yield row


def _put_back(row: Row, source: Source, folder: PurePosixPath) -> None:
    """Put the pictures of a row back where its messages have a place for them."""
    images = iter(row.pop("images"))
    for message in row["prompt"] if isinstance(row.get("prompt"), list) else ():
        for part in message["content"] if isinstance(message.get("content"), list) else ():
            if part.get("type") != "image" or (image := next(images, None)) is None:
                continue
            stored = image if isinstance(image, dict) else {"path": image}
            url, data = str(stored["path"]), stored.get("bytes")
            if not data and not _ADDRESS.match(url):
                if (name := str(folder / url)) not in source.all_files():
                    source.warn("Left out {n pictures} that are not in the file")
                    continue
                with source.open(name) as file:
                    data = file.read()
            if data:
                media_type = sniff(data) or "image/png"
                url = f"data:{media_type};base64,{base64.b64encode(data).decode()}"
            part |= image_part(url)


def rows_of(source: Source, name: str, starts: str = "{") -> Iterator[Any]:
    """Yield the rows of a Parquet or JSON file, see json_objects."""
    if not name.lower().endswith(".parquet"):
        yield from json_objects(source, name, starts)
        return
    with source.open(name) as file:
        try:
            yield from (row for _, row in read_parquet(cast(BinaryIO, file)))
        except BadFile as exc:
            raise ValueError(str(exc)) from exc


def answer_of(name: str, value: Any, target: str | None = None, note: Any = None) -> ImportLabel:
    """Return an answer to the question of this name."""
    data = {"value": value, "target": target, "note": note or None}
    return ImportLabel(name, Kind.ANSWER, {k: v for k, v in data.items() if v is not None})


def _by_item(rows: Iterator[Row]) -> Iterator[tuple[str | None, list[Row]]]:
    """Group the rows of an item, which stand together. Rows without an item stay alone."""
    for key, group in groupby(rows, lambda row: row.get("item_key")):
        if key is None:
            yield from ((None, [row]) for row in group)
        else:
            yield str(key), list(group)


def item_of(row: Row, *used: str) -> ImportItem:
    """Return a row as the item that importing it as data makes, still without labels."""
    about = {k: v for k, v in row.items() if k not in used and v is not None}
    item = Columns({}, Report()).candidate(1, about).item
    return ImportItem(item["key"], [], content=item["content"], metadata=item["metadata"])


def _content(row: Row, responses: dict[str, Row]) -> Row:
    """Return the chat of an exported row, with the responses that its rows have."""
    found = [
        {"id": i} | {k: v for k, v in r.items() if v or k == "content"}
        for i, r in responses.items()
    ]
    tools = {"tools": row["tools"]} if row.get("tools") else {}
    return {"messages": messages_of(row["prompt"]), "responses": found} | tools


def _response(messages: Any, model: str | None) -> Row:
    """Return a response in the shape of items: text, or messages when it took several steps."""
    said = messages_of(messages, "assistant")
    if len(said) == 1 and not said[0].get("tool_calls"):
        return {"content": plain_text(said[0].get("content")), "model": model}
    return {"messages": said, "model": model}


# --- Preferences -------------------------------------------------------------------------


def read_preferences(source: Source) -> Iterator[ImportItem]:
    """Yield the items of a file with the columns chosen and rejected."""
    for key, every in _by_item(_rows(source, "chosen", "rejected")):
        rows = [row for row in every if row.get("chosen_id") is not None] or every
        for _ in every[len(rows) :]:
            source.warn("Left out {n answers} that people wrote in place of a response")
        if key is None or rows[0].get("chosen_id") is None:
            for row in rows:
                yield _foreign_preference(row, source)
            continue
        labels = []
        for question, group in groupby(rows, lambda row: row["question"]):
            labels += _compared(question, list(group))
        yield ImportItem(key, labels, content=_content(rows[0], _responses(rows)))


def _foreign_preference(row: Row, source: Source) -> ImportItem:
    """The chosen response is the first one of the item, as when the row is imported as data."""
    strength = row.get("strength") or row.get("margin")
    if not isinstance(strength, int | float) or strength not in (1, 2, 3):
        source.warn("The file does not say how clear {n choices} were. They count as “better”")
        strength = _CLEAR
    item = item_of(row, "strength", "margin")
    item.labels = [answer_of("preference", -int(strength))]
    return item


def _compared(question: str, rows: list[Row]) -> Iterator[ImportLabel]:
    """Yield the answers that a question gave these pairs."""
    first = rows[0]
    match first["source"]:
        case "preference":
            sign = -1 if first["chosen_first"] else 1
            yield answer_of(question, sign * int(first["strength"]), note=first.get("reason"))
        case "rating":
            scores = {}
            for row in rows:
                scores[row["chosen_id"]] = row["chosen_score"]
                scores[row["rejected_id"]] = row["rejected_score"]
            for response, score in scores.items():
                yield answer_of(question, score, f"responses/{response}")
        case "ranking":
            # The strength is the number of places between two, so the largest one that a response
            # lost by is its distance from the best.
            place = {row["chosen_id"]: 0 for row in rows}
            for row in rows:
                loser = row["rejected_id"]
                place[loser] = max(place.get(loser, 0), int(row["strength"]))
            groups = [[r for r, at in place.items() if at == n] for n in sorted({*place.values()})]
            yield answer_of(question, groups, note=first.get("reason"))


def _responses(rows: list[Row]) -> dict[str, Row]:
    """Return the responses of an item by id, in the order they have there."""
    found: dict[str, Row] = {}
    before: dict[str, int] = {}  # how many others stand before it
    seen = set()
    for row in rows:
        chosen, rejected = row["chosen_id"], row["rejected_id"]
        found[chosen] = _response(row["chosen"], row.get("chosen_model"))
        found[rejected] = _response(row["rejected"], row.get("rejected_model"))
        if (pair := frozenset((chosen, rejected))) not in seen:
            seen.add(pair)
            later = rejected if row["chosen_first"] else chosen
            before[later] = before.get(later, 0) + 1
    return {i: found[i] for i in sorted(found, key=lambda i: before.get(i, 0))}


# --- One response at a time --------------------------------------------------------------


def read_verdicts(source: Source) -> Iterator[ImportItem]:
    """Yield the items of a file with the columns completion and label."""
    for key, rows in _by_item(_rows(source, "completion", "label")):
        if key is None or rows[0].get("response_id") is None:
            for row in rows:
                item = item_of(row, "label")
                target = f"responses/{item.content['responses'][0]['id']}"  # type: ignore[index]
                item.labels = [answer_of("label", row["label"], target)]
                yield item
            continue
        responses = {
            row["response_id"]: _response(row["completion"], row.get("model")) for row in rows
        }
        labels = [
            answer_of(
                row["question"],
                json.loads(row["answer"]),
                f"responses/{row['response_id']}",
                row.get("reason"),
            )
            for row in rows
        ]
        yield ImportItem(key, labels, content=_content(rows[0], responses))


# --- Steps -------------------------------------------------------------------------------


def read_steps(source: Source) -> Iterator[ImportItem]:
    """Yield the items of a file with the columns completions and labels."""
    for key, rows in _by_item(_rows(source, "prompt", "completions", "labels")):
        first = rows[0]
        if any(len(row["labels"]) != len(row["completions"]) for row in rows):
            raise ValueError("a row has another number of labels than of steps")
        asked = messages_of(first["prompt"])
        steps = [{"role": "assistant", "content": text} for text in first["completions"]]
        content = {"messages": [*asked, *steps]}
        if key is None:
            labels = [
                answer_of("step", value, f"messages/{len(asked) + n}")
                for n, value in enumerate(first["labels"])
            ]
            yield ImportItem(content_key(content), labels, content=content)
            continue
        labels = [
            answer_of(row["question"], json.loads(value), f"messages/{at}")
            for row in rows
            for at, value in zip(row["positions"], row["answers"], strict=True)
        ]
        # The file joins what comes before the steps, and leaves out what is between them.
        whole = first["positions"] == list(range(len(asked), len(asked) + len(steps)))
        yield ImportItem(key, labels, content=content if whole else None)
