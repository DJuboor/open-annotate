"""Stretches of time that lie in others: sentences, the words in them, and the sounds in those.

A class says in which other one its stretches lie, see ObjectClass.within. What lies in which is not
written down anywhere else, because the times say it. So nothing has to be kept in step, and a word
that lies in no sentence is a problem for a person to solve and not a label that gets lost.
"""

from bisect import bisect_right
from collections import defaultdict
from collections.abc import Iterable, Iterator, Sequence
from itertools import accumulate
from typing import Any, NamedTuple, Protocol

from openannotate_server.labels import LabelSchema


class Timed(Protocol):
    """What is needed of a label: a table row, a request or what an export holds."""

    id: Any
    class_id: str
    kind: Any
    data: dict[str, Any]


class Wrong(NamedTuple):
    """Something about where a label lies that a person has to look at."""

    label_id: Any
    field: str  # of the class: within or fills
    message: str


def in_order[T: Timed](labels: Iterable[T]) -> list[T]:
    """Return labels by when they begin, the longer one first where two begin together."""
    return sorted(labels, key=lambda x: (x.data["start_ms"], -x.data["end_ms"]))


def shared_out[T: Timed](uppers: Sequence[T], lowers: Iterable[T]) -> tuple[list[list[T]], list[T]]:
    """Return what lies in each of the upper stretches, and what lies in none.

    Args:
        uppers: Stretches as in_order() has them.
        lowers: What may lie in them, as in_order() has it. A moment where one ends and the next
            begins lies in the next.
    """
    starts = [u.data["start_ms"] for u in uppers]
    # Of those that begin earlier, the one that ends last is the one that can hold something.
    latest = list(
        accumulate(
            range(len(uppers)),
            lambda a, b: b if uppers[b].data["end_ms"] >= uppers[a].data["end_ms"] else a,
        )
    )
    found: list[list[T]] = [[] for _ in uppers]
    outside = []
    for one in lowers:
        last = bisect_right(starts, one.data["start_ms"]) - 1
        held = [
            n
            for n in ((last, latest[last]) if last >= 0 else ())
            if uppers[n].data["end_ms"] >= one.data["end_ms"]
        ]
        (found[held[0]] if held else outside).append(one)
    return found, outside


def wrong_places(schema: LabelSchema, labels: Iterable[Timed]) -> Iterator[Wrong]:
    """Yield what lies outside of its upper stretch, and the gaps where there should be none."""
    by_class: dict[str, list[Timed]] = defaultdict(list)
    names = {c.id: c.name for c in schema.classes}
    nested = [c for c, _ in schema.layers if c.within]
    wanted = {c.id for c in nested} | {c.within for c in nested}
    for label in labels:
        if label.class_id in wanted and label.kind == "segment":
            by_class[label.class_id].append(label)
    sorted_ = {id_: in_order(own) for id_, own in by_class.items()}
    for c in nested:
        assert c.within
        uppers = sorted_.get(c.within, [])
        held, outside = shared_out(uppers, sorted_.get(c.id, []))
        for one in outside:
            what = f"{c.name}{_said(one)} at {_at(one.data['start_ms'])}"
            yield Wrong(one.id, "within", f"{what} lies in no {names[c.within]}")
        if not c.fills:
            continue
        for upper, own in zip(uppers, held, strict=True):
            at = upper.data["start_ms"]
            for one in own:
                if one.data["start_ms"] > at:
                    break
                at = max(at, one.data["end_ms"])
            if own and at < upper.data["end_ms"]:
                what = f"{names[c.within]}{_said(upper)} at {_at(upper.data['start_ms'])}"
                text = f"{what} has a gap between its {c.name} labels, at {_at(at)}"
                yield Wrong(upper.id, "fills", text)


def _said(label: Timed) -> str:
    text = " ".join((label.data.get("text") or "").split())
    return f" “{text[:40]}{'…' * (len(text) > 40)}”" if text else ""


def _at(ms: float) -> str:
    """Return a time as people read it, 1:02.350."""
    minutes, rest = divmod(round(ms), 60_000)
    hours, minutes = divmod(minutes, 60)
    clock = f"{hours}:{minutes:02}" if hours else f"{minutes}"
    return f"{clock}:{rest / 1000:06.3f}"
