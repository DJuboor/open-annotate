"""A public demo, in which everybody who comes gets a copy of the invented work for themselves.

OA_DEMO_VISITORS makes an installation one, and nothing else. `prepare` has demo.py invent the work,
keeps it as text in data_dir, and empties the database again. From then on nobody signs in: one
click copies the whole organization, with its people and files, and the visitor owns the copy. So
they see all of the product, nobody sees what others wrote, and it is deleted when they leave.

Whatever people try, it stays cheap for whoever pays for the machine:
    - There are only so many copies at a time.
    - Of all that changes something, visitors may do what MAY names. The rest is refused: whatever
      brings in data, reaches other computers, sends mail, opens doors such as API keys, or has
      models compute for long.
    - What a visitor sends is counted, and ends at a limit.
"""

import asyncio
import base64
import io
import json
import logging
import re
import secrets
import shutil
import uuid
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from functools import cache
from pathlib import Path
from typing import Annotated, Any

from fastapi import Depends, Request
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.accounts import Refused, no_accounts
from openannotate_server.auth import COOKIE
from openannotate_server.batches import unpack
from openannotate_server.config import cfg_get, data_dir
from openannotate_server.db import get_db, session
from openannotate_server.errors import Problem
from openannotate_server.models import Base, Item, Membership, Organization, Session, Task, User
from openannotate_server.queue import periodic
from openannotate_server.response_order import order_of
from openannotate_server.security import hash_token

log = logging.getLogger(__name__)
LASTS = timedelta(hours=3)
_AWAY = timedelta(minutes=15)  # without a request, after which a visitor makes room for others
_AT_ONCE = 2_000_000  # bytes in one request
_IN_ALL = 30_000_000  # bytes from one visitor
# What visitors may do, by the names of the routes. A new route is refused until it is here.
MAY = {
    # Asking, where the question is too long for an address.
    "query_items", "count_items", "get_matching_items", "get_usage", "get_tags",
    "download_items_csv", "get_spread", "search_items", "count_spare_duplicates", "find_on_map",
    "get_items_on_map", "get_example_of_choice", "refine_area", "find_on_project_map",
    "get_tasks_on_map", "count_chosen_tasks", "query_tasks", "query_task_cards", "read_tasks",
    "count_effect", "count_pieces", "preview_export", "check_splits", "list_what_to_keep_together",
    "read_code", "convert_label_studio_config",
    # Labeling, reviewing, and talking about it.
    "take_next_task", "take_page_of_tasks", "submit_answers", "claim_task", "save_annotations",
    "submit_task", "take_back_task", "change_task", "skip_task", "release_task", "accept_task",
    "return_task", "start_from", "settle", "undo_settling", "label_area", "undo_label_area",
    "add_comment", "see_comments", "update_comment", "delete_comment",
    # Leading projects and people, with the data that is there.
    "create_project", "update_project", "delete_project", "add_project_members",
    "put_project_member", "remove_project_member", "create_batch", "update_batch", "delete_batch",
    "edit_tasks", "set_gold", "clear_gold", "put_name", "change_learned", "answer_the_rest",
    "compare_suggestions", "accept_suggestions", "recompute_quality", "create_ontology",
    "update_ontology", "delete_ontology", "discard_draft", "publish_ontology", "move_to_version",
    "move_all_to_version", "update_dataset", "edit_items", "update_item", "restore_items",
    "keep_duplicates", "unkeep_duplicates", "edit_duplicates", "create_export", "delete_export",
    "cancel_job", "update_members", "update_member", "remove_member", "create_role", "update_role",
    "delete_role",
    # Coming and going, their name, and the clock of their computer.
    "visit_demo", "log_out", "update_me", "set_clock",
}  # fmt: skip
# What these make is much larger than what is sent, so they count as this many bytes.
_COUNTS_AS = {
    "create_export": 3_000_000,
    "create_project": 500_000,
    "create_batch": 500_000,
    "label_area": 500_000,
    "answer_the_rest": 500_000,
}
_COUNTS_AT_LEAST = 2_000  # because every change leaves some rows

_NAME = "name-of-the-copy"
# What is different in every copy.
_DIFFERENT = re.compile(
    r"([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"  # ids
    r'|(?<="tasks": ")[\w+/]+=*(?=")'  # many ids, as doubts.py packs them
    r"|\d{4}-\d\d-\d\d(?=[ T]\d\d:\d\d:)"  # the day of a moment
    r"|(?<![^\t\n])\d{4}-\d\d-\d\d(?=[\t\n])"  # a column that is a day
    rf"|{_NAME})"
)
# Only these are ever deleted, whatever somebody sets OA_DEMO_VISITORS for.
_IS_COPY = Organization.settings.has_key("demo")
_one_at_a_time = asyncio.Lock()
_sent: Counter[uuid.UUID] = Counter()  # bytes, by the account of a visitor


def places() -> int:
    """Return how many visitors can be here at a time. Zero: this is no public demo."""
    return int(cfg_get("demo", "visitors"))


async def refuse_the_rest(request: Request, db: Annotated[AsyncSession, Depends(get_db)]) -> None:
    """Let visitors do only what MAY names, and only so much of it."""
    if not places() or request.method in {"GET", "HEAD", "OPTIONS"}:
        return
    name = request.scope["route"].name
    if name not in MAY:
        raise Problem(
            403,
            "not_in_demo",
            "This is switched off in the public demo. In an installation of your own it works",
        )
    size = int(request.headers.get("content-length") or 0)
    if size > _AT_ONCE or "transfer-encoding" in request.headers:
        raise Problem(413, "too_large", "This is more than the public demo takes at once")
    token = hash_token(request.cookies.get(COOKIE, ""))
    visitor = await db.scalar(select(Session.user_id).where(Session.token_hash == token))
    if visitor is None:
        return
    _sent[visitor] += max(size, _COUNTS_AS.get(name, _COUNTS_AT_LEAST))
    if _sent[visitor] > _IN_ALL:
        raise Problem(
            429,
            "demo_used_up",
            "You have done more than the public demo allows. Sign out, and open a new copy",
        )


# --- The invented work, as text ------------------------------------------------------------


def _text() -> Path:
    return data_dir() / "demo.json"


@cache
def _kept() -> dict[str, Any]:
    return json.loads(_text().read_text())


async def _driver(db: AsyncSession) -> Any:
    """Return the connection of asyncpg, which reads and writes whole tables as text."""
    return (await (await db.connection()).get_raw_connection()).driver_connection


async def prepare() -> None:
    """Invent the work that visitors get copies of, unless that was done before.

    Raises:
        Refused: If the installation has accounts, which could not sign in any more.
    """
    from openannotate_server import demo  # which needs the routes, and those need this module

    if _text().exists():
        return
    async with session() as db:
        if not await no_accounts(db):
            raise Refused(
                "OA_DEMO_VISITORS makes a public demo of an empty installation, and this one has "
                "accounts. Remove the setting, or choose another OA_DATA_DIR and database"
            )
    log.info("Inventing the work that visitors see. This takes a minute or two")
    await _keep(await demo.fill(secrets.token_urlsafe()))


async def _keep(to_try: list[dict[str, str]]) -> None:
    """Move everything that is in this installation into the text, with what to try first."""
    async with session() as db:
        await db.execute(text("TRUNCATE sessions, rate_limits"))  # nobody is signed in to a copy
        is_copy = Organization.settings.concat({"demo": to_try})
        await db.execute(update(Organization).values(slug=_NAME, settings=is_copy))
        await db.execute(update(User).values(email=func.replace(User.email, "@", f"+{_NAME}@")))
        driver, tables = await _driver(db), []
        for table in Base.metadata.sorted_tables:
            rows, columns = io.BytesIO(), table.columns.keys()
            await driver.copy_from_table(table.name, output=rows, columns=columns, format="text")
            tables.append((table.name, columns, _DIFFERENT.split(rows.getvalue().decode())))
        compared = select(Task.id, Item.content).join(Item, Item.id == Task.item_id)
        compared = await db.execute(compared.where(Item.content.has_key("responses")))
        kept = {
            "org_id": str(await db.scalar(select(Organization.id))),
            "owner_id": str(await db.scalar(select(User.id).order_by(User.id).limit(1))),
            "tables": tables,  # their names and columns, and the text of all rows in pieces
            "different": sorted({found for *_, pieces in tables for found in pieces[1::2]}),
            "compared": {str(task_id): content for task_id, content in compared},
        }
        await db.execute(text("TRUNCATE organizations, users CASCADE"))
        await db.commit()
    _text().write_text(json.dumps(kept))
    _kept.cache_clear()


# --- A copy of it for everybody ------------------------------------------------------------


async def begin(db: AsyncSession) -> User:
    """Make a copy for a visitor, and return the account that owns it. The caller commits.

    Raises:
        Problem: If all places are taken.
    """
    async with _one_at_a_time:
        if (await db.scalar(select(func.count(Organization.id)).where(_IS_COPY)) or 0) >= places():
            message = "All places in the demo are taken. Try again in a few minutes"
            raise Problem(503, "demo_full", message)
        kept, new = _kept(), _new_names()
        driver = await _driver(db)
        for table, columns, pieces in kept["tables"]:
            whole = pieces.copy()
            whole[1::2] = [new[found] for found in pieces[1::2]]
            rows = io.BytesIO("".join(whole).encode())
            await driver.copy_to_table(table, source=rows, columns=columns, format="text")
        await asyncio.to_thread(_link_files, kept["org_id"], new)
        return await db.get_one(User, uuid.UUID(new[kept["owner_id"]]))


def _new_names() -> dict[str, str]:
    """Return what stands in a new copy for everything that is different in it.

    All of it is moved in time, so that the last day of the invented work is today.
    """
    invented = datetime.fromtimestamp(_text().stat().st_mtime, UTC)
    later, key = timedelta(days=(datetime.now(UTC) - invented).days), secrets.randbits(32)
    new, packed = {_NAME: f"{key:08x}"}, []
    for found in _kept()["different"]:
        if len(found) == 10:  # a day
            new[found] = (date.fromisoformat(found) + later).isoformat()
        elif len(found) == 36:  # an id
            new[found] = _new_id(found, later, key)
        elif found != _NAME:
            packed.append(found)
    for task_id, content in _kept()["compared"].items():
        # What people wrote names the responses by letters, which follow from the id of the task.
        letters = order_of(uuid.UUID(task_id), content)
        while order_of(uuid.UUID(new[task_id]), content) != letters:
            new[task_id] = new[task_id][:28] + secrets.token_hex(4)
    for found in packed:
        ids = (uuid.UUID(new[str(i)]) for i in unpack(base64.b64decode(found)))
        new[found] = base64.b64encode(b"".join(i.bytes for i in ids)).decode()
    return new


def _new_id(found: str, later: timedelta, key: int) -> str:
    """Return another id for each key. They stay in order, and the time in them moves as well."""
    begins = found[:28]
    if found[14] == "7":
        moment = int(found[:8] + found[9:13], 16) + later // timedelta(milliseconds=1)
        begins = f"{moment >> 16:08x}-{moment & 0xFFFF:04x}{found[13:28]}"
    return f"{begins}{int(found[28:], 16) ^ key:08x}"


def _files() -> Path:
    return data_dir() / "files"


def _link_files(org_id: str, new: dict[str, str]) -> None:
    """Give a copy all files. They take no room, because each only gets a second name."""
    for file in (_files() / org_id).rglob("*"):
        if file.is_file():
            path = str(file.relative_to(_files()))
            copy = _files() / _DIFFERENT.sub(lambda found: new.get(found[0], found[0]), path)
            copy.parent.mkdir(parents=True, exist_ok=True)
            copy.hardlink_to(file)


@periodic(timedelta(minutes=1))
async def end_visits() -> None:
    """Delete the copies of visitors who signed out, or whose time is over.

    When all places are taken, whoever has done nothing for a while makes room for others.
    """
    if not places():
        return
    now = datetime.now(UTC)
    async with session() as db:
        copies = (await db.scalars(select(Organization).where(_IS_COPY))).all()
        here = select(Membership.org_id).join(Session, Session.user_id == Membership.user_id)
        here = here.where(
            Session.expires_at > now,
            Session.last_seen_at > now - (_AWAY if len(copies) >= places() else LASTS),
        )
        stay = set(await db.scalars(here))
        for org in copies:
            if org.id in stay:
                continue
            people = User.email.endswith(f"+{org.slug}@example.com")
            for visitor in await db.scalars(select(User.id).where(people)):
                _sent.pop(visitor, None)
            await db.execute(delete(Organization).where(Organization.id == org.id))
            await db.execute(delete(User).where(people))
            await db.commit()
            await asyncio.to_thread(shutil.rmtree, _files() / str(org.id), ignore_errors=True)
