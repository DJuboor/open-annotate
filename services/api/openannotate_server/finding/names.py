"""Which of the things that the finder knows belong to the classes of a project.

People call their classes "Vehicle", "parked_car" or "Fußgänger". Most of these are in names.json,
which says what to look for. What is not there gets no guess: the class is reported as unknown, and
nothing is suggested for it. A wrong guess would fill a video with labels that somebody removes.
"""

import json
import re
import unicodedata
from collections.abc import Mapping
from functools import cache
from pathlib import Path

_LIST = Path(__file__).with_name("names.json")
# Words before the last one that turn a thing into another one, or into none.
_NOT = {"no", "not", "without", "non", "toy", "fake", "missing", "broken", "damaged", "fallen"}
# Words after which the name is about something else: "back of a car".
_OF = {"of", "on", "in", "with", "for", "from", "near", "at", "by", "to"}


@cache
def _known() -> dict[str, frozenset[int]]:
    """Return what to look for by name, as places in the list of things, or that it is unknown."""
    data = json.loads(_LIST.read_text())
    places: dict[str, int] = {}
    for place, thing in enumerate(data["things"]):
        for name in (thing, *thing.split("/")):  # such as "Monitor/TV"
            places.setdefault(_plain(name), place)
    known = {name: frozenset([place]) for name, place in places.items() if name}
    for group in data["finds"]:
        find = frozenset(places[_plain(thing)] for thing in group["find"])
        known |= {_plain(word): find for word in group["words"]}
    return known | {_plain(word): frozenset() for word in data["unknown"]}


def _plain(name: str) -> str:
    """Return a name in small letters without accents, with one space between words."""
    name = re.sub(r"(?<=[a-z])(?=[A-Z][a-z])", " ", name)  # TrafficCone
    name = unicodedata.normalize("NFKD", name.replace("ß", "ss")).casefold()
    name = "".join(c for c in name if unicodedata.category(c) != "Mn")
    return " ".join(re.findall(r"[^\W_]+", unicodedata.normalize("NFC", name)))


def _things(name: str) -> frozenset[int] | None:
    """Return what to look for, or None when nobody said what this name means."""
    forms = [name]  # and what it may be the plural of
    for ending, instead in (("ies", "y"), ("ves", "fe"), ("es", ""), ("s", "")):
        if name.endswith(ending) and len(name) > len(ending) + 2:
            forms.append(name.removesuffix(ending) + instead)
    return next((_known()[form] for form in forms if form in _known()), None)


def match(name: str) -> frozenset[int]:
    """Return which things to look for to find a class. Nothing when the class is not known."""
    parts = [_plain(part) for part in re.split(r"[&,/+]|\band\b|\bund\b|\bor\b", name)]
    places: frozenset[int] = frozenset()
    for words in (part.split() for part in parts if part):
        # "parked car" is a car, and "car door" is a door: the last words say what it is.
        for first in range(len(words)):
            if _NOT & set(words[:first]) or _OF & set(words):
                break
            things = _things(" ".join(words[first:]))
            if things is not None:
                places |= things
                break
    return places


def plan(classes: Mapping[str, str]) -> dict[int, str]:
    """Return which class each thing to look for becomes.

    A thing that fits several classes goes to the narrowest: with "Car" and "Vehicle", a car is a
    "Car".

    Args:
        classes: The names of the project's classes by id.
    """
    chosen: dict[int, str] = {}
    for id_, places in sorted(
        ((id_, match(name)) for id_, name in classes.items()), key=lambda entry: len(entry[1])
    ):
        for place in sorted(places):
            chosen.setdefault(place, id_)
    return chosen
