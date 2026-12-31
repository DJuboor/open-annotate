"""OpenID Connect: sending people to a provider and checking the token they come back with.

The authorization code flow with PKCE. The provider's endpoints and keys come from its discovery
document, and every request goes through net.py, because administrators type the address.
"""

import asyncio
import base64
import hashlib
import hmac
import json
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote, urlencode, urlsplit

import httpx
import jwt
from pydantic import BaseModel, ValidationError

from openannotate_server import net
from openannotate_server.errors import Problem
from openannotate_server.security import new_token
from openannotate_server.sso import Person, Refusal, Refused

GOOGLE = "https://accounts.google.com"
_ENTRA_HOSTS = {
    "login.microsoftonline.com",
    "login.microsoftonline.us",
    "login.partner.microsoftonline.cn",
}
# Addresses that stand for every Microsoft account rather than for one company.
_ENTRA_EVERYBODY = {
    "common",
    "organizations",
    "consumers",
    "9188040d-6c67-4c5b-b112-36a304b66dad",
}
# Only algorithms with a public key. With a shared one (HS256), anybody could sign a token using
# the provider's published key as the secret; with "none" there is nothing to check at all.
_KEY_TYPES = {
    "RS256": "RSA",
    "RS384": "RSA",
    "RS512": "RSA",
    "PS256": "RSA",
    "PS384": "RSA",
    "PS512": "RSA",
    "ES256": "EC",
    "ES384": "EC",
    "ES512": "EC",
    "EdDSA": "OKP",
}
_CLOCK_SKEW = 60  # seconds
_KEEP = 3600  # seconds that a process keeps a provider's settings and keys
_KEEP_WITHOUT_KEY = 30  # an unknown key fetches them again, at most this often
_MOST_BYTES = 1_000_000
_SECONDS = 15


@dataclass(frozen=True)
class App:
    """This app as one provider knows it."""

    issuer: str
    client_id: str
    client_secret: str | None
    callback_url: str


class Provider(BaseModel):
    """The parts of a discovery document that signing in needs, with their standard defaults."""

    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    jwks_uri: str
    userinfo_endpoint: str | None = None
    token_endpoint_auth_methods_supported: list[str] = ["client_secret_basic"]


# --- Talking to the provider -------------------------------------------------------------


async def _request(method: str, url: str, **kwargs: Any) -> tuple[int, Any]:
    """Return the status and the decoded JSON of a small response, or None when it is not JSON.

    Raises:
        httpx.HTTPError: If the provider cannot be reached, or sends far too much.
    """
    body = b""
    try:
        async with (
            asyncio.timeout(_SECONDS),
            net.client() as http,
            http.stream(method, url, **kwargs) as response,
        ):
            async for chunk in response.aiter_bytes():
                body += chunk
                if len(body) > _MOST_BYTES:
                    raise httpx.RemoteProtocolError(f"{url} sent more than {_MOST_BYTES:,} bytes")
    except TimeoutError as exc:
        raise httpx.ReadTimeout(f"{url} took longer than {_SECONDS} seconds") from exc
    try:
        return response.status_code, json.loads(body)
    except ValueError:
        return response.status_code, None


_documents: dict[str, tuple[float, Any]] = {}


async def _document(url: str, *, max_age: float = _KEEP) -> Any:
    """Return a JSON document of a provider. Each process keeps its own copy."""
    fetched_at, document = _documents.get(url, (0.0, None))
    if document is not None and time.monotonic() - fetched_at < max_age:
        return document
    status, document = await _request("GET", url, headers={"Accept": "application/json"})
    if status != 200 or not isinstance(document, dict):
        raise httpx.RemoteProtocolError(f"{url} answered {status} without a JSON document")
    _documents[url] = (time.monotonic(), document)
    return document


def _discovery_url(issuer: str) -> str:
    return f"{issuer.rstrip('/')}/.well-known/openid-configuration"


async def _provider(issuer: str) -> Provider:
    try:
        provider = Provider.model_validate(await _document(_discovery_url(issuer)))
        _check_endpoints(provider)
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
        raise Refused(Refusal.UNREACHABLE, f"discovery of {issuer} failed: {exc!r}") from exc
    if provider.issuer != issuer:
        raise Refused(Refusal.INVALID, f"{issuer} now calls itself {provider.issuer}")
    return provider


def _check_endpoints(provider: Provider) -> None:
    """Refuse endpoints that are no web addresses, or less protected than the issuer itself.

    Raises:
        ValueError: If one is.
    """
    schemes = {"https", urlsplit(provider.issuer).scheme}
    endpoints = [provider.authorization_endpoint, provider.token_endpoint, provider.jwks_uri]
    for url in [*endpoints, provider.userinfo_endpoint or provider.issuer]:
        if urlsplit(url).scheme not in schemes & {"http", "https"}:
            raise ValueError(f"{url} is not an https address")


# --- Checking an issuer when it is saved -------------------------------------------------


async def check_issuer(issuer: str) -> str:
    """Return an issuer exactly as the provider spells it, after reading its settings and keys.

    Raises:
        Problem: If signing in with it could not work or would not be safe. Says what to do.
    """
    issuer = issuer.removesuffix("/.well-known/openid-configuration")
    parts = urlsplit(issuer)
    if parts.hostname in _ENTRA_HOSTS and parts.path.strip("/").split("/")[0] in _ENTRA_EVERYBODY:
        raise _bad_issuer(
            "This address signs in every Microsoft account. Use the one of your own directory: "
            f"https://{parts.hostname}/<tenant ID>/v2.0"
        )
    try:
        if parts.scheme != "https" and await net.is_public(issuer):
            raise _bad_issuer(
                "The issuer must start with https://, unless it is in your own network"
            )
        document = await _document(_discovery_url(issuer), max_age=0)
        provider = Provider.model_validate(document)
        _check_endpoints(provider)
    except httpx.RemoteProtocolError as exc:
        raise _bad_issuer(
            f"{_discovery_url(issuer)} is not a discovery document. Copy the issuer from the "
            "settings of your provider, without anything after it"
        ) from exc
    except (httpx.HTTPError, httpx.InvalidURL) as exc:
        raise _bad_issuer(f"{issuer} cannot be reached. {net.explain(exc)}") from exc
    except ValidationError as exc:
        missing = ", ".join(str(e["loc"][0]) for e in exc.errors())
        raise _bad_issuer(f"The provider's discovery document has no valid {missing}") from exc
    except ValueError as exc:
        raise _bad_issuer(f"The provider cannot be used: {exc}") from exc
    if provider.issuer.rstrip("/") != issuer.rstrip("/"):
        raise _bad_issuer(f"This provider calls itself {provider.issuer}. Enter that as the issuer")
    await _check_keys(provider)
    return provider.issuer


async def _check_keys(provider: Provider) -> None:
    try:
        keys = await _document(provider.jwks_uri, max_age=0)
    except httpx.HTTPError as exc:
        raise _bad_issuer(f"The provider's keys cannot be read: {exc}") from exc
    if not any(_signing_keys(keys, algorithm, None) for algorithm in _KEY_TYPES):
        raise _bad_issuer(
            "The provider publishes no key to check its tokens with. Have it sign ID tokens with "
            "RS256 or ES256 instead of HS256"
        )


def _bad_issuer(message: str) -> Problem:
    return Problem(422, "bad_issuer", message)


# --- Signing in --------------------------------------------------------------------------


@dataclass(frozen=True)
class Attempt:
    """What a browser keeps while somebody is at the provider."""

    state: str
    nonce: str
    verifier: str


def new_attempt() -> Attempt:
    """Return new random values for one attempt to sign in."""
    return Attempt(new_token(), new_token(), new_token())


async def sign_in_url(app: App, attempt: Attempt) -> str:
    """Return the page of the provider where somebody signs in."""
    provider = await _provider(app.issuer)
    digest = hashlib.sha256(attempt.verifier.encode()).digest()
    query = {
        "response_type": "code",
        "client_id": app.client_id,
        "redirect_uri": app.callback_url,
        "scope": "openid email profile",
        "state": attempt.state,
        "nonce": attempt.nonce,
        "code_challenge": base64.urlsafe_b64encode(digest).rstrip(b"=").decode(),
        "code_challenge_method": "S256",
    }
    separator = "&" if urlsplit(provider.authorization_endpoint).query else "?"
    return f"{provider.authorization_endpoint}{separator}{urlencode(query)}"


async def finish(app: App, attempt: Attempt, code: str, domains: list[str]) -> Person:
    """Exchange the code for a token, check it, and return who signed in.

    Raises:
        Refused: If anything about the answer is wrong.
    """
    provider = await _provider(app.issuer)
    try:
        tokens = await _exchange(provider, app, attempt, code)
        claims = await _verified_claims(provider, app, attempt, str(tokens.get("id_token", "")))
        claims = await _with_userinfo(provider, claims, tokens.get("access_token"))
    except httpx.HTTPError as exc:
        raise Refused(Refusal.UNREACHABLE, f"{app.issuer}: {exc!r}") from exc
    # Google signs in anybody. Only hd says that an account is managed by a company; an address
    # of its domain does not, because people can open personal accounts with any address.
    if provider.issuer == GOOGLE and claims.get("hd") not in domains:
        raise Refused(
            Refusal.EMAIL_NOT_ALLOWED, f"Google Workspace {claims.get('hd')!r} is not in {domains}"
        )
    return Person(
        subject=claims["sub"],
        email=_email(provider, claims),
        name=claims["name"] if isinstance(claims.get("name"), str) else None,
    )


async def _exchange(provider: Provider, app: App, attempt: Attempt, code: str) -> dict[str, Any]:
    form = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": app.callback_url,
        "code_verifier": attempt.verifier,
    }
    headers = {"Accept": "application/json"}
    if app.client_secret is None:
        form["client_id"] = app.client_id
    elif "client_secret_post" in provider.token_endpoint_auth_methods_supported:
        form |= {"client_id": app.client_id, "client_secret": app.client_secret}
    else:
        pair = f"{quote(app.client_id, safe='')}:{quote(app.client_secret, safe='')}"
        headers["Authorization"] = f"Basic {base64.b64encode(pair.encode()).decode()}"
    status, answer = await _request("POST", provider.token_endpoint, data=form, headers=headers)
    if status == 200 and isinstance(answer, dict):
        return answer
    answer = answer if isinstance(answer, dict) else {}
    error = str(answer.get("error"))
    why = answer.get("error_description") or ""
    detail = f"{provider.token_endpoint}: {status} {error} {why}".rstrip()
    if error == "invalid_grant":
        raise Refused(Refusal.EXPIRED, detail)
    if error in ("invalid_client", "unauthorized_client"):
        raise Refused(Refusal.MISCONFIGURED, detail)
    raise Refused(Refusal.UNREACHABLE if status >= 500 else Refusal.INVALID, detail)


def _signing_keys(document: dict[str, Any], algorithm: str, key_id: str | None) -> list[jwt.PyJWK]:
    """Return the keys of a provider that a token with this header may be signed with."""
    listed = document.get("keys")
    found = []
    for key in listed if isinstance(listed, list) else []:
        if (
            not isinstance(key, dict)
            or key.get("kty") != _KEY_TYPES[algorithm]
            or key.get("use", "sig") != "sig"
            or key.get("alg", algorithm) != algorithm
            or (key_id is not None and key.get("kid", key_id) != key_id)
        ):
            continue
        try:
            found.append(jwt.PyJWK(key, algorithm))
        except jwt.PyJWTError:
            continue  # a curve or a form that this version does not know
    return found


async def _verified_claims(
    provider: Provider, app: App, attempt: Attempt, token: str
) -> dict[str, Any]:
    """Return the claims of an ID token after every check of OpenID Connect Core 3.1.3.7."""
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        raise Refused(Refusal.INVALID, f"no readable ID token: {exc}") from exc
    algorithm, key_id = header.get("alg"), header.get("kid")
    if algorithm not in _KEY_TYPES:
        raise Refused(Refusal.INVALID, f"the ID token is signed with {algorithm!r}")
    keys = _signing_keys(await _document(provider.jwks_uri), algorithm, key_id)
    if not keys:  # the provider may have changed its keys since they were read
        document = await _document(provider.jwks_uri, max_age=_KEEP_WITHOUT_KEY)
        keys = _signing_keys(document, algorithm, key_id)
    claims = _decode(provider, app, token, algorithm, keys)
    if not hmac.compare_digest(str(claims.get("nonce", "")).encode(), attempt.nonce.encode()):
        raise Refused(Refusal.INVALID, "the ID token has another nonce")
    several = isinstance(claims["aud"], list) and len(claims["aud"]) > 1
    if (several or "azp" in claims) and claims.get("azp") != app.client_id:
        raise Refused(Refusal.INVALID, f"the ID token was issued to {claims.get('azp')!r}")
    if not claims["sub"]:
        raise Refused(Refusal.INVALID, "the ID token has an empty subject")
    return claims


def _decode(
    provider: Provider, app: App, token: str, algorithm: str, keys: list[jwt.PyJWK]
) -> dict[str, Any]:
    failure: Exception | None = None
    for key in keys:
        try:
            return jwt.decode(
                token,
                key,
                algorithms=[algorithm],
                audience=app.client_id,
                issuer=provider.issuer,
                leeway=_CLOCK_SKEW,
                options={"require": ["iss", "sub", "aud", "exp", "iat"]},
            )
        except jwt.InvalidSignatureError as exc:
            failure = exc  # another key may fit, when the provider does not name them
        except jwt.PyJWTError as exc:
            raise Refused(Refusal.INVALID, f"the ID token is not valid: {exc!r}") from exc
    raise Refused(Refusal.INVALID, f"no key of the provider fits the ID token: {failure!r}")


async def _with_userinfo(
    provider: Provider, claims: dict[str, Any], access_token: Any
) -> dict[str, Any]:
    """Add what the ID token lacks. Okta, for one, leaves the profile out of it."""
    complete = claims.get("email") and claims.get("name")
    if complete or not access_token or not provider.userinfo_endpoint:
        return claims
    headers = {"Authorization": f"Bearer {access_token}", "Accept": "application/json"}
    status, info = await _request("GET", provider.userinfo_endpoint, headers=headers)
    if status != 200 or not isinstance(info, dict):
        return claims
    if info.get("sub") != claims["sub"]:
        raise Refused(Refusal.INVALID, "the provider's user info is about somebody else")
    return info | claims


def _email(provider: Provider, claims: dict[str, Any]) -> str:
    email = claims.get("email")
    if not email and urlsplit(provider.issuer).hostname in _ENTRA_HOSTS:
        # The sign-in name, which administrators assign. Elsewhere people may choose their own,
        # and with it somebody else's address.
        email = claims.get("preferred_username")
    if not email or not isinstance(email, str):
        raise Refused(Refusal.EMAIL_MISSING, f"no email among the claims {sorted(claims)}")
    if str(claims.get("email_verified", True)).lower() != "true":
        detail = f"the provider did not verify {email}"
        raise Refused(Refusal.EMAIL_UNVERIFIED, detail, email=email)
    return email
