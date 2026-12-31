"""Identity providers for tests: they behave well until a test tells them what to get wrong."""

import asyncio
import base64
import hashlib
import json
import secrets
import socket
import sys
import time
import zlib
from datetime import UTC, datetime, timedelta
from functools import cache
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import jwt
import uvicorn
from cryptography import x509
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.serialization import Encoding
from cryptography.x509.oid import NameOID
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, RedirectResponse
from lxml import etree
from signxml import XMLSigner

CLIENT_ID, CLIENT_SECRET = "openannotate", "s3cret/+ with spaces"
GOOD_CHAIN = "http://www.w3.org/2001/10/xml-exc-c14n#"


def one(url: str) -> dict[str, str]:
    """Return the query of an address, with one value for each name."""
    return {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}


@cache
def rsa_key(name: str) -> rsa.RSAPrivateKey:
    """Return a key made once for each name, because making one is slow."""
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


class OidcProvider:
    """An OpenID Connect provider with a real address on this machine.

    `claims` change the ID token, `userinfo` is what that endpoint adds, `sign` replaces how
    the token is signed.
    """

    def __init__(self, port: int = 0) -> None:
        self._port = port  # any free one, unless a program wants to know it before
        self.claims: dict[str, Any] = {}
        self.userinfo: dict[str, Any] = {}
        self.discovery: dict[str, Any] = {}
        self.sign = self.sign_rs256
        self.key_id = "first"
        self.keys_read = 0
        self._codes: dict[str, dict[str, str]] = {}
        self._person: dict[str, Any] = {}

    async def __aenter__(self) -> "OidcProvider":
        listener = socket.create_server(("127.0.0.1", self._port))
        self.issuer = f"http://localhost:{listener.getsockname()[1]}/realms/acme"
        config = uvicorn.Config(self._app(), lifespan="off", log_level="error")
        self._server = uvicorn.Server(config)
        self._running = asyncio.create_task(self._server.serve(sockets=[listener]))
        return self

    async def __aexit__(self, *_: object) -> None:
        self._server.should_exit = True
        await self._running

    def config(self, **changes: Any) -> dict[str, Any]:
        """Return what an administrator enters."""
        config = {"issuer": self.issuer, "client_id": CLIENT_ID, "client_secret": CLIENT_SECRET}
        return {"protocol": "oidc"} | config | changes

    def sign_rs256(self, claims: dict[str, Any]) -> str:
        return jwt.encode(claims, rsa_key(self.key_id), "RS256", headers={"kid": self.key_id})

    def public_jwk(self) -> dict[str, Any]:
        jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(rsa_key(self.key_id).public_key()))
        return jwk | {"kid": self.key_id, "use": "sig"}

    def approve(self, url: str, **person: Any) -> str:
        """Sign somebody in at the provider, and return the address it sends the browser to."""
        query, code = one(url), secrets.token_urlsafe()
        assert query["response_type"] == "code"
        assert query["code_challenge_method"] == "S256"
        self._codes[code], self._person = query, person
        return f"{query['redirect_uri']}?{urlencode({'code': code, 'state': query['state']})}"

    def _app(self) -> FastAPI:
        app = FastAPI()

        @app.get("/realms/acme/.well-known/openid-configuration")
        def discovery() -> dict[str, Any]:
            return {
                "issuer": self.issuer,
                "authorization_endpoint": f"{self.issuer}/authorize",
                "token_endpoint": f"{self.issuer}/token",
                "jwks_uri": f"{self.issuer}/keys",
                "userinfo_endpoint": f"{self.issuer}/userinfo",
            } | self.discovery

        @app.get("/realms/acme/authorize")
        def authorize(request: Request) -> RedirectResponse:
            """Let whoever comes with a browser in, as one and the same person."""
            person = {"sub": "maker", "email": "grace@example.com", "name": "Grace Hopper"}
            return RedirectResponse(self.approve(str(request.url), **person))

        @app.get("/realms/acme/keys")
        def keys() -> dict[str, Any]:
            self.keys_read += 1
            return {"keys": [self.public_jwk()]}

        @app.get("/realms/acme/userinfo")
        def userinfo() -> dict[str, Any]:
            return {"sub": self._person["sub"]} | self.userinfo

        @app.post("/realms/acme/token")
        async def token(request: Request) -> Any:
            form = dict(await request.form())
            asked = self._codes.pop(form["code"], None)
            digest = hashlib.sha256(str(form["code_verifier"]).encode()).digest()
            challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
            if (
                asked is None
                or asked["code_challenge"] != challenge
                or asked["redirect_uri"] != form["redirect_uri"]
            ):
                return JSONResponse({"error": "invalid_grant"}, 400)
            basic = httpx.BasicAuth(CLIENT_ID, "s3cret%2F%2B%20with%20spaces")
            wanted = next(basic.auth_flow(httpx.Request("POST", "http://x"))).headers
            if request.headers.get("authorization") != wanted["authorization"]:
                return JSONResponse({"error": "invalid_client"}, 401)
            now = int(time.time())
            claims = {
                "iss": self.issuer,
                "aud": CLIENT_ID,
                "iat": now,
                "exp": now + 300,
                "nonce": asked["nonce"],
                "email_verified": True,
            }
            claims |= self._person | self.claims
            claims = {k: v for k, v in claims.items() if v is not None}
            return {"id_token": self.sign(claims), "access_token": "x", "token_type": "Bearer"}

        return app


@cache
def certificate(name: str = "idp", *, days: int = 365) -> x509.Certificate:
    """Return a self-signed certificate for `rsa_key(name)`."""
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    end = datetime.now(UTC) + timedelta(days=days)
    return (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(rsa_key(name).public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(end - timedelta(days=1000))
        .not_valid_after(end)
        .sign(rsa_key(name), SHA256())
    )


def pem(cert: x509.Certificate) -> str:
    return cert.public_bytes(Encoding.PEM).decode()


ASSERTION = """
<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"
    xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:xs="http://www.w3.org/2001/XMLSchema"
    ID="{assertion_id}" Version="2.0" IssueInstant="{now}">
  <saml:Issuer>{issuer}</saml:Issuer>
  <saml:Subject>
    <saml:NameID Format="{name_format}">{subject}</saml:NameID>
    <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
      <saml:SubjectConfirmationData InResponseTo="{request_id}" Recipient="{recipient}"
          NotOnOrAfter="{end}"/>
    </saml:SubjectConfirmation>
  </saml:Subject>
  <saml:Conditions NotBefore="{start}" NotOnOrAfter="{end}">
    <saml:AudienceRestriction><saml:Audience>{audience}</saml:Audience></saml:AudienceRestriction>
  </saml:Conditions>
  <saml:AuthnStatement AuthnInstant="{now}" SessionIndex="1"/>
  <saml:AttributeStatement>
    <saml:Attribute Name="email">
      <saml:AttributeValue xsi:type="xs:string">{email}</saml:AttributeValue>
    </saml:Attribute>
    <saml:Attribute Name="displayName">
      <saml:AttributeValue xsi:type="xs:string">{name}</saml:AttributeValue>
    </saml:Attribute>
  </saml:AttributeStatement>
</saml:Assertion>"""

RESPONSE = """
<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"
    ID="{response_id}" Version="2.0" IssueInstant="{now}" Destination="{destination}"
    InResponseTo="{request_id}">
  <saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">{issuer}</saml:Issuer>
  <samlp:Status><samlp:StatusCode Value="{status}"/></samlp:Status>
</samlp:Response>"""


def stamp(seconds: float) -> str:
    """Return a time relative to now, as SAML writes it."""
    return (datetime.now(UTC) + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%S.000Z")


class SamlProvider:
    """A SAML 2.0 provider. `changes` replace any value of the documents above."""

    entity_id = "https://idp.example.com/saml"

    def __init__(self, key: str = "idp", *, signs: str = "assertion") -> None:
        self.key, self.signs = key, signs
        self.changes: dict[str, str] = {}

    def config(self, **changes: Any) -> dict[str, Any]:
        """Return what an administrator enters."""
        config = {
            "protocol": "saml",
            "entity_id": self.entity_id,
            "sso_url": "https://idp.example.com/sign-in?tenant=1",
            "certificate": pem(certificate(self.key)),
        }
        return config | changes

    def assertion(self, url: str, **person: str) -> etree._Element:
        """Return an unsigned assertion about somebody, in answer to a request."""
        return etree.fromstring(ASSERTION.format(**self._values(url) | person | self.changes))

    def _values(self, url: str) -> dict[str, str]:
        query = one(url)
        request = etree.fromstring(zlib.decompress(base64.b64decode(query["SAMLRequest"]), -15))
        acs_url = request.get("AssertionConsumerServiceURL")
        return {
            "request_id": request.get("ID"),
            "audience": request.findtext("{*}Issuer"),
            "recipient": acs_url,
            "destination": acs_url,
            "issuer": self.entity_id,
            "assertion_id": f"_{secrets.token_hex(16)}",
            "response_id": f"_{secrets.token_hex(16)}",
            "name_format": "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
            "status": "urn:oasis:names:tc:SAML:2.0:status:Success",
            "now": stamp(0),
            "start": stamp(-30),
            "end": stamp(300),
        }

    def sign(self, element: etree._Element, **algorithms: str) -> etree._Element:
        """Return a signed copy of an element."""
        signer = XMLSigner(c14n_algorithm=GOOD_CHAIN, **algorithms)
        return signer.sign(
            element,
            key=rsa_key(self.key),
            cert=[certificate(self.key)],
            reference_uri=element.get("ID"),
            inclusive_ns_prefixes=["xs"],
        )

    def respond(self, url: str, *assertions: etree._Element) -> dict[str, str]:
        """Return the form that the provider's page posts, around assertions."""
        response = etree.fromstring(RESPONSE.format(**self._values(url) | self.changes))
        response.extend(assertions)
        if self.signs == "response":
            response = self.sign(response)
        return self.form(url, response)

    @staticmethod
    def form(url: str, response: etree._Element) -> dict[str, str]:
        encoded = base64.b64encode(etree.tostring(response)).decode()
        return {"SAMLResponse": encoded, "RelayState": one(url)["RelayState"]}

    def approve(self, url: str, **person: str) -> dict[str, str]:
        """Sign somebody in at the provider, and return the form that its page posts."""
        assertion = self.assertion(url, **person)
        return self.respond(url, self.sign(assertion) if self.signs == "assertion" else assertion)


async def _serve(port: int) -> None:
    async with OidcProvider(port) as provider:
        await provider._running


if __name__ == "__main__":  # for the tests in a browser, see services/web/playwright.config.ts
    asyncio.run(_serve(int(sys.argv[1])))
