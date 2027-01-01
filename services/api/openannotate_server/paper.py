"""What a paper needs to say how well people agree: every number, and every answer behind them.

The numbers are those of the page, and the answers are those that they were computed from, with a
number in place of every person. So anybody can compute them again with another program.
"""

import io
import uuid
import zipfile
from collections import Counter
from collections.abc import AsyncIterator, Iterator, Sequence
from datetime import datetime
from typing import Any

from openannotate_server.agreement import Comparer
from openannotate_server.db import session
from openannotate_server.formats.common import csv_row
from openannotate_server.quality import Compared, Reader, chunks, compared_tasks
from openannotate_server.stats import safe_cell

_NUMBERS = (
    "about",  # everything, or the class, question, rubric or pair of people
    "id",
    "name",
    "number",  # what it is called
    "value",
    "low",
    "high",
    "level",
    "distance",
    "by_chance",
    "items",
    "people",
)
_RATINGS = (
    "item",
    "part",
    "about",
    "id",
    "name",
    "person",
    "value",
    "saw_suggestions",
    "submitted_at",
)


def rows_of(found: dict[str, Any]) -> Iterator[dict[str, Any]]:
    """Return every number of a report on agreement, each with what it is about."""
    people = _numbered(found)

    def number(
        about: dict[str, Any], name: str, source: dict[str, Any], key: str = "value", **more: Any
    ) -> Iterator[dict[str, Any]]:
        value = source.get(key)
        if value is None:
            return
        own = key in ("value", "alpha", "kappa")  # others say which number their range is about
        low, high = (source.get(end if own else f"{key}_{end}") for end in ("low", "high"))
        items = {"items": source.get("item_count"), "people": source.get("people")}
        items = {k: v for k, v in items.items() if isinstance(v, int)}
        row = about | {"number": name, "value": value, "low": low, "high": high}
        yield row | items | more

    def beyond(about: dict[str, Any], row: dict[str, Any], key: str) -> Iterator[dict[str, Any]]:
        how = {k: row[k] for k in ("level", "distance", "by_chance")}
        yield from number(about, row["coefficient"], row, key, **how)

    everything = {"about": "everything", "people": len(people)}
    yield from number(everything, "agreement", found, "agreement", items=found["sampled"])
    yield from beyond(everything, found["beyond_chance"], "value")
    if unaided := found["suggestions"]:
        about = everything | {"about": "everything, where nobody saw suggestions"}
        yield from number(about, "agreement", unaided, "agreement")
        yield from beyond(about, unaided["beyond_chance"], "value")
    for row in found["classes"]:
        kind = {"alpha": "question", "iou": "class", "f1": "relation"}[row["metric"]]
        about = {"about": kind, "id": row["class_id"], "name": row["name"]}
        about |= {"items": row["item_count"], "people": row["people"]}
        yield from number(about, "agreement", row, "agreement")
        yield from beyond(about, row, "alpha")
        if row["presence"]:
            level = {"level": "nominal", "distance": "an item has one or none"}
            yield from number(about, "krippendorff_alpha_of_presence", row["presence"], **level)
        if row["gwet"]:
            weights = "quadratic weights" if row["gwet"]["name"] == "AC2" else "the same or another"
            yield from number(about, row["gwet"]["name"], row["gwet"], distance=weights)
        if row["icc"]:
            yield from number(about, "ICC(A,1)", row["icc"])
        if row["rare"]:
            yield from number(about, "specific_agreement_on_rare_answers", row["rare"], "agreement")
    for row in found["rubrics"]:
        about = {"about": "rubric", "name": row["group"]}
        yield from number(about, "agreement", row, "agreement")
        yield from number(about, "krippendorff_alpha", row, "alpha", level="interval")
    for row in found["measures"]:
        kind = "class" if row["class_id"] else "everything that was marked"
        about = {"about": kind, "id": row["class_id"], "name": row["class_name"]}
        yield from number(about, row["measure"], row)
    for pair in found["pairs"]:
        about = {"about": f"people {people[pair['a']]} and {people[pair['b']]}", "people": 2}
        yield from number(about, "agreement", pair, "agreement")
        yield from number(about, "beyond_chance", pair, "kappa")
        names = {row["class_id"]: row["name"] for row in found["classes"]}
        for row in pair["by_class"]:
            about |= {"id": row["class_id"], "name": names[row["class_id"]]}
            yield from number(about, "agreement", row, "agreement")
            yield from number(about, row["coefficient"], row, "kappa")


def _numbered(found: dict[str, Any]) -> dict[str, int]:
    """Number the people of a report, from 1. Who is who is nobody's business outside."""
    return {person: n for n, person in enumerate(sorted(found["people"]), 1)}


class _Sink(io.RawIOBase):
    """Takes what an archive writes until it is sent."""

    def __init__(self) -> None:
        self._parts: list[bytes] = []

    def writable(self) -> bool:
        return True

    def write(self, data: Any) -> int:
        self._parts.append(bytes(data))
        return len(data)

    def taken(self) -> bytes:
        """Return what was written since the last time."""
        data = b"".join(self._parts)
        self._parts.clear()
        return data


async def archive(
    project_id: uuid.UUID, title: str, found: dict[str, Any], computed_at: datetime
) -> AsyncIterator[bytes]:
    """Return the file for a paper, a part at a time.

    Args:
        project_id: The project.
        title: What it is called.
        found: The report on its agreement, as quality.quality_report returns it.
        computed_at: When that was computed. What people did since is left out.
    """
    async with session() as db:
        reader = await Reader.of(db, project_id)
        _, tasks = await compared_tasks(db, project_id, computed_at)
    people, comparer, out = _numbered(found), Comparer(reader.checker.schema), _Sink()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as packed:
        packed.writestr("README.md", readme(title, found, computed_at))
        rows = [[_cell(row.get(c)) for c in _NUMBERS] for row in rows_of(found)]
        packed.writestr("agreement.csv", b"".join(map(csv_row, [_NUMBERS, *rows])))
        yield out.taken()
        with packed.open("ratings.csv", "w") as file:
            file.write(csv_row(_RATINGS))
            for chunk in chunks(tasks, lambda t: t.annotation_count * t.labels_wanted):
                async with session() as db:
                    items = await reader.read(db, [t.id for t in chunk])
                for item in items:
                    for row in _ratings(comparer, item, people):
                        file.write(csv_row(row))
                yield out.taken()
    yield out.taken()


def _ratings(comparer: Comparer, item: Compared, people: dict[str, int]) -> Iterator[Sequence[Any]]:
    """Return what each person said about an item: answers, and how many they marked of a class."""
    schema = comparer.schema
    sets = [comparer.read(o.labels, o.nothing_ticked) for o in item.opinions]
    counts = [
        Counter({c: len(group) for (c, _), group in s.objects.items()})
        + Counter(comparer.counted_as(r[0]) for r in s.relations)
        for s in sets
    ]
    marked = [m for m in comparer.marks if any(m.id in count for count in counts)]
    for opinion, said, count in zip(item.opinions, sets, counts, strict=True):
        if opinion.user_id not in people:
            continue
        who, when = people[opinion.user_id], opinion.submitted_at
        end = (int(opinion.saw_suggestions), when.isoformat() if when else None)
        for (question, target), value in said.answers.items():
            about = ("question", question, safe_cell(schema.titles[question]), who)
            yield safe_cell(item.key), target, *about, _value(value), *end
        for mark in marked:
            about = ("marks", mark.id, safe_cell(mark.name), who)
            yield safe_cell(item.key), None, *about, count[mark.id], *end


def _value(value: Any) -> Any:
    """Return an answer as one cell: ids of options, with a | between several of them."""
    if isinstance(value, bool):
        return int(value)
    if not isinstance(value, list):
        return _cell(value)
    return " | ".join("=".join(v) if isinstance(v, list) else v for v in value) or "(none)"


def _cell(value: Any) -> Any:
    return safe_cell(value) if isinstance(value, str) else value


def readme(title: str, found: dict[str, Any], computed_at: datetime) -> str:
    """Return a paragraph for the paper, and how each number is computed."""
    people, whole = len(found["people"]), found["beyond_chance"]
    sentences = [
        f"{people} people labeled {found['compared']:,} items, each item by at least two of them, "
        "who did not see each other's work.",
        f"They agree on {found['agreement']:.0%} on average over items"
        + _range(found["agreement_low"], found["agreement_high"], "{:.0%}")
        + ".",
    ]
    if found["sampled"] < found["compared"]:
        sentences[0] += f" The numbers are from {found['sampled']:,} of them, drawn at random."
    if whole["value"] is not None:
        name = {
            "krippendorff_alpha": "Krippendorff's alpha",
            "distance_alpha": "Corrected for chance with labels of different items "
            "(Braylan et al., 2022), agreement",
        }[whole["coefficient"]]
        level = f" ({whole['level']})" if whole["level"] else ""
        sentences.append(
            f"{name}{level} is {whole['value']:.2f}"
            + _range(whole["low"], whole["high"], "{:.2f}")
            + "."
        )
    if unaided := found["suggestions"]:
        alone = unaided["beyond_chance"]
        sentences.append(
            f"In {found['suggested_items']:,} items somebody started from suggestions of a model."
        )
        if unaided["agreement"] is not None:
            sentences.append(
                f"In the other {unaided['item_count']:,} people agree on {unaided['agreement']:.0%}"
                + _range(unaided["agreement_low"], unaided["agreement_high"], "{:.0%}")
                + (f", {alone['value']:.2f} beyond chance" if alone["value"] is not None else "")
                + "."
            )
    sentences.append("Intervals are 95% bootstrap intervals over items (1,000 draws).")
    return _README.format(
        title=" ".join(title.split()),
        computed_at=f"{computed_at:%Y-%m-%d %H:%M} UTC",
        paragraph=" ".join(sentences),
    )


def _range(low: float | None, high: float | None, how: str) -> str:
    return "" if low is None else f" (95% CI {how.format(low)} to {how.format(high)})"


_README = """\
# Agreement in {title}

Computed by OpenAnnotate on {computed_at}.

## For the paper

{paragraph}

## Files

`agreement.csv` has one row for each number: what it is about, what it is called (`number`), its
`value`, and the `low` and `high` end of its 95% interval. `by_chance` is how much people agree who
guess, in the same measure as the row called `agreement`.

`ratings.csv` has one row for each answer of each person. `part` is the response or message it is
about, and empty for the whole item. `person` is a number. `value` is the id of an option, 1 or 0
for yes or no, and the ids of several options with a | between them, or (none). Where people mark
things, `about` is marks and `value` is how many of the class this person marked; where they are is
in the exports of the project. `saw_suggestions` is 1 when the person started from what a model
suggested. Work that was handed in after the numbers were computed is not in it.

    import pandas
    ratings = pandas.read_csv("ratings.csv")
    one = ratings[ratings["id"] == "your_question"]
    table = one.pivot(index=["item", "part"], columns="person", values="value")

## How each number is computed

Every item weighs the same, however many people labeled it and however many parts it has. Reviewers
do not count. Where more people were asked because the first ones disagreed, only the first ones
count, because the others saw only the hardest items. Whoever saw a question with several options
and ticked none has answered it, with none of them.

- `agreement`: how much two people say the same about an item, from 0 to 1, as the mean over pairs
  of people and then over items. For answers it is the share that is equal, or how close they are.
  For what people mark it is the overlap of matched objects, where one that only one person marked
  counts 0. Fields of an object count for half of it.
- `krippendorff_alpha`: 1 - observed disagreement / expected disagreement, with the `level` and
  `distance` of the row (Krippendorff, Content Analysis). It pools all answers to a question, so an
  item with more parts has more weight in it.
- `distance_alpha`: 1 - (mean of 1 - agreement for the same item) / (mean of 1 - agreement for two
  different items of about the same size), from up to 5,000 such pairs. Items where both marked
  nothing are in neither mean. It is the correction of Braylan, Alonso and Lease, "Measuring
  Annotator Agreement Generally across Complex Structured, Multi-object, and Free-text Annotation
  Tasks" (2022).
- `krippendorff_alpha_of_presence`: the alpha of whether an item has the class at all.
- `AC1`, `AC2`: Gwet's coefficients, which stay high where nearly all answers are the same. AC2 has
  quadratic weights.
- `ICC(A,1)`: two-way, absolute agreement, single rater (McGraw and Wong, 1996), from the items that
  the largest group of the same people all answered.
- `specific_agreement_on_rare_answers`: when one person gives another answer than the usual one, how
  often another person does too.
- `cohen_kappa`: for two people, with quadratic weights where answers have an order. `beyond_chance`
  of two people is about all that they said.
- Intervals: the 2.5% and 97.5% points of 1,000 draws of items with replacement, all parts of an
  item together. Where something did not happen once, such as a difference, the interval also
  reaches as far as it may be without having been seen yet.
- `same_50`, `same_75`: F1 of objects matched at an overlap (IoU) of 0.5 and 0.75. `overlap` is the
  mean overlap of matched objects, where one without a partner counts 0.
- `table_structure`, `table_text`: GriTS_Top and GriTS_Con of tables in documents (Smock, Pesala and
  Abraham, 2022), where a table that only one person has counts 0. Text is compared where both
  have some.
- `exact`: F1 of marked text that begins and ends at the same character.
- `voxels`: Dice of the area marked, over all slices or frames of an item together.
- `identity`: IDF1, the share of frames in which one object is followed as one.
- `same_time`: the share of the time that either person labeled in which both gave the same class,
  or of the equal parts of a recording, such as the half minutes of a night.
- `moments`: F1 of moments at most 150 ms apart. `edges_10`, `edges_20`, `edges_50`: the share
  of the edges of matched stretches that are at most 10, 20 and 50 ms apart.
- `words`, `characters`: 1 - edit distance / length of the longer text.
"""
