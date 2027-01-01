"""How alike two tables are, as GriTS has it (Smock, Pesala and Abraham, 2022, arXiv 2203.12555).

Both tables are taken as grids. Rows and columns of one are laid against those of the other so that
most is alike, in the order they have, and what has no counterpart counts as different. The number
is the share of both grids that is alike, from 0 to 1, so it is F1 over places of the grid.

    structure   each place by the cell it belongs to: how far that reaches up, down, left and right
    text        each place by what its cell says: the characters in common over all characters

Which rows and columns belong together is found for the two one after the other, as in the paper:
the best for both at once cannot be computed in any sensible time.
"""

from collections.abc import Callable
from difflib import SequenceMatcher
from typing import Any

import numpy as np
from numpy.typing import NDArray

from openannotate_server.geometry import Data

Matrix = NDArray[np.float64]
# Beyond this many pairs of different texts only equal ones are alike. Comparing so many takes
# several seconds, and no table on a page has them.
_MOST_PAIRS = 1_000_000


def compare_tables(a: Data, b: Data) -> tuple[float, float | None]:
    """Return how alike two tables are in structure, and in what they say.

    The second is None when one of them has no text at all, as from a model that finds only rows
    and columns.
    """
    size_a, size_b = _size(a), _size(b)
    structure = _share(_spans(a, size_a), _spans(b, size_b), _overlap)
    first, second = _texts(a, size_a), _texts(b, size_b)
    if not (first != "").any() or not (second != "").any():
        return structure, None
    known_a, at_a = np.unique(first, return_inverse=True)
    known_b, at_b = np.unique(second, return_inverse=True)
    alike = _alike(known_a.tolist(), known_b.tolist())
    numbers = at_a.reshape(size_a), at_b.reshape(size_b)
    return structure, _share(*numbers, lambda x, y: alike[x, y])


def _size(table: Data) -> tuple[int, int]:
    return len(table.get("row_lines") or ()) + 1, len(table.get("column_lines") or ()) + 1


def _places(cell: dict[str, Any]) -> tuple[slice, slice]:
    row, column = cell["row"], cell["column"]
    return (
        slice(row, row + cell.get("row_span", 1)),
        slice(column, column + cell.get("column_span", 1)),
    )


def _spans(table: Data, size: tuple[int, int]) -> NDArray[np.int64]:
    """Return for each place where its cell begins and ends, seen from there: y0, x0, y1, x1."""
    grid = np.zeros((*size, 4), np.int64)
    rows, columns = np.indices(size)
    for cell in table["cells"]:
        at = _places(cell)
        grid[at] = at[0].start, at[1].start, at[0].stop, at[1].stop
    return grid - np.stack([rows, columns, rows, columns], axis=-1)


def _texts(table: Data, size: tuple[int, int]) -> NDArray[Any]:
    grid = np.full(size, "", object)
    for cell in table["cells"]:
        grid[_places(cell)] = " ".join((cell.get("text") or "").split())
    return grid


def _overlap(a: NDArray[np.int64], b: NDArray[np.int64]) -> Matrix:
    """Return the shared part of spans, over the smallest span around both."""
    shared = np.minimum(a[..., 2:], b[..., 2:]) - np.maximum(a[..., :2], b[..., :2])
    around = np.maximum(a[..., 2:], b[..., 2:]) - np.minimum(a[..., :2], b[..., :2])
    return shared.prod(axis=-1) / around.prod(axis=-1)


def _alike(left: list[str], right: list[str]) -> Matrix:
    """Return the share of characters in common of every two texts."""
    if len(left) * len(right) > _MOST_PAIRS:
        return (np.array(left, object)[:, None] == np.array(right, object)[None]).astype(float)
    found = np.zeros((len(left), len(right)))
    matcher = SequenceMatcher()
    for j, second in enumerate(right):
        matcher.set_seq2(second)  # which it prepares once for all of the others
        for i, first in enumerate(left):
            if first == second:
                found[i, j] = 1
            elif first and second:
                matcher.set_seq1(first)
                found[i, j] = matcher.ratio()
    return found


def _share(
    a: NDArray[Any], b: NDArray[Any], alike: Callable[[NDArray[Any], NDArray[Any]], Matrix]
) -> float:
    """Return twice what is alike in the rows and columns that belong together, over both sizes."""
    rows = _aligned(_best_of_lines(a, b, alike))
    columns = _aligned(_best_of_lines(a.swapaxes(0, 1), b.swapaxes(0, 1), alike))
    both = alike(a[np.ix_(rows[0], columns[0])], b[np.ix_(rows[1], columns[1])])
    return float(2 * both.sum() / (a.shape[0] * a.shape[1] + b.shape[0] * b.shape[1]))


def _best_of_lines(
    a: NDArray[Any], b: NDArray[Any], alike: Callable[[NDArray[Any], NDArray[Any]], Matrix]
) -> Matrix:
    """Return for every row of a and row of b how much is alike when they are laid side by side."""
    best = np.zeros((a.shape[0], b.shape[0], b.shape[1] + 1))
    for n in range(a.shape[1]):
        added = best[..., :-1] + alike(a[:, None, None, n], b[None])
        best[..., 1:] = np.maximum.accumulate(np.maximum(best[..., 1:], added), axis=-1)
    return best[..., -1]


def _aligned(gain: Matrix) -> tuple[list[int], list[int]]:
    """Return which rows belong together so that most is gained, without changing their order."""
    best = np.zeros((gain.shape[0] + 1, gain.shape[1] + 1))
    for i, row in enumerate(gain, 1):
        together = np.maximum(best[i - 1, 1:], best[i - 1, :-1] + row)
        best[i, 1:] = np.maximum.accumulate(together)
    i, j = gain.shape
    pairs: list[tuple[int, int]] = []
    while i and j:
        if best[i - 1, j - 1] + gain[i - 1, j - 1] == best[i, j]:
            i, j = i - 1, j - 1
            pairs.append((i, j))
        elif best[i - 1, j] == best[i, j]:
            i -= 1
        else:
            j -= 1
    return [i for i, _ in reversed(pairs)], [j for _, j in reversed(pairs)]
