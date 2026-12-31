"""PDF files and texts."""

import contextlib
import threading
from pathlib import Path

import pypdfium2

from openannotate_server.letters import decoded
from openannotate_server.media.files import Measured, Unreadable, unreadable
from openannotate_server.media.images import THUMB_SIDE, save_thumbnail
from openannotate_server.media.written import MEDIA_TYPES, MOST_TEXT_MB, words_in

_MOST_FOUND = 200_000  # characters of a PDF that searching finds, about 70 full pages
# PDFium keeps global state and crashes when two threads use it.
_pdfium = threading.Lock()


def _text_of(document: pypdfium2.PdfDocument) -> str | None:
    """Return what is written in a PDF, on one line. None for a scan, which holds only pictures."""
    found = ""
    for number in range(len(document)):
        with contextlib.suppress(pypdfium2.PdfiumError):  # a damaged page is shown as such
            found += document[number].get_textpage().get_text_bounded() + "\n"
        if len(found) > _MOST_FOUND:
            break
    # PDFium puts a 2 where a word goes on in the next line. The database cannot store a 0.
    words = found.translate({0: None, 2: None}).split()
    return " ".join(words)[:_MOST_FOUND] or None


def measure_pdf(path: Path, media_type: str, folder: Path) -> Measured:
    """Count the pages of a PDF, measure the first in points and draw it as the thumbnail.

    What is written in it is kept as well, so that searching finds it.

    Raises:
        Unreadable: If the file is not a PDF, is damaged, or needs a password.
    """
    with _pdfium:
        try:
            with pypdfium2.PdfDocument(path) as document:
                pages = len(document)
                page = document[0]
                width, height = page.get_size()
                scale = THUMB_SIDE / max(width, height)
                picture = page.render(scale=scale).to_pil().convert("RGB")
                words = _text_of(document)
        except Exception as exc:
            if "password" in str(exc).lower():
                raise Unreadable("This PDF needs a password. Remove it and upload again") from exc
            raise unreadable("application/pdf") from exc
    values = {"page_count": pages, "width": round(width), "height": round(height)}
    values["file_text"] = words
    return Measured(values, {"thumb_key": save_thumbnail(picture, folder)})


def measure_text(path: Path, media_type: str, folder: Path) -> Measured:
    """Read a text into the content of its item. Those in a .txt file keep their line ends.

    Raises:
        Unreadable: If the file is not text, or is too long to label.
    """
    if media_type in MEDIA_TYPES:
        return Measured({"content": {"text": words_in(path, media_type)}, "uri": None})
    size = path.stat().st_size
    if size > MOST_TEXT_MB * 1024 * 1024:
        raise Unreadable(
            f"This text is {size / 1024**2:,.0f} MB long, and at most {MOST_TEXT_MB} MB can be "
            "opened. Split it into several files"
        )
    try:
        text = decoded(path.read_bytes())
    except UnicodeError as exc:
        raise unreadable("text/plain") from exc
    if "\0" in text:  # only in binary files, and the database cannot store it
        raise unreadable("text/plain")
    return Measured({"content": {"text": text}, "uri": None})
