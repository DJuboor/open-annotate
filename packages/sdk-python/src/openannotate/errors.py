"""What can go wrong. Messages of the server are written for people, so they are shown as is."""

from difflib import get_close_matches


class OpenAnnotateError(Exception):
    """The server refused something, could not be reached, or was asked for the impossible.

    Attributes:
        code: A word for programs, such as "not_found" or "name_taken".
        status: The HTTP status, or None when no server answered.
        fields: What is wrong with single fields of the request, by path.
    """

    def __init__(
        self,
        message: str,
        *,
        code: str = "error",
        status: int | None = None,
        fields: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.code, self.status, self.fields = code, status, fields or {}


class NotSignedIn(OpenAnnotateError):
    """There is no key, or the server does not accept it (any more)."""


class NotFound(OpenAnnotateError):
    """There is nothing with this id or name, or the key may not see it."""


def not_there(what: str, name: str, names: list[str]) -> NotFound:
    """Return the error for a name that nothing has, with those it may have been meant for."""
    near = [one for one in names if name.lower() in one.lower()][:3]
    near = near or get_close_matches(name, names, n=3, cutoff=0.5)
    hint = f". Did you mean {' or '.join(near)}?" if near else ""
    return NotFound(f"There is no {what} called {name}{hint}", code="not_found", status=404)


class JobFailed(OpenAnnotateError):
    """Work in the background ended without doing what it should."""
