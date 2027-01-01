"""How much of an agreement is more than luck, and where a number about it surely lies.

**Beyond chance** is 1 - (how much people differ about the same item) / (how much labels of
different items differ). 1 is perfect, and 0 is what people get who guess. For answers that is
Krippendorff's alpha, or Cohen's kappa for two people. What somebody marks has no list of possible
answers to count, so there the second part comes from comparing labels of different items with each
other, as Braylan, Alonso and Lease do it ("Measuring Annotator Agreement Generally across Complex
Structured, Multi-object, and Free-text Annotation Tasks", 2022).

**The range** holds the true number in 95 of 100 projects like this one. It comes from drawing as
many items as there are, with replacement, 1,000 times, and counting everything again (the
bootstrap). Everything about one item is drawn together, because the messages of one conversation
are no independent observations. Each number is written as a formula of sums over items, so drawing
again only means to add up with other weights. The first column of every sum is the items as they
are, and the others are the draws, so the number and its range come from the same formula.
"""

from array import array
from collections.abc import Callable, Collection, Hashable, Iterable, Sequence
from typing import Any, Literal, NamedTuple

import numpy as np
from numpy.typing import NDArray

DRAWS = 1000
_SURE = 0.95
_KNOWN = 0.75  # with fewer draws that have a value, nobody can say where it lies
_RARE = 0.2  # up to this share of the answers, those that are not the usual one
_BLOCK = 2048  # rows that are weighted at a time, 16 MB
_NOTHING = 1e-12

Level = Literal["nominal", "ordinal", "interval"]
Floats = NDArray[np.float64]
Ints = NDArray[np.int64]
Keep = NDArray[np.bool_] | None  # which items count; all without it


class Number(NamedTuple):
    """A number and the range in which it surely lies. Without a range there are too few items."""

    value: float
    low: float | None
    high: float | None


class Draws:
    """How often each item is in each draw. The first draw is every item once."""

    def __init__(self, items: int, draws: int = DRAWS) -> None:
        random = np.random.default_rng(0)  # always the same, so that a number does not jump
        times = np.ones((draws + 1, items), np.uint8)
        for one in times[1:]:
            one[:] = np.bincount(random.integers(0, items, items), minlength=items)
        self.times = np.ascontiguousarray(times.T)

    def sums(self, columns: Floats, item: Ints) -> Floats:
        """Add up rows of numbers, each as often as its item was drawn: columns x draws."""
        total = np.zeros((columns.shape[1], self.times.shape[1]))
        for start in range(0, len(item), _BLOCK):
            part = slice(start, start + _BLOCK)
            total += columns[part].T @ self.times[item[part]].astype(float)
        return total

    def counts(self, codes: Ints, item: Ints, width: int, amount: Floats | None = None) -> Floats:
        """Count how often each code was drawn: codes x draws. With amounts, add those up."""
        total = np.zeros((width, self.times.shape[1]))
        for start in range(0, len(item), _BLOCK):
            part = slice(start, start + _BLOCK)
            used, place = np.unique(codes[part], return_inverse=True)
            rows = np.zeros((len(place), len(used)))
            rows[np.arange(len(place)), place] = 1 if amount is None else amount[part]
            total[used] += rows.T @ self.times[item[part]].astype(float)
        return total


def ranged(drawn: Floats, items: int, unseen: tuple[float, float] | None = None) -> Number | None:
    """Return a number with its range, from its value in every draw. None when it has no value.

    It has no range when many draws have no value: of two items, half of them hold one item twice.
    Drawing again never finds what did not happen once. Where nobody ever differed, the low end is
    the share of items without a difference at which so many in a row still happen 1 time in 40.
    The same goes for people who never agree.

    Args:
        drawn: The number in every draw.
        items: How many items it is about.
        unseen: How low and high it may be because of what did not happen, see Answers.unseen.
    """
    value = float(drawn[0])
    if np.isnan(value):
        return None
    known = drawn[1:][~np.isnan(drawn[1:])]
    is_lost = known.size < _KNOWN * (drawn.size - 1) and not unseen
    if items < 2 or not known.size or is_lost:
        return Number(value, None, None)
    rest = (1 - _SURE) / 2
    low, high = (float(v) for v in np.quantile(known, [rest, 1 - rest]))
    if high - low < 1e-9:
        low = min(low, 1 - _may_be(items)) if value > 1 - 1e-9 else low
        high = max(high, _may_be(items)) if abs(value) < 1e-9 else high
    if unseen:
        low, high = min(low, unseen[0]), max(high, unseen[1])
    return Number(value, low, high)


def _may_be(items: int) -> float:
    """Return how many items may be of a kind of which none was seen."""
    return 1 - ((1 - _SURE) / 2) ** (1 / items)


def _ratio(above: Floats, below: Floats) -> Floats:
    """Divide, where there is something to divide by."""
    return np.divide(above, below, np.full_like(above, np.nan), where=below > _NOTHING)


def beyond(within: Floats, between: Floats) -> Floats:
    """Return what is left of an agreement without luck, from how much differs in both cases."""
    return 1 - _ratio(within, between)


class Shares:
    """A fraction whose two parts add up over items, such as a mean or an F1."""

    def __init__(self) -> None:
        self._item, self._part, self._whole = array("q"), array("d"), array("d")

    def add(self, item: int, part: float, whole: float = 1) -> None:
        """Add what one item has of both parts."""
        self._item.append(item)
        self._part.append(part)
        self._whole.append(whole)

    def items(self, keep: Keep = None) -> int:
        """Count the items that are in it. Each was added once."""
        return len(self._item) if keep is None else int(keep[np.array(self._item, np.int64)].sum())

    @property
    def parts(self) -> Sequence[float]:
        """What each item has of the first part."""
        return self._part

    @property
    def value(self) -> float | None:
        """Return the fraction by itself."""
        whole = sum(self._whole)
        return sum(self._part) / whole if whole else None

    def drawn(self, draws: Draws, keep: Keep = None) -> Floats:
        """Return the fraction in every draw."""
        item = np.array(self._item, np.int64)
        rows = np.column_stack([self._part, self._whole]) if item.size else np.zeros((0, 2))
        if keep is not None:
            rows, item = rows[keep[item]], item[keep[item]]
        part, whole = draws.sums(rows, item)
        return _ratio(part, whole)

    def presence(self, draws: Draws, sizes: Ints) -> Number | None:
        """Return the nominal alpha of "is there one?", where k of m people said so in each item.

        Args:
            draws: The draws.
            sizes: How many people labeled each item, also those in which nobody said so.
        """
        item, k, m = np.array(self._item, np.int64), np.array(self._part), np.array(self._whole)
        rows = np.column_stack([2 * k * (m - k) / (m - 1), k]) if item.size else np.zeros((0, 2))
        within, yes = draws.sums(rows, item)
        (n,) = draws.sums(sizes[:, None].astype(float), np.arange(len(sizes)))
        return ranged(_alpha(within, 2 * yes * (n - yes), n), len(sizes))

    def number(self, draws: Draws, keep: Keep = None) -> Number | None:
        """Return the fraction with its range."""
        return ranged(self.drawn(draws, keep), self.items(keep))


class PairShares:
    """Means over pairs of different items, which are drawn when both of their items are."""

    def __init__(self, first: Ints, second: Ints, draws: Draws) -> None:
        self._times = draws.times[first].astype(np.uint16) * draws.times[second]
        self._pair: dict[str, array[int]] = {}
        self._value: dict[str, array[float]] = {}

    def add(self, name: str, pair: int, value: float) -> None:
        """Add what the labels of one pair have in common, for one class or question."""
        self._pair.setdefault(name, array("q")).append(pair)
        self._value.setdefault(name, array("d")).append(value)

    def drawn(self, name: str) -> Floats:
        """Return the mean of a class or question in every draw."""
        if name not in self._pair:
            return np.full(self._times.shape[1], np.nan)
        total, count = np.zeros((2, self._times.shape[1]))
        pair, value = np.array(self._pair[name], np.int64), np.array(self._value[name])
        for start in range(0, len(pair), _BLOCK):
            part = slice(start, start + _BLOCK)
            times = self._times[pair[part]].astype(float)
            total += value[part] @ times
            count += times.sum(0)
        return _ratio(total, count)


# --- Answers -----------------------------------------------------------------------------


class Ratings:
    """What people answered to one question, for each thing that several of them judged.

    Nominal answers are held as sets of codes, mostly of one. Then the number of codes that only one
    of two people gave is their distance: for a question with several options those that differ, and
    for any other 0 or 2, which is the same as 0 or 1 in every number here.
    """

    def __init__(self, level: Level) -> None:
        self.level = level
        self.codes: dict[Hashable, int] = {}
        self._item, self._size = array("q"), array("q")  # of each thing
        self._person, self._value = array("q"), array("d")  # of each answer
        self._of, self._code = array("q"), array("q")  # the answer that each code is in

    def add(self, item: int, people: Sequence[int], values: Sequence[Hashable]) -> None:
        """Add what people said about one thing. A frozenset is several options at once."""
        if len(values) < 2:
            return
        self._item.append(item)
        self._size.append(len(values))
        self._person.extend(people)
        if self.level != "nominal":
            self._value.extend(values)  # type: ignore[arg-type]
            return
        for value in values:
            self._value.append(0)
            for code in value if isinstance(value, frozenset) else (value,):
                self._of.append(len(self._value) - 1)
                self._code.append(self.codes.setdefault(code, len(self.codes)))

    def __len__(self) -> int:
        return len(self._item)

    def numbered(self, possible: Sequence[Any]) -> Sequence[Any]:
        """Return all possible answers as they stand in Answers: the codes of nominal ones."""
        if self.level != "nominal":
            return possible
        return [self.codes.setdefault(value, len(self.codes)) for value in possible]

    def only(self, keep: Keep) -> "Answers":
        """Return the answers about some items, ready for counting."""
        item, size = np.array(self._item, np.int64), np.array(self._size, np.int64)
        unit = np.repeat(np.arange(len(size)), size)
        stays = np.ones(len(item), bool) if keep is None else keep[item]
        answers = stays[unit]
        number = np.cumsum(answers) - 1
        of = np.array(self._of, np.int64)
        kept = answers[of]
        return Answers(
            level=self.level,
            item=item[stays],
            size=size[stays],
            person=np.array(self._person, np.int64)[answers],
            value=np.array(self._value, float)[answers],
            of=number[of[kept]],
            code=np.array(self._code, np.int64)[kept],
            width=len(self.codes),
        )


class Answers(NamedTuple):
    """Answers as arrays: things that were judged, the answers to each, and the codes of those."""

    level: Level
    item: Ints
    size: Ints
    person: Ints
    value: Floats
    of: Ints
    code: Ints
    width: int

    @property
    def unit(self) -> Ints:
        """Which thing each answer is about."""
        return np.repeat(np.arange(len(self.size)), self.size)

    @property
    def items(self) -> int:
        """Count the items they are about."""
        return len(np.unique(self.item))

    def usual(self) -> tuple[int, NDArray[np.bool_]] | None:
        """Return the answer that most gave, and which answers are another one.

        It is a code of nominal answers, and the value of those with an order. Where several
        options can be chosen it is -1 for none of them.
        """
        if self.level == "interval" or not len(self.value):
            return None
        if self.level == "nominal" and len(self.of) != len(self.value):
            return -1, np.bincount(self.of, minlength=len(self.value)) > 0
        values = self.code if self.level == "nominal" else self.value
        known, counts = np.unique(values, return_counts=True)
        most = known[counts.argmax()]
        return int(most), values != most

    def unseen(self) -> tuple[float, float] | None:
        """Return how low and high alpha may be when something rare just did not happen so far.

        When 1 of 20 answers is a yes, two people seldom say it about the same item, even if they
        often would. So this adds as many items as may be out there, in which two people give
        another answer than the usual one: once both of them, and once only one.
        """
        if (found := self.usual()) is None or found[1].mean() > _RARE:
            return None
        gave = np.bincount(self.unit, found[1], len(self.size))
        return _unseen(gave, self.size, self.items)

    def alpha(self, draws: Draws) -> Floats:
        """Return Krippendorff's alpha in every draw."""
        if not len(self.item):
            return np.full(draws.times.shape[1], np.nan)
        if self.level == "ordinal":
            return self._alpha_of_ranks(draws)
        unit, per_pair = self.unit, self.size - 1
        if self.level == "nominal":
            # The squares of sets are how many codes they have, and those of their sum how many
            # people gave each code.
            squares = np.bincount(unit[self.of], minlength=len(self.size)).astype(float)
            cells, times = np.unique(unit[self.of] * self.width + self.code, return_counts=True)
            sums = np.bincount(cells // self.width, times.astype(float) ** 2, len(self.size))
            total = draws.counts(self.code, self.item[unit[self.of]], self.width)
        else:
            value = self.value - self.value.mean()
            squares = np.bincount(unit, value**2, len(self.size))
            plain = np.bincount(unit, value, len(self.size))
            sums = plain**2
            total = draws.sums(plain[:, None], self.item)
        within = 2 * (self.size * squares - sums) / per_pair
        rows = np.column_stack([within, self.size, squares])
        apart, n, all_squares = draws.sums(rows, self.item)
        between = 2 * (n * all_squares - (total**2).sum(0))
        return _alpha(apart, between, n)

    def _alpha_of_ranks(self, draws: Draws) -> Floats:
        """Return alpha where the distance of two values is how many answers lie between them."""
        values, code = np.unique(self.value, return_inverse=True)
        counts = np.zeros((len(self.size), len(values)))
        np.add.at(counts, (self.unit, code), 1)
        left, right = np.triu_indices(len(values), 1)
        pairs = 2 * counts[:, left] * counts[:, right] / (self.size - 1)[:, None]
        apart, n = draws.sums(pairs, self.item), draws.sums(counts, self.item)
        ranks = np.cumsum(n, 0) - n / 2
        within = (apart * (ranks[left] - ranks[right]) ** 2).sum(0)
        total = n.sum(0)
        between = 2 * (total * (n * ranks**2).sum(0) - (n * ranks).sum(0) ** 2)
        return _alpha(within, between, total)

    def gwet(self, draws: Draws, answers: Sequence[float]) -> Floats:
        """Return Gwet's AC1, or AC2 with quadratic weights for answers on a scale.

        Args:
            draws: The draws.
            answers: All that can be answered, by code for nominal ones and by value for others.
        """
        k = len(answers)
        counts = np.zeros((len(self.size), k))
        if self.level == "nominal":
            weights = np.eye(k)
            np.add.at(counts, (self.unit[self.of], self.code), 1)
        else:
            scale = np.array(answers, float)
            weights = 1 - ((scale[:, None] - scale) / (scale[-1] - scale[0])) ** 2
            np.add.at(counts, (self.unit, np.searchsorted(scale, self.value)), 1)
        size = self.size[:, None]
        alike = (counts * (counts @ weights - 1)).sum(1) / (self.size * (self.size - 1))
        rows = np.column_stack([alike, np.ones(len(alike)), counts / size])
        same, n, *used = draws.sums(rows, self.item)
        share = np.array(used) / np.where(n > 0, n, np.nan)
        luck = weights.sum() / (k * (k - 1)) * (share * (1 - share)).sum(0)
        return beyond(1 - same / np.where(n > 0, n, np.nan), 1 - luck)

    def icc(self, draws: Draws) -> tuple[Floats, int, int]:
        """Return ICC(A,1), and of how many items and people it is.

        It needs items that the same people answered, so it takes the group that shares most.
        """
        starts = np.cumsum(self.size) - self.size
        groups: dict[tuple[int, ...], list[int]] = {}
        for unit, (start, size) in enumerate(zip(starts, self.size, strict=True)):
            groups.setdefault(tuple(self.person[start : start + size]), []).append(unit)
        people, units = max(groups.items(), key=lambda one: len(one[1]))
        k, rows = len(people), np.array(units)
        table = self.value[starts[rows][:, None] + np.arange(k)] - self.value.mean()
        columns = np.column_stack(
            [table, table.sum(1) ** 2, (table**2).sum(1), np.ones(len(table))]
        )
        *by_person, of_rows, squares, n = draws.sums(columns, self.item[rows])
        per_person = np.array(by_person)
        common = per_person.sum(0) ** 2 / (n * k)
        rows_, columns_ = of_rows / k - common, (per_person**2).sum(0) / n - common
        rest = squares - common - rows_ - columns_
        with np.errstate(divide="ignore", invalid="ignore"):
            of_items, of_people = rows_ / (n - 1), columns_ / (k - 1)
            error = rest / ((n - 1) * (k - 1))
            below = of_items + (k - 1) * error + k / n * (of_people - error)
            found = np.where(below > _NOTHING, (of_items - error) / below, np.nan)
        return found, len(np.unique(self.item[rows])), k

    def in_pairs(self) -> "_Pairs":
        """Return every two answers of two people to the same thing."""
        starts = np.cumsum(self.size) - self.size
        first, second = [], []
        for size in np.unique(self.size):
            at = starts[self.size == size][:, None]
            i, j = np.triu_indices(int(size), 1)
            first.append((at + i).ravel())
            second.append((at + j).ravel())
        empty = [np.zeros(0, np.int64)]
        return _Pairs(self, np.concatenate(first or empty), np.concatenate(second or empty))


def _unseen(gave: Floats, size: Ints, items: int) -> tuple[float, float] | None:
    """Return the lowest and highest alpha of something that so many of so many people said."""
    more = items * _may_be(items) / (1 - _may_be(items))
    within = (2 * gave * (size - gave) / (size - 1)).sum() + np.array([2 * more, 0])
    yes, n = gave.sum() + np.array([more, 2 * more]), np.full(2, size.sum() + 2 * more)
    low, high = _alpha(within, 2 * yes * (n - yes), n)
    return None if np.isnan(low + high) else (float(low), float(high))


def _alpha(within: Floats, between: Floats, n: Floats) -> Floats:
    """Return alpha from sums over all pairs of values, within things and among all."""
    size = np.where(n > 1, n, np.nan)
    return beyond(within / size, np.nan_to_num(between / (size * (size - 1))))


class _Pairs(NamedTuple):
    """Two people who answered the same. a and b say which answers, and the smaller number is a."""

    answers: Answers
    a: Ints
    b: Ints

    def by_people(self) -> dict[tuple[int, int], "_Pairs"]:
        """Split them by who the two people are."""
        if not len(self.a):
            return {}
        person = self.answers.person
        both = person[self.a] * (int(person.max()) + 1) + person[self.b]
        order = np.argsort(both, kind="stable")
        ends = np.flatnonzero(np.diff(both[order])) + 1
        found = {}
        for part in np.split(order, ends):
            one = _Pairs(self.answers, self.a[part], self.b[part])
            found[int(person[one.a[0]]), int(person[one.b[0]])] = one
        return found

    @property
    def item(self) -> Ints:
        return self.answers.item[self.answers.unit[self.a]]

    def unseen(self) -> tuple[float, float] | None:
        """Return how low and high kappa may be, see Answers.unseen."""
        if (found := self.answers.usual()) is None or found[1].mean() > _RARE:
            return None
        gave = found[1][self.a].astype(float) + found[1][self.b]
        return _unseen(gave, np.full(len(self.a), 2), len(np.unique(self.item)))

    def kappa(self, draws: Draws) -> Floats:
        """Return Cohen's kappa in every draw. On a scale, the square of the distance counts."""
        item, answers = self.item, self.answers
        if answers.level == "nominal":
            (row_a, code_a), (row_b, code_b) = self._codes(self.a), self._codes(self.b)
            size = len(self.a)
            both = np.intersect1d(
                row_a * answers.width + code_a, row_b * answers.width + code_b, True
            )
            squares = np.bincount(row_a, minlength=size) + np.bincount(row_b, minlength=size)
            apart = squares - 2 * np.bincount(both // max(answers.width, 1), minlength=size)
            x = draws.counts(code_a, item[row_a], answers.width)
            y = draws.counts(code_b, item[row_b], answers.width)
        else:
            left, right = (answers.value[v] - answers.value.mean() for v in (self.a, self.b))
            squares, apart = left**2 + right**2, (left - right) ** 2
            x, y = draws.sums(left[:, None], item), draws.sums(right[:, None], item)
        rows = np.column_stack([apart, squares, np.ones(len(item))]).astype(float)
        within, all_squares, n = draws.sums(rows, item)
        size = np.where(n > 0, n, np.nan)
        return beyond(
            within / size, np.nan_to_num(all_squares / size - 2 * (x * y).sum(0) / size**2)
        )

    def _codes(self, side: Ints) -> tuple[Ints, Ints]:
        """Return the codes of one person's answers, with the row that each is in."""
        row = np.full(len(self.answers.value), -1)
        row[side] = np.arange(len(side))
        rows = row[self.answers.of]
        return rows[rows >= 0], self.answers.code[rows >= 0]


def krippendorff_alpha(units: Iterable[Sequence[Hashable]], level: Level) -> float | None:
    """Return Krippendorff's alpha: 1 is perfect agreement, 0 is what guessing would give.

    Args:
        units: For each thing that was judged, the values people gave it. Leave out missing ones.
        level: Nominal values are the same or not. Ordinal values have an order. For interval
            values the distance counts.

    Returns:
        None when nobody judged the same thing, or everybody always gave the same value, because
        then there is nothing to measure against.
    """
    ratings = Ratings(level)
    for item, values in enumerate(u for u in units if len(u) >= 2):
        ratings.add(item, range(len(values)), values)
    return _only_value(ratings.only(None).alpha, ratings)


def cohen_kappa(
    a: Sequence[Hashable], b: Sequence[Hashable], *, ordinal: bool = False
) -> float | None:
    """Return Cohen's kappa for two people who judged the same things.

    Ordinal values are weighted: the square of the distance between two answers counts.

    Returns:
        None when there is nothing to compare or both always gave the same answer.
    """
    ratings = Ratings("interval" if ordinal else "nominal")
    for item, values in enumerate(zip(a, b, strict=True)):
        ratings.add(item, (0, 1), values)
    return _only_value(ratings.only(None).in_pairs().kappa, ratings)


def _only_value(number: Callable[[Draws], Floats], ratings: Ratings) -> float | None:
    """Return a number without its range."""
    if not len(ratings):
        return None
    value = float(number(Draws(len(ratings), 0))[0])
    return None if np.isnan(value) else value


# --- Classes that exclude each other -----------------------------------------------------


class Crossed:
    """What one of two people called something and what the other called it, with how much of it."""

    def __init__(self) -> None:
        self._item, self._amount = array("q"), array("d")
        self._pair: list[tuple[int, int]] = []
        self._a: list[str | None] = []
        self._b: list[str | None] = []

    def __len__(self) -> int:
        return len(self._item)

    def add(
        self, item: int, pair: tuple[int, int], a: str | None, b: str | None, amount: float
    ) -> None:
        """Add how much of an item the first of two people called a and the second b."""
        self._item.append(item)
        self._pair.append(pair)
        self._a.append(a)
        self._b.append(b)
        self._amount.append(amount)

    def number(
        self,
        draws: Draws,
        members: Collection[str],
        keep: Keep = None,
        pair: tuple[int, int] | None = None,
    ) -> Number | None:
        """Return the nominal alpha, or Cohen's kappa of two people.

        Args:
            draws: The draws.
            members: The classes to tell apart. All others count as one.
            keep: The items that count.
            pair: The two people.
        """
        codes: dict[str | None, int] = {}

        def code_of(one: str | None) -> int:
            return codes.setdefault(one if one in members else None, len(codes))

        a = np.array([code_of(x) for x in self._a], np.int64)
        b = np.array([code_of(x) for x in self._b], np.int64)
        item, amount = np.array(self._item, np.int64), np.array(self._amount, float)
        stays = np.ones(len(item), bool) if keep is None else keep[item]
        if pair is not None:
            stays &= np.array([p == pair for p in self._pair], bool)
        a, b, item, amount = a[stays], b[stays], item[stays], amount[stays]
        apart, total = draws.sums(np.column_stack([amount * (a != b), amount]), item)
        size = np.where(total > 0, total, np.nan)
        x, y = (draws.counts(side, item, len(codes), amount) / size for side in (a, b))
        if pair is None:
            x = y = (x + y) / 2  # who said what does not matter among many people
        between = np.nan_to_num(1 - (x * y).sum(0))
        return ranged(beyond(apart / size, between), len(np.unique(item)))
