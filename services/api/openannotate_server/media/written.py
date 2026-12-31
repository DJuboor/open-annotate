"""The words in Word files, OpenDocument texts, web pages and mails, as a reader sees them.

Labels point at characters, so what comes out follows from the file alone: a line for each
paragraph and for each row of a table, whose cells are apart by a tab. Formatting, scripts,
comments, deleted changes, and what is printed at the edge of every page are left out. Notes come at
the end.

The files come from strangers. They are read in pieces and never unpacked as a whole, and reading
stops when there is more than anybody can label.
"""

import contextlib
import re
import zipfile
import zlib
from collections.abc import Callable
from email import message_from_bytes
from email.errors import MessageError
from email.header import decode_header, make_header
from email.message import Message
from html.parser import HTMLParser
from itertools import pairwise
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

from openannotate_server.letters import decoded
from openannotate_server.media.files import Unreadable, name_of, unreadable

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
ODT = "application/vnd.oasis.opendocument.text"
HTML = "text/html"
EML = "message/rfc822"

# Editors load the text at once, and the database keeps it in the row of the item.
MOST_TEXT_MB = 5
_MOST_FILE_MB = 64  # of a page or a mail, with the pictures inside, and of the XML of a document
_MOST_INSIDE = 1000  # parts in parts
_MB = 1024 * 1024
_SPACE = re.compile(r"[ \t\r\n\f]+")

_DAMAGED = (ElementTree.ParseError, zipfile.BadZipFile, zlib.error, EOFError)


class _Page:
    """Puts words in lines. Tables, boxes and notes are parts with lines of their own."""

    def __init__(self) -> None:
        self._parts: list[tuple[str, list[str], list[str]]] = [("page", [], [])]
        self._notes: list[str] = []
        self._size = 0

    def say(self, text: str) -> None:
        """Add to the line as it is."""
        self._size += len(text)
        if self._size > MOST_TEXT_MB * _MB:
            raise Unreadable(
                f"This file holds more than {MOST_TEXT_MB} MB of text. Split it into several files"
            )
        self._parts[-1][2].append(text)

    def flow(self, text: str) -> None:
        """Add to the line, where any space or line break only keeps words apart."""
        text = _SPACE.sub(" ", text)
        words = self._parts[-1][2]
        if not words or words[-1].endswith((" ", "\n", "\t")):
            text = text.removeprefix(" ")
        if text:
            self.say(text)

    def end_line(self, *, is_kept: bool = True) -> None:
        """Begin a new line. An empty one is only kept when it is meant."""
        _, lines, words = self._parts[-1]
        line = "".join(words).rstrip(" ")
        words.clear()
        if is_kept or line.strip():
            lines.append(line)

    def begin(self, part: str) -> None:
        """Begin a table, a row, a cell, a box or a note."""
        if len(self._parts) > _MOST_INSIDE:
            raise Unreadable("This file has too many tables inside of each other to be read")
        self._parts.append((part, [], []))

    def end(self, part: str) -> None:
        """End a part and what is still open in it. Rows and cells belong to the nearest table."""
        at = len(self._parts) - 1
        while self._parts[at][0] != part:
            if at == 0 or self._parts[at][0] == "table":
                return
            at -= 1
        while len(self._parts) > at:
            self.end_line(is_kept=False)
            kind, lines, _ = self._parts.pop()
            if kind == "note":
                self._notes += filter(None, map(str.strip, lines))
            elif kind == "cell":
                self._parts[-1][1].append("\n".join(lines).strip("\n"))
            elif kind == "row":
                self._parts[-1][1].append("\t".join(lines) if any(map(str.strip, lines)) else "")
            else:
                self._parts[-1][1].extend(lines)

    def text(self) -> str:
        """Return all lines, the notes last."""
        while len(self._parts) > 1:
            self.end(self._parts[-1][0])
        self.end_line(is_kept=False)
        lines = "\n".join([*self._parts[0][1], "", *self._notes]).split("\n")
        # One empty line sets things apart as well as many do.
        kept = [a for a, b in pairwise(["", *lines]) if a.strip() or b.strip()]
        return "\n".join([*kept, lines[-1]]).strip("\n")


class _Xml:
    """Reads the elements of a document as they come, without building a tree."""

    left_out: re.Pattern[str]
    parts: dict[str, str]

    def __init__(self, page: _Page) -> None:
        self.page = page
        self._skipped = 0  # how deep inside of something that is left out

    def doctype(self, *_: Any) -> None:
        """Refuse what could define entities. No program writes that into these files."""
        raise Unreadable("This file has a DOCTYPE, which no document needs, so it was refused")

    def start(self, tag: str, about: dict[str, str]) -> None:
        name = tag.rpartition("}")[2]
        if self._skipped or self.left_out.search(tag):
            self._skipped += 1
        elif name in self.parts:
            self.page.begin(self.parts[name])
        else:
            self.opened(name, {k.rpartition("}")[2]: v for k, v in about.items()})

    def end(self, tag: str) -> None:
        name = tag.rpartition("}")[2]
        if self._skipped:
            self._skipped -= 1
        elif name in self.parts:
            self.page.end(self.parts[name])
        else:
            self.closed(name)

    def data(self, text: str) -> None:
        if not self._skipped:
            self.written(text)

    def opened(self, name: str, about: dict[str, str]) -> None:
        raise NotImplementedError

    def closed(self, name: str) -> None:
        raise NotImplementedError

    def written(self, text: str) -> None:
        raise NotImplementedError


class _Word(_Xml):
    left_out = re.compile(r"\}(del|moveFrom|pPr|rPr|Fallback)$")
    parts = {"tbl": "table", "tr": "row", "tc": "cell", "txbxContent": "box"}
    _signs = {"tab": "\t", "ptab": "\t", "br": "\n", "cr": "\n", "noBreakHyphen": "-"}
    _is_text = False

    def opened(self, name: str, about: dict[str, str]) -> None:
        self._is_text = name == "t"
        if name in self._signs:
            self.page.say(self._signs[name])

    def closed(self, name: str) -> None:
        self._is_text = False
        if name == "p":
            self.page.end_line()

    def written(self, text: str) -> None:
        if self._is_text:
            self.page.say(text)


class _OpenDocument(_Xml):
    left_out = re.compile(
        r"svg-compatible|\}(tracked-changes|annotation|note-citation|forms|scripts|[\w-]+-source|"
        r"automatic-styles|font-face-decls)$"
    )
    parts = {"table": "table", "table-row": "row", "table-cell": "cell", "text-box": "box"} | {
        "note-body": "note"
    }

    def opened(self, name: str, about: dict[str, str]) -> None:
        if name == "s":
            count = about.get("c", "1")
            self.page.say(" " * min(int(count) if count.isdecimal() else 1, 1000))
        elif name in ("tab", "line-break"):
            self.page.say("\t" if name == "tab" else "\n")

    def closed(self, name: str) -> None:
        if name in ("p", "h"):
            self.page.end_line()

    def written(self, text: str) -> None:
        self.page.flow(text)


class _Html(HTMLParser):
    _left_out = frozenset({"script", "style", "title", "template", "noscript", "svg"})
    # Only these are always closed, so that nothing else is lost with what is hidden.
    _can_hide = frozenset({"div", "span", "table"})
    _parts = {"table": "table", "tr": "row", "td": "cell", "th": "cell"}
    _lines = re.compile(
        "address|article|aside|blockquote|body|caption|center|d[dlt]|details|div|fieldset|"
        "figcaption|figure|footer|form|h[1-6r]|header|legend|li|main|nav|[ou]l|option|p|pre|"
        "section|summary"
    )

    def __init__(self, page: _Page) -> None:
        super().__init__()
        self.page = page
        self._hidden = ("", 0)  # what is left out now, and how many of that name are open
        self._kept = 0  # how many open elements keep spaces and line breaks

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        name, open_ = self._hidden
        if open_:
            self._hidden = (name, open_ + (tag == name))
            return
        about = dict(attrs)
        looks = re.sub(r"\s", "", about.get("style") or "").lower()
        is_hidden = tag in self._can_hide and ("hidden" in about or "display:none" in looks)
        if tag in self._left_out or is_hidden:
            self._hidden = (tag, 1)
        elif tag == "br":
            self.page.end_line()
        elif part := self._parts.get(tag):
            self.page.end_line(is_kept=False)
            if part != "table":
                self.page.end(part)  # which many pages do not close
            self.page.begin(part)
        elif self._lines.fullmatch(tag):
            self.page.end_line(is_kept=False)
            self._kept += tag == "pre"

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """Take <br/> for <br>, and an empty drawing as over."""
        self.handle_starttag(tag, attrs)
        if tag in self._left_out:
            self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        name, open_ = self._hidden
        if open_:
            self._hidden = (name, open_ - (tag == name))
        elif part := self._parts.get(tag):
            self.page.end(part)
        elif self._lines.fullmatch(tag):
            self.page.end_line(is_kept=False)
            self._kept -= tag == "pre" and self._kept > 0

    def handle_data(self, data: str) -> None:
        if self._hidden[1]:
            return
        if not self._kept:
            self.page.flow(data)
            return
        first, *others = data.replace("\r\n", "\n").split("\n")
        self.page.say(first)
        for line in others:
            self.page.end_line()
            self.page.say(line)


def _read_xml(archive: zipfile.ZipFile, names: list[str], reader: _Xml) -> None:
    left = _MOST_FILE_MB * _MB
    for name in names:
        parser = ElementTree.XMLParser(target=reader)  # noqa: S314  # a DOCTYPE is refused
        with archive.open(name) as file:
            while some := file.read(1 << 16):
                left -= len(some)
                if left < 0:
                    raise Unreadable(
                        f"This document unpacks to more than {_MOST_FILE_MB} MB, so it was "
                        "refused. Split it into several files"
                    )
                parser.feed(some)
        parser.close()


def _word(archive: zipfile.ZipFile) -> str:
    names = archive.namelist()
    main = [n for n in names if re.fullmatch(r"word/document\d*\.xml", n)][:1]
    if not main:
        raise unreadable(DOCX)
    page = _Page()
    reader = _Word(page)
    _read_xml(archive, main, reader)
    page.begin("note")
    _read_xml(
        archive, [n for n in ("word/footnotes.xml", "word/endnotes.xml") if n in names], reader
    )
    return page.text()


def _open_document(archive: zipfile.ZipFile) -> str:
    about = "META-INF/manifest.xml"
    if about in archive.namelist():
        with archive.open(about) as file:
            if b"encryption-data" in file.read(_MB):
                raise Unreadable("This document has a password. Save it without one")
    page = _Page()
    _read_xml(archive, ["content.xml"], _OpenDocument(page))
    return page.text()


def _zipped(read: Callable[[zipfile.ZipFile], str], media_type: str, path: Path) -> str:
    with path.open("rb") as file:
        if file.read(4) == b"\xd0\xcf\x11\xe0":  # what Word wrote before 2007, and locks files in
            raise Unreadable(
                "This file has a password or the old format of Word. Save it as .docx without a "
                "password"
            )
    try:
        with zipfile.ZipFile(path) as archive:
            return read(archive)
    except (*_DAMAGED, LookupError, ValueError, RuntimeError) as exc:
        raise unreadable(media_type) from exc


def _html(text: str) -> str:
    page = _Page()
    reader = _Html(page)
    reader.feed(text)
    reader.close()
    return page.text()


def _page_of(path: Path) -> str:
    data = _whole(path)
    said = re.search(rb"""<meta[^>]*charset\s*=\s*["']?\s*([\w-]+)""", data[:4096], re.I)
    return _html(decoded(data, said[1].decode() if said else None))


def _whole(path: Path) -> bytes:
    size = path.stat().st_size
    if size > _MOST_FILE_MB * _MB:
        raise Unreadable(
            f"This file is {size / _MB:,.0f} MB large, and at most {_MOST_FILE_MB} MB can be read"
        )
    return path.read_bytes()


def _header(value: str) -> str:
    """Return a line at the top of a mail as people read it, whatever letters it is written in."""
    value = value.encode("utf-8", "surrogateescape").decode("utf-8", "replace")
    with contextlib.suppress(MessageError, LookupError, ValueError):  # or it stays as it was sent
        value = str(make_header(decode_header(value)))
    return " ".join(value.split())


def _body(message: Message) -> str:
    """Return what a mail says. Of a part that comes in several ways, the plain one counts."""
    kind = message.get_content_type()
    if message.get_content_maintype() == "multipart" and message.is_multipart():
        parts: Any = message.get_payload()
        if kind != "multipart/alternative":
            return "\n\n".join(filter(None, map(_body, parts)))
        parts = sorted(parts, key=lambda p: p.get_content_type() != "text/plain")
        return next(filter(None, map(_body, parts)), "")
    is_attached = message.get_content_disposition() == "attachment" or message.get_filename()
    if kind not in ("text/plain", "text/html") or is_attached:
        return ""
    data = message.get_payload(decode=True)
    assert isinstance(data, bytes)
    text = decoded(data, message.get_content_charset())
    if kind == "text/html":
        return _html(text)
    return text.replace("\r\n", "\n").strip("\n")


def _mail(path: Path) -> str:
    try:
        message = message_from_bytes(_whole(path))
        sent: dict[str, str] = {}
        for name, value in message.raw_items():
            sent.setdefault(name.lower(), value)
        if not sent:
            raise unreadable(EML)
        above = [
            f"{name}: {_header(sent[name.lower()])}"
            for name in ("Subject", "From", "To", "Date")
            if name.lower() in sent
        ]
        return "\n".join(above) + "\n\n" + _body(message)
    except (RecursionError, LookupError, ValueError) as exc:  # such as parts in parts in parts
        raise unreadable(EML) from exc


_READERS: dict[str, Callable[[Path], str]] = {
    DOCX: lambda path: _zipped(_word, DOCX, path),
    ODT: lambda path: _zipped(_open_document, ODT, path),
    HTML: _page_of,
    EML: _mail,
}
MEDIA_TYPES = tuple(_READERS)


def words_in(path: Path, media_type: str) -> str:
    """Return the words in a file of one of MEDIA_TYPES.

    Raises:
        Unreadable: If it cannot be read, or has none. The message says what to do.
    """
    try:
        text = _READERS[media_type](path).strip("\n")
    except UnicodeError as exc:
        raise unreadable(media_type) from exc
    if not text.strip():
        raise Unreadable(
            f"There are no words in this {name_of(media_type)}. If it shows pictures of pages, "
            "save it as a PDF"
        )
    return text
