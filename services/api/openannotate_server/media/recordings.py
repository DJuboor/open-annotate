"""What the readers of time series return: channels, and the clocks that say when they were read."""

import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO

import numpy as np
from numpy.typing import NDArray

Values = NDArray[np.float64]

_EXACT = 5e-4  # milliseconds that a sample may be off a steady clock: half of a microsecond
_AT_ONCE = 1 << 20


class Column:
    """The numbers of one column, kept in a file while they are read, as they may be many."""

    def __init__(self, folder: Path) -> None:
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as file:
            self._path = Path(file.name)
        self._file: BinaryIO | None = self._path.open("wb", buffering=1 << 20)
        self.count = 0

    def add(self, values: NDArray[Any]) -> None:
        """Append some values."""
        assert self._file is not None
        self._file.write(np.ascontiguousarray(values, np.float64).tobytes())
        self.count += len(values)

    def values(self) -> Values:
        """Return all of them. Nothing can be added after this."""
        if self._file is not None:
            self._file.close()
            self._file = None
        if self.count == 0:
            return np.zeros(0)
        return np.memmap(self._path, np.float64, "r", shape=(self.count,))


@dataclass
class Clock:
    """When samples were taken: every step milliseconds, or at these times."""

    count: int
    step: float | None = None
    times: Values | None = None
    gap: float | None = None

    @classmethod
    def of(cls, times: Values) -> "Clock":
        """Return the clock that goes through these milliseconds, which never go back."""
        count = len(times)
        if count < 2:
            return cls(count, 1000.0)
        step = float(times[-1] - times[0]) / (count - 1)
        off = max(
            float(
                np.abs(
                    times[i : i + _AT_ONCE] - step * np.arange(i, min(i + _AT_ONCE, count))
                ).max()
            )
            for i in range(0, count, _AT_ONCE)
        )
        if step > 0 and off <= _EXACT:
            return cls(count, step)
        apart = np.diff(times)
        apart = apart[apart > 0]
        if len(apart) == 0:
            return cls(count, times=times, gap=1000.0)
        usual, often = np.quantile(apart, (0.5, 0.95))
        return cls(count, times=times, gap=float(max(6 * usual, 1.5 * often)))

    @property
    def end(self) -> float:
        """When the last sample is over: it lasts as long as one usually does."""
        if self.step is not None:
            return self.count * self.step
        assert self.times is not None
        apart = np.diff(self.times)
        apart = apart[apart > 0]
        return float(self.times[-1]) + (float(np.median(apart)) if len(apart) else 1000.0)


@dataclass
class Channel:
    """What was measured, one value for each tick of its clock. NaN is no value."""

    name: str
    values: Values
    unit: str | None = None
    clock: int = 0


@dataclass
class Recording:
    """A file that was read."""

    axis: dict[str, Any]
    clocks: list[Clock]
    channels: list[Channel]
    reversed: bool = False
    notes: list[str] = field(default_factory=list)  # for whoever opens it
    frame: float | None = None  # milliseconds of what the annotations of a WFDB record count
