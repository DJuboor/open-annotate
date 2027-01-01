"""Which model people prefer, from the comparisons in finished tasks.

It counts what people said about the answers of models that have a name: at every turn of the
conversations that people held with models, and in chats whose responses say which model wrote
them. Everybody who compared counts, and a reviewer who changed the answer counts once beside
them. What a model answered is never counted, only how much of it there is.

The order of the models comes from all comparisons together, see strengths.py. The shares come with
the range in which the true ones lie with a certainty of 95 %. The turns of one conversation are
about the same thing, and one person judges many things in the same way, so these say less than as
many separate comparisons, and the ranges are wider for it.
"""

import asyncio
import base64
import math
import uuid
from collections import Counter, defaultdict
from collections.abc import Collection
from dataclasses import asdict, dataclass, field
from typing import Any

from sqlalchemy import and_, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server import layers, maps
from openannotate_server.alike import NAMES, Way
from openannotate_server.conversations import complete, content_with, turns_of_all
from openannotate_server.datasets import find_facets
from openannotate_server.db import session
from openannotate_server.firstpass import wilson
from openannotate_server.formats.language import plain_text
from openannotate_server.formats.training import compared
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
from openannotate_server.strengths import Comparison, at_equal_length, met, strengths
from openannotate_server.suggestions import name_of
from openannotate_server.tasklist import shuffled
from openannotate_server.work import BY_AREA, checker_for

KIND = "preferred_models"
_MOST_TASKS = 50_000  # with these, a share is known to half a percent
_AT_ONCE = 500
_EXAMPLES = 4  # for each model and each one it was compared with
_MOST_GROUPS = 40
_Z = 1.96  # standard deviations that chance hardly ever reaches, for a certainty of 95 %

Json = dict[str, Any]
Answers = dict[tuple[str, str | None], Any]


@dataclass
class _Said:
    """What one person, or a model, answered in one task."""

    task_id: uuid.UUID
    who: str  # of a model, its name
    is_model: bool
    is_known: bool  # whether who is somebody here, and not the file that the answers came in
    content: Json
    answers: Answers
    group: str | None


@dataclass
class _Count:
    """How often one model was preferred to another, or to all others."""

    by_answer: defaultdict[tuple[uuid.UUID, str], list[int]] = field(
        default_factory=lambda: defaultdict(lambda: [0, 0, 0])  # preferred, equal, not preferred
    )
    steps: Counter[int] = field(default_factory=Counter)  # how much better, less than 0 for worse

    def add(self, task_id: uuid.UUID, who: str, value: float) -> None:
        self.by_answer[task_id, who][0 if value > 0 else 1 if value == 0 else 2] += 1
        self.steps[round(value)] += 1

    def result(self) -> Json:
        preferred, equal, other = (sum(t[i] for t in self.by_answer.values()) for i in range(3))
        times, of = _worth({k: (t[0], sum(t)) for k, t in self.by_answer.items()})
        low, high = wilson(times, of) if of else (0.0, 1.0)
        # Equals say nothing about which of the two is better.
        decided = {k: (t[0], t[0] + t[2]) for k, t in self.by_answer.items() if t[0] + t[2]}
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


def _worth(answers: dict[tuple[Any, Any], tuple[int, int]]) -> tuple[float, float]:
    """Return a count and a total, given those of each task and person, as if all were separate.

    Comparisons in one task are alike, and so are those of one person. That is measured, and they
    count for as many separate ones as would be this uncertain: for one each when all of a task
    always go the same way.
    """
    total = sum(n for _, n in answers.values())
    if not total:
        return 0.0, 0.0
    share = sum(k for k, _ in answers.values()) / total
    simple = share * (1 - share) / total

    def between(groups: Collection[Any], place: int | None) -> float:
        """Return how uncertain the share is when everything in a group is alike."""
        apart = dict.fromkeys(groups, 0.0)
        for key, (k, n) in answers.items():
            apart[key if place is None else key[place]] += k - share * n
        return sum(d**2 for d in apart.values()) / total**2 * len(apart) / (len(apart) - 1)

    tasks, people = {task for task, _ in answers}, {person for _, person in answers}
    worth = float(len(tasks))
    if simple and len(tasks) > 1:
        uncertain, least = between(tasks, 0), len(tasks)
        if len(people) > 1:
            # What is alike in an answer is in both, so it is taken away once.
            uncertain += max(between(people, 1) - between(answers, None), 0)
            least = min(least, len(people))
        worth = min(max(total * simple / uncertain, least), total) if uncertain else float(total)
    return share * worth, worth


def _length(response: Json) -> int | None:
    """Return how many characters a response has for its reader, or None when it is no text."""
    texts = [
        plain_text(message.get("content"))
        for message in response.get("messages") or [response]
        if message.get("role", "assistant") == "assistant"
    ]
    return None if None in texts else sum(len(text or "") for text in texts)


def _how_much_longer(one: int | None, other: int | None) -> float | None:
    """Return how much longer the first is than the second, from -1 to 1."""
    if one is None or other is None:
        return None
    return (one - other) / max(one + other, 1)


class _Tally:
    """Counts what people said about one question."""

    def __init__(self, question: Question) -> None:
        self.question = question
        self.groups: dict[str, _Tally] = {}
        self._rows: list[Comparison] = []
        self._pairs: defaultdict[tuple[str, str], _Count] = defaultdict(_Count)
        self._alone: defaultdict[str, _Count] = defaultdict(_Count)
        self._longer = _Count()
        self._people: set[str] = set()
        self._brought_in = 0  # comparisons in a file that does not say who made them
        self._by_models: Counter[str] = Counter()
        # By task and turn, as several people may have said the same about one.
        self._examples: defaultdict[tuple[str, str], dict[Any, Json]] = defaultdict(dict)

    def add(self, said: _Said, *, in_group: bool = False) -> None:
        """Count what was said about one item or conversation, also in the group that it is in."""
        if said.group is not None and not in_group:
            self.groups.setdefault(said.group, _Tally(self.question)).add(said, in_group=True)
        content = said.content
        if (turns := content.get("turns")) is None:
            parts = [(None, content.get("responses") or [], preview_of(content))]
        else:
            parts = [
                (n, [r for r in t["responses"] if r["id"] in complete(t)], t["message"])
                for n, t in enumerate(turns)
            ]
        for turn, responses, asked in parts:
            by_id = {r["id"]: r for r in responses}
            place = "" if turn is None else f"turns/{turn}/"
            for a, b, value in compared(self.question, said.answers, place, [*by_id]):
                one, other = by_id[a].get("model"), by_id[b].get("model")
                if not one or not other or one == other:
                    continue
                if said.is_model:
                    self._by_models[said.who] += 1
                    continue
                gap = _how_much_longer(_length(by_id[a]), _length(by_id[b]))
                self._count(said, one, other, value, gap)
                if value:
                    self._keep(said, turn, asked, one, other, value)

    def _count(self, said: _Said, one: str, other: str, value: float, gap: float | None) -> None:
        task_id, who = said.task_id, said.who
        self._rows.append(Comparison(task_id, who, one, other, value, gap))
        for x, y, v in ((one, other, value), (other, one, -value)):
            self._pairs[x, y].add(task_id, who, v)
            self._alone[x].add(task_id, who, v)
        if value and gap:
            self._longer.add(task_id, who, value if gap > 0 else -value)
        if said.is_known:
            self._people.add(who)
        else:
            self._brought_in += 1

    def _keep(
        self, said: _Said, turn: int | None, asked: str | None, one: str, other: str, value: float
    ) -> None:
        """Keep the clearest examples of one model that was better than another."""
        kept = self._examples[(one, other) if value > 0 else (other, one)]
        key, by = (said.task_id, turn), abs(value)
        if key in kept and kept[key]["by"] >= by:
            return
        kept[key] = {"task_id": str(said.task_id), "turn": turn, "by": by}
        kept[key]["asked"] = (asked or "")[:300]
        if len(kept) > _EXAMPLES:
            del kept[min(kept, key=lambda k: kept[k]["by"])]

    def result(self, *, in_group: bool = False) -> Json:
        """Return the models, the most preferred first."""
        models = []
        for n, names in enumerate(met(self._rows)):
            rows = [r for r in self._rows if r.first in names]
            found = strengths(rows, names)
            alike = {} if in_group else at_equal_length(rows, names)
            for name in sorted(names, key=lambda m: -found[m].share):
                models.append(
                    {
                        "model": name,
                        **self._alone[name].result(),
                        "strength": asdict(found[name]),
                        "at_equal_length": asdict(alike[name]) if alike else None,
                        "compared_in": n,
                        "against": [] if in_group else self._against(name),
                    }
                )
        groups = [{"name": g, **tally.result(in_group=True)} for g, tally in self.groups.items()]
        groups.sort(key=lambda g: (-g["compared"], g["name"]))
        return {
            "id": self.question.id,
            "title": self.question.title,
            "compared": len(self._rows),
            "people": len(self._people),
            "brought_in": self._brought_in,
            "by_models": [{"name": m, "compared": n} for m, n in self._by_models.most_common()],
            "longer": self._longer.result() if self._longer.by_answer else None,
            "models": models,
            "groups": [g for g in groups[:_MOST_GROUPS] if g["compared"]],
        }

    def _against(self, name: str) -> list[Json]:
        """Return how a model did against each one that it was compared with."""
        against = [
            {
                "model": other,
                **pair.result(),
                "steps": [{"by": by, "count": n} for by, n in sorted(pair.steps.items())]
                if self.question.type == "preference"
                else [],
                "lost": sorted(self._examples[other, name].values(), key=lambda e: -e["by"]),
            }
            for (one, other), pair in self._pairs.items()
            if one == name
        ]
        return sorted(against, key=lambda p: (-p["compared"], p["model"]))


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
    """Count which model people preferred in the finished tasks of a project."""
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
    questions = [await asyncio.to_thread(t.result) for t in tallies]
    return {
        "questions": [q for q in questions if q["compared"] or q["by_models"]],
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
) -> list[_Said]:
    """Return who answered these questions in these tasks, and what it was about."""
    finals = [t.final_assignment_id for t in tasks]
    a, a_final = Assignment, aliased(Assignment)
    is_mine = a.id == Task.final_assignment_id
    submitted = a.state == AssignmentState.SUBMITTED
    # A reviewer who accepted the answer of a person only said that it is right, but one who
    # accepted that of a model is the first person to answer.
    is_from_model = and_(
        a.stage == Stage.REVIEW,
        a.based_on == Task.final_assignment_id,
        a_final.stage == Stage.SUGGEST,
    )
    counted = or_(is_mine, and_(submitted, or_(a.stage == Stage.ANNOTATE, is_from_model)))
    query = (
        select(a.id, a.task_id, a.user_id, a.stage, a.origin, a.version, a.based_on)
        .join(Task, Task.id == a.task_id)
        .join(a_final, a_final.id == Task.final_assignment_id)
        .where(a.task_id.in_([t.id for t in tasks]), Task.final_assignment_id.in_(finals), counted)
        .order_by(a.id)
    )
    async with session() as db:
        items = select(Item.id, Item.content).where(Item.id.in_([t.item_id for t in tasks]))
        contents = {i: content or {} for i, content in await db.execute(items)}
        group_of = await groups.of(db, [*contents])
        attempts = (await db.execute(query)).all()
        turns = await turns_of_all(db, [x.id for x in attempts]) if has_turns else {}
        # Work that nobody changed still has its labels where it started.
        held = {x.id: (x.based_on if x.version == 0 else None) or x.id for x in attempts}
        labels = select(Annotation.assignment_id, Annotation.class_id, Annotation.data).where(
            Annotation.assignment_id.in_({*held.values()}),
            Annotation.kind == Kind.ANSWER,
            Annotation.class_id.in_(question_ids),
        )
        answers: defaultdict[uuid.UUID, Answers] = defaultdict(dict)
        for holder, question_id, data in await db.execute(labels):
            answers[holder][question_id, data.get("target")] = data["value"]
    item_of = {t.id: t.item_id for t in tasks}
    by_people = {x.task_id for x in attempts if x.stage != Stage.SUGGEST}
    found = []
    for x in attempts:
        is_model = x.stage == Stage.SUGGEST
        if is_model and (x.task_id in by_people or x.origin == BY_AREA):
            continue  # somebody compared them as well, or gave many tasks one answer on the map
        who = str(x.user_id or x.origin)
        item_id = item_of[x.task_id]
        content = contents[item_id]
        found.append(
            _Said(
                task_id=x.task_id,
                who=(name_of(x.origin) or "a file") if is_model else who,
                is_model=is_model,
                is_known=x.user_id is not None,
                content=content_with(content, turns.get(x.id, [])) if has_turns else content,
                answers=answers[held[x.id]],
                group=group_of.get(item_id),
            )
        )
    return found


def _count_all(tallies: list[_Tally], said: list[_Said]) -> None:
    for tally in tallies:
        for one in said:
            tally.add(one)
