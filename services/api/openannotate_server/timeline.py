"""Who says what when: two people's stretches of time side by side, however they were cut."""

import math
from collections import Counter
from collections.abc import Iterable, Sequence
from itertools import zip_longest

Stretch = tuple[str, float, float]  # a class, and when it begins and ends
# What the first called a time and what the second called it, and for how long. None is nothing.
Table = Counter[tuple[str | None, str | None]]


def side_by_side(first: Iterable[Stretch], second: Iterable[Stretch]) -> Table:
    """Return for how long each class of the first was which class for the second.

    Where several classes go on at once, such as two people who speak, what both have is the same.
    Of the others each is taken for one of the other side, as the error rate for who speaks when
    counts it, or for nothing.
    """
    borders = [
        (time, side, class_id, step)
        for side, stretches in enumerate((first, second))
        for class_id, start, end in stretches
        for time, step in ((start, 1), (end, -1))
    ]
    borders.sort(key=lambda b: b[0])
    table: Table = Counter()
    now: tuple[Counter[str], Counter[str]] = (Counter(), Counter())
    before = 0.0
    for time, side, class_id, step in borders:
        if time > before:
            _add(table, now, time - before)
            before = time
        now[side][class_id] += step
        if not now[side][class_id]:
            del now[side][class_id]
    return table


def _add(table: Table, now: tuple[Counter[str], Counter[str]], length: float) -> None:
    a, b = now
    common = a.keys() & b.keys()
    for class_id in common:
        table[class_id, class_id] += length
    if len(common) < max(len(a), len(b)):
        only_a, only_b = sorted(a.keys() - common), sorted(b.keys() - common)
        for x, y in zip_longest(only_a, only_b):
            table[x, y] += length


def in_parts(
    first: Sequence[Stretch], second: Sequence[Stretch], length: float
) -> tuple[list[Stretch], list[Stretch]]:
    """Return stretches counted in equal parts. Each part goes to what takes up most of it.

    The last part may end early, with the recording.
    """
    last = max(end for _, _, end in (*first, *second))

    def part(stretch: Stretch) -> Stretch:
        class_id, start, end = stretch
        begins = round(start / length)
        # A few milliseconds more than whole parts are no part of their own.
        ends = math.ceil(end / length - 0.05) if end == last else round(end / length)
        return class_id, begins, max(ends, begins + 1)

    return [part(s) for s in first], [part(s) for s in second]
