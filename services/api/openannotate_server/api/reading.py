"""Pages that models read: what the blocks they find become, and the words of scans."""

from typing import Annotated

from fastapi import APIRouter, Depends, Path
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import net, page_words, reading, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.assist import open_item
from openannotate_server.assist import WAIT_FOR_PERSON, ModelError, capabilities_of
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.labels import Modality
from openannotate_server.models import ModelConnection, Project, Task
from openannotate_server.schemas import Out

router = APIRouter(tags=["models"])
Db = Annotated[AsyncSession, Depends(get_db)]


class BlockOut(Out):
    """Something that a model finds on pages, and what it becomes in a project."""

    id: str = Field(description="What the model calls it")
    name: str
    description: str | None
    class_id: str | None = Field(description="The class it becomes. null leaves it out")
    is_guess: bool = Field(description="By the names, because nobody has decided it")


@router.get("/projects/{project_id}/blocks")
async def list_blocks(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> list[BlockOut]:
    """List what connected models find on pages, and which class each becomes in a project.

    Empty in projects that are not about documents, and without such a model. To decide it, send
    workflow.blocks with PATCH /projects/{project_id}.
    """
    project = grant.row
    if project.modality != Modality.DOCUMENT:
        return []
    models = await db.scalars(select(ModelConnection).where(ModelConnection.org_id == grant.org_id))
    known = {
        hint.id: hint
        for model in models
        for able in capabilities_of(model)
        if able.task == "layout"
        for hint in able.classes
    }
    if not known:
        return []
    kept = work.workflow_of(project).blocks
    schema = (await work.checker_for(db, project)).schema
    blocks = reading.classes_for(schema, list(known.values()), kept)
    return [
        BlockOut(
            id=hint.id,
            name=hint.name,
            description=hint.description,
            class_id=blocks[hint.id],
            is_guess=blocks[hint.id] != kept.get(hint.id, ""),
        )
        for hint in [*known.values(), reading.LIST_ITEM]
    ]


@router.post("/tasks/{task_id}/pages/{page}/words")
async def find_words_of_page(
    page: Annotated[int, Path(ge=0)],
    grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)],
    db: Db,
) -> list[page_words.Word]:
    """Find the words of a page that has no text with it, and keep them with the document.

    Each is [x, y, width, height, text, joined, turn] in points, in the order of reading. Joined,
    it follows the word before it without a space. Turn is the way it runs: 0 to the right, 1 down,
    2 to the left and 3 up.
    """
    item, connection = await open_item(grant, db)
    if item.modality != Modality.DOCUMENT or page >= (item.page_count or 0):
        raise Problem(404, "not_found", f"There is no page {page + 1} here")
    model = await page_words.model_for(db, grant.org_id)
    if model is None:
        raise Problem(
            422,
            "no_model",
            "No connected model recognizes text. Whoever manages the organization can connect the "
            "model server on the Models page",
        )
    await db.close()  # a slow model must not hold a database connection
    if words := (await page_words.of(item)).get(str(page)):
        return words
    try:
        async with net.client(seconds=WAIT_FOR_PERSON) as http:
            words = await page_words.find(http, model, item, connection, page)
    except ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    await page_words.keep(item, {str(page): words})
    return words
