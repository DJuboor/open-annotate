"""Measures how long arranging a dataset on its map takes, with how much memory, and how good it is.

    uv run --project ../services/api python map.py 10000 100000 1000000

The vectors are made up: groups of very different sizes, some of which overlap, and a few items that
belong to no group. They arrive in parts and are reduced at once, as maps.py reads them. Quality is the
share of the 10 closest items of a point, by all of its numbers, that are among its 30 closest on the map.
"""

import argparse
import multiprocessing
import platform
import resource
import sys
import time
from collections.abc import Iterator

import numpy as np
from openannotate_server.arrange import ASPECT, Axes, arrange, places_of

NUMBERS = 768
PART = 20_000
GROUPS = 40
ALONE = 0.03  # items that are in no group
WAYS = 12  # in which the items of one group differ
PROBES = 1000


class MadeUp:
    """Vectors as a model could make them. The same number gives the same ones."""

    def __init__(self, count: int) -> None:
        self.count = count
        rng = np.random.default_rng(3)
        size = rng.lognormal(0, 1.3, GROUPS)
        self.share = size / size.sum()
        themes = rng.normal(size=(GROUPS // 4, NUMBERS))
        # Four groups share a theme, so they are closer to each other and some overlap.
        self.center = themes[np.arange(GROUPS) % len(themes)] + 0.7 * rng.normal(size=(GROUPS, NUMBERS))
        self.ways = rng.normal(size=(GROUPS, WAYS, NUMBERS)) * rng.uniform(0.2, 0.6, (GROUPS, 1, 1))

    def part(self, start: int) -> np.ndarray:
        """Return the vectors from here on, up to PART of them."""
        n = min(PART, self.count - start)
        rng = np.random.default_rng([5, start])
        group = rng.choice(GROUPS, n, p=self.share)
        found = self.center[group] + 0.25 * rng.normal(size=(n, NUMBERS))
        for g in range(GROUPS):
            found[group == g] += rng.normal(size=((group == g).sum(), WAYS)) @ self.ways[g]
        alone = rng.random(n) < ALONE
        found[alone] = 1.5 * rng.normal(size=(alone.sum(), NUMBERS))
        return (found / np.linalg.norm(found, axis=1, keepdims=True)).astype(np.float32)

    def parts(self) -> Iterator[tuple[int, np.ndarray]]:
        """Go through all vectors."""
        for start in range(0, self.count, PART):
            yield start, self.part(start)


def closest(probes: np.ndarray, parts: Iterator[tuple[int, np.ndarray]], k: int) -> np.ndarray:
    """Return the k closest rows for each probe by comparing with every one."""
    best, far = np.zeros((len(probes), 0), int), np.zeros((len(probes), 0))
    for start, part in parts:
        apart = (probes**2).sum(1)[:, None] + (part**2).sum(1) - 2 * probes @ part.T
        rows = np.broadcast_to(np.arange(start, start + len(part)), apart.shape)
        best, far = np.concatenate([best, rows], 1), np.concatenate([far, apart], 1)
        keep = np.argsort(far, 1, kind="stable")[:, :k]
        best, far = np.take_along_axis(best, keep, 1), np.take_along_axis(far, keep, 1)
    return best


def measure(count: int) -> None:
    """Arrange this many vectors and print what it took."""
    made = MadeUp(count)
    vectors = np.empty((count, 64), np.float32)
    axes = Axes.of(made.part(0))
    for start, part in made.parts():
        vectors[start : start + len(part)] = axes.reduce(part)
    wall, cpu = time.perf_counter(), time.process_time()
    found = arrange(vectors)
    wall, cpu = time.perf_counter() - wall, time.process_time() - cpu
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (2**30 if sys.platform == "darwin" else 2**20)

    probe = np.sort(np.random.default_rng(0).choice(count, min(PROBES, count), replace=False))
    chosen = np.concatenate([part[probe[(probe >= s) & (probe < s + PART)] - s] for s, part in made.parts()])
    truth = closest(chosen, made.parts(), 11)
    at = places_of(found.places, found.aspect)
    flat = np.stack([at.real, at.imag], 1).astype(np.float64)
    shown = closest(flat[probe], ((s, flat[s : s + PART]) for s in range(0, count, PART)), 31)
    kept = [
        len((set(a) - {p}) & (set(b) - {p})) / 10
        for p, a, b in zip(probe.tolist(), truth.tolist(), shown.tolist(), strict=True)
    ]
    print(
        f"{count:>9,} items: {wall:6.1f} s, {cpu:6.1f} s of processor time, {peak:.2f} GB at most, "
        f"{np.mean(kept):.0%} of the closest kept, {len(found.regions)} groups, "
        f"{found.aspect:.2f} wide (of {ASPECT})",
        flush=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("counts", type=int, nargs="*", default=[10_000, 100_000, 1_000_000])
    print(platform.platform(), platform.machine())
    for count in parser.parse_args().counts:
        # A process of its own for each, because a process remembers its peak.
        run = multiprocessing.get_context("spawn").Process(target=measure, args=(count,))
        run.start()
        run.join()
