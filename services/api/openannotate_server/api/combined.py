"""One final answer from what several people said: what it changes, using it, taking it back."""

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import combining, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.quality import Computed, tasks_in_order
from openannotate_server.conversations import refuse_in_talk
from openannotate_server.db import get_db
from openannotate_server.differences import in_words
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.labels import Question
from openannotate_server.models import Job, JobState, Project, User
from openannotate_server.quality import is_small
from openannotate_server.queue import enqueue
from openannotate_server.reports import latest
from openannotate_server.schemas import In, JobOut, Out, UserRef
from openannotate_server.tasklist import TaskRow

router = APIRouter(tags=["quality"])
Db = Annotated[AsyncSession, Depends(get_db)]


class SaidBy(Out):
    """What one person answered."""

    user: UserRef | None = Field(description="null when you are not to know who it was")
    text: str
    agrees: bool = Field(description="Whether everybody together says the same")


class CombinedAnswer(Out):
    """One thing that people were asked, and what all of their answers together say."""

    question_id: str
    title: str
    target: str | None = Field(description="The message or response it is about")
    said: list[SaidBy]
    text: str = Field(description="What everybody together says")
    sure: float = Field(description="How likely that is right, from 0 to 1")
    now: str | None = Field(description="What is final now; null when nothing is")


class CombinedTask(Out):
    """A task that everybody's answers would change or settle."""

    task: TaskRow
    answers: list[CombinedAnswer] = Field(description="Where it makes a difference, surest first")


class CombinedLevel(Out):
    """What would happen when all answers are used that are at least so sure."""

    sure: float
    answers: int = Field(description="Final answers that would change")
    changed: int = Field(description="The finished tasks that these are in")
    settled: int = Field(description="Tasks that wait for a review and would be finished")
    examples: list[uuid.UUID] = Field(description="Some of these tasks")


class AnswerMixup(Out):
    """Something a person says where everybody together says something else."""

    title: str
    said: str
    text: str = Field(description="What everybody together says")
    count: int
    of: int = Field(description="How often they answered where everybody together says that")


class CombinedPerson(Out):
    """How often a person says what everybody together says."""

    user: UserRef
    share: float
    count: int = Field(description="Answers that were compared")
    mixups: list[AnswerMixup] = Field(description="The most frequent first, at most three")


class CombinedUse(Out):
    """What everybody's answers decided, as far as nobody went on with it."""

    changed: int = Field(description="Finished tasks that got other answers")
    settled: int = Field(description="Tasks that waited for a review")
    at: datetime
    user: UserRef | None = Field(description="Who used them last")


class CombinedOut(Computed):
    """What everybody's answers together say, where it differs from the final labels."""

    answers: int = Field(description="Final answers that no reviewer decided")
    tasks: int = Field(description="Tasks that several people answered and no reviewer decided")
    waiting: int = Field(description="Tasks that wait for a review")
    levels: list[CombinedLevel]
    examples: list[CombinedTask] = Field(description="The examples of all levels")
    people: list[CombinedPerson]
    used: CombinedUse | None
    job: JobOut | None = Field(description="Set while answers are used or taken back")


class UseIn(In):
    """Which answers to use."""

    sure: Literal[0.8, 0.9, 0.95, 0.99] = Field(0.95, description="How sure they have to be")


async def _running(db: AsyncSession, project: Project) -> Job | None:
    query = select(Job).where(
        Job.project_id == project.id,
        Job.kind.in_([combining.USE, combining.UNDO]),
        Job.state.in_([JobState.QUEUED, JobState.RUNNING]),
    )
    return await db.scalar(query.order_by(Job.id).limit(1))


@router.get("/projects/{project_id}/combined")
async def get_combined(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)], db: Db
) -> CombinedOut:
    """Combine everybody's answers, and say what using them would change.

    Each question is decided by itself, and whoever is more often right about it counts more.
    Nothing changes before somebody uses the result.
    """
    project = grant.row
    report = await latest(
        db,
        combining.REPORT,
        org_id=project.org_id,
        project_id=project.id,
        at_once=await is_small(db, project),
    )
    found = report.result or {}
    questions = {q.id: q for q in (await work.checker_for(db, project)).schema.questions}
    used = await combining.used(db, project.id)
    examples, people = found.get("examples", {}), found.get("people", {})
    ids = {user_id for e in examples.values() for a in e for user_id, *_ in a["said"]}
    wanted = {uuid.UUID(i) for i in ids | people.keys()} | ({used["user_id"]} if used else set())
    users = {
        str(u.id): UserRef.model_validate(u)
        for u in await db.scalars(select(User).where(User.id.in_(wanted)))
    }
    is_blind = grant.hides_names(project)
    tasks = {str(t.id): t for t in await tasks_in_order(db, list(examples))}
    running = await _running(db, project)
    return CombinedOut(
        answers=found.get("answers", 0),
        tasks=found.get("tasks", 0),
        waiting=found.get("waiting", 0),
        levels=found.get("levels", []),
        examples=[
            CombinedTask(
                task=_without_people(tasks[i]) if is_blind else tasks[i],
                answers=[
                    CombinedAnswer(
                        question_id=q.id,
                        title=q.title,
                        target=a["target"],
                        said=[
                            SaidBy(
                                user=None if is_blind else users.get(u),
                                text=_text(q, value),
                                agrees=agrees,
                            )
                            for u, value, agrees in a["said"]
                        ],
                        text=_text(q, a["value"]),
                        sure=a["sure"],
                        now=None if a["now"] is None else _text(q, a["now"]),
                    )
                    for a in answers
                    if (q := questions.get(a["question_id"]))
                ],
            )
            for i, answers in examples.items()
            if i in tasks
        ],
        people=[
            CombinedPerson(
                user=users[i],
                share=p["share"],
                count=p["count"],
                mixups=[
                    AnswerMixup(
                        title=q.title,
                        said=_text(q, m["said"]),
                        text=_text(q, m["value"]),
                        count=m["count"],
                        of=m["of"],
                    )
                    for m in p["mixups"]
                    if (q := questions.get(m["question_id"]))
                ],
            )
            for i, p in people.items()
            if i in users and not is_blind
        ],
        used=CombinedUse(**used, user=users.get(str(used["user_id"]))) if used else None,
        job=JobOut.model_validate(running) if running else None,
        computed_at=report.computed_at,
        refreshing=report.refreshing,
        refresh_error=report.error,
        sampled=False,
    )


def _text(question: Question, value: Any) -> str:
    return in_words(question, value) or "None of them"


def _without_people(task: TaskRow) -> TaskRow:
    return task.model_copy(update={"people": []})


async def _start(db: AsyncSession, grant: Grant[Project], kind: str, **payload: Any) -> JobOut:
    """Start one of the jobs, unless one is running."""
    if await _running(db, grant.row):
        raise Problem(409, "busy", "Answers are being changed right now. Wait until that is done")
    job = enqueue(
        db,
        kind,
        payload,
        org_id=grant.org_id,
        project_id=grant.row.id,
        created_by=grant.user.id,
        priority=5,
    )
    await db.flush()
    record(
        db,
        grant.org_id,
        grant.caller,
        "answers.combined" if kind == combining.USE else "answers.combining_undone",
        grant.row,
        **payload,
    )
    await db.commit()
    return JobOut.model_validate(job)


@router.post("/projects/{project_id}/combined/use", status_code=202)
async def use_combined(
    body: UseIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Make everybody's answers final where they are sure enough.

    It counts as a review of each task that changes, by you. What a reviewer decided stays, and so
    does everything that people marked or wrote. The result of the job says how many finished
    tasks changed, how many that waited for a review were settled, and how many were left because
    something else is missing in them.
    """
    refuse_in_talk(grant.row)
    return await _start(db, grant, combining.USE, sure=body.sure)


@router.post("/projects/{project_id}/combined/undo", status_code=202)
async def undo_combined(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Take back everything that everybody's answers decided in a project, whoever used them.

    The tasks have the labels again that were final, or wait for a review again. One that somebody
    went on with stays as it is.
    """
    if await combining.used(db, grant.row.id) is None:
        raise Problem(409, "nothing_used", "There is nothing to take back here")
    return await _start(db, grant, combining.UNDO)
