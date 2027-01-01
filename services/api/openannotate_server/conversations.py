"""Conversations that people hold with models while they label, as they are stored.

A project whose workflow has `talk` starts with topics or first messages, and a person makes the
rest: turn after turn they write, models answer, and the person judges the answers and goes on
with one of them, or with a better one of their own. The turns belong to the work of that person.
What reads labels gets the content of the item together with its turns, see content_with, and finds
in it what a target such as "turns/0/responses/a" is about.

talking.py asks the models. This module only reads, so that work.py and the exports can use it.
"""

import time
import uuid
from collections import defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from typing import Any

from sqlalchemy import delete, insert, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.checks import Label, Missing
from openannotate_server.errors import Problem
from openannotate_server.labels import Kind, LabelSchema
from openannotate_server.models import Assignment, Item, Project, Task, Turn
from openannotate_server.schemas import Talk

Json = dict[str, Any]

UNFINISHED = "This answer is still being written"
SAVED_EVERY = 3.0  # seconds after which an answer that is being written is saved again
_LOST = 5 * SAVED_EVERY  # seconds without a sign of life, and nobody writes it any more
_KEPT = ("id", "content", "model", "version", "problem", "cut", "tokens", "ms")


def talk_of(project: Project) -> Talk | None:
    """Return how people talk with models in a project, or None where they do not."""
    talk = project.workflow.get("talk")
    return Talk.model_validate(talk) if talk else None


def refuse_in_talk(project: Project) -> None:
    """Refuse what gives answers or takes them before anybody talked.

    Raises:
        Problem: 422 when people talk with models in this project.
    """
    if project.workflow.get("talk"):
        raise Problem(
            422,
            "is_conversation",
            "In this project people talk with models, and before they do there is nothing that "
            "could be answered for them, or compared with a known answer",
        )


async def turns_of(db: AsyncSession, assignment: Assignment) -> list[Turn]:
    """Return the conversation of an assignment, which a review shares with what it is about."""
    return (await turns_of_all(db, [assignment.id])).get(assignment.id, [])


async def turns_of_all(
    db: AsyncSession, assignment_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, list[Turn]]:
    """Return the conversation of each of these assignments that has one.

    Work that starts from other work, such as a review, goes back to where the conversation is.
    """
    if not assignment_ids:
        return {}
    rows = await db.execute(
        text("""
            WITH RECURSIVE back AS (
                SELECT id AS asked, id, based_on FROM assignments WHERE id = ANY(:ids)
                UNION ALL
                SELECT back.asked, a.id, a.based_on FROM back JOIN assignments a
                    ON a.id = back.based_on
                WHERE NOT EXISTS (SELECT 1 FROM turns WHERE assignment_id = back.id)
            )
            SELECT asked, id FROM back
            WHERE EXISTS (SELECT 1 FROM turns WHERE assignment_id = back.id)
        """),
        {"ids": list(assignment_ids)},
    )
    held_by = {asked: held for asked, held in rows}
    found: defaultdict[uuid.UUID, list[Turn]] = defaultdict(list)
    query = select(Turn).where(Turn.assignment_id.in_(set(held_by.values())))
    query = query.order_by(Turn.assignment_id, Turn.number)
    for turn in await db.scalars(query.execution_options(populate_existing=True)):
        db.expunge(turn)  # what is read here is never written
        turn.responses = [_as_it_is(r) for r in turn.responses]
        found[turn.assignment_id].append(turn)
    return {asked: found[held] for asked, held in held_by.items()}


async def newest_in(db: AsyncSession, task_id: uuid.UUID) -> uuid.UUID | None:
    """Return whose conversation about a task went on last, by assignment."""
    mine = select(Turn.assignment_id).join(Assignment, Assignment.id == Turn.assignment_id)
    return await db.scalar(
        mine.where(Assignment.task_id == task_id).order_by(Turn.created_at.desc()).limit(1)
    )


async def bring_in(db: AsyncSession, turns: Mapping[uuid.UUID, Sequence[Json]]) -> None:
    """Store conversations held elsewhere, by assignment, in place of what these have."""
    await db.execute(delete(Turn).where(Turn.assignment_id.in_(turns.keys())))
    rows = [
        {
            "assignment_id": assignment_id,
            "number": n,
            "message": turn["message"],
            "responses": [_as_stored(r) for r in turn["responses"]],
            "chosen": turn["chosen"],
            "rewritten": turn["rewritten"],
        }
        for assignment_id, said in turns.items()
        for n, turn in enumerate(said)
    ]
    if rows:
        await db.execute(insert(Turn), rows)


def _as_stored(response: Json) -> Json:
    kept = {k: v for k in _KEPT if (v := response.get(k)) is not None}
    return kept | {"state": "failed" if response.get("problem") else "done", "model_id": None}


def _as_it_is(response: Json) -> Json:
    """Return a response, which has failed when the server that asked for it is gone."""
    if response["state"] != "writing" or time.time() - response["seen_at"] < _LOST:
        return response
    problem = "The server stopped while this answer was being written"
    return response | {"state": "failed", "problem": problem}


def content_with(content: Json | None, turns: Iterable[Turn]) -> Json:
    """Return the content of an item with its conversation, in the form of labels.Turn."""
    said = [
        {
            "message": turn.message,
            "responses": [_kept(r) for r in turn.responses],
            "chosen": turn.chosen,
            "rewritten": turn.rewritten,
        }
        for turn in turns
    ]
    return (content or {}) | {"turns": said}


def _kept(response: Json) -> Json:
    kept = {k: response[k] for k in _KEPT if response.get(k) not in (None, False)}
    unfinished = response["state"] == "writing"
    return kept | ({"problem": UNFINISHED} if unfinished else {})


async def contents_of(
    db: AsyncSession, project: Project, assignments: Collection[Assignment]
) -> dict[uuid.UUID, Json | None]:
    """Return what labels are about, by assignment: the item, and what was said in it."""
    query = select(Task.id, Item.content).join(Item, Item.id == Task.item_id)
    rows = await db.execute(query.where(Task.id.in_({a.task_id for a in assignments})))
    of_tasks = dict(rows.all())
    contents = {a.id: of_tasks[a.task_id] for a in assignments}
    if talk_of(project) is None:
        return contents
    turns = await turns_of_all(db, contents.keys())
    return {i: content_with(content, turns.get(i, [])) for i, content in contents.items()}


def complete(turn: Json) -> list[str]:
    """Return the ids of the answers in a turn that can be judged and gone on with."""
    return [r["id"] for r in turn["responses"] if not r.get("problem")]


def goes_on_with(schema: LabelSchema, turn: Json, target: str, labels: Iterable[Label]) -> Any:
    """Return the id of the answer that a conversation goes on with, or None when it is open.

    Somebody chose it, or it follows from the comparison. Between equals it is the first one, which
    is random, because so is the order of the answers.
    """
    ids = complete(turn)
    if turn["chosen"] or len(ids) < 2:
        return turn["chosen"] or next(iter(ids), None)
    answers = {
        a.class_id: a.data["value"]
        for a in labels
        if a.kind == Kind.ANSWER and a.data.get("target") == target
    }
    for question in schema.questions:
        value = answers.get(question.id)
        if question.type == "preference" and value is not None:
            return ids[1] if value > 0 else ids[0]
        if question.type == "ranking" and value:
            return min(value[0], key=lambda i: ids.index(i) if i in ids else len(ids))
    return None


def left_to_do(
    talk: Talk, schema: LabelSchema, content: Json, labels: Sequence[Label]
) -> list[Missing]:
    """Return what a conversation needs before it can be submitted, besides answers."""
    turns = content["turns"]
    if (more := talk.min_turns - len(turns)) > 0:
        messages = "1 more message" if more == 1 else f"{more} more messages"
        return [Missing(None, "turns", f"Write {messages}")]
    place = f"turns/{len(turns) - 1}"
    if any(r.get("problem") == UNFINISHED for r in turns[-1]["responses"]):
        return [Missing(None, place, "Wait until all answers are complete")]
    if not complete(turns[-1]):
        return [Missing(None, place, "Ask again, or take back the last message")]
    if goes_on_with(schema, turns[-1], place, labels) is None:
        return [Missing(None, place, "Choose the answer that the conversation ends with")]
    return []


async def end(
    db: AsyncSession, schema: LabelSchema, assignment: Assignment, content: Json, labels: Any
) -> None:
    """Keep which answer a conversation ends with."""
    number = len(content["turns"]) - 1
    chosen = goes_on_with(schema, content["turns"][number], f"turns/{number}", labels)
    last = update(Turn).where(Turn.assignment_id == assignment.id, Turn.number == number)
    await db.execute(last.values(chosen=chosen).execution_options(synchronize_session=False))


def messages_of(content: Json) -> list[Json]:
    """Return a conversation as it went on, as messages in the OpenAI shape.

    It has the messages of the item, then for every turn what the person wrote, and the answer they
    chose or wrote. A turn without a chosen answer ends it.
    """
    said = [dict(m) for m in content.get("messages") or []]
    for turn in content["turns"]:
        if turn["message"] is not None:
            said.append({"role": "user", "content": turn["message"]})
        chosen = next((r for r in turn["responses"] if r["id"] == turn["chosen"]), None)
        if chosen is None:
            break
        said.append({"role": "assistant", "content": turn["rewritten"] or chosen["content"]})
    return said
