"""Which model people prefer, from the comparisons in final labels.

It counts what people said about the answers of models that have a name: at every turn of the
conversations that people held with models, and in chats whose responses say which model wrote
them. The shares come with the range in which the true ones lie with a certainty of 95 %. The
turns of one conversation are about the same thing and judged by the same person, so they say
less than as many separate comparisons, and the ranges are wider for it.
"""

import asyncio
import base64
import math
import uuid
from collections import Counter, defaultdict
from collections.abc import Iterator
from dataclasses import dataclass, field
from itertools import combinations
from typing import Any

from sqlalchemy import exists, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import layers, maps
from openannotate_server.alike import NAMES, Way
from openannotate_server.conversations import complete, content_with, turns_of_all
from openannotate_server.datasets import find_facets
from openannotate_server.db import session
from openannotate_server.firstpass import wilson
from openannotate_server.items import datasets_of, preview_of
from openannotate_server.labels import Kind, Question
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Dataset,
    Item,
    MapPoint,
    Project,
    Report,
    Stage,
    Task,
    TaskState,
)
from openannotate_server.reports import Progress, computes
from openannotate_server.tasklist import shuffled
from openannotate_server.work import checker_for

KIND = "preferred"
_MOST_TASKS = 50_000  # with these, a share is known to half a percent
_AT_ONCE = 500
_EXAMPLES = 4  # for each model and each one it was compared with
_MOST_GROUPS = 40
_Z = 1.96  # standard deviations that chance hardly ever reaches, for a certainty of 95 %

Json = dict[str, Any]
Answers = dict[tuple[str, str | None], Any]


@dataclass
class _Count:
    """How often one model was preferred to another, or to all others."""

    by_task: defaultdict[uuid.UUID, list[int]] = field(
        default_factory=lambda: defaultdict(lambda: [0, 0, 0])  # preferred, equal, not preferred
    )
    steps: Counter[int] = field(default_factory=Counter)  # how much better, less than 0 for worse

    def add(self, task_id: uuid.UUID, value: float) -> None:
        self.by_task[task_id][0 if value > 0 else 1 if value == 0 else 2] += 1
        self.steps[round(value)] += 1

    def result(self) -> Json:
        preferred, equal, other = (sum(t[i] for t in self.by_task.values()) for i in range(3))
        times, of = _worth([(t[0], sum(t)) for t in self.by_task.values()])
        low, high = wilson(times, of) if of else (0.0, 1.0)
        # Equals say nothing about which of the two is better.
        decided = [(t[0], t[0] + t[2]) for t in self.by_task.values() if t[0] + t[2]]
        return {
            "compared": preferred + equal + other,
            "preferred": preferred,
            "equal": equal,
            "low": low,
            "high": high,
            "is_better": _is_better(*_worth(decided)),
        }


def _is_better(times: float, of: float) -> bool | None:
    """Return whether something was preferred more often than not, or None when it may be chance.

    Two that are equally good give the same answer four times in a row in one of eight cases. The
    half that is taken away makes this say what the exact test does, also for so few.
    """
    more = times - of / 2
    return more > 0 if abs(more) - 0.5 > _Z * math.sqrt(of) / 2 else None


def _worth(tasks: list[tuple[int, int]]) -> tuple[float, float]:
    """Return a count and a total, given those of each task, as if all had been separate ones.

    Comparisons in one task are alike. That is measured, and they count for as many separate ones
    as would be this uncertain: for one each when all of a task always go the same way.
    """
    total = sum(n for _, n in tasks)
    if not total:
        return 0.0, 0.0
    share = sum(k for k, _ in tasks) / total
    simple = share * (1 - share) / total
    worth = float(len(tasks))
    if simple and len(tasks) > 1:
        between = sum((k - share * n) ** 2 for k, n in tasks) / total**2
        between *= len(tasks) / (len(tasks) - 1)
        worth = min(max(total * simple / between, len(tasks)), total) if between else float(total)
    return share * worth, worth


def _compared(question: Question, answers: Answers, place: str, ids: list[str]) -> Iterator[Any]:
    """Yield pairs of responses, and how much better the first is than the second."""
    if question.type == "rating":
        about = {i: answers.get((question.id, f"{place}responses/{i}")) for i in ids}
        sign = -1 if (question.weight or 0) < 0 else 1
        for (a, one), (b, other) in combinations(about.items(), 2):
            if one is not None and other is not None:
                yield a, b, (one - other) * sign
        return
    value = answers.get((question.id, place.removesuffix("/") or None))
    if value is None or len(ids) < 2:
        return
    if question.type == "preference":
        yield ids[0], ids[1], -value
        return
    places = {i: n for n, group in enumerate(value) for i in group}
    for a, b in combinations([i for i in ids if i in places], 2):
        yield a, b, places[b] - places[a]


class _Tally:
    """Counts what people said about one question."""

    def __init__(self, question: Question) -> None:
        self.question = question
        self.groups: dict[str, _Tally] = {}
        self._pairs: defaultdict[tuple[str, str], _Count] = defaultdict(_Count)
        self._alone: defaultdict[str, _Count] = defaultdict(_Count)
        self._examples: defaultdict[tuple[str, str], list[Json]] = defaultdict(list)

    def add(
        self, task_id: uuid.UUID, content: Json, answers: Answers, group: str | None = None
    ) -> None:
        """Count what was said about one item or conversation, also in the group that it is in."""
        if group is not None:
            self.groups.setdefault(group, _Tally(self.question)).add(task_id, content, answers)
        if (turns := content.get("turns")) is None:
            parts = [(None, content.get("responses") or [], preview_of(content))]
        else:
            parts = [
                (n, [r for r in t["responses"] if r["id"] in complete(t)], t["message"])
                for n, t in enumerate(turns)
            ]
        for turn, responses, asked in parts:
            models = {r["id"]: r.get("model") for r in responses}
            place = "" if turn is None else f"turns/{turn}/"
            for a, b, value in _compared(self.question, answers, place, [*models]):
                one, other = models[a], models[b]
                if not one or not other or one == other:
                    continue
                for x, y, v in ((one, other, value), (other, one, -value)):
                    self._pairs[x, y].add(task_id, v)
                    self._alone[x].add(task_id, v)
                if value:
                    pair = (one, other) if value > 0 else (other, one)
                    said = {"task_id": str(task_id), "turn": turn, "by": abs(value)}
                    kept = [*self._examples[pair], said | {"asked": (asked or "")[:300]}]
                    self._examples[pair] = sorted(kept, key=lambda e: -e["by"])[:_EXAMPLES]

    def result(self) -> Json:
        """Return the models, the most preferred first."""
        models = []
        for name, count in self._alone.items():
            against = [
                {
                    "model": other,
                    **pair.result(),
                    "steps": [{"by": by, "count": n} for by, n in sorted(pair.steps.items())]
                    if self.question.type == "preference"
                    else [],
                    "lost": self._examples[other, name],
                }
                for (one, other), pair in self._pairs.items()
                if one == name
            ]
            against.sort(key=lambda p: (-p["compared"], p["model"]))
            models.append({"model": name, **count.result(), "against": against})
        # Half of what was equal counts, or whoever is often as good as the others would be last.
        models.sort(key=lambda m: -(m["preferred"] + m["equal"] / 2) / m["compared"])
        groups = [{"name": name, **tally.result()} for name, tally in self.groups.items()]
        groups.sort(key=lambda g: (-g["compared"], g["name"]))
        return {
            "id": self.question.id,
            "title": self.question.title,
            "compared": sum(m["compared"] for m in models) // 2,
            "models": models,
            "groups": [g for g in groups[:_MOST_GROUPS] if g["compared"]],
        }


def comparing(questions: list[Question]) -> list[Question]:
    """Return the questions that say which response is better, those of the most direct type."""
    for scope, kind in (("item", "preference"), ("item", "ranking"), ("response", "rating")):
        if found := [q for q in questions if q.scope == scope and q.type == kind]:
            return found
    return []


async def not_final_yet(db: AsyncSession, project_id: uuid.UUID) -> dict[TaskState, int]:
    """Count the tasks that people judged and that are not final, by what they wait for.

    Those in review wait for a reviewer, and those to do for more people.
    """
    judged = exists().where(
        Assignment.task_id == Task.id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state == AssignmentState.SUBMITTED,
    )
    waiting = Task.state.in_([TaskState.REVIEW, TaskState.TODO])
    query = select(Task.state, func.count()).where(
        Task.project_id == project_id, Task.gold.is_(None), waiting, judged
    )
    return dict((await db.execute(query.group_by(Task.state))).all())


@computes(KIND)
async def preferred_report(report: Report, progress: Progress) -> Json:
    """Count which model people preferred in the final labels of a project."""
    assert report.project_id is not None
    async with session() as db:
        project = await db.get_one(Project, report.project_id)
        asked = comparing((await checker_for(db, project)).schema.questions)
        final = (
            Task.project_id == project.id,
            Task.final_assignment_id.is_not(None),
            Task.gold.is_(None),
        )
        total = await db.scalar(select(func.count()).where(*final)) or 0
        chosen = select(Task.id, Task.final_assignment_id, Task.item_id).where(*final)
        tasks = (await db.execute(chosen.order_by(shuffled()).limit(_MOST_TASKS))).all()
        datasets = await _datasets_of(db, project)
        splits = await _splits(db, datasets)
        groups = _Groups(report.params.get("by"))
        await groups.read_maps(db, project, datasets)
    tallies = [_Tally(q) for q in asked]
    for start in range(0, len(tasks) if asked else 0, _AT_ONCE):
        part = tasks[start : start + _AT_ONCE]
        said = await _said(
            part, [q.id for q in asked], groups, has_turns=bool(project.workflow.get("talk"))
        )
        await asyncio.to_thread(_count_all, tallies, said)
        await progress((start + len(part)) / len(tasks), f"{start + len(part):,} tasks counted")
    questions = [t.result() for t in tallies]
    return {
        "questions": [q for q in questions if q["compared"]],
        "splits": splits,
        "sampled": len(tasks) < total,
    }


async def _datasets_of(db: AsyncSession, project: Project) -> list[Dataset]:
    """Return the datasets that a project has items of."""
    theirs = select(Dataset).where(Dataset.id.in_(datasets_of(project.id)))
    return list(await db.scalars(theirs.order_by(Dataset.id)))


async def _splits(db: AsyncSession, datasets: list[Dataset]) -> list[Json]:
    """Return what tells the items of a project apart: groups of the map, and columns."""
    found = {}
    there = await maps.newest_in(db, [dataset.id for dataset in datasets])
    ways = {way for of_one in there.values() for way, m in of_one.items() if len(m.regions) > 1}
    if len(ways) == 1:
        found["region"] = "Groups of the map"
    elif ways:
        found = {f"region:{way}": f"Groups by {NAMES[way]}" for way in Way if way in ways}
    for dataset in datasets:
        for name, values in (await find_facets(db, dataset)).metadata.items():
            if len(values) > 1:
                found[f"metadata:{name}"] = name
    return [{"by": by, "name": name} for by, name in found.items()]


class _Groups:
    """Says in which group an item is: one of the map, or a value in a column of its metadata."""

    def __init__(self, by: str | None) -> None:
        self.by = by
        self._names: dict[uuid.UUID, list[str | None]] = {}  # for each point of a map

    async def read_maps(self, db: AsyncSession, project: Project, datasets: list[Dataset]) -> None:
        """Read the groups of the maps. Those of several datasets have nothing in common."""
        kind, _, way = (self.by or "").partition(":")
        for dataset in datasets if kind == "region" else []:
            if made := await maps.newest(db, dataset.id, Way(way) if way else None):
                view = await layers.View.of_project(db, made, project, is_blind=False)
                layer = await layers.layer(db, view, "region")
                more = f" ({dataset.name})" if len(datasets) > 1 else ""
                names = [f"{v.name}{more}" for v in layer.values]
                codes = base64.b64decode(layer.codes)
                self._names[made.id] = [names[c] if c < len(names) else None for c in codes]

    async def of(self, db: AsyncSession, item_ids: list[uuid.UUID]) -> dict[uuid.UUID, str]:
        """Return the groups of items. Those in none are left out."""
        kind, _, name = (self.by or "").partition(":")
        if kind == "region":
            at = select(MapPoint.item_id, MapPoint.map_id, MapPoint.n).where(
                MapPoint.map_id.in_(self._names), MapPoint.item_id.in_(item_ids)
            )
            found = {i: self._names[of][n] for i, of, n in await db.execute(at)}
        elif kind == "metadata":
            value = select(Item.id, Item.meta[name].astext).where(Item.id.in_(item_ids))
            words = {"true": "Yes", "false": "No"}
            found = {i: words.get(v, v) for i, v in await db.execute(value)}
        else:
            found = {}
        return {i: group for i, group in found.items() if group}


async def _said(
    tasks: Any, question_ids: list[str], groups: _Groups, *, has_turns: bool
) -> list[tuple[uuid.UUID, Json, Answers, str | None]]:
    """Return what these tasks are about, with the answers to these questions and their group."""
    finals = [t.final_assignment_id for t in tasks]
    a = Annotation
    async with session() as db:
        items = select(Item.id, Item.content).where(Item.id.in_([t.item_id for t in tasks]))
        contents = {i: content or {} for i, content in await db.execute(items)}
        group_of = await groups.of(db, [*contents])
        turns = await turns_of_all(db, finals) if has_turns else {}
        labels = select(a.assignment_id, a.class_id, a.data).where(
            a.assignment_id.in_(finals), a.kind == Kind.ANSWER, a.class_id.in_(question_ids)
        )
        answers: defaultdict[uuid.UUID, Answers] = defaultdict(dict)
        for holder, question_id, data in await db.execute(labels):
            answers[holder][question_id, data.get("target")] = data["value"]
    found = []
    for task in tasks:
        content, holder = contents[task.item_id], task.final_assignment_id
        content = content_with(content, turns.get(holder, [])) if has_turns else content
        found.append((task.id, content, answers[holder], group_of.get(task.item_id)))
    return found


def _count_all(tallies: list[_Tally], said: list[Any]) -> None:
    for tally in tallies:
        for one in said:
            tally.add(*one)
