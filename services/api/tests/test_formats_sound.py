"""Transcripts and moments of sound and video as other programs write them, which are only read."""

import io
import json
import wave
from typing import Any

import pytest

from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import Source
from openannotate_server.formats.recognize import recognize
from openannotate_server.labels import Modality
from tests.formats_help import read
from tests.test_moving import everything, look, move, packed
from tests.world import World

SAID = [
    {"id": 0, "seek": 0, "start": 0.0, "end": 2.5, "text": " Hello.", "avg_logprob": -0.2},
    {"id": 1, "seek": 0, "start": 2.5, "end": 4.0, "text": " Hi there.", "avg_logprob": -0.3},
]
WHISPER = {"text": " Hello. Hi there.", "segments": SAID, "language": "en"}
RAVEN = (
    "Selection\tView\tChannel\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\t"
    "Species\n"
    "1\tWaveform 1\t1\t0.5\t1.25\t800.0\t2400.5\tRobin\n"
    "1\tSpectrogram 1\t1\t0.5\t1.25\t800.0\t2400.5\tRobin\n"
)
KINETICS = "label,youtube_id,time_start,time_end,split\nriding a bike,-a1B2c3D4e5,10,20,train\n"
AUDIOSET = (
    "# Segments csv created Sun Mar  5 10:54:31 2017\n"
    "# num_ytids=2, num_segs=2, num_unique_labels=527, num_positive_labels=3\n"
    "# YTID, start_seconds, end_seconds, positive_labels\n"
    '-0RWZT-miFs, 420.000, 430.000, "/m/03v3yw,/m/0k4j"\n'
    "--aE2O5G5WE, 0.000, 10.000, /m/09x0r\n"
)
COMMON_VOICE = (
    "client_id\tpath\tsentence_id\tsentence\tup_votes\tdown_votes\tage\n"
    'ab1\tcommon_voice_en_1.mp3\ts1\t"Come in," she said.\t2\t0\ttwenties\n'
    'ab2\tcommon_voice_en_2.mp3\ts2\t"She said ""no"""\t2\t0\t\n'
)
LJ_SPEECH = (
    "LJ001-0001|It was printed in 1455|It was printed in fourteen fifty-five\n"
    'LJ001-0002|the "raison d\'être" of it|the "raison d\'être" of it\n'
)
ELAN = """<?xml version="1.0" encoding="UTF-8"?>
<ANNOTATION_DOCUMENT AUTHOR="" DATE="2026-01-01T00:00:00+01:00" FORMAT="3.0" VERSION="3.0">
  <HEADER MEDIA_FILE="" TIME_UNITS="milliseconds">
    <MEDIA_DESCRIPTOR MEDIA_URL="file:///C:/work/talk%201.mp4" MIME_TYPE="video/mp4"/>
    <MEDIA_DESCRIPTOR MEDIA_URL="file:///C:/work/talk%201.wav" MIME_TYPE="audio/x-wav"
      RELATIVE_MEDIA_URL="../wavs/talk%201.wav"/>
  </HEADER>
  <TIME_ORDER>
    <TIME_SLOT TIME_SLOT_ID="ts1" TIME_VALUE="1000"/>
    <TIME_SLOT TIME_SLOT_ID="ts2"/>
    <TIME_SLOT TIME_SLOT_ID="ts3" TIME_VALUE="3000"/>
    <TIME_SLOT TIME_SLOT_ID="ts4"/>
  </TIME_ORDER>
  <TIER LINGUISTIC_TYPE_REF="translation" PARENT_REF="Ann" TIER_ID="Ann English">
    <ANNOTATION><REF_ANNOTATION ANNOTATION_ID="a5" ANNOTATION_REF="a1">
      <ANNOTATION_VALUE>Good day</ANNOTATION_VALUE></REF_ANNOTATION></ANNOTATION>
  </TIER>
  <TIER LINGUISTIC_TYPE_REF="default-lt" TIER_ID="Ann">
    <ANNOTATION><ALIGNABLE_ANNOTATION ANNOTATION_ID="a1" TIME_SLOT_REF1="ts1" TIME_SLOT_REF2="ts3">
      <ANNOTATION_VALUE>Guten Tag</ANNOTATION_VALUE></ALIGNABLE_ANNOTATION></ANNOTATION>
    <ANNOTATION><ALIGNABLE_ANNOTATION ANNOTATION_ID="a2" TIME_SLOT_REF1="ts3" TIME_SLOT_REF2="ts4">
      <ANNOTATION_VALUE>lost</ANNOTATION_VALUE></ALIGNABLE_ANNOTATION></ANNOTATION>
  </TIER>
  <TIER LINGUISTIC_TYPE_REF="words" PARENT_REF="Ann" TIER_ID="words" PARTICIPANT="Bo">
    <ANNOTATION><ALIGNABLE_ANNOTATION ANNOTATION_ID="a3" TIME_SLOT_REF1="ts1" TIME_SLOT_REF2="ts2">
      <ANNOTATION_VALUE>Guten</ANNOTATION_VALUE></ALIGNABLE_ANNOTATION></ANNOTATION>
    <ANNOTATION><ALIGNABLE_ANNOTATION ANNOTATION_ID="a4" TIME_SLOT_REF1="ts2" TIME_SLOT_REF2="ts3">
      <ANNOTATION_VALUE></ANNOTATION_VALUE></ALIGNABLE_ANNOTATION></ANNOTATION>
  </TIER>
</ANNOTATION_DOCUMENT>
"""


def segments(item: Any) -> list[tuple]:
    """Return class, start, end and text of each label."""
    return [(s.class_name, *(s.data.get(k) for k in ("start_ms", "end_ms", "text"))) for s in item]


def test_whisper_and_whisperx_become_suggestions():
    """Given a file for each recording, segments have the text and, where it is known, who speaks.

    Words keep their times, also one that WhisperX has none for. What a silent recording has and
    other files are no segments, and are counted.
    """
    word = {"word": "Hello", "start": 0.1, "end": 0.7, "score": 0.8, "speaker": "SPEAKER_01"}
    words = [word, {"word": "2."}]
    spoken = [
        {"start": 0.031, "end": 1.0, "text": " Hello 2.", "words": words, "speaker": "SPEAKER_01"},
        {"start": 1.0, "end": 2.0, "text": " Yes.", "words": []},
        {"start": 2.0, "end": 3.0, "text": " "},
    ]
    files = {
        "calls/a.json": WHISPER,
        "calls/b.json": {"segments": spoken, "word_segments": [word], "language": "de"},
        "calls/c.json": {"text": "", "segments": [], "language": "en"},
        "calls/settings.json": {"model": "large"},
    }
    [a, b, c], warnings = read("whisper", packed(files), "calls.zip")
    assert (a.key, a.is_suggested, a.metadata) == ("calls/a", True, {"language": "en"})
    assert segments(a.labels) == [
        ("speech", 0, 2500, "Hello."),
        ("speech", 2500, 4000, "Hi there."),
    ]
    assert segments(b.labels) == [
        ("SPEAKER_01", 31, 1000, "Hello 2."),
        ("speech", 1000, 2000, "Yes."),
    ]
    assert b.labels[0].data["words"] == [
        {"start_ms": 100, "end_ms": 700, "text": "Hello", "confidence": 0.8},
        {"start_ms": 700, "end_ms": 1000, "text": "2."},
    ]
    assert (c.key, c.labels) == ("calls/c", [])
    assert warnings == {
        "Left out {n segments} without words": 1,
        "Left out {n files} that are not transcripts": 1,
    }
    broken = {**WHISPER, "segments": [{"text": "x", "start": None, "end": 1}]}
    with pytest.raises(ValueError, match="segment 1 has no start and end in seconds"):
        read("whisper", json.dumps(broken), "a.json")


def heard(*words: tuple, **more: Any) -> list[dict]:
    """Return words as Amazon Transcribe writes them. Punctuation has no times."""
    return [
        {"type": "pronunciation" if times else "punctuation"}
        | {"alternatives": [{"confidence": "0.9", "content": content}]}
        | dict(zip(("start_time", "end_time"), times, strict=False))
        | more
        for content, *times in words
    ]


WHISPER_CPP = {
    "systeminfo": "NEON = 1",
    "model": {"type": "base", "multilingual": True},
    "params": {"model": "models/ggml-base.bin", "language": "en", "translate": False},
    "result": {"language": "en"},
    "transcription": [
        {
            "timestamps": {"from": "00:00:00,000", "to": "00:00:02,500"},
            "offsets": {"from": 0, "to": 2500},
            "text": " Hello.",
            "speaker": "0",
        },
        {
            "timestamps": {"from": "00:00:02,500", "to": "00:00:04,000"},
            "offsets": {"from": 2500, "to": 4000},
            "text": " Hi there.",
            "speaker": "?",
        },
    ],
}
PIPELINE = {
    "text": " Hello. Hi there.",
    "chunks": [
        {"timestamp": [0.0, 2.5], "text": " Hello."},
        {"timestamp": [2.5, None], "text": " Hi there."},
    ],
}
TRANSCRIBE = {
    "jobName": "my-first-transcription-job",
    "accountId": "111122223333",
    "results": {
        "transcripts": [{"transcript": "Hello. Hi there."}],
        "speaker_labels": {"channel_label": "ch_0", "speakers": 2, "segments": []},
        "items": heard(("Hello", "0.0", "2.5"), (".",), speaker_label="spk_0"),
        "audio_segments": [
            {"id": 0, "transcript": "Hello.", "start_time": "0.0", "end_time": "2.5"}
            | {"speaker_label": "spk_0", "items": [0, 1]},
            {"id": 1, "transcript": "Hi there.", "start_time": "2.5", "end_time": "4.0"}
            | {"speaker_label": "spk_1", "items": [2, 3, 4]},
        ],
    },
    "status": "COMPLETED",
}
DEEPGRAM_WORDS = [
    {"word": "hello", "start": 0.0, "end": 2.5, "confidence": 0.9, "punctuated_word": "Hello."},
    {"word": "hi", "start": 2.5, "end": 3.0, "confidence": 0.9, "punctuated_word": "Hi"},
    {"word": "there", "start": 3.0, "end": 4.0, "confidence": 0.9, "punctuated_word": "there."},
]
DEEPGRAM = {
    "metadata": {"request_id": "ec11ce4b", "duration": 4.0, "channels": 1},
    "results": {
        "channels": [{"alternatives": [{"transcript": "Hello.", "words": DEEPGRAM_WORDS}]}],
        "utterances": [
            {"start": 0.0, "end": 2.5, "confidence": 0.88, "channel": 0, "transcript": "Hello."}
            | {"words": [], "speaker": 0, "id": "1"},
            {"start": 2.5, "end": 4.0, "confidence": 0.8, "channel": 0, "transcript": "Hi there."}
            | {"words": [], "speaker": 1, "id": "2"},
        ],
    },
}
ASSEMBLY = {
    "language_code": "en_us",
    "status": "completed",
    "text": "Hello. Hi there.",
    "words": [{"text": "Hello.", "start": 0, "end": 2500, "confidence": 0.99, "speaker": "A"}],
    "utterances": [
        {"speaker": "A", "text": "Hello.", "start": 0, "end": 2500, "confidence": 0.97},
        {"speaker": "B", "text": "Hi there.", "start": 2500, "end": 4000, "confidence": 0.9},
    ],
}


@pytest.mark.parametrize(
    ("content", "speakers", "last", "sure"),
    [
        (WHISPER_CPP, ("Speaker 0", "speech"), 4000, None),
        (PIPELINE, ("speech", "speech"), 3500, None),
        (TRANSCRIBE, ("spk_0", "spk_1"), 4000, None),
        (DEEPGRAM, ("Speaker 0", "Speaker 1"), 4000, 0.88),
        (ASSEMBLY, ("Speaker A", "Speaker B"), 4000, 0.97),
    ],
)
def test_transcripts_of_other_programs_are_like_those_of_whisper(content, speakers, last, sure):
    """Given the same two sentences from each, they are suggestions with who speaks.

    A pipeline does not say where the last one ends when the recording was cut off.
    """
    source = Source(io.BytesIO(json.dumps(content).encode()), "call-1.wav.json")
    assert recognize(source).id == "whisper"
    [item], warnings = read("whisper", json.dumps(content), "call-1.wav.json")
    assert (item.key, item.is_suggested) == ("call-1.wav", True)
    assert segments(item.labels) == [
        (speakers[0], 0, 2500, "Hello."),
        (speakers[1], 2500, last, "Hi there."),
    ]
    assert item.labels[0].confidence == sure
    guessed = "Guessed the end of {n segments}, because the file does not say it"
    assert (guessed in warnings) == (last == 3500)


def words_of(texts: str, spaces: bool = True) -> dict:
    """Return what a pipeline gives for words of half a second, with a pause where "_" is."""
    words = [(n / 2, t) for n, t in enumerate(texts.split()) if t != "_"]
    chunks = [{"text": f" {t}" if spaces else t, "timestamp": [at, at + 0.4]} for at, t in words]
    return {"text": " " + " ".join(t for _, t in words), "chunks": chunks}


def test_words_become_sentences():
    """Given only words with times, punctuation and another speaker end a sentence of them.

    Without any punctuation a pause does. Two channels are read one after the other.
    """
    anna = heard(("Hello", "0.0", "0.4"), (",",), ("Bo", "0.5", "0.9"), (".",), ("Yes", "1", "1.4"))
    old = [{"start_time": t, "speaker_label": who} for t, who in (("0.0", "a"), ("0.5", "a"))]
    old.append({"start_time": "1", "speaker_label": "b"})
    labels = {"speakers": 2, "segments": [{"items": old}]}
    both = [
        *heard(("Hello", "0.0", "0.4"), channel_label="ch_0"),
        *heard(("Hi", "0.2", "0.6"), channel_label="ch_1"),
        *heard(("Bo", "0.5", "0.9"), channel_label="ch_0"),
    ]

    def transcribe(items: list, **more: Any) -> dict:
        return {"results": {"transcripts": [], "items": items, **more}}

    halves = [
        {"alternatives": [{"transcript": "", "words": [w | {"speaker": 0} for w in some]}]}
        for some in (DEEPGRAM_WORDS[:1], DEEPGRAM_WORDS[1:])
    ]
    in_ms = [
        {"text": w["punctuated_word"], "start": w["start"] * 1000, "end": w["end"] * 1000}
        | {"confidence": 0.9, "speaker": None}
        for w in DEEPGRAM_WORDS
    ]
    for content, wanted in (
        (transcribe(anna, speaker_labels=labels), ["a: Hello, Bo.", "b: Yes"]),
        (transcribe(both), ["ch_0: Hello Bo", "ch_1: Hi"]),
        (
            {"results": {"channels": halves}},
            ["Channel 0, Speaker 0: Hello.", "Channel 1, Speaker 0: Hi there."],
        ),
        ({"utterances": None, "words": in_ms}, ["speech: Hello.", "speech: Hi there."]),
        (words_of("It rains. We go home."), ["speech: It rains.", "speech: We go home."]),
        (words_of("IT RAINS _ _ WE GO", spaces=False), ["speech: IT RAINS", "speech: WE GO"]),
    ):
        [item], warnings = read("whisper", json.dumps(content), "a.json")
        assert [f"{s.class_name}: {s.data['text']}" for s in item.labels] == wanted
        assert all(s.data["words"] for s in item.labels)
        assert warnings == {}


def test_only_transcripts_are_taken_for_them():
    """Given chats, texts with places and parts of a letter, the first two are for others."""
    others = (
        {"utterances": [{"speaker": "A", "text": "Hello."}]},
        {"text": "Hi", "words": [{"text": "Hi", "start": 0, "end": 2}]},
        {"text": "Hi", "chunks": [{"text": "Hi", "page": 1}]},
        {"results": [{"id": 1}]},
    )
    for content in others:
        with pytest.raises(ValueError, match="there is no transcript in it"):
            read("whisper", json.dumps(content), "a.json")
    broken = {"results": {"transcripts": [], "items": [{"type": "pronunciation"}]}}
    with pytest.raises(ValueError, match=r"a\.json is a transcript, but a part of it has no text"):
        read("whisper", json.dumps(broken), "a.json")
    full = json.dumps(WHISPER_CPP).encode().replace(b'"0"', b'"0", "tokens": [{"text": "\xe4"}]')
    [item], _ = read("whisper", full, "a.json")
    assert len(item.labels) == 2


def test_the_table_of_whisper_counts_milliseconds():
    """Given the .tsv that Whisper writes, times are not taken for seconds."""
    [item], _ = read("sound_events", "start\tend\ttext\n0\t2500\tHello.\n", "a.tsv")
    assert (item.key, segments(item.labels)) == ("a", [("speech", 0, 2500, "Hello.")])


@pytest.mark.parametrize(
    ("content", "wanted"),
    [
        ("file,start_time,end_time,label\na.wav,0.5,1.25,dog\n", ("dog", 500, 1250, None)),
        ("Filename;Begin;Duration;Class\na.wav;0,5;0,75;dog\n", ("dog", 500, 1250, None)),
        ("audio\tonset\toffset\tevent\na.wav\t.5\t1.25\tdog\n", ("dog", 500, 1250, None)),
        ("path,start,end,speaker,text\na.wav,0.5,1.25,Ann,Hi\n", ("Ann", 500, 1250, "Hi")),
    ],
)
def test_tables_of_moments_are_read_by_the_names_of_their_columns(content, wanted):
    """Given the usual names, commas, tabs or semicolons, the moment is at its place."""
    [item], warnings = read("sound_events", content, "events.csv")
    assert (item.key, segments(item.labels), warnings) == ("a.wav", [wanted], {})
    with pytest.raises(ValueError, match="line 3 is not a sound with a start and an end"):
        read("sound_events", content + content.splitlines()[1].replace("5", "x"), "events.csv")


def test_tables_of_raven_keep_frequencies():
    """Given a row for each view, a selection comes once, with its frequencies as attributes.

    In a table about several files, the offset says where in its file a sound is.
    """
    [item], warnings = read("sound_events", RAVEN, "dawn.Table.1.selections.txt")
    assert (item.key, segments(item.labels)) == ("dawn", [("Robin", 500, 1250, None)])
    assert item.labels[0].attributes == {"Low Freq (Hz)": 800.0, "High Freq (Hz)": 2400.5}
    assert warnings == {
        "Took {n sounds} once that the file has several times": 1,
        "Ignored columns that are not known here: Selection, View, Channel": 1,
    }
    several = (
        "Begin Time (s)\tEnd Time (s)\tBegin File\tFile Offset (s)\n3600.5\t3602\tb.wav\t0.5\n"
    )
    [item], _ = read("sound_events", several, "all.txt")
    assert (item.key, segments(item.labels)) == ("b.wav", [("sound", 500, 2000, None)])


def test_birdnet_gives_suggestions_with_a_confidence():
    """Given its tables for one recording in two formats, each bird is there once."""
    raven = (
        "Selection\tView\tChannel\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\t"
        "Common Name\tSpecies Code\tConfidence\tBegin Path\tFile Offset (s)\n"
        "1\tSpectrogram 1\t1\t3.0\t6.0\t0\t15000\t"
        "House Finch\thoufin\t0.8412\t/data/dawn.wav\t3.0\n"
    )
    none = raven.splitlines()[0] + "\n1\tSpectrogram 1\t1\t0\t3\t0\t15000\tnocall\tnocall\t1.0\t"
    csv = (
        "Start (s),End (s),Scientific name,Common name,Confidence,File\n"
        "3.0,6.0,Haemorhous mexicanus,House Finch,0.8412,/data/dawn.wav\n"
    )
    files = {
        "dawn.BirdNET.results.csv": csv,
        "dawn.BirdNET.selection.table.txt": raven,
        "night.BirdNET.selection.table.txt": none + "/data/night.wav\t0\n",
        "BirdNET_analysis_params.csv": "File splitting duration,Segment length\n60,3.0\n",
    }
    [dawn, night], warnings = read("sound_events", packed(files), "birds.zip")
    assert (dawn.key, dawn.is_suggested) == ("/data/dawn.wav", True)
    assert segments(dawn.labels) == [("House Finch", 3000, 6000, None)]
    assert dawn.labels[0].confidence == 0.8412
    assert (night.key, night.labels) == ("/data/night.wav", [])
    assert warnings["Took {n sounds} once that the file has several times"] == 1
    kaleidoscope = (
        "INDIR,FOLDER,IN FILE,OFFSET,DURATION,scientific_name,common_name,confidence\n"
        "/data,north,dawn.wav,3.0,3.0,Haemorhous mexicanus,House Finch,0.8412\n"
    )
    [item], _ = read("sound_events", kaleidoscope, "dawn.BirdNET.results.kaleidoscope.csv")
    assert (item.key, segments(item.labels)) == ("north/dawn.wav", segments(dawn.labels))


def test_audioset_and_kinetics_are_read():
    """Given their tables, several classes of a part are separate, with the names AudioSet lists."""
    names = 'index,mid,display_name\n0,/m/09x0r,"Speech"\n300,/m/03v3yw,"Keys jangling"\n'
    files = {"eval_segments.csv": AUDIOSET, "class_labels_indices.csv": names}
    [keys, talk], warnings = read("sound_events", packed(files), "audioset.zip")
    assert keys.key == "-0RWZT-miFs"
    assert segments(keys.labels) == [
        ("Keys jangling", 420_000, 430_000, None),
        ("/m/0k4j", 420_000, 430_000, None),
    ]
    assert [s.class_name for s in talk.labels] == ["Speech"]
    assert [m for m in warnings if "class_labels_indices.csv" in m]
    [ride], _ = read("sound_events", KINETICS, "train.csv")
    assert (ride.key, segments(ride.labels)) == (
        "-a1B2c3D4e5",
        [("riding a bike", 10_000, 20_000, None)],
    )


def test_transcripts_in_tables_answer_a_question():
    """Given Common Voice, LJ Speech and a table of somebody, each recording has its transcript.

    What else a table says goes with new recordings, and a clip that is in two tables comes once.
    """
    files = {
        "en/reported.tsv": "sentence_id\tsentence\tlocale\ns1\tCome in\ten\n",
        "en/train.tsv": COMMON_VOICE,
        "en/validated.tsv": COMMON_VOICE.replace("Come in", "Come on"),
    }
    [one, two], warnings = read("transcripts", packed(files), "cv.zip")
    assert (one.key, one.labels[0].class_name) == ("common_voice_en_1.mp3", "transcript")
    texts = [item.labels[0].data["value"] for item in (one, two)]
    assert texts == ['"Come in," she said.', 'She said "no"']
    assert one.metadata["age"] == "twenties" and "age" not in two.metadata
    assert warnings["Left out {n transcripts} of recordings that have another one"] == 1
    table = 'file_name,transcription\nclips/a.wav,"Yes, please"\nclips/b.wav,\n'
    [a, b], warnings = read("transcripts", table, "metadata.csv")
    assert (a.key, a.labels[0].data, b.labels) == ("clips/a.wav", {"value": "Yes, please"}, [])
    assert warnings == {"Left out {n recordings} without a transcript": 1}
    source = Source(io.BytesIO(LJ_SPEECH.encode()), "metadata.csv")
    source.modality = Modality.AUDIO  # its names do not say it
    first, second = FORMATS["transcripts"].reader(source)
    assert (first.key, first.labels[0].data["value"]) == ("LJ001-0001", "It was printed in 1455")
    assert list(first.metadata.values()) == ["It was printed in fourteen fifty-five"]
    assert second.labels[0].data["value"] == 'the "raison d\'être" of it'


def test_elan_tiers_become_classes():
    """Given tiers with and without times of their own, all are where ELAN shows them.

    The recording is the one of the wanted kind, seen from the file.
    """
    items, warnings = read("elan", packed({"eaf/one.eaf": ELAN}), "eaf.zip")
    assert items[0].key == "eaf/talk 1.mp4"
    assert segments(items[0].labels) == [
        ("Ann English", 1000, 3000, "Good day"),
        ("Ann", 1000, 3000, "Guten Tag"),
        ("words", 1000, 2000, "Guten"),
        ("words", 2000, 3000, None),
    ]
    assert warnings == {
        "Gave {n annotations} without a time an equal share, as ELAN shows it": 2,
        "Left out {n annotations} whose time is not in the file": 1,
        "Left out who speaks in {n tiers} whose name does not say it": 1,
    }
    with pytest.raises(ValueError, match=r"a\.eaf is not valid XML"):
        read("elan", ELAN[:300], "a.eaf")
    with pytest.raises(ValueError, match="Only milliseconds"):
        read("elan", ELAN.replace('UNITS="milliseconds', 'UNITS="PAL-frames'), "a.eaf")


@pytest.mark.parametrize(
    ("name", "content", "wanted"),
    [
        ("a.json", json.dumps(WHISPER), "whisper"),
        ("a.tsv", "start\tend\ttext\n0\t2500\tHello.\n", "sound_events"),
        ("dawn.Table.1.selections.txt", RAVEN, "sound_events"),
        ("train.csv", KINETICS, "sound_events"),
        ("eval_segments.csv", AUDIOSET, "sound_events"),
        ("train.tsv", COMMON_VOICE, "transcripts"),
        ("metadata.csv", LJ_SPEECH, "transcripts"),
        ("a.eaf", ELAN, "elan"),
    ],
)
def test_nobody_has_to_say_what_these_files_are(name, content, wanted):
    """Given each file for a project with sound, its format is found."""
    source = Source(io.BytesIO(content.encode()), name)
    source.modality = Modality.AUDIO
    assert recognize(source, [Modality.AUDIO]).id == wanted


@pytest.mark.parametrize(
    ("name", "content"),
    [
        ("texts.csv", "file,text\nletter 1,Dear Ann\n"),
        ("scans.csv", "file_name,text\npage.png,Dear Ann\n"),
        ("list.txt", "id|text\n1|Dear Ann\n"),
    ],
)
def test_other_tables_are_not_taken_for_transcripts(name, content):
    """Given tables that may be about texts or pictures, they are left to others."""
    for format_id in ("transcripts", "sound_events"):
        with pytest.raises(ValueError):
            read(format_id, content, name)
    walk = "item,class,start,end\nwalk.csv,Walking,1,2\n"
    assert recognize(Source(io.BytesIO(walk.encode()), "events.csv")).id == "events"


def sound(seconds: int) -> bytes:
    """Return a silent recording."""
    out = io.BytesIO()
    with wave.open(out, "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(8000)
        file.writeframes(bytes(16_000 * seconds))
    return out.getvalue()


async def test_a_folder_with_recordings_becomes_a_project(world: World):
    """Given transcripts of a model they are suggestions, and what people wrote is finished.

    LJ Speech does not say what its names are, but the recordings beside it do. A moment after the
    end of a recording, as with clips that were cut out of it, is counted.
    """
    owner = await world.person("owner")
    found = await look(world, owner, {"a.json": WHISPER, "a.wav": sound(5)})
    assert (found["format"], found["suggested"], found["labels"]) == ("whisper", 1, 2)
    moved = await move(world, owner, {"a.json": WHISPER, "a.wav": sound(5)})
    record = (await everything(world, owner, moved))["a.wav"]
    assert [x["data"]["text"] for x in record["labels"]] == ["Hello.", "Hi there."]
    assert record["item"]["metadata"] == {"language": "en"} and not record["completed_at"]

    files = {"set/metadata.csv": LJ_SPEECH, "set/wavs/LJ001-0001.wav": sound(1)}
    found = await look(world, owner, files)
    assert (found["format"], found["finished"], found["missing"]) == ("transcripts", 1, 1)
    assert [(q["title"], q["type"]) for q in found["label_schema"]["questions"]] == [
        ("Transcript", "text")
    ]
    table = "file,start,end,label\n/home/ann/a.wav,1,2,dog\n/home/ann/a.wav,420,430,car\n"
    moved = await move(world, owner, {"events.csv": table, "wavs/a.wav": sound(5)})
    assert (
        "Left out 1 label: they start after the recording ends, for example wavs/a.wav"
        in (moved["problems"])
    )
    assert len((await everything(world, owner, moved))["wavs/a.wav"]["labels"]) == 1
