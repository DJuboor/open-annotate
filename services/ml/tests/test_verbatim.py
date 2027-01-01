"""Where the words of a transcript are in the sound."""

import numpy as np

from openannotate_ml.verbatim import path


def test_the_likeliest_path_says_when_labels_are_heard():
    """Given how likely three labels are in each frame, each gets its frames, in their order."""
    heard = [0, 1, 1, 0, 2, 0, 2, 2, 0]  # 0 is nothing, and the 2 is said twice
    scores = np.log(np.full((9, 3), 0.1) + 0.7 * np.eye(3)[heard])
    assert path(scores, [1, 2, 2], blank=0) == [(1, 3), (4, 5), (6, 8)]


def test_a_long_text_stays_in_order():
    """Given more labels than a small number can count, the path still holds all of them."""
    labels = [1 + n % 2 for n in range(200)]
    scores = np.log(np.full((200, 3), 0.1) + 0.7 * np.eye(3)[labels])
    assert path(scores, labels, blank=0) == [(n, n + 1) for n in range(200)]
