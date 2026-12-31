"""A progress line for terminals and notebooks. Silent when nobody is watching."""

import sys
import time


def _is_watched() -> bool:
    return sys.stderr.isatty() or "ipykernel" in sys.modules


class Progress:
    """One line on stderr that is written again and again.

    total may be unknown, for example for generators.
    """

    def __init__(self, what: str, total: int | None = None, *, show: bool | None = None) -> None:
        self._what, self.total, self.done = what, total, 0
        self._show = _is_watched() if show is None else show
        self._started, self._shown_at, self._width = time.monotonic(), 0.0, 0

    def add(self, n: int = 1) -> None:
        """Count more of it as done."""
        self.done += n
        if time.monotonic() - self._shown_at > 0.1:
            self._write(self._line())

    def set(self, fraction: float, message: str | None = None) -> None:
        """Show how far a job is, in the words of the server."""
        self._write(f"{self._what}  {fraction:4.0%}  {message or ''}")

    def _line(self) -> str:
        per_second = self.done / max(time.monotonic() - self._started, 0.001)
        if not self.total:
            return f"{self._what}  {self.done:,}  {per_second:,.0f}/s"
        filled = round(24 * min(self.done / self.total, 1))
        left = (self.total - self.done) / max(per_second, 0.001)
        bar = "█" * filled + "░" * (24 - filled)
        return (
            f"{self._what}  {bar}  {self.done:,} of {self.total:,}  "
            f"{per_second:,.0f}/s  {int(left // 60)}:{int(left % 60):02} left"
        )

    def _write(self, line: str) -> None:
        self._shown_at = time.monotonic()
        if self._show:
            print("\r" + line.ljust(self._width), end="", file=sys.stderr, flush=True)
            self._width = len(line)

    def close(self) -> None:
        """Take the line away; what came of it is said by whoever asked for the work."""
        if self._show and self._width:
            print("\r" + " " * self._width + "\r", end="", file=sys.stderr, flush=True)

    def __enter__(self) -> "Progress":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()
