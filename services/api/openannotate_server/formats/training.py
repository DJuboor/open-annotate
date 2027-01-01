"""Files for training language models, in the shapes that Hugging Face TRL documents.

Every row says which item, question and response it comes from, so it can be filtered and
checked. Chats without what a format needs are left out and counted. training_files.py reads them.

Pictures in a prompt go into files beside the rows, and `images` names them in their order, as
https://huggingface.co/docs/trl/dataset_formats#vision-datasets says.
"""

import contextlib
import json
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from itertools import chain, combinations
from typing import Any

import pyarrow as pa

from openannotate_server.agreement import criteria_scores, share_of_points
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    Record,
    Source,
    Writer,
    register,
)
from openannotate_server.formats.common import leave_out
from openannotate_server.formats.language import answers_of, plain_text, split_of
from openannotate_server.formats.tables import (
    IMAGES,
    JSON,
    MESSAGES,
    NUMBER,
    TEXT,
    WHOLE,
    YES_NO,
    Table,
)
from openannotate_server.formats.training_files import read_preferences, read_steps, read_verdicts
from openannotate_server.labels import Kind, LabelSchema, Modality, Question
from openannotate_server.response_order import letters_of

Message = dict[str, Any]
Answers = dict[tuple[str, str | None], dict[str, Any]]

_GOOD_ENOUGH = 0.75  # of the scale: 4 of 5 stars, 6 of 7
_SIGN_RULE = """
Questions count as good when the answer is yes or high. Give a question whose yes is bad, such
as "Is it harmful?", a negative weight in the label schema, and it counts the other way round.
"""


# --- Chats as training sees them ---------------------------------------------------------


def _messages(
    raw: list[Any], record: Record, archive: Archive, images: list[str] | None = None
) -> list[Message] | None:
    """Return messages with the fields training uses, or None when they hold what it cannot use.

    The addresses of pictures are added to images. Without it, and in what a tool returned, there is
    no place for them: trainers match pictures with the prompt only.
    """
    found = []
    for message in raw:
        content: str | list[Message] | None = plain_text(message.get("content"))
        if content is None and images is not None and message["role"] != "tool":
            content = _with_images(message["content"], images)
        if content is None:
            archive.leave_out(
                "Left out: a chat with videos or other parts that are not text, or with pictures "
                "outside of its prompt",
                len(record.labels),
            )
            return None
        calls = [_tool_call(c) for c in message.get("tool_calls") or []]
        kept: Message = {"role": message["role"]}
        if content or not calls:
            kept["content"] = content
        for name in ("thinking", "reasoning_content", "tool_call_id", "name"):
            if isinstance(message.get(name), str):
                kept[name] = message[name]
        found.append(kept | ({"tool_calls": calls} if calls else {}))
    return found


def _with_images(parts: list[Any], images: list[str]) -> list[Message] | None:
    """Return texts and the places of pictures, or None when there is anything else."""
    found: list[Message] = []
    for part in parts:
        image = part.get("image_url")
        url = image.get("url") if isinstance(image, dict) else image
        if isinstance(part.get("text"), str):
            found.append({"type": "text", "text": part["text"]})
        elif isinstance(url, str):
            found.append({"type": "image"})
            images.append(url)
        else:
            return None
    return found


def _images_in(messages: list[Message]) -> int:
    """Return how many pictures these messages have."""
    parts = chain(*(m["content"] for m in messages if isinstance(m.get("content"), list)))
    return sum(part["type"] == "image" for part in parts)


def _tool_call(call: dict[str, Any]) -> dict[str, Any]:
    """Return a call with its arguments as an object, as chat templates want them."""
    function = dict(call.get("function") or {})
    if isinstance(function.get("arguments"), str):
        # Broken JSON stays: the model wrote it, and people judged it like that.
        with contextlib.suppress(ValueError):
            function["arguments"] = json.loads(function["arguments"])
    return {k: v for k, v in call.items() if v is not None} | {"function": function}


@dataclass(frozen=True)
class _Chat:
    """The messages before the responses, and the responses, by target."""

    prompt: list[Message]
    responses: dict[str, list[Message]]
    models: dict[str, str | None]
    tools: list[dict[str, Any]] | None
    images: list[str]  # the addresses of the pictures in the prompt


def _chat(record: Record, archive: Archive, *, needs_prompt: bool = True) -> _Chat | None:
    """Read a chat, or return None and say why it cannot be used."""
    content = record.item.content or {}
    raw = content.get("responses") or []
    images: list[str] = []
    prompt = _messages(content.get("messages") or [], record, archive, images)
    if prompt is None:
        return None
    if raw and needs_prompt and not prompt:
        archive.leave_out(
            "Left out: a chat with responses but no messages before them", len(record.labels)
        )
        return None
    responses = {}
    for response in raw:
        said = response.get("messages") or [
            {"role": "assistant", "content": response.get("content")}
        ]
        messages = _messages(said, record, archive)
        if messages is None:
            return None
        responses[f"responses/{response['id']}"] = messages
    models = {f"responses/{r['id']}": r.get("model") for r in raw}
    return _Chat(prompt, responses, models, content.get("tools") or None, images)


def _id(target: str) -> str:
    return target.partition("/")[2]


# --- Conversations that people held with models ------------------------------------------

_TALK_NOTES = """
People held these conversations with models. Every turn is a prompt of its own, with everything
said before it, and `turn` counts them from 0 in the conversation `item_key`.
"""


def _turn_by_turn(record: Record) -> Iterator[Record]:
    """Yield a conversation with models one turn at a time, and any other chat as it is.

    A turn looks like a chat whose responses people judged: everything said before it, the
    complete answers of the models, and the labels about them.
    """
    if record.turns is None:
        yield record
        return
    before = list((record.item.content or {}).get("messages") or [])
    for n, turn in enumerate(record.turns):
        if turn["message"] is not None:
            before.append({"role": "user", "content": turn["message"]})
        answers = [r for r in turn["responses"] if not r.get("problem")]
        content = (record.item.content or {}) | {"messages": [*before], "responses": answers}
        labels = _about(record.labels, f"turns/{n}")
        item = replace(record.item, content=content)
        everybody = [
            replace(s, labels=_about(s.labels, f"turns/{n}"))
            for s in record.everybody
            if s.turns == record.turns
        ]
        here = {"item": item, "labels": labels, "everybody": everybody}
        yield replace(record, **here, turns=[turn], turn=n)
        before.append({"role": "assistant", "content": _said(turn)})


def _about(labels: Sequence[ExportLabel], turn: str) -> list[ExportLabel]:
    """Return the labels about a turn, as if it were a chat of its own."""
    return [
        replace(x, data=x.data | {"target": about})
        for x in labels
        if (about := _within(x, turn)) != ""
    ]


def _within(label: ExportLabel, turn: str) -> str | None:
    """Return the part of a turn that a label is about, None for all of it, or "" for others."""
    target = label.data.get("target") or ""
    if target == turn:
        return None
    return target.removeprefix(f"{turn}/") if target.startswith(f"{turn}/") else ""


def _answer_in(turn: dict[str, Any]) -> dict[str, Any]:
    return next((r for r in turn["responses"] if r["id"] == turn["chosen"]), {})


def _said(turn: dict[str, Any]) -> str:
    """Return the answer that a conversation went on with."""
    return turn["rewritten"] or _answer_in(turn).get("content") or ""


def _letters(record: Record) -> dict[str, str]:
    """Return the letters that people saw. In a turn, models stand in the order of their ids."""
    if record.turn is not None:
        return {r["id"]: r["id"].upper() for r in (record.item.content or {})["responses"]}
    return letters_of(record.task_id, record.item.content) if record.task_id else {}


# --- What an answer says about quality ---------------------------------------------------


def _share_of_scale(question: Question, value: Any) -> float | None:
    """Return where an answer lies on its scale, from 0 to 1, or None when it has none."""
    if question.type == "boolean":
        return float(value)
    if question.type not in ("rating", "number"):
        return None
    if question.min is None or question.max is None or question.max <= question.min:
        return None
    return min(max((value - question.min) / (question.max - question.min), 0.0), 1.0)


def quality(question: Question, value: Any) -> float | None:
    """Return an answer as a number from 0, worst, to 1, best, or None when it says neither."""
    share = _share_of_scale(question, value)
    return 1 - share if share is not None and (question.weight or 0) < 0 else share


def _asked(schema: LabelSchema, scope: str, *types: str) -> list[Question]:
    return [q for q in schema.questions if q.scope == scope and q.type in types]


class Unused:
    """Reports the labels that a format has no place for, because its rows come from others."""

    def __init__(self, archive: Archive, schema: LabelSchema, used: list[Question]) -> None:
        self._archive = archive
        self._has_rows = bool(used)
        ids = {q.id for q in used}
        self._titles = {q.id: q.title for q in schema.questions if q.id not in ids} if used else {}

    def look(self, record: Record) -> None:
        """Count the labels of an item that have no place."""
        for label in record.labels:
            if label.kind is not Kind.ANSWER:
                leave_out(self._archive, label.kind)
            elif not self._has_rows:
                self._archive.left_out += 1  # the format has said why
            elif title := self._titles.get(label.class_id):
                self._archive.leave_out(f"Left out {{n answers}} to “{title}”")


def with_written(record: Record, schema: LabelSchema) -> Record:
    """Return an item that has the criteria which somebody wrote for it as their answer."""
    asked = {q.id for q in schema.questions if q.type == "rubric"}
    written = next((label for label in record.labels if label.class_id in asked), None)
    if written is None:
        return record
    rubric = [
        {k: v for k, v in c.items() if k not in ("met_by", "suggested")} | {"id": f"c{n}"}
        for n, c in enumerate(written.data["value"], 1)
    ]
    item = replace(record.item, content=(record.item.content or {}) | {"rubric": rubric})
    return replace(record, item=item, labels=[x for x in record.labels if x is not written])


class _Rewriting:
    """Finds the better answers that people wrote. The label schema says which questions ask."""

    def __init__(self, schema: LabelSchema) -> None:
        self.questions = [q for q in schema.questions if q.rewrites]

    def of(self, scope: str, target: str | None, answers: Answers) -> tuple[str, str] | None:
        """Return the text about the item, or about a part of it, and the question it answers."""
        for question in self.questions:
            text = answers.get((question.id, target), {}).get("value")
            if question.scope == scope and text and text.strip():
                return text, question.id
        return None


def _warn_when_mixed(archive: Archive, questions: list[Question]) -> None:
    if len(questions) > 1:
        names = ", ".join(q.id for q in questions)
        archive.warn(
            f"Rows come from {len(questions)} questions ({names}), which can disagree about the "
            "same response. Choose one with the question column before training"
        )


# --- Preferences -------------------------------------------------------------------------


@dataclass(frozen=True)
class _Pair:
    better: str
    worse: str
    strength: float
    better_score: float | None = None
    worse_score: float | None = None


def compared(
    question: Question, answers: Mapping[tuple[str, str | None], Any], place: str, ids: list[str]
) -> Iterator[tuple[str, str, float]]:
    """Yield pairs of responses, and how much better the first is than the second.

    Args:
        question: A preference, a ranking, or a rating of each response.
        answers: The values of answers, by question and target.
        place: Where the responses are: "turns/2/" in a conversation with models, or "".
        ids: The ids of the responses, in the order of the item.
    """
    if question.type == "rating":
        about = {i: answers.get((question.id, f"{place}responses/{i}")) for i in ids}
        sign = -1 if (question.weight or 0) < 0 else 1
        for (a, one), (b, other) in combinations(about.items(), 2):
            if one is not None and other is not None:
                yield a, b, (one - other) * sign
        return
    value = answers.get((question.id, place.removesuffix("/") or None))
    if value is None or len(ids) < 2:
        return
    if question.type == "preference":
        yield ids[0], ids[1], -value
        return
    places = {i: n for n, group in enumerate(value) for i in group}
    for a, b in combinations([i for i in ids if i in places], 2):
        yield a, b, places[b] - places[a]


def _pairs(
    question: Question, answers: Answers, ids: list[str], archive: Archive
) -> Iterator[_Pair]:
    """Yield the pairs of responses that a question puts in order."""
    values = {key: data["value"] for key, data in answers.items()}
    for a, b, by in compared(question, values, "", ids):
        better, worse = (a, b) if by > 0 else (b, a)
        if by:
            scores = (values.get((question.id, f"responses/{i}")) for i in (better, worse))
            yield _Pair(better, worse, abs(by), *scores)
        elif question.type == "preference":
            archive.leave_out(_TIE)
        else:
            archive.warn(_TIE)


_TIE = "Left out: a tie between two responses"


def _votes(record: Record, question: Question, ids: list[str]) -> dict[frozenset[str], list[Any]]:
    """Return how much better people found one response than another, by the two.

    Everybody who compared them counts, and a reviewer who changed the answer, but no model.
    """
    found: dict[frozenset[str], list[Any]] = {}
    for source in record.everybody:
        if source.is_skipped or not (
            source.stage == "annotate" or (source.stage == "review" and source.is_final)
        ):
            continue
        values = {
            (x.class_id, x.data.get("target")): x.data["value"]
            for x in source.labels
            if x.kind is Kind.ANSWER
        }
        for a, b, by in compared(question, values, "", ids):
            found.setdefault(frozenset((a, b)), []).append((a, by))
    return found


def _decided_by(record: Record) -> str | None:
    """Return who had the last word: a person who compared, a reviewer, or a model alone."""
    stages = {s.stage: s for s in record.everybody if not s.is_skipped}
    if "review" in stages:
        return "reviewer"
    final = next((s for s in record.everybody if s.is_final), None)
    if final is not None:
        return "model" if final.stage == "suggest" else "person"
    return "person" if "annotate" in stages else "model" if stages else None


_PREFERENCE_NOTES = """
Each row is a pair of responses to the same prompt, for DPO and reward models.

- `strength` says how clear the choice was: 1 to 3 for a preference question, the number of
  places between them for a ranking, the difference in points for ratings. RewardTrainer uses it
  as the margin of its loss when you rename the column to `margin`.
- `source` is the type of question the pair comes from. A label schema with several types gives
  pairs from the most direct one: preference, then ranking, then ratings of each response.
- `chosen_score` and `rejected_score` are the ratings, when there are any.
- `chosen_first` says whether the chosen response stands before the other in the item. The files
  people compare often have a fixed order, such as the old model first. With `strength` it gives
  back the preference: -3 is strength 3 and chosen first.
- `reason` calls the responses A and B, as people saw them. The order was random for each task:
  `chosen_letter` and `rejected_letter` say which was which.
- `votes_chosen`, `votes_rejected` and `votes_tie` say how many people preferred the chosen one, the
  rejected one, and neither. Everybody who compared them counts, and a reviewer who changed the
  answer counts once more. Models never count.
- `mean_strength` is the average of what these people said, with what spoke for the rejected one
  below zero and ties as 0.
- `decided_by` says who had the last word: `person`, `reviewer` when one accepted or changed it, or
  `model` when nobody looked at it.

Ties are left out. Where a prompt has pictures, the content of every message is a list of parts, and
`images` has the pictures in their order, for DPOTrainer. RewardTrainer of TRL takes only text.
"""
_REWRITTEN_NOTES = """
Where a person wrote a better answer than a model, there is one more row: `source` is `rewritten`,
their answer is chosen, and the one it took the place of is rejected. It has no `strength`. An
answer about the whole item is better than each of the responses.
"""


class _Preference:
    """Writes prompt, chosen and rejected."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._questions = (
            _asked(info.schema, "item", "preference")
            or _asked(info.schema, "item", "ranking")
            or _asked(info.schema, "response", "rating")
        )
        self._rewriting = _Rewriting(info.schema)
        is_rewriting = bool(self._rewriting.questions or (info.talk or {}).get("rewrite"))
        if not self._questions and not is_rewriting:
            archive.warn(
                "Nothing to export: no question compares, ranks or rates responses, or asks for a "
                "better answer"
            )
        _warn_when_mixed(archive, self._questions)
        columns = {
            "prompt": MESSAGES,
            "chosen": MESSAGES,
            "rejected": MESSAGES,
            "tools": pa.list_(JSON),
            "images": IMAGES,
            "strength": NUMBER,
            "votes_chosen": WHOLE,
            "votes_rejected": WHOLE,
            "votes_tie": WHOLE,
            "mean_strength": NUMBER,
            "decided_by": TEXT,
            "source": TEXT,
            "question": TEXT,
            "reason": TEXT,
            "chosen_id": TEXT,
            "rejected_id": TEXT,
            "chosen_first": YES_NO,
            "chosen_letter": TEXT,
            "rejected_letter": TEXT,
            "chosen_model": TEXT,
            "rejected_model": TEXT,
            "chosen_score": NUMBER,
            "rejected_score": NUMBER,
        }
        self._columns = columns
        self._leave_out_if, self._min_votes = info.leave_out_if, info.min_votes
        used = [*self._questions, *self._rewriting.questions]
        used += [q for q in info.schema.questions if q.id == info.leave_out_if]
        self._unused = Unused(archive, info.schema, used)
        notes = _PREFERENCE_NOTES + _SIGN_RULE
        notes += (_TALK_NOTES if info.talk else "") + (_REWRITTEN_NOTES if is_rewriting else "")
        self._table = Table(archive, info.name, columns, notes, optional=frozenset({"tools"}))

    def add(self, record: Record) -> None:
        self._unused.look(record)
        said = answers_of(record).get((self._leave_out_if or "", None))
        for part in _turn_by_turn(record):
            self._add(part, is_neither=said is not None and said["value"] is True)

    def _add(self, record: Record, *, is_neither: bool) -> None:
        chat = _chat(record, self._archive)
        if chat is None:
            return
        answers = answers_of(record)
        letters = _letters(record)
        for row in self._rewritten(record, chat, answers, letters):
            shared = {"tools": chat.tools, "images": chat.images}
            self._table.add(record, dict.fromkeys(self._columns) | shared | row)
        targets = list(chat.responses)
        if not self._questions or (record.turns and len(targets) < 2):
            return
        if not any((q.id, t) in answers for q in self._questions for t in (None, *targets)):
            self._archive.warn("Left out: a chat whose responses nobody compared")
        if is_neither:
            self._archive.leave_out("Left out: responses of which neither is good enough")
            return
        ids = [_id(t) for t in targets]
        for question in self._questions:
            votes = _votes(record, question, ids)
            for pair in _pairs(question, answers, ids, self._archive):
                row = self._row(chat, question, answers, pair, letters)
                said = votes.get(frozenset((pair.better, pair.worse)), [])
                by = [value if first == pair.better else -value for first, value in said]
                counted = {
                    "votes_chosen": sum(v > 0 for v in by),
                    "votes_rejected": sum(v < 0 for v in by),
                    "votes_tie": sum(v == 0 for v in by),
                    "mean_strength": sum(by) / len(by) if by else None,
                    "decided_by": _decided_by(record),
                }
                if counted["votes_chosen"] < self._min_votes:
                    self._archive.warn(
                        f"Left out: a pair on which fewer than {self._min_votes} people agree"
                    )
                    continue
                self._table.add(record, row | counted)

    def _rewritten(
        self, record: Record, chat: _Chat, answers: Answers, letters: dict[str, str]
    ) -> Iterator[dict[str, Any]]:
        """Prefer what a person wrote to the answer that it takes the place of."""
        found: list[tuple[str, tuple[str, str | None] | None]] = []
        if record.turns and record.turns[0]["rewritten"]:
            turn = record.turns[0]
            found.append((f"responses/{turn['chosen']}", (turn["rewritten"], None)))
        found += [(t, self._rewriting.of("response", t, answers)) for t in chat.responses]
        found += [(t, self._rewriting.of("item", None, answers)) for t in chat.responses]
        for target, new in found:
            if new is None or target not in chat.responses:
                continue
            better = _with_answer(chat.responses[target], new[0])
            if better != chat.responses[target]:
                yield {
                    "prompt": chat.prompt,
                    "chosen": better,
                    "rejected": chat.responses[target],
                    "source": "rewritten",
                    "question": new[1],
                    "rejected_id": _id(target),
                    "rejected_letter": letters.get(_id(target)),
                    "rejected_model": chat.models[target],
                }
        for i, message in enumerate(chat.prompt):
            new = self._rewriting.of("message", f"messages/{i}", answers)
            better = message | {"content": new[0]} if new else message
            if new and i and better != message:
                yield {
                    "prompt": chat.prompt[:i],
                    "chosen": [better],
                    "rejected": [message],
                    "images": chat.images[: _images_in(chat.prompt[:i])],
                    "source": "rewritten",
                    "question": new[1],
                }

    @staticmethod
    def _row(
        chat: _Chat,
        question: Question,
        answers: Answers,
        pair: _Pair,
        letters: dict[str, str],
    ) -> dict[str, Any]:
        order = [_id(target) for target in chat.responses]
        better, worse = f"responses/{pair.better}", f"responses/{pair.worse}"
        return {
            "prompt": chat.prompt,
            "chosen": chat.responses[better],
            "rejected": chat.responses[worse],
            "tools": chat.tools,
            "images": chat.images,
            "strength": pair.strength,
            "source": question.type,
            "question": question.id,
            "reason": answers.get((question.id, None), {}).get("note"),
            "chosen_id": pair.better,
            "rejected_id": pair.worse,
            "chosen_first": order.index(pair.better) < order.index(pair.worse),
            "chosen_letter": letters.get(pair.better),
            "rejected_letter": letters.get(pair.worse),
            "chosen_model": chat.models[better],
            "rejected_model": chat.models[worse],
            "chosen_score": pair.better_score,
            "rejected_score": pair.worse_score,
        }

    def finish(self) -> None:
        self._table.finish()


# --- Good or bad, one response at a time -------------------------------------------------

_KTO_NOTES = """
Each row is one response and whether it is good, for KTO.

`label` is the answer to a yes or no question, or whether a rating is above the middle of its
scale. A rating exactly in the middle says neither and is left out. `score` is the rating, and
`answer` what was answered, as text.
"""


class _Kto:
    """Writes prompt, completion and label."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._questions = _asked(info.schema, "response", "boolean", "rating")
        if not self._questions:
            archive.warn("Nothing to export: no yes or no question or rating is about responses")
        _warn_when_mixed(archive, self._questions)
        columns = {
            "prompt": MESSAGES,
            "completion": MESSAGES,
            "label": YES_NO,
            "tools": pa.list_(JSON),
            "images": IMAGES,
            "question": TEXT,
            "score": NUMBER,
            "answer": TEXT,
            "reason": TEXT,
            "response_id": TEXT,
            "model": TEXT,
        }
        self._unused = Unused(archive, info.schema, self._questions)
        notes = _KTO_NOTES + _SIGN_RULE + (_TALK_NOTES if info.talk else "")
        self._table = Table(archive, info.name, columns, notes, optional=frozenset({"tools"}))

    def add(self, record: Record) -> None:
        self._unused.look(record)
        for part in _turn_by_turn(record):
            self._add(part)

    def _add(self, record: Record) -> None:
        chat = _chat(record, self._archive)
        if chat is None:
            return
        answers = answers_of(record)
        for question in self._questions:
            for target, response in chat.responses.items():
                answer = answers.get((question.id, target))
                if answer is None:
                    self._archive.warn(f"Left out: a response without an answer to {question.id}")
                    continue
                good = quality(question, answer["value"])
                if good is None or good == 0.5:
                    self._archive.leave_out("Left out: a rating in the middle of its scale")
                    continue
                row = {
                    "prompt": chat.prompt,
                    "completion": response,
                    "label": good > 0.5,
                    "tools": chat.tools,
                    "images": chat.images,
                    "question": question.id,
                    "score": None if question.type == "boolean" else answer["value"],
                    "answer": as_text(answer["value"]),
                    "reason": answer.get("note"),
                    "response_id": _id(target),
                    "model": chat.models[target],
                }
                self._table.add(record, row)

    def finish(self) -> None:
        self._table.finish()


# --- Conversations to learn from ---------------------------------------------------------

_SFT_NOTES = """
Each row is a conversation that people accepted or rewrote, for supervised fine-tuning.

Which responses count:

1. Rewritten: a person wrote a better answer. The label schema says which questions ask for one;
   remarks are not among them. The new text takes the place of the last answer in the response.
   One about the whole item is an answer of its own.
2. Accepted: at least one yes or no question or rating about the response was answered, and all
   of the answers are good: yes, or in the top quarter of the scale, such as 4 or 5 of 5.

A chat without responses counts as a whole in the same way, by the questions about the item and
about its messages. Better answers take the place of the messages they are about. When something
else in the chat was judged not good, it ends with the last better answer before that.

Preferences and rankings do not count: the better of two bad answers is still bad. `source` says
which rule applied.
"""
_WHOLE_NOTES = """
These are conversations that people held with models. A row is one of them as it went on: what the
person wrote, and at every turn the answer they chose, or the one they wrote in its place. It ends
before the first answer that was judged not good and that nobody rewrote, and a conversation whose
questions at the end say that it was not good is left out. `source` is `rewritten` when a person
wrote at least one of the answers, `accepted` when all judged answers are good, and `chosen` when
nobody judged them one by one. `model` is empty when several models wrote the answers.
"""


class _Sft:
    """Writes messages, and the tools that were available."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        judged = ("boolean", "rating")
        self._judging = {
            s: _asked(info.schema, s, *judged) for s in ("item", "message", "response")
        }
        self._rewriting = _Rewriting(info.schema)
        self._comparing = _asked(info.schema, "item", "preference")
        used = [*chain(*self._judging.values()), *self._rewriting.questions]
        if not used and not info.talk:
            archive.warn("Nothing to export: no question accepts, rates or rewrites an answer")
        columns = {
            "messages": MESSAGES,
            "tools": pa.list_(JSON),
            "images": IMAGES,
            "source": TEXT,
            "response_id": TEXT,
            "model": TEXT,
        }
        notes = (_WHOLE_NOTES if info.talk else _SFT_NOTES) + _SIGN_RULE
        self._unused = Unused(archive, info.schema, used)
        self._table = Table(archive, info.name, columns, notes, optional=frozenset({"tools"}))

    def add(self, record: Record) -> None:
        self._unused.look(record)
        if record.turns is not None:
            self._add_talk(record, record.turns)
            return
        chat = _chat(record, self._archive, needs_prompt=False)
        if chat is None:
            return
        answers = answers_of(record)
        shared = {"tools": chat.tools, "images": chat.images}
        ideal = self._rewrite("item", None, answers)
        if ideal and chat.prompt and chat.prompt[-1]["role"] != "assistant":
            messages = [*chat.prompt, {"role": "assistant", "content": ideal}]
            row = {"messages": messages, "source": "rewritten", "response_id": None, "model": None}
            self._table.add(record, row | shared)
        for target, response in chat.responses.items():
            new = self._rewrite("response", target, answers)
            if new:
                messages, source = [*chat.prompt, *_with_answer(response, new)], "rewritten"
            elif self._accepted("response", target, answers):
                messages, source = [*chat.prompt, *response], "accepted"
            else:
                about = [q.id for q in self._judging["response"]]
                self._archive.leave_out(
                    "Left out: a response that nobody accepted or rewrote",
                    sum((q, target) in answers for q in about),
                )
                continue
            row = {
                "messages": messages,
                "source": source,
                "response_id": _id(target),
                "model": chat.models[target],
            }
            self._table.add(record, row | shared)
        if not chat.responses and not ideal:
            self._add_whole(record, chat.prompt, answers, shared)

    def _add_talk(self, record: Record, turns: list[dict[str, Any]]) -> None:
        """Write a conversation with models as it went on, as far as its answers are good."""
        content, answers = record.item.content or {}, answers_of(record)
        images: list[str] = []
        messages = _messages(content.get("messages") or [], record, self._archive, images)
        if messages is None:
            return
        turns = [*turns[:-1], self._ending(turns[-1], f"turns/{len(turns) - 1}", answers)]
        verdicts, models, was_rewritten = [self._accepted("item", None, answers)], set(), False
        for n, turn in enumerate(turns):
            target = f"turns/{n}/responses/{turn['chosen']}"
            new = turn["rewritten"] or self._rewrite("response", target, answers)
            verdict = None if new else self._accepted("response", target, answers)
            if turn["chosen"] is None or verdict is False:
                break
            if turn["message"] is not None:
                messages.append({"role": "user", "content": turn["message"]})
            messages.append({"role": "assistant", "content": new or _said(turn)})
            verdicts.append(verdict)
            was_rewritten |= bool(new)
            models.add(_answer_in(turn).get("model"))
        if verdicts[0] is False or not models:
            self._archive.leave_out(
                "Left out: a conversation that was judged not good", len(record.labels)
            )
            return
        source = "accepted" if True in verdicts else "chosen"
        row = {
            "messages": messages,
            "tools": content.get("tools") or None,
            "images": images,
            "source": "rewritten" if was_rewritten else source,
            "response_id": None,
            "model": models.pop() if len(models) == 1 else None,
        }
        self._table.add(record, row)

    def _ending(self, turn: dict[str, Any], target: str, answers: Answers) -> dict[str, Any]:
        """Return the last turn with the better answer, which a reviewer can have changed.

        In the turns before it, what was said next belongs to the answer that was chosen then.
        """
        for question in self._comparing:
            value = answers.get((question.id, target), {}).get("value")
            ids = [r["id"] for r in turn["responses"] if not r.get("problem")]
            if value and len(ids) > 1 and not turn["rewritten"]:
                return turn | {"chosen": ids[value > 0]}
        return turn

    def _add_whole(
        self, record: Record, messages: list[Message], answers: Answers, shared: dict[str, Any]
    ) -> None:
        """Write a conversation without separate responses when its answers are all good."""
        messages, rewritten = list(messages), 0  # how many end with the last better answer
        verdicts = [self._accepted("item", None, answers)]
        for i, message in enumerate(messages):
            if new := self._rewrite("message", f"messages/{i}", answers):
                if False not in verdicts[1:]:
                    messages[i], rewritten = message | {"content": new}, i + 1
                else:
                    self._archive.leave_out("Left out: a better answer that comes after a bad one")
            else:
                verdicts.append(self._accepted("message", f"messages/{i}", answers))
        if False in verdicts:
            messages = messages[:rewritten]
        has_answer = any(m["role"] == "assistant" for m in messages)
        if not has_answer or not (rewritten or True in verdicts):
            self._archive.leave_out(
                "Left out: a chat that nobody accepted or rewrote", len(record.labels)
            )
            return
        source = "rewritten" if rewritten else "accepted"
        row = {"messages": messages, "source": source, "response_id": None, "model": None}
        kept = {"images": shared["images"][: _images_in(messages)]}
        self._table.add(record, row | shared | kept)

    def _rewrite(self, scope: str, target: str | None, answers: Answers) -> str | None:
        new = self._rewriting.of(scope, target, answers)
        return new[0] if new else None

    def _accepted(self, scope: str, target: str | None, answers: Answers) -> bool | None:
        """Return whether all answers are good, or None when there are none."""
        found = [
            quality(q, answers[q.id, target]["value"])
            for q in self._judging[scope]
            if (q.id, target) in answers
        ]
        return all(f is not None and f >= _GOOD_ENOUGH for f in found) if found else None

    def finish(self) -> None:
        self._table.finish()


def _with_answer(response: list[Message], text: str) -> list[Message]:
    """Replace the last thing the assistant said, and keep the steps that led to it."""
    last = max((i for i, m in enumerate(response) if m["role"] == "assistant"), default=None)
    if last is None:
        return [*response, {"role": "assistant", "content": text}]
    return [*response[:last], {"role": "assistant", "content": text}]


# --- Steps -------------------------------------------------------------------------------

_PROCESS_NOTES = """
Each row is a conversation cut into steps with a verdict on each, for process reward models.

- The steps are the messages of the assistant that a question about messages was answered for,
  with yes or no or with a rating. `completions` holds their text.
- `labels` says whether each step is good: yes, or a rating in the upper half of its scale. The
  middle counts as good, as in PRM800K, where 0 is a step that is right but does not help.
- `answers` holds the answers themselves as text, to draw the line elsewhere: true, false or the
  rating. `positions` says which message of the chat each step is, counted from 0.
- `prompt` is the text of everything before the first step, with a blank line between messages.
- Steps count up to the first one without an answer, because graders usually stop at the first
  mistake.
- A step that only calls tools is written as the JSON of its calls.
- These are the columns of PRMTrainer, which TRL has up to version 1.13 as `trl.experimental.prm`.
  Later versions of TRL have no trainer for steps.
"""


class _Process:
    """Writes prompt, completions and labels, all as text: PRMTrainer takes no messages."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._questions = _asked(info.schema, "message", "boolean", "rating")
        if not self._questions:
            archive.warn("Nothing to export: no yes or no question or rating is about messages")
        _warn_when_mixed(archive, self._questions)
        columns = {
            "prompt": TEXT,
            "completions": pa.list_(TEXT),
            "labels": pa.list_(YES_NO),
            "answers": pa.list_(TEXT),
            "positions": pa.list_(WHOLE),
            "question": TEXT,
        }
        self._unused = Unused(archive, info.schema, self._questions)
        self._table = Table(archive, info.name, columns, _PROCESS_NOTES + _SIGN_RULE)

    def add(self, record: Record) -> None:
        self._unused.look(record)
        messages = _messages(
            (record.item.content or {}).get("messages") or [], record, self._archive
        )
        if messages is None:
            return
        answers = answers_of(record)
        steps = [i for i, m in enumerate(messages) if m["role"] == "assistant"]
        for question in self._questions:
            verdicts = [answers.get((question.id, f"messages/{i}")) for i in steps]
            count = verdicts.index(None) if None in verdicts else len(verdicts)
            judged = steps[:count]
            if lost := len(verdicts[count:]) - verdicts[count:].count(None):
                self._archive.leave_out(
                    "Left out: a judged step that comes after one without an answer", lost
                )
            if not judged:
                self._archive.warn(
                    f"Left out: a chat whose first step has no answer to {question.id}"
                )
                continue
            for _ in steps[count:]:
                self._archive.warn("Left out {n steps} after the last one that has an answer")
            if judged[-1] - judged[0] >= count:
                self._archive.warn(
                    "Left out: messages between the steps, such as the results of tools"
                )
            before = [m.get("content") for m in messages[: judged[0]]]
            values = [v["value"] for v in verdicts[:count] if v is not None]
            row = {
                "prompt": "\n\n".join(text for text in before if text),
                "completions": [_as_step(messages[i]) for i in judged],
                "labels": [(quality(question, v) or 0) >= 0.5 for v in values],
                "answers": [as_text(v) for v in values],
                "positions": judged,
                "question": question.id,
            }
            self._table.add(record, row)

    def finish(self) -> None:
        self._table.finish()


def _as_step(message: Message) -> str:
    calls = [c["function"] for c in message.get("tool_calls") or []]
    parts = [message.get("content"), *(json.dumps(c, ensure_ascii=False) for c in calls)]
    return "\n".join(p for p in parts if p)


# --- Rubrics -----------------------------------------------------------------------------

_RUBRIC_NOTES = """
Each row is one response with every criterion it was graded on, for reward models and judges.

- `criteria` lists every question about responses, and every criterion that came with the item.
  `title` is the question or the words of the criterion, and `group` the heading of the question or
  what was asked about the criterion. `answer` is the answer as text: true or false, a number, or
  the ids of the chosen options with | between them. It is empty when nobody answered.
- `points` of a criterion is what its answer adds: the whole weight for yes, and for ratings and
  numbers the part of it that is their place on the scale. With a weight below zero it takes points
  away. Text, options and criteria without a weight have no points.
- `score` of the row is the points reached divided by the sum of the weights above zero, and never
  below 0. That is the rule of HealthBench, and what people see while they grade. Criteria without
  an answer are not counted, and without a weight above zero there is no score.
- `scores` is the same for each group.
"""

_CRITERION = pa.struct(
    [
        ("id", TEXT),
        ("title", TEXT),
        ("group", TEXT),
        ("type", TEXT),
        ("weight", NUMBER),
        ("answer", TEXT),
        ("points", NUMBER),
        ("reason", TEXT),
    ]
)
_GROUP = pa.struct([("group", TEXT), ("score", NUMBER), ("answered", WHOLE), ("criteria", WHOLE)])


def as_text(value: Any) -> str | None:
    """Return the value of an answer as text."""
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, list):
        return "|".join(map(str, value))
    return f"{value:g}"


def rubric_score(criteria: list[dict[str, Any]]) -> float | None:
    """Return the score of a response, see agreement.share_of_points."""
    score = share_of_points(
        (c["weight"], c["points"] / c["weight"]) for c in criteria if c["points"] is not None
    )
    return None if score is None else round(score, 6)


class _Rubric:
    """Writes every response with its criteria and scores."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._questions = [q for q in info.schema.questions if q.scope in ("response", "criterion")]
        if not self._questions:
            archive.warn("Nothing to export: no question is about responses or their criteria")
        columns = {
            "prompt": MESSAGES,
            "response": MESSAGES,
            "images": IMAGES,
            "criteria": pa.list_(_CRITERION),
            "scores": pa.list_(_GROUP),
            "score": NUMBER,
            "response_id": TEXT,
            "model": TEXT,
        }
        self._unused = Unused(archive, info.schema, self._questions)
        notes = _RUBRIC_NOTES + (_TALK_NOTES if info.talk else "")
        self._table = Table(archive, info.name, columns, notes)

    def add(self, record: Record) -> None:
        self._unused.look(record)
        for part in _turn_by_turn(record) if self._questions else ():
            self._add(part)

    def _add(self, record: Record) -> None:
        chat = _chat(record, self._archive, needs_prompt=False)
        if chat is None:
            return
        answers, rubric = answers_of(record), (record.item.content or {}).get("rubric") or []
        for target, response in chat.responses.items():
            criteria = [
                row
                for q in self._questions
                for row in (
                    (self._item_criterion(q, c, answers, target) for c in rubric)
                    if q.scope == "criterion"
                    else [self._criterion(q, answers.get((q.id, target)))]
                )
            ]
            groups = dict.fromkeys(c["group"] for c in criteria)
            if all(c["answer"] is None for c in criteria):
                self._archive.warn("Left out: a response that nobody graded")
                continue
            row = {
                "prompt": chat.prompt,
                "response": response,
                "images": chat.images,
                "criteria": criteria,
                "scores": [self._group(g, criteria) for g in groups],
                "score": rubric_score(criteria),
                "response_id": _id(target),
                "model": chat.models[target],
            }
            self._table.add(record, row)

    def _item_criterion(
        self, question: Question, criterion: dict[str, Any], answers: Answers, target: str
    ) -> dict[str, Any]:
        """Return what was said about a criterion that came with the item."""
        asked = question.model_copy(
            update={
                "id": criterion["id"],
                "title": criterion["criterion"],
                "group": question.title,
                "weight": criterion.get("points", 1),
            }
        )
        return self._criterion(
            asked, answers.get((question.id, f"{target}/criteria/{criterion['id']}"))
        )

    @staticmethod
    def _criterion(question: Question, answer: dict[str, Any] | None) -> dict[str, Any]:
        value = answer["value"] if answer else None
        share = None if value is None or not question.weight else _share_of_scale(question, value)
        return {
            "id": question.id,
            "title": question.title,
            "group": question.group,
            "type": question.type,
            "weight": question.weight,
            "answer": as_text(value),
            "points": None if share is None else share * (question.weight or 0),
            "reason": answer.get("note") if answer else None,
        }

    @staticmethod
    def _group(group: str | None, criteria: list[dict[str, Any]]) -> dict[str, Any]:
        members = [c for c in criteria if c["group"] == group]
        answered = sum(c["answer"] is not None for c in members)
        score = rubric_score(members)
        return {"group": group, "score": score, "answered": answered, "criteria": len(members)}

    def finish(self) -> None:
        self._table.finish()


# --- Prompts with a rubric, to train with rewards ----------------------------------------

_VERL_NOTES = """
Each row is a prompt with its rubric, for reinforcement learning with verl, and the columns are
those that verl reads. Give train.parquet as `data.train_files`.

- `reward_model` has the style `rubric`, the reference answer as `ground_truth`, and `rubrics`: what
  an answer is judged by, each with its points.
- verl has no reward function for rubrics, and gives yours only `data_source`, the answer, the
  ground truth and `extra_info`. So `extra_info` holds the rubric again. Write a function that asks
  a model for each criterion whether the answer meets it, and name its file with
  `custom_reward_function.path`:

```python
def compute_score(data_source, solution_str, ground_truth, extra_info):
    rubric = extra_info["rubrics"]
    met = [ask_your_judge(extra_info["question"], solution_str, c["criterion"]) for c in rubric]
    reached = sum(c["points"] for c, is_met in zip(rubric, met) if is_met)
    return max(reached / sum(max(c["points"], 0) for c in rubric), 0)
```

- `extra_info.graded` has the responses that people judged by the same rubric, each with its score
  and which criteria it meets, in the order of the rubric. Try your judge on them before you train.
- In TRL, a reward function gets every column of the dataset, so the same file works there.
"""

_VERL_CRITERION = pa.struct(
    [("criterion", TEXT), ("description", TEXT), ("points", NUMBER), ("tags", pa.list_(TEXT))]
)
_GRADED = pa.struct(
    [
        ("response_id", TEXT),
        ("model", TEXT),
        ("response", TEXT),
        ("score", NUMBER),
        ("criteria_met", pa.list_(YES_NO)),
    ]
)


class _Verl:
    """Writes prompt, reward_model and extra_info."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive, self._name = archive, info.name
        self._question = next(iter(_asked(info.schema, "criterion", "boolean")), None)
        self._unused = Unused(archive, info.schema, [self._question] if self._question else [])
        self._schema = info.schema
        self._rows: dict[str, int] = {}
        columns = {
            "data_source": TEXT,
            "prompt": MESSAGES,
            "ability": TEXT,
            "reward_model": pa.struct(
                [("style", TEXT), ("ground_truth", TEXT), ("rubrics", pa.list_(_VERL_CRITERION))]
            ),
            "extra_info": pa.struct(
                [
                    ("split", TEXT),
                    ("index", WHOLE),
                    ("question", TEXT),
                    ("rubrics", pa.list_(_VERL_CRITERION)),
                    ("graded", pa.list_(_GRADED)),
                ]
            ),
        }
        self._table = Table(archive, info.name, columns, _VERL_NOTES)

    def add(self, record: Record) -> None:
        record = with_written(record, self._schema)
        self._unused.look(record)
        content = record.item.content or {}
        chat = _chat(record, self._archive)
        if chat is None:
            return
        if not content.get("rubric") or not chat.prompt or chat.images:
            self._archive.warn(
                "Left out {n items} without criteria, or with pictures in the prompt"
            )
            return
        rubric = [
            {k: c.get(k) for k in ("criterion", "description")}
            | {"points": c.get("points", 1), "tags": c.get("tags") or []}
            for c in content["rubric"]
        ]
        split = split_of(record)
        index = self._rows[split] = self._rows.get(split, -1) + 1
        row = {
            "data_source": self._name,
            "prompt": chat.prompt,
            "ability": "rubric",
            "reward_model": {
                "style": "rubric",
                "ground_truth": content.get("reference") or "",
                "rubrics": rubric,
            },
            "extra_info": {
                "split": split,
                "index": index,
                "question": plain_text(chat.prompt[-1].get("content")),
                "rubrics": rubric,
                "graded": list(self._graded(record, chat)),
            },
        }
        self._table.add(record, row)

    def _graded(self, record: Record, chat: _Chat) -> Iterator[dict[str, Any]]:
        """Yield the responses whose criteria were all answered."""
        if self._question is None:
            return
        answers = {asked: data["value"] for asked, data in answers_of(record).items()}
        content = record.item.content or {}
        scores = criteria_scores(self._question, content, answers)
        for target, said in chat.responses.items():
            met = [
                answers.get((self._question.id, f"{target}/criteria/{c['id']}"))
                for c in content["rubric"]
            ]
            if None in met:
                self._archive.warn("Left out the grades of {n responses} that are not complete")
                continue
            yield {
                "response_id": _id(target),
                "model": chat.models[target],
                "response": said[-1].get("content") if said else "",
                "score": scores.get(target),
                "criteria_met": met,
            }

    def finish(self) -> None:
        self._table.finish()


# --- Registration ------------------------------------------------------------------------


def _offer(
    format_id: str,
    name: str,
    description: str,
    writer: type[Writer],
    reader: Callable[[Source], Iterator[ImportItem]] | None = None,
    *,
    holds_turns: bool = True,
    counts_votes: bool = False,
) -> None:
    register(
        Format(
            id=format_id,
            name=name,
            description=f"{description} JSON Lines and Parquet, ready for load_dataset.",
            modalities=frozenset({Modality.CHAT}),
            kinds=frozenset({Kind.ANSWER}),
            writer=writer,
            reader=reader,
            holds_turns=holds_turns,
            counts_votes=counts_votes,
            uses_ids=True,
            how_to_load=(
                "The folder is a dataset as Hugging Face stores them.\n\n"
                "    from datasets import load_dataset\n"
                '    rows = load_dataset(".")        # the Parquet files\n'
                '    rows = load_dataset("jsonl")    # the same as JSON Lines'
            ),
        )
    )


_offer(
    "trl_preference",
    "TRL preference (DPO, reward models)",
    "prompt, chosen and rejected, from preferences, rankings or ratings of responses, and from "
    "better answers that people wrote, with the votes of everybody who compared.",
    _Preference,
    read_preferences,
    counts_votes=True,
)
_offer(
    "trl_kto",
    "TRL unpaired preference (KTO)",
    "prompt, completion and label, from yes or no questions and ratings of each response.",
    _Kto,
    read_verdicts,
)
_offer(
    "trl_sft",
    "TRL conversations (SFT)",
    "messages and tools, from responses that people accepted (every answer is yes or in the top "
    "quarter of the scale) or rewrote.",
    _Sft,
)
_offer(
    "trl_process",
    "TRL stepwise supervision (process reward models)",
    "prompt, completions and labels, from yes or no questions and ratings of each message.",
    _Process,
    read_steps,
    holds_turns=False,
)
_offer(
    "rubric",
    "Rubric grades",
    "Every response with its criteria, weights, answers, reasons and scores.",
    _Rubric,
)
_offer(
    "verl",
    "verl prompts with a rubric (reinforcement learning)",
    "prompt, reward_model and extra_info, with the criteria of each prompt and the responses that "
    "people judged by them.",
    _Verl,
    holds_turns=False,
)
