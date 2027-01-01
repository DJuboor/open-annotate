"""Outlining a thing in all slices of a medical image by pointing at it, with a connected model.

The model keeps the scan of an open task in a session, as protocol.py describes. The editor sends
what somebody points at and gets the slices that changed. Nothing is stored here: what the person
takes is saved with the other labels of the task.
"""

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Path
from pydantic import BaseModel, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import assist, net
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.assist import open_item
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.labels import Modality
from openannotate_server.models import ModelConnection, Task
from openannotate_server.protocol import Mark, Outlined, Session, SessionRequest
from openannotate_server.schemas import In

router = APIRouter(tags=["models"])

Db = Annotated[AsyncSession, Depends(get_db)]
Mine = Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)]
SessionId = Annotated[str, Path(pattern=r"^[a-zA-Z0-9_-]{16,128}$")]


class OpenScan(In):
    """Which model outlines things in this scan."""

    model_connection_id: uuid.UUID


async def _model(db: AsyncSession, grant: Grant[Task], model_id: uuid.UUID) -> ModelConnection:
    """Return a connected model that outlines things in scans from clicks."""
    model = await db.get(ModelConnection, model_id)
    if model is None or model.org_id != grant.org_id:
        raise Problem(404, "not_found", "Model not found")
    try:
        await assist.know(db, model)
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    able = assist.capabilities_of(model)
    if not any(c.sessions and Modality.VOLUME in c.modalities for c in able):
        why = f"{model.name} does not outline things in medical images from clicks"
        raise Problem(422, "model_cannot_help", why)
    return model


async def _ask(
    db: AsyncSession, model: ModelConnection, path: str, body: Any = None, method: str = "POST"
) -> Any:
    """Ask the model about an open scan.

    Raises:
        Problem: 410 when it does not have the scan open any more, and 502 when it fails.
    """
    await db.close()  # a slow model must not hold a database connection
    try:
        async with net.client(seconds=assist.WAIT_FOR_PERSON) as http:
            return await assist.call(http, model, path, body, method=method)
    except assist.ModelMissing as exc:
        if path == "/sessions":
            raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
        why = "The model closed this scan, because nobody used it for a while"
        raise Problem(410, "scan_closed", why) from exc
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc


def _read[Answer: BaseModel](form: type[Answer], answer: Any, model: ModelConnection) -> Answer:
    try:
        return form.model_validate(answer)
    except ValidationError as exc:
        why = f"{model.name}: The answer does not follow the protocol"
        raise Problem(502, "model_failed", why) from exc


@router.post("/tasks/{task_id}/scan-sessions", status_code=201)
async def open_scan(body: OpenScan, grant: Mine, db: Db) -> Session:
    """Let a model get ready for clicks in the scan of an open task.

    This can take some seconds. The model forgets the scan when nobody uses it for a while.
    """
    item, connection = await open_item(grant, db)
    model = await _model(db, grant, body.model_connection_id)
    wanted = SessionRequest(item=await assist.item_ref(item, connection, model.url))
    answer = await _ask(db, model, "/sessions", wanted.model_dump(mode="json"))
    return _read(Session, answer, model)


@router.post("/tasks/{task_id}/scan-sessions/{session_id}/marks")
async def point_in_scan(
    body: Mark, session_id: SessionId, model_connection_id: uuid.UUID, grant: Mine, db: Db
) -> Outlined:
    """Say that a place belongs to the thing, or not. Returns the slices that changed."""
    model = await _model(db, grant, model_connection_id)
    path = f"/sessions/{session_id}/marks"
    return _read(Outlined, await _ask(db, model, path, body.model_dump(mode="json")), model)


@router.post("/tasks/{task_id}/scan-sessions/{session_id}/undo")
async def undo_in_scan(
    session_id: SessionId, model_connection_id: uuid.UUID, grant: Mine, db: Db
) -> Outlined:
    """Take the last mark back. Returns the slices that changed."""
    model = await _model(db, grant, model_connection_id)
    return _read(Outlined, await _ask(db, model, f"/sessions/{session_id}/undo", {}), model)


@router.post("/tasks/{task_id}/scan-sessions/{session_id}/clear", status_code=204)
async def clear_scan(
    session_id: SessionId, model_connection_id: uuid.UUID, grant: Mine, db: Db
) -> None:
    """Forget all marks, for the next thing in the same scan."""
    model = await _model(db, grant, model_connection_id)
    await _ask(db, model, f"/sessions/{session_id}/clear", {})


@router.delete("/tasks/{task_id}/scan-sessions/{session_id}", status_code=204)
async def close_scan(
    session_id: SessionId, model_connection_id: uuid.UUID, grant: Mine, db: Db
) -> None:
    """Tell the model that nobody needs the scan any more."""
    model = await _model(db, grant, model_connection_id)
    await _ask(db, model, f"/sessions/{session_id}", method="DELETE")
