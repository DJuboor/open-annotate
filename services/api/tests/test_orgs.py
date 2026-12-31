"""Members, invitations, roles, API keys and the audit log of an organization."""

import asyncio
import csv
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import func, select, update

from openannotate_server.api import orgs
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.models import (
    Annotation,
    ApiKey,
    Assignment,
    AuditEvent,
    DailyStat,
    Invitation,
    Membership,
    Organization,
    ProjectMember,
    SsoConnection,
    Task,
    User,
)
from openannotate_server.security import hash_token
from tests.smtp import MailServer
from tests.world import Person, Visitor, World, box, uid

PASSWORD = "correct horse battery"


async def _invite(person: Person, world: World, email: str, role="annotator", expect=201, **more):
    body = {"emails": [email], "role": role} | more
    made = await person.post(f"/orgs/{world.org.id}/invitations", body, expect=expect)
    return made if expect != 201 else f"/invitations/{made[0]['link'].rsplit('/', 1)[1]}"


async def _role(person: Person, world: World, *permissions: str, name="Lead", expect=201):
    body = {"name": name, "permissions": list(permissions)}
    return await person.post(f"/orgs/{world.org.id}/roles", body, expect=expect)


async def _key(person: Person, world: World, expect=201, **body):
    return await person.post(f"/orgs/{world.org.id}/api-keys", {"name": "ci"} | body, expect=expect)


async def _owners(world: World) -> int:
    async with session() as db:
        query = select(func.count()).select_from(Membership)
        query = query.where(Membership.org_id == world.org.id, Membership.role == "owner")
        return await db.scalar(query)


async def _two_step(person: Person, on: bool | None = None) -> bool:
    async with session() as db:
        user = await db.get_one(User, person.id)
        if on is not None:
            user.mfa_enabled = on
            await db.commit()
        return user.mfa_enabled


# --- Organizations -----------------------------------------------------------------------


async def test_creating_and_renaming_organizations(world: World):
    """Given two organizations with one name, both exist, and only their owner renames them."""
    ada = await world.person("annotator")
    first = await ada.post("/orgs", {"name": f"Lab {ada.id}"}, expect=201)
    second = await ada.post("/orgs", {"name": f"Lab {ada.id}"}, expect=201)
    assert first["slug"] != second["slug"]
    assert (await ada.patch(f"/orgs/{first['id']}", {"name": "New"}))["name"] == "New"
    await ada.patch(f"/orgs/{world.org.id}", {"name": "Mine"}, expect=403)
    assert len((await ada.get("/me"))["organizations"]) == 3


async def test_deleting_an_organization_needs_its_name(world: World):
    """Given its exact name, an organization disappears at once with keys and service accounts."""
    owner = await world.person("owner")
    key = await _key(owner, world, role="manager")
    path = f"/orgs/{world.org.id}"
    await owner.delete(path, expect=422, params={"confirm": "acme"})
    await owner.delete(path, params={"confirm": "Acme"})
    assert (await owner.get("/me"))["organizations"] == []
    await world.program(key["key"]).get(f"{path}/members", expect=404)
    await world.run_jobs()
    async with session() as db:
        assert await db.get(Organization, world.org.id) is None
        assert await db.get(User, uid(key["acts_as"]["id"])) is None
        assert await db.get(User, owner.id) is not None


# --- Members -----------------------------------------------------------------------------


async def test_listing_members(world: World):
    """Given people and a service account, a worker sees those who run every project, and managers
    see also their security.
    """
    owner = await world.person("owner", password="correct horse")
    worker = await world.person("annotator", "Bob")
    await world.project(worker)
    key = await _key(owner, world, role="viewer")
    await world.program(key["key"]).get("/me")
    members = await owner.get(f"/orgs/{world.org.id}/members")
    assert [(m["user"]["name"], m["role"], m["project_count"]) for m in members] == [
        ("Ada", "owner", 0),
        ("Bob", "annotator", 1),
        ("ci", "viewer", 0),
    ]
    assert members[2]["is_service"] and members[2]["last_seen_at"]
    assert [m["mfa_enabled"] for m in members] == [False, None, None]  # only one has a password
    seen = await worker.get(f"/orgs/{world.org.id}/members")
    assert len(seen) == 3 and all(m["mfa_enabled"] is None for m in seen)


async def test_people_do_not_learn_who_is_in_other_projects(world: World):
    """Given two projects, whoever works in one sees who shares it and who runs all of them, a
    guest only the latter, and whoever runs one sees everybody, to add them.
    """
    boss, bob = await world.person("manager", "Boss"), await world.person("annotator", "Bob")
    eve, rosa = await world.person("annotator", "Eve"), await world.person("guest", "Rosa")
    shared, _ = await world.project(bob, rosa), await world.project(eve)
    path = f"/orgs/{world.org.id}/members"

    async def seen_by(person: Person) -> list[str]:
        return [m["user"]["name"] for m in await person.get(path)]

    assert await seen_by(bob) == ["Bob", "Boss", "Rosa"]
    assert await seen_by(rosa) == ["Boss", "Rosa"]
    assert await rosa.get(f"/projects/{shared.id}/members") == []
    [tile] = await rosa.get(f"/orgs/{world.org.id}/projects")
    assert tile["people"] == [] and tile["people_count"] == 0
    assert await seen_by(boss) == ["Bob", "Boss", "Eve", "Rosa"]
    await boss.put(f"/projects/{shared.id}/members/{bob.id}", {"role": "manager"})
    assert await seen_by(bob) == ["Bob", "Boss", "Eve", "Rosa"]


async def test_the_list_says_where_people_work_and_how_much(world: World):
    """Given two projects and work in them, leads see all of it, and others only what they share."""
    owner, bob = await world.person("owner"), await world.person("annotator", "Bob")
    eve = await world.person("annotator", "Eve")
    shared, other = await world.project(bob, eve), await world.project(eve)
    today = datetime.now(UTC).date()
    done = {"user_id": eve.id, "stage": "annotate"}
    await world.add(DailyStat(**done, project_id=shared.id, day=today, submitted=4))
    await world.add(DailyStat(**done, project_id=other.id, day=today, submitted=3))
    await world.add(
        DailyStat(**done, project_id=other.id, day=today - timedelta(days=27), submitted=2)
    )
    await world.add(
        DailyStat(**done, project_id=other.id, day=today - timedelta(days=28), submitted=9)
    )
    path = f"/orgs/{world.org.id}/members"
    seen = {m["user"]["name"]: m for m in await owner.get(path)}
    assert set(seen["Eve"]["project_ids"]) == {str(shared.id), str(other.id)}
    assert seen["Eve"]["recent"] == [2, *[0] * 26, 7]
    assert seen["Ada"]["project_ids"] == [] and seen["Ada"]["recent"] == [0] * 28
    seen = {m["user"]["name"]: m for m in await bob.get(path)}
    assert seen["Eve"]["project_ids"] == [str(shared.id)] and seen["Eve"]["recent"] is None


async def test_members_are_put_into_teams(world: World):
    """Given three members, two get a team at once, which is one entry in the log.

    A new role leaves the team as it is, and null takes somebody out of it.
    """
    owner, bob = await world.person("owner"), await world.person("annotator", "Bob")
    eve = await world.person("annotator", "Eve")
    path = f"/orgs/{world.org.id}/members"

    async def teams() -> dict[str, str | None]:
        return {m["user"]["name"]: m["team"] for m in await owner.get(path)}

    both = [str(bob.id), str(eve.id)]
    await owner.patch(path, {"user_ids": [*both, str(uuid.uuid4())], "team": "Manila"}, expect=404)
    await owner.patch(path, {"user_ids": both, "team": "x" * 61}, expect=422)
    assert set((await teams()).values()) == {None}
    await owner.patch(path, {"user_ids": both, "team": " Manila "}, expect=204)
    assert await teams() == {"Ada": None, "Bob": "Manila", "Eve": "Manila"}
    assert (await owner.patch(f"{path}/{bob.id}", {"role": "reviewer"}))["team"] == "Manila"
    assert (await owner.patch(f"{path}/{bob.id}", {"team": None}))["team"] is None
    log = await owner.get(f"/orgs/{world.org.id}/audit", params={"action": "member.team_changed"})
    assert [(e["detail"]["team"], e["detail"]["emails"]) for e in log["items"]] == [
        (None, [bob.user.email]),
        ("Manila", sorted([bob.user.email, eve.user.email])),
    ]


async def test_only_owners_appoint_and_change_owners(world: World):
    """Given an admin, they can manage everybody up to admins, but never touch owners."""
    owner, admin = await world.person("owner"), await world.person("admin")
    worker = await world.person("annotator")
    members = f"/orgs/{world.org.id}/members"
    await admin.patch(f"{members}/{worker.id}", {"role": "manager"})
    await worker.get(f"/orgs/{world.org.id}/audit", expect=403)
    await admin.patch(f"{members}/{worker.id}", {"role": "admin"})
    await worker.get(f"/orgs/{world.org.id}/audit")  # changes apply at once
    for person in (admin, worker):
        await admin.patch(f"{members}/{person.id}", {"role": "owner"}, expect=403)
    await admin.patch(f"{members}/{owner.id}", {"role": "viewer"}, expect=403)
    await admin.delete(f"{members}/{owner.id}", expect=403)
    await admin.patch(f"{members}/{worker.id}", {"role": "emperor"}, expect=422)
    changed = await owner.patch(f"{members}/{worker.id}", {"role": "owner"})
    assert changed["role"] == "owner"


async def test_the_last_owner_stays(world: World):
    """Given one owner beside a service account that is one too, they cannot leave or step down."""
    owner, admin = await world.person("owner"), await world.person("admin")
    await _key(owner, world, role="owner")
    path = f"/orgs/{world.org.id}/members/{owner.id}"
    assert (await owner.delete(path, expect=409))["code"] == "last_owner"
    assert (await owner.patch(path, {"role": "admin"}, expect=409))["code"] == "last_owner"
    await owner.patch(f"/orgs/{world.org.id}/members/{admin.id}", {"role": "owner"})
    await owner.delete(path)
    await owner.get(f"/orgs/{world.org.id}/members", expect=404)


@pytest.mark.parametrize("how", ["leave", "step down", "remove each other"])
async def test_owners_racing_to_go_leave_one(world: World, how: str):
    """Given several owners who all go at the same moment, one of them has to stay."""
    owners = [await world.person("owner") for _ in range(4)]
    members = f"/api/v1/orgs/{world.org.id}/members"
    if how == "leave":
        calls = [o.client.delete(f"{members}/{o.id}") for o in owners]
    elif how == "step down":
        calls = [o.client.patch(f"{members}/{o.id}", json={"role": "viewer"}) for o in owners]
    else:
        pairs = zip(owners, owners[1:] + owners[:1], strict=True)
        calls = [a.client.delete(f"{members}/{b.id}") for a, b in pairs]
    answers = await asyncio.gather(*calls)
    assert await _owners(world) >= 1
    if how != "remove each other":
        assert sorted(a.status_code for a in answers)[-1] == 409


async def test_removing_somebody_returns_their_work_and_ends_their_keys(world: World):
    """Given somebody with open and finished tasks, removing them keeps labels and frees work."""
    admin, bob = await world.person("admin"), await world.person("annotator", "Bob")
    cyd = await world.person("annotator", "Cyd")
    project = await world.project(bob, cyd, images=3)
    key = await _key(bob, world)
    done = (await bob.post(f"/projects/{project.id}/next"))["task"]["id"]
    await bob.post(f"/tasks/{done}/submit", {"base_version": 0, "upserts": [box()]})
    started = (await bob.post(f"/projects/{project.id}/next"))["task"]["id"]
    async with session() as db:  # one more was handed to Bob, so it never expires by itself
        last = select(Task.id).where(Task.project_id == project.id, Task.open_slots == 1)
        last = await db.scalar(last.where(Task.state == "todo"))
        db.add(
            Assignment(
                task_id=last,
                project_id=project.id,
                user_id=bob.id,
                stage="annotate",
                state="assigned",
            )
        )
        await db.execute(update(Task).where(Task.id == last).values(open_slots=0))
        await db.commit()
    await cyd.delete(f"/orgs/{world.org.id}/members/{bob.id}", expect=403)
    await admin.delete(f"/orgs/{world.org.id}/members/{bob.id}")

    await bob.get(f"/tasks/{started}", expect=404)
    await bob.get(f"/orgs/{world.org.id}/members", expect=404)
    await world.program(key["key"]).get("/me", expect=401)
    async with session() as db:
        labels = select(func.count()).select_from(Annotation)
        assert await db.scalar(labels.where(Annotation.project_id == project.id)) == 1
        joined = select(func.count()).select_from(ProjectMember)
        assert await db.scalar(joined.where(ProjectMember.user_id == bob.id)) == 0
        event = await db.scalar(
            select(AuditEvent).where(
                AuditEvent.org_id == world.org.id, AuditEvent.action == "member.removed"
            )
        )
    assert event.detail["returned_tasks"] == 2 and event.target_id == bob.id
    taken = []
    for _ in range(2):
        task = (await cyd.post(f"/projects/{project.id}/next"))["task"]["id"]
        await cyd.post(f"/tasks/{task}/submit", {"base_version": 0, "upserts": []})
        taken.append(task)
    assert set(taken) == {started, str(last)}


async def test_anybody_may_leave(world: World):
    """Given an annotator, they can leave without anybody's permission, once."""
    await world.person("owner")
    bob = await world.person("annotator")
    await bob.delete(f"/orgs/{world.org.id}/members/{bob.id}")
    assert (await bob.get("/me"))["organizations"] == []
    await bob.delete(f"/orgs/{world.org.id}/members/{bob.id}", expect=404)


async def test_an_administrator_lets_somebody_in_who_lost_their_phone(world: World):
    """Given two-step sign-in, administrators take it off members below them, and only here."""
    owner, admin, bob = [await world.person(r) for r in ("owner", "admin", "annotator")]
    members = f"/orgs/{world.org.id}/members"
    for person in (owner, admin, bob):
        await _two_step(person, on=True)
    await bob.delete(f"{members}/{bob.id}/two-step", expect=403)
    await admin.delete(f"{members}/{admin.id}/two-step", expect=409)
    await admin.delete(f"{members}/{owner.id}/two-step", expect=403)
    await admin.delete(f"{members}/{bob.id}/two-step", expect=204)
    assert [await _two_step(p) for p in (owner, admin, bob)] == [True, True, False]
    log = (await owner.get(f"/orgs/{world.org.id}/audit"))["items"]
    assert (log[0]["action"], log[0]["detail"]) == (
        "member.two_step_off",
        {"member": bob.user.email},
    )
    await _two_step(bob, on=True)
    await bob.post("/orgs", {"name": "My own"}, expect=201)
    refused = await owner.delete(f"{members}/{bob.id}/two-step", expect=409)
    assert refused["code"] == "in_other_organizations" and await _two_step(bob)


async def test_an_administrator_makes_a_link_for_a_forgotten_password(world: World):
    """Given a member below them, the link sets a new password once, and the log says who did it."""
    admin, bob = await world.person("admin"), await world.person("annotator", "Bob", PASSWORD)
    await _two_step(bob, on=True)
    made = await admin.post(f"/orgs/{world.org.id}/members/{bob.id}/password-link")
    assert list(made) == ["link"]
    token = made["link"].rpartition("/reset/")[2]
    log = (await admin.get(f"/orgs/{world.org.id}/audit"))["items"]
    assert (log[0]["action"], log[0]["actor"], log[0]["detail"]) == (
        "member.password_link",
        admin.user.email,
        {"member": bob.user.email},
    )
    assert token not in json.dumps(log)
    browser = world.visitor()
    assert await browser.get(f"/auth/reset/{token}") == {"email": bob.user.email}
    new = {"password": "a new and longer one"}
    await browser.post(f"/auth/reset/{token}", new, expect=204)
    await browser.post(f"/auth/reset/{token}", new, expect=410)
    await bob.get("/me", expect=401)
    signed_in = await browser.post("/auth/login", {"email": bob.user.email} | new)
    assert signed_in["mfa_required"] and await _two_step(bob), "the second step stays"


async def test_a_link_for_a_password_opens_no_account_that_can_do_more(world: World, monkeypatch):
    """Given everybody whose account is not theirs to open, administrators get no link for them."""
    owner = await world.person("owner", password=PASSWORD)
    admin = await world.person("admin", password=PASSWORD)
    bob = await world.person("annotator", "Bob", PASSWORD)
    hr = await world.person((await _role(owner, world, "members.manage", name="HR"))["key"])

    async def refused(by: Person | Visitor, member: uuid.UUID | str) -> str:
        path = f"/orgs/{world.org.id}/members/{member}/password-link"
        answer = await by.client.post(f"/api/v1{path}", json={})
        assert answer.status_code in (403, 404, 409) and "/reset/" not in answer.text, answer.text
        return answer.json()["code"]

    assert await refused(bob, admin.id) == "forbidden"
    assert await refused(admin, owner.id) == "exceeds_own_role"
    assert await refused(hr, bob.id) == "exceeds_own_role"
    assert await refused(owner, owner.id) == "own_account"
    key = await _key(admin, world)
    assert await refused(world.program(key["key"]), bob.id) == "needs_sign_in"
    service = await _key(admin, world, role="annotator")
    assert await refused(owner, service["acts_as"]["id"]) == "service_account"
    stranger = await world.person(None, "Eve", PASSWORD)
    assert await refused(owner, stranger.id) == "not_found"

    # Somebody who may do nothing here, but manages a project.
    guest = await world.person((await _role(owner, world, name="Visitor"))["key"], "Gus", PASSWORD)
    project = await world.project(owner)
    await owner.put(f"/projects/{project.id}/members/{guest.id}", {"role": "manager"})
    assert await refused(hr, guest.id) == "exceeds_own_role"

    no_password = await world.person("annotator", "Cyd")
    assert await refused(owner, no_password.id) == "only_sso"
    async with session() as db:
        (await db.get_one(Organization, world.org.id)).settings = {"sso_required": True}
        await db.commit()
    assert await refused(owner, bob.id) == "only_sso"
    async with session() as db:
        (await db.get_one(Organization, world.org.id)).settings = {}
        (await db.get_one(Membership, (world.org.id, bob.id))).needs_sso = True
        await db.commit()
    assert await refused(owner, bob.id) == "only_sso"
    async with session() as db:
        (await db.get_one(Membership, (world.org.id, bob.id))).needs_sso = False
        (await db.get_one(User, bob.id)).disabled_at = datetime.now(UTC)
        await db.commit()
    assert await refused(owner, bob.id) == "account_disabled"

    monkeypatch.setenv("OA_ADMIN_EMAIL", admin.user.email.upper())
    reload()
    try:
        assert await refused(owner, admin.id) == "runs_installation"
    finally:
        monkeypatch.undo()
        reload()
    await admin.post("/orgs", {"name": "My own"}, expect=201)
    assert await refused(owner, admin.id) == "in_other_organizations"
    actions = [e["action"] for e in (await owner.get(f"/orgs/{world.org.id}/audit"))["items"]]
    assert "member.password_link" not in actions


# --- Invitations -------------------------------------------------------------------------


async def test_a_new_person_accepts_an_invitation(world: World):
    """Given a link, somebody without an account joins with the role, projects and team in it."""
    admin = await world.person("admin")
    project = await world.project()
    joins = {"project_ids": [str(project.id)], "team": "Manila"}
    path = await _invite(admin, world, "New@Example.com", **joins)
    assert [i["team"] for i in await admin.get(f"/orgs/{world.org.id}/invitations")] == ["Manila"]
    browser = world.visitor()
    assert await browser.get(path) == {
        "organization": "Acme",
        "organization_id": str(world.org.id),
        "email": "new@example.com",
        "role": "Annotator",
        "invited_by": "Ada",
        "has_account": False,
        "sign_in_url": None,
    }
    await browser.post(f"{path}/accept", expect=422)
    me = await browser.post(f"{path}/accept", {"name": "Neo", "password": PASSWORD})
    assert me["organizations"][0]["role"] == "annotator"
    await browser.post(f"/projects/{project.id}/next")
    used = await world.visitor().post(
        f"{path}/accept", {"name": "Eve", "password": PASSWORD}, expect=410
    )
    assert used["code"] == "invitation_used"
    assert await admin.get(f"/orgs/{world.org.id}/invitations") == []
    members = await admin.get(f"/orgs/{world.org.id}/members")
    assert {m["user"]["name"]: m["team"] for m in members} == {"Ada": None, "Neo": "Manila"}


async def test_a_person_with_an_account_signs_in_first(world: World):
    """Given an address with an account, the link alone does not open it, but signing in does."""
    admin, bob = await world.person("admin"), await world.person(None, "Bob", PASSWORD)
    path = await _invite(admin, world, bob.user.email.upper(), "reviewer")
    browser = world.visitor()
    assert (await browser.get(path))["has_account"] is True
    body = {"name": "Eve", "password": "my own password"}
    assert (await browser.post(f"{path}/accept", body, expect=409))["code"] == "sign_in_first"
    await browser.post("/auth/login", {"email": bob.user.email, "password": PASSWORD})
    me = await browser.post(f"{path}/accept")
    assert [o["role"] for o in me["organizations"]] == ["reviewer"]


async def test_an_invitation_is_only_for_its_address(world: World):
    """Given somebody else's link, a signed-in person cannot use it, and it stays usable."""
    admin, bob = await world.person("admin"), await world.person(None, "Bob")
    eve = await world.person(None, "Eve")
    path = await _invite(admin, world, bob.user.email, "admin")
    refused = await eve.post(f"{path}/accept", expect=403)
    assert refused["code"] == "wrong_account" and bob.user.email in refused["message"]
    assert (await eve.get("/me"))["organizations"] == []
    answers = await asyncio.gather(
        *(bob.client.post(f"/api/v1{path}/accept", json={}) for _ in range(3))
    )
    assert sorted(a.status_code for a in answers) == [200, 410, 410]


async def test_links_stop_working(world: World):
    """Given links that were replaced, withdrawn or are a week old, none of them works."""
    admin = await world.person("admin")
    visitor = world.visitor()
    old = await _invite(admin, world, "a@example.com")
    new = await _invite(admin, world, "A@example.com", "viewer", replace=True)
    await visitor.get(old, expect=404)
    pending = await admin.get(f"/orgs/{world.org.id}/invitations")
    assert [(p["email"], p["role"], p["link"]) for p in pending] == [
        ("a@example.com", "viewer", None)
    ]
    days = datetime.fromisoformat(pending[0]["expires_at"]) - datetime.now(UTC)
    assert timedelta(days=6.9) < days < timedelta(days=7.1)
    async with session() as db:
        stored = await db.get_one(Invitation, uid(pending[0]["id"]))
        assert stored.token_hash == hash_token(new.rsplit("/", 1)[1])
        stored.expires_at = datetime.now(UTC)
        await db.commit()
    assert (await visitor.get(new, expect=410))["code"] == "invitation_expired"
    again = await _invite(admin, world, "a@example.com")
    pending = await admin.get(f"/orgs/{world.org.id}/invitations")
    await admin.delete(f"/orgs/invitations/{pending[0]['id']}")
    body = {"name": "A", "password": PASSWORD}
    await visitor.post(f"{again}/accept", body, expect=404)


async def test_a_link_that_was_sent_goes_on_working(world: World):
    """Given people who are invited already, inviting a list with them again changes nothing."""
    admin, project = await world.person("admin"), await world.project()
    link = await _invite(admin, world, "a@example.com", project_ids=[str(project.id)])
    org = f"/orgs/{world.org.id}"
    body = {"emails": ["A@example.com", "b@example.com"], "role": "viewer"}
    refused = await admin.post(f"{org}/invitations", body, expect=409)
    assert refused["code"] == "already_invited" and "a@example.com" in refused["message"]
    [pending] = await admin.get(f"{org}/invitations")
    assert (pending["role"], pending["project_ids"]) == ("annotator", [str(project.id)])
    await world.visitor().get(link)
    # A project that is deleted meanwhile must not be in the way of a new link.
    await admin.delete(f"/projects/{project.id}", params={"confirm": project.name})
    assert [i["project_ids"] for i in await admin.get(f"{org}/invitations")] == [[]]


async def test_an_invitation_says_when_its_email_did_not_arrive(world: World, monkeypatch):
    """Given a mail server that is down and then refuses an address, the list says so."""
    admin = await world.person("admin")
    invitations = f"/orgs/{world.org.id}/invitations"
    with MailServer() as server:
        monkeypatch.setenv("OA_SMTP_URL", f"smtp://127.0.0.1:{server.port}")
        reload()
        try:
            server.refuse = "550 No such user"
            await _invite(admin, world, "gone@example.com")
            await world.run_jobs()
            server.refuse = None
            await _invite(admin, world, "here@example.com")
            await world.run_jobs()
        finally:
            monkeypatch.undo()
            reload()
    await _invite(admin, world, "link@example.com")
    listed = await admin.get(invitations)
    assert [(i["email"], i["emailed"], i["mail_problem"]) for i in listed] == [
        ("link@example.com", False, None),
        ("here@example.com", True, None),
        ("gone@example.com", True, "gone@example.com was refused: 550 No such user"),
    ]


async def test_inviting_at_once_leaves_one_link(world: World):
    """Given two admins inviting one address together, only one invitation is pending."""
    admin = await world.person("admin")
    links = await asyncio.gather(
        *(_invite(admin, world, "b@example.com", replace=True) for _ in range(5))
    )
    assert len(await admin.get(f"/orgs/{world.org.id}/invitations")) == 1
    answers = [await world.visitor().client.get(f"/api/v1{link}") for link in links]
    assert sorted(a.status_code for a in answers) == [200, 404, 404, 404, 404]


async def test_inviting_is_limited_to_what_the_inviter_may_do(world: World, app):
    """Given somebody who manages members, they cannot invite above themselves or elsewhere."""
    owner, admin = await world.person("owner"), await world.person("admin")
    hr = await world.person((await _role(owner, world, "members.manage", name="HR"))["key"])
    project = await world.project()
    await _invite(admin, world, "x@example.com", "owner", expect=403)
    await _invite(hr, world, "x@example.com", "annotator", expect=403)
    await _invite(owner, world, "x@example.com", "nothing", expect=422)
    refused = await _invite(admin, world, admin.user.email, expect=409)
    assert admin.user.email in refused["message"]
    key = (await _role(owner, world, name="Visitor"))["key"]
    projects = {"project_ids": [str(project.id)]}
    await _invite(hr, world, "x@example.com", key)
    await _invite(hr, world, "x@example.com", key, expect=403, **projects)
    async with World(app) as other:
        stranger = await other.person("owner")
        await _invite(stranger, other, "x@example.com", expect=422, **projects)


# --- Roles -------------------------------------------------------------------------------


async def test_custom_roles_apply_at_once(world: World):
    """Given a custom role, its holders get exactly its permissions, also after it changes."""
    owner = await world.person("owner")
    role = await _role(owner, world, "data.read", "audit.read", name="Auditor")
    assert role["permissions"] == ["audit.read", "data.read", "member"]
    await _role(owner, world, name="AUDITOR", expect=409)
    await _role(owner, world, name="Owner", expect=409)
    bob = await world.person(role["key"])
    await bob.get(f"/orgs/{world.org.id}/audit")
    changed = await owner.put(f"/roles/{role['id']}", {"name": "Reader", "permissions": []})
    assert changed["member_count"] == 1 and changed["key"] == role["key"]
    assert (await bob.get("/me"))["organizations"][0]["role_name"] == "Reader"
    await bob.get(f"/orgs/{world.org.id}/audit", expect=403)
    listed = await bob.get(f"/orgs/{world.org.id}/roles")
    assert [r["key"] for r in listed[:7]] == [
        "owner",
        "admin",
        "manager",
        "reviewer",
        "annotator",
        "viewer",
        "guest",
    ]
    assert listed[7]["name"] == "Reader" and listed[0]["member_count"] == 1


async def test_nobody_grants_themselves_more(world: World):
    """Given an admin, no way through roles, keys or members leads to permissions of owners."""
    owner, admin = await world.person("owner"), await world.person("admin")
    strong = await _role(owner, world, "org.manage", name="Boss")
    weak = await _role(admin, world, "data.read", name="Reader")
    refused = await _role(admin, world, "org.manage", name="Mine", expect=403)
    assert "org.manage" in refused["message"]
    more = {"name": "Reader", "permissions": ["org.manage"]}
    await admin.put(f"/roles/{weak['id']}", more, expect=403)
    less = {"name": "Boss", "permissions": []}
    await admin.put(f"/roles/{strong['id']}", less, expect=403)
    await admin.delete(f"/roles/{strong['id']}", expect=403)
    own = f"/orgs/{world.org.id}/members/{admin.id}"
    for role in ("owner", strong["key"]):
        await admin.patch(own, {"role": role}, expect=403)
        await _key(admin, world, role=role, expect=403)


async def test_another_role_returns_the_tasks_it_cannot_do(world: World):
    """Given open tasks, a role that cannot do them frees them, and leaves those it can do.

    A manager opens every project, an annotator only those they were added to. A custom role that
    loses a right is another role for everybody who has it.
    """
    owner = await world.person("owner")
    lead = await _role(owner, world, "task.annotate", "task.review", name="Lead")
    max_, lea = await world.person("manager", "Max"), await world.person(lead["key"], "Lea")
    added, other = await world.project(max_, lea), await world.project()
    third = await world.project(lea)
    for person, project in ((max_, added), (max_, other), (lea, added), (lea, third)):
        await person.post(f"/projects/{project.id}/next", {})
    # In the third project Lea has a role of its own, which stays.
    await owner.put(f"/projects/{third.id}/members/{lea.id}", {"role": "annotator"})

    async def held(person):
        query = select(Assignment.project_id).where(
            Assignment.user_id == person.id, Assignment.state == "active"
        )
        for project in (added, other, third):
            assert await world.wrong_slots(project.id) == []
        async with session() as db:
            return set(await db.scalars(query))

    path = f"/orgs/{world.org.id}/members/{max_.id}"
    assert await held(max_) == {added.id, other.id}
    await owner.patch(path, {"role": "annotator"})
    assert await held(max_) == {added.id}
    await owner.patch(path, {"role": "viewer"})
    assert await held(max_) == set()

    assert await held(lea) == {added.id, third.id}
    less = {"name": "Lead", "permissions": ["task.review"]}
    await owner.put(f"/roles/{lead['id']}", less)
    assert await held(lea) == {third.id}


async def test_a_role_in_use_cannot_be_deleted(world: World):
    """Given a role that members, keys, invitations or SSO use, it stays until none of them does."""
    owner = await world.person("owner")
    role = await _role(owner, world, "data.read")
    path = f"/roles/{role['id']}"
    bob = await world.person(role["key"])
    key = await _key(owner, world, role=role["key"])
    listed = (await owner.get(f"/orgs/{world.org.id}/roles"))[-1]
    assert (listed["key"], listed["member_count"], listed["key_count"]) == (role["key"], 1, 1)
    await _invite(owner, world, "c@example.com", role["key"])
    sso = SsoConnection(
        org_id=world.org.id, name="s", protocol="oidc", config={}, default_role=role["key"]
    )
    await world.add(sso)
    refused = await owner.delete(path, expect=409)
    held = "members (1), API keys (1), pending invitations (1), identity providers (1)"
    assert held in refused["message"]
    await owner.delete(f"/api-keys/{key['id']}")
    await owner.patch(f"/orgs/{world.org.id}/members/{bob.id}", {"role": "viewer"})
    pending = await owner.get(f"/orgs/{world.org.id}/invitations")
    await owner.delete(f"/orgs/invitations/{pending[0]['id']}")
    async with session() as db:
        await db.delete(sso)
        await db.commit()
    await owner.delete(path)
    await owner.patch(f"/orgs/{world.org.id}/members/{bob.id}", {"role": role["key"]}, expect=422)


# --- API keys ----------------------------------------------------------------------------


async def test_a_personal_key_acts_as_its_owner(world: World):
    """Given a personal key, it can do what its owner can now, and is stored hashed."""
    owner, bob = await world.person("owner"), await world.person("manager", "Bob")
    key = await _key(bob, world)
    assert key["key"].startswith(key["prefix"]) and key["acts_as"]["id"] == str(bob.id)
    async with session() as db:
        assert (await db.get_one(ApiKey, uid(key["id"]))).token_hash == hash_token(key["key"])
    program = world.program(key["key"])
    assert (await program.get("/me"))["id"] == str(bob.id)
    await owner.patch(f"/orgs/{world.org.id}/members/{bob.id}", {"role": "admin"})
    await program.get(f"/orgs/{world.org.id}/audit")
    await owner.patch(f"/orgs/{world.org.id}/members/{bob.id}", {"role": "annotator"})
    await program.get(f"/orgs/{world.org.id}/audit", expect=403)
    listed = await bob.get(f"/orgs/{world.org.id}/api-keys")
    assert listed[0]["key"] is None and listed[0]["last_used_at"]


async def test_a_service_account_outlives_its_creator(world: World):
    """Given a key with a role, it is an account of its own, which goes when it is revoked."""
    owner, admin = await world.person("owner"), await world.person("admin")
    key = await _key(admin, world, role="manager")
    await owner.delete(f"/orgs/{world.org.id}/members/{admin.id}")
    program = world.program(key["key"])
    assert (await program.get("/me"))["organizations"][0]["role"] == "manager"
    [listed] = await owner.get(f"/orgs/{world.org.id}/api-keys")
    assert listed["created_by"]["id"] == str(admin.id), "who made it is known after they left"
    await owner.delete(f"/api-keys/{key['id']}")
    await program.get("/me", expect=401)
    members = await owner.get(f"/orgs/{world.org.id}/members")
    assert [m["is_service"] for m in members] == [False]


async def test_keys_go_with_the_person_who_made_them_when_asked(world: World):
    """Given keys by two people, removing one with their keys revokes those and no others."""
    owner, admin = await world.person("owner"), await world.person("admin")
    hr = await world.person((await _role(owner, world, "members.manage", name="HR"))["key"])
    guest = (await _role(owner, world, name="Visitor"))["key"]
    bob = await world.person(guest)
    made = [await _key(admin, world, role="manager", name=name) for name in ("ci", "sync")]
    personal, other = await _key(admin, world), await _key(owner, world, role="viewer")
    org = f"/orgs/{world.org.id}"
    refused = await hr.delete(f"{org}/members/{bob.id}?revoke_keys=true", expect=403)
    assert "keys.manage" in refused["message"]
    await bob.get("/me")

    await owner.delete(f"{org}/members/{admin.id}?revoke_keys=true")
    for key in (*made, personal):
        await world.program(key["key"]).get("/me", expect=401)
    await world.program(other["key"]).get("/me")
    log = (await owner.get(f"{org}/audit"))["items"]
    revoked = [
        (e["actor_id"], e["detail"]["name"]) for e in log if e["action"] == "api_key.revoked"
    ]
    assert sorted(revoked) == [(str(owner.id), "ci"), (str(owner.id), "sync")]
    assert len([m for m in await owner.get(f"{org}/members") if m["is_service"]]) == 1


async def test_changing_what_a_key_may_do(world: World):
    """Given a key with a role, its role and projects change at once, and the log says how."""
    admin, bob = await world.person("admin"), await world.person("annotator", "Bob")
    first, second = await world.project(images=1), await world.project(images=1)
    key = await _key(admin, world, role="annotator", project_ids=[str(first.id)])
    path, program = f"/api-keys/{key['id']}", world.program(key["key"])
    task = (await program.post(f"/projects/{first.id}/next"))["task"]["id"]

    changed = await admin.patch(path, {"project_ids": [str(second.id)]})
    assert (changed["role"], changed["project_ids"], changed["key"]) == (
        "annotator",
        [str(second.id)],
        None,
    )
    assert [p["id"] for p in await program.get(f"/orgs/{world.org.id}/projects")] == [
        str(second.id)
    ]
    await world.person("annotator")
    async with session() as db:
        assert (await db.get_one(Task, uid(task))).open_slots == 1, "its open task is free again"
    await admin.patch(path, {"role": "viewer"})
    await program.post(f"/projects/{second.id}/next", expect=403)
    log = (await admin.get(f"/orgs/{world.org.id}/audit"))["items"]
    details = [e["detail"] for e in log if e["action"] == "api_key.changed"]
    assert [(d["was"], d["now"], d["added_to"], d["removed_from"]) for d in details] == [
        ("annotator", "viewer", [], []),
        ("annotator", "annotator", [second.name], [first.name]),
    ]
    await admin.patch(path, {"role": "viewer"})
    again = (await admin.get(f"/orgs/{world.org.id}/audit"))["items"]
    assert len(again) == len(log), "nothing changed"
    await bob.patch(path, {"role": "viewer"}, expect=403)


async def test_changing_a_key_is_limited_to_what_its_maker_may_do(world: World, app):
    """Given keys and people with less than all rights, nobody gives a key more than they have."""
    owner, admin = await world.person("owner"), await world.person("admin")
    keeper = await _role(owner, world, "keys.manage", name="Keeper")
    keeper = await world.person(keeper["key"])
    project = await world.project()
    strong = await _key(owner, world, role="owner")
    weak = await _key(owner, world, role="viewer")
    mine = await _key(admin, world)
    program = world.program((await _key(owner, world, role="admin"))["key"])
    refusals = [
        (admin, strong, {"role": "viewer"}, 403, "exceeds_own_role"),
        (admin, weak, {"role": "owner"}, 403, "exceeds_own_role"),
        (keeper, weak, {"project_ids": []}, 403, "exceeds_own_role"),
        (admin, weak, {"role": "nothing"}, 422, "unknown_role"),
        (admin, weak, {"project_ids": [str(admin.id)]}, 422, "unknown_project"),
        (admin, mine, {"role": "viewer"}, 409, "personal_key"),
        (program, weak, {"role": "admin"}, 403, "needs_sign_in"),
    ]
    for who, key, body, status, code in refusals:
        answer = await who.patch(f"/api-keys/{key['id']}", body, expect=status)
        assert answer["code"] == code, (body, answer)
    async with World(app) as other:
        stranger = await other.person("owner")
        await stranger.patch(f"/api-keys/{weak['id']}", {"role": "admin"}, expect=404)
        elsewhere = {"project_ids": [str(project.id)]}
        theirs = await _key(stranger, other, role="viewer")
        refused = await stranger.patch(f"/api-keys/{theirs['id']}", elsewhere, expect=422)
        assert refused["code"] == "unknown_project"
    await owner.delete(f"/api-keys/{weak['id']}")
    await owner.patch(f"/api-keys/{weak['id']}", {"role": "admin"}, expect=404)


async def test_a_key_opens_the_projects_it_was_added_to(world: World):
    """Given a key with a role that sees only its projects, it finds those it was made for."""
    admin, lead = await world.person("admin"), await world.person("manager")
    mine, other = await world.project(lead), await world.project(lead)
    key = await _key(admin, world, role="annotator", project_ids=[str(mine.id)])
    assert key["project_ids"] == [str(mine.id)]
    program = world.program(key["key"])
    assert [p["id"] for p in await program.get(f"/orgs/{world.org.id}/projects")] == [str(mine.id)]
    await program.get(f"/projects/{other.id}", expect=404)
    [listed] = await admin.get(f"/orgs/{world.org.id}/api-keys")
    assert listed["project_ids"] == [str(mine.id)]
    await _key(admin, world, role="annotator", project_ids=[str(admin.id)], expect=422)
    await _key(admin, world, project_ids=[str(mine.id)], expect=422)


async def test_keys_expire_and_are_private(world: World):
    """Given people without keys.manage, they see and revoke only their own keys."""
    admin, bob = await world.person("admin"), await world.person("annotator")
    cyd = await world.person("annotator")
    await _key(bob, world, role="annotator", expect=403)
    await _key(bob, world, expires_at="2020-01-01T00:00:00", expect=422)
    soon = (datetime.now(UTC) + timedelta(hours=1)).isoformat()
    key = await _key(bob, world, expires_at=soon)
    path = f"/orgs/{world.org.id}/api-keys"
    assert len(await bob.get(path)) == 1 and len(await admin.get(path)) == 1
    assert await cyd.get(path) == []
    await cyd.delete(f"/api-keys/{key['id']}", expect=404)
    async with session() as db:
        (await db.get_one(ApiKey, uid(key["id"]))).expires_at = datetime.now(UTC)
        await db.commit()
    await world.program(key["key"]).get("/me", expect=401)
    await bob.delete(f"/api-keys/{key['id']}")
    other = await _key(bob, world)
    await admin.delete(f"/api-keys/{other['id']}")
    await world.program(other["key"]).get("/me", expect=401)
    assert await admin.get(path) == []


async def test_looking_at_a_member(world: World):
    """Given somebody with open and finished work, managers of people see it; others do not."""
    admin, lead = await world.person("admin"), await world.person("reviewer")
    worker = await world.person("annotator")
    project = await world.project(worker)
    await world.add(ProjectMember(project_id=project.id, user_id=lead.id, role="manager"))
    await worker.post(f"/projects/{project.id}/next")
    yesterday = datetime.now(UTC).date() - timedelta(days=1)
    done = {"project_id": project.id, "user_id": worker.id, "submitted": 4}
    await world.add(DailyStat(**done, day=yesterday, stage="annotate"))
    await world.add(DailyStat(**done, day=yesterday - timedelta(days=40), stage="annotate"))
    path = f"/orgs/{world.org.id}/members/{worker.id}"
    seen = await admin.get(path)
    assert seen["open_tasks"] == 1 and seen["projects"][0]["open_tasks"] == 1
    assert seen["projects"][0]["name"] == project.name and seen["projects"][0]["role"] is None
    assert seen["days"] == [{"day": str(yesterday), "submitted": 4, "reviewed": 0}]
    assert (await worker.get(path))["open_tasks"] == 1
    await lead.get(path, 403)


async def test_who_lets_a_member_in_again(world: World):
    """Given providers, a member's page names the one that lets them in after they are removed."""
    admin, worker = await world.person("admin"), await world.person("annotator")
    path = f"/orgs/{world.org.id}/members/{worker.id}"
    assert (await admin.get(path))["let_in_by"] is None
    row = {"org_id": world.org.id, "protocol": "saml", "config": {}}
    await world.add(SsoConnection(**row, name="Off", enabled=False))
    await world.add(SsoConnection(**row, name="Elsewhere", domains={"other.example": ""}))
    assert (await admin.get(path))["let_in_by"] is None
    await world.add(SsoConnection(**row, name="Okta"))
    assert (await admin.get(path))["let_in_by"] == "Okta"


async def test_the_latest_work_of_a_member(world: World):
    """Given finished tasks, the last ones are shown with what they look like, once each."""
    owner, worker = await world.person("owner"), await world.person("annotator")
    project = await world.project(worker, contents=({"text": "Late boat"}, {"text": "New bridge"}))
    tasks = []
    for _ in range(2):
        tasks.append((await worker.post(f"/projects/{project.id}/next"))["task"]["id"])
        await worker.post(f"/tasks/{tasks[-1]}/submit", {"base_version": 0})
    seen = await owner.get(f"/orgs/{world.org.id}/members/{worker.id}")
    assert [t["task_id"] for t in seen["latest"]] == tasks[::-1]
    assert {t["look"]["preview"] for t in seen["latest"]} == {"Late boat", "New bridge"}
    assert seen["latest"][0]["stage"] == "annotate"


# --- Audit log ---------------------------------------------------------------------------


async def test_the_audit_log_is_filtered_and_paged(world: World):
    """Given changes by two people, the log shows them newest first and filters them."""
    owner, admin = await world.person("owner"), await world.person("admin", "Bob_1")
    role = await _role(owner, world, "data.read")
    await _invite(admin, world, "d@example.com")
    await owner.delete(f"/roles/{role['id']}")
    path = f"/orgs/{world.org.id}/audit"
    log = (await admin.get(path))["items"]
    assert [e["action"] for e in log] == ["role.deleted", "invitation.created", "role.created"]
    assert log[1]["detail"] == {"email": "d@example.com", "role": "annotator"}
    assert log[1]["ip"].startswith("10.") and log[1]["target_type"] == "invitations"

    async def actions(**params: Any) -> list[str]:
        return [e["action"] for e in (await admin.get(path, params=params))["items"]]

    assert await actions(action="role.created") == ["role.created"]
    assert await actions(actor="BOB_1") == ["invitation.created"]
    assert await actions(actor="%") == []
    assert await actions(until=log[1]["created_at"]) == ["role.created"]
    assert await actions(since=log[1]["created_at"]) == ["role.deleted", "invitation.created"]
    assert await actions(until="2020-01-01") == []
    assert await actions(action=["role.created", "role.deleted"]) == [
        "role.deleted",
        "role.created",
    ]
    assert await actions(actor_id=str(admin.id)) == ["invitation.created"]
    assert log[1]["actor_name"] == "Bob_1" and log[1]["target_name"] == "d@example.com"
    assert log[0]["target_name"] is None  # the role is gone; its name is in the detail
    first = await admin.get(path, params={"limit": 2})
    rest = await admin.get(path, params={"limit": 2, "after": first["next"]})
    assert first["items"] + rest["items"] == log and rest["next"] is None


async def test_the_audit_log_tells_what_happened_to_a_project(world: World):
    """Given changes to two projects, the log shows what was done with one of them."""
    owner = await world.person("owner")
    project = await world.project(owner)
    other = await world.project(owner)
    await owner.patch(f"/projects/{other.id}", {"instructions": "Mark every cat"})
    await owner.patch(f"/projects/{project.id}", {"instructions": "Mark every car"})
    export = await owner.post(
        f"/projects/{project.id}/exports", {"name": "Cars", "format": "coco"}, 202
    )
    params = {"project_id": str(project.id)}
    log = await owner.get(f"/orgs/{world.org.id}/audit", params=params)
    said = [(e["action"], e["target_id"]) for e in log["items"]]
    assert said == [("export.created", export["id"]), ("project.updated", str(project.id))]


async def test_the_audit_log_downloads_as_json_lines(world: World, monkeypatch):
    """Given more events than fit in one read, the download has each of them once, in order."""
    monkeypatch.setattr(orgs, "_AUDIT_CHUNK", 3)
    owner = await world.person("owner")
    for n in range(7):
        await _role(owner, world, name=f"Role {n}")
    path = f"/api/v1/orgs/{world.org.id}/audit.jsonl"
    roles = {"action": "role.created"}
    answer = await owner.client.get(path, params=roles)
    events = [json.loads(line) for line in answer.text.splitlines()]
    assert [e["detail"]["name"] for e in events] == [f"Role {n}" for n in range(7)]
    assert "attachment" in answer.headers["content-disposition"]
    log = f"/orgs/{world.org.id}/audit"
    assert events[::-1] == (await owner.get(log, params=roles))["items"]
    later = await owner.client.get(path, params=roles | {"since": events[5]["created_at"]})
    assert len(later.text.splitlines()) == 2
    role = await _role(owner, world, name="=1+1")
    params = {"action": "role.created", "since": events[6]["created_at"]}
    table = await owner.client.get(path.replace("jsonl", "csv"), params=params)
    _, before, last = csv.reader(table.text.splitlines())
    assert "Role 6" in before and "'=1+1" in last and json.loads(last[-2])["name"] == role["name"]
    downloads = (await owner.get(log, params={"action": "audit.downloaded"}))["items"]
    said = [(e["detail"]["format"], sorted(e["detail"]["filters"])) for e in downloads]
    assert said == [
        ("csv", ["action", "since"]),
        ("jsonl", ["action", "since"]),
        ("jsonl", ["action"]),
    ]
    assert {e["actor_id"] for e in downloads} == {str(owner.id)}


async def test_every_change_is_recorded(world: World):
    """Given each kind of change to an organization, the log names all of them."""
    owner, bob = await world.person("owner"), await world.person("viewer", "Bob")
    org = f"/orgs/{world.org.id}"
    await owner.patch(org, {"name": "Acme 2"})
    role = await _role(owner, world)
    await owner.put(f"/roles/{role['id']}", {"name": "Lead", "permissions": ["data.read"]})
    await owner.delete(f"/roles/{role['id']}")
    await _invite(owner, world, "e@example.com")
    pending = await owner.get(f"{org}/invitations")
    await owner.delete(f"/orgs/invitations/{pending[0]['id']}")
    key = await _key(owner, world, role="viewer")
    await owner.delete(f"/api-keys/{key['id']}")
    await owner.patch(f"{org}/members/{bob.id}", {"role": "annotator"})
    await bob.patch("/me", {"name": "Robert"})
    await bob.delete(f"{org}/members/{bob.id}")
    log = [e["action"] for e in (await owner.get(f"{org}/audit"))["items"]]
    assert log[::-1] == [
        "organization.renamed",
        "role.created",
        "role.changed",
        "role.deleted",
        "invitation.created",
        "invitation.withdrawn",
        "api_key.created",
        "api_key.revoked",
        "member.role_changed",
        "account.renamed",
        "member.left",
    ]
