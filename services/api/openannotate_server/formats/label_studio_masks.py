"""The run-length encoding of brush masks in Label Studio.

A mask is a picture with four values for each pixel (red, green, blue, opacity), row by row,
packed by rle-pack of thi.ng: a stream of bits with a header (32 bits for the number of values,
5 for the size of a value less one, four times 4 for the sizes of run lengths less one), then
runs. A run is a bit that says whether it repeats one value, 2 bits that choose the size of its
length, its length less one, and the value, or else that many values.
"""

from collections.abc import Sequence

import numpy as np
from numpy.typing import NDArray

_LENGTH_BITS = (3, 4, 8, 16)
_VALUE_BITS = 8


def encode(bitmap: NDArray[np.bool_]) -> list[int]:
    """Return a bitmap, indexed [row, column], as the bytes of a brush mask."""
    flat = np.asarray(bitmap, np.bool_).ravel()
    edges = np.concatenate([[0], np.flatnonzero(flat[1:] != flat[:-1]) + 1, [flat.size]])
    bits = [f"{4 * flat.size:032b}{_VALUE_BITS - 1:05b}"]
    bits += [f"{size - 1:04b}" for size in _LENGTH_BITS]
    longest = 1 << _LENGTH_BITS[-1]
    for start, length in zip(edges[:-1].tolist(), np.diff(edges).tolist(), strict=True):
        value = f"{255 if flat[start] else 0:08b}"
        left = 4 * length
        while left:
            run = min(left, longest)
            size = next(i for i, b in enumerate(_LENGTH_BITS) if run <= 1 << b)
            bits.append(f"1{size:02b}{run - 1:0{_LENGTH_BITS[size]}b}{value}")
            left -= run
    text = "".join(bits)
    text += "0" * (-len(text) % 8)
    return list(int(text, 2).to_bytes(len(text) // 8, "big"))


def decode(rle: Sequence[int], width: int, height: int) -> NDArray[np.bool_]:
    """Return the bitmap of a brush mask. Pixels count when they are at least half opaque.

    Raises:
        ValueError: If the bytes are not a mask of this size.
    """
    bits = f"{int.from_bytes(bytes(rle), 'big'):0{8 * len(rle)}b}"
    at = 0

    def read(size: int) -> int:
        nonlocal at
        at += size
        if at > len(bits):
            raise ValueError("the brush mask ends in the middle")
        return int(bits[at - size : at], 2)

    count = read(32)
    if count != 4 * width * height:
        raise ValueError(f"the brush mask does not cover {width} by {height} pixels")
    value_bits = read(5) + 1
    length_bits = [read(4) + 1 for _ in range(4)]
    values = np.zeros(count, np.uint8)
    done = 0
    while done < count:
        repeats = read(1)
        end = done + read(length_bits[read(2)]) + 1
        if repeats:
            values[done:end] = read(value_bits)
        else:
            values[done:end] = [read(value_bits) for _ in range(end - done)]
        done = end
    return values.reshape(height, width, 4)[:, :, 3] >= 128
