"""Talking with models while labeling. Answers come as a stream, while the models write them."""

from typing import Annotated

from fastapi import APIRouter, Depends, Path
from fastapi.responses import StreamingResponse
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import talking
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.tasks import own_work
from openannotate_server.db import get_db
from openannotate_server.models import Assignment, Project, Stage, Task
from openannotate_server.schemas import In

router = APIRouter(tags=["conversations"])
Db = Annotated[AsyncSession, Depends(get_db)]
Number = Annotated[int, Path(ge=0, description="Of the turn. The first one is 0")]
Own = Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)]

_STREAM = {
    200: {
        "content": {"text/event-stream": {}},
        "description": "Server-sent events, each about one answer. {id, at, text, thinks} is the "
        "text from that character on. {response} is an answer that is complete or has failed. "
        "[DONE] is the last event",
    }
}


class MessageIn(In):
    """The next message of a conversation."""

    number: int = Field(ge=0, description="Of the new turn: how many there are already")
    message: str | None = Field(
        None,
        min_length=1,
        max_length=100_000,
        description="null has the models answer the last message of the item, in the first turn",
    )


class HowItGoesOn(In):
    """Which answer a conversation goes on with after its last turn."""

    chosen: str | None = Field(description="Id of an answer. null leaves it to the comparison")
    rewritten: str | None = Field(
        None, max_length=400_000, description="A better answer than that one, which takes its place"
    )


def _project(grant: Grant[Task]) -> Project:
    assert grant.project is not None
    return grant.project


async def _stream(db: AsyncSession, assignment: Assignment, number: int) -> StreamingResponse:
    await db.close()  # models take their time, and nobody else should wait for a connection
    headers = {"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
    events = talking.follow(assignment.id, number)
    return StreamingResponse(events, headers=headers, media_type="text/event-stream")


@router.post("/tasks/{task_id}/turns", response_class=StreamingResponse, responses=_STREAM)
async def write_message(body: MessageIn, grant: Own, db: Db) -> StreamingResponse:
    """Write to the models, and get their answers while they write them.

    The answers are completed and kept when the connection ends before that. Sending the same
    message with the same number again only shows the answers.
    """
    assignment = await own_work(db, grant, Stage.ANNOTATE)
    await talking.start_turn(db, _project(grant), assignment, body.number, body.message)
    return await _stream(db, assignment, body.number)


@router.get("/tasks/{task_id}/turns/{number}", response_class=StreamingResponse, responses=_STREAM)
async def watch_turn(number: Number, grant: Own, db: Db) -> StreamingResponse:
    """Go on watching the answers of a turn, for example after a page was loaded again."""
    return await _stream(db, await own_work(db, grant, Stage.ANNOTATE), number)


@router.put("/tasks/{task_id}/turns/{number}", status_code=204)
async def choose_answer(number: Number, body: HowItGoesOn, grant: Own, db: Db) -> None:
    """Say which answer the conversation goes on with, or write a better one in its place."""
    assignment = await own_work(db, grant, Stage.ANNOTATE)
    await talking.choose(db, _project(grant), assignment, number, body.chosen, body.rewritten)
    await db.commit()


@router.delete("/tasks/{task_id}/turns/{number}", status_code=204)
async def take_back_message(number: Number, grant: Own, db: Db) -> None:
    """Take back the last message, with its answers and what was said about them."""
    await talking.take_back(db, _project(grant), await own_work(db, grant, Stage.ANNOTATE), number)


@router.post(
    "/tasks/{task_id}/turns/{number}/responses/{response_id}/again",
    response_class=StreamingResponse,
    responses=_STREAM,
)
async def ask_again(number: Number, response_id: str, grant: Own, db: Db) -> StreamingResponse:
    """Ask a model again that failed. The other answers stay."""
    assignment = await own_work(db, grant, Stage.ANNOTATE)
    await talking.ask_again(db, _project(grant), assignment, number, response_id)
    return await _stream(db, assignment, number)
