"""Making a detector from the final labels of a project, on a connected model server.

    1. The job takes every finished picture with its boxes or outlines, and sends them to the
       server (protocol.py). About a seventh is for checking: the model never learns from those.
    2. It follows the training, and connects the result. From then on that is a connected model
       like any other: it suggests labels, and helps in the editor.
    3. The new model and the ones before it say what they see in the pictures that were kept aside
       when its training began. What they say is kept as suggestions on finished tasks, which
       changes nothing about those. So the numbers of all of them are about the same pictures, the
       model server says the same in the README of the model, and Quality shows each mistake.

Which pictures are for checking comes from a hash of their key, as the splits of an export do. So
it stays the same however many are added, and no model was ever checked on what it learned from.
Frames of one video are almost that, so they can be kept together (parts.py).
"""

import asyncio
import contextlib
import hashlib
import uuid
from collections import Counter
from collections.abc import Awaitable, Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import httpx
import numpy as np
from pydantic import ValidationError
from sqlalchemy import ARRAY, UUID, Integer, Row, Select, String, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import assist, net, suggestions, work
from openannotate_server.assist import ModelBusy, ModelError
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.evaluation import Evaluator, cell_key
from openannotate_server.events import emit
from openannotate_server.exports import ExportOptions, split_of
from openannotate_server.geometry import bounds_of
from openannotate_server.labels import (
    ABSENT,
    NOT_EXHAUSTIVE,
    Kind,
    LabelSchema,
    Modality,
    ObjectClass,
    class_lists,
    is_crowd,
)
from openannotate_server.models import (
    Annotation,
    Assignment,
    Dataset,
    Export,
    Item,
    ItemState,
    Job,
    JobState,
    ModelConnection,
    Project,
    Report,
    Stage,
    StorageConnection,
    Task,
    TaskState,
)
from openannotate_server.models import TrainedModel as Trained
from openannotate_server.parts import (
    CHECKING,
    Alike,
    Choice,
    Remedy,
    Split,
    choices,
    group_of,
    look_at,
    place_of,
    remedy,
    seed_for,
    sizes_of,
)
from openannotate_server.protocol import PredictedLabel, TrainExample, Training, TrainRequest
from openannotate_server.quality import chunks, labels_by_set
from openannotate_server.queue import Cancelled, Permanent, Running, Temporary, enqueue, handler
from openannotate_server.reports import Progress, computes

TRAIN, FORGET = "project.train", "model.forget"
NEEDED = 20  # pictures with objects
LEAST_OBJECTS = 5  # of a class; with fewer there is nothing to learn
FEW_OBJECTS = 50  # of a class; with fewer it is learned badly
_MOST_PICTURES = 20_000  # the last ones finished
_LEAST_CHECKED, _MOST_CHECKED = 5, 500
_USUAL = ExportOptions(
    splits=[Split(name="train", share=0.85), Split(name="val", share=0.15)], seed=0
)
NOTHING = "nothing"  # to keep together: each picture counts by itself
_KINDS = [Kind.BBOX, Kind.POLYGON, Kind.MASK]
_COMPARED = 5  # earlier models that are checked again
_LEAST_SURE = 0.05  # what is kept of what a model says while it is checked
_ASK_EVERY = 2  # seconds
_AT_ONCE = 4
_SAVED_TOGETHER = 50
_AWAY = 15 * 60  # seconds that a server may be gone, such as for an update
_SEND_SECONDS = 300


# --- What there is to learn from ---------------------------------------------------------


def classes_of(schema: LabelSchema) -> list[ObjectClass]:
    """Return the classes that a detector can learn."""
    return [c for c in schema.classes if set(_KINDS) & set(c.kinds)]


@dataclass
class Lesson:
    """The finished pictures of a project, split into those to learn from and those for checking."""

    learn: list[Row[Any]]
    check: list[Row[Any]]
    options: ExportOptions  # how they were split
    from_export: bool  # as in the last export that had splits
    classes: list[ObjectClass]  # those with enough objects
    objects: Counter[str]  # by class, in all pictures
    outlines: bool

    @property
    def rule(self) -> dict[str, Any]:
        """Return how the pictures were split. Models with the same rule can be compared."""
        kept = {"splits", "seed"} | ({"keep_together"} if self.options.keep_together else set())
        return self.options.model_dump(mode="json", include=kept)

    def items(self) -> Select[uuid.UUID]:
        """Return the pictures, those to learn from and those for checking."""
        ids = [t.item_id for t in [*self.learn, *self.check]]
        return select(Item.id).where(Item.id == func.any(cast(ids, ARRAY(UUID))))

    def summary(self) -> dict[str, Any]:
        """Return the numbers for people, and what is needed to compare it with another one."""
        return {
            "pictures": len(self.learn),
            "checking": len(self.check),
            "objects": {i: n for i, n in self.objects.items()},
            "classes": [c.id for c in self.classes],
            "outlines": self.outlines,
            "rule": self.rule,
        }


def _finished(project_id: uuid.UUID, keep_together: str | None = None) -> Any:
    """Return the query for tasks whose labels people made final, the last ones first."""
    return (
        select(
            Task.id,
            Task.item_id,
            Task.final_assignment_id,
            Task.annotation_count,
            Item.key,
            group_of(keep_together).label("group"),
        )
        .join(Assignment, Assignment.id == Task.final_assignment_id)
        .join(Item, Item.id == Task.item_id)
        .where(
            Task.project_id == project_id,
            Task.state == TaskState.DONE,
            Task.gold.is_(None),
            or_(Assignment.stage != Stage.SUGGEST, Assignment.origin == work.BY_AREA),
            Item.state == ItemState.READY,
            Item.modality == Modality.IMAGE,
            Item.width.is_not(None),
            Item.height.is_not(None),
        )
        .order_by(Task.completed_at.desc(), Task.id)
        .limit(_MOST_PICTURES)
    )


async def lesson_of(
    db: AsyncSession,
    project: Project,
    schema: LabelSchema,
    *,
    keep_together: str | None = None,
    rule: dict[str, Any] | None = None,
) -> Lesson:
    """Return what a project can teach now.

    Args:
        db: The session of the request.
        project: Whose finished pictures.
        schema: Its label schema.
        keep_together: What pictures share that are all learned, or all for checking, or NOTHING.
            As the last time when omitted.
        rule: How another lesson split the pictures, to split them the same way.
    """
    if rule:
        options, from_export = _options_of(rule), False
    else:
        options, from_export = await _options_for(db, project.id, keep_together)
    query = _finished(project.id, options.keep_together)
    tasks = (await db.execute(query)).all()
    finals = query.with_only_columns(Task.final_assignment_id).scalar_subquery()
    able = {c.id: c for c in classes_of(schema)}
    is_outline = func.sum(cast(Annotation.kind != Kind.BBOX, Integer))
    count = (
        select(Annotation.class_id, func.count(), is_outline)
        .where(
            Annotation.assignment_id.in_(finals),
            Annotation.kind.in_(_KINDS),
            Annotation.class_id.in_(able),
        )
        .group_by(Annotation.class_id)
    )
    objects, outlined = Counter[str](), 0
    for class_id, n, m in await db.execute(count):
        objects[class_id], outlined = n, outlined + m
    learn, check = _split(tasks, options)
    if len(check) < _LEAST_CHECKED and not options.keep_together:
        options, from_export = _USUAL, False
        learn, check = _split(tasks, options)
    return Lesson(
        learn=learn,
        check=check,
        options=options,
        from_export=from_export,
        classes=[c for i, c in able.items() if objects[i] >= LEAST_OBJECTS],
        objects=objects,
        outlines=2 * outlined > objects.total(),
    )


async def _options_for(
    db: AsyncSession, project_id: uuid.UUID, keep_together: str | None
) -> tuple[ExportOptions, bool]:
    """Return how to split the pictures, and whether that is just as in the last export.

    The shares are those of the last export with splits, or the usual ones. What is kept together
    is what is asked for, or else what it was in that export or in a training after it.
    """
    export = await _last_with_splits(db, project_id)
    usual = _options_of(export.options) if export else _USUAL
    options = usual
    if keep_together is None:
        last = select(Trained).where(Trained.project_id == project_id).order_by(Trained.id.desc())
        trained = await db.scalar(last.limit(1))
        if trained and (export is None or trained.created_at > export.created_at):
            rule = trained.lesson.get("rule", {})
            options = _options_of(rule) if rule.get("keep_together") else usual
    elif keep_together == NOTHING:
        options = _options_of({"splits": usual.splits, "seed": 0}) if usual.keep_together else usual
    elif keep_together != usual.keep_together:
        items = _finished(project_id).with_only_columns(Task.item_id)
        sizes = await sizes_of(db, items, keep_together)
        seed = await seed_for(db, project_id, usual.splits, keep_together, sizes)
        options = _options_of(
            {"splits": usual.splits, "seed": seed, "keep_together": keep_together}
        )
    return options, export is not None and options == usual


async def _last_with_splits(db: AsyncSession, project_id: uuid.UUID) -> Export | None:
    """Return the last export that has both something to learn from and something for checking."""
    query = select(Export).where(Export.project_id == project_id)
    for export in await db.scalars(query.order_by(Export.id.desc()).limit(20)):
        names = {s["name"].lower() for s in export.options.get("splits") or []}
        if names & CHECKING and names - CHECKING:
            return export
    return None


def _options_of(rule: Mapping[str, Any]) -> ExportOptions:
    """Return the options of an export that say how it is split."""
    names = ("splits", "seed", "keep_together")
    return ExportOptions.model_validate({n: rule[n] for n in names if n in rule})


def _split(
    tasks: Sequence[Row[Any]], options: ExportOptions
) -> tuple[list[Row[Any]], list[Row[Any]]]:
    """Return the tasks to learn from and those for checking.

    A few labels give at least some for checking, and many give no more than are needed. Both
    take those with the highest place, so an earlier model has not learned from them either.
    What is kept together stays so: then the pictures that are too many are not learned from.
    """
    if not tasks:
        return [], []
    seed = options.seed or 0
    order = sorted(tasks, key=lambda t: place_of(seed, t.group or t.key), reverse=True)
    check = [t for t in order if (split_of(options, t.key, t.group) or "").lower() in CHECKING]
    if options == _USUAL:
        check = order[: max(len(check), min(_LEAST_CHECKED, len(order) // 4))]
    chosen = {t.id for t in (check if options.keep_together else check[:_MOST_CHECKED])}
    return [t for t in tasks if t.id not in chosen], check[:_MOST_CHECKED]


@computes("training")
async def training_report(report: Report, progress: Progress) -> dict[str, Any]:
    """Count what a project could teach a detector, and say how fair the check of it would be."""
    async with session() as db:
        project = await db.get_one(Project, report.project_id)
        schema = (await work.checker_for(db, project)).schema
        lesson = await lesson_of(
            db, project, schema, keep_together=report.params.get("keep_together")
        )
        offered = await choices(db, lesson.items(), schema)
        alike, helps = await _alike(db, lesson, offered)
    return lesson.summary() | {
        "from_export": lesson.from_export,
        "choices": [c.model_dump(mode="json") for c in offered],
        "alike": alike and alike.model_dump(mode="json"),
        "remedy": helps and helps.model_dump(mode="json"),
    }


async def _alike(
    db: AsyncSession, lesson: Lesson, offered: Sequence[Choice] = ()
) -> tuple[Alike | None, Remedy | None]:
    """Say how many pictures for checking are almost the same as a learned one, and what helps."""
    look = await look_at(db, lesson.items())
    if look is None:
        return None, None
    chosen = {t.item_id for t in lesson.check}
    found = await asyncio.to_thread(look.alike, np.array([i in chosen for i in look.ids]))
    if not found.is_much:
        return found, None
    return found, await remedy(db, look, found, lesson.options.splits, offered)


# --- Sending it --------------------------------------------------------------------------


def _shape(row: Any, *, outlines: bool) -> PredictedLabel:
    """Return a label as the server takes it. Without outlines, the box around it is enough."""
    kind, data = row.kind, row.data
    if not outlines:
        x0, y0, x1, y1 = bounds_of(kind, data)
        kind, data = Kind.BBOX, {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}
    return PredictedLabel(class_id=row.class_id, kind=kind, data=data)


def _unsure(
    schema: LabelSchema, lists: dict[str, dict[str, str]], labels: Sequence[Any]
) -> list[str]:
    """Return the classes of which more objects can be in a picture than are marked."""
    said: dict[str, set[str]] = {}
    for name, classes in lists.items():
        chosen = [r.data["value"] for r in labels if r.class_id == name and r.kind == Kind.ANSWER]
        said[name] = {classes[o] for value in chosen for o in value if o in classes}
    unsure = said.get(NOT_EXHAUSTIVE, set())
    if ABSENT in lists:  # nobody looked for the classes that are neither marked nor absent
        marked = {r.class_id for r in labels}
        unsure |= {c.id for c in schema.classes} - marked - said[ABSENT]
    return sorted(unsure)


async def _examples(
    schema: LabelSchema, lesson: Lesson, server: ModelConnection
) -> list[TrainExample]:
    """Read the pictures and their labels, as the server takes them."""
    known = {c.id for c in lesson.classes}
    lists = class_lists(schema)
    found = []
    for tasks, checking in ((lesson.learn, False), (lesson.check, True)):
        for chunk in chunks(tasks, lambda t: t.annotation_count):
            async with session() as db:
                labels = await labels_by_set(db, [t.final_assignment_id for t in chunk])
                items = await _items_of(db, [t.item_id for t in chunk])
            for t in chunk:
                item, connection = items[t.item_id]
                mine = labels.get(t.final_assignment_id, [])
                marked = [r for r in mine if r.class_id in known and r.kind in _KINDS]
                shapes = [
                    (_shape(r, outlines=lesson.outlines), is_crowd(r.attributes)) for r in marked
                ]
                found.append(
                    TrainExample(
                        item=(await assist.item_ref(item, connection, server.url)).model_copy(
                            update={"content": None}
                        ),
                        labels=[s for s, crowd in shapes if not crowd],
                        crowds=[s for s, crowd in shapes if crowd],
                        unsure=[c for c in _unsure(schema, lists, mine) if c in known],
                        checking=checking,
                    )
                )
    return found


async def _items_of(
    db: AsyncSession, ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, tuple[Item, StorageConnection | None]]:
    query = (
        select(Item, StorageConnection)
        .join(Dataset, Dataset.id == Item.dataset_id)
        .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
        .where(Item.id == func.any(cast(list(ids), ARRAY(UUID))))
    )
    return {item.id: (item, connection) for item, connection in await db.execute(query)}


async def start(
    db: AsyncSession,
    project: Project,
    schema: LabelSchema,
    server: ModelConnection,
    user_id: uuid.UUID,
    keep_together: str | None = None,
) -> Trained:
    """Have a model trained. The caller commits. See lesson_of for keep_together.

    Raises:
        Problem: 409 when one is trained already, 422 when there is too little to learn from.
    """
    # Two requests at once wait for each other here, so only one of them starts a training.
    await db.execute(select(func.pg_advisory_xact_lock(func.hashtext(f"train {project.id}"))))
    if await running(db, project.id):
        raise Problem(409, "already_running", "This project trains a model already")
    lesson = await lesson_of(db, project, schema, keep_together=keep_together)
    count = len(lesson.learn) + len(lesson.check)
    if count < NEEDED or not lesson.classes:
        raise Problem(
            422,
            "nothing_to_learn",
            f"Finish at least {NEEDED} pictures, with {LEAST_OBJECTS} objects of a class",
        )
    if len(lesson.check) < _LEAST_CHECKED or not lesson.learn:
        raise Problem(
            422,
            "nothing_to_check",
            "With what is kept together, too few pictures are left to check the model on, or to "
            "learn from. Keep something else together, or nothing",
        )
    row = Trained(
        project_id=project.id,
        server_id=server.id,
        name=await _name_for(db, project),
        created_by=user_id,
        ontology_version_id=project.ontology_version_id,
        lesson=lesson.summary(),
    )
    db.add(row)
    await db.flush()
    job = enqueue(
        db,
        TRAIN,
        {"trained_model_id": str(row.id)},
        org_id=project.org_id,
        project_id=project.id,
        created_by=user_id,
    )
    await db.flush()
    row.job_id = job.id
    return row


async def _name_for(db: AsyncSession, project: Project) -> str:
    """Return a name that no other model of the organization has."""
    taken = select(ModelConnection.name).where(ModelConnection.org_id == project.org_id)
    trained = select(Trained.name).where(Trained.project_id == project.id)
    names = {*await db.scalars(taken), *await db.scalars(trained)}
    base = project.name.replace(" · ", " ")
    return next(n for i in range(1, 10_000) if (n := f"{base} {i}") not in names)


async def running(db: AsyncSession, project_id: uuid.UUID) -> Trained | None:
    """Return the training that goes on in a project."""
    query = (
        select(Trained)
        .join(Job, Job.id == Trained.job_id)
        .where(
            Trained.project_id == project_id,
            Job.state.in_([JobState.QUEUED, JobState.RUNNING]),
        )
    )
    return await db.scalar(query.limit(1))


# --- The job -----------------------------------------------------------------------------


@handler(TRAIN, is_long=True)
async def train(job: Running) -> dict[str, Any]:
    """Have a model trained, connect it, and measure it. Started again, it goes on."""
    id_ = uuid.UUID(job.payload["trained_model_id"])
    async with session() as db:
        row = await db.get(Trained, id_)
        if row is None:
            raise Permanent("This training was deleted")
        server = await db.get(ModelConnection, row.server_id) if row.server_id else None
        if server is None:
            raise Permanent("The model server was disconnected")
        project = await db.get_one(Project, row.project_id)
        schema = (await work.checker_for(db, project)).schema
        if row.connection_id is None and not row.training:
            await job.progress(0, "Reading the labels")
            lesson = await lesson_of(db, project, schema, rule=row.lesson["rule"])
            alike, _ = await _alike(db, lesson)
            row.lesson = lesson.summary() | {
                "alike": alike and alike.model_dump(mode="json"),
                "kept_aside": [str(t.final_assignment_id) for t in lesson.check],
            }
            row.ontology_version_id = project.ontology_version_id
            await db.commit()
        else:
            lesson = None
    try:
        async with net.client(seconds=_SEND_SECONDS) as http:
            if lesson:
                request = TrainRequest(
                    id=str(id_),
                    name=row.name,
                    classes=[assist.class_hint(c, {}) for c in lesson.classes],
                    examples=await _examples(schema, lesson, server),
                    outlines=lesson.outlines,
                )
                await _patiently(
                    lambda: assist.call(http, server, "/train", request.model_dump(mode="json"))
                )
            if row.connection_id is None:
                done = await _follow(job, http, server, row)
                await _connect(project, server, row, done)
            await _measure(job, http, project, row)
    except Cancelled:
        await _forget(server, id_)
        raise
    except ModelError as exc:
        raise Permanent(f"{server.name}: {exc}") from exc
    async with session() as db:
        row = await db.get_one(Trained, id_)
        score = row.score or {}
        payload = {
            "project_id": str(project.id),
            "project_name": project.name,
            "model_connection_id": str(row.connection_id),
            "name": row.name,
            "pictures": row.lesson["pictures"],
            "found": score.get("found"),
            "right": score.get("right"),
        }
        await emit(db, "model.trained", payload, org_id=project.org_id, project_id=project.id)
        await db.commit()
    return payload


async def _patiently[T](ask: Callable[[], Awaitable[T]]) -> T:
    """Ask a server that may be starting again just now."""
    waited = 0.0
    while True:
        try:
            return await ask()
        except ModelBusy:
            if waited >= _AWAY:
                raise
            await asyncio.sleep(10)
            waited += 10


_DOING = {
    "waiting": "Waiting for another training",
    "fetching": "Fetching the pictures",
    "training": "Learning",
    "packing": "Packing the model",
    "done": "Checking the model",
}


async def _follow(
    job: Running, http: httpx.AsyncClient, server: ModelConnection, row: Trained
) -> Training:
    """Wait until the server has made the model, and keep what it says about it."""
    path = f"/train/{row.id}"
    before = None
    while True:
        now = _read(await _patiently(lambda: assist.call(http, server, path)))
        if now != before:
            before = now
            async with session() as db:
                mine = await db.get_one(Trained, row.id)
                mine.training = now.model_dump(mode="json")
                await db.commit()
        if now.state == "failed":
            raise Permanent(now.problem or "The training failed")
        share = {"fetching": 0.1 * now.progress, "waiting": 0.1}.get(
            now.state, 0.1 + 0.8 * now.progress
        )
        await job.progress(share, _DOING[now.state])
        if now.state == "done":
            return now
        await asyncio.sleep(_ASK_EVERY)


def _read(answer: Any) -> Training:
    try:
        return Training.model_validate(answer)
    except ValidationError as exc:
        raise ModelError("The answer does not follow the protocol for training") from exc


async def _connect(project: Project, server: ModelConnection, row: Trained, done: Training) -> None:
    """Make the result one more connected model."""
    model = ModelConnection(
        org_id=project.org_id,
        name=row.name,
        kind="http",
        url=server.url,
        secret=server.secret,
        config={"trained": str(row.id)},
    )
    found = await assist.check(model)
    score = done.score
    async with session() as db:
        taken = select(ModelConnection.id).where(
            ModelConnection.org_id == project.org_id, ModelConnection.name == model.name
        )
        mine = await db.get_one(Trained, row.id)
        if await db.scalar(taken.limit(1)):
            model.name = mine.name = await _name_for(db, project)
        model.config |= found | {
            "checked_at": datetime.now(UTC).isoformat(),
            "problem": None,
            "min_confidence": score.min_confidence if score else 0.3,
        }
        db.add(model)
        await db.flush()
        mine.connection_id = model.id
        await db.commit()
        row.connection_id, row.name = model.id, model.name


# --- How good it is ----------------------------------------------------------------------


async def _measure(job: Running, http: httpx.AsyncClient, project: Project, row: Trained) -> None:
    """Have this model and earlier ones answer the pictures for checking, and compare them."""
    async with session() as db:
        checker = await work.checker_for(db, project)
        tasks = await _kept_aside(db, row)
        query = select(Trained, ModelConnection).join(
            ModelConnection, ModelConnection.id == Trained.connection_id
        )
        earlier = (
            await db.execute(
                query.where(Trained.project_id == project.id, Trained.id <= row.id)
                .order_by(Trained.id.desc())
                .limit(_COMPARED)
            )
        ).all()
    # One that split the pictures another way may have learned from some of these.
    rule = row.lesson["rule"]
    compared = [(t, m) for t, m in earlier if t.id == row.id or t.lesson.get("rule") == rule]
    for place, (trained, model) in enumerate(compared):
        try:
            plan = assist.plan_run(model, project, checker, {}, _LEAST_SURE)
            origin = trained.origin or f"{model.name} · {trained.created_at:%Y-%m-%d %H:%M:%S} UTC"
            await _answer(job, http, plan, origin, tasks, first=place == 0)
        except (ModelError, Problem):
            if place == 0:
                raise
            continue  # an earlier one is gone, or knows none of the classes any more
        score = await _score(checker.schema, trained, model, origin, tasks)
        async with session() as db:
            mine = await db.get_one(Trained, trained.id)
            mine.score = score | {"alike": row.lesson["alike"]}
            mine.origin = origin
            await db.commit()


async def _kept_aside(db: AsyncSession, row: Trained) -> Sequence[Row[Any]]:
    """Return the tasks that were for checking when a training began, with their labels of then."""
    ids = [uuid.UUID(i) for i in row.lesson["kept_aside"]]
    query = (
        select(
            Task.id,
            Task.item_id,
            Task.annotation_count,
            Assignment.id.label("final_assignment_id"),
        )
        .join(Assignment, Assignment.task_id == Task.id)
        .where(Assignment.id == func.any(cast(ids, ARRAY(UUID))))
    )
    return (await db.execute(query)).all()


async def _answer(
    job: Running,
    http: httpx.AsyncClient,
    plan: assist.Plan,
    origin: str,
    tasks: Sequence[Row[Any]],
    *,
    first: bool,
) -> None:
    """Keep what a model says about finished tasks, those left out that it answered before."""
    async with session() as db:
        there = select(Assignment.task_id).where(
            Assignment.project_id == job.project_id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == origin,
        )
        done = set(await db.scalars(there))
    left = [t for t in tasks if t.id not in done]
    turns = asyncio.Semaphore(_AT_ONCE)
    assert job.project_id is not None

    async def ask(
        task: Row[Any], item: Item, connection: StorageConnection | None
    ) -> tuple[uuid.UUID, list[PredictedLabel]]:
        async with turns:
            labels, _ = await _patiently(lambda: assist.ask(http, plan, item, connection))
            return task.id, labels

    for start_ in range(0, len(left), _SAVED_TOGETHER):
        some = left[start_ : start_ + _SAVED_TOGETHER]
        message = "Checking the model" if first else "Checking earlier models on the same pictures"
        await job.progress(0.9 + (0.08 if first else 0.09) * start_ / len(left), message)
        async with session() as db:
            items = await _items_of(db, [t.item_id for t in some])
        answers = dict(await asyncio.gather(*(ask(t, *items[t.item_id]) for t in some)))
        async with session() as db:
            await suggestions.save(
                db, job.project_id, plan.model.name, origin, answers, finished=True
            )
            await db.commit()


async def _score(
    schema: LabelSchema,
    trained: Trained,
    model: ModelConnection,
    origin: str,
    tasks: Sequence[Row[Any]],
) -> dict[str, Any]:
    """Compare what a model said about some tasks with their final labels."""
    sure = model.config["min_confidence"]
    evaluator = Evaluator(schema, iou=0.5, min_confidence=sure)
    async with session() as db:
        said = select(Assignment.task_id, Assignment.id).where(
            Assignment.project_id == trained.project_id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == origin,
        )
        made = {task_id: id_ for task_id, id_ in await db.execute(said)}
    for chunk in chunks([t for t in tasks if t.id in made], lambda t: 5 * t.annotation_count):
        ids = [i for t in chunk for i in (t.final_assignment_id, made[t.id])]
        async with session() as db:
            labels = await labels_by_set(db, ids)
        for t in chunk:
            evaluator.add(
                str(t.id), labels.get(t.final_assignment_id, []), labels.get(made[t.id], [])
            )
    found = await asyncio.to_thread(evaluator.result)
    known = set(trained.lesson["classes"])
    classes = [c for c in found["classes"] if c["class_id"] in known]
    step = round(100 * sure)
    objects = sum(c["support"] for c in classes)
    # Classes that nothing was suggested for have no counts.
    hits = sum(c["hits_from"][step] for c in classes if c.get("hits_from"))
    given = sum(c["suggested_from"][step] for c in classes if c.get("suggested_from"))
    precisions = [c["average_precision"] for c in classes if c["average_precision"] is not None]
    right: Counter[str] = Counter()  # objects with the right class, by picture
    for c in classes:
        right.update(dict(found["cells"].get(cell_key(None, c["class_id"], c["class_id"]), [])))
    return {
        "checked": hashlib.sha256(" ".join(sorted(str(t.id) for t in tasks)).encode()).hexdigest(),
        "pictures": found["task_count"],
        "objects": objects,
        "found": hits / objects if objects else 0,
        "right": hits / given if given else None,
        "ap50": sum(precisions) / len(precisions) if precisions else 0,
        "min_confidence": sure,
        "classes": [
            {
                "class_id": c["class_id"],
                "objects": c["support"],
                "found": c["recall"],
                "right": c["precision"],
                "ap50": c["average_precision"],
            }
            for c in classes
        ],
        "best": [task_id for task_id, _ in right.most_common(5)],
        "worst": found["worst"],
    }


# --- Models nobody wants any more --------------------------------------------------------


async def _forget(server: ModelConnection, id_: uuid.UUID | str) -> None:
    async with net.client() as http:
        with contextlib.suppress(assist.ModelMissing):  # it is gone already
            await assist.call(http, server, f"/models/{id_}", method="DELETE")


async def trained_here(
    db: AsyncSession, model_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, uuid.UUID | None]:
    """Return which of these models were trained here, each with its server if that is there."""
    trained = select(Trained.connection_id, Trained.server_id)
    rows = await db.execute(trained.where(Trained.connection_id.in_(model_ids)))
    return {model_id: server_id for model_id, server_id in rows if model_id}


async def tie(db: AsyncSession, server: ModelConnection) -> None:
    """Tie the models that a server says it made to it, after it was connected again or moved.

    They are asked where it is now, with its key.
    """
    found = await db.execute(
        select(Trained, ModelConnection)
        .join(ModelConnection, ModelConnection.id == Trained.connection_id)
        .where(
            ModelConnection.org_id == server.org_id,
            cast(Trained.id, String).in_(server.config.get("made", [])),
            or_(Trained.server_id.is_(None), Trained.server_id == server.id),
        )
    )
    for trained, model in found:
        trained.server_id = server.id
        model.url, model.secret = server.url, server.secret
        model.config = model.config | {"problem": None}
    await db.commit()


async def forget_soon(db: AsyncSession, model: ModelConnection) -> None:
    """Have the files of a trained model removed, because it is disconnected. The caller commits."""
    trained = await db.scalar(select(Trained).where(Trained.connection_id == model.id))
    if trained and trained.server_id:
        about = {"server_id": str(trained.server_id), "trained": str(trained.id)}
        enqueue(db, FORGET, about, org_id=model.org_id)


@handler(FORGET)
async def forget(job: Running) -> None:
    """Remove a model from the server that trained it."""
    async with session() as db:
        server = await db.get(ModelConnection, uuid.UUID(job.payload["server_id"]))
    if server is None:
        return
    try:
        await _forget(server, job.payload["trained"])
    except ModelBusy as exc:
        raise Temporary(str(exc)) from exc
    except ModelError as exc:
        raise Permanent(str(exc)) from exc
