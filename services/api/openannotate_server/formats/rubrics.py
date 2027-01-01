"""Prompts with criteria of their own: the files of HealthBench and of Rubrics as Rewards.

HealthBench (https://github.com/openai/simple-evals) has a file of prompts, each with criteria that
give or take points, and writes one with a row for each response that says which of them it meets.
Rubrics as Rewards (arXiv 2507.17746) has a question, a reference answer and a rubric in each row.
"""

import hashlib
from collections.abc import Iterator, Mapping
from typing import Any

from openannotate_server.agreement import criteria_scores
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    Format,
    ImportItem,
    Record,
    Source,
    register,
)
from openannotate_server.formats.language import answers_of, plain_text, split_of, write_line
from openannotate_server.formats.training import Unused, with_written
from openannotate_server.formats.training_files import answer_of, item_of, rows_of
from openannotate_server.labels import Kind, Modality
from openannotate_server.rows import FIELDS, verdict_in

Json = dict[str, Any]


# --- Reading verdicts --------------------------------------------------------------------


def read_graded(source: Source) -> Iterator[ImportItem]:
    """Yield the items of a file that says for each criterion whether the response meets it.

    Every row is an item with one response, or a conversation that ends with what is judged.
    """
    names = source.files(".jsonl", ".json") or source.files(".parquet")
    if not names:
        raise ValueError("there is no .jsonl, .json or .parquet file in it")
    for name in names:
        for row in _graded_rows(source, name):
            field = next((f for f in FIELDS["rubric"] if _has_verdicts(row.get(f))), None)
            if field is None:
                source.warn("Left out {n rows} that do not say which criteria are met")
                continue
            others = {name for name in FIELDS["rubric"] if name != field}
            item = item_of({k: v for k, v in row.items() if k not in others})
            content = item.content or {}
            responses = content.get("responses") or []
            if len(responses) > 1:
                raise ValueError("a row has verdicts, and more than one response they can be about")
            part = f"responses/{responses[0]['id']}/" if responses else ""
            for criterion, about in zip(content.get("rubric") or [], row[field], strict=True):
                if verdict := verdict_in(about):
                    target = f"{part}criteria/{criterion['id']}"
                    label = answer_of("met", verdict.is_met, target, verdict.reason)
                    item.labels.append(label)
            yield item


def _graded_rows(source: Source, name: str) -> Iterator[Json]:
    """Yield the rows of a file, also of the one in which HealthBench keeps all of its results."""
    for row in rows_of(source, name):
        results = row.get("metadata")
        if isinstance(results, dict) and "example_level_metadata" in results:
            yield from results["example_level_metadata"]
        else:
            yield row


def _has_verdicts(criteria: Any) -> bool:
    return isinstance(criteria, list) and any(
        isinstance(c, dict) and verdict_in(c) is not None for c in criteria
    )


# --- HealthBench -------------------------------------------------------------------------

# What only a row about a response has.
_OF_RESPONSES = ("rubric_items", "completion", "completion_id", "score", "usage")
_KEPT = {"reference": "reference_answer", "context": "context", "tools": "tools"}


def _criterion_row(n: int, criterion: Json) -> Json:
    """Return a criterion as it came, without the id that it only got here."""
    own = {} if criterion["id"] == f"c{n}" else {"id": criterion["id"]}
    given = {k: v for k, v in criterion.items() if k not in ("id", "criterion", "points", "tags")}
    return {
        "criterion": criterion["criterion"],
        "points": criterion.get("points", 1),
        "tags": criterion.get("tags") or [],
        **given,
        **own,
    }


class _HealthBench:
    """Writes the prompts with their criteria, and a row for each response that was graded."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive, self._schema = archive, info.schema
        self._question = next(
            (q for q in info.schema.questions if q.scope == "criterion" and q.type == "boolean"),
            None,
        )
        self._unused = Unused(archive, info.schema, [self._question] if self._question else [])
        if self._question is None and not any(q.type == "rubric" for q in info.schema.questions):
            archive.warn("Wrote only the prompts: no yes or no question is about the criteria")

    def add(self, record: Record) -> None:
        record = with_written(record, self._schema)
        self._unused.look(record)
        content, split = record.item.content or {}, split_of(record)
        if not content.get("rubric"):
            self._archive.leave_out(
                "Left out: {n labels} of items without criteria", len(record.labels)
            )
            return
        criteria = [_criterion_row(n, c) for n, c in enumerate(content["rubric"], 1)]
        about = {k: v for k, v in record.item.metadata.items() if k not in _OF_RESPONSES}
        about |= {name: content[k] for k, name in _KEPT.items() if content.get(k)}
        # Every row of the original has these, and its program reads them.
        about = {"example_tags": [], "ideal_completions_data": None, **about}
        about.setdefault("prompt_id", record.item.key)
        if record.canary:
            about.setdefault("canary", record.canary)
        messages = content.get("messages") or []
        # Without responses, what the criteria are about is the last answer in the conversation.
        is_last = not content.get("responses") and messages and messages[-1]["role"] == "assistant"
        asked = messages[:-1] if is_last else messages
        row = {**about, "prompt": asked, "rubrics": criteria}
        write_line(self._archive, f"{split}/prompts.jsonl", row)
        if self._question is None:
            return
        answers = answers_of(record)
        scores = criteria_scores(
            self._question, content, {asked: a["value"] for asked, a in answers.items()}
        )
        last = {None: [messages[-1]]} if is_last else {}
        for target, said in (last or _responses(content)).items():
            place = f"{target}/criteria/" if target else "criteria/"
            given = [
                answers.get((self._question.id, f"{place}{c['id']}")) for c in content["rubric"]
            ]
            if not any(given):
                continue
            if not all(given):
                self._archive.leave_out(
                    "Left out {n responses} with criteria that nobody answered", 0
                )
                self._archive.left_out += sum(map(bool, given))
                continue
            graded = [
                {**c, "criteria_met": a["value"], "explanation": a.get("note") or ""}
                for c, a in zip(criteria, given, strict=True)
                if a
            ]
            words = plain_text(said[-1].get("content")) or ""
            code = hashlib.sha256(f"{about['prompt_id']}{words}".encode()).hexdigest()
            whole = {
                "score": scores.get(target),
                "rubric_items": graded,
                "prompt": asked,
                "completion": said,
                **{k: v for k, v in about.items() if k in ("prompt_id", "canary")},
                "completion_id": code,
            }
            if usage := record.item.metadata.get("usage"):
                whole["usage"] = usage
            write_line(self._archive, f"{split}/graded.jsonl", whole)

    def finish(self) -> None:
        """Everything is written already."""


def _responses(content: Mapping[str, Any]) -> dict[str | None, list[Json]]:
    return {
        f"responses/{r['id']}": r.get("messages")
        or [{"content": r.get("content") or "", "role": "assistant"}]
        for r in content.get("responses") or []
    }


register(
    Format(
        id="healthbench",
        name="HealthBench (prompts with criteria)",
        description="prompt and rubrics for each item, and for each response which criteria it "
        "meets, why, and its score. JSON Lines, as the public code reads and writes them.",
        modalities=frozenset({Modality.CHAT}),
        kinds=frozenset({Kind.ANSWER}),
        writer=_HealthBench,
        reader=read_graded,
        how_to_load=(
            "prompts.jsonl has the prompts with their criteria, for healthbench_eval.py in\n"
            "https://github.com/openai/simple-evals. graded.jsonl has a row for each response\n"
            "whose criteria were all answered, like the results of that program.\n\n"
            "score is the points of the criteria that are met, divided by the sum of the points\n"
            "above zero, and never below 0. The program lets a single response go below 0, and\n"
            "only cuts the mean over all of them off at 0."
        ),
    )
)


# --- Rubrics as Rewards ------------------------------------------------------------------


class _Rewards:
    """Writes a question, a reference answer and a rubric for each item."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive, self._schema = archive, info.schema

    def add(self, record: Record) -> None:
        record = with_written(record, self._schema)
        content = record.item.content or {}
        if record.labels:
            self._archive.leave_out(
                "Left out the grades of {n items}: this format has only prompts and criteria",
                len(record.labels),
            )
        question = _question(content.get("messages") or [])
        if not content.get("rubric") or question is None:
            self._archive.warn("Left out {n items} without criteria, or whose prompt is not text")
            return
        rubric = [
            {
                "description": c.get("description") or c["criterion"],
                "title": c["criterion"],
                "weight": c.get("points", 1),
            }
            for c in content["rubric"]
        ]
        about = {k: v for k, v in record.item.metadata.items() if k not in _OF_RESPONSES}
        if record.canary:
            about.setdefault("canary", record.canary)
        row = {
            "question": question,
            "reference_answer": content.get("reference") or "",
            **about,
            "rubric": rubric,
            "rubric_list": [c["description"] for c in rubric],
            "rubric_count": len(rubric),
        }
        write_line(self._archive, f"{split_of(record)}.jsonl", row)

    def finish(self) -> None:
        """Everything is written already."""


def _question(messages: list[Json]) -> str | None:
    """Return what is asked as one text, with who said what when there are several messages."""
    texts = [plain_text(m.get("content")) for m in messages]
    if not texts or None in texts:
        return None
    if len(texts) == 1:
        return texts[0]
    return "\n\n".join(f"{m['role']}: {t}" for m, t in zip(messages, texts, strict=True))


register(
    Format(
        id="rubrics_as_rewards",
        name="Rubrics as Rewards (RaR)",
        description="question, reference_answer and rubric, each criterion with a title, a "
        "description and a weight. JSON Lines.",
        modalities=frozenset({Modality.CHAT}),
        kinds=frozenset({Kind.ANSWER}),
        writer=_Rewards,
        how_to_load=(
            "The rows are like those of https://huggingface.co/datasets/anisha2102/RaR-Medicine.\n\n"
            "    from datasets import load_dataset\n"
            '    rows = load_dataset("json", data_files="train.jsonl")'
        ),
    )
)
