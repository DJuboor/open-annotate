"""SAML 2.0: sending people to a provider and checking the XML they come back with.

The rules that make this safe, each of which is an attack that worked somewhere:

    - Only the element that was signed is read, and it is the copy that the signature check
      returns. Whatever else the document holds, before, after or around it, is never looked at,
      so moving a signed assertion and adding another one gains nothing.
    - Documents with a DOCTYPE are refused, so there are no entities to expand or to load.
    - The certificate is the one the administrator saved. One inside the document proves nothing.
    - An answer belongs to one request (InResponseTo), one app (Audience), one address
      (Recipient, Destination) and a few minutes, and works once.
"""

import base64
import binascii
import re
import textwrap
import zlib
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode, urlsplit

from cryptography import x509
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.hazmat.primitives.serialization import Encoding
from lxml import etree
from signxml import DigestAlgorithm, SignatureConfiguration, SignatureMethod, XMLVerifier
from signxml.exceptions import SignXMLException

from openannotate_server.errors import Problem
from openannotate_server.sso import Person, Refusal, Refused, clean_email

_ASSERTION = "urn:oasis:names:tc:SAML:2.0:assertion"
_PROTOCOL = "urn:oasis:names:tc:SAML:2.0:protocol"
_METADATA = "urn:oasis:names:tc:SAML:2.0:metadata"
_SIGNATURE = "http://www.w3.org/2000/09/xmldsig#"
_NS = {"saml": _ASSERTION, "samlp": _PROTOCOL, "ds": _SIGNATURE}
_REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"
_POST = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"
_BEARER = "urn:oasis:names:tc:SAML:2.0:cm:bearer"
_SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success"
_PERSISTENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"
_TRANSIENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient"
_EMAIL_FORMAT = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"
_CLOCK_SKEW = timedelta(seconds=60)
_MOST_CHARACTERS = 500_000
_END = "-----END CERTIFICATE-----"

# SHA-1 is broken for signatures, and a shared secret (HMAC) has no place here.
_SIGNATURES = frozenset(
    {
        SignatureMethod.RSA_SHA256,
        SignatureMethod.RSA_SHA384,
        SignatureMethod.RSA_SHA512,
        SignatureMethod.SHA256_RSA_MGF1,
        SignatureMethod.SHA384_RSA_MGF1,
        SignatureMethod.SHA512_RSA_MGF1,
        SignatureMethod.ECDSA_SHA256,
        SignatureMethod.ECDSA_SHA384,
        SignatureMethod.ECDSA_SHA512,
    }
)
_DIGESTS = frozenset({DigestAlgorithm.SHA256, DigestAlgorithm.SHA384, DigestAlgorithm.SHA512})

# What providers call the attributes, in lower case: Okta, Entra ID, Google, Keycloak, Shibboleth.
_CLAIMS = "http://schemas.xmlsoap.org/ws/2005/05/identity/claims"
_EMAIL = ("email", "mail", "emailaddress", "user.email", f"{_CLAIMS}/emailaddress")
_EMAIL += ("urn:oid:0.9.2342.19200300.100.1.3", "urn:oid:1.2.840.113549.1.9.1")
_NAME = ("displayname", "name", "cn", "http://schemas.microsoft.com/identity/claims/displayname")
_NAME += ("urn:oid:2.16.840.1.113730.3.1.241", "urn:oid:2.5.4.3")
_FIRST_NAME = ("firstname", "first_name", "givenname", "user.firstname", f"{_CLAIMS}/givenname")
_FIRST_NAME += ("urn:oid:2.5.4.42",)
_LAST_NAME = ("lastname", "last_name", "surname", "sn", "user.lastname", f"{_CLAIMS}/surname")
_LAST_NAME += ("urn:oid:2.5.4.4",)


@dataclass(frozen=True)
class App:
    """This app and one provider, as they know each other."""

    provider_id: str  # the provider's entity id
    sso_url: str
    certificates: str  # PEM; several while a provider changes its certificate
    entity_id: str  # ours, which is also where our metadata is
    acs_url: str


@dataclass(frozen=True)
class Answer:
    """A checked response."""

    person: Person
    assertion_id: str
    valid_until: datetime


# --- What the provider gets from us --------------------------------------------------------


def metadata(entity_id: str, acs_url: str) -> bytes:
    """Return the document that tells a provider about this app."""
    root = etree.Element(f"{{{_METADATA}}}EntityDescriptor", nsmap={"md": _METADATA})
    root.set("entityID", entity_id)
    app = etree.SubElement(root, f"{{{_METADATA}}}SPSSODescriptor")
    app.set("protocolSupportEnumeration", _PROTOCOL)
    app.set("AuthnRequestsSigned", "false")
    app.set("WantAssertionsSigned", "true")
    etree.SubElement(app, f"{{{_METADATA}}}NameIDFormat").text = _PERSISTENT
    service = etree.SubElement(app, f"{{{_METADATA}}}AssertionConsumerService")
    values = {"Binding": _POST, "Location": acs_url, "index": "0", "isDefault": "true"}
    for name, value in values.items():
        service.set(name, value)
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", pretty_print=True)


def sign_in_url(app: App, request_id: str, relay_state: str) -> str:
    """Return the page of the provider where somebody signs in."""
    root = etree.Element(
        f"{{{_PROTOCOL}}}AuthnRequest", nsmap={"samlp": _PROTOCOL, "saml": _ASSERTION}
    )
    values = {
        "ID": request_id,
        "Version": "2.0",
        "IssueInstant": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "Destination": app.sso_url,
        "AssertionConsumerServiceURL": app.acs_url,
        "ProtocolBinding": _POST,
    }
    for name, value in values.items():
        root.set(name, value)
    etree.SubElement(root, f"{{{_ASSERTION}}}Issuer").text = app.entity_id
    raw = zlib.compressobj(wbits=-15)  # the redirect binding wants deflate without a header
    packed = raw.compress(etree.tostring(root)) + raw.flush()
    query = {"SAMLRequest": base64.b64encode(packed).decode(), "RelayState": relay_state}
    separator = "&" if urlsplit(app.sso_url).query else "?"
    return f"{app.sso_url}{separator}{urlencode(query)}"


# --- What we get from the provider ----------------------------------------------------------


@dataclass(frozen=True)
class ProviderMetadata:
    """What a provider's metadata document says about it."""

    entity_id: str
    sso_url: str
    certificate: str


def read_metadata(document: bytes) -> ProviderMetadata:
    """Return the settings of a provider from the metadata it publishes.

    Raises:
        Problem: If the document does not describe a provider that can be used. Says why.
    """
    bad = "This is not SAML metadata. It is an XML file that begins with EntityDescriptor"
    # As in parse: without a DOCTYPE there are no entities to expand or to load.
    if b"<!DOCTYPE" in document or len(document) > _MOST_CHARACTERS:
        raise _bad_metadata(bad)
    parser = etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False)
    try:
        root = etree.fromstring(document.strip(), parser)
    except (ValueError, etree.XMLSyntaxError) as exc:
        raise _bad_metadata(bad) from exc
    ns = {"md": _METADATA, "ds": _SIGNATURE}
    provider = next(root.iter(f"{{{_METADATA}}}IDPSSODescriptor"), None)
    if provider is None:
        ours = next(root.iter(f"{{{_METADATA}}}SPSSODescriptor"), None) is not None
        raise _bad_metadata(
            "This describes an app, not an identity provider. Download the metadata of the "
            "provider instead"
            if ours
            else bad
        )
    services = provider.findall("md:SingleSignOnService", ns)
    address = next((s.get("Location") for s in services if s.get("Binding") == _REDIRECT), None)
    if not address:
        raise _bad_metadata("The provider has no sign-in address for the HTTP-Redirect binding")
    keys = [
        "".join(str(found.xpath("string()")).split())
        for key in provider.findall("md:KeyDescriptor", ns)
        if key.get("use", "signing") == "signing"
        for found in key.iterfind(".//ds:X509Certificate", ns)
    ]
    if not keys:
        raise _bad_metadata("The metadata has no signing certificate")
    blocks = [
        "\n".join(["-----BEGIN CERTIFICATE-----", *textwrap.wrap(key, 64), _END, ""])
        for key in dict.fromkeys(keys)
    ]
    entity_id = provider.getparent().get("entityID", "")
    return ProviderMetadata(entity_id, address, clean_certificates("".join(blocks)))


def _bad_metadata(message: str) -> Problem:
    return Problem(422, "bad_metadata", message)


# --- Certificates --------------------------------------------------------------------------


def clean_certificates(text: str) -> str:
    """Return the certificates an administrator pasted as PEM.

    Raises:
        Problem: If they cannot be used. Says why.
    """
    if "PRIVATE KEY" in text:
        raise _bad_certificate(
            "This is a private key. Paste the provider's certificate, and treat the key as leaked"
        )
    try:
        if "-----BEGIN" in text:
            found = x509.load_pem_x509_certificates(text.encode())
        else:  # as it stands in the provider's metadata
            der = base64.b64decode("".join(text.split()), validate=True)
            found = [x509.load_der_x509_certificate(der)]
    except (ValueError, binascii.Error) as exc:
        raise _bad_certificate(
            "This is not a certificate. Paste the signing certificate of the provider, from "
            "BEGIN CERTIFICATE to END CERTIFICATE, or the text in its metadata"
        ) from exc
    if all(c.not_valid_after_utc < datetime.now(UTC) for c in found):
        expired = max(c.not_valid_after_utc for c in found)
        raise _bad_certificate(
            f"This certificate expired on {expired:%Y-%m-%d}. Download the current one"
        )
    for certificate in found:
        key = certificate.public_key()
        if not isinstance(key, rsa.RSAPublicKey | ec.EllipticCurvePublicKey):
            raise _bad_certificate("Only certificates with an RSA or an EC key can be used")
        if isinstance(key, rsa.RSAPublicKey) and key.key_size < 2048:
            raise _bad_certificate(f"Its RSA key has {key.key_size} bits. It needs 2048 or more")
    return "".join(c.public_bytes(Encoding.PEM).decode() for c in found)


def _bad_certificate(message: str) -> Problem:
    return Problem(422, "bad_certificate", message)


# --- Reading an answer --------------------------------------------------------------------


def parse(encoded: str) -> etree._Element:
    """Return the root of a response, before anything about it was checked.

    Raises:
        Refused: If it is not a SAML response, or could harm the parser.
    """
    if len(encoded) > _MOST_CHARACTERS:
        raise Refused(Refusal.INVALID, f"the response has {len(encoded):,} characters")
    try:
        text = base64.b64decode("".join(encoded.split()), validate=True).decode()
        if "<!DOCTYPE" in text:
            raise Refused(Refusal.INVALID, "the response has a DOCTYPE")
        # Always read as UTF-8, so another encoding cannot hide a DOCTYPE from the line above.
        parser = etree.XMLParser(
            encoding="utf-8", resolve_entities=False, no_network=True, load_dtd=False
        )
        root = etree.fromstring(text.encode(), parser)
    except (ValueError, etree.XMLSyntaxError) as exc:
        raise Refused(Refusal.INVALID, f"the response cannot be read: {exc!r}") from exc
    if root.tag != f"{{{_PROTOCOL}}}Response":
        raise Refused(Refusal.INVALID, f"expected a Response, not {root.tag}")
    return root


def is_unasked(root: etree._Element) -> bool:
    """Return whether the provider sent this on its own, as when people click a tile there."""
    return root.get("InResponseTo") is None


def check(root: etree._Element, app: App, request_id: str) -> Answer:
    """Check a response and return who signed in.

    Raises:
        Refused: If anything about it is wrong.
    """
    _check_status(root)
    assertion = _signed_assertion(root, app)
    if assertion.get("Version") != "2.0" or not assertion.get("ID"):
        raise Refused(Refusal.INVALID, "the assertion has no ID or is not SAML 2.0")
    issuer = _text(assertion, "saml:Issuer")
    if issuer != app.provider_id:
        raise Refused(Refusal.INVALID, f"the assertion is from {issuer!r}, not {app.provider_id!r}")
    now = datetime.now(UTC)
    _check_conditions(assertion, app, now)
    valid_until = _check_confirmation(assertion, app, request_id, now)
    if assertion.find("saml:AuthnStatement", _NS) is None:
        raise Refused(Refusal.INVALID, "the assertion does not say that anybody signed in")
    return Answer(_person(assertion), assertion.get("ID"), valid_until + _CLOCK_SKEW)


def _check_status(root: etree._Element) -> None:
    code = root.find("samlp:Status/samlp:StatusCode", _NS)
    if code is None or code.get("Value") != _SUCCESS:
        status = root.find("samlp:Status", _NS)
        said = etree.tostring(status).decode()[:1000] if status is not None else "nothing"
        raise Refused(Refusal.DENIED, f"the provider answered {said}")


def _signed_assertion(root: etree._Element, app: App) -> etree._Element:
    """Return the assertion, from what the signature covers and nothing else."""
    if root.find("saml:EncryptedAssertion", _NS) is not None:
        raise Refused(
            Refusal.MISCONFIGURED, "the assertion is encrypted; turn encryption off at the provider"
        )
    signed = _signed_element(root, app)
    if signed.tag == f"{{{_PROTOCOL}}}Response":
        _check_destination(signed, app)
        inside = signed.findall("saml:Assertion", _NS)
        if len(inside) != 1:
            raise Refused(Refusal.INVALID, f"the signed response holds {len(inside)} assertions")
        return inside[0]
    if signed.tag != f"{{{_ASSERTION}}}Assertion":
        raise Refused(Refusal.INVALID, f"the signature covers {signed.tag}, not an assertion")
    _check_destination(root, app)
    return signed


def _signed_element(root: etree._Element, app: App) -> etree._Element:
    """Check the signature of the response, or else of its assertion, and return what it covers."""
    for location in ("./", f"./{{{_ASSERTION}}}Assertion/"):
        if root.find(f"{location}{{{_SIGNATURE}}}Signature") is not None:
            break
    else:
        raise Refused(Refusal.INVALID, "neither the response nor its assertion is signed")
    failures = []
    for certificate in x509.load_pem_x509_certificates(app.certificates.encode()):
        expected = SignatureConfiguration(
            location=location,
            signature_methods=_SIGNATURES,
            digest_algorithms=_DIGESTS,
            # The administrator chose this certificate, so its key counts and its dates do not.
            # Otherwise nobody could sign in from the minute it expires.
            verification_time=certificate.not_valid_after_utc,
        )
        try:
            result = XMLVerifier().verify(
                root,
                x509_cert=certificate,
                expect_config=expected,
                # The schema has no InclusiveNamespaces, which Okta sends. Nothing depends on it:
                # what counts is read from the part of the signature that was itself verified.
                validate_schema=False,
            )
        except (SignXMLException, etree.LxmlError, ValueError, TypeError) as exc:
            failures.append(repr(exc))
        else:
            if result.signed_xml is not None:
                return result.signed_xml
    raise Refused(Refusal.INVALID, f"the signature is not valid: {'; '.join(failures)}")


def _check_destination(response: etree._Element, app: App) -> None:
    destination = response.get("Destination")
    if destination and destination != app.acs_url:
        raise Refused(Refusal.INVALID, f"the response was sent to {destination}")


def _check_conditions(assertion: etree._Element, app: App, now: datetime) -> None:
    conditions = assertion.find("saml:Conditions", _NS)
    if conditions is None:
        raise Refused(Refusal.INVALID, "the assertion has no conditions")
    _check_period(conditions, now)
    restrictions = conditions.findall("saml:AudienceRestriction", _NS)
    for restriction in restrictions:
        audiences = [_text(a, ".") for a in restriction.findall("saml:Audience", _NS)]
        if app.entity_id not in audiences:
            raise Refused(Refusal.INVALID, f"the assertion is for {audiences}")
    if not restrictions:
        raise Refused(Refusal.INVALID, "the assertion does not say which app it is for")


def _check_confirmation(
    assertion: etree._Element, app: App, request_id: str, now: datetime
) -> datetime:
    """Return until when the assertion may be used. One confirmation that fits is enough."""
    failure = Refused(Refusal.INVALID, "the assertion is not for whoever carries it")
    for confirmation in assertion.findall("saml:Subject/saml:SubjectConfirmation", _NS):
        data = confirmation.find("saml:SubjectConfirmationData", _NS)
        if confirmation.get("Method") != _BEARER or data is None:
            continue
        try:
            if data.get("Recipient") != app.acs_url:
                raise Refused(Refusal.INVALID, f"the recipient is {data.get('Recipient')!r}")
            if data.get("InResponseTo") != request_id:
                raise Refused(Refusal.INVALID, "the assertion answers another request")
            _check_period(data, now)
            if not (end := data.get("NotOnOrAfter")):
                raise Refused(Refusal.INVALID, "the assertion never expires")
            return _time(end)
        except Refused as exc:
            failure = exc
    raise failure


def _check_period(element: etree._Element, now: datetime) -> None:
    start, end = element.get("NotBefore"), element.get("NotOnOrAfter")
    if start and _time(start) > now + _CLOCK_SKEW:
        raise Refused(
            Refusal.INVALID, f"the assertion starts at {start}; compare the clocks of both servers"
        )
    if end and _time(end) <= now - _CLOCK_SKEW:
        raise Refused(Refusal.EXPIRED, f"the assertion ended at {end}")


def _time(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as exc:
        raise Refused(Refusal.INVALID, f"{value!r} is not a time") from exc
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


# --- Who it is ------------------------------------------------------------------------------


def _text(element: etree._Element, path: str) -> str:
    """Return the whole text of an element. `.text` would stop at the first child node."""
    found = element.find(path, _NS)
    return str(found.xpath("string()")).strip() if found is not None else ""


def _attributes(assertion: etree._Element) -> Iterator[tuple[str, str]]:
    for attribute in assertion.findall("saml:AttributeStatement/saml:Attribute", _NS):
        if value := _text(attribute, "saml:AttributeValue"):
            yield attribute.get("Name", "").lower(), value


def _person(assertion: etree._Element) -> Person:
    name_id = assertion.find("saml:Subject/saml:NameID", _NS)
    kind = name_id.get("Format") if name_id is not None else None
    if name_id is None or kind == _TRANSIENT:
        raise Refused(
            Refusal.MISCONFIGURED,
            "the provider sends no permanent name for people; set the NameID format to persistent",
        )
    subject = _text(name_id, ".")
    values = dict(_attributes(assertion))
    first = lambda names: next((values[n] for n in names if n in values), "")  # noqa: E731
    email = first(_EMAIL)
    if not email and kind == _EMAIL_FORMAT:
        email = subject
    if not clean_email(email):
        raise Refused(
            Refusal.EMAIL_MISSING,
            f"no email address among the attributes {sorted(values)}; "
            "have the provider send one named email",
        )
    name = first(_NAME) or re.sub(r"\s+", " ", f"{first(_FIRST_NAME)} {first(_LAST_NAME)}").strip()
    return Person(subject, email, name or None)
