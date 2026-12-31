"""What a group of similar items seems to show, in a word or a few.

Pictures are compared with a list of things and places. For texts, the choice is between phrases
that are frequent in one group and rare in the others, or the language where that is what sets a
group apart. The same model that says what is similar finds the best one. A name only says what sets
a group apart, so a group that is like all the others gets none.
"""

import asyncio
import hashlib
import logging
import re
import uuid
from collections import Counter, defaultdict
from collections.abc import Sequence
from functools import cache
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import search
from openannotate_server.assist import ModelError
from openannotate_server.config import data_dir
from openannotate_server.errors import Problem

log = logging.getLogger(__name__)

_THINGS = Path(__file__).with_name("things.txt")
_FUNCTION_WORDS = Path(__file__).with_name("function_words.txt")

# See _name_pictures. Chosen on 21 kinds of aerial photos, on everyday photos and on receipts.
_USUAL = 0.5
_GAIN = 0.8  # of 80 random groups of 60 pictures, 3 reach this
_BEST, _AGREE = 10, 0.45  # a name is among the ten best words of nearly half of the pictures
_STANDS_OUT = 3.6  # standard deviations over all words; the best of so many has 3.2 by chance

# See _phrases_of and _fitting. Chosen on 13 sets of comments, news, articles and chats.
_TEXTS_READ = 1000  # of each group; more do not change what is frequent
_TEXT_LENGTH = 1000
_FREQUENT, _RARER = 0.05, 2.0  # share of a group with the phrase, and how many times that elsewhere
_PHRASES = 40  # of each group, among which the model chooses
_FITS = 1.5  # standard deviations over how well the phrases of all groups fit
_SECOND, _NAME_LENGTH = 0.75, 24
_FOREIGN = 0.7  # share of a group in other languages than most texts

_LETTER = r"(?:[^\W\d_]|[\u0900-\u0dff])"  # vowel signs of Hindi and its neighbors are no letters
_WORD = re.compile(rf"{_LETTER}+(?:['\u2019-]{_LETTER}+)*")
_BREAK = re.compile(r"[^\w\s'\u2019\u0900-\u0dff-]+|\n")
_NO_WORDS = re.compile(r"\[[A-Z_ ]+\]|https?://\S+")  # addresses, and [NAME] for what was taken out
_SHORTENED = re.compile(r"['\u2019]")  # it's, l'eau
# Languages with a script of their own. A text in Japanese also has Chinese letters.
_SCRIPTS = {
    "Japanese": re.compile(r"[\u3040-\u30ff]"),
    "Korean": re.compile(r"[\uac00-\ud7af]"),
    "Thai": re.compile(r"[\u0e00-\u0e7f]"),
    "Chinese": re.compile(r"[\u4e00-\u9fff]"),
}
_WITHOUT_SPACES = re.compile(r"[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u4e00-\u9fff]")


async def names_for(
    db: AsyncSession,
    org_id: uuid.UUID,
    model: str,
    vectors: np.ndarray,
    group_of: np.ndarray,
    count: int,
    texts: Sequence[str | None],
) -> list[str | None]:
    """Return a name for each group, None where nothing stands out. Two can have the same.

    Args:
        db: Used to find the model, and closed before that model works.
        org_id: Whose model makes vectors now.
        model: The name of the one that made these. Words can only be compared by the same.
        vectors: The items as float32 [n, 768], each of length one.
        group_of: The group of each item, or -1.
        count: How many groups there are.
        texts: The text of each item, None for pictures.
    """
    is_text = np.fromiter((t is not None for t in texts), bool, len(texts))
    grouped = group_of >= 0
    written = np.bincount(group_of[grouped & is_text], minlength=count)
    seen = np.bincount(group_of[grouped & ~is_text], minlength=count)
    names: list[str | None] = [None] * count
    try:
        embedder = await search.find_embedder(db, org_id)
    except Problem as exc:
        log.warning("groups are named without a model: %s", exc)
        embedder = None
    await db.close()  # a slow model must not hold a database connection
    # Groups of texts are compared with each other, and so are groups of pictures.
    if len(of_texts := np.flatnonzero(written > seen)) > 1:
        members = [np.flatnonzero((group_of == g) & is_text) for g in of_texts]
        read = [[(texts[n] or "")[:_TEXT_LENGTH] for n in _some(m)] for m in members]
        languages, phrases = await asyncio.to_thread(lambda: (_foreign(read), _phrases_of(read)))
        words = sorted(set().union(*phrases))
        meanings = await _vectors(embedder, model, words)
        if meanings is not None:
            shown = np.stack([vectors[m].mean(0) for m in members])
            phrases = _fitting(phrases, shown, dict(zip(words, meanings, strict=True)))
        for group, language, found, some in zip(of_texts, languages, phrases, read, strict=True):
            names[group] = language or _name(list(found), some)
    if len(of_pictures := np.flatnonzero((seen >= written) & (seen > 0))) > 1:
        things, meanings = await _things(embedder, model)
        if meanings is not None:
            looks = [vectors[(group_of == g) & ~is_text] for g in of_pictures]
            best = await asyncio.to_thread(_name_pictures, looks, meanings)
            for group, thing in zip(of_pictures, best, strict=True):
                names[group] = None if thing is None else things[thing]
    return [name and name[0].upper() + name[1:] for name in names]


async def _vectors(
    embedder: search.Embedder | None, model: str, words: list[str]
) -> np.ndarray | None:
    """Return the vectors that a model makes of words, None when it is not the one at hand."""
    if embedder is None or not words:
        return None
    try:
        made_by, vectors = await search.description_vectors(embedder, words)
    except ModelError as exc:
        log.warning("groups are named without a model: %s", exc)
        return None
    return vectors if made_by == model else None


# --- Pictures ----------------------------------------------------------------------------


async def _things(
    embedder: search.Embedder | None, model: str
) -> tuple[list[str], np.ndarray | None]:
    """Return the words of the list and the vectors that a model makes of them, only once."""
    lines = _THINGS.read_text(encoding="utf-8").splitlines()
    words = [w.strip() for line in lines if line and line[0] != "#" for w in line.split(",")]
    phrases = [f"a photo of {word}" for word in words]
    key = hashlib.sha256("\n".join([model, *phrases]).encode()).hexdigest()[:16]
    path = data_dir() / "names" / f"{key}.npy"
    if path.exists():
        return words, np.load(path)
    made = await _vectors(embedder, model, phrases)
    if made is not None:
        path.parent.mkdir(exist_ok=True)
        # Another process may be doing the same, so the file appears in one step.
        with NamedTemporaryFile(dir=path.parent, suffix=".part", delete=False) as f:
            np.save(f, made)
        Path(f.name).replace(path)
    return words, made


def _name_pictures(groups: list[np.ndarray], meanings: np.ndarray) -> list[int | None]:
    """Return the word that fits each group best, as its position in the list.

    How well a word fits a picture depends more on the word than on the picture, so half of how well
    it fits all groups is taken off. And a word has to be among the best ones of many pictures, not
    only of their mean: "wind turbine" is close to sheep, beaches and kites together, and no picture
    shows one. Some word is always the best, so it also has to fit far better than most words do:
    among swimmers seen from above that was "herd of cattle".

    Args:
        groups: The pictures of each group as float32 [n, 768], each of length one.
        meanings: The words as float32 [m, 768].
    """
    # A mean is not made length one: a mixture of the other groups would then fit everything better.
    fits = np.stack([group.mean(0) for group in groups]) @ meanings.T
    overall = fits.mean(0)
    gains = (fits - overall) * len(groups) / (len(groups) - 1)  # over the mean of the others
    usual = _USUAL * overall
    names = []
    for group, fit, gain in zip(groups, fits, gains, strict=True):
        best = np.argpartition(group @ meanings.T - usual, -_BEST, axis=1)[:, -_BEST:]
        # With two more that disagree, a few pictures have to agree more than many.
        agree = np.bincount(best.ravel(), minlength=len(meanings)) / (len(group) + 2)
        is_fitting = (agree >= _AGREE) & (gain >= _GAIN * fit.std())
        word = np.where(is_fitting, fit - usual, -np.inf).argmax()
        stands_out = fit[word] >= fit.mean() + _STANDS_OUT * fit.std()
        names.append(int(word) if is_fitting.any() and stands_out else None)
    return names


# --- Texts -------------------------------------------------------------------------------


def _some(members: np.ndarray) -> np.ndarray:
    """Return enough of the texts of a group to know what is frequent in it."""
    return members[:: -(-len(members) // _TEXTS_READ)]


@cache
def _languages_with() -> dict[str, list[str]]:
    """Return the languages that have each of the small words in the list."""
    languages = defaultdict[str, list[str]](list)
    for line in _FUNCTION_WORDS.read_text(encoding="utf-8").splitlines():
        if line and line[0] != "#":
            language, words = line.split(": ")
            for word in words.split():
                languages[word].append(language)
    return dict(languages)


def _language(text: str) -> str | None:
    """Return the language of a text, None when it is too short to tell."""
    for language, letters in _SCRIPTS.items():
        if len(letters.findall(text)) >= 0.1 * len(text):
            return language
    known = _languages_with()
    votes = Counter(name for word in _WORD.findall(text.lower()) for name in known.get(word, ()))
    return next((language for language, n in votes.most_common(1) if n >= 3), None)


def _phrases(text: str) -> set[str]:
    """Return the words of a text that say something, and those that follow each other as two."""
    empty, found = _languages_with(), set[str]()
    for part in _BREAK.split(_NO_WORDS.sub(". ", text).lower()):
        before = ""
        for word in _WORD.findall(part):
            is_telling = len(word) > 2 and word not in empty and not _SHORTENED.search(word)
            if not is_telling or _WITHOUT_SPACES.search(word):
                before = ""
                continue
            found.add(word)
            if before:
                found.add(f"{before} {word}")
            before = word
    return found


def _phrases_of(groups: list[list[str]]) -> list[dict[str, float]]:
    """Return the phrases that are frequent in a group and rare in the others, for each group.

    The most telling come first, each with its share of the texts.
    """
    counted = [Counter(phrase for text in group for phrase in _phrases(text)) for group in groups]
    in_all = Counter[str]()
    for phrases in counted:
        in_all.update(phrases)
    total = sum(map(len, groups))
    found = []
    for size, phrases in zip(map(len, groups), counted, strict=True):
        shares, telling = {}, {}
        for phrase, n in phrases.items():
            inside, outside = n / size, (in_all[phrase] - n + 0.5) / (total - size + 1)
            if n >= 2 and inside >= _FREQUENT and inside >= _RARER * outside:
                shares[phrase] = inside
                telling[phrase] = inside * float(np.log(inside / outside))
        best = sorted(telling, key=lambda phrase: (-telling[phrase], phrase))[:_PHRASES]
        found.append({phrase: shares[phrase] for phrase in best})
    return found


def _foreign(groups: list[list[str]]) -> list[str | None]:
    """Return the language of each group, or two, where most of the other texts have another."""
    spoken = [Counter(filter(None, map(_language, group))) for group in groups]
    usual = max(everywhere := sum(spoken, Counter()), key=lambda name: everywhere[name], default="")
    names: list[str | None] = []
    for group, languages in zip(groups, spoken, strict=True):
        others = {name: n / len(group) for name, n in languages.most_common() if name != usual}
        often = [name for name, share in others.items() if share >= 0.2][:2]
        names.append(", ".join(often) if sum(others.values()) >= _FOREIGN and often else None)
    # Of more groups in the same language, their subjects say more.
    return [name if names.count(name) <= 2 else None for name in names]


def _fitting(
    phrases: list[dict[str, float]], shown: np.ndarray, meanings: dict[str, np.ndarray]
) -> list[dict[str, float]]:
    """Return the phrases that come closest to what each group is about, the best first.

    Args:
        phrases: Those of each group, with their shares of its texts.
        shown: The mean of the vectors of each group, float32 [groups, 768].
        meanings: The vector of each phrase.
    """
    words = list(meanings)
    fits = shown @ np.stack([meanings[word] for word in words]).T
    fits -= _USUAL * fits.mean(0)
    found = []
    for shares, fit in zip(phrases, fits, strict=True):
        enough = float(fit.mean() + _FITS * fit.std())
        # Of two that fit as well, the one that more texts have.
        scores = {
            word: float(of_word) * shares[word] ** 0.15
            for word, of_word in zip(words, fit, strict=True)
            if word in shares and of_word >= enough
        }
        best = sorted(scores, key=lambda word: (-scores[word], word))
        found.append({w: shares[w] for w in best if scores[w] >= _SECOND * scores[best[0]]})
    return found


def _name(phrases: list[str], texts: list[str]) -> str | None:
    """Return the first phrase, with the next that says something else when there is room."""
    if not phrases:
        return None
    first = _spelled(phrases[0], texts)
    for phrase in phrases[1:]:
        if not _overlap(phrase, phrases[0]):
            both = f"{first}, {_spelled(phrase, texts)}"
            return both if len(both) <= _NAME_LENGTH else first
    return first


def _overlap(a: str, b: str) -> bool:
    """Return whether two phrases share a word, also in another form, such as the plural."""
    return any(
        one.startswith(other[:4]) or other.startswith(one[:4])
        for one in a.split()
        for other in b.split()
    )


def _spelled(phrase: str, texts: list[str]) -> str:
    """Return a phrase as the texts write it: NHL, Bermuda Triangle."""
    written = re.compile(rf"\b{r'\s+'.join(map(re.escape, phrase.split()))}\b", re.IGNORECASE)
    forms = Counter(" ".join(form.split()) for text in texts for form in written.findall(text))
    # Headings and beginnings of sentences are no reason for a capital.
    forms[phrase] *= 3
    return max(forms, key=lambda form: forms[form])
