"""Emails, sent by jobs through a real SMTP conversation."""

import pytest
from sqlalchemy import select

from openannotate_server import cli, mail
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.models import Job, new_id
from openannotate_server.queue import Permanent
from tests.smtp import MailServer, write_certificate
from tests.world import World


@pytest.fixture
def use_mail(monkeypatch):
    """Return a function that points the installation at a mail server."""

    def use(url: str) -> None:
        monkeypatch.setenv("OA_SMTP_URL", url)
        monkeypatch.setenv("OA_MAIL_SENDER", "Labels <labels@lab.local>")
        reload()

    yield use
    monkeypatch.undo()
    reload()


async def test_invitations_arrive_as_text_and_html(world: World, use_mail):
    """Given a mail server, an invitation sends its link, with names that cannot break the mail."""
    async with session() as db:
        db.add(world.org)
        world.org.name = "Cats & <b>Dogs</b>\r\nBcc: all@example.com"
        await db.commit()
    ada = await world.person("admin", name="Ada")
    with MailServer() as server:
        use_mail(f"smtp://127.0.0.1:{server.port}")
        body = {"emails": ["new@example.com"], "role": "annotator"}
        made = (await ada.post(f"/orgs/{world.org.id}/invitations", body, expect=201))[0]
        assert made["emailed"] is True
        token = made["link"].rsplit("/", 1)[1]
        async with session() as db:
            payloads = await db.scalars(select(Job.payload).where(Job.kind == "mail.send"))
            assert not any(token in str(p) for p in payloads)
        await world.run_jobs()
    email = server.received[0]
    assert email["To"] == "new@example.com" and email["From"] == "Labels <labels@lab.local>"
    subject = email["Subject"].strip()  # Python 3.12.3 folds a long one with a space before it
    assert email["Bcc"] is None and subject.startswith("Ada invited you to Cats")
    text = email.get_body(("plain",)).get_content()
    page = email.get_body(("html",)).get_content()
    assert made["link"] in text and f'href="{made["link"]}"' in page
    assert "&lt;b&gt;Dogs" in page and "<b>" not in page
    preview = await world.visitor().get(f"/invitations/{token}")
    assert preview["email"] == "new@example.com"


async def test_reset_mail_goes_only_to_accounts(world: World, use_mail):
    """Given a known and an unknown address, both answers are equal and one email is sent."""
    ada = await world.person(password="correct horse battery")
    with MailServer() as server:
        use_mail(f"smtp://127.0.0.1:{server.port}")
        visitor = world.visitor()
        assert (await visitor.get("/auth/status"))["mail"] is True
        for email in ("nobody@example.com", ada.user.email.upper()):
            assert await visitor.post("/auth/reset", {"email": email}, expect=204) is None
        await world.run_jobs()
    (email,) = server.received
    assert email["To"] == ada.user.email
    lines = email.get_body(("plain",)).get_content().split()
    link = next(line for line in lines if line.startswith("http://test/reset/"))
    path = f"/auth/reset/{link.rsplit('/', 1)[1]}"
    await visitor.post(path, {"password": "a new password"}, expect=204)
    for _ in range(4):
        await visitor.post("/auth/reset", {"email": ada.user.email}, expect=204)
    await visitor.post("/auth/reset", {"email": ada.user.email}, expect=429)


async def test_without_a_mail_server_nothing_is_queued(world: World):
    """Given no mail server, asking for a link succeeds and leaves no job that would fail."""
    ada = await world.person()
    await world.visitor().post("/auth/reset", {"email": ada.user.email}, expect=204)
    async with session() as db:
        jobs = await db.scalars(select(Job.payload).where(Job.kind == "account.reset_mail"))
        assert {"email": ada.user.email} not in list(jobs)


@pytest.mark.parametrize("scheme", ["smtp", "smtps"])
async def test_passwords_travel_encrypted(use_mail, tmp_path, monkeypatch, capsys, scheme):
    """Given a server with TLS, both address forms encrypt before they send the password."""
    certificate = write_certificate(tmp_path / "server.txt")
    monkeypatch.setenv("SSL_CERT_FILE", str(certificate))
    with MailServer(certificate, tls_first=scheme == "smtps") as server:
        use_mail(f"{scheme}://labels:p%40ss%23@127.0.0.1:{server.port}")
        await cli._account_command("test-mail", "ada@example.com")
    assert server.logins == ["labels\0p@ss#"] and server.encrypted == [True]
    assert "accepted an email to ada@example.com" in capsys.readouterr().out


async def test_mail_problems_are_explained(use_mail, tmp_path):
    """Given a server without encryption, or with an unknown certificate, no password is sent."""
    message = mail.test_message("ada@example.com")
    with MailServer() as server:
        use_mail(f"smtp://labels:secret@127.0.0.1:{server.port}")
        with pytest.raises(Permanent, match="does not offer STARTTLS"):
            await mail.deliver(message, new_id())
        server.refuse = "550 No such user"
        use_mail(f"smtp://127.0.0.1:{server.port}")
        with pytest.raises(SystemExit, match="refused: 550 No such user"):
            await cli._account_command("test-mail", "ada@example.com")
        server.refuse = "451 Try again later"  # greylisting: the job tries again
        with pytest.raises(RuntimeError, match="451"):
            await mail.deliver(message, new_id())
    with MailServer(write_certificate(tmp_path / "server.txt")) as strange:
        use_mail(f"smtp://labels:secret@127.0.0.1:{strange.port}")
        with pytest.raises(SystemExit, match="certificate"):
            await cli._account_command("test-mail", "ada@example.com")
        use_mail(f"smtps://127.0.0.1:{strange.port}")  # which begins with STARTTLS instead
        with pytest.raises(SystemExit, match="not encrypted from the start"):
            await cli._account_command("test-mail", "ada@example.com")
    assert server.logins == strange.logins == []
    use_mail("smtp://127.0.0.1:1")
    with pytest.raises(SystemExit, match=r"mail server 127\.0\.0\.1 cannot be reached"):
        await cli._account_command("test-mail", "ada@example.com")
    for wrong in ("mail.example.com:587", "smtp://labels:s#cret@mail.example.com:587"):
        use_mail(wrong)
        with pytest.raises(SystemExit, match=r"must look like smtp://.* as %23") as raised:
            await cli._account_command("test-mail", "ada@example.com")
        assert "'s'" not in str(raised.value)  # which is a part of the password
