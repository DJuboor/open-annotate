"""What makes items alike: the ways to compare them, and the models inside this server that do it.

Two recordings can be alike because the same person speaks, because the same is said, or because
they sound alike. Each of these is a way to compare. It has vectors of its own (ItemEmbedding) and
a map of its own (DatasetMap), and only vectors of the same way are ever compared.

    look     What it looks like. Several pictures stand for a video, a scan, a point cloud and a
             very large picture, see views.py. Made by CLIP, see embedder.py.
    words    What is written in it, or said. Texts, chats and PDFs bring their words. Those of
             recordings are written down first, see speech.py. Made by MiniLM, see embedder.py.
    voice    Who speaks, whatever is said and in whatever language. See voice.py.
    sound    What it sounds like: speech, rain, an engine, a kind of music. See sound.py.
    shape    How the curves of a time series run. Computed without a model, see shape.py.

A connected model server that looks at pictures or reads texts takes the place of CLIP or MiniLM.
Everything runs on the processor, without internet. reading.py is where an item becomes a vector.
"""

from collections.abc import Iterable
from enum import StrEnum

from openannotate_server.labels import Modality


class Way(StrEnum):
    """A way to compare items."""

    LOOK = "look"
    WORDS = "words"
    VOICE = "voice"
    SOUND = "sound"
    SHAPE = "shape"


# What they are called, as in "groups by voice".
NAMES = {
    Way.LOOK: "looks",
    Way.WORDS: "words",
    Way.VOICE: "voice",
    Way.SOUND: "sound",
    Way.SHAPE: "curves",
}
# What says most about each kind of item comes first.
WAYS: dict[Modality, tuple[Way, ...]] = {
    Modality.IMAGE: (Way.LOOK,),
    Modality.TEXT: (Way.WORDS,),
    Modality.CHAT: (Way.WORDS,),
    Modality.DOCUMENT: (Way.WORDS, Way.LOOK),
    Modality.VIDEO: (Way.LOOK, Way.WORDS, Way.VOICE, Way.SOUND),
    Modality.AUDIO: (Way.VOICE, Way.WORDS, Way.SOUND),
    Modality.SERIES: (Way.SHAPE,),
    Modality.VOLUME: (Way.LOOK,),
    Modality.POINTCLOUD: (Way.LOOK,),
}
# A description such as "a dog barking" finds what fits it. Nobody can describe a voice or a curve
# so that it is found.
DESCRIBED = (Way.LOOK, Way.WORDS, Way.SOUND)
HEARD = (Modality.AUDIO, Modality.VIDEO)


def ways_of(modalities: Iterable[str]) -> list[Way]:
    """Return the ways in which items of these kinds can be compared, what says most first."""
    return list(dict.fromkeys(way for kind in modalities for way in WAYS[Modality(kind)]))
