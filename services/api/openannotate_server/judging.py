"""Whether a model may judge in place of people: the numbers, without the database.

Three things are measured for each question, and for all questions of an item together:

    1. How often two people give the same answer, and how often the model gives the same as a
       person. Both on the same items, so that hard ones count for both. Nobody can ask of a model
       that it agrees with people more than they do with each other.
    2. The alternative annotator test (Calderon et al., arXiv 2501.10970). One person at a time is
       left out. Who is closer to all others, this person or the model? The model is as good as a
       person when it loses by less than 10 of 100 items, for certain. The Benjamini-Yekutieli
       procedure keeps that honest for several people.
    3. What a share becomes when the model's errors are taken into account. A model that says
       "pass" to 70 % is no proof that 70 % pass. Some items were chosen at random and answered by
       people. They say how often people say "pass" where the model does, and where it does not.
       Weighted by how often the model says each over all items, that is the share people would
       have found (double sampling, Tenenbein 1970).

The formula in arXiv 2511.21140 answers the same question from the model's rate of errors among
what people call right and wrong. It also holds when the compared items are another mix than all
others, but its range is wider, up to useless for a weak model. Here the compared items are chosen
at random, so the mix is the same.

Every range holds the true value with a certainty of 95 %. It is about which items were looked at,
not about which people were asked. Answers about parts of one item are alike, so they count for
less than as many items would.
"""

import math
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from itertools import combinations
from typing import Any

import numpy as np

from openannotate_server.checks import targets_of
from openannotate_server.labels import OWN_WORDS, LabelSchema, Question

Answers = dict[tuple[str, str | None], Any]
Json = dict[str, Any]
Same = Callable[[Question, Any, Any], bool]

Z = 1.96
ALLOWED = 0.1  # how many more items of all the model may lose against a person; strict in the paper
TESTED_ITEMS = 50  # with answers of several people, before the test says anything
TESTED_EACH = 30  # of these for each person, as the test needs them
TESTED_PEOPLE = 3
CORRECTED_FROM = 30  # random items with answers of people, before a share is corrected
SEVERAL = 20  # items that several people answered, before their agreement is a number
# All questions of an item together, where others have their id.
WHOLE = None


# --- Ranges ------------------------------------------------------------------------------


def wilson(right: float, total: float) -> tuple[float, float]:
    """Return between which shares the true one lies, with a certainty of 95 %."""
    share, z2 = right / total, Z**2 / total
    middle = share + z2 / 2
    margin = Z * math.sqrt(share * (1 - share) / total + z2 / 4 / total)
    return max((middle - margin) / (1 + z2), 0.0), min((middle + margin) / (1 + z2), 1.0)


def worth(counts: Mapping[tuple[float, float], int]) -> tuple[float, float]:
    """Return a count and a total as if every part had been an item of its own.

    Args:
        counts: How many items have (this many parts that count, this many parts).
    """
    items = sum(counts.values())
    total = sum(n * times for (_, n), times in counts.items())
    if not total:
        return 0.0, 0.0
    share = sum(k * times for (k, _), times in counts.items()) / total
    simple = share * (1 - share) / total
    if items < 2 or not simple:
        return share * items, float(items)
    between = sum((k - share * n) ** 2 * times for (k, n), times in counts.items()) / total**2
    between *= items / (items - 1)
    # Parts that all go the same way in an item count for one, and never for more than they are.
    size = min(max(simple * total / between, items), total) if between else total
    return share * size, float(size)


def share_of(shares: Sequence[float]) -> Json | None:
    """Return the mean of a share that was measured on each item, and its range."""
    if not shares:
        return None
    total, mean = len(shares), sum(shares) / len(shares)
    spread = sum((s - mean) ** 2 for s in shares) / max(total - 1, 1)
    # A share of several people says more than one yes or no.
    if spread:
        total = max(mean * (1 - mean) / spread * total, total)
    low, high = wilson(mean * total, total)
    return {"share": mean, "low": low, "high": high, "items": len(shares)}


def correct(
    said: Mapping[tuple[float, float], int], compared: Mapping[tuple[int, int, int, int], int]
) -> tuple[float, float, float, float]:
    """Return the share that people would have found, its range, and how to halve that.

    Args:
        said: How many items have (this many parts to which the model gave this answer, parts).
        compared: The items that people answered too. How many have (parts with this answer from
            both, from the model; parts with it only from people, with another from the model).

    Returns:
        The share, the lower and the upper end, and how many times as many compared items it takes
        until the range is half as wide. That is infinity when people alone cannot do it.
    """
    given, of = worth(said)
    both, by_model, only, others = (
        sum(row[i] * times for row, times in compared.items()) for i in range(4)
    )

    def combined(p: float, yes: float, no: float) -> float:
        return p * yes + (1 - p) * no

    p, yes, no = given / of, both / by_model if by_model else 0.5, only / others if others else 0.5
    share = combined(p, yes, no)
    # Parts of one item are alike: how much more the items differ than parts on their own would.
    items = sum(compared.values())
    simple = sum(
        weight**2 * rate * (1 - rate) / n
        for weight, rate, n in ((p, yes, by_model), (1 - p, no, others))
        if n
    )
    between = sum(
        times
        * (
            p * (a - yes * n) / max(by_model, 1) + (1 - p) * (b - no * m) / max(others, 1)
        ) ** 2
        for (a, n, b, m), times in compared.items()
    )  # fmt: skip
    alike = between * items / max(items - 1, 1) / simple if simple else 1.0
    alike = min(max(alike, 1.0), (by_model + others) / items)
    # A few made-up items keep the range honest where nothing differed yet (Agresti and Coull).
    p = (given + Z**2 / 2) / (of + Z**2)
    yes, no = (both + 1) / (by_model + 2), (only + 1) / (others + 2)
    from_people = p**2 * yes * (1 - yes) / (by_model + 2)
    from_people += (1 - p) ** 2 * no * (1 - no) / (others + 2)
    from_people *= alike
    from_model = (yes - no) ** 2 * p * (1 - p) / (of + Z**2)
    margin = Z * math.sqrt(from_people + from_model)
    middle = combined(p, yes, no)
    low, high = max(min(middle - margin, share), 0.0), min(max(middle + margin, share), 1.0)
    times = 4.0  # where the model has to answer more items for that as well
    if sum(said.values()) > times * items:
        aim = (from_people + from_model) / 4 - from_model
        times = from_people / aim if aim > 0 else math.inf
    return share, low, high, times


# --- The alternative annotator test ------------------------------------------------------


def student(t: float, freedom: int) -> float:
    """Return how likely a t distribution is to lie below a value."""
    if math.isinf(t):
        return float(t > 0)
    x = np.linspace(0, abs(t), 2001)
    scale = math.lgamma((freedom + 1) / 2) - math.lgamma(freedom / 2)
    height = math.exp(scale) / math.sqrt(freedom * math.pi)
    inside = float(np.trapezoid(height * (1 + x**2 / freedom) ** (-(freedom + 1) / 2), x))
    return 0.5 + math.copysign(min(inside, 0.5), t)


def stands_in(lost: Iterable[Sequence[float]]) -> int:
    """Return for how many people a model is certainly as good as they are.

    Args:
        lost: For each person and item, 1 where the person was closer to the others than the
            model, -1 where the model was, and 0 where both were as close.
    """
    chances = []
    for each in lost:
        n, mean = len(each), sum(each) / len(each)
        spread = math.sqrt(sum((d - mean) ** 2 for d in each) / (n - 1) / n)
        t = (mean - ALLOWED) / spread if spread else math.copysign(math.inf, mean - ALLOWED)
        chances.append(student(t, n - 1))
    chances.sort()
    m = len(chances)
    strict = m * sum(1 / i for i in range(1, m + 1))
    return max((k for k, p in enumerate(chances, 1) if p <= 0.05 * k / strict), default=0)


# --- Counting ----------------------------------------------------------------------------


@dataclass
class _Asked:
    """What is known about one question, or about all of an item together."""

    people: list[float] = field(default_factory=list)  # by item that several answered
    model: list[float] = field(default_factory=list)  # the same items
    alone: list[float] = field(default_factory=list)  # items that one person answered
    lost: dict[str, list[float]] = field(default_factory=lambda: defaultdict(list))  # by person


@dataclass
class _Rate:
    """How often one answer is given. See correct() for what is counted."""

    said: Counter[tuple[float, float]] = field(default_factory=Counter)
    compared: Counter[tuple[int, int, int, int]] = field(default_factory=Counter)


class Judging:
    """Counts what a model and people said, and says what it amounts to.

    Shares are kept apart by pool: "open" items the model answered before people did, and
    "finished" ones that people had answered before. Each is corrected by random items of its own.
    """

    def __init__(self, schema: LabelSchema, is_same: Same) -> None:
        # Two people never write the same words, so written answers say nothing here.
        self.questions = [q for q in schema.questions if q.type not in OWN_WORDS]
        self.names = schema.titles
        self._is_same = is_same
        self._asked: dict[str | None, _Asked] = defaultdict(_Asked)
        self._rates: dict[tuple[str, str, Any], _Rate] = defaultdict(_Rate)
        self._random: Counter[tuple[str, str]] = Counter()

    def _answer(self, q: Question, answers: Answers, target: str | None) -> Any:
        # Who ticks nothing says that nothing applies.
        return answers.get((q.id, target), [] if q.type == "multiselect" else None)

    def compare(self, model: Answers, people: Mapping[str, Answers], content: Json | None) -> None:
        """Add an item that people answered without seeing what the model said."""
        whole: list[tuple[dict[tuple[str, str], bool], dict[str, bool]]] = []
        for q in self.questions:
            pairs: dict[tuple[str, str], list[bool]] = defaultdict(list)
            theirs: dict[str, list[bool]] = defaultdict(list)
            for target in targets_of(q, content or {}):
                given = {who: self._answer(q, a, target) for who, a in people.items()}
                if all(value is None for value in given.values()):
                    continue
                said = self._answer(q, model, target)
                for who, value in given.items():
                    theirs[who].append(self._both(q, said, value))
                for a, b in combinations(sorted(given), 2):
                    pairs[a, b].append(self._both(q, given[a], given[b]))
            if theirs:
                self._note(q.id, pairs, theirs)
                whole.append(
                    (
                        {pair: all(same) for pair, same in pairs.items()},
                        {who: all(same) for who, same in theirs.items()},
                    )
                )
        if whole:
            pairs = {pair: [all(each[pair] for each, _ in whole)] for pair in whole[0][0]}
            theirs = {who: [all(each[who] for _, each in whole)] for who in whole[0][1]}
            self._note(WHOLE, pairs, theirs)

    def _both(self, q: Question, a: Any, b: Any) -> bool:
        return a is not None and b is not None and self._is_same(q, a, b)

    def _note(
        self,
        question_id: str | None,
        pairs: Mapping[tuple[str, str], Sequence[bool]],
        theirs: Mapping[str, Sequence[bool]],
    ) -> None:
        asked = self._asked[question_id]
        with_model = {who: sum(same) / len(same) for who, same in theirs.items()}
        if not pairs:
            asked.alone += with_model.values()
            return
        together = {pair: sum(same) / len(same) for pair, same in pairs.items()}
        asked.people.append(sum(together.values()) / len(together))
        asked.model.append(sum(with_model.values()) / len(with_model))
        for who in theirs:
            others = [with_model[other] for other in theirs if other != who]
            person = [same for pair, same in together.items() if who in pair]
            model, person = sum(others) / len(others), sum(person) / len(person)
            asked.lost[who].append((person > model) - (person < model))

    def weigh(self, pool: str, model: Answers, content: Json | None) -> None:
        """Add what the model said about an item, whether or not people answered it."""
        for q in self.questions:
            options = _options(q)
            given = [self._answer(q, model, t) for t in targets_of(q, content or {})]
            given = [value for value in given if value is not None]
            for option in options if given else ():
                yes = sum(_is(value, option) for value in given)
                self._rates[pool, q.id, option].said[yes, len(given)] += 1

    def learn(self, pool: str, model: Answers, people: Answers, content: Json | None) -> None:
        """Add an item that was chosen at random, with the final answers of people."""
        for q in self.questions:
            options = _options(q)
            both = [
                (self._answer(q, model, t), self._answer(q, people, t))
                for t in targets_of(q, content or {})
            ]
            both = [(said, meant) for said, meant in both if said is not None and meant is not None]
            if not both:
                continue
            self._random[pool, q.id] += 1
            for option in options:
                row = [0, 0, 0, 0]
                for said, meant in both:
                    place = 0 if _is(said, option) else 2
                    row[place] += _is(meant, option)
                    row[place + 1] += 1
                self._rates[pool, q.id, option].compared[tuple(row)] += 1

    # --- Results -------------------------------------------------------------------------

    def result(self, orders: Mapping[str, Sequence[int]]) -> Json:
        """Return what is known about each question, and about all of an item together.

        Args:
            orders: For each comparison, how often the model was asked in both orders, and how
                often it gave the same answer.
        """
        found = [
            self._agreement(q.id)
            | {"class_id": q.id, "name": self.names[q.id]}
            | self._corrected(q)
            | {"orders": _in_both(orders.get(q.id))}
            for q in self.questions
        ]
        return {"questions": found, "whole": self._agreement(WHOLE)}

    def _agreement(self, question_id: str | None) -> Json:
        asked = self._asked[question_id]
        several = len(asked.people)
        is_known = several >= SEVERAL
        model = asked.model if is_known else asked.model + asked.alone
        lost = [each for each in asked.lost.values() if len(each) >= TESTED_EACH]
        can_test = len(lost) >= TESTED_PEOPLE and several >= TESTED_ITEMS
        return {
            "people": share_of(asked.people) if is_known else None,
            "model": share_of(model),
            "several": several,
            "tested": len(lost) if can_test else 0,
            "testable": len(lost),
            "as_good": stands_in(lost) if can_test else 0,
        }

    def _corrected(self, q: Question) -> Json:
        # What people finished before the model came says something only about such items.
        is_enough = self._random["open", q.id] >= CORRECTED_FROM
        pool = "finished" if not is_enough and self._random["finished", q.id] else "open"
        random, options = self._random[pool, q.id], _options(q)
        found: Json = {"random": random, "pool": pool, "rates": [], "more": None}
        if random < CORRECTED_FROM or not options:
            return found
        widest = 0.0
        for option, name in options.items():
            rate = self._rates[pool, q.id, option]
            given, of = worth(rate.said)
            share, low, high, times = correct(rate.said, rate.compared)
            if high - low > widest and math.isfinite(times):
                widest, found["more"] = high - low, math.ceil(random * (times - 1))
            found["rates"].append(
                {"value": option, "name": name, "says": given / of}
                | {"corrected": share, "low": low, "high": high}
            )
        return found


def _options(q: Question) -> dict[str | bool, str]:
    """Return the answers to a question whose shares are of interest, with their names.

    There are none when it depends on another question: to how many items it applies is not known.
    """
    if q.show_if is not None:
        return {}
    if q.type == "boolean":
        return {True: "Yes"}
    return {o.id: o.name for o in q.options}


def _is(value: Any, option: Any) -> bool:
    return option in value if isinstance(value, list) else value == option


def _in_both(counts: Sequence[int] | None) -> Json | None:
    if not counts or not counts[0]:
        return None
    low, high = wilson(counts[1], counts[0])
    return {"share": counts[1] / counts[0], "low": low, "high": high, "items": counts[0]}
