"""Checks labels against a label schema: whether they are valid, and whether anything is missing.

Saving refuses labels that are not valid, because those are bugs in the program that sent them.
Submitting also reports what is missing, because that is work a person still has to do.
"""

import math
import re
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

from pydantic import TypeAdapter, ValidationError

from openannotate_server.labels import (
    Answer,
    Attribute,
    Keypoints,
    Kind,
    LabelSchema,
    Modality,
    ObjectClass,
    Question,
    RelationType,
    Segment,
    ShowIf,
    Track,
    WrittenCriterion,
    parse_payload,
)
from openannotate_server.tiers import wrong_places

_TURN = re.compile(r"turns/\d+")
_RUBRIC = TypeAdapter(list[WrittenCriterion])


class Label(Protocol):
    """What is needed of an annotation, whether it is a table row or a request."""

    id: Any
    class_id: str
    kind: Any
    data: dict[str, Any]
    attributes: dict[str, Any]


@dataclass(frozen=True)
class Missing:
    """Something a person still has to fill in."""

    annotation_id: Any
    field: str
    message: str


def _is_number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)


def value_problem(field: Attribute | Question, value: Any) -> str | None:
    """Return what is wrong with a value for an attribute or question, or None."""
    options = {o.id for o in field.options}
    if field.type == "select":
        is_option = isinstance(value, str) and value in options
        return None if is_option else f"{value!r} is not one of its options"
    if field.type == "multiselect":
        if not isinstance(value, list) or len(set(map(str, value))) != len(value):
            return "must be a list without repeats"
        if unknown := [v for v in value if not isinstance(v, str) or v not in options]:
            return f"{unknown[0]!r} is not one of its options"
        alone = [o.name for o in field.options if o.alone and o.id in value]
        return f"“{alone[0]}” excludes the others" if alone and len(value) > 1 else None
    if field.type == "boolean":
        return None if isinstance(value, bool) else "must be true or false"
    if field.type == "text":
        return None if isinstance(value, str) else "must be text"
    if field.type == "ranking":
        flat = [r for group in value for r in group] if _is_groups(value) else []
        return None if flat and len(set(flat)) == len(flat) else "must be groups of response ids"
    if field.type == "rubric":
        try:
            ids = [c.id for c in _RUBRIC.validate_python(value)]
        except ValidationError as exc:
            first = exc.errors()[0]
            return f"{'.'.join(map(str, first['loc'])) or 'value'}: {first['msg']}"
        return None if len(set(ids)) == len(ids) else "must be criteria with different ids"
    if not _is_number(value):
        return "must be a number"
    if not isinstance(field, Question):
        return None
    if field.type in ("rating", "preference") and value != int(value):
        return "must be a whole number"
    if field.min is not None and value < field.min:
        return f"must be at least {field.min:g}"
    if field.max is not None and value > field.max:
        return f"must be at most {field.max:g}"
    if field.type == "preference" and value == 0 and not field.tie:
        return "must say which one is better"
    return None


def _is_groups(value: Any) -> bool:
    return isinstance(value, list) and all(
        isinstance(g, list) and all(isinstance(r, str) for r in g) for g in value
    )


def is_empty(value: Any) -> bool:
    """Return whether a value stands for no answer."""
    return value is None or value == "" or value == []


def is_shown(show_if: ShowIf | None, value_of: Callable[[str], Any]) -> bool:
    """Return whether a conditional field applies, given the values of the others."""
    if show_if is None:
        return True
    return _is_any_of(value_of(show_if.field), show_if.any_of)


def _is_any_of(value: Any, wanted: Sequence[Any]) -> bool:
    """Return whether an answer, or one of several chosen options, is among these."""
    return any(v in wanted for v in (value if isinstance(value, list) else [value]))


class SchemaChecker:
    """Checks labels against one published label schema."""

    def __init__(self, schema: LabelSchema) -> None:
        self.schema = schema
        self.classes = {c.id: c for c in schema.classes}
        self.questions = {q.id: q for q in schema.questions}
        self.relations = {r.id: r for r in schema.relations}

    def check(self, label: Label, modality: str | None = None) -> dict[str, Any]:
        """Return the payload of a label in its canonical form.

        Args:
            label: What to check.
            modality: What kind of item it is on. Only in time series may a segment name channels,
                only there and in sound may it be a moment, and only there and in a box in time and
                frequency lie between milliseconds.

        Raises:
            ValueError: If the label does not fit the schema. pydantic's ValidationError is one.
        """
        kind = Kind(label.kind)
        if kind is Kind.ANSWER:
            question = self.questions.get(label.class_id)
            if question is None:
                raise ValueError(f"the label schema has no question {label.class_id!r}")
            answer = parse_payload(kind, label.data)
            assert isinstance(answer, Answer)
            if problem := value_problem(question, answer.value):
                raise ValueError(f"{question.id}: {problem}")
            # In a conversation with models, what compares their answers is asked at every turn.
            in_turn = _TURN.fullmatch(answer.target or "") and question.scope == "item"
            if (question.scope == "item") != (answer.target is None) and not in_turn:
                raise ValueError(f"{question.id}: is asked once for each {question.scope}")
            return answer.model_dump(exclude_none=True, mode="json") | {"value": answer.value}
        if kind is Kind.RELATION:
            if label.class_id not in self.relations:
                raise ValueError(f"the label schema has no relation {label.class_id!r}")
            return parse_payload(kind, label.data).model_dump(mode="json")
        if self.is_open(label) and modality != Modality.SERIES:
            payload = parse_payload(kind, label.data)
            assert isinstance(payload, Segment)
            payload.check_for_media()
            return payload.model_dump(exclude_none=True, mode="json")
        found = self.classes.get(label.class_id)
        if found is None:
            raise ValueError(f"the label schema has no class {label.class_id!r}")
        if kind not in found.kinds:
            raise ValueError(f"class {found.id!r} is not labeled with {kind.value}")
        payload = parse_payload(kind, label.data)
        if isinstance(payload, Segment):
            if modality != Modality.SERIES:
                can_be_moment = found.moments and modality != Modality.VIDEO
                payload.check_for_media(can_be_moment=can_be_moment)
            elif payload.low_hz is not None:
                raise ValueError("only labels of sound have a lowest and a highest frequency")
        self.check_attributes(found, label.attributes)
        shapes = [payload]
        if isinstance(payload, Track):
            shapes = [k.shape for k in payload.keyframes]
            for keyframe in payload.keyframes:
                self.check_attributes(found, keyframe.attributes)
        if kind is Kind.KEYPOINTS and found.skeleton:
            known = {p.id for p in found.skeleton.points}
            for shape in shapes:
                assert isinstance(shape, Keypoints)
                if unknown := set(shape.points) - known:
                    raise ValueError(f"class {found.id!r} has no point {sorted(unknown)[0]!r}")
        data = payload.model_dump(exclude_none=True, mode="json")
        # A tracker writes a keyframe for every frame, so what is empty in each adds up.
        for keyframe in data.get("keyframes", ()):
            if not keyframe["hidden"]:
                del keyframe["hidden"]
            if not keyframe["attributes"]:
                del keyframe["attributes"]
        return data

    def is_open(self, label: Label) -> bool:
        """Return whether somebody still has to say whose words these are.

        A model that heard a recording knows that somebody speaks, and not always who. Then the
        label has no class. It can be saved like this, and not submitted.
        """
        if label.class_id or label.kind != Kind.SEGMENT or label.attributes:
            return False
        return any(Kind.SEGMENT in c.kinds for c in self.schema.classes)

    @staticmethod
    def check_attributes(owner: ObjectClass, values: Mapping[str, Any]) -> None:
        """Raise ValueError when a class has no such attribute or it cannot have this value."""
        known = {a.id: a for a in owner.attributes}
        for key, value in values.items():
            if key not in known:
                raise ValueError(f"class {owner.id!r} has no attribute {key!r}")
            if value is not None and (problem := value_problem(known[key], value)):
                raise ValueError(f"{owner.id}.{key}: {problem}")

    def missing(self, labels: Iterable[Label], content: dict[str, Any] | None) -> list[Missing]:
        """Return the required attributes and answers that are not there yet.

        Labels that the schema no longer allows, because it changed since they were made, come
        first. Answers that nobody asks for any more are not here, because finishing the work
        leaves them out, see still_asked(). Relations that join the wrong classes, or a label that
        is gone, are here and not in check(), because changing or deleting another label can cause
        that. So can words outside of every sentence, see tiers.py.
        """
        labels = self.still_asked(labels, content)
        problems = [Missing(x.id, "class_id", why) for x in labels if (why := self._outdated(x))]
        answers: dict[tuple[str, str | None], Any] = {}
        started = {(x.class_id, x.data["source"]) for x in labels if x.kind == Kind.RELATION}
        needed = [r for r in self.schema.relations if r.required]
        classes = {str(label.id): label.class_id for label in labels}
        for label in labels:
            if label.kind == Kind.ANSWER:
                answers[label.class_id, label.data.get("target")] = label.data
            elif relation := self.relations.get(label.class_id):
                problems += self._wrong_ends(label, relation, classes)
            elif owner := self.classes.get(label.class_id):
                for a in owner.attributes:
                    values = [
                        v.get(a.id) for v in _values_for(a, label) if is_shown(a.show_if, v.get)
                    ]
                    if a.required and any(map(is_empty, values)):
                        problems.append(Missing(label.id, a.id, f"{owner.name} needs {a.name}"))
                    elif any(not is_empty(v) and value_problem(a, v) for v in values):
                        message = f"Choose {a.name} of {owner.name} again"
                        problems.append(Missing(label.id, a.id, message))
                problems += (
                    Missing(label.id, r.id, f"{owner.name} needs “{r.name}”")
                    for r in needed
                    if (not r.source or owner.id in r.source)
                    and (r.id, str(label.id)) not in started
                )
        problems += (Missing(*wrong) for wrong in wrong_places(self.schema, labels))

        for q, target in self._asked(answers, content):
            answer = answers.get((q.id, target))
            if q.required and (answer is None or is_empty(answer.get("value"))):
                problems.append(Missing(None, _path(q, target), f"Answer “{q.title}”"))
            elif answer and not is_empty(value := answer["value"]) and value_problem(q, value):
                message = f"Answer “{q.title}” again"
                problems.append(Missing(None, _path(q, target), message))
            elif q.type == "rubric" and answer and (left := _unfinished(q, answer["value"])):
                problems.append(Missing(None, _path(q, target), left))
            elif q.explain and answer and not answer.get("note"):
                problems.append(Missing(None, _path(q, target), f"Give a reason for “{q.title}”"))
        return problems

    def nothing_ticked(
        self, labels: Iterable[Label], content: dict[str, Any] | None
    ) -> list[tuple[str, str | None]]:
        """Return the questions with several options that somebody saw and left empty.

        That is an answer as well: none of these. No label says so, which is why this has to ask
        what was shown. Where an answer is required, an empty one means that nobody asked.
        """
        answers = {
            (x.class_id, x.data.get("target")): x.data for x in labels if x.kind == Kind.ANSWER
        }
        return [
            (q.id, target)
            for q, target in self._asked(answers, content)
            if q.type == "multiselect"
            and not q.required
            and is_empty((answers.get((q.id, target)) or {}).get("value"))
        ]

    def unanswered(self, labels: Iterable[Label], content: dict[str, Any] | None) -> set[str]:
        """Return the questions that need an answer and have none, for one part or for the item.

        While a question is open, nobody knows whether what depends on it has to be answered. That
        has no answer either.
        """
        answers = {
            (x.class_id, x.data.get("target")): x.data for x in labels if x.kind == Kind.ANSWER
        }
        found = {
            q.id
            for q, target in self._asked(answers, content)
            if q.required and is_empty((answers.get((q.id, target)) or {}).get("value"))
        }
        dependent = [
            (q.id, q.show_if.field) for q in self.schema.questions if q.show_if and q.required
        ]
        while more := {q for q, other in dependent if other in found} - found:
            found |= more
        return found

    def still_asked[L: Label](self, labels: Iterable[L], content: dict[str, Any] | None) -> list[L]:
        """Return labels without the answers to questions that are gone or do not apply.

        The schema may have changed, or another answer. Finishing the work leaves these out.
        """
        labels = list(labels)
        while True:
            answers = {
                (x.class_id, x.data.get("target")): x.data for x in labels if x.kind == Kind.ANSWER
            }
            asked = {(q.id, target) for q, target in self._asked(answers, content)}
            kept = [
                x
                for x in labels
                if x.kind != Kind.ANSWER or (x.class_id, x.data.get("target")) in asked
            ]
            if len(kept) == len(labels):
                return kept
            labels = kept  # what depended on an answer that went does not apply either

    def _asked(
        self,
        answers: Mapping[tuple[str, str | None], dict[str, Any]],
        content: dict[str, Any] | None,
    ) -> Iterator[tuple[Question, str | None]]:
        """Yield every question that applies, given these answers, with the part it is about."""

        def given(field: str, target: str | None) -> Any:
            return (answers.get((field, target)) or {}).get("value")

        for q in self.schema.questions:
            for target in asked_targets(q, content or {}, given):

                def value_of(field: str, target: str | None = target) -> Any:
                    # A condition may look at an answer about the same part, or about what it is
                    # a part of: the turn of a conversation, or the whole item.
                    around = (target, turn_of(target), None)
                    found = next((a for t in around if (a := answers.get((field, t)))), {})
                    return found.get("value")

                if is_shown(q.show_if, value_of):
                    yield q, target

    def _outdated(self, label: Label) -> str | None:
        """Return why the schema has no place for a label any more, or None when it has."""
        if label.kind == Kind.ANSWER:
            return None
        if self.is_open(label):
            return "Say who speaks here"
        if label.kind == Kind.RELATION:
            gone = label.class_id not in self.relations
            return f"The relation {label.class_id!r} is not used any more" if gone else None
        owner = self.classes.get(label.class_id)
        if owner is None:
            return f"The class {label.class_id!r} is not used any more"
        if label.kind not in owner.kinds:
            return f"{owner.name} is not marked this way any more"
        return None

    def _wrong_ends(
        self, label: Label, relation: RelationType, classes: Mapping[str, str]
    ) -> Iterator[Missing]:
        for end, verb, allowed in (
            ("source", "start at", relation.source),
            ("target", "end at", relation.target),
        ):
            joined = classes.get(str(label.data[end]))
            if joined is None:
                message = f"“{relation.name}” joins a label that is gone"
            elif allowed and joined not in allowed:
                names = " or ".join(self.classes[c].name for c in allowed)
                message = f"“{relation.name}” must {verb} {names}"
            else:
                continue
            yield Missing(label.id, end, message)


def _values_for(attribute: Attribute, label: Label) -> list[dict[str, Any]]:
    """Return the values next to an attribute: of the label, or at each keyframe of a track."""
    if not attribute.per_frame or "keyframes" not in label.data:
        return [label.attributes]
    visible = [k for k in label.data["keyframes"] if not k.get("hidden")]
    return [label.attributes | (k.get("attributes") or {}) for k in visible]


def _path(question: Question, target: str | None) -> str:
    return question.id if target is None else f"{question.id}@{target}"


def _unfinished(question: Question, rubric: list[dict[str, Any]]) -> str | None:
    """Return what is left to do in a rubric that somebody writes, or None."""
    if blank := [n for n, c in enumerate(rubric, 1) if not c["criterion"].strip()]:
        return f"Write or remove criterion {blank[0]} of “{question.title}”"
    if left := sum(bool(c.get("suggested")) for c in rubric):
        what = "the criterion" if left == 1 else f"the {left} criteria"
        return f"Take or remove {what} that a model suggested for “{question.title}”"
    return None


def criterion_in(content: dict[str, Any] | None, target: str | None) -> dict[str, Any] | None:
    """Return the criterion of an item that an answer is about, or None."""
    _, is_about_one, which = (target or "").rpartition("criteria/")
    rubric = (content or {}).get("rubric") or [] if is_about_one else []
    return next((c for c in rubric if c["id"] == which), None)


def turn_of(target: str | None) -> str | None:
    """Return the turn of a conversation that an answer is about, such as "turns/2"."""
    found = _TURN.match(target or "")
    return found[0] if found else None


def targets_of(question: Question, content: dict[str, Any]) -> list[str | None]:
    """Return the parts of an item a question is asked about.

    A conversation with models comes with its turns, see conversations.py. There, a comparison is
    asked at every turn with several answers, a question about messages about what the person
    wrote, and one about responses about every answer that is complete.
    """
    if question.scope == "criterion":
        judged = [f"responses/{r['id']}/" for r in content.get("responses") or []] or [""]
        return [f"{part}criteria/{c['id']}" for c in content.get("rubric") or [] for part in judged]
    if (turns := content.get("turns")) is not None and question.scope != "context":
        return _targets_in_turns(question, turns)
    if question.scope == "item":
        return [None]
    if question.scope == "message":
        messages = content.get("messages") or []
        return [f"messages/{i}" for i, m in enumerate(messages) if m.get("role") == "assistant"]
    if question.scope == "response":
        return [f"responses/{r['id']}" for r in content.get("responses") or []]
    return [f"context/{i}" for i in range(len(content.get("context") or []))]


def _targets_in_turns(question: Question, turns: list[dict[str, Any]]) -> list[str | None]:
    if question.scope == "message":
        return [f"turns/{i}" for i, turn in enumerate(turns) if turn.get("message") is not None]
    given = [[r["id"] for r in turn["responses"] if not r.get("problem")] for turn in turns]
    if question.scope == "response":
        return [f"turns/{i}/responses/{r}" for i, ids in enumerate(given) for r in ids]
    if question.type in ("ranking", "preference"):
        return [f"turns/{i}" for i, ids in enumerate(given) if len(ids) > 1]
    return [None]


def asked_targets(
    question: Question, content: dict[str, Any], given: Callable[[str, str | None], Any]
) -> Iterator[str | None]:
    """Return the parts of an item a question is asked about, up to an answer that ends it.

    Args:
        question: The question.
        content: What the item holds.
        given: Returns the answer to a question about a part, or None.
    """
    for target in targets_of(question, content):
        yield target
        if is_last(question, given(question.id, target)):
            return


def is_last(question: Question, value: Any) -> bool:
    """Return whether the messages after one with this answer need none."""
    return _is_any_of(value, question.stop_after)
