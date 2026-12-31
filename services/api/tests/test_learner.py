"""How a project's own model learns a question."""

import numpy as np
import pytest

from openannotate_server.learned import Knowledge, pack, unpack
from openannotate_server.learner import learn


def _items(count, kinds, seed=0, apart=2.0):
    """Return items of some kinds as vectors, where some kinds lie closer together than others."""
    draw = np.random.default_rng(seed)
    middles = np.random.default_rng(7).normal(size=(kinds, 40)) * apart / np.sqrt(40)
    kind = draw.integers(0, kinds, count)
    vectors = np.zeros((count, 768), np.float32)
    vectors[:, 512:552] = middles[kind] + draw.normal(size=(count, 40)) * 0.45
    return vectors / np.linalg.norm(vectors, axis=1, keepdims=True), kind


def test_it_learns_and_knows_how_sure_it_may_be():
    """Given 300 answers, most new items are right, and as many of them as it says."""
    vectors, kinds = _items(2300, 6)
    names = [f"kind {k}" for k in kinds]
    learned, held, chances = learn(vectors[:300], names[:300])
    said, sure = learned.answers(learned.chances(vectors[300:]))
    right = np.array(said) == np.array(names[300:])
    assert right.mean() > 0.85
    assert sure.mean() == pytest.approx(right.mean(), abs=0.05)
    assert right[sure > 0.95].mean() > 0.95
    # What it said about the answers it learned from, without them, is as good a guess.
    before, _ = learned.answers(chances)
    known = np.mean([before[i] == names[row] for i, row in enumerate(held)])
    assert known == pytest.approx(right.mean(), abs=0.06)
    # Two answers that are equally likely make a doubtful item.
    assert learned.doubts(np.array([[0.4, 0.4, 0.2, 0, 0, 0]]))[0] == pytest.approx(1)


def test_several_answers_at_once():
    """Every option is learned by itself, and no item is left without an answer."""
    vectors, kinds = _items(1200, 4)
    answers = [[str(k), "even"] if k % 2 == 0 else [str(k)] for k in kinds]
    learned, *_ = learn(vectors[:400], answers[:400], several=True)
    said, sure = learned.answers(learned.chances(vectors[400:]))
    right = np.mean([set(a) == set(b) for a, b in zip(said, answers[400:], strict=True)])
    assert right > 0.8
    assert all(said)
    assert sure.max() <= 1


def test_nothing_to_learn_is_not_hidden():
    """Given answers that have nothing to do with the items, it is no surer than it can be."""
    vectors, _ = _items(900, 3)
    answers = np.random.default_rng(3).choice(["often", "rare"], 900, p=[0.7, 0.3]).tolist()
    learned, *_ = learn(vectors[:400], answers[:400])
    _, sure = learned.answers(learned.chances(vectors[400:]))
    assert sure.mean() == pytest.approx(0.7, abs=0.06)


def test_what_was_learned_is_kept_as_bytes():
    vectors, kinds = _items(100, 3)
    learned, *_ = learn(vectors, [bool(k) for k in kinds])
    kept = unpack(pack(Knowledge("a model", {"q": learned}, ["q"])))
    assert (kept.vectors, kept.useful, kept.questions["q"].options) == (
        "a model",
        ["q"],
        [False, True],
    )
    assert np.array_equal(kept.questions["q"].chances(vectors), learned.chances(vectors))
