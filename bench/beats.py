"""Measures how many heartbeats the built-in finder finds in ECGs that people annotated.

    uv run --project ../services/api python beats.py FOLDER [--rate 1000] [--upside-down] [--channel 0]

The folder has records in the format of WFDB with their annotations in files that end in .atr, such as
the MIT-BIH Arrhythmia Database: https://physionet.org/content/mitdb/1.0.0/. A beat counts as found when
a mark is within 150 ms of it, each mark for one beat at most, as ANSI/AAMI EC57 has it. All beats of the
record count, of every kind, from the first second on. Stretches of ventricular flutter are left out,
because there are no single beats in them.
"""

import argparse
import shutil
import tempfile
import time
from dataclasses import dataclass
from functools import partial
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from openannotate_server.finding import beats
from openannotate_server.media.signals import read_beats, read_wfdb

NEAR = 0.15  # seconds
# The codes of WFDB that stand for a beat, and for the beginning and the end of ventricular flutter.
BEATS = {*range(1, 14), 25, 30, 34, 35, 38, 41}
FLUTTER = (32, 33)


@dataclass
class Result:
    """How the finder did on one record."""

    name: str
    beats: int
    marks: int
    found: int
    channel: str | None
    seconds: float
    off: np.ndarray  # milliseconds from each beat to its mark
    # Of the beats of other kinds than most of the record, the share that is among the first marks when
    # those least like the others come first: among as many marks as there are such beats, and twice as many.
    first: tuple[float, float] | None


def resampled(values: np.ndarray, rate: float, wanted: float) -> np.ndarray:
    """Return a signal with another number of samples a second."""
    count = int(len(values) * wanted / rate)
    have, need = np.fft.rfft(values), np.zeros(count // 2 + 1, complex)
    both = min(len(have), len(need))
    need[:both] = have[:both]
    return np.fft.irfft(need, count) * count / len(values)


def matched(at: np.ndarray, marks: np.ndarray) -> list[tuple[int, int]]:
    """Pair beats with marks that are close enough, the closest first. Both are in order."""
    pairs = []
    for i, second in enumerate(at):
        first, last = np.searchsorted(marks, [second - NEAR, second + NEAR])
        pairs += [(abs(marks[j] - second), i, j) for j in range(first, last)]
    beat, mark, kept = set(), set(), []
    for _, i, j in sorted(pairs):
        if i not in beat and j not in mark:
            beat.add(i)
            mark.add(j)
            kept.append((i, j))
    return kept


def measure(asked: argparse.Namespace, name: str) -> Result:
    """Look for the beats of one record, and compare them with its annotations."""
    with tempfile.TemporaryDirectory() as folder:
        files, made = Path(folder, "files"), Path(folder, "made")
        files.mkdir()
        made.mkdir()
        for file in asked.folder.glob(f"{name}.*"):
            shutil.copy(file, files)
        recording = read_wfdb(files, made)
        rate = 1000 / recording.clocks[0].step
        signals = [(c.name, np.array(c.values)) for c in recording.channels]
    notes, _ = read_beats((asked.folder / f"{name}.atr").read_bytes())
    at = np.array([n.sample / rate for n in notes if n.code in BEATS])
    kind = np.array([n.code for n in notes if n.code in BEATS])
    edges = [n.sample / rate for n in notes if n.code in FLUTTER]

    if asked.channel is not None:
        signals = signals[asked.channel : asked.channel + 1]
    if asked.upside_down:
        signals = [(channel, -values) for channel, values in signals]
    if asked.rate:
        signals = [(channel, resampled(values, rate, asked.rate)) for channel, values in signals]
        rate = asked.rate
    began = time.perf_counter()
    found = beats.find([beats.Signal(channel, values, rate) for channel, values in signals])
    seconds = time.perf_counter() - began

    def is_counted(second: np.ndarray) -> np.ndarray:
        in_flutter = [(a - NEAR <= second) & (second <= b + NEAR) for a, b in zip(edges[::2], edges[1::2], strict=True)]
        return ~np.any(in_flutter, axis=0) if in_flutter else np.ones(len(second), bool)

    marks = found.at / 1000
    kind, at = kind[is_counted(at)], at[is_counted(at)]
    sure, marks = found.sure[is_counted(marks)], marks[is_counted(marks)]
    pairs = matched(at, marks)
    other = np.array([kind[i] != np.bincount(kind).argmax() for i, _ in pairs])
    first = None
    if (many := int(other.sum())) >= 5:
        order = other[np.argsort([sure[j] for _, j in pairs], kind="stable")]
        first = order[:many].sum() / many, order[: 2 * many].sum() / many
    off = np.array([1000 * (marks[j] - at[i]) for i, j in pairs])
    return Result(name, len(at), len(marks), len(pairs), found.channel, seconds, off, first)


def main() -> None:
    """Measure every record of a folder, and print the worst ones and all together."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--rate", type=float, help="Change the signals to this many samples a second")
    parser.add_argument("--upside-down", action="store_true")
    parser.add_argument("--channel", type=int, help="Look at this one only")
    asked = parser.parse_args()
    names = sorted(file.stem for file in asked.folder.glob("*.atr"))
    with Pool(4) as pool:
        results = pool.map(partial(measure, asked), names, chunksize=1)
    print("record   beats  missed  extra   found   right  channel")
    for r in sorted(results, key=lambda r: r.beats + r.marks - 2 * r.found, reverse=True):
        shares = f"{r.found / r.beats:7.2%} {r.found / max(r.marks, 1):7.2%}"
        print(f"{r.name:8}{r.beats:6}{r.beats - r.found:8}{r.marks - r.found:7} {shares}  {r.channel}")
    at, marks, found = (sum(getattr(r, key) for r in results) for key in ("beats", "marks", "found"))
    off = np.concatenate([r.off for r in results])
    first = np.mean([r.first for r in results if r.first], axis=0)
    print(f"{len(results)} records, {at:,} beats: {found / at:.2%} found, {found / marks:.2%} of the marks right")
    middle = np.median(np.abs(off))
    print(f"{np.mean(np.abs(off) <= 20):.1%} of the marks within 20 ms, half of them within {middle:.0f} ms")
    print(f"Of other beats than most, {first[0]:.0%} among as many first marks, {first[1]:.0%} among twice as many")
    print(f"{np.mean([r.seconds for r in results]):.2f} s for each record")


if __name__ == "__main__":
    main()
