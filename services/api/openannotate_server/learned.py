"""What a project's own model knows while people work: when it learns, and what it proposes.

work.py calls this whenever somebody takes or finishes a task, so it does little and imports none
of the task engine. The learning itself is a job, see learning.py.
"""

import io
import json
import uuid
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import numpy as np
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.checks import is_shown
from openannotate_server.labels import Kind, LabelSchema, Question
from openannotate_server.learner import Array, Learned
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Job,
    JobState,
    LearnedModel,
    Project,
    Source,
    Stage,
    Task,
    new_id,
)
from openannotate_server.queue import enqueue
from openannotate_server.vectors import vectors_of

LEARN = "project.learn"
# How people read who made these suggestions. Those for one task at a time have no date.
NAME = "The model of this project"
SURE = 0.7  # what it proposes is right about nine times in ten
_AFTER = timedelta(seconds=15)
_KEPT = 32  # models in memory, for the projects people work on now

Said = dict[str, tuple[Any, float]]  # by question: the answer, and how sure it is


def learnable(schema: LabelSchema) -> list[Question]:
    """Return the questions about a whole item that have a fixed set of answers."""
    kinds = ("select", "multiselect", "boolean", "rating")
    return [q for q in schema.questions if q.scope == "item" and q.type in kinds]


# --- Keeping what was learned ------------------------------------------------------------


@dataclass(frozen=True)
class Knowledge:
    """What was learned about each question, and what made the vectors for it."""

    vectors: dict[str, str]  # the model, for each way to compare items
    questions: dict[str, Learned]
    useful: list[str]  # those where it does better than always giving the most frequent answer

    def say(self, schema: LabelSchema, vectors: Array, least: float = 0) -> list[Said]:
        """Return its answers for each item, without questions that do not apply.

        With least, only those that it is so sure of, about questions where it is of any use.
        """
        answered = {}
        for question_id, learned in self.questions.items():
            if least and question_id not in self.useful:
                continue
            answers, sure = learned.answers(learned.chances(vectors))
            answered[question_id] = list(zip(answers, sure.tolist(), strict=True))
        return [
            _applying(schema, {q: a[i] for q, a in answered.items() if a[i][1] >= least})
            for i in range(len(vectors))
        ]


def _applying(schema: LabelSchema, answers: Said) -> Said:
    kept: Said = {}
    for q in learnable(schema):
        if q.id in answers and is_shown(q.show_if, lambda other: kept.get(other, (None,))[0]):
            kept[q.id] = answers[q.id]
    return kept


def pack(knowledge: Knowledge) -> bytes:
    """Return what was learned as bytes for the database."""
    about = {
        q: {"options": x.options, "several": x.several, "surprise": x.surprise}
        for q, x in knowledge.questions.items()
    }
    arrays = {}
    for n, x in enumerate(knowledge.questions.values()):
        arrays |= {f"weights{n}": x.weights, f"offsets{n}": x.offsets}
    out = io.BytesIO()
    words = json.dumps(
        {"vectors": knowledge.vectors, "questions": about, "useful": knowledge.useful}
    )
    np.savez(out, about=np.array(words), **arrays)
    return out.getvalue()


def unpack(packed: bytes) -> Knowledge:
    """Return what pack made bytes of.

    Before 1.2 there was only one way to compare items, and its vectors had another meaning for
    some of them. So that knowledge has no vectors, and is of no use until it learns again.
    """
    with np.load(io.BytesIO(packed), allow_pickle=False) as found:
        about = json.loads(str(found["about"]))
        questions = {
            q: Learned(weights=found[f"weights{n}"], offsets=found[f"offsets{n}"], **more)
            for n, (q, more) in enumerate(about["questions"].items())
        }
    vectors = about["vectors"] if isinstance(about["vectors"], dict) else {}
    return Knowledge(vectors, questions, about["useful"])


_known: OrderedDict[tuple[uuid.UUID, datetime], Knowledge] = OrderedDict()


async def _knowledge(db: AsyncSession, project_id: uuid.UUID, at: datetime) -> Knowledge | None:
    if (project_id, at) not in _known:
        query = select(LearnedModel.weights).where(LearnedModel.project_id == project_id)
        packed = await db.scalar(query)
        if packed is None:
            return None
        _known[project_id, at] = unpack(packed)
        if len(_known) > _KEPT:
            _known.popitem(last=False)
    return _known[project_id, at]


# --- While people work -------------------------------------------------------------------


async def soon(db: AsyncSession, project: Project, schema: LabelSchema) -> None:
    """Have the project learn from work that was just finished. The caller commits.

    One job waits at a time and takes what is finished until then. It ends at once when that is
    too little to learn anything new.
    """
    if project.workflow.get("talk"):
        return
    if not learnable(schema):
        pupil = select(LearnedModel.pupil_id).where(LearnedModel.project_id == project.id)
        if await db.scalar(pupil) is None:
            return
    waiting = select(Job.id).where(
        Job.project_id == project.id, Job.kind == LEARN, Job.state == JobState.QUEUED
    )
    if await db.scalar(waiting.limit(1)) is None:
        ask(db, project).run_at = datetime.now(UTC) + _AFTER


def ask(db: AsyncSession, project: Project, **payload: Any) -> Job:
    """Have a project learn again. The caller commits. Other work comes first."""
    return enqueue(db, LEARN, payload, org_id=project.org_id, project_id=project.id, priority=-10)


async def propose(
    db: AsyncSession, project: Project, schema: LabelSchema, tasks: Sequence[Task]
) -> dict[uuid.UUID, uuid.UUID]:
    """Suggest the answers it is sure of for tasks that somebody takes. Returns them by task."""
    if not tasks:
        return {}
    query = select(LearnedModel.learned_at).where(
        LearnedModel.project_id == project.id, LearnedModel.proposes
    )
    at = await db.scalar(query)
    known = await _knowledge(db, project.id, at) if at else None
    if known is None or not known.useful or not known.vectors:
        return {}
    vectors, is_read = await vectors_of(db, [t.item_id for t in tasks], known.vectors)
    those = [t.id for t, is_one in zip(tasks, is_read, strict=True) if is_one]
    if not those:
        return {}
    answers = known.say(schema, vectors[is_read], SURE)
    said = {task_id: one for task_id, one in zip(those, answers, strict=True) if one}
    made = {task_id: new_id() for task_id in said}
    db.add_all(
        Assignment(
            id=suggestion_id,
            project_id=project.id,
            task_id=task_id,
            stage=Stage.SUGGEST,
            state=AssignmentState.SUBMITTED,
            version=1,
            origin=NAME,
            submitted_at=datetime.now(UTC),
        )
        for task_id, suggestion_id in made.items()
    )
    await db.flush()
    db.add_all(
        Annotation(
            id=new_id(),
            assignment_id=made[task_id],
            project_id=project.id,
            task_id=task_id,
            class_id=question_id,
            kind=Kind.ANSWER,
            data={"value": value},
            source=Source.MODEL,
            confidence=min(sure, 1.0),
        )
        for task_id, answers in said.items()
        for question_id, (value, sure) in answers.items()
    )
    await db.flush()
    return made
