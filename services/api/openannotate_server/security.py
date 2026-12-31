"""Cryptography in one place: passwords, tokens, one-time codes, encryption, signed links."""

import base64
import hashlib
import hmac
import os
import secrets
import struct
import time
from functools import cache
from urllib.parse import quote

from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from openannotate_server.config import cfg_get, data_dir

# OWASP's scrypt profile with 32 MB per hash: strong, and a burst of logins stays affordable.
_LOG_N, _R, _P = 15, 8, 3
MIN_PASSWORD_LENGTH = 10


@cache
def _secret_key() -> bytes:
    """Return the configured key, or one generated on first start and kept in data_dir."""
    if configured := cfg_get("server", "secret_key"):
        return str(configured).encode()
    path = data_dir() / "secret_key"
    try:
        # O_EXCL: when several processes start together, exactly one writes the key.
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, "w") as f:
            f.write(secrets.token_urlsafe(48))
    for _ in range(50):
        if key := path.read_text():
            return key.encode()
        time.sleep(0.02)  # another process created the file and is about to write it
    raise RuntimeError(f"{path} is empty; delete it to generate a new key")


@cache
def _derive(purpose: str) -> bytes:
    """Derive an independent key per purpose, so one use can never forge another."""
    return HKDF(SHA256(), 32, salt=None, info=f"openannotate/{purpose}".encode()).derive(
        _secret_key()
    )


# --- Passwords ---------------------------------------------------------------------------


def _scrypt(password: str, salt: bytes, log_n: int, r: int, p: int) -> bytes:
    n = 2**log_n
    return hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, maxmem=256 * n * r)


def hash_password(password: str) -> str:
    """Hash a password. Takes tens of milliseconds by design, so call it in a thread."""
    salt = secrets.token_bytes(16)
    digest = _scrypt(password, salt, _LOG_N, _R, _P)
    encode = lambda b: base64.b64encode(b).decode()  # noqa: E731
    return f"scrypt${_LOG_N}${_R}${_P}${encode(salt)}${encode(digest)}"


@cache
def _decoy() -> str:
    return hash_password(secrets.token_hex())


def verify_password(password: str, stored: str | None) -> bool:
    """Check a password in constant time.

    Without a stored hash it still does the full work, so response time does not reveal which
    accounts exist.
    """
    _, log_n, r, p, salt, digest = (stored or _decoy()).split("$")
    computed = _scrypt(password, base64.b64decode(salt), int(log_n), int(r), int(p))
    return hmac.compare_digest(computed, base64.b64decode(digest)) and stored is not None


# --- Tokens ------------------------------------------------------------------------------


def new_token(prefix: str = "") -> str:
    """Return a random token with 256 bits of entropy."""
    return prefix + secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    """Return what the database stores for a token. Random tokens need no slow hash."""
    return hashlib.sha256(token.encode()).hexdigest()


# --- One-time codes (RFC 6238) -----------------------------------------------------------


def new_totp_secret() -> bytes:
    """Return a new authenticator secret."""
    return secrets.token_bytes(20)


def _totp(secret: bytes, step: int) -> str:
    mac = hmac.digest(secret, struct.pack(">Q", step), "sha1")
    at = mac[-1] & 0xF
    return f"{(int.from_bytes(mac[at : at + 4]) & 0x7FFFFFFF) % 1_000_000:06d}"


def verify_totp(secret: bytes, code: str, *, now: float | None = None) -> int | None:
    """Return the time step a code belongs to, or None when it is wrong.

    The current code and its neighbors are accepted, which covers half a minute of clock drift.
    Remember the step and refuse it from then on, so nobody can use a code they saw.
    """
    step = int((time.time() if now is None else now) // 30)
    given = code.replace(" ", "").encode()
    near = (step, step - 1, step + 1)
    return next((s for s in near if hmac.compare_digest(_totp(secret, s).encode(), given)), None)


def totp_uri(secret: bytes, email: str) -> str:
    """Return the otpauth URI an authenticator app reads from a QR code."""
    encoded = base64.b32encode(secret).decode().rstrip("=")
    return f"otpauth://totp/OpenAnnotate:{quote(email)}?secret={encoded}&issuer=OpenAnnotate"


# --- Encryption of stored credentials ----------------------------------------------------


@cache
def _fernet() -> Fernet:
    return Fernet(base64.urlsafe_b64encode(_derive("credentials")))


def encrypt(plain: str) -> bytes:
    """Encrypt a credential for storage."""
    return _fernet().encrypt(plain.encode())


def decrypt(sealed: bytes) -> str:
    """Decrypt a stored credential.

    Raises:
        cryptography.fernet.InvalidToken: If the secret key changed since it was stored.
    """
    return _fernet().decrypt(sealed).decode()


# --- Signatures --------------------------------------------------------------------------


def sign(purpose: str, message: str) -> str:
    """Return a signature that only this installation can produce, for one purpose."""
    return hmac.new(_derive(purpose), message.encode(), "sha256").hexdigest()


def verify_signature(purpose: str, message: str, signature: str) -> bool:
    """Check a signature in constant time."""
    return hmac.compare_digest(sign(purpose, message), signature)


def sign_webhook(secret: str, timestamp: int, body: bytes) -> str:
    """Return the signature header of a webhook. The timestamp lets receivers stop replays."""
    mac = hmac.new(secret.encode(), f"{timestamp}.".encode() + body, "sha256").hexdigest()
    return f"t={timestamp},v1={mac}"
