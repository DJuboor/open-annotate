"""Signing in, two-step sign-in, passwords and sessions."""

import asyncio
import base64
import os
import re
import statistics
import time
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import func, select, update

from openannotate_server import accounts, cli
from openannotate_server.config import reload
from openannotate_server.db import _factory, engine, session
from openannotate_server.models import (
    AuditEvent,
    Base,
    Membership,
    Organization,
    RateLimit,
    Session,
    User,
)
from openannotate_server.security import _totp
from tests.conftest import _create_database, _drop_database
from tests.smtp import MailServer
from tests.world import Person, Visitor, World

PASSWORD = "correct horse battery"
SETUP = {
    "name": "Ada",
    "email": "Ada@Lab.local",
    "password": PASSWORD,
    "organization": "Vision Lab",
}


async def _use_database(url: str) -> None:
    await engine().dispose()
    os.environ["DATABASE_URL"] = url
    reload()
    engine.cache_clear()
    _factory.cache_clear()


@pytest.fixture
async def new_installation(database, server_url):
    """A database in which nobody has an account."""
    name = f"oa_new_{os.getpid()}"
    await _create_database(server_url, name)
    await _use_database(re.sub(r"/[^/?]+(\?|$)", rf"/{name}\1", database, count=1))
    async with engine().begin() as connection:
        await connection.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS vector")
        await connection.run_sync(Base.metadata.create_all)
    yield
    await _use_database(database)
    await _drop_database(server_url, name)


async def _sign_in(visitor: Visitor, email: str, password: str = PASSWORD, expect=200):
    body = {"email": email, "password": password}
    return await visitor.post("/auth/login", body, expect=expect)


async def _actions(world: World) -> list[str]:
    async with session() as db:
        query = select(AuditEvent.action).where(AuditEvent.org_id == world.org.id)
        return list(await db.scalars(query.order_by(AuditEvent.id)))


def _code(secret: bytes, later: int = 0) -> str:
    """Return the code an authenticator shows now, or shows some half minutes later.

    Just before a half minute ends it waits, or the server would check the code in the next one.
    """
    if (left := 30 - time.time() % 30) < 2:
        time.sleep(left)
    return _totp(secret, int(time.time() // 30) + later)


async def _turn_on_mfa(person: Person) -> tuple[bytes, list[str]]:
    started = await person.post("/me/mfa")
    secret = base64.b32decode(started["secret"])
    assert started["secret"] in started["uri"]
    codes = await person.post("/me/mfa/enable", {"code": _code(secret, -1)})
    return secret, codes["codes"]


# --- The first account -------------------------------------------------------------------


async def test_setup_works_once_when_requests_race(new_installation, app):
    """Given a new installation, of several setups at once one wins and is signed in as owner."""
    world = World(app)
    browsers = [world.visitor() for _ in range(5)]
    assert (await browsers[0].get("/auth/status"))["needs_setup"] is True
    answers = await asyncio.gather(
        *(
            b.client.post("/api/v1/auth/setup", json=SETUP | {"email": f"a{i}@lab.local"})
            for i, b in enumerate(browsers)
        )
    )
    assert sorted(a.status_code for a in answers) == [201, 409, 409, 409, 409]
    winner = browsers[[a.status_code for a in answers].index(201)]
    me = await winner.get("/me")
    assert me["organizations"][0]["role"] == "owner"
    assert me["organizations"][0]["slug"] == "vision-lab"
    status = await winner.get("/auth/status")
    assert status["needs_setup"] is False and status["sso"] is False and status["mail"] is False
    async with session() as db:
        assert await db.scalar(select(func.count()).select_from(Organization)) == 1
        assert await db.scalar(select(func.count()).select_from(User)) == 1


async def test_what_is_wrong_with_a_form_is_said_in_words(world: World):
    """Given bad input, each field has a message for the person who typed it."""
    body = {"name": " ", "email": "ada", "password": "short", "organization": "x" * 201}
    answer = await world.visitor().post("/auth/setup", body, expect=422)
    assert {f["path"]: f["message"] for f in answer["fields"]} == {
        "name": "This cannot be empty",
        "email": "This is not a complete email address",
        "password": "Use at least 10 characters",
        "organization": "Use at most 200 characters",
    }


async def test_settings_create_the_first_account(new_installation, app, monkeypatch):
    """Given OA_ADMIN_EMAIL and OA_ADMIN_PASSWORD, starting up makes that account, once."""
    monkeypatch.setenv("OA_ADMIN_EMAIL", "Root@Lab.local")
    monkeypatch.setenv("OA_ADMIN_PASSWORD", "short")
    reload()
    with pytest.raises(accounts.Refused, match="at least 10 characters"):
        await accounts.add_admin_from_settings()
    monkeypatch.setenv("OA_ADMIN_PASSWORD", PASSWORD)
    reload()
    await asyncio.gather(*(accounts.add_admin_from_settings() for _ in range(3)))
    monkeypatch.setenv("OA_ADMIN_EMAIL", "someone-else@lab.local")
    reload()
    await accounts.add_admin_from_settings()
    async with session() as db:
        assert list(await db.scalars(select(User.email))) == ["root@lab.local"]
    visitor = World(app).visitor()
    await _sign_in(visitor, "root@lab.local")
    assert (await visitor.get("/me"))["organizations"][0]["role"] == "owner"


# --- Passwords ---------------------------------------------------------------------------


async def test_signing_in_and_out(world: World):
    """Given an account, its password signs in whatever the case of the address, until sign-out."""
    ada = await world.person("manager", password=PASSWORD)
    browser = world.visitor()
    assert await _sign_in(browser, ada.user.email.upper()) == {"mfa_required": False}
    me = await browser.get("/me")
    assert me["email"] == ada.user.email and me["has_password"] is True
    assert "project.create" in me["organizations"][0]["permissions"]
    assert "org.manage" not in me["organizations"][0]["permissions"]
    cookie = browser.client.cookies["oa_session"]
    await browser.post("/auth/logout", expect=204)
    assert "oa_session" not in browser.client.cookies
    browser.client.cookies.set("oa_session", cookie)
    await browser.get("/me", expect=401)
    assert "account.signed_in" in await _actions(world)


async def test_unknown_accounts_look_like_wrong_passwords(world: World):
    """Given no such account, the answer and its duration are those of a wrong password."""
    ada = await world.person(password=PASSWORD)
    times: dict[str, list[float]] = {ada.user.email: [], "nobody@example.com": []}
    answers = []
    for _ in range(7):
        for email, taken in times.items():
            started = time.perf_counter()
            answers.append(await _sign_in(world.visitor(), email, "wrong", expect=401))
            taken.append(time.perf_counter() - started)
    assert all(a == answers[0] for a in answers)
    known, unknown = (statistics.median(t) for t in times.values())
    assert 0.5 < known / unknown < 2


async def test_guessing_passwords_is_limited_per_account(world: World):
    """Given ten wrong guesses from different places, even the right password has to wait."""
    ada = await world.person(password=PASSWORD)
    for _ in range(3):
        await _sign_in(world.visitor(), ada.user.email)  # these do not count
    for _ in range(10):
        await _sign_in(world.visitor(), ada.user.email, "wrong", expect=401)
    refused = await world.visitor().client.post(
        "/api/v1/auth/login", json={"email": ada.user.email, "password": PASSWORD}
    )
    assert refused.status_code == 429 and int(refused.headers["retry-after"]) > 0
    async with session() as db:
        await db.execute(
            update(RateLimit)
            .where(RateLimit.key == f"login:{ada.user.email}")
            .values(resets_at=func.now())
        )
        await db.commit()
    await _sign_in(world.visitor(), ada.user.email)


async def test_guessing_accounts_is_limited_per_address(world: World):
    """Given many failures from one address, it is refused for every account, others are not."""
    ada = await world.person(password=PASSWORD)
    attacker = world.visitor()
    await _sign_in(attacker, ada.user.email)
    ip = (await attacker.get("/me/sessions"))[0]["ip"]
    async with session() as db:
        await db.execute(
            update(RateLimit).where(RateLimit.key == f"login-from:{ip}").values(count=100)
        )
        await db.commit()
    await _sign_in(attacker, "somebody@example.com", "wrong", expect=429)
    await _sign_in(world.visitor(), ada.user.email)


async def test_other_sites_cannot_sign_a_browser_in(world: World):
    """Given a page of another site, it cannot sign its visitor in to an account it controls."""
    mallory = await world.person(password=PASSWORD)
    body = {"email": mallory.user.email, "password": PASSWORD}
    headers = {"Origin": "https://evil.example"}
    await world.visitor().post("/auth/login", body, expect=403, headers=headers)


async def test_changing_the_password_ends_other_sessions(world: World):
    """Given two sessions, changing the password in one needs the old one and ends the other."""
    ada = await world.person(password=PASSWORD)
    other = world.visitor()
    await _sign_in(other, ada.user.email)
    new = {"current": "wrong", "new": "another password"}
    await ada.post("/me/password", new, expect=422)
    await ada.post("/me/password", {"new": "another password"}, expect=422)
    await ada.post("/me/password", new | {"current": PASSWORD}, expect=204)
    await ada.get("/me")
    await other.get("/me", expect=401)
    await _sign_in(world.visitor(), ada.user.email, expect=401)
    await _sign_in(world.visitor(), ada.user.email, "another password")


async def test_sessions_are_listed_and_ended(world: World):
    """Given somebody signed in twice, they can end one session but nobody else's."""
    ada = await world.person(password=PASSWORD)
    eve = await world.person(name="Eve")
    other = world.visitor()
    await _sign_in(other, ada.user.email)
    listed = await ada.get("/me/sessions")
    assert sorted(s["current"] for s in listed) == [False, True]
    target = next(s["id"] for s in listed if not s["current"])
    await eve.delete(f"/me/sessions/{target}", expect=404)
    await ada.delete(f"/me/sessions/{target}")
    await other.get("/me", expect=401)
    assert len(await ada.get("/me/sessions")) == 1


# --- Two-step sign-in --------------------------------------------------------------------


async def test_a_pending_session_opens_nothing_until_the_code(world: World):
    """Given two-step sign-in, the password alone opens nothing, and the code finishes it."""
    ada = await world.person(password=PASSWORD)
    secret, _ = await _turn_on_mfa(ada)
    browser = world.visitor()
    assert await _sign_in(browser, ada.user.email) == {"mfa_required": True}
    for method, path in [
        ("GET", "/me"),
        ("GET", "/me/sessions"),
        ("POST", "/me/mfa/disable"),
        ("GET", f"/orgs/{world.org.id}/members"),
    ]:
        body = await browser.call(method, path, expect=401, json={"code": "123456"})
        assert body["code"] == "mfa_required"
    assert len(await ada.get("/me/sessions")) == 1
    await browser.post("/auth/mfa", {"code": "é23456"}, expect=422)
    await browser.post("/auth/mfa", {"code": _code(secret)}, expect=204)
    assert (await browser.get("/me"))["mfa_enabled"] is True
    async with session() as db:
        ends = await db.scalar(
            select(func.max(Session.expires_at)).where(Session.user_id == ada.id)
        )
    assert ends > datetime.now(UTC) + timedelta(days=13)


async def test_codes_work_once(world: World, monkeypatch):
    """Given a code that was used, the same code and older ones are refused, even at once."""
    started = time.time()
    monkeypatch.setattr(time, "time", lambda: started)  # or the next half minute could begin
    ada = await world.person(password=PASSWORD)
    secret, _ = await _turn_on_mfa(ada)
    browsers = [world.visitor() for _ in range(4)]
    for browser in browsers:
        await _sign_in(browser, ada.user.email)
    await browsers[0].post("/auth/mfa", {"code": _code(secret, -1)}, expect=422)  # turned it on
    code = {"code": _code(secret, 1)}
    answers = await asyncio.gather(
        *(b.client.post("/api/v1/auth/mfa", json=code) for b in browsers)
    )
    assert sorted(a.status_code for a in answers) == [204, 422, 422, 422]
    late = world.visitor()
    await _sign_in(late, ada.user.email)
    await late.post("/auth/mfa", {"code": _code(secret)}, expect=422)


async def test_recovery_codes_work_once_and_are_hashed(world: World):
    """Given a lost authenticator, each recovery code signs in once, however it is typed."""
    ada = await world.person(password=PASSWORD)
    _, codes = await _turn_on_mfa(ada)
    assert len(set(codes)) == 10
    async with session() as db:
        stored = (await db.get_one(User, ada.id)).recovery_codes
    assert len(stored) == 10 and not set(stored) & set(codes)
    typed = codes[0].replace("-", " ").upper()
    first, second = world.visitor(), world.visitor()
    for browser in (first, second):
        await _sign_in(browser, ada.user.email)
    await first.post("/auth/mfa", {"code": typed}, expect=204)
    refused = await second.post("/auth/mfa", {"code": codes[0]}, expect=422)
    assert "Try another one" in refused["message"]  # there is no next one to wait for
    await second.post("/auth/mfa", {"code": codes[1]}, expect=204)
    assert (await second.get("/me"))["recovery_codes_left"] == 8


async def test_guessing_codes_is_limited_across_sign_ins(world: World):
    """Given ten wrong codes, signing in again with the password does not allow more guesses."""
    ada = await world.person(password=PASSWORD)
    secret, _ = await _turn_on_mfa(ada)
    wrong = {"code": "not a code"}
    for _ in range(5):
        browser = world.visitor()
        await _sign_in(browser, ada.user.email)
        for _ in range(2):
            await browser.post("/auth/mfa", wrong, expect=422)
    await _sign_in(browser, ada.user.email)
    await browser.post("/auth/mfa", {"code": _code(secret, 1)}, expect=429)


async def test_turning_two_step_sign_in_off_needs_a_code(world: World):
    """Given an open session, two-step sign-in ends only with a code, and cannot be replaced."""
    ada = await world.person(password=PASSWORD)
    await ada.post("/me/mfa/enable", {"code": "123456"}, expect=409)
    _, codes = await _turn_on_mfa(ada)
    await ada.post("/me/mfa", expect=409)
    await ada.post("/me/mfa/disable", {"code": "000000"}, expect=422)
    await ada.post("/me/mfa/disable", {"code": codes[0]}, expect=204)
    assert (await ada.get("/me"))["mfa_enabled"] is False
    assert await _sign_in(world.visitor(), ada.user.email) == {"mfa_required": False}
    assert {"account.mfa_enabled", "account.mfa_disabled"} <= set(await _actions(world))


# --- Forgotten passwords -----------------------------------------------------------------


async def test_an_organization_can_require_two_step_sign_in(world: World):
    """Given that rule, a password opens the organization once the account has a second step."""
    owner, member = [await world.person(r, password=PASSWORD) for r in ("owner", "manager")]
    policy, projects = f"/orgs/{world.org.id}/sign-in-policy", f"/orgs/{world.org.id}/projects"
    rule = {"two_step_required": True}
    assert (await owner.patch(policy, rule, expect=409))["code"] == "no_two_step"
    await _turn_on_mfa(owner)
    assert await owner.patch(policy, rule) == {
        "sso_required": False,
        "two_step_required": True,
        "without_two_step": 1,
    }
    elsewhere = world.visitor()
    await _sign_in(elsewhere, member.user.email)
    assert (await member.get(projects, expect=403))["code"] == "two_step_required"
    about = await member.get("/me")
    assert about["organizations"] == []
    assert [o["needs"] for o in about["locked_organizations"]] == ["two_step"]
    _, codes = await _turn_on_mfa(member)
    assert await member.get(projects) == []
    assert (await member.get("/me"))["organizations"][0]["two_step_required"]
    await elsewhere.get("/me", expect=401)  # no code was asked for there
    await member.post("/me/mfa/disable", {"code": codes[0]}, expect=204)
    await member.get(projects, expect=403)
    await owner.patch(policy, {"two_step_required": False})
    await member.get(projects)


async def test_failed_sign_ins_are_in_the_audit_log(world: World):
    """Given a wrong password and then a wrong code, each is recorded, and the good ones as well."""
    ada = await world.person(password=PASSWORD)
    await _sign_in(world.visitor(), "nobody@example.com", expect=401)
    await _sign_in(world.visitor(), ada.user.email, "wrong", expect=401)
    _, codes = await _turn_on_mfa(ada)
    browser = world.visitor()
    await _sign_in(browser, ada.user.email)
    await browser.post("/auth/mfa", {"code": "wrong code"}, expect=422)
    await browser.post("/auth/mfa", {"code": codes[0]}, expect=204)
    failed, signed_in = "account.sign_in_failed", "account.signed_in"
    assert await _actions(world) == [failed, "account.mfa_enabled", failed, signed_in]


async def test_a_reset_link_works_once(world: World):
    """Given a reset link, it sets a password, ends every session, and stops working."""
    ada = await world.person(password=PASSWORD)
    for _ in range(10):
        await _sign_in(world.visitor(), ada.user.email, "wrong", expect=401)
    link = await accounts.reset_link(ada.user.email)
    assert link.startswith("http://test/reset/")
    path = f"/auth/reset/{link.rsplit('/', 1)[1]}"
    browser = world.visitor()
    assert await browser.get(path) == {"email": ada.user.email}
    await browser.post(path, {"password": "short"}, expect=422)
    both = await asyncio.gather(
        *(browser.client.post(f"/api/v1{path}", json={"password": p * 10}) for p in ("a", "b"))
    )
    assert sorted(a.status_code for a in both) == [204, 410]
    chosen = "a" * 10 if both[0].status_code == 204 else "b" * 10
    await browser.post(path, {"password": "one more time"}, expect=410)
    await browser.get(path, expect=410)
    await ada.get("/me", expect=401)
    await _sign_in(browser, ada.user.email, chosen)  # although the old one was locked
    assert "account.password_reset" in await _actions(world)


async def test_reset_links_cannot_be_forged_or_kept(world: World, monkeypatch):
    """Given a link that is old, or made for somebody else, it changes nothing."""
    ada, eve = await world.person(password=PASSWORD), await world.person(password=PASSWORD)
    token = (await accounts.reset_link(eve.user.email)).rsplit("/", 1)[1]
    _, expires, signature = token.split(".")
    new = {"password": "a new password"}
    visitor = world.visitor()
    for forged in (
        f"{ada.id.hex}.{expires}.{signature}",
        f"{eve.id.hex}.{int(expires) + 1}.{signature}",
        "nonsense",
    ):
        await visitor.post(f"/auth/reset/{forged}", new, expect=410)
    monkeypatch.setattr(accounts, "_RESET_LIFETIME", timedelta(seconds=-1))
    old = (await accounts.reset_link(eve.user.email)).rsplit("/", 1)[1]
    await visitor.post(f"/auth/reset/{old}", new, expect=410)
    await _sign_in(visitor, eve.user.email)


async def test_changing_the_email_address(world: World, monkeypatch):
    """Given a new address, it counts once the link that went there was opened, and once."""
    ada, eve = await world.person(password=PASSWORD), await world.person(password=PASSWORD)
    old, new = ada.user.email, f"new-{ada.user.email}"
    change = {"email": new, "password": PASSWORD}
    refused = await ada.post("/me/email", change, expect=409)
    assert refused["code"] == "no_mail" and f"change-email {old} {new}" in refused["message"]
    with MailServer() as server:
        monkeypatch.setenv("OA_SMTP_URL", f"smtp://127.0.0.1:{server.port}")
        reload()
        try:
            await ada.post("/me/email", change | {"password": "wrong"}, expect=422)
            await ada.post("/me/email", change | {"email": old}, expect=422)
            taken = await ada.post("/me/email", change | {"email": eve.user.email}, expect=409)
            assert taken["code"] == "email_taken"
            await ada.post("/me/email", change, expect=204)
            await world.run_jobs()
            [asked] = server.received
            assert asked["To"] == new
            words = asked.get_body(("plain",)).get_content().split()
            token = next(w for w in words if "/email/" in w).rsplit("/", 1)[1]
            visitor = world.visitor()
            await visitor.get(f"/auth/email/{token[:-2]}AA", expect=410)
            assert await visitor.get(f"/auth/email/{token}") == {"email": new, "was": old}
            assert (await ada.get("/me"))["email"] == old
            await visitor.post(f"/auth/email/{token}", expect=204)
            await world.run_jobs()
            assert server.received[1]["To"] == old
        finally:
            monkeypatch.undo()
            reload()
    assert (await ada.get("/me"))["email"] == new
    await visitor.post(f"/auth/email/{token}", expect=410)
    await _sign_in(visitor, old, expect=401)
    await _sign_in(visitor, new)
    assert "account.email_changed" in await _actions(world)


async def test_reset_does_not_turn_off_two_step_sign_in(world: World):
    """Given somebody who took over a mailbox, the new password still needs a code."""
    ada = await world.person(password=PASSWORD)
    await _turn_on_mfa(ada)
    token = (await accounts.reset_link(ada.user.email)).rsplit("/", 1)[1]
    await world.visitor().post(f"/auth/reset/{token}", {"password": PASSWORD}, expect=204)
    assert (await _sign_in(world.visitor(), ada.user.email))["mfa_required"] is True


# --- The command line --------------------------------------------------------------------


async def test_commands_for_administrators(world: World, capsys):
    """Given a server without a browser, commands reset passwords and two-step sign-in."""
    ada = await world.person(password=PASSWORD)
    await _turn_on_mfa(ada)
    await cli._account_command("reset-link", ada.user.email)
    assert "http://test/reset/" in capsys.readouterr().out
    await cli._account_command("turn-off-mfa", ada.user.email.upper())
    assert await _sign_in(world.visitor(), ada.user.email) == {"mfa_required": False}
    await cli._account_command("disable-account", ada.user.email)
    assert "cannot sign in any more" in capsys.readouterr().out
    await ada.get("/me", expect=401)
    await _sign_in(world.visitor(), ada.user.email, expect=401)
    await cli._account_command("enable-account", ada.user.email)
    await _sign_in(world.visitor(), ada.user.email)
    assert {"account.disabled", "account.enabled"} <= set(await _actions(world))
    with pytest.raises(SystemExit, match="no account for nobody"):
        await cli._account_command("reset-link", "nobody@example.com")
    with pytest.raises(SystemExit, match="OA_SMTP_URL"):
        await cli._account_command("test-mail", "a@example.com")
    await cli._change_email(ada.user.email, "Ada@New.example")
    assert "signs in as Ada@New.example" in capsys.readouterr().out
    assert await _sign_in(world.visitor(), "ada@new.example") == {"mfa_required": False}
    with pytest.raises(SystemExit, match="not an address"):
        await cli._change_email("ada@new.example", "ada")
    assert cli._parser().parse_args(["reset-link", "a@b.c"]).email == "a@b.c"


# --- What API keys must not do -----------------------------------------------------------


async def test_a_leaked_key_cannot_take_over_the_account(world: World):
    """Given a personal key, it can read who it is, but not change the account or make keys."""
    ada = await world.person("owner")
    made = await ada.post(f"/orgs/{world.org.id}/api-keys", {"name": "laptop"}, expect=201)
    async with session() as db:  # a second organization, which the key must not show
        other = Organization(name="Other", slug=f"other-{ada.id.hex}")
        db.add(other)
        await db.flush()
        db.add(Membership(org_id=other.id, user_id=ada.id, role="owner"))
        await db.commit()
    program = world.program(made["key"])
    me = await program.get("/me")
    assert [o["id"] for o in me["organizations"]] == [str(world.org.id)]
    for method, path, body in [
        ("PATCH", "/me", {"name": "x"}),
        ("POST", "/me/password", {"new": "another password"}),
        ("POST", "/me/mfa", {}),
        ("GET", "/me/sessions", None),
        ("POST", "/orgs", {"name": "Mine"}),
        ("POST", f"/orgs/{world.org.id}/api-keys", {"name": "second"}),
    ]:
        refused = await program.call(method, path, expect=403, json=body)
        assert refused["code"] == "needs_sign_in"


async def test_upkeep_removes_what_has_expired(world: World):
    """Given an expired session and an old counter, upkeep removes them and nothing else."""
    ada = await world.person()
    gone = Session(user_id=ada.id, token_hash=ada.id.hex, expires_at=datetime.now(UTC))
    await world.add(gone)
    key = f"old:{ada.id}"
    await world.add(RateLimit(key=key, count=1, resets_at=datetime.now(UTC)))
    await accounts.forget_expired()
    async with session() as db:
        assert await db.get(Session, gone.id) is None and await db.get(RateLimit, key) is None
    await ada.get("/me")
