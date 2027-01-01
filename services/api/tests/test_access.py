"""Every route is public on purpose, about the caller only, or checks access to what it names."""

import re
import uuid
from importlib import import_module
from pkgutil import iter_modules

import pytest
from fastapi.routing import APIRoute

from openannotate_server import api
from openannotate_server.access import BUILT_IN_ROLES, param_name
from openannotate_server.models import (
    ApiKey,
    Batch,
    Comment,
    Export,
    Invitation,
    Item,
    Job,
    ModelConnection,
    OntologyVersion,
    Role,
    SsoConnection,
    StorageConnection,
    Task,
    Webhook,
    new_id,
)
from tests.world import World, box

# Nobody is signed in yet, or the token or signature in the address is the permission.
PUBLIC = {
    "auth_status",
    "set_up",
    "log_in",
    "request_reset",
    "preview_reset",
    "reset_password",
    "preview_invitation",
    "accept_invitation",
    "preview_new_email",
    "confirm_new_email",
    "find_sso",
    "start_sso",
    "finish_oidc",
    "finish_saml",
    "saml_metadata",
    "complete_saml",
    "read_file",
    "read_tile",
    "write_file",
}
# These concern nobody but the caller, or are the same for everybody.
OWN = {
    "confirm_mfa",
    "log_out",
    "get_me",
    "update_me",
    "set_clock",
    "change_password",
    "change_email",
    "start_mfa",
    "enable_mfa",
    "disable_mfa",
    "list_sessions",
    "end_session",
    "create_org",
    "list_my_work",
    "list_my_answers",
    "list_my_finished_tasks",
    "list_my_tasks",
    "list_templates",
    "list_samples",
    "get_sample_file",
    "get_sample_picture",
    "read_code",
    "list_formats",
    "list_browser_models",
    "read_browser_model",
    "list_event_types",
    "check_built_in_model",
}

ROUTES = [
    route
    for module in iter_modules(api.__path__)
    for route in import_module(f"openannotate_server.api.{module.name}").router.routes
    if isinstance(route, APIRoute)
]


def grant_of(route: APIRoute):
    """Return the model and permission a route checks, or None."""
    waiting = [route.dependant]
    while waiting:
        dependant = waiting.pop()
        if found := getattr(dependant.call, "grants", None):
            return found
        waiting += dependant.dependencies
    return None


GUARDED = [r for r in ROUTES if grant_of(r)]


def test_every_route_is_guarded_or_listed():
    """Given a new route, it needs a grant, or a reason in one of the lists above."""
    open_routes = {r.name for r in ROUTES if not grant_of(r)}
    assert open_routes == PUBLIC | OWN
    names = [r.name for r in ROUTES]
    assert len(set(names)) == len(names), "operation ids come from function names"


async def _one_of_everything(world: World) -> dict[str, uuid.UUID]:
    """Fill an organization with one row of every kind a path can name."""
    from sqlalchemy import select

    from openannotate_server.db import session

    owner = await world.person("owner")
    project = await world.project(images=1, review_percent=0)
    org = {"org_id": world.org.id}
    async with session() as db:
        task = await db.scalar(select(Task).where(Task.project_id == project.id))
    rows = [
        Batch(project_id=project.id, name="b"),
        Comment(project_id=project.id, task_id=task.id, author_id=owner.id, body="hi"),
        Export(
            project_id=project.id,
            name="e",
            format="coco",
            ontology_version_id=project.ontology_version_id,
        ),
        Job(**org, kind="nothing", state="succeeded"),
        Webhook(**org, url="https://example.com", secret=b"x", events=["task.completed"]),
        ModelConnection(**org, name="m", kind="http", url="https://example.com"),
        StorageConnection(**org, name="s", provider="s3", bucket="b"),
        SsoConnection(**org, name="sso", protocol="oidc", config={}),
        Invitation(
            **org,
            email="a@example.com",
            role="annotator",
            token_hash=uuid.uuid4().hex,
            expires_at=project.created_at,
        ),
        Role(**org, key=uuid.uuid4().hex, name="r", permissions=[]),
        ApiKey(**org, name="k", prefix="oa_", token_hash=uuid.uuid4().hex, user_id=owner.id),
    ]
    ids = {param_name(type(row)): (await world.add(row)).id for row in rows}
    async with session() as db:
        version = await db.get(OntologyVersion, project.ontology_version_id)
        item = await db.get(Item, task.item_id)
    return ids | {
        "org_id": world.org.id,
        "project_id": project.id,
        "task_id": task.id,
        "item_id": item.id,
        "dataset_id": item.dataset_id,
        "ontology_id": version.ontology_id,
    }


def _address(route: APIRoute, ids: dict[str, uuid.UUID]) -> str:
    return "/api/v1" + re.sub(r"\{(\w+)\}", lambda m: str(ids.get(m[1], new_id())), route.path)


async def test_outsiders_cannot_reach_anything(app, world: World):
    """Given ids of another organization, every route answers 404, even to its owner."""
    ids = await _one_of_everything(world)
    async with World(app) as other:
        outsider = await other.person("owner", "Mallory")
        for route in GUARDED:
            for method in route.methods:
                response = await outsider.client.request(method, _address(route, ids))
                assert response.status_code == 404, f"{method} {route.path}: {response.text}"


async def test_strangers_are_asked_to_sign_in(world: World):
    """Given no session, every guarded route answers 401."""
    ids = await _one_of_everything(world)
    client = world.client()
    for route in GUARDED:
        for method in route.methods:
            response = await client.request(method, _address(route, ids))
            assert response.status_code == 401, f"{method} {route.path}: {response.text}"


@pytest.mark.parametrize("role", ["annotator", "reviewer", "viewer", "guest", "manager", "admin"])
async def test_roles_are_limited_to_their_permissions(world: World, role: str):
    """Given a member whose role lacks a permission, routes that need it refuse them."""
    ids = await _one_of_everything(world)
    member = await world.person(role)
    for route in GUARDED:
        _, permission = grant_of(route)
        if permission in BUILT_IN_ROLES[role]:
            continue
        for method in route.methods:
            response = await member.client.request(method, _address(route, ids))
            assert response.status_code in (403, 404), f"{method} {route.path}: {response.text}"


async def test_everything_opens_west_of_greenwich(world: World):
    """Given an owner in New York who finished a task, no address answers with a mistake."""
    ids = await _one_of_everything(world)
    owner = await world.person("owner")
    await owner.put("/me/clock", {"utc_offset": -300}, expect=204)
    await owner.post(f"/projects/{ids['project_id']}/next", {})
    await owner.post(f"/tasks/{ids['task_id']}/submit", {"base_version": 0, "upserts": [box()]})
    for route in ROUTES:
        if "GET" in route.methods:
            answer = await owner.client.get(_address(route, ids))
            assert answer.status_code < 500, f"{route.path}: {answer.text}"


async def test_nothing_tells_a_guest_who_labels(world: World):
    """Given a project that somebody labeled and wrote about, no address that a guest can open has
    their name.
    """
    ann, rosa = await world.person("annotator", "Annabella"), await world.person("guest", "Rosa")
    project = await world.project(ann, rosa, images=2, review_percent=0)
    for _ in range(2):
        task_id = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
        await ann.post(f"/tasks/{task_id}/comments", {"body": "Is it a van?"}, expect=201)
        await ann.post(f"/tasks/{task_id}/submit", {"base_version": 0, "upserts": [box()]})
    ids = {"org_id": world.org.id, "project_id": project.id, "task_id": uuid.UUID(task_id)}
    opened = set()
    for route in ROUTES:
        if "GET" in route.methods:
            answer = await rosa.client.get(_address(route, ids))
            if answer.status_code == 200:
                opened.add(route.name)
                told = {str(ann.id), ann.user.name, ann.user.email}
                assert not [word for word in told if word in answer.text], route.path
    assert {"open_task", "list_comments", "get_project_stats"} <= opened
