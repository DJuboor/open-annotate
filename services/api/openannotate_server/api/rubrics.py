"""Writing the criteria that responses to a prompt are graded by, and grading by them."""

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import assist, net, rubrics, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.assist import know, open_item
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.labels import Criterion, LabelSchema
from openannotate_server.models import Project, Task
from openannotate_server.schemas import In, Out

router = APIRouter(tags=["rubrics"])
Db = Annotated[AsyncSession, Depends(get_db)]

# What people are asked who grade by the criteria, see templates/prompt-rubric.yaml.
_MET = {"id": "met", "title": "Does the response do this?", "type": "boolean", "scope": "criterion"}
_GRADING = SchemaChecker(LabelSchema.model_validate({"questions": [_MET]}))


class CriteriaCheck(In):
    """Criteria that somebody is writing, and the model to ask about them."""

    model_connection_id: uuid.UUID
    criteria: list[Criterion] = Field(min_length=1, max_length=50)


class CriteriaMet(Out):
    """Which of the responses at hand do what criteria say."""

    met_by: dict[str, list[str]] = Field(
        description="The ids of the responses for each criterion that the model answered about"
    )


@router.post("/tasks/{task_id}/criteria/check")
async def check_criteria(
    body: CriteriaCheck, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> CriteriaMet:
    """Ask a model which responses of the open task meet criteria that are being written.

    It is asked once for each criterion, as it is when it grades by them later. A criterion that
    all responses meet, or none, tells them apart as little as no criterion.
    """
    item, connection = await open_item(grant, db)
    content: dict[str, Any] = item.content or {}
    if not content.get("responses"):
        raise Problem(422, "no_responses", "This prompt has no responses to look at")
    model = await assist.model_of(db, body.model_connection_id)
    if model is None or model.org_id != grant.org_id:
        raise Problem(404, "not_found", "Model not found")
    assert grant.project is not None
    await know(db, model)
    plan = assist.plan_question(model, grant.project, _GRADING, "classify", [])
    plan.min_confidence, plan.soon = 0, True
    await db.close()  # a slow model must not hold a database connection
    item.content = content | {"rubric": [c.model_dump(exclude_none=True) for c in body.criteria]}
    try:
        async with net.client(seconds=assist.WAIT_FOR_PERSON) as http:
            labels, _ = await assist.ask(http, plan, item, connection)
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    met_by: dict[str, list[str]] = {}
    for label in labels:
        _, response, _, criterion = label.data["target"].split("/")
        met = met_by.setdefault(criterion, [])
        if label.data["value"]:
            met.append(response)
    return CriteriaMet(met_by=met_by)


@router.get("/projects/{project_id}/criteria/tags")
async def list_criteria_tags(
    grant: Annotated[Grant[Project], allow(Project, P.TASK_ANNOTATE)], db: Db
) -> list[str]:
    """List the tags that the criteria of a project have so far, the most frequent first."""
    schema = (await work.checker_for(db, grant.row)).schema
    return await rubrics.used_tags(db, grant.row.id, rubrics.question_in(schema))


class RubricDataset(Out):
    """The dataset in which people grade by the criteria that others wrote."""

    id: uuid.UUID
    name: str
    item_count: int


@router.post("/projects/{project_id}/rubrics/dataset", status_code=201)
async def make_rubric_dataset(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> RubricDataset:
    """Make a dataset of the items whose criteria are finished, each with its own criteria.

    They are copies: who changes the criteria here later changes nothing for those who grade.
    """
    project = grant.row
    if not grant.can(P.DATA_WRITE):
        raise Problem(403, "forbidden", "This makes a dataset. It needs the data.write permission")
    schema = (await work.checker_for(db, project)).schema
    dataset = await rubrics.make_dataset(db, project, rubrics.question_in(schema), grant.user.id)
    record(db, grant.org_id, grant.caller, "dataset.created", dataset, name=dataset.name)
    await db.commit()
    return RubricDataset(id=dataset.id, name=dataset.name, item_count=dataset.item_count)
