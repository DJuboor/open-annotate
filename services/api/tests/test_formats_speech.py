"""Formats for segments of audio and video, checked with the libraries other people use."""

import pytest
import webvtt
from praatio import textgrid

from tests.formats_help import answer, fitted, given, label, read, record, write

CALL = {
    "classes": [
        {"id": "ann", "name": "Ann <A>", "color": "#2563EB", "kinds": ["segment"]},
        {"id": "bo", "name": "Bo", "color": "#F97316", "kinds": ["segment"]},
    ],
}


def _call(**more):
    """Return a recording where Bo speaks over Ann, and Ann over herself."""
    return record(
        "audio",
        label("segment", "bo", start_ms=1500, end_ms=3000),
        label("segment", "ann", start_ms=0, end_ms=2250, text='Say "hi" & go'),
        label("segment", "ann", start_ms=2000, end_ms=4125, text="Two\n\nlines"),
        **({"key": "calls/a 1.wav", "duration_ms": 5000} | more),
    )


def test_rttm_is_exact_and_comes_back():
    """Given three segments, each is a line with seconds, and reading gives them back."""
    before = _call(key="calls/a1.wav")
    out = write("rttm", CALL, before)
    assert out.text("train.rttm").splitlines() == [
        "SPEAKER calls/a1 1 0.000 2.250 <NA> <NA> Ann_<A> <NA> <NA>",
        "SPEAKER calls/a1 1 1.500 1.500 <NA> <NA> Bo <NA> <NA>",
        "SPEAKER calls/a1 1 2.000 2.125 <NA> <NA> Ann_<A> <NA> <NA>",
    ]
    assert out.text("train.uem") == "calls/a1 1 0.000 5.000\n"
    assert out.warnings == {
        "Left out: a transcript, which RTTM cannot hold": 2,
        "Spaces in names became underscores, because RTTM has none": 2,
    }
    [item], _ = read("rttm", out.folder / "train.rttm", "train.rttm")
    assert item.key == "calls/a1"
    without_text = [
        (c, {k: v for k, v in d.items() if k != "text"}, a) for c, d, a in given(before, CALL)
    ]
    assert sorted(fitted(item, CALL), key=str) == sorted(without_text, key=str)


def test_rttm_reads_the_sample_of_the_specification():
    """Given lines as NIST and pyannote document them, SPEAKER lines become segments."""
    text = (
        "SPKR-INFO CMU_20020319-1400_d01_NONE 1 <NA> <NA> <NA> unknown A <NA>\n"
        "SPEAKER CMU_20020319-1400_d01_NONE 1 130.430000 2.350 <NA> <NA> juliet <NA> <NA>\n"
        "SPEAKER CMU_20020319-1400_d01_NONE 1 157.610000 3.060 <NA> <NA> tbc <NA> <NA>\n"
    )
    [item], _ = read("rttm", text, "a.rttm")
    assert [(s.class_name, s.data) for s in item.labels] == [
        ("juliet", {"start_ms": 130430, "end_ms": 132780}),
        ("tbc", {"start_ms": 157610, "end_ms": 160670}),
    ]
    with pytest.raises(ValueError, match="line 1 is not a line of an RTTM file"):
        read("rttm", "SPEAKER only", "a.rttm")


def test_rttm_lines_that_are_not_about_speakers_are_reported():
    """Given words and events next to speakers, as NIST writes them, a warning counts them."""
    text = (
        ";; a comment\n"
        "SPKR-INFO talk 1 <NA> <NA> <NA> unknown Ann <NA>\n"
        "SPEAKER talk 1 0.0 2.0 <NA> <NA> Ann <NA>\n"
        "LEXEME talk 1 0.0 0.5 hello lex Ann <NA>\n"
        "NON-LEX talk 1 0.5 0.5 <NA> laugh Ann <NA>\n"
    )
    [item], warnings = read("rttm", text, "talk.rttm")
    assert len(item.labels) == 1
    assert warnings == {"Left out {n lines} of RTTM that do not say who speaks, such as words": 2}


def test_a_recording_in_which_nobody_speaks_stays_in_the_rttm_export():
    """Given silence, RTTM has no line for it, but the UEM file next to it brings it back."""
    out = write("rttm", CALL, record("audio", key="quiet.wav", duration_ms=2000), _call())
    items, _ = read("rttm", out.zipped, "export.zip")
    assert [(i.key, len(i.labels)) for i in items] == [("quiet", 0), ("calls/a_1", 3)]
    out = write("rttm", CALL, record("audio", key="quiet.wav"))
    assert out.warnings == {"Left out: a recording without segments whose length is not known": 1}


def test_what_people_say_is_never_taken_for_a_class():
    """Given texts that are the name of the class or start with brackets, they all come back."""
    alone = {"classes": CALL["classes"][1:]}
    texts = ["Bo", None, "[laughs] No", "Yes"]
    said = [
        label(
            "segment", "bo", start_ms=n * 1000, end_ms=n * 1000 + 200, **({"text": t} if t else {})
        )
        for n, t in enumerate(texts)
    ]
    for schema in (alone, CALL):
        before = record("audio", *said, key="b.wav", duration_ms=9000)
        for format_id in ("textgrid", "webvtt", "srt"):
            out = write(format_id, schema, before)
            [item], _ = read(format_id, out.zipped, "export.zip")
            assert [s.data.get("text") for s in item.labels] == texts, format_id
            if format_id != "srt" or schema is CALL:  # subtitles with one class do not name it
                assert fitted(item, schema) == given(before, schema), format_id


def test_attributes_that_get_lost_are_reported():
    """Given a segment with an attribute, formats for time say that it is dropped."""
    unsure = label(
        "segment", "bo", {"attributes": {"unclear": True}}, start_ms=0, end_ms=9, text="a"
    )
    for format_id in ("rttm", "ctm", "webvtt", "srt", "nemo", "sound_events"):
        out = write(format_id, CALL, record("audio", unsure, key="b.wav"))
        assert out.warnings['"unclear" was dropped from {n labels}'] == 1, format_id


def test_praat_opens_the_textgrid_and_it_comes_back():
    """Given overlap in one class, praatio finds a second tier, and all labels come back."""
    before = _call()
    out = write("textgrid", CALL, before)
    assert out.files == ["calls/a 1.TextGrid"]
    path = out.folder / out.files[0]
    grid = textgrid.openTextgrid(str(path), includeEmptyIntervals=False)
    assert grid.tierNames == ("Ann <A>", "Ann <A> (2)", "Bo")
    assert grid.maxTimestamp == 5
    [entry] = grid.getTier("Ann <A>").entries
    assert tuple(entry) == (0, 2.25, 'Say "hi" & go')
    [item], _ = read("textgrid", out.zipped, "export.zip")
    assert item.key == "calls/a 1"
    assert sorted(fitted(item, CALL), key=str) == sorted(given(before, CALL), key=str)


# From the manual of Praat, "TextGrid file formats".
LONG = '''File type = "ooTextFile"
Object class = "TextGrid"

xmin = 0
xmax = 2.3
tiers? <exists>
size = 3
item []:
    item [1]:
        class = "IntervalTier"
        name = "Mary"
        xmin = 0
        xmax = 2.3
        intervals: size = 1
        intervals [1]:
            xmin = 0
            xmax = 2.3
            text = ""
    item [2]:
        class = "IntervalTier"
        name = "John"
        xmin = 0
        xmax = 2.3
        intervals: size = 2
        intervals [1]:
            xmin = 0
            xmax = 1.1
            text = "daisy ""bell"""
        intervals [2]:
            xmin = 1.1
            xmax = 2.3
            text = ""
    item [3]:
        class = "TextTier"
        name = "bell"
        xmin = 0
        xmax = 2.3
        points: size = 1
        points [1]:
            number = 1
            mark = "ding"
'''
SHORT = '''"ooTextFile"
"TextGrid"

0 2.3 ! the time domain
<exists> 1 tier
"IntervalTier" "John"
0 2.3
2
0 1.1 "daisy ""bell"""
1.1 2.3 ""
'''
OLD_SHORT = SHORT.replace('"ooTextFile"', 'File type = "ooTextFile short"')


@pytest.mark.parametrize("content", [LONG, LONG.encode("utf-16"), SHORT, OLD_SHORT])
def test_textgrids_of_praat_are_read(content):
    """Given Praat's own examples, in each form and in UTF-16, what has text arrives.

    A tier of points has moments.
    """
    [item], warnings = read("textgrid", content, "song.TextGrid")
    bell = ("bell", {"start_ms": 1000, "end_ms": 1000, "text": "ding"})
    assert [(s.class_name, s.data) for s in item.labels] == [
        ("John", {"start_ms": 0, "end_ms": 1100, "text": 'daisy "bell"'}),
        *([] if content in (SHORT, OLD_SHORT) else [bell]),
    ]
    assert warnings == {}
    with pytest.raises(ValueError, match="ends in the middle"):
        read("textgrid", LONG[:300], "song.TextGrid")
    with pytest.raises(ValueError, match="Save it as a text file in Praat"):
        read("textgrid", b"ooBinaryFile\x08TextGrid\xbf\xf0", "song.TextGrid")


def test_browsers_read_the_captions_and_they_come_back():
    """Given names and text with special characters, a WebVTT parser and we read the same."""
    before = _call()
    out = write("webvtt", CALL, before)
    captions = webvtt.read(str(out.folder / "calls/a 1.vtt"))
    assert [(c.start, c.end) for c in captions] == [
        ("00:00:00.000", "00:00:02.250"),
        ("00:00:01.500", "00:00:03.000"),
        ("00:00:02.000", "00:00:04.125"),
    ]
    assert captions[2].text == "Two\nlines", "an empty line would end the cue"
    [item], _ = read("webvtt", out.zipped, "export.zip")
    wanted = [
        (c, d | ({"text": "Two\nlines"} if d.get("start_ms") == 2000 else {}), a)
        for c, d, a in given(before, CALL)
    ]
    assert sorted(fitted(item, CALL), key=str) == sorted(wanted, key=str)


def test_webvtt_of_the_specification_is_read():
    """Given the examples of the W3C, voices become classes and notes are skipped."""
    text = """WEBVTT - some title

NOTE this is a comment

1
00:11.000 --> 00:13.000 line:0 align:start
<v Roger Bingham>We are in New York City

00:13.000 --> 01:00:16.500
<v.loud Esme>It's a blue apple tree!
<v Mary>No &amp; <i>no</i>

STYLE
::cue { color: red }

00:20.000 --> 00:21.000
Nobody says this
"""
    [item], _ = read("webvtt", text.replace("\n", "\r\n"), "talk.vtt")
    found = [
        (s.class_name, *(s.data[k] for k in ("start_ms", "end_ms", "text"))) for s in item.labels
    ]
    assert found == [
        ("Roger Bingham", 11000, 13000, "We are in New York City"),
        ("Esme", 13000, 3616500, "It's a blue apple tree!"),
        ("Mary", 13000, 3616500, "No & no"),
        ("speech", 20000, 21000, "Nobody says this"),
    ]
    with pytest.raises(ValueError, match="does not start with WEBVTT"):
        read("webvtt", "hello", "talk.vtt")
    [silent], _ = read("webvtt", "WEBVTT\n", "silent.vtt")
    assert silent.labels == []


def test_captions_of_youtube_keep_every_line():
    """Given lines with only a space, and a cue right after another, no text gets lost.

    Only an empty line or the times of the next cue end a cue, which is also how browsers read.
    """
    text = (
        "WEBVTT\nKind: captions\nLanguage: en\n\n"
        "00:00:00.160 --> 00:00:02.389 align:start position:0%\n"
        " \nhey<00:00:00.480><c> guys</c>\n\n"
        "00:00:02.389 --> 00:00:04.230 align:start position:0%\nhey guys\n"
        "00:00:04.230 --> 00:00:05.000\nwelcome\n\n"
        " \n\n   \n2\n00:00:06.000 --> 00:00:07.000\nback\n"
    )
    [item], _ = read("webvtt", text, "video.en.vtt")
    assert [(s.data["start_ms"], s.data["text"]) for s in item.labels] == [
        (160, "hey guys"),
        (2389, "hey guys"),
        (4230, "welcome"),
        (6000, "back"),
    ]


def test_speakers_of_whisperx_become_classes():
    """Given the speaker in brackets with a colon, both kinds of subtitles name the class."""
    cue = "00:00:01.000 --> 00:00:02.500\n[SPEAKER_01]: Hello.\n"
    for format_id, text in (("webvtt", f"WEBVTT\n\n{cue}"), ("srt", f"1\n{cue}")):
        [item], _ = read(format_id, text, "a.vtt" if format_id == "webvtt" else "a.srt")
        assert [(s.class_name, s.data["text"]) for s in item.labels] == [("SPEAKER_01", "Hello.")]


def test_srt_round_trip_with_other_players():
    """Given two classes, names are in brackets; with one class, subtitles are plain."""
    before = _call()
    out = write("srt", CALL, before)
    captions = webvtt.from_srt(str(out.folder / "calls/a 1.srt"))
    assert [c.text for c in captions] == ['[Ann <A>] Say "hi" & go', "[Bo]", "[Ann <A>] Two\nlines"]
    [item], _ = read("srt", out.zipped, "export.zip")
    assert [name for name, _, _ in fitted(item, CALL)] == ["ann", "bo", "ann"]
    alone = {"classes": CALL["classes"][:1]}
    said = label("segment", "ann", start_ms=3_600_500, end_ms=3_601_000, text="Late")
    out = write("srt", alone, record("audio", said, key="b.wav"))
    assert out.text("b.srt") == "1\n01:00:00,500 --> 01:00:01,000\nLate\n"


def test_times_with_a_decimal_point_are_written_like_whole_ones():
    """Given times such as 400.0, as the database returns them, files are the same as for 400."""
    whole = {"key": "a.wav", "duration_ms": 5000}
    times = [(400, 2880), (3_000, 3_500)]
    for format_id in ("srt", "webvtt", "textgrid", "rttm", "ctm", "sound_events", "nemo"):
        some = [
            [label("segment", "ann", start_ms=a, end_ms=b, text="Hi") for a, b in numbers]
            for numbers in (times, [(float(a), b + 0.0004) for a, b in times])
        ]
        plain, decimal = (write(format_id, CALL, record("audio", *s, **whole)) for s in some)
        file = next(name for name in plain.files if not name.endswith(".uem"))
        assert decimal.text(file) == plain.text(file), format_id
        if format_id == "srt":
            assert plain.text(file).startswith("1\n00:00:00,400 --> 00:00:02,880\n")


@pytest.mark.parametrize("encoding", ["utf-8", "utf-8-sig", "utf-16"])
def test_srt_from_elsewhere_is_read(encoding):
    """Given a usual subtitle file, plain cues are speech and sounds have their name."""
    text = (
        "1\n00:02:16,612 --> 00:02:19,376\n"
        "<I>Senator</I>, <s>we're</s> making\nour final approach.\n\n"
        "2\n00:02:19,482 --> 00:02:21,609\n[Applause]\n"
    )
    [item], _ = read("srt", text.encode(encoding), "film.srt")
    assert [(s.class_name, s.data) for s in item.labels] == [
        (
            "speech",
            {
                "start_ms": 136612,
                "end_ms": 139376,
                "text": "Senator, we're making\nour final approach.",
            },
        ),
        ("Applause", {"start_ms": 139482, "end_ms": 141609}),
    ]


def test_no_text_of_a_subtitle_file_is_lost_silently():
    """Given an empty line inside of a subtitle and times with a typo, one stays, one is said."""
    text = (
        "1\n00:00:01,000 --> 00:00:02,000\nOne\n\nmore\n\n"
        "2\n00:00:03,000 --> 00:00:04:000\nTypo\n\n"
        "3\n00:00:05,000 --> 00:00:06,000\n42\n"
    )
    [item], warnings = read("srt", text, "film.srt")
    assert [s.data["text"] for s in item.labels] == ["One\n\nmore", "42"]
    assert warnings == {"Left out: a subtitle whose times cannot be read": 1}


TIMED = {
    "classes": [
        {
            "id": class_id,
            "name": name,
            "color": "#2563EB",
            "kinds": ["segment"],
            "attributes": [
                {"id": "clean", "name": "As written", "type": "text", "second_text": True}
            ],
        }
        for class_id, name in (("ann", "Ann"), ("bo", "Bo"))
    ],
}


def _timed(**more):
    """Return a call in which Ann is interrupted, with a time for every word and a second text."""
    hers = [(0, 300, "Uh,"), (420, 700, "sixty"), (700, 980, "six."), (1400, 1800, "Yes.")]
    his = [(600, 900, "No!")]
    return record(
        "audio",
        *(
            label(
                "segment",
                who,
                {"attributes": {"clean": clean}} if clean else None,
                start_ms=words[0][0],
                end_ms=words[-1][1],
                text=" ".join(text for *_, text in words),
                words=[{"start_ms": a, "end_ms": b, "text": text} for a, b, text in words],
            )
            for who, words, clean in (("ann", hers, "66. Yes."), ("bo", his, None))
        ),
        **({"key": "call.wav", "duration_ms": 2000} | more),
    )


@pytest.mark.parametrize("format_id", ["ctm", "textgrid", "whisper"])
def test_words_keep_their_times(format_id):
    """Given timed words of two people at once, they come back from a file with every time."""
    out = write(format_id, TIMED, _timed())
    [item], _ = read(format_id, out.zipped, "export.zip")
    before = given(_timed(), TIMED)
    if format_id == "ctm":  # it has only words, and no second text
        before = [(who, data, {}) for who, data, _ in before]
        assert out.text("train.ctm").splitlines()[2] == "call 1 0.600 0.300 No! NA lex Bo"
    assert sorted(fitted(item, TIMED), key=str) == sorted(before, key=str)


def test_both_texts_are_exported():
    """Given what was said and how it is written, NeMo has both, and subtitles say what is lost."""
    out = write("nemo", TIMED, _timed())
    [first, _] = out.lines("train.json")
    assert (first["text"], first["text_clean"]) == ("Uh, sixty six. Yes.", "66. Yes.")
    [item], _ = read("nemo", out.zipped, "export.zip")
    assert [a for _, _, a in fitted(item, TIMED)] == [{"clean": "66. Yes."}, {}]
    warnings = write("webvtt", TIMED, _timed()).warnings
    assert warnings == {'"As written" was dropped from {n labels}': 1}


def test_long_subtitles_are_divided_between_words():
    """Given half a minute without a pause, each cue fits the screen and begins with its word."""
    said = ["Word", "after", "word,", "and", "then", "more."] * 10
    words = [
        {"start_ms": 500 * n, "end_ms": 500 * n + 400, "text": text} for n, text in enumerate(said)
    ]
    long = label("segment", "ann", start_ms=0, end_ms=30000, text=" ".join(said), words=words)
    out = write("webvtt", CALL, record("audio", long, key="a.wav"))
    captions = list(webvtt.read(str(out.folder / "a.vtt")))
    assert " ".join(c.text for c in captions) == " ".join(said)
    assert len(captions) > 3
    assert all(len(c.text) <= 84 and c.end_in_seconds - c.start_in_seconds <= 7 for c in captions)
    for cue in captions:
        assert cue.raw_text.rstrip().endswith((",", "."))


def test_ctm_takes_words_with_times():
    """Given a word and a sentence without times, the word is a line, the sentence is reported."""
    word = label("segment", "ann", {"confidence": 0.9}, start_ms=1250, end_ms=1500, text="hello")
    more = label("segment", "ann", start_ms=2000, end_ms=3000, text="two words")
    out = write("ctm", CALL, record("audio", more, word, key="a.wav"))
    assert out.text("train.ctm") == "a 1 1.250 0.250 hello 0.90 lex Ann_<A>\n"
    assert out.warnings == {
        "Left out: a segment whose words have no times": 1,
        "Spaces in names became underscores, because CTM has none": 1,
    }


def test_ctm_from_elsewhere_is_read():
    """Given the columns of NIST and NeMo, words have their speaker, and comments are skipped.

    Words without a pause of half a second between them are one segment.
    """
    text = (
        ";; from sclite\n"
        "talk A 0.5 0.2 mm-hm 0.70 lex Ann\n"
        "talk 1 0.6 0.300 <unk>\n"
        "talk 1 1.35 0.300 no\n"
        "talk <NA> 1 0.1 yes NA lex <NA>\n"
    )
    [item], _ = read("ctm", text, "talk.ctm")
    found = [
        (s.class_name, s.data["start_ms"], s.data["end_ms"], s.data["text"], s.confidence)
        for s in item.labels
    ]
    assert found == [
        ("Ann", 500, 700, "mm-hm", 0.7),
        ("speech", 600, 1650, "<unk> no", None),
        ("speech", 1000, 1100, "yes", None),
    ]
    assert [(w["start_ms"], w["end_ms"]) for w in item.labels[1].data["words"]] == [
        (600, 900),
        (1350, 1650),
    ]
    with pytest.raises(ValueError, match="line 1 is not a line of a CTM file"):
        read("ctm", "talk A now", "talk.ctm")


def test_other_ways_to_hear_a_word_are_reported():
    """Given alternatives and two channels, as in NIST's own files, the first is taken."""
    text = (
        "talk A 1.0 0.2 but\n"
        "talk A * * <ALT_BEGIN>\ntalk A 1.5 0.2 we\ntalk A * * <ALT>\ntalk A 1.5 0.3 yeah\n"
        "talk A * * <ALT_END>\n"
        "talk B 2.0 0.2 so\n"
    )
    [item], warnings = read("ctm", text, "talk.ctm")
    assert [s.data["text"] for s in item.labels] == ["but we", "so"]
    assert warnings == {
        "Left out: another way to hear a word. The first one was taken": 1,
        "The channel was dropped from {n words} of recordings with several": 1,
    }


def test_sounds_are_a_table_as_in_dcase_and_come_back():
    """Given overlapping sounds and a silent recording, the columns are DESED's, and all is back."""
    before = record(
        "audio",
        label("segment", "bo", start_ms=1500, end_ms=3000),
        label("segment", "ann", start_ms=0, end_ms=2250),
        key="street/a 1.wav",
    )
    out = write("sound_events", CALL, before, record("audio", key="quiet.wav"))
    assert out.text("train.tsv").splitlines() == [
        "filename\tonset\toffset\tevent_label",
        "street/a 1.wav\t0.000\t2.250\tAnn <A>",
        "street/a 1.wav\t1.500\t3.000\tBo",
        "quiet.wav\t\t\t",
    ]
    assert not out.warnings
    [item, quiet], _ = read("sound_events", out.zipped, "export.zip")
    assert (item.key, quiet.key, quiet.labels) == ("street/a 1.wav", "quiet.wav", [])
    assert sorted(fitted(item, CALL), key=str) == sorted(given(before, CALL), key=str)


def test_tables_of_earlier_dcase_challenges_are_read():
    """Given a recording without a sound as only its name, or a column with the scene, both work."""
    text = "a.wav\t0.5\t 2.0\tbabycry\nb.wav\n"
    [a, b], _ = read("sound_events", text, "rare.txt")
    assert (a.key, len(a.labels), b.key, b.labels) == ("a.wav", 1, "b.wav", [])
    text = "audio/street/b099.wav\tstreet\t0.186989\t2.558792\tcar\tm\tb099\n"
    [item], warnings = read("sound_events", text, "street.txt")
    assert (item.key, item.labels[0].class_name) == ("audio/street/b099.wav", "car")
    assert item.labels[0].data == {"start_ms": 187, "end_ms": 2559}
    assert warnings == {"Left out: the scene of a sound": 1}


def test_label_files_of_audacity_are_read():
    """Given a label track, the file name says which recording it is, and points are reported."""
    text = "0.04\t5.24\tcar\n5\t6.5\tcar/engine idling\n\\\t100\t2000\n7\t7\tclick\n8\t9\t\n"
    [item], warnings = read("sound_events", text, "rivera.txt")
    assert item.key == "rivera"
    assert [(s.class_name, *s.data.values()) for s in item.labels] == [
        ("car", 40, 5240),
        ("car/engine idling", 5000, 6500, 100, 2000),
        ("sound", 8000, 9000),
    ]
    assert warnings == {"Left out: a segment without length": 1}
    with pytest.raises(ValueError, match="line 1 is not a sound"):
        read("sound_events", "a.wav\tlong", "list.tsv")


def test_a_nemo_manifest_has_a_line_per_transcript():
    """Given transcribed segments, or one transcript of the whole, lines follow NeMo's shape."""
    schema = CALL | {"questions": [{"id": "text", "title": "Transcript", "type": "text"}]}
    whole = record("audio", answer("text", " all of it "), key="b.wav", duration_ms=2500)
    out = write("nemo", schema, _call(media_path="media/a 1.wav"), whole)
    assert out.lines("train.json") == [
        {
            "audio_filepath": "media/a 1.wav",
            "text": 'Say "hi" & go',
            "offset": 0,
            "duration": 2.25,
            "speaker": "Ann <A>",
        },
        {
            "audio_filepath": "media/a 1.wav",
            "text": "Two\n\nlines",
            "offset": 2,
            "duration": 2.125,
            "speaker": "Ann <A>",
        },
        {"audio_filepath": "b.wav", "text": "all of it", "duration": 2.5},
    ]
    assert out.warnings == {"Left out: a segment without a transcript": 1}
    [call, one], _ = read("nemo", out.zipped, "export.zip")
    assert (call.key, one.key) == ("media/a 1.wav", "b.wav")
    with_text = [g for g in given(_call(), schema) if "text" in g[1]]
    assert sorted(fitted(call, schema), key=str) == sorted(with_text, key=str)
    assert fitted(one, schema) == [("text", {"value": "all of it"}, {})]


def test_nemo_manifests_from_elsewhere_are_read():
    """Given lines without a speaker or text, speech has its usual class and gaps are reported."""
    text = (
        '{"audio_filepath": "a.wav", "duration": 2.5, "text": "-"}\n'
        '{"audio_filepath": "a.wav", "offset": 0.5, "duration": 1, "text": "h\u00e9 l\u00e0"}\n'
    )
    [item], warnings = read("nemo", text, "manifest.json")
    assert [(s.class_name, s.data) for s in item.labels] == [
        ("speech", {"start_ms": 500, "end_ms": 1500, "text": "hé là"})
    ]
    assert warnings == {"Left out: a line without a transcript or a class": 1}
    with pytest.raises(ValueError, match="not a manifest of NeMo"):
        read("nemo", '{"text": "hello"}', "texts.jsonl")


def test_nemo_manifests_that_train_a_classifier_are_read():
    """Given a class for a part it is a segment, and for a whole clip the answer to a question.

    "infer" is what NeMo writes where a model has to say it.
    """
    text = (
        '{"audio_filepath": "a.wav", "offset": 1, "duration": 0.63, "label": "speech"}\n'
        '{"audio_filepath": "b.wav", "duration": 1, "command": "yes"}\n'
        '{"audio_filepath": "c.wav", "duration": null, "label": "infer", "text": "-"}\n'
    )
    [part, clip, unknown], warnings = read("nemo", text, "manifest.json")
    assert [(s.class_name, s.data) for s in part.labels] == [
        ("speech", {"start_ms": 1000, "end_ms": 1630})
    ]
    assert [(a.class_name, a.data) for a in clip.labels] == [("label", {"value": "yes"})]
    assert (unknown.labels, len(warnings)) == ([], 1)
