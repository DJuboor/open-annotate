"""Email: plain messages with one link, sent by a job through the SMTP server in mail.smtp_url."""

import asyncio
import json
import smtplib
import ssl
import uuid
from dataclasses import asdict, dataclass
from email.message import EmailMessage
from email.utils import parseaddr
from html import escape
from urllib.parse import unquote, urlsplit

from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.config import cfg_get
from openannotate_server.models import Job
from openannotate_server.queue import Permanent, Running, Temporary, enqueue, handler
from openannotate_server.security import decrypt, encrypt

_TIMEOUT_SECONDS = 20
# With growing pauses this is half an hour, which outlasts greylisting and a restarted server.
ATTEMPTS = 6


@dataclass(frozen=True)
class Message:
    """An email: what it is about, one button, and small print."""

    to: str
    subject: str
    text: str
    button: str
    link: str
    small_print: str


def is_configured() -> bool:
    """Return whether this installation sends email."""
    return bool(cfg_get("mail", "smtp_url"))


def link_to(path: str) -> str:
    """Return the full address of a page of the app."""
    return f"{str(cfg_get('server', 'public_url')).rstrip('/')}{path}"


def invitation(to: str, link: str, *, organization: str, invited_by: str) -> Message:
    """Return the email that invites somebody to an organization."""
    return Message(
        to=to,
        subject=f"{invited_by} invited you to {organization} on OpenAnnotate",
        text=f"{invited_by} invited you to join {organization} on OpenAnnotate, where your team "
        "labels data together.",
        button="Accept the invitation",
        link=link,
        small_print="The link works for 7 days, and only for this address. If you did not expect "
        "it, you can ignore this email.",
    )


def password_reset(to: str, link: str) -> Message:
    """Return the email with which somebody chooses a new password."""
    return Message(
        to=to,
        subject="Choose a new OpenAnnotate password",
        text="Somebody, hopefully you, asked for a new password for your OpenAnnotate account.",
        button="Choose a new password",
        link=link,
        small_print="The link works for one hour, and once. If you did not ask for it, you can "
        "ignore this email: your password stays as it is.",
    )


def new_address(to: str, link: str, *, name: str) -> Message:
    """Return the email that asks whether an address belongs to the person who entered it."""
    return Message(
        to=to,
        subject="Confirm your new email address for OpenAnnotate",
        text=f"{name} wants to sign in to OpenAnnotate with this address from now on.",
        button="Use this address",
        link=link,
        small_print="The link works for one hour. If you did not ask for it, you can ignore this "
        "email: nothing changes.",
    )


def address_changed(to: str, new: str) -> Message:
    """Return the email that tells the old address of an account about the new one."""
    return Message(
        to=to,
        subject="Your OpenAnnotate account has a new email address",
        text=f"You sign in to OpenAnnotate with {new} from now on, and no longer with {to}.",
        button="Open OpenAnnotate",
        link=link_to("/"),
        small_print="If this was not you, tell an administrator of your organization at once.",
    )


def test_message(to: str) -> Message:
    """Return the email that shows an administrator that sending works."""
    return Message(
        to=to,
        subject="OpenAnnotate can send email",
        text="This is a test. Invitations and password links from your installation will arrive "
        "like this email.",
        button="Open OpenAnnotate",
        link=link_to("/"),
        small_print="An administrator sent this with openannotate-server test-mail.",
    )


def _html(message: Message) -> str:
    text, button, link, small_print = map(
        escape, (message.text, message.button, message.link, message.small_print)
    )
    return f"""\
<!doctype html>
<html lang="en">
<body style="margin:0;padding:32px 16px;background:#f4f4f5;color:#18181b;\
font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif">
<div style="max-width:480px;margin:0 auto;padding:32px;background:#ffffff;border-radius:8px">
<p style="margin:0 0 24px">{text}</p>
<p style="margin:0 0 24px"><a href="{link}" style="display:inline-block;padding:10px 20px;\
background:#18181b;color:#ffffff;text-decoration:none;border-radius:6px">{button}</a></p>
<p style="margin:0 0 24px;font-size:13px;word-break:break-all">Or open this address: \
<a href="{link}" style="color:#18181b">{link}</a></p>
<p style="margin:0;font-size:13px;color:#52525b">{small_print}</p>
</div>
</body>
</html>
"""


def _compose(message: Message, message_id: uuid.UUID) -> EmailMessage:
    sender = str(cfg_get("mail", "sender"))
    email = EmailMessage()
    email["From"] = sender
    email["To"] = message.to
    email["Subject"] = " ".join(message.subject.split())  # a header is one line
    # A job can run twice. Mail programs show two messages with the same id once.
    email["Message-ID"] = f"<{message_id}@{parseaddr(sender)[1].rpartition('@')[2]}>"
    email["Auto-Submitted"] = "auto-generated"
    email.set_content(
        f"{message.text}\n\n{message.button}:\n{message.link}\n\n{message.small_print}\n"
    )
    email.add_alternative(_html(message), subtype="html")
    return email


def _connect() -> smtplib.SMTP:
    """Open an encrypted connection to the mail server and sign in."""
    url = urlsplit(str(cfg_get("mail", "smtp_url")))
    try:
        port = url.port
    except ValueError:  # a # or / in the password ends the address too early
        port = 0
    if url.scheme not in ("smtp", "smtps") or not url.hostname or port == 0:
        raise Permanent(
            "OA_SMTP_URL must look like smtp://user:password@host:587, with special characters in "
            "the password written as %23 and so on"
        )
    tls = ssl.create_default_context()
    # Without a name, smtplib asks DNS for this machine's own, which can take many seconds.
    own_name = urlsplit(link_to("/")).hostname
    if url.scheme == "smtps":
        client: smtplib.SMTP = smtplib.SMTP_SSL(
            url.hostname, port or 465, own_name, timeout=_TIMEOUT_SECONDS, context=tls
        )
    else:
        client = smtplib.SMTP(url.hostname, port or 587, own_name, timeout=_TIMEOUT_SECONDS)
    try:
        client.ehlo()
        if url.scheme == "smtp" and client.has_extn("starttls"):
            client.starttls(context=tls)
        elif url.scheme == "smtp" and url.username:
            raise Permanent(
                f"{url.hostname} does not offer STARTTLS, and a password is never sent without "
                "encryption. Use smtps://, or remove the user and password from OA_SMTP_URL"
            )
        if url.username:
            client.login(unquote(url.username), unquote(url.password or ""))
    except BaseException:
        client.close()
        raise
    return client


def _send(email: EmailMessage) -> None:
    try:
        with _connect() as client:
            client.send_message(email)
    except smtplib.SMTPRecipientsRefused as exc:
        code, reason = next(iter(exc.recipients.values()))
        text = f"{email['To']} was refused: {code} {reason.decode(errors='replace')}"
        raise (Permanent if code >= 500 else Temporary)(text) from exc
    except (smtplib.SMTPException, OSError) as exc:
        raise Temporary(_explain(exc)) from exc


def _explain(exc: Exception) -> str:
    """Say what is wrong with the mail server, or with the settings for it, and what to change."""
    host = urlsplit(str(cfg_get("mail", "smtp_url"))).hostname
    if isinstance(exc, smtplib.SMTPAuthenticationError):
        return f"{host} does not accept the user and password in OA_SMTP_URL. Correct them"
    if isinstance(exc, smtplib.SMTPSenderRefused):
        return (
            f"{host} does not send email from {exc.sender}. Set OA_MAIL_SENDER to another address"
        )
    if isinstance(exc, smtplib.SMTPResponseException):
        said = exc.smtp_error
        text = said.decode(errors="replace") if isinstance(said, bytes) else said
        return f"{host} refused the email: {exc.smtp_code} {text}"
    if isinstance(exc, ssl.SSLCertVerificationError):
        return f"The certificate of {host} cannot be trusted: {exc.verify_message}"
    if isinstance(exc, ssl.SSLError) and exc.reason == "WRONG_VERSION_NUMBER":
        return (
            f"{host} is not encrypted from the start at this port. Use smtp:// in OA_SMTP_URL, "
            "or port 465"
        )
    if isinstance(exc, smtplib.SMTPException):
        return f"{host} ended the conversation: {exc}. Check the port in OA_SMTP_URL"
    return f"The mail server {host} cannot be reached. Check OA_SMTP_URL and that it is running"


async def deliver(message: Message, message_id: uuid.UUID) -> None:
    """Send an email now. Only jobs and the command line do this, as it can take long."""
    await asyncio.to_thread(_send, _compose(message, message_id))


def enqueue_mail(db: AsyncSession, message: Message) -> Job | None:
    """Send an email once the caller commits. Returns None when no mail server is configured."""
    if not is_configured():
        return None
    # Links in emails open accounts, so the queue does not hold them in plain text.
    sealed = encrypt(json.dumps(asdict(message))).decode()
    return enqueue(db, "mail.send", {"sealed": sealed}, priority=10, max_attempts=ATTEMPTS)


@handler("mail.send")
async def send_mail(job: Running) -> None:
    """Send one email."""
    message = Message(**json.loads(decrypt(job.payload["sealed"].encode())))
    await deliver(message, job.id)
