"""Which classes and answers an item probably has, where there are too many to look through.

Two things say it together: how well the name of a class fits what one sees, reads or hears, by the
model that finds items by meaning, and in how many finished tasks of the project it was used. On
photos of LVIS
(1,203 classes) a third of the classes that people marked are among the first eight, and on photos
of Open Images eight in ten of those eight are right. What is common finds next to nothing in the
first, and what fits finds less than half as much in the second.
"""

import hashlib
import json
import logging
import uuid
from collections import Counter
from collections.abc import Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np
from sqlalchemy import Text, case, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import search
from openannotate_server.alike import DESCRIBED, WAYS, Way
from openannotate_server.assist import ModelError
from openannotate_server.config import data_dir
from openannotate_server.errors import Problem
from openannotate_server.labels import LabelSchema, Modality
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Item,
    ItemEmbedding,
    Stage,
    Task,
    TaskState,
)

log = logging.getLogger(__name__)

MANY = 100  # classes or options; fewer can be looked through
_GIVEN = 20
_TASKS = 1000  # the last finished ones, which say what is common
# How much being common counts. The best on four sets of photos and one of texts was 1 to 2.
_COMMON = 1.5


async def likely_in(
    db: AsyncSession, org_id: uuid.UUID, task: Task, schema: LabelSchema
) -> dict[str, list[str]]:
    """Return the classes and the options that an item probably has, the likeliest first.

    Classes are under "", options under the id of their question, and only where there are many.
    Nothing is there when no model has seen the item, or the one that has is gone.
    """
    lists = {"": [(c.id, c.name) for c in schema.classes if c.kinds]}
    lists |= {q.id: [(o.id, o.name) for o in q.options] for q in schema.questions}
    lists = {name: names for name, names in lists.items() if len(names) > MANY}
    if not lists:
        return {}
    stored = await db.execute(
        select(
            Item.modality,
            ItemEmbedding.way,
            ItemEmbedding.model,
            ItemEmbedding.embedding.cast(Text),
        )
        .join(ItemEmbedding, ItemEmbedding.item_id == Item.id)
        .where(Item.id == task.item_id, ItemEmbedding.embedding.is_not(None))
    )
    read = {Way(way): (WAYS[Modality(kind)], model, v) for kind, way, model, v in stored}
    # Of what words can describe, this is what says most about the item.
    way = next(
        (w for order, _, _ in read.values() for w in order if w in DESCRIBED and w in read), None
    )
    if way is None:
        return {}
    _, model, vector = read[way]
    item = np.array(json.loads(vector), np.float32)
    used = await _used(db, task, list(lists))
    found = {}
    try:
        embedder = await search.find_embedder(db, org_id, way)
        await db.close()  # a slow model must not hold a database connection
        for of, names in lists.items():
            fits = await _meanings(embedder, model, [name for _, name in names]) @ item
            common = np.log1p([used[of, key] for key, _ in names])
            score = (fits - fits.mean()) / fits.std() + _COMMON * common
            found[of] = [names[i][0] for i in np.argsort(-score, kind="stable")[:_GIVEN]]
    except (Problem, ModelError) as exc:
        log.warning("nothing is known to be likely: %s", exc)
        return {}
    return found


async def _used(db: AsyncSession, task: Task, lists: Sequence[str]) -> Counter[tuple[str, str]]:
    """Return in how many finished tasks each class was drawn and each option chosen."""
    finished = (
        select(Task.id)
        .where(Task.project_id == task.project_id, Task.state == TaskState.DONE, Task.id != task.id)
        .order_by(Task.id.desc())
        .limit(_TASKS)
    )
    rows = await db.execute(
        select(
            Annotation.task_id,
            Annotation.class_id,
            case((Annotation.kind == "answer", Annotation.data["value"])).label("value"),
        )
        .join(Assignment, Assignment.id == Annotation.assignment_id)
        .where(
            Assignment.task_id.in_(finished),
            Assignment.state == AssignmentState.SUBMITTED,
            Assignment.stage != Stage.SUGGEST,
            or_(Annotation.kind != "answer", Annotation.class_id.in_(lists)),
        )
        .distinct()
    )
    seen = set()
    for task_id, class_id, value in rows:
        if value is None:
            seen.add((task_id, "", class_id))
        else:
            for option in value if isinstance(value, list) else [value]:
                seen.add((task_id, class_id, option))
    return Counter((of, key) for _, of, key in seen)


async def _meanings(embedder: search.Embedder, model: str, names: Sequence[str]) -> np.ndarray:
    """Return the vectors that a model makes of names, which it does only once.

    Raises:
        ModelError: If it does not answer, or is not the one that has seen the items.
    """
    phrases = [f"a photo of {name}" if embedder.way == Way.LOOK else name for name in names]
    key = hashlib.sha256("\n".join([model, *phrases]).encode()).hexdigest()[:16]
    path = data_dir() / "names" / f"{key}.npy"
    if not path.exists():
        made_by, made = await search.description_vectors(embedder, phrases)
        if made_by != model:
            raise ModelError(f"The items were indexed by {model}, and not by {made_by}")
        path.parent.mkdir(exist_ok=True)
        # Another process may be doing the same, so the file appears in one step.
        with NamedTemporaryFile(dir=path.parent, suffix=".part", delete=False) as f:
            np.save(f, made)
        Path(f.name).replace(path)
    return np.load(path)
