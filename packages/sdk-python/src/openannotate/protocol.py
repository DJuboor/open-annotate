"""How OpenAnnotate talks to a model server.

Any program that answers the first two requests can suggest labels. services/ml is one of them.

    GET  /capabilities                    -> Capabilities
    POST /predict       PredictRequest    -> PredictResponse
    POST /embed         EmbedRequest      -> EmbedResponse
    POST /learn         LearnRequest      -> any JSON, when Capabilities.learns is true
    POST /reply         ReplyRequest      -> ReplyPiece on each line, when it can do "reply"

A server that can "reply" writes the next message of a conversation, for people who talk with it
while they label. It sends the message in pieces as it writes them, each as JSON on a line of its
own, and says in the last one that it is done.

A server whose Capabilities.trains is true also makes models from labels. Each of them is one more
capability, with an id and its own classes.

    POST   /train                  TrainRequest  -> Training
    GET    /train/{id}                           -> Training
    POST   /train/{id}/stop                      -> Training, which ends with the best so far
    GET    /models/{id}/file                     -> a ZIP file to run the model elsewhere
    POST   /models/{id}/find       a picture     -> Findings, the picture being the whole body
    DELETE /models/{id}

A server whose capability to "segment" a "volume" says sessions outlines things in medical images
in all slices at once. It keeps one scan open for a person, who points at a thing and then at
what is wrong with the outline. It forgets a session that nobody used for a while, and then
answers 404.

    POST   /sessions              SessionRequest -> Session
    POST   /sessions/{id}/marks   Mark           -> Outlined
    POST   /sessions/{id}/undo                   -> Outlined, without the last mark
    POST   /sessions/{id}/clear                  -> Outlined, for the next thing in the same scan
    DELETE /sessions/{id}

When the connection has a key, it is sent as "Authorization: Bearer <key>". Errors are any
status of 400 and above with {"detail": "..."}, which is shown to the person who asked.

In a run over a project nobody clicks, so it asks only for what needs no prompt: detect, classify,
transcribe, ocr and layout. In a video it asks detect about one frame after the other
(prompt.frame), and OpenAnnotate links what was found into tracks.

Pages are read in two steps. layout finds their blocks, such as headings, paragraphs and tables,
and returns relations between them: which is read after which. OpenAnnotate turns the classes of
the model, which are those of its Capability, into the ones of the project. Blocks that have no
"text" among their attributes yet are then asked about with read, a page at a time, in
prompt.blocks. The answer has a label for each block that holds text, with the id of the block. For
a table that is asked for as a label of the kind "table", it is such a label in the same box, with
the lines between its rows and columns and with what is in each cell.

This file needs only pydantic, so model servers copy it. services/ml/tests checks that its copy
is the same.
"""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

ModelTask = Literal[
    "detect",
    "segment",
    "track",
    "classify",
    "transcribe",
    "ocr",
    "layout",
    "read",
    "embed",
    "chat",
    "reply",
]
EMBEDDING_SIZE = 768
SENTENCE_WORDS = 3  # so many words or more are read as a sentence, see Capability.sentences


class Capability(BaseModel):
    """One thing a model server can do."""

    task: ModelTask
    modalities: list[str]
    kinds: list[str] = Field([], description="Kinds of labels it returns")
    interactive: bool = Field(False, description="Fast enough to answer while somebody labels")
    by_example: bool = Field(False, description="detect also takes prompt.examples")
    sentences: str | None = Field(
        None,
        description="detect: the model that gets names of SENTENCE_WORDS words or more, such as "
        '"the person holding an umbrella", when the server has one that reads them as sentences',
    )
    model: str
    license: str | None = None
    id: str | None = Field(None, description="Of a model that was trained here, to ask for it")
    classes: list["ClassHint"] = Field([], description="All it knows; empty when it knows any")
    at_once: int | None = Field(
        None,
        ge=1,
        le=64,
        description="How many requests of a run it wants at the same time. null leaves it open: "
        "then it gets 8, and 2 when they are about recordings or documents",
    )
    sessions: bool = Field(False, description="It takes POST /sessions, see above")


class Capabilities(BaseModel):
    """Everything a model server can do."""

    protocol: Literal[1] = 1
    capabilities: list[Capability]
    learns: bool = Field(False, description="It takes POST /learn, and is better after that")
    trains: bool = Field(False, description="It takes POST /train, and makes models from labels")


class ItemRef(BaseModel):
    """The item to look at. url works without signing in, for a limited time.

    id stays the same for the same file, so results that take long, such as the embedding of an
    image, can be cached by it.
    """

    id: str
    modality: str
    media_type: str
    url: str | None = None
    content: dict[str, Any] | None = None
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    frame_count: int | None = None
    duration_ms: int | None = None


class Example(BaseModel):
    """A box around a thing, in pixels of the original image, turned by r degrees."""

    x: float
    y: float
    w: float = Field(gt=0)
    h: float = Field(gt=0)
    r: float | None = None


class TextBlock(BaseModel):
    """A block of a page to read, in points."""

    id: str = Field(max_length=64)
    x: float
    y: float
    w: float = Field(gt=0)
    h: float = Field(gt=0)
    page: int = Field(ge=0)
    holds: Literal["text", "table", "formula"] = Field(
        "text", description="A table is returned as HTML and a formula as LaTeX"
    )
    kind: Literal["bbox", "table"] = Field(
        "bbox", description="table: return its rows, columns and cells as a label of this kind"
    )


class Prompt(BaseModel):
    """A hint from the editor, in pixels of the original image."""

    points: list[tuple[float, float, Literal[0, 1]]] = Field([], description="x, y, 1 = include")
    box: tuple[float, float, float, float] | None = Field(None, description="x, y, w, h")
    examples: list[Example] = Field(
        [],
        max_length=20,
        description="Find everything that looks like these. A confidence of 0.5 then means just "
        "sure enough to be shown first. What is less sure is shown when somebody asks for more",
    )
    text: str | None = Field(None, max_length=2000)
    frame: int | None = None
    page: int | None = None
    words: bool = Field(False, description="ocr: each word by itself, instead of whole lines")
    blocks: list[TextBlock] = Field([], max_length=500, description="read: what to read")
    start_ms: int | None = None
    end_ms: int | None = None
    track_to: int | None = Field(None, description="Follow the object up to this frame")


class ClassHint(BaseModel):
    """A class or question to look for."""

    id: str
    name: str
    description: str | None = None
    kinds: list[str] = []
    options: list[str] = Field([], description="Ids to choose from, for questions")


class PredictRequest(BaseModel):
    """What to find in an item."""

    task: ModelTask
    item: ItemRef
    prompt: Prompt = Prompt()
    classes: list[ClassHint] = []
    min_confidence: float = Field(0.3, ge=0, le=1)
    model: str | None = Field(None, description="The id of a capability, when it has one")
    is_run: bool = Field(
        False, description="Part of a run over many items, so whoever clicks meanwhile goes first"
    )


class PredictedLabel(BaseModel):
    """A label. data is the payload of its kind in the label contract."""

    id: str | None = Field(None, description="Chosen by the model, for relations to name it")
    class_id: str = Field(
        description="One of the ids asked for. Empty when none were given, or for speech when "
        "nobody knows who of them speaks. data.voice then is the same for all that one person says"
    )
    kind: str
    data: dict[str, Any]
    attributes: dict[str, Any] = {}
    confidence: float | None = Field(None, ge=0, le=1)
    model: str | None = Field(
        None, description="Which model found it, when it is not the one of the capability"
    )


class PredictedRelation(BaseModel):
    """What one label has to do with another. Both are named by their ids in the same answer."""

    means: Literal["order", "same", "describes"] = Field(
        description="order: the target is read right after the source. same: both are one thing, "
        "such as a paragraph that goes on over the page. describes: the source is the caption of "
        "the target"
    )
    source: str
    target: str


class PredictResponse(BaseModel):
    """What the model found. text is its answer in words, such as a transcript."""

    labels: list[PredictedLabel] = []
    relations: list[PredictedRelation] = []
    text: str | None = None


class ReplyRequest(BaseModel):
    """A conversation to go on with."""

    messages: list[dict[str, Any]] = Field(
        description="In the OpenAI shape: role is system, user or assistant, and content is text"
    )
    temperature: float | None = Field(None, description="null leaves it to the model")
    max_tokens: int | None = Field(None, description="About how long the answer may be")


class ReplyPiece(BaseModel):
    """What the model has written since the last piece."""

    text: str = ""
    done: bool = Field(False, description="Nothing follows. Without it, the answer broke off")
    detail: str | None = Field(None, description="Why it stops here without being done")


class Example(BaseModel):
    """An item with its final labels."""

    item: ItemRef
    labels: list[PredictedLabel]


class LearnRequest(BaseModel):
    """Items that people finished since the last time, with what they decided.

    They come a few at a time, the oldest first. Some can come twice: when somebody changed
    their labels, and when the server did not answer.
    """

    classes: list[ClassHint] = []
    examples: list[Example]


class TrainExample(Example):
    """A picture with everything that people marked in it, also when that is nothing."""

    checking: bool = Field(False, description="Not to learn from, but to see how good it is")
    crowds: list[PredictedLabel] = Field([], description="Many objects that nobody separated")
    unsure: list[str] = Field([], description="Classes of which more can be there than marked")


class TrainRequest(BaseModel):
    """A model to make. Asking again with the same id changes nothing."""

    id: str = Field(pattern=r"^[a-zA-Z0-9-]{1,64}$", description="Chosen by whoever asks")
    name: str
    classes: list[ClassHint] = Field(min_length=1)
    examples: list[TrainExample]
    outlines: bool = Field(False, description="Also draw the outline of each object")


class LearnedClass(BaseModel):
    """How good a model is at one class. null where nothing was there to find, or found."""

    class_id: str
    objects: int = Field(description="In the pictures for checking")
    found: float | None = Field(description="Share of them that it finds")
    right: float | None = Field(description="Share of what it finds that is right")
    ap50: float | None
    ap: float | None


class Score(BaseModel):
    """How good a model is, on pictures it did not learn from, by the rules of COCO."""

    found: float
    right: float | None
    min_confidence: float = Field(description="Where found and right are best together")
    ap50: float
    ap: float
    classes: list[LearnedClass]


class TrainingRound(BaseModel):
    """How good it was after it had seen so many pictures."""

    pictures: int
    ap50: float


class Training(BaseModel):
    """A model that is made, or was."""

    id: str
    state: Literal["waiting", "fetching", "training", "packing", "done", "failed"]
    progress: float = Field(0, ge=0, le=1)
    seconds_left: float | None = None
    rounds: list[TrainingRound] = []
    score: Score | None = Field(None, description="Of the best state so far")
    problem: str | None = Field(None, description="Why it failed")
    skipped: int = Field(0, description="Pictures that could not be read")
    seconds: float = Field(0, description="How long it learned")
    device: str | None = Field(None, description="What it ran on: cpu, cuda or mps")
    base: str | None = Field(None, description="The model it started from")


class Finding(BaseModel):
    """An object in a picture. Coordinates are pixels."""

    model_config = ConfigDict(populate_by_name=True)

    name: str = Field(alias="class")
    confidence: float
    box: tuple[float, float, float, float] = Field(description="x, y, width, height")
    outline: list[list[tuple[float, float]]] | None = None


class Findings(BaseModel):
    """All objects in a picture, the surest first."""

    width: int
    height: int
    objects: list[Finding]


class EmbedRequest(BaseModel):
    """Things to compare by meaning: links to images, and texts."""

    images: list[str] = Field([], max_length=64)
    texts: list[str] = Field([], max_length=64)


class EmbedResponse(BaseModel):
    """Unit vectors of EMBEDDING_SIZE numbers, in the order asked. null when a file failed."""

    model: str
    images: list[list[float] | None] = []
    texts: list[list[float]] = []


class SessionRequest(BaseModel):
    """A scan to keep open. The answer comes once the model is ready for the first mark."""

    item: ItemRef


class Session(BaseModel):
    """A scan that is open."""

    id: str = Field(pattern=r"^[a-zA-Z0-9_-]{16,128}$", description="Nobody can guess it")


class Mark(BaseModel):
    """What somebody pointed at in a scan.

    A place is a column, a row and the number of a slice. Columns and rows count pixels of the
    original image from its corner, as in labels, so 0.5 is the middle of the first one. All places
    of a mark lie in one slice, one column or one row, as somebody sees them on a screen.
    """

    kind: Literal["point", "box", "stroke", "lasso"]
    places: list[tuple[float, float, int]] = Field(
        min_length=1,
        max_length=5000,
        description="One for a point, two opposite corners of a box, and the line of a stroke or "
        "around what a lasso holds",
    )
    inside: bool = Field(True, description="It belongs to the thing. Otherwise it does not")


class OutlinedSlice(BaseModel):
    """What belongs to the thing on one slice."""

    slice: int
    mask: dict[str, Any] | None = Field(description="As in labels. null when nothing does")


class Outlined(BaseModel):
    """The slices that a mark changed."""

    slices: list[OutlinedSlice]
