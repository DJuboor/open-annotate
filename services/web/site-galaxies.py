"""Makes the galaxies on the first screen of the public site, in src/site/galaxies.

    cd services/api && uv run python ../web/site-galaxies.py FOLDER

Only needed to change them. FOLDER has the middle 320 by 320 pixels of some pictures of Galaxy Zoo
DECaLS as images/NAME.webp and how many volunteers gave each answer in votes.csv, both from
https://zenodo.org/records/4573248. The server's own functions say which galaxies look alike, where
they go, and which of those that people differ about lie together.
"""

import base64
import csv
import json
import shutil
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray
from openannotate_server.alike.embedder import _look
from openannotate_server.arrange import Arrangement, Axes, arrange
from openannotate_server.doubts import lie_together
from PIL import Image

OUT = Path(__file__).resolve().parent / "src" / "site" / "galaxies"
ANSWERS = ["smooth", "spiral", "edge_on", "plain_disk", "artifact"]  # as ANSWERS in galaxies.ts
CUT = 200  # pixels in the middle of a picture; around them is only sky
# Pixels of a tile, tiles in a row, and rows of each sheet: one for the whole sky, two for up close.
SHEETS = {"sheet": (48, 44, 43), "near": (96, 40, 24)}
AGREED = 0.6  # with this share of the votes for one answer, a galaxy is not disputed
SPOTS, SMALLEST = 5, 6
# Without a majority in at most this many, and with one for each of the two answers in as many.
MOST_TIES, EACH_SIDE = 3, 2

Floats = NDArray[np.float32]


def tile(picture: Image.Image, side: int) -> Floats:
    """Return a galaxy on black, with more light and color than the telescope saw."""
    seen = np.asarray(picture.convert("RGB"), np.float32) / 255
    sky = np.median(seen, axis=(0, 1))
    noise = np.median(np.abs(seen - sky), axis=(0, 1)) * 1.48
    dark = np.minimum(sky + 2 * noise, 0.5)
    seen = np.clip((seen - dark) / (1 - dark), 0, 1)
    edge = (seen.shape[0] - CUT) // 2
    middle = Image.fromarray((seen[edge:-edge, edge:-edge] * 255).astype(np.uint8))
    small = np.asarray(middle.resize((side, side), Image.Resampling.LANCZOS), np.float32) / 255
    brightest = max(float(np.percentile(small.max(2), 99.7)), 0.08)
    small = small * min(0.92 / brightest, 2.6)
    gray = small.mean(2, keepdims=True)
    small = np.clip(gray + (small - gray) * 1.7, 0, 1)
    # Light at the edge of a tile would show as a line.
    y, x = np.mgrid[:side, :side] - (side - 1) / 2
    return small * np.clip((1 - np.hypot(x, y) / (side / 2)) / 0.3, 0, 1)[..., None]


def spots_of(votes: NDArray[np.int64], made: Arrangement) -> list[dict[str, Any]]:
    """Return large groups that lie together, each with another pair of answers."""
    most, total = votes.max(1), votes.sum(1)
    at = made.places / 65535 * (made.aspect, 1)
    two = np.sort(np.argsort(-votes, axis=1, kind="stable")[:, :2], axis=1)
    tied = (votes == most[:, None]).sum(1) > 1
    disputed = most / total < AGREED

    def is_good(members: NDArray[np.int64]) -> bool:
        sides = np.unique(votes[members[~tied[members]]].argmax(1), return_counts=True)[1]
        mixed = len(sides) == 2 and sides.min() >= EACH_SIDE
        return len(members) >= SMALLEST and tied[members].sum() <= MOST_TIES and mixed

    largest = []
    for pair in np.unique(two[disputed], axis=0):
        members = np.flatnonzero(disputed & (two == pair).all(1))
        number = lie_together(at[members])
        groups = [members[number == g] for g in np.unique(number) if g >= 0]
        if groups := [g for g in groups if is_good(g)]:
            largest.append((pair.tolist(), max(groups, key=len)))
    largest.sort(key=lambda spot: -len(spot[1]))
    spots = []
    for sides, members in sorted(largest[:SPOTS], key=lambda spot: spot[0]):
        middle = np.median(at[members], axis=0)
        away = np.hypot(*(at[members] - middle).T)
        # Those without a majority come first, because somebody has to look at them.
        order = np.lexsort((away, ~tied[members]))
        x, y = middle / (made.aspect, 1)
        spots.append(
            {"sides": sides, "x": round(x, 4), "y": round(y, 4), "members": members[order].tolist()}
        )
    return spots


def main(folder: Path) -> None:
    """Write the places, the votes, the spots and the pictures."""
    rows = list(csv.DictReader((folder / "votes.csv").open()))
    names = [row["iauname"] for row in rows]
    votes = np.array([[int(row[a]) for a in ANSWERS] for row in rows])
    files = [folder / "images" / f"{name}.webp" for name in names]
    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    with ThreadPoolExecutor(4) as pool:
        vectors = np.stack(list(pool.map(lambda file: _look(file.read_bytes()), files)))
        made = arrange(Axes.of(vectors).reduce(vectors))
        for name, (side, columns, rows_of_sheet) in SHEETS.items():
            tiles = pool.map(lambda file, side=side: tile(Image.open(file), side), files)
            count = -(-len(files) // (columns * rows_of_sheet))
            sheets = np.zeros((count, rows_of_sheet * side, columns * side, 3), np.float32)
            for n, one in enumerate(tiles):
                sheet, place = divmod(n, columns * rows_of_sheet)
                y, x = (side * p for p in divmod(place, columns))
                sheets[sheet, y : y + side, x : x + side] = one
            for number, sheet in enumerate(sheets, 1):
                picture = Image.fromarray((sheet * 255).astype(np.uint8))
                file = OUT / (f"{name}.webp" if count == 1 else f"{name}-{number}.webp")
                picture.save(file, quality=65, method=6)
    spots = spots_of(votes, made)
    large = sorted({n for spot in spots for n in spot["members"]})
    for n in large:
        Image.open(files[n]).save(OUT / f"{n}.webp", quality=70, method=6)
    text = {
        "aspect": round(made.aspect, 6),
        "places": base64.b64encode(made.places.astype("<u2").tobytes()).decode(),
        "votes": base64.b64encode(votes.astype(np.uint8).tobytes()).decode(),
        "names": {n: names[n] for n in large},
        "spots": spots,
    }
    (OUT / "galaxies.json").write_text(json.dumps(text, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
