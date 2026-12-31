import pytest
from cryptography.fernet import InvalidToken

from openannotate_server import security as s

RFC = b"12345678901234567890"


@pytest.mark.parametrize(
    "now,code",
    [
        (59, "287082"),
        (1111111109, "081804"),
        (1111111111, "050471"),
        (1234567890, "005924"),
        (2000000000, "279037"),
        (20000000000, "353130"),
    ],
)
def test_totp_matches_rfc_6238(now, code):
    assert s._totp(RFC, now // 30) == code
    assert s.verify_totp(RFC, code, now=now)
    assert s.verify_totp(RFC, code, now=now + 29)
    assert not s.verify_totp(RFC, code, now=now + 90)


def test_password_roundtrip():
    h = s.hash_password("correct horse")
    assert h.startswith("scrypt$15$8$3$") and s.verify_password("correct horse", h)
    assert not s.verify_password("wrong", h) and not s.verify_password("anything", None)


def test_encryption_and_purpose_separation():
    sealed = s.encrypt("hunter2")
    assert b"hunter2" not in sealed and s.decrypt(sealed) == "hunter2"
    with pytest.raises(InvalidToken):
        s.decrypt(sealed[:-4] + b"AAAA")
    sig = s.sign("media", "a/b?exp=1")
    assert s.verify_signature("media", "a/b?exp=1", sig) and not s.verify_signature(
        "upload", "a/b?exp=1", sig
    )
