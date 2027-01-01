"""Words with times, and the stretches that they become."""

from openannotate_ml.voices import Turn
from openannotate_ml.words import Word, grouped, stretches


def said(*words):
    return [Word(start, end, text, 0.9) for start, end, text in words]


def test_pieces_become_words():
    """Given pieces of words, those after a space begin a word, and a sign stays with a word."""
    parts = [" Hel", "lo", ",", " you", " -", " there"]
    found = list(
        grouped([(n, 0.5) for n in range(6)], lambda ids: "".join(parts[i] for i in ids), True)
    )
    assert [(text, list(at)) for text, at, _ in found] == [
        (" Hello,", [0, 1, 2]),
        (" you", [3]),
        (" - there", [4, 5]),
    ]


def test_a_letter_in_several_pieces_is_one_word():
    """Given Japanese, where a letter takes two pieces, every piece of text is a word."""
    texts = {(0,): "\ufffd", (0, 1): "猫", (2,): "が", (3,): "。"}
    found = list(grouped([(n, 0.5) for n in range(4)], lambda ids: texts[tuple(ids)], False))
    assert [(text, list(at)) for text, at, _ in found] == [("猫", [0, 1]), ("が。", [2, 3])]


def test_a_pause_and_another_voice_begin_a_stretch():
    """Given words of two people with a pause, each stretch has one voice and no long silence."""
    words = said(
        (0, 300, " Yes"), (350, 600, " please"), (1200, 1500, " Two"), (1500, 1800, " euros")
    )
    turns = [Turn(0, 1490, 0), Turn(1480, 1900, 1)]
    found = stretches(words, turns)
    assert [(s.text, s.voice) for s in found] == [("Yes please", 0), ("Two", 0), ("euros", 1)]


def test_silence_does_not_count_to_a_word():
    """Given a word that lasts through the pause after it, it ends where the speech does."""
    [one] = stretches(said((0, 3000, " Hello")), [Turn(200, 700, 0)])
    assert (one.words[0].start_ms, one.words[0].end_ms) == (200, 700)


def test_a_stretch_reaches_to_where_the_voice_ends():
    """Given words that end before the voice does, their stretch goes on with it for 0.3 s."""
    words = said((500, 900, " Yes"), (1500, 1900, " please"), (2600, 2800, " No"))
    turns = [Turn(400, 2050, 0), Turn(2000, 4000, 1)]
    found = stretches(words, turns)
    assert [(s.start_ms, s.end_ms) for s in found] == [(400, 1200), (1200, 2050), (2300, 3100)]
    assert found[0].words == words[:1], "the words keep their times"


def test_without_voices_words_have_none():
    """Given no turns, words are joined by the pauses between them, and nobody speaks."""
    found = stretches(said((0, 300, " a"), (900, 1000, " b")), None)
    assert [(s.text, s.voice) for s in found] == [("a", None), ("b", None)]
