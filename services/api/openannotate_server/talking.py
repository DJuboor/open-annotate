"""Talking with models while labeling: what a person writes, and asking the models.

The server asks the models and keeps what they write, never the browser. An answer goes on being
written when the person closes the page. While it is, only this process has all of it: it saves
what there is every few seconds, so that another process, and a page that is opened again, can
show it. Nothing here holds a database connection while it waits for a model.

An answer whose process is gone gives no sign of life any more and counts as failed, and the
person can ask again. See conversations.py for how turns are stored.
"""

import asyncio
import contextlib
import json
import logging
import random
import time
import uuid
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import Text, cast, delete, func, literal, select, text, update
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import conversations, net, replies, work
from openannotate_server.assist import ModelBusy, ModelError, ModelRefused, ModelSlow
from openannotate_server.conversations import SAVED_EVERY, Json, complete, content_with
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.models import (
    Annotation,
    Assignment,
    Item,
    ModelConnection,
    Project,
    Task,
    Turn,
)
from openannotate_server.schemas import Speaker, Talk, TurnOut, TurnResponseOut, Workflow

logger = logging.getLogger(__name__)

_PATIENCE = 180.0  # seconds without a word: a model may first have to be loaded
_TOGETHER = 0.04  # seconds; words that come this close to each other are sent together
_ALIVE = 10.0  # seconds after which a quiet stream says that it is still there
_LONGEST = 400_000  # characters of an answer
_TRIES = 100  # to save an answer
_LETTERS = "abcd"

_Place = tuple[uuid.UUID, int]  # assignment, number of the turn


# --- The models of a project ---------------------------------------------------------------


async def check_speakers(db: AsyncSession, org_id: uuid.UUID, workflow: Workflow) -> None:
    """Check who answers in a project, and give everybody a name of its own.

    Raises:
        Problem: 422 when a model cannot answer messages, or when the other rules do not fit.
    """
    talk = workflow.talk
    if talk is None:
        return
    if workflow.labels_per_item > 1 or workflow.gold_percent:
        raise Problem(
            422,
            "one_conversation_each",
            "Every task is one conversation of one person, so it cannot be labeled by several or "
            "have a known answer. For more conversations about a topic, add it several times",
        )
    wanted = {s.model_id for s in talk.models}
    query = select(ModelConnection).where(
        ModelConnection.id.in_(wanted), ModelConnection.org_id == org_id
    )
    found = {m.id: m for m in await db.scalars(query)}
    names: set[str] = set()
    for speaker in talk.models:
        model = found.get(speaker.model_id)
        if model is None:
            raise Problem(422, "unknown_model", "One of these models is not connected any more")
        if model.kind == "http" and "capabilities" not in model.config:
            raise Problem(
                422,
                "model_unknown",
                f"Nobody has asked {model.name} yet what it can do. Check it where models are "
                "connected",
            )
        if not replies.can_reply(model):
            raise Problem(
                422,
                "model_cannot_help",
                f"{model.name} does not answer messages. Connect a language model, or a function "
                'served with makes="reply"',
            )
        name = first = speaker.name or model.name
        number = 2
        while name in names:
            name, number = f"{first} ({number})", number + 1
        speaker.name = name
        names.add(name)


# --- Turns ---------------------------------------------------------------------------------


async def _to_go_on(db: AsyncSession, project: Project, assignment: Assignment) -> list[Turn]:
    """Lock the work of a person and return its turns, which are theirs from here on."""
    await db.refresh(assignment, with_for_update=True)
    if assignment.state not in work.OPEN:
        raise Problem(409, "not_yours", "This task is no longer assigned to you")
    if conversations.talk_of(project) is None:
        raise Problem(409, "no_conversation", "In this project nobody talks with models")
    turns = await conversations.turns_of(db, assignment)
    if turns and turns[0].assignment_id != assignment.id:  # begun by somebody who has left
        columns = [c.name for c in Turn.__table__.columns if c.name != "assignment_id"]
        theirs = select(literal(assignment.id), *(getattr(Turn, c) for c in columns)).where(
            Turn.assignment_id == turns[0].assignment_id
        )
        await db.execute(
            Turn.__table__.insert().from_select(["assignment_id", *columns], theirs)  # type: ignore[attr-defined]
        )
        turns = await conversations.turns_of(db, assignment)
    await work.keep_reserved(db, project, assignment)
    return turns


async def start_turn(
    db: AsyncSession, project: Project, assignment: Assignment, number: int, message: str | None
) -> None:
    """Add what a person wrote to their conversation, and ask the models. Commits.

    Sending the same message with the same number again changes nothing, so a browser that lost its
    connection can do that.

    Raises:
        Problem: 409 when the conversation cannot go on, or has gone on already.
    """
    turns = await _to_go_on(db, project, assignment)
    talk = conversations.talk_of(project)
    assert talk is not None
    if number < len(turns) and turns[number].message == message:
        return
    if number != len(turns):
        raise Problem(409, "version_conflict", "This conversation went on in another window")
    if not talk.models:
        raise Problem(
            409,
            "no_models",
            "Nobody answers here yet. Choose a model in the settings of the project",
        )
    if number >= talk.max_turns:
        raise Problem(409, "conversation_full", "This conversation has all the turns it may have")
    content = await db.scalar(select(Item.content).join(Task).where(Task.id == assignment.task_id))
    asked = (content or {}).get("messages") or []
    if message is None and (number > 0 or not asked or asked[-1]["role"] != "user"):
        raise Problem(422, "invalid", "Write a message first")
    if number:
        await _close_turn(db, project, assignment, content_with(content, turns))
    speakers = _speakers_for(talk, turns)
    random.shuffle(speakers)  # the order on the screen, new for every turn
    turn = Turn(
        assignment_id=assignment.id,
        number=number,
        message=message,
        responses=[
            {"id": i, "model": s.name, "model_id": str(s.model_id)} | _blank()
            for i, s in zip(_LETTERS, speakers, strict=False)
        ],
    )
    db.add(turn)
    await db.flush()
    turns = await conversations.turns_of(db, assignment)
    messages = conversations.messages_of(content_with(content, turns))
    await _ask(db, talk, turns[-1], turns[-1].responses, messages)


def _blank() -> Json:
    return {"state": "writing", "content": "", "seen_at": time.time()}


def _speakers_for(talk: Talk, turns: Sequence[Turn]) -> list[Speaker]:
    """Return who answers. The models that a conversation drew stay with it."""
    by_name = {s.name: s for s in talk.models}
    names = [r["model"] for r in turns[0].responses] if turns else []
    kept = [by_name[n] for n in names if n in by_name][: talk.answers]
    others = [s for s in talk.models if s not in kept]
    return kept + random.sample(others, talk.answers - len(kept))


async def _close_turn(
    db: AsyncSession, project: Project, assignment: Assignment, content: Json
) -> None:
    """Check that the last turn is judged, and keep which answer the conversation goes on with."""
    checker = await work.checker_for(db, project)
    number = len(content["turns"]) - 1
    turn, place = content["turns"][number], f"turns/{number}"
    if any(r.get("problem") == conversations.UNFINISHED for r in turn["responses"]):
        raise Problem(409, "still_writing", "Wait until all answers are complete")
    if not complete(turn):
        raise Problem(409, "no_answer", "No model has answered yet. Ask again")
    labels = await work.labels_of(db, assignment)
    if open_ := [m for m in checker.missing(labels, content) if f"@{place}" in m.field]:
        raise Problem(409, "not_judged", f"{open_[0].message} before you go on")
    chosen = conversations.goes_on_with(checker.schema, turn, place, labels)
    if chosen is None:
        raise Problem(409, "not_judged", "Choose the answer that the conversation goes on with")
    turn["chosen"] = chosen
    await _update(db, assignment.id, number, chosen=chosen)


async def _update(db: AsyncSession, assignment_id: uuid.UUID, number: int, **values: Any) -> None:
    changed = update(Turn).where(Turn.assignment_id == assignment_id, Turn.number == number)
    await db.execute(changed.values(**values).execution_options(synchronize_session=False))


async def choose(
    db: AsyncSession,
    project: Project,
    assignment: Assignment,
    number: int,
    chosen: str | None,
    rewritten: str | None,
) -> None:
    """Say how the conversation goes on after its last turn. The caller commits.

    Args:
        db: The session.
        project: The project.
        assignment: The work of the person who talks.
        number: Of the turn.
        chosen: The answer to go on with. None leaves it to the comparison.
        rewritten: A better answer than that one, by the person.
    """
    turns = await _to_go_on(db, project, assignment)
    talk = conversations.talk_of(project)
    if number != len(turns) - 1:
        raise Problem(409, "went_on", "The conversation has gone on from here already")
    ids = complete(content_with(None, turns)["turns"][number])
    if chosen is not None and chosen not in ids:
        raise Problem(422, "invalid", "This answer is not complete")
    if rewritten is not None and (chosen is None or talk is None or not talk.rewrite):
        raise Problem(422, "invalid", "In this project nobody writes answers, or none was chosen")
    await _update(db, assignment.id, number, chosen=chosen, rewritten=rewritten or None)


async def take_back(
    db: AsyncSession, project: Project, assignment: Assignment, number: int
) -> None:
    """Take back the last message, with its answers and what was said about them. Commits."""
    turns = await _to_go_on(db, project, assignment)
    if number != len(turns) - 1:
        raise Problem(409, "version_conflict", "Only the last message can be taken back")
    await db.execute(delete(Turn).where(Turn.assignment_id == assignment.id, Turn.number == number))
    await db.execute(
        delete(Annotation).where(
            Annotation.assignment_id == assignment.id,
            Annotation.data["target"].astext.op("~")(f"^turns/{number}(/|$)"),
        )
    )
    await db.commit()
    if live := _live.pop((assignment.id, number), None):
        live.stop()


async def ask_again(
    db: AsyncSession, project: Project, assignment: Assignment, number: int, response_id: str
) -> None:
    """Ask a model again that failed. Commits."""
    turns = await _to_go_on(db, project, assignment)
    talk = conversations.talk_of(project)
    assert talk is not None
    if number != len(turns) - 1:
        raise Problem(409, "went_on", "The conversation has gone on from here already")
    turn = turns[number]
    asked = next((r for r in turn.responses if r["id"] == response_id), None)
    if asked is None:
        raise Problem(404, "not_found", "There is no such answer")
    if asked["state"] == "writing":
        return
    if asked["state"] == "done":
        raise Problem(409, "answered", "This model has answered")
    keep = ("id", "model", "model_id")
    again = {k: asked[k] for k in keep} | _blank()
    turn.responses = [again if r is asked else r for r in turn.responses]
    await _save(db, turn, [again])
    content = await db.scalar(select(Item.content).join(Task).where(Task.id == assignment.task_id))
    messages = conversations.messages_of(content_with(content, turns))
    await _ask(db, talk, turn, [again], messages)


# --- Asking models -------------------------------------------------------------------------


@dataclass
class _Live:
    """A turn with answers that this process gets from the models."""

    turn: Turn
    responses: dict[str, Json] = field(default_factory=dict)
    tasks: dict[str, asyncio.Task[None]] = field(default_factory=dict)
    saved: set[str] = field(default_factory=set)  # complete, and safe in the database
    changed: asyncio.Event = field(default_factory=asyncio.Event)

    def tell(self) -> None:
        """Wake up everybody who shows this turn."""
        self.changed.set()
        self.changed = asyncio.Event()

    def stop(self) -> None:
        """Stop asking, because nobody wants the answers any more."""
        for task in self.tasks.values():
            task.cancel()


_live: dict[_Place, _Live] = {}
_running: set[asyncio.Task[None]] = set()


async def _ask(
    db: AsyncSession, talk: Talk, turn: Turn, asked: Sequence[Json], messages: Sequence[Json]
) -> None:
    """Commit, and let models write these responses, which goes on after the request ends."""
    query = select(ModelConnection).where(
        ModelConnection.id.in_({uuid.UUID(r["model_id"]) for r in asked})
    )
    models = {str(m.id): m for m in await db.scalars(query)}
    await db.commit()
    speakers = {s.name: s for s in talk.models}
    place = (turn.assignment_id, turn.number)
    is_new = place not in _live
    live = _live.setdefault(place, _Live(turn))
    for response in asked:
        live.saved.discard(response["id"])
        live.responses[response["id"]] = response
        speaker = speakers.get(response["model"])
        writing = _write(live, response, models.get(response["model_id"]), speaker, talk, messages)
        live.tasks[response["id"]] = asyncio.create_task(writing)
    if is_new:
        task = asyncio.create_task(_look_after(live))
        _running.add(task)
        task.add_done_callback(_running.discard)


async def _write(
    live: _Live,
    response: Json,
    model: ModelConnection | None,
    speaker: Speaker | None,
    talk: Talk,
    messages: Sequence[Json],
) -> None:
    """Fill in a response while a model writes it."""
    started = time.monotonic()

    async def ask_it() -> None:
        if model is None or speaker is None:
            raise ModelRefused("This model is not connected any more, or not in the project")
        asked = _with_instructions(messages, speaker.system)
        async with net.client(seconds=_PATIENCE) as http:
            pieces = replies.reply(
                http, model, asked, temperature=speaker.temperature, max_tokens=talk.max_tokens
            )
            async with contextlib.aclosing(pieces):
                async for piece in pieces:
                    _add(response, piece)
                    live.tell()
        _finish(response)

    try:
        try:
            await ask_it()
        except _UsedUp:  # it may think less the next time
            response |= _blank()
            await ask_it()
    except ModelError as exc:
        response |= {"state": "failed", "problem": _in_plain_words(exc, response)}
        response["error"] = str(exc)
    except asyncio.CancelledError:
        response |= {"state": "failed", "problem": "The server was stopped"}
    except Exception as exc:
        logger.exception("An answer in a conversation failed")
        response |= {"state": "failed", "problem": "Something went wrong here"}
        response["error"] = f"{type(exc).__name__}: {exc}"
    response.pop("thinks", None)
    response.pop("has_thought", None)
    response["ms"] = round((time.monotonic() - started) * 1000)
    live.tell()


def _with_instructions(messages: Sequence[Json], system: str) -> list[Json]:
    """Put what a model gets first into one message, because many take no more than one."""
    first = [system] if system else []
    first += [str(m["content"]) for m in messages if m["role"] == "system"]
    rest = [m for m in messages if m["role"] != "system"]
    return [{"role": "system", "content": "\n\n".join(first)}, *rest] if first else rest


def _add(response: Json, piece: replies.Piece) -> None:
    response["content"] += piece.text
    response["thinks"] = piece.thinks and not response["content"]
    response["has_thought"] = piece.has_thought
    if piece.version:
        response["version"] = piece.version
    if piece.tokens:
        response["tokens"] = piece.tokens
    if piece.cut:
        response["cut"] = True
    if len(response["content"]) > _LONGEST:
        raise ModelError(f"The answer is longer than {_LONGEST:,} characters")


class _UsedUp(ModelError):
    """A model thought for so long that no room was left for its answer."""


def _finish(response: Json) -> None:
    """Close a response. What a model thought before it answered is not part of it."""
    said, has_thought = response["content"], response["has_thought"]
    if "</think>" in said and "<think>" not in said:  # some servers leave out where it begins
        said, has_thought = said.rpartition("</think>")[2], True
    response["content"] = said.strip()
    if response.get("cut") and (has_thought or not response["content"]):
        del response["cut"]
        raise _UsedUp(
            "The model used up the greatest length before its answer was complete, because what it "
            "thinks counts too. Raise the longest answer in the settings of the project"
        )
    if not response["content"]:
        raise ModelError("The model answered with nothing")
    response["state"] = "done"


def _in_plain_words(exc: ModelError, response: Json) -> str:
    """Say what happened to somebody who labels. The details can name the model."""
    if response["content"].strip():
        return "This answer broke off in the middle"
    if isinstance(exc, ModelRefused):
        return "This model is not set up right. Tell whoever runs the project"
    if isinstance(exc, ModelBusy):
        return "This model cannot be reached right now. Wait a moment and ask again"
    if isinstance(exc, ModelSlow):
        return "This model took too long"
    return "This model gave no answer. Ask again, or say it in another way"


async def _look_after(live: _Live) -> None:
    """Save the answers of a turn every few seconds, and once more when all are complete."""
    place = (live.turn.assignment_id, live.turn.number)
    failures = 0
    try:
        # When the database stays away, the answers count as lost, and can be asked for again.
        while len(live.saved) < len(live.responses) and failures < _TRIES:
            running = [t for t in live.tasks.values() if not t.done()]
            if running:
                await asyncio.wait(
                    running, timeout=SAVED_EVERY, return_when=asyncio.FIRST_COMPLETED
                )
            fresh = [r for i, r in live.responses.items() if i not in live.saved]
            for response in fresh:
                response["seen_at"] = time.time()
            done = {r["id"] for r in fresh if r["state"] != "writing"}
            try:
                async with session() as db:
                    if not done:  # losing the last seconds of half an answer hurts nobody
                        await db.execute(text("SET LOCAL synchronous_commit = off"))
                    if not await _save(db, live.turn, fresh):
                        live.stop()  # the message was taken back
                        return
                    await db.commit()
            except Exception:
                logger.exception("The answers of a conversation could not be saved")
                failures += 1
                await asyncio.sleep(SAVED_EVERY)
                continue
            live.saved |= done
            live.tell()
    finally:
        if _live.get(place) is live:
            del _live[place]
        live.tell()


async def _save(db: AsyncSession, turn: Turn, responses: Sequence[Json]) -> bool:
    """Write some responses of a turn, and leave the others as they are.

    Returns False when the turn is gone. Another one can have its number by now.
    """
    ids = [r["id"] for r in turn.responses]
    value: Any = Turn.responses
    for response in responses:
        kept = {k: v for k, v in response.items() if k != "thinks"}
        path = cast([str(ids.index(response["id"]))], ARRAY(Text))
        value = func.jsonb_set(value, path, literal(kept, JSONB), type_=JSONB)
    same = update(Turn).where(
        Turn.assignment_id == turn.assignment_id,
        Turn.number == turn.number,
        Turn.created_at == turn.created_at,
    )
    same = same.values(responses=value).execution_options(synchronize_session=False)
    return bool((await db.execute(same)).rowcount)


async def stop() -> None:
    """Stop asking models, and keep what they have written, before this process ends."""
    for live in [*_live.values()]:
        live.stop()
    if _running:
        await asyncio.wait([*_running], timeout=10)


# --- Showing it ----------------------------------------------------------------------------


def view(turn: Turn, *, hidden: bool) -> TurnOut:
    """Return a turn for a browser. Whoever judges it does not learn which model wrote what."""
    return TurnOut(
        message=turn.message,
        responses=[view_response(r, hidden=hidden) for r in turn.responses],
        chosen=turn.chosen,
        rewritten=turn.rewritten,
        created_at=turn.created_at,
    )


_ABOUT_THE_MODEL = ("model", "version", "error", "tokens", "ms")


def view_response(response: Json, *, hidden: bool) -> TurnResponseOut:
    """Return an answer for a browser."""
    shown = TurnResponseOut.model_validate(response)
    return shown.model_copy(update=dict.fromkeys(_ABOUT_THE_MODEL)) if hidden else shown


async def follow(assignment_id: uuid.UUID, number: int) -> AsyncIterator[str]:
    """Yield the answers of a turn as server-sent events, until all of them are complete.

    Each event is about one response: {"id", "at", "text"} has the characters from there on, with
    "thinks" while the model is still thinking, and {"response": {...}} is the whole one once it
    is complete or has failed.
    """
    place = (assignment_id, number)
    sent: dict[str, int] = {}
    finished: set[str] = set()
    quiet_since = time.monotonic()
    stored: list[Json] = []
    read_at = 0.0
    while True:
        live = _live.get(place)
        changed = live.changed if live else None
        responses = [*live.responses.values()] if live else []
        # Another process asks for the others, or they were complete before.
        if not live or len(responses) < len(live.turn.responses):
            if time.monotonic() - read_at >= 1:
                stored, read_at = await _stored(place), time.monotonic()
            responses = [live.responses.get(r["id"], r) if live else r for r in stored]
        said = False
        for response in responses:
            which = response["id"]
            # Nobody can go on with an answer before it is safe in the database.
            is_done = response["state"] != "writing" and not (
                live and which in live.responses and which not in live.saved
            )
            if which in finished:
                continue
            if event := _news(response, sent, is_done=is_done):
                said = True
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
            if is_done:
                finished.add(which)
        if len(finished) >= len(responses):
            yield "data: [DONE]\n\n"
            return
        if said:
            quiet_since = time.monotonic()
        elif time.monotonic() - quiet_since > _ALIVE:
            quiet_since = time.monotonic()
            yield ": still there\n\n"
        if changed is None:
            await asyncio.sleep(1)
            continue
        await asyncio.sleep(_TOGETHER)
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(changed.wait(), _ALIVE)


async def _stored(place: _Place) -> list[Json]:
    """Return the responses of a turn as the database has them. None when it was taken back."""
    async with session() as db:
        found = (await conversations.turns_of_all(db, [place[0]])).get(place[0], [])
    return found[place[1]].responses if place[1] < len(found) else []


def _news(response: Json, sent: dict[str, int], *, is_done: bool) -> Json | None:
    """Return what a browser does not know about a response yet."""
    which = response["id"]
    if is_done:
        shown = view_response(response, hidden=True)
        return {"response": shown.model_dump(mode="json")}
    known = sent.get(which)
    content = response["content"]
    if known is not None and known == len(content):
        return None
    sent[which] = len(content)
    event: Json = {"id": which, "at": known or 0, "text": content[known or 0 :]}
    return event | ({"thinks": True} if response.get("thinks") else {})
