"""Files for training language models, in the shapes that Hugging Face TRL documents.

Every row says which item, question and response it comes from, so it can be filtered and
checked. Chats without what a format needs are left out and counted. training_files.py reads them.
"""

import contextlib
import json
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from itertools import chain, combinations
from typing import Any

import pyarrow as pa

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
from openannotate_server.formats.language import answers_of, plain_text
from openannotate_server.formats.tables import (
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


def _messages(raw: list[Any], record: Record, archive: Archive) -> list[Message] | None:
    """Return messages with the fields training uses, or None when they hold more than text."""
    found = []
    for message in raw:
        content = plain_text(message.get("content"))
        if content is None:
            archive.leave_out(
                "Left out: a chat with images or other parts that are not text", len(record.labels)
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


def _chat(record: Record, archive: Archive, *, needs_prompt: bool = True) -> _Chat | None:
    """Read a chat, or return None and say why it cannot be used."""
    content = record.item.content or {}
    raw = content.get("responses") or []
    prompt = _messages(content.get("messages") or [], record, archive)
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
    return _Chat(prompt, responses, models, content.get("tools") or None)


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
        labels = [
            replace(x, data=x.data | {"target": about})
            for x in record.labels
            if (about := _within(x, f"turns/{n}")) != ""
        ]
        item = replace(record.item, content=content)
        yield replace(record, item=item, labels=labels, turns=[turn], turn=n)
        before.append({"role": "assistant", "content": _said(turn)})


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


def quality(question: Question, value: Any) -> float | None:
    """Return an answer as a number from 0, worst, to 1, best, or None when it says neither."""
    if question.type == "boolean":
        share = float(value)
    elif question.type in ("rating", "number"):
        if question.min is None or question.max is None or question.max <= question.min:
            return None
        share = (value - question.min) / (question.max - question.min)
        share = min(max(share, 0.0), 1.0)
    else:
        return None
    return 1 - share if (question.weight or 0) < 0 else share


def _asked(schema: LabelSchema, scope: str, *types: str) -> list[Question]:
    return [q for q in schema.questions if q.scope == scope and q.type in types]


class _Unused:
    """Reports the labels that a format has no place for, because its rows come from others."""

    def __init__(self, archive: Archive, schema: LabelSchema, used: list[Question]) -> None:
        self._archive = archive
        self._has_rows = bool(used)
        ids = {q.id for q in used}
        self._titles = {q.id: q.title for q in schema.questions if q.id not in ids} if used else {}

    def look(self, record: Record) -> None:
        for label in record.labels:
            if label.kind is not Kind.ANSWER:
                leave_out(self._archive, label.kind)
            elif not self._has_rows:
                self._archive.left_out += 1  # the format has said why
            elif title := self._titles.get(label.class_id):
                self._archive.leave_out(f"Left out {{n answers}} to “{title}”")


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


def _pairs(
    question: Question, answers: Answers, targets: list[str], archive: Archive
) -> Iterator[_Pair]:
    """Yield the pairs of responses that a question puts in order."""
    tie = "Left out: a tie between two responses"
    if question.type == "rating":
        rated = [
            (t, answers[question.id, t]["value"]) for t in targets if (question.id, t) in answers
        ]
        sign = -1 if (question.weight or 0) < 0 else 1
        for (a, score_a), (b, score_b) in combinations(rated, 2):
            if score_a == score_b:
                archive.warn(tie)
            elif (score_a - score_b) * sign > 0:
                yield _Pair(a, b, abs(score_a - score_b), score_a, score_b)
            else:
                yield _Pair(b, a, abs(score_a - score_b), score_b, score_a)
        return
    answer = answers.get((question.id, None))
    if answer is None:
        return
    if question.type == "preference":
        if len(targets) < 2:
            return
        first, second = targets[:2]
        if answer["value"] == 0:
            archive.leave_out(tie)
        elif answer["value"] < 0:
            yield _Pair(first, second, -answer["value"])
        else:
            yield _Pair(second, first, answer["value"])
        return
    places = [
        (place, f"responses/{r}")
        for place, group in enumerate(answer["value"])
        for r in group
        if f"responses/{r}" in targets
    ]
    for (place_a, a), (place_b, b) in combinations(places, 2):
        if place_a == place_b:
            archive.warn(tie)
        else:
            yield _Pair(a, b, place_b - place_a)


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

Ties are left out.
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
            "strength": NUMBER,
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
        used = [*self._questions, *self._rewriting.questions]
        self._unused = _Unused(archive, info.schema, used)
        notes = _PREFERENCE_NOTES + _SIGN_RULE
        notes += (_TALK_NOTES if info.talk else "") + (_REWRITTEN_NOTES if is_rewriting else "")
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
        letters = _letters(record)
        for row in self._rewritten(record, chat, answers, letters):
            self._table.add(record, dict.fromkeys(self._columns) | {"tools": chat.tools} | row)
        targets = list(chat.responses)
        if not self._questions or (record.turns and len(targets) < 2):
            return
        if not any((q.id, t) in answers for q in self._questions for t in (None, *targets)):
            self._archive.warn("Left out: a chat whose responses nobody compared")
        for question in self._questions:
            for pair in _pairs(question, answers, targets, self._archive):
                self._table.add(record, self._row(chat, question, answers, pair, letters))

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
        order = list(chat.responses)
        return {
            "prompt": chat.prompt,
            "chosen": chat.responses[pair.better],
            "rejected": chat.responses[pair.worse],
            "tools": chat.tools,
            "strength": pair.strength,
            "source": question.type,
            "question": question.id,
            "reason": answers.get((question.id, None), {}).get("note"),
            "chosen_id": _id(pair.better),
            "rejected_id": _id(pair.worse),
            "chosen_first": order.index(pair.better) < order.index(pair.worse),
            "chosen_letter": letters.get(_id(pair.better)),
            "rejected_letter": letters.get(_id(pair.worse)),
            "chosen_model": chat.models[pair.better],
            "rejected_model": chat.models[pair.worse],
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
            "question": TEXT,
            "score": NUMBER,
            "answer": TEXT,
            "reason": TEXT,
            "response_id": TEXT,
            "model": TEXT,
        }
        self._unused = _Unused(archive, info.schema, self._questions)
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
            "source": TEXT,
            "response_id": TEXT,
            "model": TEXT,
        }
        notes = (_WHOLE_NOTES if info.talk else _SFT_NOTES) + _SIGN_RULE
        self._unused = _Unused(archive, info.schema, used)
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
        shared = {"tools": chat.tools}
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
        messages = _messages(content.get("messages") or [], record, self._archive)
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
        self._table.add(record, row | shared)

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
        self._unused = _Unused(archive, info.schema, self._questions)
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

- `criteria` lists every question about responses. `answer` is the answer as text: true or
  false, a number, or the ids of the chosen options with | between them. It is empty when nobody
  answered.
- `score` of a criterion goes from 0, worst, to 1, best: yes is 1, and ratings and numbers are
  their place on the scale. Text and options have no score.
- `scores` has the average of each group, weighted by the size of each weight; a criterion
  without a weight counts 1. `score` of the row is the same over all criteria.
"""

_CRITERION = pa.struct(
    [
        ("id", TEXT),
        ("title", TEXT),
        ("group", TEXT),
        ("type", TEXT),
        ("weight", NUMBER),
        ("answer", TEXT),
        ("score", NUMBER),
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


def weighted_score(criteria: list[dict[str, Any]]) -> float | None:
    """Return the average of the scores there are, weighted by the size of the weights."""
    scored = [(abs(c["weight"]), c["score"]) for c in criteria if c["score"] is not None]
    total = sum(weight for weight, _ in scored)
    return round(sum(w * s for w, s in scored) / total, 6) if total else None


class _Rubric:
    """Writes every response with its criteria and scores."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._questions = [q for q in info.schema.questions if q.scope == "response"]
        self._groups = list(dict.fromkeys(q.group for q in self._questions))
        if not self._questions:
            archive.warn("Nothing to export: no question is about responses")
        columns = {
            "prompt": MESSAGES,
            "response": MESSAGES,
            "criteria": pa.list_(_CRITERION),
            "scores": pa.list_(_GROUP),
            "score": NUMBER,
            "response_id": TEXT,
            "model": TEXT,
        }
        self._unused = _Unused(archive, info.schema, self._questions)
        notes = _RUBRIC_NOTES + _SIGN_RULE + (_TALK_NOTES if info.talk else "")
        self._table = Table(archive, info.name, columns, notes)

    def add(self, record: Record) -> None:
        self._unused.look(record)
        for part in _turn_by_turn(record) if self._questions else ():
            self._add(part)

    def _add(self, record: Record) -> None:
        chat = _chat(record, self._archive, needs_prompt=False)
        if chat is None:
            return
        answers = answers_of(record)
        for target, response in chat.responses.items():
            criteria = [self._criterion(q, answers.get((q.id, target))) for q in self._questions]
            if all(c["answer"] is None for c in criteria):
                self._archive.warn("Left out: a response that nobody graded")
                continue
            row = {
                "prompt": chat.prompt,
                "response": response,
                "criteria": criteria,
                "scores": [self._group(g, criteria) for g in self._groups],
                "score": weighted_score(criteria),
                "response_id": _id(target),
                "model": chat.models[target],
            }
            self._table.add(record, row)

    @staticmethod
    def _criterion(question: Question, answer: dict[str, Any] | None) -> dict[str, Any]:
        value = answer["value"] if answer else None
        return {
            "id": question.id,
            "title": question.title,
            "group": question.group,
            "type": question.type,
            "weight": 1.0 if question.weight is None else question.weight,
            "answer": as_text(value),
            "score": None if value is None else quality(question, value),
            "reason": answer.get("note") if answer else None,
        }

    @staticmethod
    def _group(group: str | None, criteria: list[dict[str, Any]]) -> dict[str, Any]:
        members = [c for c in criteria if c["group"] == group]
        answered = sum(c["answer"] is not None for c in members)
        score = weighted_score(members)
        return {"group": group, "score": score, "answered": answered, "criteria": len(members)}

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
    "better answers that people wrote.",
    _Preference,
    read_preferences,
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
    "Every response with its criteria, weights, answers, reasons and weighted scores.",
    _Rubric,
)
