"""What a project's own model learned from people, and letting it help. See learning.py."""

import uuid
from collections import Counter
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from pydantic import Field
from sqlalchemy import exists, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import firstpass, learned, learning, search, suggestions, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.alike import ways_of
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.items import datasets_of
from openannotate_server.labels import LabelSchema, Question
from openannotate_server.models import (
    Dataset,
    Job,
    JobState,
    LearnedModel,
    ModelConnection,
    Project,
    Task,
)
from openannotate_server.queue import enqueue
from openannotate_server.schemas import In, JobOut, Out, Percent
from openannotate_server.tasklist import TaskFilter, TaskRow, task_rows

router = APIRouter(tags=["models"])
Db = Annotated[AsyncSession, Depends(get_db)]

_LATELY = 100
_MIXUPS = 6
_PICTURES = 4
_CHECKED = 20  # percent, when nobody chose


class LearnedPoint(Out):
    """How often it was right about items it had not seen, after it had learned some answers."""

    answers: int = Field(description="That it had learned from by then")
    compared: int
    right: int


class LearnedMixup(Out):
    """Something it confuses."""

    said: str
    people: str
    count: int
    tasks: list[TaskRow] = Field(description="Some of them")


class LearnedQuestion(Out):
    """How well a project's own model answers one question."""

    id: str
    title: str
    compared: int = Field(description="The last answers of people that it had not seen, up to 100")
    right: int
    usual: str | None = Field(description="What people answered most often")
    usual_count: int = Field(description="How many of the last answers that was")
    is_better: bool = Field(
        description="It does better than somebody who always gives the most frequent answer"
    )
    curve: list[LearnedPoint]
    mixups: list[LearnedMixup]


class LearnedRest(Out):
    """What it could finish of what is left, so that people agree with 95 of 100 at least."""

    open: int
    share: float
    agreed: int
    compared: int = Field(description="Items of people that it was as sure of")


class Pupil(Out):
    """A connected model that learns along."""

    id: uuid.UUID
    name: str
    taught: int = Field(description="Finished items it got so far")
    problem: str | None = Field(description="Why it did not take the last ones")


class ProjectLearned(Out):
    """What a project's own model learned, and what it is used for."""

    can_learn: bool = Field(description="The project has questions with fixed answers about items")
    needed: int = Field(description="Finished items it takes to begin")
    finished: int = Field(description="Items finished by people. 0 where it cannot learn")
    learned_from: int
    learned_at: datetime | None
    learning: bool = Field(description="It is learning now")
    problem: str | None = Field(description="Why it cannot learn")
    questions: list[LearnedQuestion]
    left_out: list[str] = Field(description="Questions that it cannot answer")
    open: int = Field(description="Items to label that nobody has started. 0 where it cannot learn")
    rest: LearnedRest | None
    asks_first: bool = Field(description="People get what it is least sure of sooner")
    proposes: bool = Field(description="People see its answer when it is sure of it")
    pupil: Pupil | None


class LearnedHelp(In):
    """What a project's own model is used for. What is left out stays as it is."""

    asks_first: bool | None = Field(
        None, description="Give people what it is least sure of sooner, mixed with other items"
    )
    proposes: bool | None = Field(None, description="Show people its answer when it is sure of it")
    blind_percent: Percent | None = Field(
        None,
        description="Share of items without its answer, which show how good it is. Becomes the "
        "blind_percent of the project. 20 when it starts to help and none was chosen",
    )
    pupil_id: uuid.UUID | None = Field(
        None, description="A connected model that learns from the same answers; null for none"
    )


def _can_learn(project: Project, schema: LabelSchema) -> bool:
    # Where people talk with models, there is nothing to answer before they did.
    return not project.workflow.get("talk") and bool(learned.learnable(schema))


@router.get("/projects/{project_id}/learned")
async def get_learned(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> ProjectLearned:
    """Say what a project's own model learned from people, and how often it is right."""
    project = grant.row
    schema = (await work.checker_for(db, project)).schema
    can_learn = _can_learn(project, schema)
    row = await db.get(LearnedModel, project.id) or LearnedModel(
        project_id=project.id, result={}, asks_first=False, proposes=False, taught=0
    )
    questions = learned.learnable(schema)
    finished = left = 0
    if can_learn:
        finished = await learning.count_finished(db, project.id)
        where = suggestions.open_tasks(project.id, TaskFilter())
        left = await db.scalar(select(func.count()).select_from(Task).where(*where)) or 0
    if can_learn and row.learned_at is None and finished >= learning.NEEDED:
        # These were finished before projects learned, or they were brought in.
        await learned.soon(db, project, schema)
        await db.commit()
    running = exists().where(
        Job.project_id == project.id,
        Job.kind == learned.LEARN,
        Job.state == JobState.RUNNING,
    )
    record_of = row.result.get("record", {})
    seen, problem = row.result.get("seen", 0), None
    if can_learn and row.learned_at and finished >= learning.NEEDED and not record_of:
        problem = await _why_not(db, project, questions, row.result)
    model = await db.get(ModelConnection, row.pupil_id) if row.pupil_id else None
    return ProjectLearned(
        can_learn=can_learn,
        needed=learning.NEEDED,
        finished=finished,
        learned_from=seen,
        learned_at=row.learned_at,
        learning=bool(await db.scalar(select(running))),
        problem=problem,
        questions=[await _question(db, q, record_of[q.id]) for q in questions if q.id in record_of],
        left_out=[q.title for q in schema.questions if q not in questions],
        open=left,
        rest=LearnedRest(**row.result["rest"]) if row.result.get("rest") else None,
        asks_first=row.asks_first,
        proposes=row.proposes,
        pupil=Pupil(id=model.id, name=model.name, taught=row.taught, problem=row.pupil_problem)
        if model
        else None,
    )


async def _why_not(
    db: AsyncSession, project: Project, questions: list[Question], result: dict[str, Any]
) -> str:
    if not result["given"]:
        titles = ", ".join(f"“{q.title}”" for q in questions)
        return f"All it could learn here is {titles}, and nobody has answered that yet"
    if result["seen"]:
        return (
            f"It takes {learning.NEEDED} answers to one question, and two different ones that "
            "people gave several times"
        )
    kinds = await db.scalars(
        select(Dataset.modalities).where(Dataset.id.in_(datasets_of(project.id)))
    )
    ways = ways_of({kind: n for of_one in kinds for kind, n in of_one.items()})
    try:
        if not (await search.embedders(db, project.org_id)).keys() & set(ways):
            await search.find_embedder(db, project.org_id, ways[0])
    except Problem as exc:
        return str(exc.detail)
    return "It could not read these items"


async def _question(db: AsyncSession, q: Question, found: dict[str, Any]) -> LearnedQuestion:
    recent = found["recent"]
    lately = recent[-_LATELY:]
    _, _, _, is_better = learning.how_good(recent)
    right, usual, often, _ = learning.how_good(lately)
    wrong = Counter[tuple[str, str]]()
    where: dict[tuple[str, str], list[uuid.UUID]] = {}
    for task_id, is_right, said, meant in recent:
        if not is_right:
            pair = (firstpass.say(q, said) or "", firstpass.say(q, meant) or "")
            wrong[pair] += 1
            where.setdefault(pair, []).insert(0, uuid.UUID(task_id))
    most = wrong.most_common(_MIXUPS)
    shown = [i for pair, _ in most for i in where[pair][:_PICTURES]]
    tasks = (await db.scalars(select(Task).where(Task.id.in_(shown)))).all()
    rows = {row.id: row for row in await task_rows(db, tasks)}
    return LearnedQuestion(
        id=q.id,
        title=q.title,
        compared=len(lately),
        right=right,
        usual=firstpass.say(q, usual),
        usual_count=often,
        is_better=is_better,
        curve=[LearnedPoint(answers=n, compared=c, right=r) for n, c, r in found["curve"]],
        mixups=[
            LearnedMixup(
                said=said,
                people=people,
                count=n,
                tasks=[rows[i] for i in where[said, people][:_PICTURES] if i in rows],
            )
            for (said, people), n in most
        ],
    )


@router.patch("/projects/{project_id}/learned", status_code=204)
async def change_learned(
    body: LearnedHelp, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> None:
    """Choose what a project's own model helps with, and whether a connected one learns along."""
    project = grant.row
    schema = (await work.checker_for(db, project)).schema
    wanted = body.model_dump(exclude_unset=True)
    helps = bool(body.asks_first or body.proposes)
    if helps and not _can_learn(project, schema):
        raise Problem(422, "cannot_learn", "This project has no question that it could learn")
    if body.pupil_id:
        model = await db.get(ModelConnection, body.pupil_id)
        if model is None or model.org_id != grant.org_id:
            raise Problem(404, "not_found", "Model not found")
        if not model.config.get("learns"):
            raise Problem(
                422,
                "model_cannot_learn",
                f"{model.name} does not say that it can learn. Serve it with a function for that, "
                "and check the connection again in the settings",
            )
    row = await learning.row_of(db, project.id)
    if "pupil_id" in wanted and row.pupil_id != body.pupil_id:
        row.pupil_id, row.taught_until, row.taught, row.asked_after = body.pupil_id, None, 0, 0
        row.pupil_problem = None
    if body.asks_first is not None:
        row.asks_first = body.asks_first
        if not body.asks_first:
            await learning.forget_order(db, project.id)
    if body.proposes is not None:
        row.proposes = body.proposes
    share = body.blind_percent
    if helps:
        row.helps_since = row.helps_since or datetime.now(UTC)
        if share is None and work.workflow_of(project).blind_percent in (0, 100):
            share = _CHECKED
        await learning.index(db, project)
    if share is not None:
        project.workflow = project.workflow | {"blind_percent": share}
    learned.ask(db, project, changed=True).created_by = grant.user.id
    detail = {k: str(v) if isinstance(v, uuid.UUID) else v for k, v in wanted.items()}
    record(db, grant.org_id, grant.caller, "learned.changed", project, **detail)
    await db.commit()


@router.post("/projects/{project_id}/learned/suggestions", status_code=202)
async def answer_the_rest(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Let a project's own model answer every open item, as any other model does.

    The result of the job has the origin of these suggestions. GET first-pass says how often they
    are right, and POST suggestions/accept finishes those it is sure enough of.
    """
    project = grant.row
    if not _can_learn(project, (await work.checker_for(db, project)).schema):
        raise Problem(422, "cannot_learn", "This project has no question that it could learn")
    row = await learning.row_of(db, project.id)
    if not row.result.get("record"):
        raise Problem(409, "not_learned", "It has not learned enough yet")
    is_open = suggestions.open_tasks(project.id, TaskFilter())
    if not await db.scalar(select(exists().where(*is_open))):
        raise Problem(422, "no_tasks", "No item is open. Those people work on do not count")
    waiting = select(Job).where(
        Job.project_id == project.id,
        Job.kind == learning.ANSWER,
        Job.state.in_([JobState.QUEUED, JobState.RUNNING]),
    )
    job = await db.scalar(waiting.limit(1))
    if job is None:
        job = enqueue(
            db,
            learning.ANSWER,
            org_id=grant.org_id,
            project_id=project.id,
            created_by=grant.user.id,
        )
        await db.flush()
        record(db, grant.org_id, grant.caller, "suggestions.started", project, model=learned.NAME)
    await db.commit()
    return JobOut.model_validate(job)
