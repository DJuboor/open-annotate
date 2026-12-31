"""Argilla: the records it exports, nested by to_json or flattened by to_datasets."""

import re
from collections.abc import Iterator
from typing import Any

from openannotate_server.colors import next_colors
from openannotate_server.formats.base import (
    Format,
    ImportItem,
    ImportLabel,
    ImportSet,
    Source,
    register,
)
from openannotate_server.formats.common import most_common_of
from openannotate_server.formats.language import json_objects
from openannotate_server.formats.names import slug, unique_slug
from openannotate_server.labels import Kind, LabelSchema, Modality, ObjectClass, Option, Question

_ANSWER_FIELD = re.compile(
    r"^(response|reply|completion|generation|answer|output|chosen|rejected)", re.IGNORECASE
)
_KINDS_OF_QUESTIONS = {
    "label_selection": "select",
    "multi_label_selection": "multiselect",
    "ranking": "ranking",
    "rating": "rating",
    "text": "text",
}
_ROLES = {"system", "developer", "user", "assistant", "tool"}


def _read(source: Source) -> Iterator[ImportItem]:
    """Read records with the answers most people gave, or with suggestions when nobody answered."""
    questions = (settings_in(source) or {}).get("questions", [])
    asked = {q["name"]: q.get("settings") or {} for q in questions}
    for name in source.files(".json", ".jsonl"):
        if name.rpartition("/")[2] in ("settings.json", "dataset.json"):
            continue
        for n, row in enumerate(json_objects(source, name), 1):
            record = row if isinstance(row.get("fields"), dict) else _nested(row)
            if not record["fields"]:
                raise ValueError(f"{name}: record {n} has no fields, so it is not from Argilla")
            answered = any(
                r.get("status", "submitted") in (None, "submitted") and r["value"] is not None
                for given in (record.get("responses") or {}).values()
                for r in given
            )
            if answered:
                _drop_suggestions(record, source)
            _drop_lists_of_ranks(record, asked, source)
            key = str(record.get("id") or record.get("_server_id") or n)
            content = _content(record["fields"])
            compared = [r["id"] for r in content.get("responses", [])]
            _place_spans(record, asked, content)
            labels = _labels(record, source, compared)
            yield ImportItem(
                key,
                labels,
                content=content,
                metadata=record.get("metadata") or {},
                is_suggested=not answered,
                is_unread=answered and not labels,
                everybody=_everybody(record, source, compared),
            )


def settings_in(source: Source) -> dict[str, Any] | None:
    """Return the settings that Dataset.to_disk writes next to the records."""
    for name in source.all_files():
        if name.rpartition("/")[2] == "settings.json":
            found = source.json(name)
            return found if isinstance(found, dict) and "questions" in found else None
    return None


def schema_from_settings(settings: dict[str, Any]) -> LabelSchema:
    """Return the label schema that matches the questions of a dataset."""
    classes: list[ObjectClass] = []
    questions: list[Question] = []
    ids: set[str] = set()
    for asked in settings["questions"]:
        about = asked.get("settings") or {}
        options = about.get("options") or []
        if about.get("type") == "span":
            colors = next_colors([c.color for c in classes], len(options))
            classes += [
                ObjectClass(
                    id=unique_slug(str(o["value"]), ids, "class"),
                    name=str(o.get("text") or o["value"]),
                    color=color,
                    kinds=[Kind.SPAN],
                    description=o.get("description"),
                )
                for o, color in zip(options, colors, strict=True)
            ]
            continue
        kind = _KINDS_OF_QUESTIONS.get(str(about.get("type")))
        if kind is None:
            continue
        limits: dict[str, Any] = {}
        if kind == "rating":
            values = [float(o["value"]) for o in options] or [1, 5]
            limits = {"min": min(values), "max": max(values)}
            kind = "rating" if 1 <= limits["max"] - limits["min"] <= 10 else "number"
        used: set[str] = set()
        questions.append(
            Question(
                id=unique_slug(str(asked["name"]), ids, "question"),
                title=str(asked.get("title") or asked["name"]),
                type=kind,  # type: ignore[arg-type]
                help=asked.get("description"),
                required=bool(asked.get("required")),
                options=[
                    Option(
                        id=unique_slug(str(o["value"]), used, "option"),
                        name=str(o.get("text") or o["value"]),
                        description=o.get("description"),
                    )
                    for o in options
                    if kind in ("select", "multiselect")
                ],
                **limits,
            )
        )
    return LabelSchema(classes=classes, questions=questions)


def _nested(row: dict[str, Any]) -> dict[str, Any]:
    """Put a flattened record together: "label.responses" and "label.suggestion" are columns.

    Metadata and vectors are columns like fields. Vectors are lists of numbers and are left out;
    text metadata cannot be told from a field.
    """
    record: dict[str, Any] = {"fields": {}, "responses": {}, "suggestions": {}}
    for column, value in row.items():
        question, dot, rest = column.partition(".")
        if column in ("id", "_server_id", "status"):
            record[column] = value
        elif dot and rest == "responses":
            states = row.get(f"{column}.status") or ["submitted"] * len(value or [])
            users = row.get(f"{column}.users") or [None] * len(value or [])
            record["responses"][question] = [
                {"value": v, "status": s, "user_id": u}
                for v, s, u in zip(value or [], states, users, strict=False)
            ]
        elif dot and rest == "suggestion":
            if value is not None:
                score = row.get(f"{column}.score")
                record["suggestions"][question] = {"value": value, "score": score}
        elif not dot and (isinstance(value, str) or _is_chat(value)):
            record["fields"][column] = value
    if not record["responses"] and not record["suggestions"]:
        record["fields"] = {}
    return record


def _is_chat(value: Any) -> bool:
    return (
        isinstance(value, list)
        and bool(value)
        and all(isinstance(m, dict) and "role" in m and "content" in m for m in value)
    )


def _content(fields: dict[str, Any]) -> dict[str, Any]:
    """Return the item: a text, or a chat when there are several fields or a conversation.

    Fields called response, completion, answer and the like become responses. The others become
    the message before them, or documents next to a conversation.
    """
    texts = {name: value for name, value in fields.items() if isinstance(value, str)}
    chat = next((value for value in fields.values() if _is_chat(value)), None)
    if chat is None and len(texts) == 1:
        return {"text": next(iter(texts.values()))}
    responses = [
        {"id": slug(name), "content": text}
        for name, text in texts.items()
        if _ANSWER_FIELD.match(name)
    ]
    others = {name: text for name, text in texts.items() if not _ANSWER_FIELD.match(name)}
    content: dict[str, Any] = {}
    if chat is not None:
        content["messages"] = [
            {"role": m["role"] if m["role"] in _ROLES else "user", "content": m["content"]}
            for m in chat
        ]
    elif responses and others:
        content["messages"] = [{"role": "user", "content": "\n\n".join(others.values())}]
        others = {}
    if responses:
        content["responses"] = responses
    if others:
        content["context"] = [{"title": name, "text": text} for name, text in others.items()]
    return content


def _given(record: dict[str, Any], question: str) -> list[dict[str, Any]]:
    """Return the responses to a question and its suggestion."""
    suggestion = (record.get("suggestions") or {}).get(question)
    responses = (record.get("responses") or {}).get(question) or []
    return [*responses, *([suggestion] if suggestion else [])]


def _drop_suggestions(record: dict[str, Any], source: Source) -> None:
    """Empty the suggestions of a record that people answered, which are not what they said."""
    for suggestion in (record.get("suggestions") or {}).values():
        if suggestion and suggestion["value"] is not None:
            source.warn("Left out {n suggestions} in records that people answered")
    record["suggestions"] = {}


def _drop_lists_of_ranks(
    record: dict[str, Any], asked: dict[str, dict[str, Any]], source: Source
) -> None:
    """Empty the rankings that Argilla 2 writes, which list the responses in no order.

    It takes the ranks out of [{"value": "a", "rank": 2}, {"value": "b", "rank": 1}].
    """
    for question, settings in asked.items():
        if settings.get("type") != "ranking":
            continue
        for given in _given(record, question):
            if given["value"] and not isinstance(given["value"][0], dict):
                source.warn("Left out {n rankings}, because Argilla exports them without the ranks")
                given["value"] = None


def _place_spans(
    record: dict[str, Any], asked: dict[str, dict[str, Any]], content: dict[str, Any]
) -> None:
    """Say in which part of a chat spans are, when the settings name the field they are about."""
    if "text" in content:
        return
    texts = {name: text for name, text in record["fields"].items() if isinstance(text, str)}
    for question, settings in asked.items():
        field = settings.get("field")
        if field not in texts:
            continue
        titles = [c["title"] for c in content.get("context", [])]
        target, moved = "messages/0", 0
        if _ANSWER_FIELD.match(field):
            target = f"responses/{slug(field)}"
        elif field in titles:
            target = f"context/{titles.index(field)}"
        else:
            # The first message has all fields that are no answers, with an empty line between.
            others = [name for name in texts if not _ANSWER_FIELD.match(name)]
            moved = sum(len(texts[name]) + 2 for name in others[: others.index(field)])
        for given in _given(record, question):
            given["value"] = [
                s | {"start": s["start"] + moved, "end": s["end"] + moved, "target": target}
                for s in given["value"] or []
            ]


def _everybody(record: dict[str, Any], source: Source, responses: list[str]) -> list[ImportSet]:
    """Return what each person answered. Argilla names people by the id of their account."""
    by_person: dict[str, dict[str, Any]] = {}
    for question, given in (record.get("responses") or {}).items():
        for response in given or []:
            who = response.get("user_id")
            submitted = response.get("status", "submitted") in (None, "submitted")
            if who and submitted and response["value"] is not None:
                by_person.setdefault(str(who), {})[question] = response["value"]
    everybody = []
    for who, answers in by_person.items():
        labels = [
            label
            for question, value in answers.items()
            for label in _label(question, value, None, record["fields"], source, responses)
        ]
        everybody.append(ImportSet(who, labels, is_unread=not labels))
    return everybody


def _labels(record: dict[str, Any], source: Source, responses: list[str]) -> list[ImportLabel]:
    labels: list[ImportLabel] = []
    answered = record.get("responses") or {}
    suggested = record.get("suggestions") or {}
    for question in dict.fromkeys([*answered, *suggested]):
        given = [
            r["value"]
            for r in answered.get(question) or []
            if r.get("status", "submitted") in (None, "submitted") and r["value"] is not None
        ]
        score = None
        if given:
            value = most_common_of(given)
        elif (suggestion := suggested.get(question)) and suggestion["value"] is not None:
            value, score = suggestion["value"], suggestion.get("score")
        else:
            continue
        labels += _label(question, value, score, record["fields"], source, responses)
    return labels


def _label(
    question: str,
    value: Any,
    score: Any,
    fields: dict[str, Any],
    source: Source,
    responses: list[str],
) -> list[ImportLabel]:
    is_list = isinstance(value, list) and bool(value) and isinstance(value[0], dict)
    if is_list and "start" in value[0]:
        if len(fields) != 1 and "target" not in value[0]:
            source.warn(
                "Left out: spans in a record with several fields, which do not say in which"
            )
            return []
        return [
            ImportLabel(
                s["label"], Kind.SPAN, {k: s[k] for k in ("start", "end", "target") if k in s}
            )
            for s in value
            if s["end"] > s["start"]
        ]
    if is_list and "rank" in value[0]:
        ranks = sorted({v["rank"] for v in value})
        meant = {v["value"]: slug(v["value"]) for v in value}
        if not set(meant.values()) <= set(responses) and len(meant) == len(responses):
            # The options of a ranking have names of their own, such as response-1 and response-2.
            meant = dict(zip(sorted(meant), responses, strict=True))
        groups = [[meant[v["value"]] for v in value if v["rank"] == rank] for rank in ranks]
        return [ImportLabel(question, Kind.ANSWER, {"value": groups})]
    sure = score if isinstance(score, int | float) else None
    return [ImportLabel(question, Kind.ANSWER, {"value": value}, confidence=sure)]


register(
    Format(
        id="argilla",
        name="Argilla",
        description="Records from records.to_json or a dataset saved as JSON, with what each "
        "person submitted. As one set of labels, the answer most people gave to each question. "
        "Suggestions come from records that nobody answered.",
        modalities=frozenset({Modality.TEXT, Modality.CHAT}),
        kinds=frozenset({Kind.SPAN, Kind.ANSWER}),
        reader=_read,
    )
)
