"""Labels as different people would make them: the right ones, with the mistakes that people make.

The demo uses this to give its invented people work of believable quality.
"""

import copy
import random
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from itertools import pairwise
from typing import Any

from openannotate_server.api.tasks import AnnotationIn
from openannotate_server.checks import (
    SchemaChecker,
    asked_targets,
    is_empty,
    is_shown,
    targets_of,
    value_problem,
)
from openannotate_server.labels import Kind, Question, title_of

_NOTES = [
    "It says what I would want to know",
    "I went back and forth on this one, but the details decided it",
    "Reads well and I found nothing wrong with it",
    "Not convincing to me",
]
_TEXTS = ["Check the result before going on", "Ask first", "Follow the instructions at the top"]


@dataclass
class Attempt:
    """Somebody's labels for an item, and what is wrong with them by the id of the right label."""

    labels: list[AnnotationIn]
    wrong: dict[uuid.UUID, str] = field(default_factory=dict)


class Hand:
    """Somebody who labels with a certain care.

    Args:
        checker: The label schema of the project.
        errors: The share of labels they get wrong.
        rng: Decides which, so a run can be repeated.
        mix_ups: What an option is easily taken for. With these, people get no other option wrong
            by themselves. Without, they choose any other one. Also what a class is taken for.
    """

    def __init__(
        self,
        checker: SchemaChecker,
        errors: float,
        rng: random.Random,
        mix_ups: Mapping[str, str] | None = None,
    ) -> None:
        self._checker, self._errors, self._rng = checker, errors, rng
        self._mix_ups = mix_ups or {}

    def label(
        self,
        right: Sequence[AnnotationIn],
        suggested: Sequence[Any],
        content: dict[str, Any] | None,
    ) -> Attempt:
        """Return what they make of an item when these are the right labels."""
        done = Attempt([])
        offered = {label.id: label for label in suggested}
        in_layers = _has_layers(self._checker)
        if in_layers:
            right, suggested = self._moved_together(right, offered, done), []
        for label in right:
            if in_layers and label.kind == Kind.SEGMENT:
                done.labels.append(label)
                continue
            made = self._one(label, offered.get(label.id), done)
            if made:
                done.labels.append(made)
        known = {label.id for label in right}
        for label in suggested:
            # A suggestion for something that is not there, which nobody took away.
            extra = label.id not in known and label.kind != Kind.ANSWER
            is_kept = extra and self._rng.random() < 3 * self._errors
            if is_kept and not _is_written(label, done.labels):
                done.labels.append(_plain(label))
                done.wrong[label.id] = f"There is one {self._name(label)} too many"
        self._keep_links(done)
        linked = {(x.class_id, x.data["source"]) for x in done.labels if x.kind == Kind.RELATION}
        needed = [r for r in self._checker.schema.relations if r.required]
        done.labels = [  # nobody can hand in a caption without what it describes
            x
            for x in done.labels
            if all(x.class_id not in r.source or (r.id, str(x.id)) in linked for r in needed)
        ]
        self._keep_links(done)
        self._put_in_order(right, done)
        self._fit_answers(done, content or {})
        return done

    def _keep_links(self, done: Attempt) -> None:
        """Leave out the links of which one end is missing."""
        classes = {str(label.id): label.class_id for label in done.labels}
        done.labels = [
            label
            for label in done.labels
            if label.kind != Kind.RELATION or self._can_link(label, classes)
        ]

    def _put_in_order(self, right: Sequence[AnnotationIn], done: Attempt) -> None:
        """Link what is there in order. Whoever got a link wrong has its two ends swapped.

        The app closes an order when something in it goes, so nobody hands in one with a gap.
        """
        there = {str(label.id) for label in done.labels}
        for relation in (r.id for r in self._checker.schema.relations if r.means == "order"):
            links = {x.data["source"]: x for x in right if x.class_id == relation}
            done.labels = [x for x in done.labels if x.class_id != relation]
            targets = {x.data["target"] for x in links.values()}
            for start in [x for x in links if x not in targets]:
                chain = [start]
                while chain[-1] in links:
                    chain.append(links[chain[-1]].data["target"])
                chain = [x for x in chain if x in there]
                for i, (a, b) in enumerate(pairwise(tuple(chain))):
                    if links[a].id in done.wrong and links[a].data["target"] == b:
                        chain[i], chain[i + 1] = chain[i + 1], chain[i]
                        done.wrong[links[a].id] = "Two parts are in the wrong order"
                for a, b in pairwise(chain):
                    link = links.get(a)
                    if not link or link.data["target"] != b:
                        data = {"source": a, "target": b}
                        new = uuid.uuid5(uuid.UUID(a), b)
                        link = AnnotationIn(
                            id=new, class_id=relation, kind=Kind.RELATION, data=data
                        )
                    done.labels.append(link.model_copy(deep=True))

    def _moved_together(
        self, right: Sequence[AnnotationIn], offered: Mapping[uuid.UUID, Any], done: Attempt
    ) -> list[AnnotationIn]:
        """Return the labels with other edges. Where two stretches meet, they still do.

        A sound, its word and its sentence can end at the same time, so an edge moves for all of
        them, and never as far as the next one.
        """
        made = [label.model_copy(deep=True) for label in right]
        parts = [label for label in made if label.kind == Kind.SEGMENT]
        edges = sorted({ms for x in parts for ms in (x.data["start_ms"], x.data["end_ms"])})
        last = {x.data["end_ms"]: x for x in parts}  # the sound, as the layers come in order
        moved = {}
        for before, at, after in zip([0, *edges], edges, [*edges[1:], edges[-1]], strict=False):
            room = min(at - before, after - at) // 3
            by = round(self._rng.gauss(0, 2) * (1 + 8 * self._errors))
            if at in last and room > 5 and self._rng.random() < self._errors:
                by = self._rng.choice([-room, room])
                done.wrong[last[at].id] = f"The edges of one {self._name(last[at])} are not exact"
            moved[at] = at + max(-room, min(by, room))
        for label in parts:
            label.data |= {name: moved[label.data[name]] for name in ("start_ms", "end_ms")}
            found = offered.get(label.id)
            differs = found and found.data["text"] != label.data["text"]
            if differs and self._rng.random() < 3 * self._errors:
                label.data["text"] = found.data["text"]
                done.wrong[label.id] = f"The suggested {self._name(label)} is not right"
        return made

    def _can_link(self, link: AnnotationIn, classes: dict[str, str]) -> bool:
        """Tell whether both ends are there, and marked as something that the link may join."""
        kind = self._checker.relations[link.class_id]
        ends = [("source", kind.source), ("target", kind.target)]
        found = [(classes.get(link.data[end]), allowed) for end, allowed in ends]
        return all(c and (not allowed or c in allowed) for c, allowed in found)

    def _one(self, right: AnnotationIn, offered: Any, done: Attempt) -> AnnotationIn | None:
        made = right.model_copy(deep=True)
        name = self._name(right)
        if offered and self._rng.random() < 3 * self._errors and not _same(offered, right):
            done.wrong[right.id] = f"The suggested {name} is not right"
            return _plain(offered)
        is_answer = right.kind == Kind.ANSWER
        is_clear = is_answer and self._mix_ups and made.data["value"] not in self._mix_ups
        if self._rng.random() >= self._errors or is_clear:
            _nudge(made, self._rng, 1 + 8 * self._errors)
            return made
        if right.kind == Kind.ANSWER:
            made.data |= self._other_answer(right)
            done.wrong[right.id] = f"Please look at the {name} again"
            return made
        kind = self._rng.choice(["missing", "class", "loose"])
        if kind == "class" and (other := self._other_class(right)):
            made.class_id = other.id
            done.wrong[right.id] = f"One {name} is marked as {other.name.lower()}"
        elif kind == "loose" and right.kind not in (Kind.MASK, Kind.RELATION):
            _nudge(made, self._rng, 12)
            done.wrong[right.id] = f"The edges of one {name} are not exact"
        else:
            done.wrong[right.id] = f"One {name} is missing"
            return None
        return made

    def _name(self, label: AnnotationIn) -> str:
        schema = self._checker
        parts = schema.classes | schema.questions | schema.relations
        name = title_of(parts[label.class_id])
        if label.kind == Kind.ANSWER:
            return f"answer to “{name}”"
        return f"link “{name}”" if label.kind == Kind.RELATION else name.lower()

    def _other_class(self, label: AnnotationIn) -> Any:
        """Return a class this could be mistaken for: marked the same way, with these details."""
        if likely := self._mix_ups.get(label.class_id):
            return self._checker.classes[likely]
        fits = [
            c
            for c in self._checker.classes.values()
            if c.id != label.class_id
            and label.kind in c.kinds
            and {a.id for a in c.attributes if a.required} <= set(label.attributes)
            and _accepts(self._checker, c, label)
        ]
        return self._rng.choice(fits) if fits else None

    def _other_answer(self, label: AnnotationIn) -> dict[str, Any]:
        question, value = self._checker.questions[label.class_id], label.data["value"]
        if question.type == "text":
            return {"value": self._rng.choice(_TEXTS)}
        if question.type == "rubric":  # the last thing that matters was forgotten
            return {"value": value[:-1] or value}
        if question.type in ("rating", "number", "preference"):
            step = self._rng.choice([-1, 1])
            new: Any = value + step
            if value_problem(question, new):
                new = value - step
            if value_problem(question, new):  # the least preference there is, without a tie
                new = -value
        elif self._mix_ups:
            new = self._mix_ups[value]
        else:
            new = self._any_value(question, instead_of=value)
        return {"value": new} | ({"note": self._rng.choice(_NOTES)} if question.explain else {})

    def _any_value(self, question: Question, instead_of: Any = None) -> Any:
        if question.type == "boolean":
            return not instead_of if instead_of is not None else self._rng.random() < 0.5
        if question.type == "text":
            return self._rng.choice(_TEXTS)
        if not question.options:
            return 0 if question.type == "preference" and question.tie else question.min or 0
        chosen = self._rng.choice([o.id for o in question.options if o.id != instead_of])
        return [chosen] if question.type == "multiselect" else chosen

    def _fit_answers(self, done: Attempt, content: dict[str, Any]) -> None:
        """Answer what a changed answer makes necessary, and drop what is no longer asked."""
        answers = {
            (x.class_id, x.data.get("target")): x for x in done.labels if x.kind == Kind.ANSWER
        }

        def answer_to(name: str, target: str | None) -> Any:
            found = answers.get((name, target))
            return found.data["value"] if found else None

        for question in self._checker.schema.questions:
            left = set(targets_of(question, content))
            for target in asked_targets(question, content, answer_to):
                left.remove(target)

                def value_of(name: str, target: str | None = target) -> Any:
                    found = answers.get((name, target)) or answers.get((name, None))
                    return found.data["value"] if found else None

                asked, given = (question.id, target), answers.get((question.id, target))
                if not is_shown(question.show_if, value_of):
                    answers.pop(asked, None)
                elif question.required and (given is None or is_empty(given.data["value"])):
                    data = {"value": self._any_value(question), "target": target}
                    if question.explain:
                        data["note"] = self._rng.choice(_NOTES)
                    answers[asked] = AnnotationIn(
                        id=uuid.UUID(int=self._rng.getrandbits(128), version=4),
                        class_id=question.id,
                        kind=Kind.ANSWER,
                        data={k: v for k, v in data.items() if v is not None},
                    )
            for target in left:
                answers.pop((question.id, target), None)
        done.labels = [x for x in done.labels if x.kind != Kind.ANSWER] + list(answers.values())


def settled(
    checker: SchemaChecker, right: Sequence[AnnotationIn], attempts: Sequence[Attempt]
) -> list[AnnotationIn]:
    """Return what a reviewer accepts: each label as the first one made it who has it right.

    What nobody has right is corrected. So is all of it where stretches lie in others, because the
    edges of different people do not meet.
    """
    if _has_layers(checker):
        return list(right)
    made = [{x.id: x for x in a.labels if x.id not in a.wrong} for a in attempts]
    return [next((found[x.id] for found in made if x.id in found), x) for x in right]


def changes(
    before: Sequence[Any], after: Sequence[AnnotationIn]
) -> tuple[list[AnnotationIn], list[uuid.UUID]]:
    """Return what to save and what to delete to get from one set of labels to another."""
    old = {label.id: label for label in before}
    changed = [x for x in after if x.id not in old or not _same(old[x.id], x)]
    return copy.deepcopy(changed), sorted(set(old) - {x.id for x in after})


def _has_layers(checker: SchemaChecker) -> bool:
    return any(c.within for c in checker.classes.values())


def _same(a: Any, b: Any) -> bool:
    return (a.class_id, a.data, a.attributes) == (b.class_id, b.data, b.attributes)


def _plain(label: Any) -> AnnotationIn:
    fields = ("id", "class_id", "kind", "data", "attributes")
    return AnnotationIn(**copy.deepcopy({f: getattr(label, f) for f in fields}))


def _is_written(label: Any, labels: Sequence[AnnotationIn]) -> bool:
    """Tell whether one of these labels has the words of this stretch of time already."""
    if label.kind != Kind.SEGMENT or not label.data.get("text"):
        return False
    start, end = label.data["start_ms"], label.data["end_ms"]
    written = [x.data for x in labels if x.kind == Kind.SEGMENT and x.data.get("text")]
    return any(x["start_ms"] < end and start < x["end_ms"] for x in written)


def _accepts(checker: SchemaChecker, owner: Any, label: AnnotationIn) -> bool:
    try:
        checker.check_attributes(owner, label.attributes)
    except ValueError:
        return False
    return True


def _nudge(label: AnnotationIn, rng: random.Random, amount: float) -> None:
    """Move the edges of a label a little, as no two people draw the same."""
    data = label.data
    if "keyframes" in data:
        shift = [rng.gauss(0, 0.8) * amount for _ in "xy"]
        for keyframe in data["keyframes"]:
            _move(keyframe["shape"], shift)
    elif label.kind == Kind.BBOX:
        for name, size in (("x", "w"), ("y", "h")):
            for of, sign in ((name, 1), (size, -1)):
                by = rng.gauss(0, 0.006) * amount * data[size]
                data[of] = round(data[of] + by, 1)
                if of == name:
                    data[size] = round(data[size] - sign * by, 1)
    elif label.kind == Kind.POLYGON:
        data["rings"] = [
            [[round(v + rng.gauss(0, 0.7) * amount, 1) for v in p] for p in ring]
            for ring in data["rings"]
        ]
    elif label.kind == Kind.CUBOID:
        data["center"] = [round(v + rng.gauss(0, 0.02) * amount, 3) for v in data["center"]]
        data["size"] = [round(v * (1 + rng.gauss(0, 0.008) * amount), 3) for v in data["size"]]
        data["rotation"][2] = round(data["rotation"][2] + rng.gauss(0, 0.4) * amount, 2)
    elif label.kind == Kind.SEGMENT and data["start_ms"] == data["end_ms"]:
        at = max(0, round(data["start_ms"] + rng.gauss(0, 4) * amount, 3))
        data |= {"start_ms": at, "end_ms": at}
    elif label.kind == Kind.SEGMENT:
        data["start_ms"] = max(data["start_ms"] + round(rng.gauss(0, 25) * amount), 0)
        data["end_ms"] = max(
            data["end_ms"] + round(rng.gauss(0, 25) * amount), data["start_ms"] + 100
        )
    elif label.kind == Kind.SPAN and amount > 10 and data["end"] - data["start"] > 3:
        data["end"] -= rng.choice([1, 2])


def _move(shape: dict[str, Any], shift: Sequence[float]) -> None:
    if "w" in shape:
        for name, by in zip("xy", shift, strict=True):
            shape[name] = round(shape[name] + by, 1)
