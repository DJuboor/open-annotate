"""Contracts, web pages and mails become texts to label, with the words that a reader sees."""

import io
import zipfile
from email.message import EmailMessage
from pathlib import Path

import pytest

from openannotate_server.media.files import Unreadable
from openannotate_server.media.written import DOCX, EML, HTML, ODT, words_in
from tests.sample_files import zipped
from tests.test_imports import bucket, run
from tests.test_media import processed
from tests.world import World

_WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_OFFICE = "urn:oasis:names:tc:opendocument:xmlns:"


def docx(body: str, **others: str) -> bytes:
    """Return a Word file with this in its body, and what else is in its folder."""
    parts = {"document": f"<w:body>{body}</w:body>"} | others
    head = f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:x xmlns:w="{_WORD}">'
    return zipped({f"word/{n}.xml": f"{head}{xml}</w:x>" for n, xml in parts.items()})


def odt(body: str) -> bytes:
    spaces = " ".join(f'xmlns:{n}="{_OFFICE}{n}:1.0"' for n in ("office", "text", "table", "draw"))
    spaces += f' xmlns:svg="{_OFFICE}svg-compatible:1.0"'
    text = f"<office:body><office:text>{body}</office:text></office:body>"
    return zipped({"content.xml": f"<office:document {spaces}>\n  {text}\n</office:document>"})


def p(*texts: str) -> str:
    return "<w:p>" + "".join(f"<w:r><w:t>{t}</w:t></w:r>" for t in texts) + "</w:p>"


def words(folder: Path, data: bytes | str, media_type: str) -> str:
    path = folder / "file"
    path.write_bytes(data.encode() if isinstance(data, str) else data)
    return words_in(path, media_type)


LEASE = docx(
    "<w:p><w:pPr><w:tabs><w:tab/></w:tabs></w:pPr><w:r><w:t>Lease of </w:t></w:r>"
    "<w:ins><w:r><w:t>Ann &amp; Bob</w:t></w:r></w:ins>"
    "<w:del><w:r><w:delText>Carl</w:delText><w:t>Carl</w:t></w:r></w:del></w:p>"
    + "<w:p/><w:p/>"
    + p("Rent", " is due")
    + f"<w:tbl><w:tr><w:tc>{p('May')}</w:tc><w:tc>{p('900')}{p('paid')}</w:tc></w:tr>"
    + f"<w:tr><w:tc>{p('June')}</w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>"
    + "<w:p><w:r><w:t>Signed</w:t><w:tab/><w:t>Kiel</w:t><w:br/><w:instrText>PAGE</w:instrText>"
    "<w:t>May 1</w:t></w:r></w:p>",
    comments=p("Is this right?"),
    header1=p("Page 1"),
    footnotes=p(" In euros"),
)


def test_a_word_file_reads_as_on_paper(tmp_path: Path):
    """Given changes, a table, notes, a comment and a header, the text has what is on the paper."""
    assert words(tmp_path, LEASE, DOCX) == (
        "Lease of Ann & Bob\n\nRent is due\nMay\t900\npaid\nJune\t\nSigned\tKiel\nMay 1\n\nIn euros"
    )


def test_an_opendocument_text_reads_as_on_paper(tmp_path: Path):
    """Given line breaks of the file, spaces of the text, a note, a comment and a picture."""
    body = """<text:tracked-changes><text:p>Gone</text:p></text:tracked-changes>
    <text:h>Minutes</text:h>
    <text:p>All   of<text:s text:c="2"/><text:span>us</text:span>
      agree<text:note><text:note-citation>1</text:note-citation><text:note-body>
      <text:p>But one</text:p></text:note-body></text:note>.<office:annotation>
      <text:p>Who?</text:p></office:annotation><draw:frame><svg:desc>A logo</svg:desc></draw:frame>
    </text:p>
    <table:table><table:table-row><table:table-cell><text:p>Ann</text:p></table:table-cell>
    <table:table-cell><text:p>yes</text:p></table:table-cell></table:table-row></table:table>"""
    found = words(tmp_path, odt(body), ODT)
    assert found == "Minutes\nAll of  us agree.\nAnn\tyes\n\nBut one"


def test_a_web_page_reads_as_in_a_browser(tmp_path: Path):
    """Given a page with open tags, scripts, hidden parts and its own encoding, only words stay."""
    page = """<!DOCTYPE html><html><head><meta charset="windows-1252"><title>Shop</title>
    <style>p {color: red}</style><script>var a = "<p>no</p>";</script></head><body>
    <div style="display: none">For <div>robots</div></div><!-- a note -->
    <h1>Café\n  <b>Größe</b></h1><p>One &amp; <i>two</i><br>three
    <ul><li>a<li>b</ul>
    <table><tr><td>x<td>y<tr><td><table><tr><td>in<td>side</table><td>z</table>
    <pre>  1\n  2</pre></body></html>"""
    assert words(tmp_path, page.encode("cp1252"), HTML) == (
        "Café Größe\nOne & two\nthree\na\nb\nx\ty\nin\tside\tz\n  1\n  2"
    )


def _mail(**headers: str) -> EmailMessage:
    mail = EmailMessage()
    for name, value in headers.items():
        mail[name] = value
    return mail


def test_a_mail_has_who_wrote_it_above_its_words(tmp_path: Path):
    """Given a mail as text, as a page and with a file, the text counts once, without the file."""
    mail = _mail(
        To="kim@example.com", Subject="Grüße aus Köln", Date="Fri, 01 May 2026 10:00:00 +0200"
    )
    mail["From"] = "Jörg Weiß <joerg@example.com>"
    mail.set_content("Hallo Kim,\n\nbis bald\n")
    mail.add_alternative("<p>Hallo Kim</p>", subtype="html")
    mail.add_attachment("secret", filename="notes.txt")
    above = "Subject: Grüße aus Köln\nFrom: Jörg Weiß <joerg@example.com>\nTo: kim@example.com\n"
    above += "Date: Fri, 01 May 2026 10:00:00 +0200\n\n"
    assert words(tmp_path, mail.as_bytes(), EML) == above + "Hallo Kim,\n\nbis bald"
    page = _mail(Subject="Offer")
    page.set_content("<p>Only <b>today</b></p><p>Bye</p>", subtype="html", charset="iso-8859-1")
    assert words(tmp_path, page.as_bytes(), EML) == "Subject: Offer\n\nOnly today\nBye"


def _bomb() -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", b"<a>" + b" " * (70 << 20))
    return out.getvalue()


_ENTITIES = '<!DOCTYPE a [<!ENTITY b "ha">]><a>&b;</a>'


@pytest.mark.parametrize(
    ("data", "kind", "said"),
    [
        (_bomb(), DOCX, "unpacks to more than 64 MB"),
        (zipped({"word/document.xml": _ENTITIES}), DOCX, "has a DOCTYPE"),
        (docx("<w:tbl>" * 2000 + "</w:tbl>" * 2000), DOCX, "too many tables"),
        (docx(p("a" * 1_000_000) * 6), DOCX, "more than 5 MB of text"),
        (docx("<w:p/>"), DOCX, "There are no words in this Word file"),
        (LEASE[:900], DOCX, "This is not a readable Word file"),
        (zipped({"a.txt": "x"}), DOCX, "This is not a readable Word file"),
        (zipped({"a.txt": "x"}), ODT, "This is not a readable OpenDocument text"),
        (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", DOCX, "has a password or the old format"),
        (b"\x89PNG\r\n\x1a\n\0\0", EML, "This is not a readable mail"),
    ],
    ids=["bomb", "entities", "nested", "long", "empty", "cut", "zip", "odt", "locked", "picture"],
)
def test_a_file_that_cannot_be_read_says_why(tmp_path: Path, data, kind, said):
    with pytest.raises(Unreadable, match=said):
        words(tmp_path, data, kind)


async def test_office_files_become_texts_wherever_they_come_from(world: World):
    """Given the same files sent, in a ZIP and in a bucket, their texts are the same."""
    mail = _mail(Subject="Rent")
    mail.set_content("It is late")
    files = {
        "a/lease.docx": LEASE,
        "a/minutes.odt": odt("<text:p>Agreed</text:p>"),
        "a/page.htm": b"<p>Hello",
        "a/late.eml": mail.as_bytes(),
    }
    sent = {k: i.content for k, i in (await processed(world, files)).items()}
    assert sent["a/minutes.odt"] == {"text": "Agreed"}
    assert sent["a/page.htm"] == {"text": "Hello"}
    assert sent["a/late.eml"] == {"text": "Subject: Rent\n\nIt is late"}

    dataset = await world.dataset()
    uri = await world.upload("a.zip", zipped(files | {"a/old.doc": b"x"}))
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["skipped"]) == (4, {"doc": 1})
    await world.run_jobs()
    remote = await bucket(world, files)
    assert (await run(world, remote, source="bucket", path="", pattern="*"))["created"] == 4
    await world.run_jobs()
    for each in (dataset, remote):
        items = await world.items_of(each)
        assert {k: i.content for k, i in items.items()} == sent
        assert {i.modality for i in items.values()} == {"text"}
