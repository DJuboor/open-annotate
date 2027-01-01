"""What papers report about labels, beside the score that the product itself goes by.

Everything here is a fraction: how much was the same, and how much there was. Fractions of one
measure add up over items and people, which a mean of percentages does not. What they are called
for people is in services/web/src/pages/projects/quality/measures.ts.
"""

from collections import Counter
from collections.abc import Iterable, Sequence

import numpy as np

from openannotate_server.labels import Kind
from openannotate_server.similarity import Marked, Matrix, OverTime, assign
from openannotate_server.table_similarity import compare_tables
from openannotate_server.wording import apart, words_of

Fractions = dict[str, tuple[float, float]]
Pairs = Sequence[tuple[int, int, float]]  # positions of matched objects, and how similar they are


def of_objects(
    left: Sequence[Marked], right: Sequence[Marked], pairs: Pairs, over: OverTime | None
) -> Fractions:
    """Return what is reported about objects of one class that were matched one to one.

    Args:
        left: What the first marked.
        right: What the second marked.
        pairs: Which of them belong together.
        over: How they compare over time, for tracks and for outlines in scans.
    """
    both = len(left) + len(right)
    kinds = {m.shape.kind for m in (*left, *right)}
    family = (*left, *right)[0].shape.family
    if family == "table":
        return _of_tables(left, right, pairs)
    found = {"overlap": (2 * sum(o for _, _, o in pairs), both)}
    is_box = any("low_hz" in m.shape.data for m in (*left, *right))
    if family.endswith(("region", "cuboid")) or is_box:
        for percent in (50, 75):
            same = sum(o >= percent / 100 for _, _, o in pairs)
            found[f"same_{percent}"] = (2 * same, both)
    if family == "moment":
        found["moments"] = (2 * len(pairs), both)
    if Kind.SPAN in kinds:
        places = [Counter((m.shape.place, *m.shape.range) for m in s) for s in (left, right)]  # type: ignore[union-attr]
        found["exact"] = (2 * (places[0] & places[1]).total(), both)
    if over:
        found["identity"] = (2 * _best_sum(over.together), sum(s.sum() for s in over.shown))
        if kinds & {Kind.MASK, Kind.POLYGON} and family == "track of region":
            area = float(over.areas[0].sum() + over.areas[1].sum())
            # Of outlines that one person laid over each other, a part can be shared twice.
            found["voxels"] = (min(2 * float(over.shared.sum()), area), area)
    return found


def _of_tables(left: Sequence[Marked], right: Sequence[Marked], pairs: Pairs) -> Fractions:
    """Return how alike tables are. One that only one side has is not alike at all."""
    both = len(left) + len(right)
    found = [compare_tables(left[i].shape.data, right[j].shape.data) for i, j, _ in pairs]
    texts = [text for _, text in found if text is not None]
    # Tables that one side left without text say nothing about how well it reads.
    compared = both - 2 * (len(found) - len(texts))
    measured: Fractions = {"table_structure": (2 * sum(s for s, _ in found), both)}
    return measured | ({"table_text": (2 * sum(texts), compared)} if texts else {})


def _best_sum(gain: Matrix) -> float:
    """Return the most that can be gained when every row gets at most one column."""
    if not gain.any():
        return 0.0
    square = np.zeros((max(gain.shape), max(gain.shape)))
    square[: gain.shape[0], : gain.shape[1]] = gain
    return float(square[range(len(square)), assign(square)].sum())


def of_edges(left: Sequence[Marked], right: Sequence[Marked], pairs: Pairs) -> Fractions:
    """Return how many edges of matched stretches are at most 10, 20 and 50 milliseconds apart."""
    apart = [
        abs(x - y)
        for i, j, _ in pairs
        for x, y in zip(left[i].shape.range, right[j].shape.range, strict=True)  # type: ignore[union-attr]
    ]
    return {f"edges_{ms}": (sum(d <= ms for d in apart), len(apart)) for ms in (10, 20, 50)}


def of_texts(texts: Iterable[tuple[str, str]]) -> tuple[Fractions, Fractions]:
    """Return how far texts are the same in words and characters, and how far the second is wrong.

    What is wrong is counted as a share of the first text. It can be more than all of it.
    """
    same, wrong = {"words": (0, 0), "characters": (0, 0)}, {"wer": (0, 0), "cer": (0, 0)}
    for first, second in texts:
        lengths = [(len(words_of(text)), len(text)) for text in (first, second)]
        for name, rate, distance, mine, theirs in zip(
            same, wrong, apart(first, second), *lengths, strict=True
        ):
            longer = max(mine, theirs)
            same[name] = (same[name][0] + longer - distance, same[name][1] + longer)
            wrong[rate] = (wrong[rate][0] + distance, wrong[rate][1] + mine)
    return same, wrong
