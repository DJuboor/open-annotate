"""Single sign-on with OpenID Connect and SAML 2.0.

The settings of an organization, and the pages a browser passes through while somebody signs in.
What a provider says is checked in oidc.py and saml.py, and what it means here in sso.py.

Any process can handle any step: the browser carries what the next one needs, signed.
"""

import logging
import uuid
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal
from urllib.parse import urlencode

import httpx
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, Form, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import Field, HttpUrl, field_validator
from sqlalchemy import delete, exists, func, select, true, update
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from openannotate_server import accounts, net, oidc, saml
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.auth import Name
from openannotate_server.api.orgs import RoleKey
from openannotate_server.auth import client_ip, limit_attempts, start_session
from openannotate_server.config import cfg_get
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.models import (
    ExternalIdentity,
    Membership,
    Organization,
    Session,
    SsoConnection,
    User,
)
from openannotate_server.schemas import Email, In, Out
from openannotate_server.security import decrypt, encrypt, hash_token, new_token, sign
from openannotate_server.sso import (
    Person,
    Refusal,
    Refused,
    address_of,
    admit,
    claim_domains,
    clean_email,
    domain_of,
    first_claims,
    record_refused,
    seal,
    unseal,
)

log = logging.getLogger(__name__)
router = APIRouter(tags=["sso"])
Db = Annotated[AsyncSession, Depends(get_db)]

_ATTEMPT_SECONDS = 600  # to sign in at the provider, with a password and a second step
_TICKET_SECONDS = 60
_RESULT_SECONDS = 3600  # how long the settings page can be reloaded after a test
_LONGEST_DETAIL = 1500
_LONGEST_NEXT = 1000
_LONGEST_RELAY_STATE = 80  # as SAML allows
_AUDITED = {"name", "domains", "default_role", "enabled"}
_PER_MINUTE = 300  # per address: a whole office can arrive at nine o'clock through one


class OidcConfig(In):
    """An OpenID Connect provider, such as Okta, Entra ID, Google or Keycloak.

    Providers ask for our redirect URI before they give out a client ID. To get it, save this
    with enabled=false and nothing filled in, then complete it.
    """

    protocol: Literal["oidc"] = "oidc"
    issuer: HttpUrl | None = None
    client_id: str = ""
    client_secret: str | None = Field(
        None, description="Write-only. Omit to keep the current one; empty for a public client"
    )


class SamlConfig(In):
    """A SAML 2.0 identity provider.

    Many providers ask for our addresses before they show theirs. To get them, save this with
    enabled=false and nothing filled in, then complete it.
    """

    protocol: Literal["saml"] = "saml"
    entity_id: str = ""
    sso_url: HttpUrl | None = None
    certificate: str = Field(
        "",
        description="The provider's signing certificate, PEM or base64. Several PEM blocks are "
        "accepted, for the time when the provider changes from one to the next",
    )


class SsoIn(In):
    """An identity provider for one organization."""

    name: Name
    config: Annotated[OidcConfig | SamlConfig, Field(discriminator="protocol")]
    domains: list[str] = Field(
        [], max_length=100, description="Email domains that sign in here. Others are refused"
    )
    default_role: RoleKey | None = Field(
        "annotator", description="For people who were not invited. null lets only invited ones in"
    )
    enabled: bool = True

    @field_validator("domains")
    @classmethod
    def _clean_domains(cls, domains: list[str]) -> list[str]:
        cleaned = []
        for domain in domains:
            address = clean_email(f"somebody@{domain.strip().removeprefix('@')}")
            if address is None:
                raise ValueError(f"{domain} is not an email domain, such as example.com")
            cleaned.append(domain_of(address))
        return list(dict.fromkeys(cleaned))


class SsoOut(Out):
    """An identity provider, and the addresses to enter on its side."""

    id: uuid.UUID
    name: str
    config: Annotated[OidcConfig | SamlConfig, Field(discriminator="protocol")]
    domains: list[str]
    default_role: str | None
    enabled: bool
    tested_at: datetime | None = Field(
        description="When somebody first got through with these settings, in a test or to sign in. "
        "null after the address, the ID, the certificate or the secret changed"
    )
    callback_url: str = Field(description="Redirect URI (OIDC) or ACS URL (SAML)")
    metadata_url: str | None = Field(description="SAML only. Also our entity ID and audience")
    start_url: str = Field(description="Signs in with this provider; works as a bookmark")
    has_secret: bool
    domains_taken: list[str] = Field(
        description="Domains that another provider on this server listed first. People who enter "
        "such an address are sent there, so give your own people start_url"
    )
    created_at: datetime


class SsoStart(Out):
    """Where to send the browser to sign in. Add ?next=/path to come back to a page."""

    url: str


class SignInPolicy(Out):
    """What opens an organization, besides being a member."""

    sso_required: bool = Field(description="A password opens it for its owners only")
    two_step_required: bool = Field(
        description="A password opens it only with two-step sign-in. Identity providers ask for a "
        "second step themselves"
    )
    without_two_step: int = Field(
        description="Members whose password is all they need now, so a two-step rule changes "
        "something for them"
    )


class SignInPolicyPatch(In):
    """Changes to what opens an organization. API keys keep working either way."""

    sso_required: bool | None = None
    two_step_required: bool | None = None


class MetadataIn(In):
    """The metadata of a SAML provider: the document itself, or where the provider publishes it."""

    document: str | None = Field(None, max_length=1_000_000)
    url: HttpUrl | None = None


class SsoTest(Out):
    """What came of signing in once without anybody being let in."""

    worked: bool
    email: str | None = None
    name: str | None = None
    role: str | None = Field(None, description="The role this person has, or would start with")
    is_new: bool = Field(False, description="They would join the organization")
    problem: Refusal | None = None
    detail: str | None = Field(None, description="What the provider said, for whoever fixes it")


# --- Settings ----------------------------------------------------------------------------


async def _show(db: AsyncSession, row: SsoConnection) -> SsoOut:
    is_saml = row.protocol == "saml"
    first = await first_claims(db, row.domains)
    return SsoOut(
        id=row.id,
        name=row.name,
        config=SamlConfig(**row.config) if is_saml else OidcConfig(**row.config),
        domains=list(row.domains),
        default_role=row.default_role or None,
        enabled=row.enabled,
        tested_at=row.tested_at,
        callback_url=address_of(row.id, "acs" if is_saml else "callback"),
        metadata_url=address_of(row.id, "metadata") if is_saml else None,
        start_url=address_of(row.id, "start"),
        has_secret=row.secret is not None,
        domains_taken=[d for d, first_id in first.items() if first_id != row.id],
        created_at=row.created_at,
    )


async def _checked_config(body: SsoIn) -> dict[str, Any]:
    """Return the settings to store, after checking that signing in with them can work."""
    if isinstance(body.config, OidcConfig):
        if body.enabled and not (body.config.issuer and body.config.client_id):
            raise Problem(
                422,
                "incomplete",
                "Fill in the issuer and the client ID, or save it turned off for now",
            )
        if body.config.issuer is None:
            return {"issuer": None, "client_id": body.config.client_id}
        issuer = await oidc.check_issuer(str(body.config.issuer))
        if issuer == oidc.GOOGLE and not body.domains:
            raise Problem(
                422,
                "domains_required",
                "Google signs in anybody. List the domains of your Google Workspace",
            )
        return {"issuer": issuer, "client_id": body.config.client_id}
    config = body.config
    if body.enabled and not (config.entity_id and config.sso_url and config.certificate):
        raise Problem(
            422,
            "incomplete",
            "Fill in the entity ID, the sign-in address and the certificate of the provider, or "
            "save it turned off for now",
        )
    return {
        "entity_id": config.entity_id,
        "sso_url": str(config.sso_url) if config.sso_url else None,
        "certificate": saml.clean_certificates(config.certificate) if config.certificate else "",
    }


async def _check_default_role(db: AsyncSession, grant: Grant[Any], role: str | None) -> None:
    if role is None:
        return
    await accounts.require_grantable(db, grant, role)
    if role == "owner":
        raise Problem(
            422, "role_too_powerful", "New people cannot start as owners. Choose another role"
        )


async def _keep_one_enabled(db: AsyncSession, org: Organization, row: SsoConnection) -> None:
    """Refuse to turn off the last provider while the organization requires SSO."""
    others = exists().where(
        SsoConnection.org_id == row.org_id,
        SsoConnection.enabled,
        SsoConnection.tested_at.is_not(None),
        SsoConnection.id != row.id,
    )
    if row.enabled and org.settings.get("sso_required") and not await db.scalar(select(others)):
        raise Problem(
            409,
            "sso_required",
            "Members have to sign in with this provider, and no other one that is turned on has "
            "been tested. Stop requiring SSO first",
        )


@router.get("/orgs/{org_id}/sso")
async def list_sso(
    grant: Annotated[Grant[Organization], allow(Organization, P.INTEGRATIONS_MANAGE)], db: Db
) -> list[SsoOut]:
    """List identity providers."""
    rows = await db.scalars(
        select(SsoConnection).where(SsoConnection.org_id == grant.org_id).order_by(SsoConnection.id)
    )
    return [await _show(db, row) for row in rows.all()]


# Whoever sets up a provider can have it say that they are an owner. So only owners may.
@router.post("/orgs/{org_id}/sso", status_code=201)
async def create_sso(
    body: SsoIn, grant: Annotated[Grant[Organization], allow(Organization, P.ORG_MANAGE)], db: Db
) -> SsoOut:
    """Add an identity provider. An OIDC issuer is checked before it is saved."""
    config = await _checked_config(body)
    await accounts.lock_organization(db, grant.org_id)
    await _check_default_role(db, grant, body.default_role)
    secret = body.config.client_secret if isinstance(body.config, OidcConfig) else None
    row = SsoConnection(
        org_id=grant.org_id,
        name=body.name,
        protocol=body.config.protocol,
        config=config,
        secret=encrypt(secret) if secret else None,
        domains=claim_domains(body.domains, {}),
        default_role=body.default_role or "",
        enabled=body.enabled,
    )
    db.add(row)
    await db.flush()
    record(db, grant.org_id, grant.caller, "sso.created", row, **body.model_dump(include=_AUDITED))
    await db.commit()
    return await _show(db, row)


@router.put("/sso/{sso_connection_id}")
async def update_sso(
    body: SsoIn, grant: Annotated[Grant[SsoConnection], allow(SsoConnection, P.ORG_MANAGE)], db: Db
) -> SsoOut:
    """Change an identity provider.

    Turning it off ends the sessions it started. So does changing to another provider, and people
    are then found by their email address again, as on their first sign-in.
    """
    row = grant.row
    config = await _checked_config(body)
    org = await accounts.lock_organization(db, row.org_id)
    await _check_default_role(db, grant, body.default_role)
    await db.refresh(row, with_for_update=True)  # waits for people who are signing in just now
    if not body.enabled:
        await _keep_one_enabled(db, org, row)
    secret = body.config.client_secret if isinstance(body.config, OidcConfig) else ""
    if not secret and row.secret is None:
        secret = None  # there was none, and there is none
    moved = _provider_of(body.config.protocol, config) != _provider_of(row.protocol, row.config)
    if moved and secret is None and row.secret is not None:
        # Otherwise anybody who may edit this could have the old secret sent to their own server.
        raise Problem(
            422, "secret_needed", "The provider changed, so enter its client secret as well"
        )
    if moved:
        # The same subject is somebody else at another provider.
        await db.execute(delete(ExternalIdentity).where(ExternalIdentity.connection_id == row.id))
    if moved or not body.enabled:
        await db.execute(delete(Session).where(Session.sso_connection_id == row.id))
    if (row.protocol, row.config) != (body.config.protocol, config) or secret is not None:
        row.tested_at = None
    row.name, row.default_role, row.enabled = body.name, body.default_role or "", body.enabled
    row.protocol, row.config = body.config.protocol, config
    row.domains = claim_domains(body.domains, row.domains)
    if secret is not None:
        row.secret = encrypt(secret) if secret else None
    record(
        db,
        grant.org_id,
        grant.caller,
        "sso.updated",
        row,
        **body.model_dump(include=_AUDITED),
        provider_changed=moved,
        secret_changed=bool(secret),
    )
    await db.commit()
    return await _show(db, row)


def _provider_of(protocol: str, config: dict[str, Any]) -> tuple[Any, ...]:
    """Return what gives subjects their meaning. Entra ID has other ones for every client."""
    return protocol, config.get("issuer"), config.get("client_id"), config.get("entity_id")


@router.delete("/sso/{sso_connection_id}", status_code=204)
async def delete_sso(
    grant: Annotated[Grant[SsoConnection], allow(SsoConnection, P.ORG_MANAGE)], db: Db
) -> None:
    """Remove an identity provider. Accounts stay, and need a password to sign in."""
    org = await accounts.lock_organization(db, grant.org_id)
    await _keep_one_enabled(db, org, grant.row)
    record(db, grant.org_id, grant.caller, "sso.deleted", grant.row, name=grant.row.name)
    await db.delete(grant.row)  # with its identities and the sessions it started
    await db.commit()


@router.get("/orgs/{org_id}/sign-in-policy")
async def get_sign_in_policy(
    grant: Annotated[Grant[Organization], allow(Organization, P.INTEGRATIONS_MANAGE)], db: Db
) -> SignInPolicy:
    """Return whether members have to use SSO or two-step sign-in."""
    return await _policy(db, grant.row)


async def _policy(db: AsyncSession, org: Organization) -> SignInPolicy:
    needs_sso = bool(org.settings.get("sso_required"))
    without = (
        select(func.count())
        .select_from(Membership)
        .join(User, User.id == Membership.user_id)
        .where(
            Membership.org_id == org.id,
            Membership.role == "owner" if needs_sso else true(),
            User.password_hash.is_not(None),
            User.mfa_enabled.is_(False),
            User.disabled_at.is_(None),
        )
    )
    return SignInPolicy(
        sso_required=needs_sso,
        two_step_required=bool(org.settings.get("two_step_required")),
        without_two_step=await db.scalar(without) or 0,
    )


@router.patch("/orgs/{org_id}/sign-in-policy")
async def change_sign_in_policy(
    body: SignInPolicyPatch,
    grant: Annotated[Grant[Organization], allow(Organization, P.ORG_MANAGE)],
    db: Db,
) -> SignInPolicy:
    """Require SSO or two-step sign-in, or stop requiring it. API keys keep working either way."""
    org, caller = await accounts.lock_organization(db, grant.org_id), grant.caller
    if body.sso_required:
        await _check_can_require(db, org)
    by_password = caller.session and not caller.session.sso_connection_id
    if body.two_step_required and by_password and not caller.user.mfa_enabled:
        raise Problem(
            409,
            "no_two_step",
            "Turn on two-step sign-in for your own account first. Without it you could not open "
            "this organization any more",
        )
    if body.sso_required is not None:
        org.settings = org.settings | {"sso_required": body.sso_required}
        record(db, org.id, caller, "sso.policy_changed", org, required=body.sso_required)
    if body.two_step_required is not None:
        org.settings = org.settings | {"two_step_required": body.two_step_required}
        record(db, org.id, caller, "two_step.policy_changed", org, required=body.two_step_required)
    await db.commit()
    return await _policy(db, org)


async def _check_can_require(db: AsyncSession, org: Organization) -> None:
    """Refuse to require SSO where it would lock everybody out, now or when the provider fails."""
    tested = select(SsoConnection.name, SsoConnection.tested_at)
    tested = tested.where(SsoConnection.org_id == org.id, SsoConnection.enabled)
    providers = (await db.execute(tested.order_by(SsoConnection.id))).all()
    if not providers:
        raise Problem(409, "no_provider", "Add an identity provider and turn it on first")
    if not any(p.tested_at for p in providers):
        raise Problem(
            409,
            "provider_untested",
            f"Test the provider first: open {providers[0].name} and press Test. Nobody has got "
            "through with its present settings yet, so this could lock everybody out",
        )
    way_in = (
        select(User.id)
        .join(Membership, Membership.user_id == User.id)
        .where(
            Membership.org_id == org.id,
            Membership.role == "owner",
            User.password_hash.is_not(None),
            User.disabled_at.is_(None),
        )
    )
    if not await db.scalar(way_in.limit(1)):
        raise Problem(
            409,
            "no_owner_password",
            "No owner has a password, so nobody could get in when the provider fails. "
            "Give an owner a password first",
        )


# --- Setting up ---------------------------------------------------------------------------


@router.post("/orgs/{org_id}/sso/metadata")
async def read_metadata(
    body: MetadataIn, grant: Annotated[Grant[Organization], allow(Organization, P.ORG_MANAGE)]
) -> SamlConfig:
    """Return the settings of a SAML provider from its metadata, without saving them."""
    if body.document:
        found = saml.read_metadata(body.document.encode())
    elif body.url:
        found = saml.read_metadata(await _fetch(str(body.url)))
    else:
        raise Problem(422, "bad_metadata", "Give the metadata or its address")
    return SamlConfig.model_validate(asdict(found))


async def _fetch(url: str) -> bytes:
    document = b""
    try:
        async with net.client() as http, http.stream("GET", url) as response:
            if response.status_code != 200:
                raise httpx.RemoteProtocolError(f"it answered {response.status_code}")
            async for chunk in response.aiter_bytes():
                document += chunk
                if len(document) > 1_000_000:
                    raise httpx.RemoteProtocolError("it sent more than a megabyte")
    except (httpx.HTTPError, httpx.InvalidURL) as exc:
        message = f"The metadata cannot be read from this address: {exc}. Upload the file instead"
        raise Problem(422, "bad_metadata", message) from exc
    return document


@router.post("/sso/{sso_connection_id}/test")
async def start_test(
    grant: Annotated[Grant[SsoConnection], allow(SsoConnection, P.ORG_MANAGE)],
) -> SsoStart:
    """Return where to sign in once to see whether a provider works, also while it is off.

    Nobody is let in, and nothing is stored but that the test worked. The browser comes back to
    the settings page with a result to pass to `read_test`.
    """
    needed = {"oidc": ("issuer", "client_id"), "saml": ("entity_id", "sso_url", "certificate")}
    if not all(grant.row.config.get(name) for name in needed[grant.row.protocol]):
        raise Problem(422, "incomplete", "Save the settings of the provider first")
    ticket = seal("test", {"connection": str(grant.row.id)}, seconds=_TICKET_SECONDS)
    return SsoStart(url=f"{address_of(grant.row.id, 'start')}?{urlencode({'test': ticket})}")


@router.get("/sso/{sso_connection_id}/test")
async def read_test(
    grant: Annotated[Grant[SsoConnection], allow(SsoConnection, P.ORG_MANAGE)], result: str
) -> SsoTest:
    """Return what came of a test. The browser carries it, signed, so nobody can make one up."""
    data = unseal("result", result)
    if data is None or data["connection"] != str(grant.row.id):
        raise Problem(410, "test_expired", "The result of this test is no longer available")
    return SsoTest.model_validate(data)


def _show_test(connection_id: uuid.UUID, result: SsoTest) -> RedirectResponse:
    data = result.model_dump(mode="json") | {"connection": str(connection_id)}
    query = {"result": seal("result", data, seconds=_RESULT_SECONDS)}
    return _go(f"/settings/sign-in/{connection_id}?{urlencode(query)}")


async def _try(db: AsyncSession, row: SsoConnection, person: Person) -> SsoTest:
    """Return what would happen to somebody who signs in, and leave everything as it was."""
    members = select(func.count()).where(Membership.org_id == row.org_id)
    before = await db.scalar(members)
    settings = _settings_of(row)
    user = await admit(db, row, person, None)
    membership = await db.get_one(Membership, (row.org_id, user.id))
    result = SsoTest(
        worked=True,
        email=user.email,
        name=user.name,
        role=membership.role,
        is_new=await db.scalar(members) != before,
    )
    await db.rollback()
    await _remember_it_works(db, settings)
    return result


def _settings_of(row: SsoConnection) -> tuple[Any, ...]:
    """Return which provider this is, and what has to be right to get through it."""
    return row.id, row.protocol, row.config, row.secret


async def _remember_it_works(db: AsyncSession, settings: tuple[Any, ...]) -> None:
    """Note that somebody got through with these settings, unless they changed since. Commits.

    It has a transaction of its own: while somebody signs in, the provider is held together with
    others who do the same, and two of them who both change it would wait for each other.
    """
    connection_id, protocol, config, secret = settings
    await db.execute(
        update(SsoConnection)
        .where(
            SsoConnection.id == connection_id,
            SsoConnection.protocol == protocol,
            SsoConnection.config == config,
            SsoConnection.secret.is_not_distinct_from(secret),
            SsoConnection.tested_at.is_(None),
        )
        .values(tested_at=func.now())
    )
    await db.commit()


# --- Signing in --------------------------------------------------------------------------


async def _limit(db: AsyncSession, request: Request) -> None:
    key = f"sso:{client_ip(request)}"
    await limit_attempts(db, key, most=_PER_MINUTE, per=timedelta(minutes=1))


@router.get("/auth/sso")
async def find_sso(email: Email, request: Request, db: Db) -> SsoStart:
    """Return where somebody signs in, from the domain of their email address.

    The answer is the same for every address of a domain, so it does not tell who has an account.
    """
    await _limit(db, request)
    domain = domain_of(email)
    connection_id = (await first_claims(db, [domain])).get(domain)
    if connection_id is None:
        raise Problem(
            404, "no_sso", f"Addresses at {domain} do not use SSO here. Sign in with your password"
        )
    return SsoStart(url=address_of(connection_id, "start"))


async def _usable(
    db: AsyncSession, connection_id: uuid.UUID, *, hold: bool = False, test: bool = False
) -> SsoConnection:
    """Return a provider that people may sign in with now. A test works while it is off.

    With hold, its settings cannot change until the transaction ends.
    """
    query = (
        select(SsoConnection)
        .join(Organization, Organization.id == SsoConnection.org_id)
        .where(
            SsoConnection.id == connection_id,
            true() if test else SsoConnection.enabled,
            Organization.deleted_at.is_(None),
        )
        .execution_options(populate_existing=True)
    )
    if hold:
        query = query.with_for_update(read=True, of=SsoConnection)
    row = await db.scalar(query)
    if row is None:
        raise Refused(Refusal.UNAVAILABLE, "there is no such provider, or it is turned off")
    return row


async def _still_usable(db: AsyncSession, row: SsoConnection, *, test: bool) -> SsoConnection:
    """Return a provider again, held, unless it became another one while its answer was checked."""
    before = _settings_of(row)
    row = await _usable(db, row.id, hold=True, test=test)
    if _settings_of(row) != before:
        raise Refused(Refusal.EXPIRED, "the settings of the provider changed in the meantime")
    return row


def _expect(row: SsoConnection, protocol: str) -> None:
    if row.protocol != protocol:
        raise Refused(Refusal.UNAVAILABLE, f"it uses {row.protocol}, not {protocol}")


def _oidc_app(row: SsoConnection) -> oidc.App:
    try:
        secret = decrypt(row.secret) if row.secret else None
    except InvalidToken as exc:
        detail = "OA_SECRET_KEY changed since the client secret was saved; enter it again"
        raise Refused(Refusal.MISCONFIGURED, detail) from exc
    return oidc.App(
        issuer=row.config["issuer"],
        client_id=row.config["client_id"],
        client_secret=secret,
        callback_url=address_of(row.id, "callback"),
    )


def _saml_app(row: SsoConnection) -> saml.App:
    return saml.App(
        provider_id=row.config["entity_id"],
        sso_url=row.config["sso_url"],
        certificates=row.config["certificate"],
        entity_id=address_of(row.id, "metadata"),
        acs_url=address_of(row.id, "acs"),
    )


def _path_in_app(path: str) -> str:
    r"""Return where to go after signing in: a path of this app, or its first page.

    Browsers read //host, and /\host, as another site, and drop tabs and line breaks first.
    """
    is_local = path.startswith("/") and not path.startswith("//") and "\\" not in path
    fits = len(path) <= _LONGEST_NEXT  # a cookie carries it, and browsers drop long ones
    return path if is_local and fits and path.isprintable() else "/"


def _go(url: str) -> RedirectResponse:
    return RedirectResponse(url, 303, headers={"Cache-Control": "no-store"})


def _refuse(
    request: Request, connection_id: uuid.UUID, exc: Refused, *, test: bool = False
) -> RedirectResponse:
    """Send the browser to the sign-in page with a code that it explains.

    The audit log gets what exactly was wrong. After a test, the settings show that instead.
    """
    detail = " ".join(str(exc).split())  # on one line, because part of it came from outside
    log.warning("sso sign-in through %s refused, %s: %s", connection_id, exc.refusal.value, detail)
    if test:
        failed = SsoTest(worked=False, problem=exc.refusal, detail=detail[:_LONGEST_DETAIL])
        return _show_test(connection_id, failed)
    response = _go(f"/sign-in?{urlencode({'sso_error': exc.refusal.value})}")
    ip = client_ip(request)
    response.background = BackgroundTask(record_refused, connection_id, exc, detail, ip)
    return response


def _cookie(connection_id: uuid.UUID, state: str) -> dict[str, Any]:
    """Return the name and scope of the cookie of one attempt; tabs do not share it."""
    return {
        "key": f"oa_sso_{hash_token(state)[:16]}",
        "path": f"/api/v1/auth/sso/{connection_id}",
        "httponly": True,
        "samesite": "lax",
        "secure": str(cfg_get("server", "public_url")).startswith("https://"),
    }


def _remember(response: Response, connection_id: uuid.UUID, state: str, **data: str) -> None:
    """Keep what the browser needs to finish, so nobody else can finish in its place."""
    data |= {"connection": str(connection_id), "state": state}
    value = seal("attempt", data, seconds=_ATTEMPT_SECONDS)
    response.set_cookie(**_cookie(connection_id, state), value=value, max_age=_ATTEMPT_SECONDS)


def _recall(request: Request, connection_id: uuid.UUID, state: str) -> dict[str, Any]:
    """Return what `_remember` kept for this state."""
    name = _cookie(connection_id, state)["key"]
    data = unseal("attempt", request.cookies.get(name, ""))
    if data is None or data["state"] != state or data["connection"] != str(connection_id):
        raise Refused(
            Refusal.EXPIRED, "this browser started no such attempt, or more than 10 minutes ago"
        )
    return data


def _new_relay_state(*, test: bool) -> str:
    deadline = int(datetime.now(UTC).timestamp()) + _ATTEMPT_SECONDS
    return f"{deadline}.{'test.' if test else ''}{new_token()}"


def _is_test(relay_state: str) -> bool:
    """Return whether an answer belongs to a test. Tokens have no dot, so it is never a chance."""
    return relay_state.split(".")[1:2] == ["test"]


def _is_open(relay_state: str) -> bool:
    """Return whether a relay state is still in time. Its signature is checked with the answer."""
    deadline = relay_state.partition(".")[0]
    fits = len(relay_state) <= _LONGEST_RELAY_STATE and deadline.isdecimal()
    return fits and int(deadline) > datetime.now(UTC).timestamp()


def _saml_request_id(row: SsoConnection, relay_state: str) -> str:
    """Return the id of the request that belongs to a relay state.

    The cookie does not come along when the provider's page posts the answer here. The id is
    therefore our signature of the relay state: an answer to it shows that the relay state is
    ours, and which request it belongs to, within the 80 characters that SAML allows. It also shows
    that the request went to the address in the settings now, and not to one before it.
    """
    return f"_{sign('sso-saml-request', f'{row.id}:{relay_state}:{row.config["sso_url"]}')}"


@router.get("/auth/sso/{connection_id}/start")
async def start_sso(
    connection_id: uuid.UUID, request: Request, db: Db, next: str = "/", test: str = ""
) -> RedirectResponse:
    """Send the browser to the identity provider. test is a ticket from `start_test`."""
    ticket = unseal("test", test) if test else None
    is_test = ticket is not None and ticket["connection"] == str(connection_id)
    if test and not is_test:
        expired = Refused(Refusal.EXPIRED, "the test was started too long ago")
        return _refuse(request, connection_id, expired, test=True)
    try:
        try:
            await _limit(db, request)
        except Problem as exc:
            raise Refused(Refusal.TOO_MANY_ATTEMPTS, exc.detail) from exc
        row = await _usable(db, connection_id, test=is_test)
        await db.commit()  # returns the database connection while the provider is asked
        if row.protocol == "saml":
            state = _new_relay_state(test=is_test)
            request_id = _saml_request_id(row, state)
            url, kept = saml.sign_in_url(_saml_app(row), request_id, state), {}
        else:
            attempt = oidc.new_attempt()
            state = attempt.state
            url = await oidc.sign_in_url(_oidc_app(row), attempt)
            kept = {"nonce": attempt.nonce, "verifier": attempt.verifier}
            kept |= {"test": "yes"} if is_test else {}
    except Refused as exc:
        return _refuse(request, connection_id, exc, test=is_test)
    response = _go(url)
    _remember(response, connection_id, state, next=_path_in_app(next), **kept)
    return response


async def _open_session(
    db: AsyncSession, request: Request, user: User, connection_id: uuid.UUID, kept: dict[str, Any]
) -> RedirectResponse:
    """Sign somebody in and send them to the page they wanted."""
    response = _go(_path_in_app(kept["next"]))
    response.delete_cookie(**_cookie(connection_id, kept["state"]))
    await start_session(db, request, response, user, sso_connection_id=connection_id)
    await db.commit()
    return response


@router.get("/auth/sso/{connection_id}/callback")
async def finish_oidc(
    connection_id: uuid.UUID,
    request: Request,
    db: Db,
    code: str = "",
    state: str = "",
    error: str = "",
    error_description: str = "",
) -> RedirectResponse:
    """Return from an OpenID Connect provider and sign in."""
    test = False
    try:
        kept = _recall(request, connection_id, state)
        test = "test" in kept
        if error or not code:
            raise Refused(Refusal.DENIED, f"the provider answered {error}: {error_description}")
        row = await _usable(db, connection_id, test=test)
        _expect(row, "oidc")
        await db.commit()  # returns the database connection while the provider is asked
        attempt = oidc.Attempt(state, kept["nonce"], kept["verifier"])
        person = await oidc.finish(_oidc_app(row), attempt, code, list(row.domains))
        row = await _still_usable(db, row, test=test)
        if test:
            return _show_test(connection_id, await _try(db, row, person))
        user = await admit(db, row, person, client_ip(request))
    except Refused as exc:
        return _refuse(request, connection_id, exc, test=test)
    response = await _open_session(db, request, user, connection_id, kept)
    if row.tested_at is None:
        await _remember_it_works(db, _settings_of(row))
    return response


@router.post("/auth/sso/{connection_id}/acs")
async def finish_saml(
    connection_id: uuid.UUID,
    request: Request,
    db: Db,
    SAMLResponse: Annotated[str, Form()],
    RelayState: Annotated[str, Form()] = "",
) -> RedirectResponse:
    """Check the answer of a SAML provider, then have the browser finish at /complete.

    This request comes from the provider's page, so the browser sends no cookies with it and we
    cannot tell whose browser it is. The next one is ours. Without that step somebody could post
    their own answer from another person's browser and have them work in the wrong account.
    """
    test = _is_test(RelayState)  # a claim, until the signature of the relay state is checked
    try:
        row = await _usable(db, connection_id, test=test)
        _expect(row, "saml")
        root = saml.parse(SAMLResponse)
        if saml.is_unasked(root):
            # A click on the app's tile at the provider. Asking for an answer to a request of our
            # own takes a moment, because the person is signed in there already.
            return _go(address_of(connection_id, "start"))
        if not _is_open(RelayState):
            raise Refused(Refusal.EXPIRED, f"the relay state {RelayState[:80]!r} has ended")
        request_id = _saml_request_id(row, RelayState)
        answer = saml.check(root, _saml_app(row), request_id)
        if test:
            row = await _still_usable(db, row, test=True)
            return _show_test(connection_id, await _try(db, row, answer.person))
        await _use_once(db, connection_id, answer)
        row = await _still_usable(db, row, test=False)
        user = await admit(db, row, answer.person, client_ip(request))
        await db.commit()
        if row.tested_at is None:
            await _remember_it_works(db, _settings_of(row))
    except Refused as exc:
        return _refuse(request, connection_id, exc, test=test)
    ticket = {"connection": str(connection_id), "state": RelayState, "user": str(user.id)}
    query = urlencode({"ticket": seal("ticket", ticket, seconds=_TICKET_SECONDS)})
    return _go(f"{address_of(connection_id, 'complete')}?{query}")


async def _use_once(db: AsyncSession, connection_id: uuid.UUID, answer: saml.Answer) -> None:
    """Refuse an assertion that any process has seen before."""
    key = f"saml:{connection_id}:{hash_token(answer.assertion_id)}"
    try:
        await limit_attempts(db, key, most=1, per=answer.valid_until - datetime.now(UTC))
    except Problem as exc:
        detail = f"assertion {answer.assertion_id} was used before"
        raise Refused(Refusal.EXPIRED, detail) from exc


@router.get("/auth/sso/{connection_id}/complete")
async def complete_saml(
    connection_id: uuid.UUID, request: Request, db: Db, ticket: str = ""
) -> RedirectResponse:
    """Sign in after SAML, in the browser that started."""
    try:
        data = unseal("ticket", ticket)
        if data is None or data["connection"] != str(connection_id):
            raise Refused(Refusal.EXPIRED, "the ticket is not valid any more")
        kept = _recall(request, connection_id, data["state"])
        await _usable(db, connection_id, hold=True)
        user = await db.scalar(
            select(User)
            .join(ExternalIdentity, ExternalIdentity.user_id == User.id)
            .where(
                User.id == uuid.UUID(data["user"]),
                User.disabled_at.is_(None),
                ExternalIdentity.connection_id == connection_id,
            )
            .limit(1)
        )
        if user is None:
            raise Refused(Refusal.ACCOUNT_DISABLED, f"account {data['user']} cannot sign in now")
    except Refused as exc:
        return _refuse(request, connection_id, exc)
    return await _open_session(db, request, user, connection_id, kept)


@router.get("/auth/sso/{connection_id}/metadata")
async def saml_metadata(connection_id: uuid.UUID, db: Db) -> Response:
    """Return the service provider metadata to upload to a SAML provider."""
    row = await db.get(SsoConnection, connection_id)
    if row is None or row.protocol != "saml":
        raise Problem(404, "not_found", "There is no SAML provider at this address")
    document = saml.metadata(address_of(row.id, "metadata"), address_of(row.id, "acs"))
    return Response(document, media_type="application/samlmetadata+xml")
