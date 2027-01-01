"""What a model with classes of its own calls the classes of a project.

People write "Left kidney", "Kidney L" or only "Kidneys". The model says kidney_left. Names are
compared without regard to the order of words, to plurals and to sides where a class has none, and
with a few other words for the same part of the body. A class without a side gets both: what the
model finds on the left and on the right become two things of that class.

This is a first guess. A person sees it before a run and corrects it, see Workflow.names.
"""

import re
import unicodedata
from collections.abc import Collection, Mapping, Sequence

from openannotate_server.labels import ObjectClass

_LEFT, _RIGHT = "left", "right"
_SIDES = {"l": _LEFT, "lt": _LEFT, "sin": _LEFT, "r": _RIGHT, "rt": _RIGHT, "dex": _RIGHT}
# Words that say nothing, because nothing else has the same name without them.
_SILENT = {"the", "of", "and", "gland"}
_SAME_WORD = {
    "renal": "kidney",
    "hepatic": "liver",
    "pulmonary": "lung",
    "suprarenal": "adrenal",
    "oesophagus": "esophagus",
    "clavicula": "clavicle",
    "collarbone": "clavicle",
    "breastbone": "sternum",
    "windpipe": "trachea",
    "vena": "vein",
    "postcava": "ivc",
    "thighbone": "femur",
}
# Whole names, as the words that are left of them.
_SAME_NAME = {
    frozenset(words.split()): same
    for words, same in {
        "bladder": "urinary bladder",
        "gall bladder": "gallbladder",
        "ivc": "inferior vein cava",
        "svc": "superior vein cava",
        "large bowel": "colon",
        "large intestine": "colon",
        "small intestine": "small bowel",
        "shoulder blade": "scapula",
        "portal vein": "portal vein splenic",
    }.items()
}
# What only tells several of the same apart: a side, a number, and the place in the spine.
_ONE_OF_SEVERAL = re.compile(r"left|right|\d+|[ctls]\d+")


def match(classes: Sequence[ObjectClass], known: Collection[str]) -> dict[str, list[str]]:
    """Return what a model calls each of these classes, by their ids. Without those it lacks.

    Args:
        classes: Those of the project.
        known: The names of all that the model finds.
    """
    words = {name: _words(name) for name in known}
    found: dict[str, list[str]] = {}
    for c in classes:
        for written in (c.name, c.id, *c.words):
            same = [n for n in known if n.casefold() == written.casefold()]
            if same := same or [n for n, w in words.items() if w == _words(written)]:
                found[c.id] = same[:1]
                break
    taken = {name for names in found.values() for name in names}
    for c in classes:
        wanted = _words(c.name)
        if c.id in found or _ONE_OF_SEVERAL.search(" ".join(wanted)):
            continue
        several = [n for n, w in words.items() if n not in taken and wanted == _kind(w)]
        if wanted and several:
            found[c.id] = several
    return found


def confirmed(
    classes: Sequence[ObjectClass],
    known: Collection[str],
    said: Mapping[str, Sequence[str]],
) -> dict[str, list[str]]:
    """Return the same with what a person said about some classes. No name leaves one out."""
    there = set(known)
    corrected = {id_: [n for n in names if n in there] for id_, names in said.items()}
    found = match(classes, known) | {
        id_: names for id_, names in corrected.items() if names or not said[id_]
    }
    return {c.id: found[c.id] for c in classes if found.get(c.id)}


def _words(name: str) -> frozenset[str]:
    """Return the words of a name, each in the one form that stands for all others."""
    plain = unicodedata.normalize("NFKD", name).casefold()
    words = []
    for word in re.findall(r"[^\W_]+", plain):
        word = _SIDES.get(word) or _SAME_WORD.get(word) or _single(word)
        if word not in _SILENT:
            words.append(_SAME_WORD.get(word, word))
    found = frozenset(words)
    sides = found & {_LEFT, _RIGHT}
    same = _SAME_NAME.get(found - sides)
    return frozenset(same.split()) | sides if same else found


def _kind(words: frozenset[str]) -> frozenset[str]:
    """Return what is left of a name when it does not matter which of several it is."""
    return frozenset(w for w in words if not _ONE_OF_SEVERAL.fullmatch(w))


def _single(word: str) -> str:
    """Return a word without its plural. Words that only look like one lose the same letters."""
    for plural, single in (("ies", "y"), ("brae", "bra"), ("ss", "ss"), ("s", "")):
        if len(word) > 3 and word.endswith(plural):
            return word.removesuffix(plural) + single
    return word
