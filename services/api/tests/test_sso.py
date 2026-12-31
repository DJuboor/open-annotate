"""Single sign-on: people get in through their own provider, and nobody gets in as anybody else."""

import asyncio
import base64
import logging
import secrets
import time
from types import SimpleNamespace
from urllib.parse import urlsplit

import jwt
import pytest
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from lxml import etree
from sqlalchemy import func, select, update

from openannotate_server import accounts, oidc
from openannotate_server.db import session
from openannotate_server.models import (
    AuditEvent,
    ExternalIdentity,
    Invitation,
    Membership,
    ProjectMember,
    RateLimit,
    Session,
    SsoConnection,
    User,
    new_id,
)
from openannotate_server.security import hash_password
from tests.providers import OidcProvider, SamlProvider, certificate, one, pem, rsa_key, stamp
from tests.world import Person, World, uid


@pytest.fixture
async def oidc_provider():
    async with OidcProvider() as provider:
        yield provider


def address(name: str = "grace") -> str:
    return f"{name}-{secrets.token_hex(6)}@example.com"


async def connect(owner: Person, provider: OidcProvider | SamlProvider, **settings) -> dict:
    """Add a provider to the owner's organization, through the API."""
    org = (await owner.get("/me"))["organizations"][0]
    body = {"name": "Okta", "config": provider.config()} | settings
    return await owner.post(f"/orgs/{org['id']}/sso", body, 201)


async def start(browser, connection: dict, to: str = "/") -> str:
    """Begin to sign in, and return the provider's page."""
    response = await browser.get(connection["start_url"], params={"next": to})
    assert response.status_code == 303
    return response.headers["location"]


async def finish(browser, connection: dict, answer: str | dict[str, str]) -> str:
    """Bring an answer back from the provider, and return where the browser ends up."""
    if isinstance(answer, str):
        response = await browser.get(answer)
    else:
        response = await browser.post(connection["callback_url"], data=answer)
        if "/complete?" in response.headers["location"]:
            response = await browser.get(response.headers["location"])
    assert response.status_code == 303, response.text
    return response.headers["location"]


async def sign_in(world: World, provider, connection: dict, to: str = "/", **person):
    """Sign somebody in with a new browser."""
    browser = world.client()
    url = await start(browser, connection, to)
    return browser, await finish(browser, connection, provider.approve(url, **person))


async def me(browser) -> dict:
    response = await browser.get("/api/v1/me")
    assert response.status_code == 200, response.text
    return response.json()


async def refused(world: World, provider, connection: dict, **person) -> str:
    """Try to sign somebody in, check that it fails, and return the code for the page."""
    browser, location = await sign_in(world, provider, connection, **person)
    assert location.startswith("/sign-in?sso_error="), location
    assert (await browser.get("/api/v1/me")).status_code == 401
    return one(location)["sso_error"]


# --- Signing in --------------------------------------------------------------------------


@pytest.fixture(params=["oidc", "saml", "saml, whole response signed"])
async def provider(request):
    """Every kind of provider, for what must be the same with all of them."""
    if request.param == "oidc":
        async with OidcProvider() as made:
            yield made
    else:
        yield SamlProvider(signs="response" if "whole" in request.param else "assertion")


async def test_first_sign_in_creates_a_member(world: World, provider):
    """Given somebody unknown, they get an account and the default role, and land where asked."""
    connection = await connect(await world.person(), provider, default_role="reviewer")
    email = address()
    browser, location = await sign_in(
        world,
        provider,
        connection,
        "/projects/1?tab=a",
        sub="1",
        subject="1",
        email=email.upper(),
        name="Grace Hopper",
    )
    assert location == "/projects/1?tab=a"
    account = await me(browser)
    assert (account["email"], account["name"]) == (email, "Grace Hopper")
    assert [(o["id"], o["role"]) for o in account["organizations"]] == [
        (str(world.org.id), "reviewer")
    ]


async def test_second_sign_in_after_the_address_changed(world: World, provider):
    """Given a new address for a known subject, it is the same account, with its old address."""
    connection = await connect(await world.person(), provider)
    email = address()
    who = {"sub": "7", "subject": "7", "name": "Grace"}
    first, _ = await sign_in(world, provider, connection, **who, email=email)
    second, _ = await sign_in(world, provider, connection, **who, email=address("hopper"))
    assert (await me(first))["id"] == (await me(second))["id"]
    assert (await me(second))["email"] == email


async def test_invitations_are_honored_and_used_up(world: World, provider):
    """Given a pending invitation, its role, projects and team apply instead of the default role."""
    connection = await connect(await world.person(), provider)
    project, email = await world.project(), address()
    invitation = await world.add(
        Invitation(
            org_id=world.org.id,
            email=email,
            role="manager",
            project_ids=[str(project.id), str(new_id())],
            team="Manila",
            token_hash=secrets.token_hex(),
            expires_at=project.created_at.replace(year=2100),
        )
    )
    who = {"sub": "1", "subject": "1", "email": email, "name": "Grace"}
    browser, _ = await sign_in(world, provider, connection, **who)
    account = await me(browser)
    assert account["organizations"][0]["role"] == "manager"
    async with session() as db:
        assert (await db.get(Invitation, invitation.id)).accepted_at
        assert await db.get(ProjectMember, (project.id, account["id"]))
        assert (await db.get(Membership, (world.org.id, account["id"]))).team == "Manila"


async def test_two_first_sign_ins_at_once(world: World, provider):
    """Given somebody who opens the app in two tabs, both lead to one account."""
    connection = await connect(await world.person(), provider)
    who = {"sub": "1", "subject": "1", "email": address(), "name": "Grace"}
    both = await asyncio.gather(*(sign_in(world, provider, connection, **who) for _ in range(4)))
    accounts = [await me(browser) for browser, _ in both]
    assert len({a["id"] for a in accounts}) == 1
    assert len(accounts[0]["organizations"]) == 1


async def test_existing_members_are_found_by_address_and_keep_their_role(world: World, provider):
    """Given a member who used a password so far, SSO leads to the same account."""
    connection = await connect(await world.person(), provider)
    member = await world.person("manager")
    who = {"sub": "1", "subject": "1", "email": member.user.email, "name": "Other Name"}
    browser, _ = await sign_in(world, provider, connection, **who)
    account = await me(browser)
    assert (account["id"], account["name"]) == (str(member.id), "Ada")
    assert account["organizations"][0]["role"] == "manager"
    async with session() as db:
        actions = await db.scalars(
            select(AuditEvent.action).where(
                AuditEvent.org_id == world.org.id, AuditEvent.actor_id == member.id
            )
        )
    assert list(actions) == ["sso.signed_in"]


# --- What a provider may vouch for ------------------------------------------------------------


async def test_a_provider_cannot_open_another_organization(app, world: World, provider):
    """Given a provider of Mallory's that says "I am Ada", Ada's organization stays shut.

    The session belongs to Ada's account, and still opens Mallory's organization only, cannot
    change the account, and does not see where Ada is signed in.
    """
    ada = await world.person("owner")
    project = await world.project()
    async with World(app) as other:
        mallory = await other.person("owner", "Mallory")
        connection = await connect(mallory, provider)
        who = {"sub": "1", "subject": "1", "email": ada.user.email, "name": "Ada"}
        browser, _ = await sign_in(other, provider, connection, **who)
        account = await me(browser)
        assert account["id"] == str(ada.id)
        assert [o["id"] for o in account["organizations"]] == [str(other.org.id)]
        assert account["account_locked"]
        impostor = Person(ada.user, browser)
        await impostor.get(f"/orgs/{world.org.id}/sso", 404)
        await impostor.get(f"/projects/{project.id}", 404)
        assert await impostor.get("/me/work") == []
        for method, path, body in [
            ("POST", "/me/password", {"new": "a new password"}),
            ("POST", "/me/mfa", {}),
            ("POST", "/me/mfa/enable", {"code": "123456"}),
            ("POST", "/me/mfa/disable", {"code": "123456"}),
            ("GET", "/me/sessions", None),
            ("DELETE", f"/me/sessions/{new_id()}", None),
            ("POST", "/orgs", {"name": "Mine"}),
        ]:
            problem = await impostor.call(method, path, 403, json=body)
            assert problem["code"] == "needs_password_session"
        await impostor.put("/me/clock", {"utc_offset": 60}, expect=204)  # it opens nothing
    assert {o["id"] for o in (await ada.get("/me"))["organizations"]} >= {str(world.org.id)}


async def test_a_password_from_before_does_not_open_what_sso_opened(app, world: World):
    """Given an account that whoever invited an address made for it, before its owner came.

    That password never opens the organization that the owner joins through their provider. Once
    a link reached the address, the new password opens both.
    """
    provider = SamlProvider()
    connection = await connect(await world.person(), provider)
    email, mine = address(), str(world.org.id)
    async with World(app) as other:
        mallory, impostor, grace = await other.person("owner"), other.visitor(), other.visitor()
        path = f"/orgs/{other.org.id}/invitations"
        [made] = await mallory.post(path, {"emails": [email], "role": "viewer"}, 201)
        theirs = {"name": "Grace", "password": "chosen by Mallory"}
        await impostor.post(f"/invitations/{made['link'].rsplit('/', 1)[1]}/accept", theirs)
        who = {"subject": "1", "email": email, "name": "Grace"}
        browser, _ = await sign_in(world, provider, connection, **who)
        assert [o["id"] for o in (await me(browser))["organizations"]] == [mine]

        account = await impostor.get("/me")
        assert [o["id"] for o in account["organizations"]] == [str(other.org.id)]
        [locked] = account["locked_organizations"]
        assert (locked["id"], locked["needs"]) == (mine, "sso")
        assert (await impostor.get(f"/orgs/{mine}/projects", 403))["code"] == "sso_required"
        moved = {"email": address(), "password": theirs["password"]}
        assert (await impostor.post("/me/email", moved, 409))["code"] == "address_not_shown"

        token = (await accounts.reset_link(email)).rsplit("/", 1)[1]
        await grace.post(f"/auth/reset/{token}", {"password": "chosen by Grace"}, 204)
        await impostor.get("/me", 401)
        await grace.post("/auth/login", {"email": email, "password": "chosen by Grace"})
        opened = {o["id"] for o in (await grace.get("/me"))["organizations"]}
        assert opened == {mine, str(other.org.id)}


async def test_subjects_belong_to_one_provider(app, world: World, provider):
    """Given the subject of somebody at another provider, it is a different person."""
    connection = await connect(await world.person(), provider)
    who = {"sub": "same", "subject": "same", "name": "Grace"}
    victim, _ = await sign_in(world, provider, connection, **who, email=address())
    async with World(app) as other:
        theirs = await connect(await other.person(), provider)
        browser, _ = await sign_in(other, provider, theirs, **who, email=address())
        assert (await me(browser))["id"] != (await me(victim))["id"]


async def test_an_address_given_to_somebody_new_is_not_their_account(world: World):
    """Given another subject with a member's address, it is refused until the member is removed."""
    provider = SamlProvider()
    connection = await connect(await world.person(), provider)
    email = address()
    browser, _ = await sign_in(world, provider, connection, subject="1", email=email, name="A")
    new = {"subject": "2", "email": email, "name": "B"}
    assert await refused(world, provider, connection, **new) == "account_conflict"
    async with session() as db:
        user_id = (await me(browser))["id"]
        await db.delete(await db.get(Membership, (world.org.id, user_id)))
        await db.commit()
    _, location = await sign_in(world, provider, connection, **new)
    assert location == "/"


async def test_who_may_not_enter(world: World):
    """Given an address outside the domains, or a disabled account, the provider cannot help."""
    provider = SamlProvider()
    connection = await connect(await world.person(), provider, domains=["@Example.com"])
    assert connection["domains"] == ["example.com"]
    who = {"subject": "1", "name": "Grace"}
    for email in ["grace@evil.com", "grace@sub.example.com", "grace@example.com.evil.com"]:
        code = await refused(world, provider, connection, **who, email=email)
        assert code == "email_not_allowed"
    assert await refused(world, provider, connection, **who, email="grace") == "email_missing"
    async with session() as db:
        query = select(AuditEvent).where(AuditEvent.org_id == world.org.id)
        query = query.where(AuditEvent.action == "sso.sign_in_failed").order_by(AuditEvent.id)
        failed = (await db.scalars(query)).all()
    assert [(e.actor, e.detail["reason"]) for e in failed[2:]] == [
        ("grace@example.com.evil.com", "email_not_allowed"),
        ("Somebody", "email_missing"),
    ]
    assert "outside the allowed domains: example.com" in failed[0].detail["detail"]
    email = address()
    browser, _ = await sign_in(world, provider, connection, **who, email=email)
    async with session() as db:
        await db.execute(update(User).where(User.email == email).values(disabled_at=func.now()))
        await db.commit()
    assert (await browser.get("/api/v1/me")).status_code == 401
    assert await refused(world, provider, connection, **who, email=email) == "account_disabled"


async def test_turning_a_provider_off_ends_its_sessions(world: World, provider):
    """Given a provider that is turned off or deleted, nobody gets in and nobody stays in."""
    owner = await world.person()
    connection = await connect(owner, provider)
    who = {"sub": "1", "subject": "1", "email": address(), "name": "Grace"}
    browser, _ = await sign_in(world, provider, connection, **who)
    waiting = world.client()
    url = await start(waiting, connection)
    body = {"name": "Okta", "config": provider.config()}
    await owner.put(f"/sso/{connection['id']}", body | {"enabled": False})
    assert (await browser.get("/api/v1/me")).status_code == 401
    location = await finish(waiting, connection, provider.approve(url, **who))
    assert one(location)["sso_error"] == "unavailable"
    await owner.put(f"/sso/{connection['id']}", body)
    browser, _ = await sign_in(world, provider, connection, **who)
    await owner.delete(f"/sso/{connection['id']}")
    assert (await browser.get("/api/v1/me")).status_code == 401
    assert one(await start(browser, connection))["sso_error"] == "unavailable"


@pytest.mark.parametrize(
    ("asked", "goes_to"),
    [
        ("/work?project=1", "/work?project=1"),
        ("https://evil.com", "/"),
        ("//evil.com", "/"),
        ("/\\evil.com", "/"),
        ("/\t/evil.com", "/"),
        ("javascript:alert(1)", "/"),
        ("", "/"),
    ],
)
async def test_people_only_land_in_this_app(world: World, asked: str, goes_to: str):
    """Given an address of another site to continue to, people get to the first page instead."""
    provider = SamlProvider()
    connection = await connect(await world.person(), provider)
    who = {"subject": "1", "email": address(), "name": "Grace"}
    _, location = await sign_in(world, provider, connection, asked, **who)
    assert location == goes_to


async def test_only_the_browser_that_started_can_finish(world: World, provider):
    """Given an answer that somebody gets another person to open, they are not signed in with it."""
    connection = await connect(await world.person(), provider)
    who = {"sub": "1", "subject": "1", "email": address(), "name": "Mallory"}
    url = await start(world.client(), connection)
    victim = world.client()
    await start(victim, connection)
    location = await finish(victim, connection, provider.approve(url, **who))
    assert one(location)["sso_error"] == "expired"
    assert (await victim.get("/api/v1/me")).status_code == 401


# --- OpenID Connect ------------------------------------------------------------------------


GRACE = {"sub": "1", "email": "grace@example.com", "name": "Grace"}


@pytest.mark.parametrize(
    ("claims", "code"),
    [
        ({"iss": "https://evil.com"}, "invalid"),
        ({"aud": "another app"}, "invalid"),
        ({"aud": ["openannotate", "another app"]}, "invalid"),
        ({"azp": "another app"}, "invalid"),
        ({"nonce": "of another attempt"}, "invalid"),
        ({"nonce": None}, "invalid"),
        ({"exp": int(time.time()) - 120}, "invalid"),
        ({"exp": None}, "invalid"),
        ({"sub": None}, "invalid"),
        ({"sub": ""}, "invalid"),
        ({"email_verified": False}, "email_unverified"),
        ({"email_verified": "false"}, "email_unverified"),
        ({"email": None}, "email_missing"),
        ({"email": None, "preferred_username": "owner@example.com"}, "email_missing"),
    ],
)
async def test_id_tokens_with_a_wrong_claim_are_refused(world, oidc_provider, claims, code):
    """Given a token that is not for this app, person and moment, nobody is signed in."""
    connection = await connect(await world.person(), oidc_provider)
    oidc_provider.claims = claims
    assert await refused(world, oidc_provider, connection, **GRACE) == code


async def test_id_tokens_with_a_wrong_signature_are_refused(world, oidc_provider):
    """Given a token without a signature, or signed with what anybody can know, it is refused."""
    connection = await connect(await world.person(), oidc_provider)
    public_key = rsa_key("first").public_key()
    published = public_key.public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo)

    def with_public_key_as_secret(claims):
        # PyJWT refuses to sign like this, so it is done by hand.
        header = {"alg": "HS256", "kid": "first"}
        encode = lambda d: jwt.utils.base64url_encode(jwt.api_jws.json.dumps(d).encode())  # noqa: E731
        message = encode(header) + b"." + encode(claims)
        mac = jwt.algorithms.HMACAlgorithm(jwt.algorithms.HMACAlgorithm.SHA256).sign(
            message, published
        )
        return (message + b"." + jwt.utils.base64url_encode(mac)).decode()

    def of_somebody_else(claims):
        return jwt.encode(claims, rsa_key("stranger"), "RS256", headers={"kid": "first"})

    def changed_after_signing(claims):
        header, _, signature = oidc_provider.sign_rs256(claims).split(".")
        body = jwt.encode(claims | {"sub": "2"}, "x" * 32, "HS256").split(".")[1]
        return f"{header}.{body}.{signature}"

    for sign in [
        lambda claims: jwt.encode(claims, None, "none"),
        with_public_key_as_secret,
        of_somebody_else,
        changed_after_signing,
        lambda claims: "not a token",
    ]:
        oidc_provider.sign = sign
        assert await refused(world, oidc_provider, connection, **GRACE) == "invalid"


async def test_state_cannot_be_forged_or_used_twice(world, oidc_provider):
    """Given another state, a changed cookie or an answer that was used, nobody is signed in."""
    connection = await connect(await world.person(), oidc_provider)
    browser = world.client()
    url = await start(browser, connection)
    answer = oidc_provider.approve(url, **GRACE | {"email": address()})
    code, state = one(answer)["code"], one(answer)["state"]
    path = urlsplit(connection["callback_url"]).path
    wrong = await browser.get(path, params={"code": code, "state": "x"})
    assert one(wrong.headers["location"])["sso_error"] == "expired"
    name, value = next(iter(browser.cookies.items()))
    forger = world.client()
    forger.cookies.set(name, "e30=" + value[value.index(".") :])
    forged = await forger.get(path, params={"code": code, "state": state})
    assert one(forged.headers["location"])["sso_error"] == "expired"
    assert await finish(browser, connection, answer) == "/"
    assert one(await finish(browser, connection, answer))["sso_error"] == "expired"


async def test_new_keys_are_picked_up(world, oidc_provider, monkeypatch):
    """Given a provider that changed its key, its tokens work at once, without asking each time."""
    connection = await connect(await world.person(), oidc_provider)
    who = GRACE | {"email": address()}
    await sign_in(world, oidc_provider, connection, **who)
    await sign_in(world, oidc_provider, connection, **who)
    assert oidc_provider.keys_read == 1  # when the provider was saved
    oidc_provider.key_id = "second"
    assert await refused(world, oidc_provider, connection, **who) == "invalid"
    assert oidc_provider.keys_read == 1  # read moments ago, so a flood of tokens changes nothing
    monkeypatch.setattr(oidc, "_KEEP_WITHOUT_KEY", 0)
    _, location = await sign_in(world, oidc_provider, connection, **who)
    assert (location, oidc_provider.keys_read) == ("/", 2)


async def test_userinfo_fills_what_the_token_lacks(world, oidc_provider):
    """Given a token without a profile, as from Okta, the rest is asked for."""
    connection = await connect(await world.person(), oidc_provider)
    email = address()
    oidc_provider.userinfo = {"email": email, "name": "Grace Hopper", "email_verified": True}
    browser, _ = await sign_in(world, oidc_provider, connection, sub="1")
    assert (await me(browser))["name"] == "Grace Hopper"
    oidc_provider.userinfo["sub"] = "2"
    assert await refused(world, oidc_provider, connection, sub="1") == "invalid"


async def test_provider_errors_are_explained(world, oidc_provider, caplog):
    """Given a provider that says no, the page gets a code and the log the reason."""
    owner = await world.person()
    connection = await connect(owner, oidc_provider)
    browser = world.client()
    state = one(await start(browser, connection))["state"]
    path = urlsplit(connection["callback_url"]).path
    query = {"state": state, "error": "access_denied", "error_description": "Not assigned"}
    with caplog.at_level(logging.WARNING):
        denied = await browser.get(path, params=query)
    assert denied.headers["location"] == "/sign-in?sso_error=denied"
    assert "Not assigned" in caplog.text
    config = oidc_provider.config(client_secret="wrong")
    await owner.put(f"/sso/{connection['id']}", {"name": "Okta", "config": config})
    assert await refused(world, oidc_provider, connection, **GRACE) == "misconfigured"


async def test_google_and_entra_accounts_of_strangers(monkeypatch):
    """Given providers that anybody can have an account with, only the company's own count."""
    claims = {"sub": "1", "email": "eve@acme.com", "email_verified": True, "name": "Eve"}
    provider = SimpleNamespace(issuer=oidc.GOOGLE, userinfo_endpoint=None)

    async def answer(*_):
        return claims

    for step in ["_provider", "_exchange", "_verified_claims"]:
        monkeypatch.setattr(oidc, step, answer)

    async def same_provider(_):
        return provider

    monkeypatch.setattr(oidc, "_provider", same_provider)
    app = oidc.App(oidc.GOOGLE, "id", None, "http://test")
    # A personal Google account can have a company's address. Only hd shows that it is managed.
    with pytest.raises(oidc.Refused, match="Google Workspace None"):
        await oidc.finish(app, oidc.new_attempt(), "code", ["acme.com"])
    claims["hd"] = "acme.com"
    assert (await oidc.finish(app, oidc.new_attempt(), "code", ["acme.com"])).subject == "1"
    del claims["email"], claims["email_verified"]
    claims["preferred_username"] = "eve@acme.com"
    provider.issuer = "https://login.microsoftonline.com/1234/v2.0"
    assert (await oidc.finish(app, oidc.new_attempt(), "code", [])).email == "eve@acme.com"


async def test_issuers_are_checked_when_saved(world, oidc_provider):
    """Given an issuer that cannot work or is not safe, the answer says what to enter instead."""
    owner = await world.person()
    path = f"/orgs/{world.org.id}/sso"

    async def problem(**config):
        body = {"name": "Okta", "config": oidc_provider.config(**config)}
        return (await owner.post(path, body, 422))["message"]

    everybody = "https://login.microsoftonline.com/common/v2.0"
    assert "<tenant ID>" in await problem(issuer=everybody)
    assert "not a discovery document" in await problem(issuer=oidc_provider.issuer + "/login")
    assert "cannot be reached" in await problem(issuer="http://localhost:1")
    assert "https://" in await problem(issuer="http://93.184.215.14")
    assert "cannot be reached" in await problem(issuer="http://169.254.169.254")
    oidc_provider.discovery = {"issuer": "http://localhost/other"}
    assert "calls itself http://localhost/other" in await problem()
    oidc_provider.discovery = {"token_endpoint": None}
    assert "token_endpoint" in await problem()
    oidc_provider.discovery = {"authorization_endpoint": "javascript:alert(1)"}
    assert "not an https address" in await problem()
    oidc_provider.discovery = {}
    oidc_provider.public_jwk = lambda: {"kty": "oct", "k": "c2VjcmV0"}
    assert "RS256" in await problem()
    del oidc_provider.public_jwk
    pasted = oidc_provider.issuer + "/.well-known/openid-configuration"
    body = {"name": "Okta", "config": oidc_provider.config(issuer=pasted)}
    assert (await owner.post(path, body, 201))["config"]["issuer"] == oidc_provider.issuer


# --- SAML ----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("changes", "code"),
    [
        ({"issuer": "https://evil.com"}, "invalid"),
        ({"audience": "https://another.app"}, "invalid"),
        ({"recipient": "https://another.app/acs"}, "invalid"),
        ({"destination": "https://another.app/acs"}, "invalid"),
        ({"request_id": "_another"}, "invalid"),
        ({"start": stamp(3600), "end": stamp(7200)}, "invalid"),
        ({"end": stamp(-120)}, "expired"),
        ({"end": ""}, "invalid"),
        ({"status": "urn:oasis:names:tc:SAML:2.0:status:Responder"}, "denied"),
        (
            {"name_format": "urn:oasis:names:tc:SAML:2.0:nameid-format:transient"},
            "misconfigured",
        ),
    ],
)
@pytest.mark.parametrize("signs", ["assertion", "response"])
async def test_wrong_assertions_are_refused(world: World, changes, code, signs):
    """Given a signed answer that is not for this app, request and moment, it is refused."""
    provider = SamlProvider(signs=signs)
    connection = await connect(await world.person(), provider)
    provider.changes = changes
    who = {"subject": "1", "email": address(), "name": "Grace"}
    assert await refused(world, provider, connection, **who) == code


async def test_clocks_may_differ_a_little(world: World):
    """Given a provider whose clock is half a minute off either way, people get in."""
    provider = SamlProvider()
    connection = await connect(await world.person(), provider)
    who = {"subject": "1", "email": address(), "name": "Grace"}
    for changes in [{"start": stamp(30)}, {"end": stamp(-30)}]:
        provider.changes = changes
        assert (await sign_in(world, provider, connection, **who))[1] == "/"


async def test_signatures_that_do_not_count(world: World, monkeypatch, caplog):
    """Given no signature, a stranger's, or one with SHA-1, the answer is refused."""
    provider = SamlProvider()
    connection = await connect(await world.person(), provider)
    who = {"subject": "1", "email": address(), "name": "Grace"}

    async def outcome(change) -> str:
        browser = world.client()
        url = await start(browser, connection)
        form = provider.respond(url, change(provider.assertion(url, **who)))
        return await finish(browser, connection, form)

    def without_value(assertion):
        signed = provider.sign(assertion)
        signed.find(".//{*}SignatureValue").text = None
        return signed

    # The library refuses to sign with SHA-1, too.
    monkeypatch.setattr("signxml.signer._check_signing_algorithms", lambda *_: None)

    def changed_after_signing(assertion):
        signed = provider.sign(assertion)
        signed.find(".//{*}NameID").text = "2"
        return signed

    assert await outcome(provider.sign) == "/"
    for change, reason in [
        (lambda a: a, "neither the response nor its assertion is signed"),
        # It carries its own certificate, which proves nothing.
        (SamlProvider("stranger").sign, "InvalidSignature"),
        (lambda a: provider.sign(a, signature_algorithm="rsa-sha1"), "RSA_SHA1"),
        (lambda a: provider.sign(a, digest_algorithm="sha1"), "SHA1"),
        (changed_after_signing, "InvalidDigest"),
        (without_value, "TypeError"),
    ]:
        caplog.clear()
        assert one(await outcome(change))["sso_error"] == "invalid"
        assert reason in caplog.text


async def test_moving_a_signed_assertion_gains_nothing(world: World):
    """Given a real assertion of Mallory's and a forged one about Ada, nobody becomes Ada.

    These are the known ways to wrap a signature: the signed element moves to where only the
    signature check looks, and a forged one takes the place where the app looks.
    """
    provider = SamlProvider()
    ada = await world.person("owner")
    connection = await connect(ada, provider)
    mallory = {"subject": "mallory", "email": address("mallory"), "name": "Mallory"}

    def before(root, signed, forged):
        root.extend([forged, signed])

    def after(root, signed, forged):
        root.extend([signed, forged])

    def same_id(root, signed, forged):
        forged.set("ID", signed.get("ID"))
        root.extend([forged, signed])

    def inside_forged(root, signed, forged):
        forged.append(signed)
        root.append(forged)

    def signature_moved_to_forged(root, signed, forged):
        signature = signed.find("{*}Signature")
        forged.append(signature)
        etree.SubElement(signature, "{http://www.w3.org/2000/09/xmldsig#}Object").append(signed)
        root.append(forged)

    def in_extensions(root, signed, forged):
        extensions = etree.Element("{urn:oasis:names:tc:SAML:2.0:protocol}Extensions")
        root.insert(1, extensions)
        extensions.append(signed)
        forged.append(etree.fromstring(etree.tostring(signed.find("{*}Signature"))))
        root.append(forged)

    def comment_in_address(root, signed, forged):
        root.append(signed)
        email = signed.find(".//{*}AttributeValue")
        email.text = ada.user.email
        email.append(etree.Comment("x"))

    for wrap in [
        before,
        after,
        same_id,
        inside_forged,
        signature_moved_to_forged,
        in_extensions,
        comment_in_address,
    ]:
        browser = world.client()
        url = await start(browser, connection)
        signed = provider.sign(provider.assertion(url, **mallory))
        forged = provider.assertion(url, subject="ada", email=ada.user.email, name="Ada")
        root = etree.fromstring(base64.b64decode(provider.respond(url)["SAMLResponse"]))
        wrap(root, signed, forged)
        location = await finish(browser, connection, provider.form(url, root))
        if location == "/":
            assert (await me(browser))["email"] == mallory["email"], wrap.__name__
        else:
            assert one(location)["sso_error"] == "invalid", wrap.__name__
    async with session() as db:
        linked = select(ExternalIdentity).where(ExternalIdentity.user_id == ada.id)
        assert (await db.scalars(linked)).all() == []


async def test_text_is_read_whole(world: World):
    """Given a signed address with a node in its middle, what follows the node still counts.

    `owner@example.com<?x?>.evil.com` is an address at evil.com, however an XML library splits it.
    """
    provider = SamlProvider()
    connection = await connect(await world.person(), provider, domains=["example.com"])
    who = {"subject": "1", "email": "owner@example.com<?x?>.evil.com", "name": "Eve"}
    assert await refused(world, provider, connection, **who) == "email_not_allowed"


async def test_an_assertion_works_once(world: World):
    """Given an answer that was used, the browser that used it cannot use it again."""
    provider = SamlProvider()
    connection = await connect(await world.person(), provider)
    browser = world.client()
    form = provider.approve(
        await start(browser, connection), subject="1", email=address(), name="Grace"
    )
    path = urlsplit(connection["callback_url"]).path
    first = await browser.post(path, data=form)
    assert "/complete?" in first.headers["location"]
    again = await browser.post(path, data=form)
    assert again.headers["location"] == "/sign-in?sso_error=expired"


async def test_documents_that_attack_the_parser(world: World):
    """Given entities, another encoding or no XML at all, the answer is refused unread."""
    provider = SamlProvider()
    connection = await connect(await world.person(), provider)
    browser = world.client()
    relay_state = one(await start(browser, connection))["RelayState"]
    laughs = '<!DOCTYPE r [<!ENTITY a "ha"><!ENTITY b "&a;&a;">]><r>&b;</r>'
    outside = '<!DOCTYPE r [<!ENTITY f SYSTEM "file:///etc/passwd">]><r>&f;</r>'
    for document in [laughs, outside, "<r>", "", "<r/>"]:
        for encoded in [document.encode(), document.encode("utf-16")]:
            form = {
                "SAMLResponse": base64.b64encode(encoded).decode() or "=",
                "RelayState": relay_state,
            }
            assert one(await finish(browser, connection, form))["sso_error"] == "invalid"


async def test_a_tile_at_the_provider_starts_here(world: World):
    """Given an answer nobody asked for, the browser is sent to ask, and nobody is signed in yet."""
    provider = SamlProvider()
    connection = await connect(await world.person(), provider)
    url = await start(world.client(), connection)
    form = provider.approve(url, subject="1", email=address(), name="Grace")
    root = etree.fromstring(base64.b64decode(form["SAMLResponse"]))
    del root.attrib["InResponseTo"]
    unasked = {"SAMLResponse": base64.b64encode(etree.tostring(root)).decode()}
    assert await finish(world.client(), connection, unasked) == connection["start_url"]


async def test_metadata_and_requests(world: World):
    """Given a SAML provider, it gets our addresses, also before its own are filled in."""
    owner = await world.person()
    path = f"/orgs/{world.org.id}/sso"
    draft = {"name": "Entra", "config": {"protocol": "saml"}}
    assert (await owner.post(path, draft, 422))["code"] == "incomplete"
    connection = await owner.post(path, draft | {"enabled": False}, 201)
    response = await world.client().get(connection["metadata_url"])
    root = etree.fromstring(response.content)
    assert root.get("entityID") == connection["metadata_url"]
    service = root.find(".//{*}AssertionConsumerService")
    assert service.get("Location") == connection["callback_url"]
    provider = SamlProvider()
    await owner.put(f"/sso/{connection['id']}", {"name": "Entra", "config": provider.config()})
    url = await start(world.client(), connection)
    assert url.startswith("https://idp.example.com/sign-in?tenant=1&SAMLRequest=")
    assert len(one(url)["RelayState"]) <= 80


async def test_certificates_are_checked_when_saved(world: World):
    """Given something that is not a usable certificate, the answer says what is wrong."""
    owner = await world.person()

    async def saved(certificate_text: str, expect: int = 422) -> dict:
        config = SamlProvider().config(certificate=certificate_text)
        body = {"name": "Okta", "config": config}
        return await owner.post(f"/orgs/{world.org.id}/sso", body, expect)

    assert "not a certificate" in (await saved("hello"))["message"]
    assert "private key" in (await saved("-----BEGIN PRIVATE KEY-----"))["message"]
    assert "expired" in (await saved(pem(certificate("idp", days=-1))))["message"]
    bare = "\n".join(pem(certificate()).splitlines()[1:-1])
    assert (await saved(bare, 201))["config"]["certificate"] == pem(certificate()).strip()


async def test_changing_and_expired_certificates(world: World):
    """Given two certificates, both work; and one that expired since it was saved still does."""
    owner, provider = await world.person(), SamlProvider("new")
    both = pem(certificate("idp")) + pem(certificate("new"))
    connection = await connect(owner, provider, config=provider.config(certificate=both))
    who = {"subject": "1", "email": address(), "name": "Grace"}
    assert (await sign_in(world, provider, connection, **who))[1] == "/"
    async with session() as db:
        expired = provider.config(certificate=pem(certificate("new", days=-1)))
        await db.execute(
            update(SsoConnection)
            .where(SsoConnection.id == connection["id"])
            .values(config={k: expired[k] for k in ("entity_id", "sso_url", "certificate")})
        )
        await db.commit()
    assert (await sign_in(world, provider, connection, **who))[1] == "/"


# --- Finding the provider ------------------------------------------------------------------


async def test_find_sso_tells_nothing_about_people(app, world: World):
    """Given a domain, everybody at it gets the same answer, and the first to list it keeps it."""
    domain = f"{secrets.token_hex(6)}.com"
    owner = await world.person()
    first = await connect(owner, SamlProvider(), domains=[domain])
    await world.add(User(email=f"known@{domain}", name="Known"))
    client = world.client()

    async def found(email: str):
        response = await client.get("/api/v1/auth/sso", params={"email": email})
        return response.status_code, response.json()

    assert await found(f"known@{domain}") == (200, {"url": first["start_url"]})
    assert await found(f"unknown@{domain.upper()}") == (200, {"url": first["start_url"]})
    assert (await found(f"known@other-{domain}"))[1]["code"] == "no_sso"
    async with World(app) as other:
        later = await connect(await other.person(), SamlProvider(), domains=[domain, "x.com"])
        assert later["domains_taken"][0] == domain
        assert (await found(f"known@{domain}"))[1]["url"] == first["start_url"]
        await owner.delete(f"/sso/{first['id']}")
        assert (await found(f"known@{domain}"))[1]["url"] == later["start_url"]


async def test_find_sso_is_limited(world: World):
    """Given too many questions from one address, the next one has to wait."""
    client = world.client()
    asked = {"params": {"email": "a@example.com"}}
    await client.get("/api/v1/auth/sso", **asked)
    async with session() as db:
        await db.execute(
            update(RateLimit).where(RateLimit.key.startswith("sso:")).values(count=300)
        )
        await db.commit()
    try:
        assert (await client.get("/api/v1/auth/sso", **asked)).status_code == 429
        connection = await connect(await world.person(), SamlProvider())
        assert one(await start(client, connection))["sso_error"] == "too_many_attempts"
    finally:
        async with session() as db:
            await db.execute(
                update(RateLimit).where(RateLimit.key.startswith("sso:")).values(count=0)
            )
            await db.commit()


# --- Settings ------------------------------------------------------------------------------


async def test_settings_and_secrets(world, oidc_provider):
    """Given a saved provider, its secret stays hidden and goes to nobody else."""
    owner = await world.person()
    connection = await connect(owner, oidc_provider)
    assert connection["config"]["client_secret"] is None
    assert connection["has_secret"]
    listed = await owner.get(f"/orgs/{world.org.id}/sso")
    assert listed == [connection]
    path, body = f"/sso/{connection['id']}", {"name": "Okta 2", "default_role": "viewer"}
    async with OidcProvider() as elsewhere:
        stolen = body | {"config": elsewhere.config(client_secret=None)}
        assert (await owner.put(path, stolen, 422))["code"] == "secret_needed"
    kept = body | {"config": oidc_provider.config(client_secret=None)}
    changed = await owner.put(path, kept)
    assert (changed["name"], changed["has_secret"]) == ("Okta 2", True)
    browser, _ = await sign_in(world, oidc_provider, connection, **GRACE | {"email": address()})
    assert (await me(browser))["organizations"][0]["role"] == "viewer"
    async with session() as db:
        row = await db.get(SsoConnection, connection["id"])
        assert b"s3cret" not in row.secret
        events = await db.execute(
            select(AuditEvent.action, AuditEvent.detail)
            .where(AuditEvent.org_id == world.org.id, AuditEvent.actor_id == owner.id)
            .order_by(AuditEvent.id)
        )
        events = events.all()
    assert [e.action for e in events] == ["sso.created", "sso.updated"]
    assert "s3cret" not in str(events)


async def test_another_provider_starts_over(world, oidc_provider):
    """Given a connection that moves to another provider, old subjects mean nothing there."""
    owner = await world.person()
    connection = await connect(owner, oidc_provider)
    who = GRACE | {"email": address()}
    before, _ = await sign_in(world, oidc_provider, connection, **who)
    victim = (await me(before))["id"]
    async with OidcProvider() as moved:
        body = {"name": "New", "config": moved.config()}
        await owner.put(f"/sso/{connection['id']}", body)
        assert (await before.get("/api/v1/me")).status_code == 401
        other, _ = await sign_in(world, moved, connection, **GRACE | {"email": address()})
        assert (await me(other))["id"] != victim


async def test_only_owners_choose_who_vouches(world: World):
    """Given an administrator, they cannot add a provider that would call them an owner."""
    admin, owner = await world.person("admin"), await world.person("owner")
    path, body = f"/orgs/{world.org.id}/sso", {"name": "Mine", "config": SamlProvider().config()}
    assert await admin.get(path) == []
    await admin.post(path, body, 403)
    problem = await owner.post(path, body | {"default_role": "owner"}, 422)
    assert problem["code"] == "role_too_powerful"
    assert (await owner.post(path, body | {"default_role": "x"}, 422))["code"] == "unknown_role"
    assert "domain" in (await owner.post(path, body | {"domains": ["a b"]}, 422))["message"]


async def test_requiring_sso(world: World):
    """Given an organization that requires SSO, passwords open it for its owners only."""
    owner, member = await world.person("owner"), await world.person("manager")
    provider, policy = SamlProvider(), f"/orgs/{world.org.id}/sign-in-policy"
    assert (await owner.patch(policy, {"sso_required": True}, 409))["code"] == "no_provider"
    connection = await connect(owner, provider)
    untested = await owner.patch(policy, {"sso_required": True}, 409)
    assert untested["code"] == "provider_untested"
    assert untested["message"].startswith("Test the provider first: open Okta and press Test")
    grace = {"subject": "2", "email": address(), "name": "Grace"}
    assert (await tried(owner, provider, connection, **grace))["worked"]
    assert (await owner.patch(policy, {"sso_required": True}, 409))["code"] == "no_owner_password"
    async with session() as db:
        (await db.get(User, owner.id)).password_hash = hash_password("correct horse")
        await db.commit()
    await owner.patch(policy, {"sso_required": True})
    assert (await owner.get(policy))["sso_required"] is True
    invitations = f"/orgs/{world.org.id}/invitations"
    for role, url in {"viewer": connection["start_url"], "owner": None}.items():
        body = {"emails": [address()], "role": role}
        [made] = await owner.post(invitations, body, 201)
        preview = await world.visitor().get(f"/invitations/{made['link'].rsplit('/', 1)[1]}")
        assert preview["sign_in_url"] == url

    problem = await member.get(f"/orgs/{world.org.id}/sso", 403)
    assert problem["code"] == "sso_required"
    account = await member.get("/me")
    assert account["organizations"] == []
    assert account["locked_organizations"] == [
        {
            "id": str(world.org.id),
            "name": world.org.name,
            "needs": "sso",
            "sign_in_url": connection["start_url"],
        }
    ]
    assert len((await owner.get("/me"))["organizations"]) == 1
    who = {"subject": "1", "email": member.user.email, "name": "Ada"}
    browser, _ = await sign_in(world, provider, connection, **who)
    assert (await me(browser))["organizations"][0]["role"] == "manager"

    off = {"name": "Okta", "config": provider.config(), "enabled": False}
    assert (await owner.put(f"/sso/{connection['id']}", off, 409))["code"] == "sso_required"
    await owner.delete(f"/sso/{connection['id']}", 409)
    await owner.patch(policy, {"sso_required": False})
    assert len((await member.get("/me"))["organizations"]) == 1
    await owner.delete(f"/sso/{connection['id']}")


async def test_other_settings_ask_for_a_new_test(world: World, provider):
    """Given a provider that let somebody in, it counts as tested until what it needs changes."""
    owner = await world.person()
    path = f"/orgs/{world.org.id}/sso"
    connection = await connect(owner, provider)
    who = {"sub": "1", "subject": "1", "email": address(), "name": "Grace"}

    async def is_tested() -> bool:
        return (await owner.get(path))[0]["tested_at"] is not None

    assert connection["tested_at"] is None
    assert not (await tried(owner, provider, connection, **who | {"email": ""}))["worked"]
    assert not await is_tested(), "a test that failed is none"
    await sign_in(world, provider, connection, **who)
    assert await is_tested()

    same = {"name": "Okta", "config": provider.config()}
    if provider.config()["protocol"] == "oidc":
        same["config"] |= {"client_secret": None}
        other = same["config"] | {"client_secret": "another"}
    else:
        other = same["config"] | {"sso_url": "https://idp.example.com/moved"}
    await owner.put(f"/sso/{connection['id']}", same | {"name": "New name"})
    assert await is_tested()
    await owner.put(f"/sso/{connection['id']}", same | {"config": other})
    assert not await is_tested()


async def test_the_last_tested_provider_stays_on(world: World, provider):
    """Given single sign-on that is required, one that nobody has tried does not replace another."""
    owner = await world.person(password="correct horse battery")
    policy = f"/orgs/{world.org.id}/sign-in-policy"
    first = await connect(owner, provider)
    replacing = SamlProvider()
    second = await connect(owner, replacing, name="New")
    who = {"sub": "1", "subject": "1", "email": address(), "name": "Grace"}
    await tried(owner, provider, first, **who)
    await owner.patch(policy, {"sso_required": True})
    await owner.delete(f"/sso/{first['id']}", 409)
    assert (await tried(owner, replacing, second, **who))["worked"]
    await owner.delete(f"/sso/{first['id']}")


async def test_a_change_during_a_sign_in_counts_as_untested(world: World):
    """Given a SAML provider whose address changes while somebody signs in, their answer to the
    old address neither lets them in nor shows that the new one works."""
    owner, provider = await world.person(), SamlProvider()
    connection = await connect(owner, provider)
    browser = world.client()
    url = await start(browser, connection)
    moved = provider.config() | {"sso_url": "https://idp.example.com/moved"}
    await owner.put(f"/sso/{connection['id']}", {"name": "Okta", "config": moved})
    answer = provider.approve(url, subject="1", email=address(), name="Grace")
    assert one(await finish(browser, connection, answer))["sso_error"] == "invalid"
    assert (await owner.get(f"/orgs/{world.org.id}/sso"))[0]["tested_at"] is None


async def test_deleting_a_provider_never_widens_a_session(world: World):
    """Given a session of a provider, it goes with the provider and never counts as a password."""
    member = await world.person("manager")
    row = await world.add(SsoConnection(org_id=world.org.id, name="s", protocol="saml", config={}))
    async with session() as db:
        await db.execute(
            update(Session).where(Session.user_id == member.id).values(sso_connection_id=row.id)
        )
        await db.commit()
        await db.delete(await db.get(SsoConnection, row.id))
        await db.commit()
    await member.get("/me", 401)


# --- Trying a provider before people depend on it --------------------------------------------


async def tried(owner: Person, provider, connection: dict, **person) -> dict:
    """Sign in once as a test in the owner's browser, and return what the settings page shows."""
    begun = await owner.post(f"/sso/{connection['id']}/test")
    to_provider = await owner.client.get(begun["url"])
    location = await finish(
        owner.client, connection, provider.approve(to_provider.headers["location"], **person)
    )
    assert location.startswith(f"/settings/sign-in/{connection['id']}?result="), location
    return await owner.get(f"/sso/{connection['id']}/test", params=one(location))


async def test_a_provider_is_tried_while_it_is_off(world: World, provider):
    """Given a provider that is off, a test says what would happen, and lets nobody in."""
    owner = await world.person()
    connection = await connect(owner, provider, enabled=False, default_role="reviewer")
    who = {"sub": "1", "subject": "1", "email": address(), "name": "Grace"}
    result = await tried(owner, provider, connection, **who)
    assert result["worked"] and result["is_new"]
    assert (result["email"], result["role"]) == (who["email"], "reviewer")
    assert (await me(owner.client))["id"] == str(owner.id)
    async with session() as db:
        assert not await db.scalar(select(User).where(User.email == who["email"]))
        assert not await db.scalar(
            select(ExternalIdentity).where(ExternalIdentity.connection_id == uid(connection["id"]))
        )
    known = await tried(owner, provider, connection, **who | {"email": owner.user.email})
    assert known["worked"] and not known["is_new"] and known["role"] == "owner"
    # Nothing but a ticket from the settings makes an attempt a test.
    assert one(await start(owner.client, connection))["sso_error"] == "unavailable"


async def test_a_failed_test_says_why(world: World, provider):
    """Given a person outside the domains, the test names the reason and the detail."""
    owner = await world.person()
    connection = await connect(owner, provider, enabled=False, domains=["acme.com"])
    who = {"sub": "1", "subject": "1", "email": "x@evil.com", "name": "X"}
    result = await tried(owner, provider, connection, **who)
    assert not result["worked"] and result["problem"] == "email_not_allowed"
    assert "x@evil.com" in result["detail"]
    admin = await world.person("admin")
    await admin.post(f"/sso/{connection['id']}/test", expect=403)
    await owner.get(f"/sso/{connection['id']}/test", 410, params={"result": "made.up"})


async def test_openid_connect_is_set_up_in_two_rounds(world: World, oidc_provider):
    """Given nothing but a name, our address is known, and the rest is filled in later."""
    owner = await world.person()
    draft = {"name": "Okta", "config": {"protocol": "oidc"}, "enabled": False}
    path = f"/orgs/{world.org.id}/sso"
    assert (await owner.post(path, draft | {"enabled": True}, 422))["code"] == "incomplete"
    connection = await owner.post(path, draft, 201)
    assert connection["callback_url"].endswith(f"{connection['id']}/callback")
    assert (await owner.post(f"/sso/{connection['id']}/test", expect=422))["code"] == "incomplete"
    full = draft | {"config": oidc_provider.config()}
    connection = await owner.put(f"/sso/{connection['id']}", full)
    who = {"sub": "1", "email": address(), "name": "Grace"}
    assert (await tried(owner, oidc_provider, connection, **who))["worked"]


METADATA = """<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp/x">
 <md:IDPSSODescriptor WantAuthnRequestsSigned="true"
   protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
  <md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
   <ds:X509Data><ds:X509Certificate>{old}</ds:X509Certificate></ds:X509Data>
   <ds:X509Data><ds:X509Certificate>{new}</ds:X509Certificate></ds:X509Data>
  </ds:KeyInfo></md:KeyDescriptor>
  <md:SingleSignOnService Location="https://idp/post"
    Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"/>
  <md:SingleSignOnService Location="https://idp/redirect?a=1&amp;b=2"
    Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"/>
 </md:IDPSSODescriptor>
</md:EntityDescriptor>"""


async def test_the_metadata_of_a_provider_fills_in_the_settings(world: World):
    """Given metadata with an old and a new certificate, everything needed is read from it."""
    owner = await world.person()
    path = f"/orgs/{world.org.id}/sso/metadata"

    def body_of(cert) -> str:
        return "".join(pem(cert).splitlines()[1:-1])

    old, new = certificate("old", days=-1), certificate("idp")
    document = METADATA.format(old=body_of(old), new=body_of(new))
    found = await owner.post(path, {"document": document})
    assert found["entity_id"] == "https://idp/x"
    assert found["sso_url"] == "https://idp/redirect?a=1&b=2"
    assert found["certificate"] == (pem(old) + pem(new)).strip()
    connection = await connect(owner, SamlProvider())
    ours = (await owner.client.get(connection["metadata_url"])).text
    for wrong, reason in {
        ours: "describes an app",
        "<html></html>": "not SAML metadata",
        document.replace("<md:Entity", "<!DOCTYPE x><md:Entity", 1): "not SAML metadata",
        document.replace("HTTP-Redirect", "SOAP"): "HTTP-Redirect",
    }.items():
        assert reason in (await owner.post(path, {"document": wrong}, 422))["message"]
    unreachable = await owner.post(path, {"url": "http://127.0.0.1:1/metadata"}, 422)
    assert "Upload the file instead" in unreachable["message"]
