"""Forgetting a person: nothing says any more who they were, and what they did stays."""

import pytest
from sqlalchemy import text

from openannotate_server import accounts, cli, forgetting
from openannotate_server.accounts import Refused
from openannotate_server.db import session
from openannotate_server.models import (
    ExternalIdentity,
    Job,
    Report,
    SsoConnection,
    User,
)
from openannotate_server.security import hash_password
from tests.world import World, box

PASSWORD = "a password for tests"
ADDRESS = "bo@example.com"


async def _rows_with(word: str) -> list[str]:
    """Return every column of text, JSON or lists in the database that holds a word."""
    columns = """SELECT c.table_name, c.column_name FROM information_schema.columns c
        JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.data_type IN ('text', 'character varying', 'jsonb', 'json', 'ARRAY')"""
    found = []
    async with session() as db:
        for table, column in (await db.execute(text(columns))).all():
            query = f'SELECT count(*) FROM "{table}" WHERE "{column}"::text ILIKE :word'
            if await db.scalar(text(query), {"word": f"%{word}%"}):
                found.append(f"{table}.{column}")
    return found


async def _log(owner, world: World) -> list[dict]:
    return (await owner.get(f"/orgs/{world.org.id}/audit", params={"limit": 200}))["items"]


async def test_nothing_says_who_somebody_was(world: World, capsys):
    """Given an admin with work, keys and a history, only the labels and the numbers stay.

    Another person whose address ends the same way is left alone, and the address is free again.
    """
    owner, bo = await world.person(name="Olive"), await world.person("admin", name="Bo")
    await world.person("annotator", name="Kim")
    here = f"/orgs/{world.org.id}"
    async with session() as db:
        user = await db.get_one(User, bo.id)
        user.name, user.email = "Bodil Fjord", ADDRESS
        user.password_hash = hash_password(PASSWORD)
        db.add(User(email=f"x.{user.email}", name="Somebody Else"))
        db.add(
            User(
                email=f"{user.id}@name.invalid", name=user.email.capitalize(), named_in=world.org.id
            )
        )
        await db.commit()
        old = User(email="4@name.invalid", name="bodilf", named_in=world.org.id)
        db.add(old)
        await db.commit()
    project = await world.project(bo, images=2, review_percent=0)
    called = {"user_id": str(bo.id)}
    assert await owner.put(f"/projects/{project.id}/names/{old.id}", called) == {
        "tasks": 0,
        "left": 0,
    }
    space = await bo.post(f"/projects/{project.id}/next")
    labels = {"base_version": space["work"]["version"], "upserts": [box()]}
    await bo.post(f"/tasks/{space['task']['id']}/submit", labels)
    await bo.post(f"/projects/{project.id}/next")
    await bo.patch("/me", {"name": "Bodil Strand"})
    personal = await bo.post(f"{here}/api-keys", {"name": "Laptop of Bodil Strand"}, 201)
    program = await bo.post(f"{here}/api-keys", {"name": "Nightly", "role": "annotator"}, 201)
    invited = {"emails": ["ask@example.com"], "role": "annotator"}
    await bo.post(f"{here}/invitations", invited, 201)
    provider = SsoConnection(org_id=world.org.id, name="Okta", protocol="oidc", config={})
    await world.add(provider)
    await world.add(ExternalIdentity(connection_id=provider.id, subject="b1", user_id=bo.id))
    said = {"people": [{"id": str(bo.id), "name": "Bodil Strand", "email": ADDRESS}]}
    await world.add(
        Job(
            kind="labels.import",
            payload={"people": {"bodilf": str(bo.id)}},
            org_id=world.org.id,
            result=said,
            error=f"\n{ADDRESS}",
        )
    )
    await world.add(Report(org_id=world.org.id, kind="old", result={ADDRESS: 1}))
    assert len(await _rows_with(ADDRESS)) >= 5 and await _rows_with("Bodil Strand")
    await cli._forget_person(ADDRESS.upper(), sure=True)
    shown = capsys.readouterr().out
    assert "Laptop of Bodil Strand, Nightly" in shown and world.org.name in shown
    label = shown.rsplit(" is now ", 1)[1].strip()
    assert label.startswith("Former member ")

    assert await _rows_with(ADDRESS) == ["users.email"]  # of Somebody Else
    assert await _rows_with("Bodil") == []
    await bo.get("/me", 401)
    for key in (personal, program):
        await world.program(key["key"]).get(f"{here}/projects", 401)
    sign_in = {"email": ADDRESS, "password": PASSWORD}
    await world.visitor().post("/auth/login", sign_in, 401)

    counts = await owner.get(f"{here}/report")
    assert [p["user"]["name"] for p in counts["people"] if p["submitted"] == 1] == [label]
    log = await _log(owner, world)
    theirs = [e for e in log if e["actor_id"] == str(bo.id)]
    assert {e["actor"] for e in theirs} == {label} and {e["ip"] for e in theirs} == {None}
    forgotten = next(e for e in theirs if e["action"] == "account.forgotten")
    assert forgotten["detail"] == {"returned_tasks": 1, "by": "command line"}
    again = {"emails": [ADDRESS], "role": "annotator"}
    assert len(await owner.post(f"{here}/invitations", again, 201)) == 1


async def test_people_are_not_forgotten_by_mistake(world: World, capsys, monkeypatch):
    """Given an unknown address, a last owner or no answer, the command changes nothing."""
    owner, kim = await world.person(name="Olive"), await world.person("annotator", name="Kim")
    with pytest.raises(SystemExit, match="no account for nobody@"):
        await cli._forget_person("nobody@example.com", sure=True)
    with pytest.raises(SystemExit, match="Olive is the only owner of Acme"):
        await cli._forget_person(owner.user.email, sure=True)
    for answer in ("", "yes"):
        monkeypatch.setattr("builtins.input", lambda _, answer=answer: answer)
        with pytest.raises(SystemExit, match="Nothing was changed"):
            await cli._forget_person(kim.user.email, sure=False)
    assert (await kim.get("/me"))["name"] == "Kim"
    monkeypatch.setattr("builtins.input", lambda _: kim.user.email)
    await cli._forget_person(kim.user.email, sure=False)
    assert "Kim" in capsys.readouterr().out
    await kim.get("/me", 401)
    with pytest.raises(Refused, match="no account"):
        await forgetting.forget_person(kim.user.email)


async def test_an_address_that_moved_on_stays_with_its_new_owner(world: World):
    """Given an address that one person gave up and another took, only the first is forgotten.

    The log of an organization that they left before says so too.
    """
    owner, kim = await world.person(name="Olive"), await world.person("annotator", name="Kim")
    given_up = kim.user.email
    await accounts.change_email(given_up, f"new-{given_up}")
    await world.add(User(email=given_up, name="Lou"))
    await accounts.set_disabled(given_up, disabled=True)
    await owner.delete(f"/orgs/{world.org.id}/members/{kim.id}")
    label = await forgetting.forget_person(f"new-{given_up}")
    assert (await _log(owner, world))[0]["action"] == "account.forgotten"
    changed = next(e for e in await _log(owner, world) if e["action"] == "account.email_changed")
    assert (changed["actor"], changed["detail"]["was"], changed["detail"]["now"]) == (label,) * 3
    async with session() as db:
        assert (await accounts.find_person(db, given_up)).name == "Lou"
