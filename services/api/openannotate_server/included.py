"""Models that belong to the installation: every organization has them without connecting anything.

Whoever starts a model server together with the product, such as `just up --models` and the Helm
chart, names it in the settings (`models` in config.yaml). Upkeep connects it in every
organization, asks it again until it answers, and every hour after that. An administrator can
disconnect it or connect it another way, and that stays: the organization remembers that it had it.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import ColumnElement, DateTime, cast, func, or_, select, update
from sqlalchemy.dialects.postgresql import JSONB

from openannotate_server import assist, training
from openannotate_server.config import cfg_get
from openannotate_server.db import session
from openannotate_server.models import AuditEvent, ModelConnection, Organization, new_id
from openannotate_server.queue import periodic
from openannotate_server.security import encrypt

_LOOK = timedelta(seconds=10)  # somebody may be waiting for the first start to end
_AFTER_FAILURE = timedelta(minutes=1)
_OTHERWISE = timedelta(hours=1)
_STARTED = datetime.now(UTC)  # the settings and the server may be others than before
_DOWNLOADS = ModelConnection.config["downloading"].astext.is_not(None)


@dataclass(frozen=True)
class Included:
    """A model that the settings name."""

    id: str  # under which an organization remembers it, and its connection is found
    name: str
    kind: str
    url: str
    key: str | None = None


def _in_settings() -> list[Included]:
    server, language = cfg_get("models", "server"), cfg_get("models", "language")
    key = cfg_get("models", "server_key") or None
    found = []
    if server:
        found.append(Included("server", "Model server", "http", server, key))
    if organs := cfg_get("models", "organs"):
        found.append(Included("organs", "Organs", "http", organs, key))
    if language:
        found.append(Included("language", "Language model", "openai", language))
    return found


def is_included(model: ModelConnection) -> bool:
    """Return whether the settings look after a connection."""
    return "included" in model.config


@periodic(_LOOK)
async def connect_included() -> None:
    """Connect what the settings name where it is missing, and ask what is due how it is doing."""
    for wanted in _in_settings():
        await _connect(wanted)
        await _check(wanted)
    await _follow_downloads()


async def _connect(wanted: Included) -> None:
    """Connect a model in the organizations that never had it."""
    async with session() as db:
        # Another worker that does the same takes the other organizations, or none.
        missing = (
            select(Organization)
            .where(
                Organization.deleted_at.is_(None),
                ~Organization.settings.contains({"included_models": [wanted.id]}),
            )
            .with_for_update(skip_locked=True)
        )
        orgs = (await db.scalars(missing)).all()
        if not orgs:
            return
        query = select(ModelConnection).where(ModelConnection.org_id.in_([o.id for o in orgs]))
        models = (await db.scalars(query)).all()
        for org in orgs:
            had = org.settings.get("included_models", [])
            org.settings = org.settings | {"included_models": [*had, wanted.id]}
            mine = [m for m in models if m.org_id == org.id]
            if same := [m for m in mine if _is_same(m, wanted)]:
                for model in same:  # a person was faster, and looks after it
                    if wanted.key and not model.secret:  # the server may ask for one since then
                        model.secret = encrypt(wanted.key)
                continue
            model = ModelConnection(
                id=new_id(),
                org_id=org.id,
                name=_free_name(wanted.name, {m.name for m in mine}),
                kind=wanted.kind,
                url=wanted.url,
                config={"included": wanted.id},
                secret=encrypt(wanted.key) if wanted.key else None,
            )
            db.add_all([model, _event(model)])
        await db.commit()


def _is_same(model: ModelConnection, wanted: Included) -> bool:
    is_address = model.url.rstrip("/") == wanted.url.rstrip("/")
    return is_address and model.kind == wanted.kind and "trained" not in model.config


def _free_name(name: str, taken: set[str]) -> str:
    """Return the name, or with a number: suggestions are told apart by the name of their model."""
    n, free = 1, name
    while free in taken:
        n += 1
        free = f"{name} {n}"
    return free


def _event(model: ModelConnection) -> AuditEvent:
    return AuditEvent(
        org_id=model.org_id,
        actor="The settings of the server",
        action="model.created",
        target_type=ModelConnection.__tablename__,
        target_id=model.id,
        detail={"name": model.name, "url": model.url},
    )


async def _find(*which: ColumnElement[bool]) -> Sequence[ModelConnection]:
    query = select(ModelConnection).join(Organization, Organization.id == ModelConnection.org_id)
    async with session() as db:
        return (await db.scalars(query.where(Organization.deleted_at.is_(None), *which))).all()


async def _check(wanted: Included) -> None:
    """Ask a model once for all organizations whose connection is due, and keep its answer."""
    config = ModelConnection.config
    is_this = config.contains({"included": wanted.id})
    checked = cast(config["checked_at"].astext, DateTime(timezone=True))
    due = or_(
        checked.is_(None),
        checked < max(_STARTED, datetime.now(UTC) - _OTHERWISE),
        config["problem"].astext.is_not(None) & (checked < func.now() - _AFTER_FAILURE),
        _DOWNLOADS,
    )
    models = await _find(is_this, due)
    if not models:
        return
    asked = ModelConnection(
        kind=wanted.kind,
        url=wanted.url,
        config={},
        secret=encrypt(wanted.key) if wanted.key else None,
    )
    try:
        found = await assist.check(asked)
    except assist.ModelError as exc:
        found = {"problem": str(exc)}
    async with session() as db:
        await db.execute(
            update(ModelConnection)
            .where(
                ModelConnection.id.in_([m.id for m in models]),
                is_this,  # whoever changed the address in the meantime looks after it
            )
            .values(
                config=config.op("||")(cast(assist.as_checked(found), JSONB)),
                url=asked.url,
                secret=asked.secret,
            )
            .execution_options(synchronize_session=False)
        )
        await db.commit()
        if found.get("made"):
            for before in models:
                is_found_again = not before.config.get("checked_at") or before.config["problem"]
                if not is_found_again and before.url == asked.url:
                    continue
                if server := await db.get(ModelConnection, before.id):
                    await training.tie(db, server)


async def _follow_downloads() -> None:
    """Ask servers that people connected while those were still downloading."""
    for model in await _find(_DOWNLOADS, ~ModelConnection.config.has_key("included")):
        try:
            found = await assist.check(model)
        except assist.ModelError as exc:
            found = {"problem": str(exc)}
        async with session() as db:
            await assist.remember(db, model, found)
