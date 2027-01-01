"""Decision models: what to ask about an item, and how to read the probabilities they answer with.

A decision model reads an item once and says, for many questions at the same time, how likely each
possible answer is. It writes no text, so it is fast and cheap, and its doubt can be measured. That
is what a first pass over a dataset needs. Questions without a fixed set of answers (text, numbers
and rankings) are left to people, and so is writing a rubric.

Several companies offer such models, and some run on your own machines. They speak three dialects:

    systemone  TypeSafe, Fastino, OpenRouter, and the servers of the open models Clef and Kev
    gemini     Google
    openai     OpenAI

What is known about their habits decides how they are asked:

    - They rather choose something than nothing. A choice therefore always has "none of these",
      and a question for which the model takes it stays open for a person.
    - They favor an answer for its place in a pair. Two responses are compared in both orders,
      and the probabilities are averaged. (Both were measured in arXiv 2611.22949.)
    - Each company means something else by "confidence". Here it is always the probability of the
      answer that was chosen, taken from the probabilities themselves.
    - Each decision is weighed by itself, so all criteria that came with an item fit into one
      request. What they count is not said.

This module only translates. assist.py sends the requests.
"""

import math
import re
from collections import defaultdict
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from itertools import batched
from typing import Any, Literal
from urllib.parse import urlsplit

from openannotate_server import llm
from openannotate_server.checks import criterion_in, targets_of
from openannotate_server.labels import Kind, Modality, Option, Question
from openannotate_server.protocol import PredictedLabel
from openannotate_server.similarity import preferred

NONE = "none_of_these"
# Options that already say that nothing else fits, by id or name.
_SAYS_NONE = re.compile(
    r"(none|other|n/?a|not[ _]applicable|unknown|unclear|unsure)(?![a-z])", re.IGNORECASE
)
_MOST_OPTIONS = 255
_MOST_LEVELS = 10  # of a score; longer scales are asked as a choice
_TOGETHER = 200  # decisions in one request
_PICTURE = "picture-7d1f0c52"  # stands for the image where a dialect wants a name for it

Probabilities = dict[str, float]


@dataclass(frozen=True)
class Decision:
    """One thing to decide. options holds the possible answers and what they mean."""

    question: Question
    target: str | None
    type: Literal["yes_no", "choice", "score"]
    text: str
    options: dict[str, str] = field(default_factory=dict)
    option: str | None = None  # of a question with several answers, the one this is about
    is_swapped: bool = False  # the model reads the first two responses in the other order


@dataclass(frozen=True)
class Round:
    """What is sent together: something to read, and what to decide about it."""

    evidence: str
    pictures: list[str]  # addresses of those inside a chat
    decisions: list[Decision]


# --- Asking ------------------------------------------------------------------------------


def can_ask(question: Question) -> bool:
    """Return whether a question has a fixed set of answers that a model can weigh."""
    if question.type in ("select", "multiselect"):
        return len(question.options) < _MOST_OPTIONS
    return question.type in ("boolean", "rating", "preference")


def build(
    modality: Modality,
    content: dict[str, Any] | None,
    *,
    questions: Sequence[Question],
    instructions: str = "",
) -> list[Round]:
    """Return what to ask about an item. Empty when no question applies to it."""
    content = content or {}
    names = llm.names_of(content)
    asked = [
        decision
        for q in questions
        if can_ask(q)
        for target in targets_of(q, content)
        for decision in _decisions(q, target, names, criterion_in(content, target))
    ]
    evidence = _evidence(modality, content, instructions)
    plain = [d for d in asked if not d.is_swapped]
    rounds = [Round(*evidence, list(some)) for some in batched(plain, _TOGETHER)]
    if swapped := [d for d in asked if d.is_swapped]:
        first, second, *others = content["responses"]
        turned = content | {"responses": [second, first, *others]}
        rounds.append(Round(*_evidence(modality, turned, instructions), swapped))
    return rounds


def _evidence(
    modality: Modality, content: dict[str, Any], instructions: str
) -> tuple[str, list[str]]:
    item, pictures = "Look at the picture.", []
    if modality != Modality.IMAGE:
        item, pictures = llm.describe_item(modality, content)
    if instructions.strip():
        item = f"<guidelines>\n{instructions.strip()}\n</guidelines>\n\n{item}"
    return item, pictures


def _decisions(
    q: Question, target: str | None, names: dict[str, str], criterion: dict[str, Any] | None
) -> Iterator[Decision]:
    """Split a question into decisions that each have one answer."""
    title = f"{q.group}: {q.title}" if q.group else q.title
    about = f"About {llm.part_name(target, names)}: " if target else ""
    words = f"The criterion: {llm.words_of(criterion)}" if criterion else None
    text = "\n".join(filter(None, [about + title, q.help, words]))
    if q.type == "boolean":
        yield Decision(q, target, "yes_no", text)
    elif q.type == "select":
        options = {o.id: _meaning(o) for o in q.options}
        if not any(_SAYS_NONE.match(word) for o in q.options for word in (o.id, o.name)):
            options[NONE] = "None of the other answers is right"
        yield Decision(q, target, "choice", text, options)
    elif q.type == "multiselect":
        for o in q.options:
            is_it = f"{text}\nIs this one of the right answers: {_meaning(o)}"
            yield Decision(q, target, "yes_no", is_it, option=o.id)
    elif q.type == "rating":
        assert q.min is not None and q.max is not None  # the label schema fills them in
        low, high = int(q.min), int(q.max)
        levels = {str(v): str(v) for v in range(low, high + 1)}
        levels[str(low)] += " (lowest)"
        levels[str(high)] += " (highest)"
        yield Decision(
            q, target, "score" if len(levels) <= _MOST_LEVELS else "choice", text, levels
        )
    elif len(names) > 1:
        compare = f"{text}\nCompare response_1 with response_2."
        words = q.comparisons("response_1", "response_2")
        levels = {str(level): text for level, text in words.items()}
        yield Decision(q, target, "score", compare, levels)
        yield Decision(q, target, "score", compare, levels, is_swapped=True)


def _meaning(option: Option) -> str:
    return f"{option.name}. {option.description}" if option.description else option.name


# --- The dialects ------------------------------------------------------------------------


def styles(url: str) -> list[dict[str, Any]]:
    """Return the ways in which a model at this address may want to be asked, likeliest first.

    People type the whole address of the API or only its beginning, so each comes with the full one.
    """
    base, host = url.rstrip("/"), urlsplit(url).hostname or ""
    ways = [
        ("systemone", "v1/systemone"),
        ("systemone", "v1/decisions"),
        ("openai", "v1/decisions"),
        ("gemini", "v1beta/decisions"),
    ]
    if host.endswith("googleapis.com"):
        ways.reverse()
    elif host.endswith("openai.com"):
        ways = ways[2:] + ways[:2]
    # Fastino keeps what it is sent, and may learn from it, unless told not to.
    extra = {"store": False} if host.endswith("fastino.ai") else {}
    found = {}
    for dialect, path in ways:
        address = base
        if not base.endswith(("/systemone", "/decisions")):
            is_versioned = re.search(r"/v\d+\w*$", base)
            address = f"{base}/{path.split('/')[1] if is_versioned else path}"
        found[dialect, address] = {"dialect": dialect, "address": address, "extra": extra}
    return list(found.values())


def picture_styles(style: dict[str, Any]) -> list[dict[str, Any]]:
    """Return the ways in which a dialect may take an image."""
    if style["dialect"] != "systemone":
        return [style | {"pictures": "parts"}]
    return [style | {"pictures": "parts"}, style | {"pictures": "assets"}]


def headers(style: dict[str, Any], key: str | None, pictures: Sequence[str]) -> dict[str, str]:
    """Return the headers of a request, with the key where each company looks for it."""
    found = {}
    if key and style["dialect"] == "gemini":
        found["x-goog-api-key"] = key
    elif key:
        found |= {"Authorization": f"Bearer {key}", "X-API-Key": key}
    if pictures and style.get("pictures") == "assets":
        found["TypeSafe-Danger-Zone-Images"] = "true"
    return found


def body(
    style: dict[str, Any], model: str, asked: Round, pictures: Sequence[str] = ()
) -> dict[str, Any]:
    """Return the body of a request.

    Args:
        style: How this model wants to be asked, one of styles().
        model: Its name.
        asked: What to ask.
        pictures: The image the questions are about, or those of a chat, as data URLs.
    """
    dialect, evidence = style["dialect"], asked.evidence
    questions = {f"q{i}": _question(dialect, d) for i, d in enumerate(asked.decisions)}
    shared = {"model": model, **style["extra"]}
    if dialect == "openai":
        parts = [{"type": "input_text", "text": evidence}]
        parts += [{"type": "input_image", "image_url": picture} for picture in pictures]
        named = [{"name": name, **q} for name, q in questions.items()]
        return shared | {"input": [{"role": "user", "content": parts}], "questions": named}
    shared["questions"] = questions
    if not pictures:
        return shared | {"input" if dialect == "gemini" else "state": evidence}
    text = {"type": "text", "text": evidence}
    split = [p.removeprefix("data:").partition(";base64,") for p in pictures]
    if dialect == "gemini":
        images = [{"type": "image", "data": d, "mime_type": kind} for kind, _, d in split]
        return shared | {"input": [text, *images]}
    if style.get("pictures") == "assets":
        assets = {
            f"{_PICTURE}-{n}": {"type": "image", "format": kind.split("/")[1], "data_base64": d}
            for n, (kind, _, d) in enumerate(split, 1)
        }
        return shared | {"state": "\n\n".join([evidence, *assets]), "assets": assets}
    images = [{"type": "image_url", "image_url": {"url": picture}} for picture in pictures]
    return shared | {"state": [text, *images]}


def _question(dialect: str, d: Decision) -> dict[str, Any]:
    if dialect == "openai":
        asked: dict[str, Any] = {"instructions": d.text}
        if d.type == "yes_no":
            return asked | {"type": "predicate"}
        if d.type == "choice":
            choices = [{"value": k, "description": v} for k, v in d.options.items()]
            return asked | {"type": "choice", "choices": choices}
        levels = [{"label": k, "description": v} for k, v in d.options.items()]
        return asked | {"type": "score", "levels": levels}
    if d.type == "yes_no":
        return {"type": "noul", "instructions": d.text}
    criteria = d.options if d.type == "choice" else list(d.options.values())
    return {"type": d.type, "instructions": d.text, "criteria": criteria}


# --- Reading the answer ------------------------------------------------------------------


def probabilities(asked: Round, answer: Any) -> list[Probabilities | None]:
    """Return how likely each option of each decision is. None where the model did not answer.

    Raises:
        llm.Unusable: If the answer has another form, or the model answered nothing at all.
    """
    given = answer.get("answers") if isinstance(answer, dict) else None
    if isinstance(given, list):
        given = {a.get("name"): a for a in given if isinstance(a, dict)}
    if not isinstance(given, dict):
        raise llm.Unusable("it does not have the form of a decision API")
    found = [_weights(d, given.get(f"q{i}")) for i, d in enumerate(asked.decisions)]
    if not any(found):
        refused = any(isinstance(a, dict) and a.get("type") == "refusal" for a in given.values())
        raise llm.Unusable("the model refused" if refused else "no question was answered")
    return found


def _weights(d: Decision, answer: Any) -> Probabilities | None:
    """Read the answer to one decision, whichever dialect it is in."""
    if not isinstance(answer, dict):
        return None
    if d.type == "yes_no":
        yes = answer.get("noul", answer.get("probability"))
        return {"yes": yes, "no": 1 - yes} if _is_share(yes) else None
    given = answer.get("probabilities")
    if isinstance(given, list):
        given = {str(p.get("value")): p.get("probability") for p in given if isinstance(p, dict)}
    if not isinstance(given, dict):
        return None
    if d.type == "score":  # levels are numbered from 0
        given = {option: given.get(str(i)) for i, option in enumerate(d.options)}
    found = {k: given[k] for k in d.options if _is_share(given.get(k))}
    return found or None


def _is_share(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and 0 <= value <= 1


def read(
    rounds: Sequence[Round], answers: Sequence[Sequence[Probabilities | None]]
) -> list[PredictedLabel]:
    """Return the answers of a model as labels. Questions it leaves open have none."""
    given: dict[tuple[str, str | None], list[tuple[Decision, Probabilities | None]]]
    given = defaultdict(list)
    for asked, found in zip(rounds, answers, strict=True):
        for d, weights in zip(asked.decisions, found, strict=True):
            given[d.question.id, d.target].append((d, weights))
    labels = []
    for (question_id, target), parts in given.items():
        known = [(d, weights) for d, weights in parts if weights]
        if len(known) < len(parts):
            continue
        question = parts[0][0].question
        value, confidence = _decide(question, known)
        if value is None or (value == [] and question.required):
            continue
        data = {"value": value} | ({"target": target} if target else {})
        labels.append(
            PredictedLabel(
                class_id=question_id,
                kind=Kind.ANSWER,
                data=data,
                confidence=min(confidence, 1.0),
            )
        )
    return llm.only_shown(labels, [d.question for asked in rounds for d in asked.decisions])


def _decide(q: Question, parts: Sequence[tuple[Decision, Probabilities]]) -> tuple[Any, float]:
    """Return the likeliest answer to a question, and how likely it is."""
    weights = parts[0][1]
    if q.type == "boolean":
        return weights["yes"] >= 0.5, max(weights.values())
    if q.type == "multiselect":
        # All of them have to be right for the answer to be.
        sure = math.prod(max(w.values()) for _, w in parts)
        chosen = [d.option for d, w in parts if w["yes"] >= 0.5 and d.option]
        return llm.compatible(q, chosen), sure
    if q.type == "preference":
        return _prefer(parts)
    best = max(weights, key=weights.__getitem__)
    if best == NONE:
        return None, weights[best]
    return int(best) if q.type == "rating" else best, weights[best]


def orders(
    rounds: Sequence[Round], answers: Sequence[Sequence[Probabilities | None]]
) -> dict[str, bool]:
    """Return for each comparison whether the same response was better in both orders."""
    sides: dict[str, list[int]] = defaultdict(list)
    for asked, found in zip(rounds, answers, strict=True):
        for d, weights in zip(asked.decisions, found, strict=True):
            if d.question.type == "preference" and weights:
                sides[d.question.id].append(preferred(_prefer([(d, weights)])[0]))
    return {q: both[0] == both[1] for q, both in sides.items() if len(both) == 2}


def _prefer(parts: Sequence[tuple[Decision, Probabilities]]) -> tuple[int, float]:
    """Average both orders, and return how much better which response is.

    What counts is which one is better, so that is what the confidence is about.
    """
    levels = dict.fromkeys(parts[0][0].question.comparisons(), 0.0)
    for d, weights in parts:
        for level, weight in weights.items():
            levels[-int(level) if d.is_swapped else int(level)] += weight / len(parts)
    sides = {
        side: {level: w for level, w in levels.items() if (level > 0) - (level < 0) == side}
        for side in (-1, 0, 1)
    }
    best = max(filter(None, sides.values()), key=lambda side: sum(side.values()))
    return max(best, key=best.__getitem__), sum(best.values())


def tokens(answer: Any) -> int:
    """Return how many tokens a model says it read, which is what companies charge for."""
    usage = answer.get("usage") if isinstance(answer, dict) else None
    if not isinstance(usage, dict):
        return 0
    count = usage.get("input_tokens", usage.get("total_input_tokens"))
    return count if isinstance(count, int) else 0
