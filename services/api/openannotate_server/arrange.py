"""Laying items out on a plane so that similar ones are close together.

Numbers in, numbers out, with nothing but numpy. maps.py brings the vectors and stores the result.

1.  Vectors are reduced to 64 numbers each, and every item gets its closest ones. Many items are
    first sorted into cells, and each is compared only with those in the cells around its own.
2.  The places come from t-SNE: close items attract each other, and all items repel each other.
    The repulsion is read off a grid, so a step costs little more than looking at every item.
    Above 100,000 items, a random part is laid out and the others go next to their closest ones.
    Then all of them settle.
3.  Groups end up far from each other, with a lot of nothing between them. A flow evens that out
    until the map fills a rectangle. It bends the plane but never tears or folds it, so what was
    apart stays apart and what was close stays close.
4.  Groups are where many items are close together. From every place, going to where there are more
    leads to the middle of its group, and groups without a thinner part between them are one.
    Of voices it is known how much two recordings of one person differ. There, each person is a
    group.

The same input always gives the same map.
"""

import os
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

import numpy as np
from numpy.typing import NDArray

Floats = NDArray[np.float32]
Places = NDArray[np.complex64]  # x + iy, with y downwards
Report = Callable[[float], None]

SIZE = 64  # numbers that are left of a vector
NEAR = 15  # closest points that a map knows of each point
ASPECT = 1.6
NOWHERE = 65535  # the region of a point that is in none

_LAID_OUT = 100_000
_COMPARED = 12_000  # vectors that each is compared with when there are many
_KEEP = 0.75  # with this share of known items, the old map is extended and not made again
_FEW = 20  # items that need no groups


@dataclass
class Region:
    """A group of similar items: where its name goes, how many it has, and typical ones."""

    x: float  # both from 0 to 1
    y: float
    count: int
    examples: list[int]


@dataclass
class Arrangement:
    """A map, with one row for each vector."""

    places: NDArray[np.uint16]  # [n, 2], over the whole width and the whole height
    aspect: float  # width divided by height
    regions: list[Region]
    region_of: NDArray[np.uint16]
    oddness: NDArray[np.uint8]
    near: NDArray[np.uint32]  # [n, up to NEAR], the closest first
    are_same: bool = False  # each region is one and the same thing, such as a person


@dataclass(frozen=True)
class Axes:
    """The directions in which vectors differ most."""

    center: Floats
    directions: Floats

    @classmethod
    def of(cls, vectors: Floats, size: int = SIZE) -> "Axes":
        """Find them in some vectors, which should be a random part of all."""
        center = vectors.mean(0)
        apart = vectors - center
        _, found = np.linalg.eigh(apart.T @ apart)
        directions = found[:, ::-1][:, :size]
        # The sign of a direction is arbitrary, and would turn the map around.
        largest = np.abs(directions).argmax(0)
        directions = directions * np.sign(directions[largest, np.arange(directions.shape[1])])
        return cls(center, directions.astype(np.float32))

    def reduce(self, vectors: Floats) -> Floats:
        """Return the vectors in these directions."""
        return (vectors - self.center) @ self.directions


def arrange(
    vectors: Floats,
    old: Places | None = None,
    report: Report = lambda _: None,
    same: float | None = None,
) -> Arrangement:
    """Lay out items by their vectors.

    Args:
        vectors: One row for each item, from Axes.reduce.
        old: Where the items are on the map before this one, as places_of returns it, and NaN for
            new ones. Items keep these places unless a large part is new.
        report: Is told the share of the work that is done. May raise to stop.
        same: How far items of one thing are from each other, when that is known, see one_and_same.
            Then each such thing is a region, unless hardly any has enough items.
    """
    n = len(vectors)
    if n == 0:
        regions, odd, near = (
            np.zeros(shape, t) for shape, t in ((0, "u2"), (0, "u1"), ((0, 0), "u4"))
        )
        return Arrangement(np.zeros((0, 2), np.uint16), ASPECT, [], regions, odd, near)
    rng = np.random.default_rng(0)
    # Copies of one picture have no closest ones among each other. A trace of noise picks some.
    noise = rng.standard_normal(vectors.shape, np.float32)
    noise *= 1e-4 * float(np.sqrt(np.mean(vectors**2))) + 1e-9
    vectors = vectors + noise
    del noise
    near, distance = nearest(vectors, min(NEAR, n - 1), lambda s: report(0.4 * s))
    known = np.isfinite(old) if old is not None else np.zeros(n, bool)
    if old is not None and known.any() and known.mean() >= _KEEP:
        places = _extend(old, known, vectors, near, rng)
    else:
        places = _lay_out_many(vectors, near, old, rng, lambda s: report(0.4 + 0.5 * s))
        places = _fill_rectangle(places, turn=not known.any())
    places, aspect = _to_box(_make_room(places, near, rng))
    group = None if same is None else _large_ones(one_and_same(vectors, near, same))
    region_of, regions = _regions(places, aspect, vectors, group)
    report(1)
    return Arrangement(
        places=np.stack([places.real / aspect * 65535, places.imag * 65535], 1)
        .round()
        .astype(np.uint16),
        aspect=aspect,
        regions=regions,
        region_of=region_of,
        oddness=_oddness(near, distance),
        near=near.astype(np.uint32),
        are_same=group is not None,
    )


def places_of(packed: NDArray[np.uint16], aspect: float) -> Places:
    """Return the places of a map as arrange works with them: the height is 1."""
    return ((packed[:, 0] * aspect + 1j * packed[:, 1]) / 65535).astype(np.complex64)


def _to_box(places: Places) -> tuple[Places, float]:
    """Move and scale a map so that it fills a box of height 1 with a small margin."""
    x, y = places.real, places.imag
    width, height = max(float(np.ptp(x)), 1e-6), max(float(np.ptp(y)), 1e-6)
    # A few items in a row would make a map that is all width.
    height = max(height, width / 4)
    width = max(width, height)
    margin = 0.03 * height
    middle = (x.max() + x.min()) / 2 + 1j * (y.max() + y.min()) / 2
    corner = middle - (width / 2 + margin) - 1j * (height / 2 + margin)
    places = ((places - corner) / (height + 2 * margin)).astype(np.complex64)
    return places, float((width + 2 * margin) / (height + 2 * margin))


# --- The closest items -------------------------------------------------------------------


def _threads() -> ThreadPoolExecutor:
    """Return a few threads. Others have work to do on this machine as well."""
    return ThreadPoolExecutor(min(max((os.cpu_count() or 2) // 3, 1), 8))


def nearest(
    vectors: Floats, k: int, report: Report = lambda _: None
) -> tuple[NDArray[np.int32], Floats]:
    """Return the k closest others of every vector, the closest first, and how far they are.

    Among more than _COMPARED vectors, a few of the closest ones can be missed.
    """
    n = len(vectors)
    near, distance = np.zeros((n, k), np.int32), np.zeros((n, k), np.float32)
    if k == 0:
        return near, distance
    squares = (vectors * vectors).sum(1)
    cells, around = _cells(vectors)
    blocks = [(c, start) for c, cell in enumerate(cells) for start in range(0, len(cell), 512)]

    def compare(block: tuple[int, int]) -> None:
        c, start = block
        rows = cells[c][start : start + 512]
        others = np.concatenate([cells[a] for a in around[c]])
        apart = vectors[rows] @ vectors[others].T
        apart *= -2
        apart += squares[others]
        apart += squares[rows, None]
        # A cell comes first among those around it, so this is where each meets itself.
        apart[np.arange(len(rows)), start + np.arange(len(rows))] = np.inf
        found = np.argpartition(apart, k - 1, axis=1)[:, :k]
        value = np.take_along_axis(apart, found, 1)
        order = np.argsort(value, 1)
        near[rows] = others[np.take_along_axis(found, order, 1)]
        distance[rows] = np.sqrt(np.maximum(np.take_along_axis(value, order, 1), 0))

    with _threads() as pool:
        for done, _ in enumerate(pool.map(compare, blocks)):
            report((done + 1) / len(blocks))
    return near, distance


def _cells(vectors: Floats) -> tuple[list[NDArray[np.int64]], list[NDArray[np.int64]]]:
    """Sort vectors into cells of close ones.

    Returns:
        The vectors in each cell, and for each cell those to look into: itself, and then the
        closest others until there are enough vectors to compare with.
    """
    n = len(vectors)
    if n <= _COMPARED:
        return [np.arange(n)], [np.array([0])]
    rng = np.random.default_rng(1)
    count = int(np.sqrt(n))
    sample = vectors[rng.choice(n, min(n, 32 * count), replace=False)]
    centers = sample[:count].copy()
    for _ in range(6):
        cell = _closest(sample, centers)
        sizes = np.bincount(cell, minlength=count)
        order = np.argsort(cell, kind="stable")
        sums = np.add.reduceat(sample[order], np.minimum(np.cumsum(sizes) - sizes, len(order) - 1))
        centers = np.where(sizes[:, None] > 0, sums / np.maximum(sizes, 1)[:, None], centers)
    cell = _closest(vectors, centers)
    cells = np.split(np.argsort(cell, kind="stable"), np.cumsum(np.bincount(cell))[:-1])
    kept = [c for c, members in enumerate(cells) if len(members)]
    cells, centers = [cells[c] for c in kept], centers[kept]
    sizes = np.array([len(c) for c in cells])
    apart = ((centers[:, None] - centers[None]) ** 2).sum(2)
    np.fill_diagonal(apart, -1)
    order = np.argsort(apart, 1, kind="stable")
    enough = (np.cumsum(sizes[order], 1) < _COMPARED).sum(1) + 1
    return cells, [row[:count] for row, count in zip(order, enough, strict=True)]


def _closest(vectors: Floats, centers: Floats) -> NDArray[np.int64]:
    """Return which center each vector is closest to."""
    squares = (centers * centers).sum(1)
    parts = [vectors[a : a + 8192] for a in range(0, len(vectors), 8192)]
    return np.concatenate([(squares - 2 * (part @ centers.T)).argmin(1) for part in parts])


def _oddness(near: NDArray[np.int32], distance: Floats) -> NDArray[np.uint8]:
    """Rank items by how far their closest ones are, compared with how far those have it."""
    n, k = near.shape
    if k == 0:
        return np.zeros(n, np.uint8)
    own = distance[:, :10].mean(1) + 1e-12
    unlike = own / own[near[:, :10]].mean(1)
    rank = np.empty(n, np.int64)
    rank[np.argsort(unlike, kind="stable")] = np.arange(n)
    return (rank * 255 // max(n - 1, 1)).astype(np.uint8)


# --- The places --------------------------------------------------------------------------


def _lay_out_many(
    vectors: Floats,
    near: NDArray[np.int32],
    old: Places | None,
    rng: np.random.Generator,
    report: Report,
) -> Places:
    """Lay out all items, or some of them and then the others next to those."""
    n = len(vectors)
    start = _start(vectors, near, old, rng)
    if n <= _LAID_OUT:
        return _lay_out(start, near, report)
    some = np.sort(rng.choice(n, _LAID_OUT, replace=False))
    their, _ = nearest(vectors[some], NEAR, lambda s: report(0.1 * s))
    places = np.full(n, np.nan, np.complex64)
    places[some] = _lay_out(start[some], their, lambda s: report(0.1 + 0.4 * s))
    places = _place_others(places, near, rng) * np.sqrt(n / _LAID_OUT).astype(np.float32)
    # With room for all, a few steps are enough for everybody to find their closest ones.
    return _lay_out(places, near, lambda s: report(0.5 + 0.5 * s), gather=0, settle=50)


def _start(
    vectors: Floats, near: NDArray[np.int32], old: Places | None, rng: np.random.Generator
) -> Places:
    """Return where items are before they move: on the old map, or as flat as they come."""
    if old is not None and np.isfinite(old).sum() > 1:
        start = _place_others(old, near, rng)
    elif vectors.shape[1] > 1:
        start = vectors[:, 0] + 1j * vectors[:, 1]
    else:
        start = vectors.sum(1) + 1j * rng.normal(0, 1e-3, len(vectors))
    start = start - start.mean()
    return (start / max(float(np.std(start.real)), 1e-12)).astype(np.complex64)


_GATHER, _SETTLE = 200, 300  # steps
_SPACING = 0.7  # of the grid, where 1 is the distance at which attraction gets weaker


def _lay_out(
    start: Places,
    near: NDArray[np.int32],
    report: Report,
    gather: int = _GATHER,
    settle: int = _SETTLE,
) -> Places:
    """Let close items attract each other and all repel each other until they come to rest.

    This is t-SNE, where every item is attracted by its closest ones alike. For the first steps
    the attraction is much stronger, so that items find their group.
    """
    n, k = near.shape
    if n <= 2 * NEAR:  # too few to tell who is close: they stay as flat as they came
        return start
    flat = near.ravel()
    places, speed = start.copy(), np.zeros(n, np.complex64)
    for step in range(gather + settle):
        pull, inertia = (12, 0.5) if step < gather else (1, 0.8)
        apart = places[:, None] - places[near]
        force = pull / (2 * n * k) / (1 + apart.real**2 + apart.imag**2) * apart
        change = force.sum(1)
        force = force.ravel()
        change -= np.bincount(flat, force.real, n) + 1j * np.bincount(flat, force.imag, n)
        change -= _repulsion(places)
        speed = inertia * speed - (4 * n / pull) * change
        # Nobody may jump over a whole group in one step.
        speed *= np.minimum(1, 5 / np.maximum(np.abs(speed), 1e-9))
        places = (places + speed).astype(np.complex64)
        if step % 10 == 0:
            report(step / (gather + settle))
    return places


def _repulsion(places: Places) -> NDArray[np.complex128]:
    """Return how much all others together push each item away.

    Items are spread over the corners of their grid square. The push of all of them on every corner
    is one convolution, and each item reads its own from the corners around it.
    """
    corner = places.real.min() + 1j * places.imag.min()
    widest = max(float(np.ptp(places.real)), float(np.ptp(places.imag)))
    spacing = max(_SPACING, widest / 1000)
    at = (places - corner) / spacing
    # Twice as large as the items need, because a convolution by Fourier wraps around.
    width, height = (_fast(2 * int(side.max()) + 4) for side in (at.real, at.imag))
    column, row = at.real.astype(np.int64), at.imag.astype(np.int64)
    right, below = at.real - column, at.imag - row
    corners = [
        (row * width + column, (1 - right) * (1 - below)),
        (row * width + column + 1, right * (1 - below)),
        ((row + 1) * width + column, (1 - right) * below),
        ((row + 1) * width + column + 1, right * below),
    ]
    filled = sum(np.bincount(c, share, width * height) for c, share in corners)
    spectrum = np.fft.rfft2(filled.reshape(height, width).astype(np.float32))
    x = np.fft.fftfreq(width, 1 / width).astype(np.float32) * spacing
    y = np.fft.fftfreq(height, 1 / height).astype(np.float32)[:, None] * spacing
    closeness = 1 / (1 + x**2 + y**2)

    def read(kernel: Floats) -> NDArray[np.float32]:
        pushed = np.fft.irfft2(spectrum * np.fft.rfft2(kernel), (height, width)).ravel()
        return sum(pushed[c] * share for c, share in corners)

    total = read(closeness).sum() - len(places)  # without what each does to itself
    return (read(x * closeness**2) + 1j * read(y * closeness**2)) / max(total, 1e-12)


def _fast(size: int) -> int:
    """Return the next size for which a Fourier transform is quick."""
    return min(f * 2 ** max(int(np.ceil(np.log2(size / f))), 0) for f in (1, 3, 5, 9, 15))


def _place_others(places: Places, near: NDArray[np.int32], rng: np.random.Generator) -> Places:
    """Put items without a place next to their closest ones that have one.

    Some have none among their closest ones at first, but once those are placed they do. What is
    left in the end resembles nothing that has a place, and goes to the middle.
    """
    places = places.copy()
    has = np.isfinite(places)
    middle = places[has].mean()
    size = float(np.ptp(places[has].real) + np.ptp(places[has].imag))
    apart = size / max(np.sqrt(len(places)), 1) / 4  # about half of the way to the next item
    waiting = np.flatnonzero(~has)
    while len(waiting):
        found = []
        for start in range(0, len(waiting), 50_000):
            rows = waiting[start : start + 50_000]
            theirs = places[near[rows]]
            there = np.isfinite(theirs)
            some = there.any(1)
            rows, theirs, there = rows[some], theirs[some], there[some]
            closest = theirs[np.arange(len(rows)), there.argmax(1)]
            # The middle of two groups would be in neither, so only those around the closest count.
            there &= np.abs(np.where(there, theirs, 0) - closest[:, None]) < 0.02 * size
            found.append((rows, np.where(there, theirs, 0).sum(1) / there.sum(1)))
        rows = np.concatenate([r for r, _ in found])
        if not len(rows):
            places[waiting] = middle
            rows = waiting
        else:
            places[rows] = np.concatenate([p for _, p in found])
        places[rows] += apart * (rng.normal(size=len(rows)) + 1j * rng.normal(size=len(rows)))
        waiting = waiting[~np.isfinite(places[waiting])]
    return places


# --- Going on from an old map ------------------------------------------------------------


def _extend(
    old: Places,
    known: NDArray[np.bool_],
    vectors: Floats,
    near: NDArray[np.int32],
    rng: np.random.Generator,
) -> Places:
    """Add new items to a map without moving the others.

    What resembles known items goes next to them. New items that mostly resemble each other get
    free room, as close as possible to what they resemble a little.
    """
    if known.all():
        return old
    strange = ~known & (known[near].mean(1) < 0.2)
    group = _connected(np.flatnonzero(strange), near)
    counts = np.bincount(group[strange], minlength=1)
    places = old.copy()
    area = np.ptp(old[known].real) * np.ptp(old[known].imag) / known.sum()  # of one item
    for g in np.flatnonzero(counts >= NEAR):
        members = np.flatnonzero(group == g)
        theirs, _ = nearest(vectors[members], min(NEAR, len(members) - 1))
        shape = _lay_out(_start(vectors[members], theirs, None, rng), theirs, lambda _: None)
        shape -= shape.mean()
        radius = np.sqrt(len(members) * area) / 3
        shape *= radius / max(float(np.abs(shape).max()), 1e-9)
        there = np.flatnonzero(np.isfinite(places))
        like = there[_closest(vectors[members].mean(0)[None], vectors[there])[0]]
        places[members] = shape + _free_room(places[there], places[like], radius)
    return _place_others(places, near, rng)


def _connected(rows: NDArray[np.int64], near: NDArray[np.int32]) -> NDArray[np.int64]:
    """Number the groups of these items that are joined by being close. All others get -1."""
    group = np.full(len(near), -1)
    group[rows] = rows
    one, other = np.repeat(rows, near.shape[1]), near[rows].ravel()
    one, other = one[group[other] >= 0], other[group[other] >= 0]
    while True:
        before = group.copy()
        np.minimum.at(group, one, before[other])
        np.minimum.at(group, other, before[one])
        if (group == before).all():
            break
    _, group[rows] = np.unique(group[rows], return_inverse=True)
    return group


def _free_room(taken: Places, wish: complex, radius: float) -> complex:
    """Return a place close to a wish around which nobody is within a radius and some space.

    Room outside of the map counts as further away, the more it makes the whole map larger.
    """
    step = radius / 4
    reach = 6  # steps: the radius and half of it
    low, high = (f(taken.real) + 1j * f(taken.imag) for f in (np.min, np.max))
    corner = low - (2 * reach + 1) * step * (1 + 1j)
    at = (taken - corner) / step
    width, height = (int(side.max()) + 4 * reach + 3 for side in (at.real, at.imag))
    is_taken = np.zeros((height, width))
    is_taken[at.imag.astype(int), at.real.astype(int)] = 1
    sums = np.pad(is_taken, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
    side = 2 * reach + 1
    around = sums[side:, side:] - sums[:-side, side:] - sums[side:, :-side] + sums[:-side, :-side]
    row, column = np.nonzero(around == 0)
    free = corner + step * (column + reach + 0.5 + 1j * (row + reach + 0.5))
    wide = np.maximum(free.real + radius, high.real) - np.minimum(free.real - radius, low.real)
    tall = np.maximum(free.imag + radius, high.imag) - np.minimum(free.imag - radius, low.imag)
    size = np.maximum(wide / ASPECT, tall)
    return complex(free[(np.abs(free - wish) + 3 * size).argmin()])


# --- Filling a rectangle -----------------------------------------------------------------

_ROWS = 100
_FEW_ENOUGH = 500  # items to compare all of them with each other
_ROOM = 0.3  # around an item, compared with its share of the map
_EMPTY = 0.5  # how much room empty parts keep, compared with parts full of items


def _blur(filled: NDArray[np.float64], width: float) -> NDArray[np.float64]:
    """Return a grid with every value spread over those around it."""
    reach = int(3 * width) + 1
    kernel = np.exp(-0.5 * (np.arange(-reach, reach + 1) / width) ** 2)
    kernel /= kernel.sum()
    padded = np.pad(filled, reach, mode="symmetric")
    padded = np.apply_along_axis(np.convolve, 0, padded, kernel, "valid")
    return np.apply_along_axis(np.convolve, 1, padded, kernel, "valid")


def _fill_rectangle(places: Places, *, turn: bool) -> Places:
    """Bend the plane so that the items fill a rectangle and little of it is empty.

    How full the plane is spreads out like heat, and carries the items along until it is the same
    everywhere. That is the method of Gastner and Newman for maps in which countries are as large
    as their population. Heat stays within the walls, and cosines describe it exactly.
    """
    if len(places) < 2:
        return places
    angles = np.exp(1j * np.linspace(0, np.pi, 36, endpoint=False)) if turn else np.ones(1)
    sizes = [max(np.ptp((places * a).real) / ASPECT, np.ptp((places * a).imag)) for a in angles]
    best = int(np.argmin(sizes))
    places = places * angles[best]
    # Most maps are as wide as they are high. Being a little wider does no harm to them.
    wider = min(ASPECT * np.ptp(places.imag) / max(np.ptp(places.real), 1e-9), 1.3)
    if wider > 1:
        places = places.real * wider + 1j * places.imag
        sizes[best] = max(np.ptp(places.real) / ASPECT, np.ptp(places.imag))
    columns = int(_ROWS * ASPECT)
    middle = (places.real.max() + places.real.min()) / 2
    middle += 1j * (places.imag.max() + places.imag.min()) / 2
    at = (places - middle) / (1.08 * max(sizes[best], 1e-9)) * _ROWS + (columns + 1j * _ROWS) / 2
    cell = at.imag.astype(int) * columns + at.real.astype(int)
    filled = np.bincount(cell, minlength=_ROWS * columns).reshape(_ROWS, columns)
    full = _blur(filled.astype(float), 1.5)
    full = full / full[full > 0.02 * full.max()].mean() + _EMPTY
    corners = _flow(full)
    return (_read(corners[0], at.real, at.imag) + 1j * _read(corners[1], at.real, at.imag)).astype(
        np.complex64
    )


def _flow(full: NDArray[np.float64]) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    """Return where the corners of the grid squares end up when what fills them spreads out."""
    rows, columns = full.shape
    wave_x = np.pi * np.arange(columns) / columns
    wave_y = np.pi * np.arange(rows)[:, None] / rows
    half = np.arange(columns) + 0.5, np.arange(rows) + 0.5
    amount = np.cos(half[1] * wave_y) @ full @ np.cos(half[0][:, None] * wave_x)
    amount *= 4 / (rows * columns)
    amount[0] /= 2
    amount[:, 0] /= 2
    x, y = np.arange(columns + 1.0), np.arange(rows + 1.0)
    cos_x, sin_x = np.cos(wave_x[:, None] * x), np.sin(wave_x[:, None] * x)
    cos_y, sin_y = np.cos(y[:, None] * wave_y.T), np.sin(y[:, None] * wave_y.T)

    def speed(time: float) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
        left = amount * np.exp(-(wave_x**2 + wave_y**2) * time)
        there = cos_y @ left @ cos_x
        return cos_y @ (left * wave_x) @ sin_x / there, sin_y @ (left * wave_y) @ cos_x / there

    at_x, at_y = np.meshgrid(x, y)
    time, end = 0.0, 3 * (columns / np.pi) ** 2
    while time < end:
        now = speed(time)
        to_x, to_y = _read(now[0], at_x, at_y), _read(now[1], at_x, at_y)
        fastest = max(np.abs(to_x).max(), np.abs(to_y).max())
        if fastest * (end - time) < 0.05:
            break
        step = min(0.5 / fastest, end - time, 0.1 + time / 2)
        # Half a step first, and from there with the speed that is found there.
        half_x, half_y = at_x + to_x * step / 2, at_y + to_y * step / 2
        then = speed(time + step / 2)
        at_x = np.clip(at_x + _read(then[0], half_x, half_y) * step, 0, columns)
        at_y = np.clip(at_y + _read(then[1], half_x, half_y) * step, 0, rows)
        time += step
    return at_x, at_y


def _read(
    corners: NDArray[np.float64], x: NDArray[np.floating], y: NDArray[np.floating]
) -> NDArray[np.float64]:
    """Return the values between the corners of a grid."""
    rows, columns = corners.shape
    x, y = np.clip(x, 0, columns - 1 - 1e-6), np.clip(y, 0, rows - 1 - 1e-6)
    column, row = x.astype(int), y.astype(int)
    right, below = x - column, y - row
    above = corners[row, column] * (1 - right) + corners[row, column + 1] * right
    under = corners[row + 1, column] * (1 - right) + corners[row + 1, column + 1] * right
    return above * (1 - below) + under * below


def _make_room(places: Places, near: NDArray[np.int32], rng: np.random.Generator) -> Places:
    """Move items off each other that are closest to each other.

    A group of hardly more items than each is attracted by meets in a single point, as do copies.
    """
    n, k = near.shape
    one, other = np.repeat(np.arange(n), k), near.ravel()
    if n <= _FEW_ENOUGH:
        one, other = np.triu_indices(n, 1)
    room = _ROOM * np.sqrt(np.ptp(places.real) * np.ptp(places.imag) / n)
    trace = rng.standard_normal((n, 2)) * 1e-3 * room  # to know where to move from the same place
    places = places + trace[:, 0] + 1j * trace[:, 1]
    for _ in range(100 if n <= _FEW_ENOUGH else 30):
        apart = places[one] - places[other]
        far = np.abs(apart)
        tight = np.flatnonzero(far < 0.95 * room)
        if not len(tight):
            break
        push = apart[tight] / np.maximum(far[tight], 1e-12) * (room - far[tight]) / 3
        move = np.bincount(one[tight], push.real, n) + 1j * np.bincount(one[tight], push.imag, n)
        move -= np.bincount(other[tight], push.real, n)
        move -= 1j * np.bincount(other[tight], push.imag, n)
        places = places + move * np.minimum(1, room / np.maximum(np.abs(move), 1e-12))
    return places.astype(np.complex64)


# --- Groups ------------------------------------------------------------------------------

_FEWEST, _MOST = 5, 60  # groups that say something about a dataset
_MOST_KNOWN = 500  # groups of which each is one thing
_THIN = 0.4  # of the usual density: here nobody belongs to a group
_EXAMPLES = 8


def one_and_same(vectors: Floats, near: NDArray[np.integer], far: float) -> NDArray[np.int64]:
    """Return a number for each item, the same for those of one thing, such as one person.

    The two closest groups become one, as long as their items are close enough in the mean. Looking
    at the mean of all keeps a few that are in between from joining two people.

    Args:
        vectors: The items, in all directions of vectors of length 1.
        near: The closest others of each.
        far: The mean cosine distance from which on two groups are not of one thing.
    """
    n = len(vectors)
    group, count = np.arange(n), np.ones(n)
    middle = vectors.astype(np.float64)
    square = (middle**2).sum(1)  # the mean of its members
    one, other = np.repeat(group, near.shape[1]), near.ravel().astype(np.int64)
    is_last = False
    while True:
        low, high = np.minimum(group[one], group[other]), np.maximum(group[one], group[other])
        low, high = np.divmod(np.unique((low * n + high)[low != high]), n)
        # Half of the squared distance is the cosine distance of vectors of length 1.
        apart = (square[low] + square[high]) / 2 - (middle[low] * middle[high]).sum(1)
        is_close = apart < far
        low, high, apart = low[is_close], high[is_close], apart[is_close]
        if not len(low):
            if is_last:
                return group
            # The closest ones of an item in a large group are all in there, so compare the groups.
            large = np.flatnonzero(count >= _FEWEST)[: 4 * _MOST_KNOWN]
            one, other = (large[side] for side in np.triu_indices(len(large), 1))
            is_last = True
            continue
        closest = np.full(n, np.inf)
        np.minimum.at(closest, low, apart)
        np.minimum.at(closest, high, apart)
        both = (apart <= closest[low]) & (apart <= closest[high])
        to = np.arange(n)
        to[high[both]] = low[both]
        while (to[to] != to).any():
            to = to[to]
        total = np.maximum(np.bincount(to, count, n), 1)
        joined = np.zeros_like(middle)
        np.add.at(joined, to, middle * count[:, None])
        middle, square = joined / total[:, None], np.bincount(to, square * count, n) / total
        group, count = to[group], np.bincount(to, count, n)


def _large_ones(group: NDArray[np.int64]) -> NDArray[np.int64] | None:
    """Return -1 for those in groups of a few. None when most are, or when there are too many."""
    sizes = np.bincount(group, minlength=1)
    found = np.where(sizes[group] >= _FEWEST, group, -1)
    is_useful = np.mean(found >= 0) >= 0.5 and np.sum(sizes >= _FEWEST) <= _MOST_KNOWN
    return found if is_useful else None


def _regions(
    places: Places, aspect: float, vectors: Floats, known: NDArray[np.int64] | None = None
) -> tuple[NDArray[np.uint16], list[Region]]:
    """Return the group of every item, or NOWHERE, and the groups, the largest first.

    Args:
        places: Where the items are.
        aspect: The width of the map.
        vectors: The items.
        known: The group of each, or -1, when it does not follow from the places.
    """
    n = len(places)
    region_of = np.full(n, NOWHERE, np.uint16)
    if n < _FEW:
        return region_of, []
    # The more items there are, the smaller are the details that are no accident.
    width = 0.107 * n ** (-1 / 6)
    rows = int(np.clip(3 / width, 64, 400))
    columns = max(int(rows * aspect), 1)
    column = np.minimum(places.real / aspect * columns, columns - 1).astype(int)
    row = np.minimum(places.imag * rows, rows - 1).astype(int)
    cell = row * columns + column
    filled = np.bincount(cell, minlength=rows * columns).reshape(rows, columns)
    density = _blur(filled.astype(float), width * rows)
    usual = float(np.median(density.ravel()[cell]))
    group = np.full(n, -1) if known is None else known
    # Groups stay apart when the density between them falls below this share of the less dense one.
    for share in (0.8, 0.7, 0.6, 0.5, 0.4, 0.3) if known is None else ():
        found = _dense_parts(density, _THIN * usual, share)[cell]
        sizes = np.bincount(found[found >= 0], minlength=1)
        found[(found >= 0) & (sizes[found] < max(_FEWEST, n // 1000))] = -1
        group = found
        if len(np.unique(found[found >= 0])) <= _MOST:
            break
    ids, number, counts = np.unique(group[group >= 0], return_inverse=True, return_counts=True)
    rank = np.empty(len(ids), int)
    rank[np.argsort(-counts, kind="stable")] = np.arange(len(ids))
    region_of[group >= 0] = rank[number]
    regions = []
    for r in range(len(ids)):
        members = np.flatnonzero(region_of == r)
        densest = members[density.ravel()[cell[members]].argmax()]
        center = vectors[members].mean(0)
        typical = np.argsort(((vectors[members] - center) ** 2).sum(1), kind="stable")
        regions.append(
            Region(
                x=(column[densest] + 0.5) / columns,
                y=(row[densest] + 0.5) / rows,
                count=len(members),
                examples=members[typical[:_EXAMPLES]].tolist(),
            )
        )
    return region_of, regions


def _dense_parts(density: NDArray[np.float64], thin: float, share: float) -> NDArray[np.int64]:
    """Return the group of every cell of a grid, and -1 where the density is thin.

    The cells are gone through from the densest to the thinnest. One without a group next to it
    starts its own, and others join the group beside them. Where two groups meet, they become one
    unless the density is much lower there than in the middle of both.
    """
    rows, columns = density.shape
    wide = columns + 2  # with a border, so that every cell has eight others around it
    level = np.pad(density, 1).ravel()
    order = np.argsort(-level, kind="stable")
    order = order[level[order] > thin]
    around = [-1, 1, -wide, wide, -wide - 1, -wide + 1, wide - 1, wide + 1]
    level_of = level.tolist()
    group = [-1] * len(level_of)
    joined: dict[int, int] = {}

    def middle(cell: int) -> int:
        while joined[cell] != cell:
            joined[cell] = cell = joined[joined[cell]]
        return cell

    for cell in order.tolist():
        middles = {middle(group[cell + o]) for o in around if group[cell + o] >= 0}
        if not middles:
            joined[cell] = group[cell] = cell
            continue
        densest = max(middles, key=lambda t: (level_of[t], t))
        group[cell] = densest
        for other in middles - {densest}:
            if level_of[cell] > share * level_of[other]:
                joined[other] = densest
    found = np.array([middle(g) if g >= 0 else -1 for g in group]).reshape(rows + 2, wide)
    _, number = np.unique(np.append(found[1:-1, 1:-1].ravel(), -1), return_inverse=True)
    return number[:-1] - 1
