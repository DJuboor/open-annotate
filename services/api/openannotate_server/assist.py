"""Models that suggest labels: what they can do, asking them, and reading what they say.

Three kinds of models connect. "http" is a server that speaks protocol.py. "openai" is any
endpoint with the OpenAI chat API; llm.py writes the questions and reads the answers. "decision"
is a model that only weighs answers; decisions.py does the same for those. One more is always
there, without connecting anything: see finding/finder.py. Whichever it is, what comes back is
checked against the label schema of the project before anybody sees it.

suggestions.py lets a model label many tasks in the background.
"""

import asyncio
import base64
import hashlib
import io
import json
import re
import uuid
from collections import Counter
from collections.abc import AsyncGenerator, Collection, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from itertools import chain
from typing import Any
from urllib.parse import urlsplit

import httpx
import obstore
from cryptography.fernet import InvalidToken
from PIL import Image, ImageOps
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import decisions, geometry, llm, names, net, reading
from openannotate_server.checks import SchemaChecker, is_empty
from openannotate_server.config import cfg_get
from openannotate_server.errors import Problem
from openannotate_server.finding import built_in, finder, heart
from openannotate_server.items import media_type_of, view_url
from openannotate_server.labels import Kind, LabelSchema, Modality, ObjectClass, Option, Question
from openannotate_server.media.files import Unreachable, Unreadable
from openannotate_server.models import (
    Item,
    ModelConnection,
    Project,
    StorageConnection,
)
from openannotate_server.protocol import (
    SENTENCE_WORDS,
    Capabilities,
    Capability,
    ClassHint,
    Example,
    ItemRef,
    LearnRequest,
    PredictedLabel,
    PredictRequest,
    PredictResponse,
    Prompt,
    TextBlock,
)
from openannotate_server.security import decrypt
from openannotate_server.storage import UPLOADS, Place, is_upload_of, locate, own

WAIT_FOR_PERSON = 60.0  # seconds that somebody in front of a screen waits for a model

USUALLY_SURE = 0.3  # from which confidence on suggestions are kept, when nobody said otherwise
_WORD_SURE = 0.3  # of a word on a scan. What is less sure is mostly dirt
# Of the same class, what overlaps more than this is one thing that was found under two wordings.
_SAME_THING = 0.6

_MAX_ANSWER = 64 * 1024 * 1024
_MAX_PICTURE = 100 * 1024 * 1024
_PICTURE_SIDE = 1536  # pixels; larger pictures cost tokens and add little
_PICTURE = re.compile(r"!\[((?:\\.|[^\]\\])*)\]\([^)\s]*\)")  # in Markdown

# A region can be turned into another shape; a box says too little to become an outline.
_TURNS_INTO: dict[str, set[Kind]] = {
    Kind.MASK: {Kind.MASK, Kind.POLYGON, Kind.BBOX},
    Kind.POLYGON: {Kind.POLYGON, Kind.MASK, Kind.BBOX},
}


_AREAS = {Kind.BBOX, Kind.POLYGON, Kind.MASK}


class ModelError(Exception):
    """A model gave no usable answer about one item. The message is for the person who asked."""


class ModelBusy(ModelError):
    """The model does not answer anybody at the moment, so waiting may help.

    seconds is how long it asked to be left alone, if it said so.
    """

    def __init__(self, message: str, seconds: float = 0) -> None:
        super().__init__(message)
        self.seconds = seconds


class ModelSlow(ModelError):
    """Nothing came from the model for too long."""


class ModelRefused(ModelError):
    """The model will not answer until somebody changes the connection."""


class ModelMissing(ModelRefused):
    """Nothing answers at this address, or no model has this name."""


class LeftOut(ModelError):
    """The item holds something that this model cannot see or hear, so it was not asked.

    what is pictures, videos, sounds or files.
    """

    def __init__(self, model: ModelConnection, what: str) -> None:
        super().__init__(f"This chat has {what}, and {model.name} takes none")
        self.what = what


async def model_of(db: AsyncSession, model_id: uuid.UUID) -> ModelConnection | None:
    """Return a connected model, or one of those that are always there."""
    return built_in.model_of(model_id) or await db.get(ModelConnection, model_id)


# --- Requests ----------------------------------------------------------------------------


def _endpoint(model: ModelConnection, path: str) -> str:
    """Return an address below the one of the model, which people type in several ways."""
    base = model.url.rstrip("/").removesuffix("/chat/completions")
    if model.kind == "openai" and not urlsplit(base).path:
        base += "/v1"
    return base + path


def _key(model: ModelConnection) -> str | None:
    try:
        return decrypt(model.secret) if model.secret else None
    except InvalidToken as exc:
        raise ModelRefused(
            "The API key cannot be read, because OA_SECRET_KEY changed. Enter the key again"
        ) from exc


async def call(
    http: httpx.AsyncClient,
    model: ModelConnection,
    path: str,
    body: Any = None,
    headers: dict[str, str] | None = None,
    method: str | None = None,
) -> Any:
    """Send a request to a model and return the decoded answer.

    Args:
        http: From net.client().
        model: Whom to ask.
        path: What to ask for, below the address of the model, or a whole address.
        body: What to send as JSON, or a file as it is. Without it, the request is a GET.
        headers: Those to send instead of the key as a bearer token.
        method: When it is another one, such as DELETE.

    Raises:
        ModelError: What went wrong and what to do about it.
    """
    if headers is None:
        key = _key(model)
        headers = {"Authorization": f"Bearer {key}"} if key else {}
    method = method or ("GET" if body is None else "POST")
    url = path if path.startswith("http") else _endpoint(model, path)
    sent = {"content": body} if isinstance(body, bytes) else {"json": body}
    try:
        async with http.stream(method, url, **sent, headers=headers) as answer:
            content = b""
            async for chunk in answer.aiter_bytes():
                content += chunk
                if len(content) > _MAX_ANSWER:
                    raise ModelError("The answer is larger than 64 MB")
    except net.Blocked as exc:
        raise ModelRefused(str(exc)) from exc
    except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
        raise ModelBusy(net.explain(exc) + _local_hint(model.url)) from exc
    except httpx.TimeoutException as exc:
        raise ModelError(net.explain(exc)) from exc
    except httpx.HTTPError as exc:
        raise ModelBusy(net.explain(exc)) from exc
    if answer.status_code >= 300:
        raise _refusal(answer, content)
    if answer.status_code == 204:
        return None
    try:
        return httpx.Response(200, content=content).json()
    except ValueError as exc:
        raise ModelError("The answer is not JSON. Is this the address of the API?") from exc


async def lines(
    http: httpx.AsyncClient, model: ModelConnection, path: str, body: Any
) -> AsyncGenerator[str]:
    """Send a request to a model and yield the lines of its answer while it writes them.

    Raises:
        ModelError: What went wrong and what to do about it.
    """
    key = _key(model)
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    left, size = b"", 0
    try:
        async with http.stream("POST", _endpoint(model, path), json=body, headers=headers) as said:
            if said.status_code >= 300:
                raise _refusal(said, await said.aread())
            async for part in said.aiter_bytes():
                size += len(part)
                if size > _MAX_ANSWER:
                    raise ModelError("The answer is larger than 64 MB")
                *whole, left = (left + part).split(b"\n")
                for line in whole:
                    yield line.decode("utf-8", "replace").strip()
    except net.Blocked as exc:
        raise ModelRefused(str(exc)) from exc
    except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
        raise ModelBusy(net.explain(exc) + _local_hint(model.url)) from exc
    except httpx.TimeoutException as exc:
        raise ModelSlow(net.explain(exc)) from exc
    except httpx.HTTPError as exc:
        raise ModelBusy(net.explain(exc)) from exc
    yield left.decode("utf-8", "replace").strip()


async def download(
    http: httpx.AsyncClient, model: ModelConnection, path: str
) -> AsyncGenerator[bytes]:
    """Yield a file of a model server in parts, the first one empty once it is there.

    Raises:
        ModelError: What went wrong and what to do about it.
    """
    key = _key(model)
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    try:
        async with http.stream("GET", _endpoint(model, path), headers=headers) as answer:
            if answer.status_code != 200:
                raise _refusal(answer, await answer.aread())
            yield b""
            async for part in answer.aiter_bytes():
                yield part
    except httpx.HTTPError as exc:
        raise ModelBusy(net.explain(exc)) from exc


def _local_hint(url: str) -> str:
    if urlsplit(url).hostname not in ("localhost", "127.0.0.1", "::1"):
        return ""
    return (
        " In a container, localhost is the container itself: use host.docker.internal or the "
        "name of the model's own container."
    )


def _refusal(answer: httpx.Response, content: bytes) -> ModelError:
    """Turn an error status into a message, with the words of the server when it gave any."""
    status = answer.status_code
    try:
        said = httpx.Response(200, content=content).json()
        said = said.get("detail") or said.get("error") or said.get("message")
        said = said.get("message") if isinstance(said, dict) else said
    except (ValueError, AttributeError):
        said = None
    said = f": {str(said)[:500]}" if said else ""
    if status == 401:
        return ModelRefused(f"The API key was refused{said}")
    if status == 403:
        return ModelRefused(f"The model refused the request{said or '. Check its API key'}")
    if status == 404:
        return ModelMissing(f"The address or the name of the model is wrong{said or ' (404)'}")
    if 300 <= status < 400:
        return ModelRefused("The address redirects. Use the address it points to")
    if status in (425, 429, 502, 503, 504, 529):
        wait = answer.headers.get("retry-after", "")
        message = f"The model is not available right now ({status}){said}"
        return ModelBusy(message, float(wait) if wait.isdecimal() else 0)
    return ModelError(f"The model answered with status {status}{said}")


# --- What a model can do -----------------------------------------------------------------

# Servers differ in how they can be made to answer in JSON. The first that works is remembered.
_STYLES: list[dict[str, Any]] = [
    {"temperature": 0, "json": "schema"},
    {"json": "schema"},  # some models only accept their default temperature
    {"temperature": 0, "json": "object"},
    {"json": "object"},
    {"temperature": 0},
    {},
]


class Card(BaseModel):
    """The graphics card that a model server has."""

    name: str
    memory_gb: int | None = Field(None, description="null when it shares that of the machine")


class Downloading(BaseModel):
    """What a model server still fetches before it can answer."""

    done_mb: int
    total_mb: int
    problem: str | None = Field(None, description="Why it does not get on. It tries again")


class Health(BaseModel):
    """What services/ml says on GET /healthz. Servers of other people may leave out everything."""

    device: str | None = None
    card: Card | None = None
    downloading: Downloading | None = None


async def _health(http: httpx.AsyncClient, model: ModelConnection) -> Health:
    try:
        return Health.model_validate(await call(http, model, "/healthz"))
    except (ModelError, ValidationError):
        return Health()


async def check(model: ModelConnection) -> dict[str, Any]:
    """Ask a model what it can do. Returns what to remember in its config.

    A server that still downloads its models can do nothing yet, which comes back as its problem.

    Raises:
        ModelError: If it does not answer, or not in the way its kind should.
    """
    async with net.client(seconds=WAIT_FOR_PERSON) as http:
        if model.kind == "openai":
            return await _check_openai(http, model)
        if model.kind == "decision":
            return await _check_decision(http, model)
        try:
            said = Capabilities.model_validate(await call(http, model, "/capabilities"))
        except ValidationError as exc:
            raise ModelError(
                "This server does not speak the OpenAnnotate model protocol. If it has the "
                "OpenAI chat API, choose that kind instead"
            ) from exc
        # What a server trained is connected by itself, as the model it is.
        trained = model.config.get("trained")
        health = Health() if trained else await _health(http, model)
        about = health.model_dump(mode="json")
        if left := health.downloading:
            done, total = left.done_mb / 1000, left.total_mb / 1000
            what = f"It is downloading its models, {done:.1f} of {total:.1f} GB"
            return about | {"problem": f"{what}. {left.problem}" if left.problem else what}
        mine = [c for c in said.capabilities if c.id == trained]
        if trained and not mine:
            raise ModelMissing("The model server does not have this model any more. Train it again")
        return about | {
            "capabilities": [c.model_dump(mode="json") for c in mine],
            "learns": said.learns and not trained,
            "trains": said.trains and not trained,
            "made": [] if trained else [c.id for c in said.capabilities if c.id],
        }


async def know(db: AsyncSession, model: ModelConnection) -> None:
    """Ask a model what it can do when nobody has done so yet, and remember the answer.

    Raises:
        ModelError: If it does not answer, or not in the way its kind should.
    """
    if "capabilities" in model.config:
        return
    await db.close()  # a slow model must not hold a database connection
    found = await check(model)
    await remember(db, model, found)
    if found.get("problem"):
        raise ModelBusy(found["problem"])


def as_checked(found: dict[str, Any]) -> dict[str, Any]:
    """Return what a check found out, in place of what went wrong before."""
    now = datetime.now(UTC).isoformat()
    return {"problem": None, "downloading": None} | found | {"checked_at": now}


async def remember(db: AsyncSession, model: ModelConnection, found: dict[str, Any]) -> None:
    """Keep what a check found out, unless the connection was changed in the meantime."""
    model.config = model.config | as_checked(found)
    await db.execute(
        update(ModelConnection)
        .where(ModelConnection.id == model.id, ModelConnection.updated_at == model.updated_at)
        .values(config=model.config)
        .execution_options(synchronize_session=False)
    )
    await db.commit()


async def _check_openai(http: httpx.AsyncClient, model: ModelConnection) -> dict[str, Any]:
    name = model.config.get("model") or await _only_model(http, model)
    model.config = model.config | {"model": name}

    def can(task: Any, modalities: list[str], *kinds: Kind) -> dict[str, Any]:
        found = Capability(
            task=task, modalities=modalities, kinds=list(kinds), interactive=True, model=name
        )
        return found.model_dump(mode="json")

    try:
        style = await _find_style(http, model)
    except llm.Unusable:  # it answers, but not in a form that could become a label
        return {"model": name, "capabilities": [can("reply", ["chat"])], "style": {}}
    everything = ["text", "chat"]
    boxes = []
    if await _sees_pictures(http, model, style):
        everything.append("image")
        boxes = [can("detect", ["image"], Kind.BBOX)]
    capabilities = [
        can("classify", everything, Kind.ANSWER),
        can("detect", ["text", "chat"], Kind.SPAN),
        *boxes,
        can("chat", everything),
        can("reply", ["chat"]),
    ]
    return {"model": name, "capabilities": capabilities, "style": style}


async def _only_model(http: httpx.AsyncClient, model: ModelConnection) -> str:
    """Return the name of the model that a server has. The settings give only its address."""
    said = await call(http, model, "/models")
    try:
        return str(said["data"][0]["id"])
    except (KeyError, IndexError, TypeError) as exc:
        raise ModelError("It does not say which model it has") from exc


async def _find_style(http: httpx.AsyncClient, model: ModelConnection) -> dict[str, Any]:
    """Find out how to get JSON from a model.

    Raises:
        ModelError: If it does not answer.
        Unusable: If it answers, but never with the JSON it was asked for.
    """
    schema = {
        "type": "object",
        "properties": {"legs": {"type": "integer"}},
        "required": ["legs"],
        "additionalProperties": False,
    }
    question = 'How many legs does a dog have? Answer with JSON like {"legs": 1}.'
    problem: Exception = ModelError("")
    for style in _STYLES:
        try:
            said = await _chat(http, model, style, question, schema=schema)
            llm.parse_json(said)
        except (ModelBusy, ModelRefused) as exc:
            raise type(exc)(f"{exc}{await _offered(http, model)}") from exc
        except (ModelError, llm.Unusable) as exc:
            problem = exc
        else:
            return style
    raise problem


async def _offered(http: httpx.AsyncClient, model: ModelConnection) -> str:
    """List the models of an endpoint, to help with a wrong name."""
    try:
        found = await call(http, model, "/models")
        names = [str(m["id"]) for m in found["data"]]
    except (ModelError, KeyError, TypeError):
        return ""
    if not names or model.config.get("model") in names:
        return ""
    return f". It offers {', '.join(names[:20])}"


async def _sees_pictures(
    http: httpx.AsyncClient, model: ModelConnection, style: dict[str, Any]
) -> bool:
    """Show a model a picture with two colors. Some that cannot see answer anyway, but wrong."""
    color = {"type": "string", "enum": _COLORS}
    schema = {
        "type": "object",
        "properties": {"left": color, "right": color},
        "required": ["left", "right"],
        "additionalProperties": False,
    }
    question = (
        "Which color is the left half of this picture, and which the right half? Answer with "
        'JSON like {"left": "red", "right": "red"}.'
    )
    try:
        said = await _chat(http, model, style, question, schema=schema, picture=_two_colors())
        return llm.parse_json(said) == {"left": "green", "right": "yellow"}
    except (ModelError, llm.Unusable):
        return False


_COLORS = ["red", "green", "blue", "yellow", "black", "white"]


def _two_colors() -> str:
    """Return a picture that is green on the left and yellow on the right, as a data URL."""
    picture = Image.new("RGB", (256, 256), "yellow")
    picture.paste("green", (0, 0, 128, 256))
    return _data_url(picture)


async def _check_decision(http: httpx.AsyncClient, model: ModelConnection) -> dict[str, Any]:
    """Find out how a decision model wants to be asked, with questions that have known answers."""
    style = await _find_dialect(http, model)
    modalities = ["text", "chat"]
    halves = [
        Question(
            id=side,
            title=f"What color is the {side} half of the picture?",
            type="select",
            options=[Option(id=c, name=c.capitalize()) for c in _COLORS],
        )
        for side in ("left", "right")
    ]
    for candidate in decisions.picture_styles(style):
        [asked] = decisions.build(Modality.IMAGE, None, questions=halves)
        try:
            found = await _weigh(http, model, candidate, asked, [_two_colors()])
        except ModelError:
            continue
        seen = [label.data["value"] for label in decisions.read([asked], [found])]
        if seen == ["green", "yellow"]:
            style = candidate
            modalities.append("image")
            break
    can = Capability(
        task="classify",
        modalities=modalities,
        kinds=[Kind.ANSWER],
        interactive=True,
        model=str(model.config["model"]),
    )
    return {"capabilities": [can.model_dump(mode="json")], "style": style}


async def _find_dialect(http: httpx.AsyncClient, model: ModelConnection) -> dict[str, Any]:
    question = Question(
        id="animal",
        title="Which animal is the text about?",
        type="select",
        options=[Option(id=a, name=a.capitalize()) for a in ("cat", "dog", "horse")],
    )
    content = {"text": "Our dog slept on the porch all afternoon."}
    [asked] = decisions.build(Modality.TEXT, content, questions=[question])
    problem: ModelError | None = None
    for style in decisions.styles(model.url):
        try:
            await _weigh(http, model, style, asked)
        except ModelError as exc:
            if isinstance(exc, ModelBusy | ModelRefused) and not isinstance(exc, ModelMissing):
                raise
            problem = problem or exc  # that of the likeliest dialect says most
        else:
            return style
    assert problem is not None
    raise problem


async def _weigh(
    http: httpx.AsyncClient,
    model: ModelConnection,
    style: dict[str, Any],
    asked: decisions.Round,
    pictures: Sequence[str] = (),
    plan: "Plan | None" = None,
) -> list[decisions.Probabilities | None]:
    """Ask a decision model, and return how likely each option of each decision is."""
    answer = await call(
        http,
        model,
        style["address"],
        decisions.body(style, str(model.config["model"]), asked, pictures),
        decisions.headers(style, _key(model), pictures),
    )
    if plan:
        plan.tokens += decisions.tokens(answer)
    try:
        return decisions.probabilities(asked, answer)
    except llm.Unusable as exc:
        raise ModelError(f"The answer cannot be used: {exc}") from exc


async def _chat(
    http: httpx.AsyncClient,
    model: ModelConnection,
    style: dict[str, Any],
    text: str,
    *,
    system: str | None = None,
    schema: dict[str, Any] | None = None,
    picture: str | None = None,
    inside: Sequence[str] = (),
    plan: "Plan | None" = None,
) -> str:
    """Ask an OpenAI-compatible endpoint, and return what the model wrote.

    picture is what all of it is about. inside are those in a chat, which go where the text has
    their names.
    """
    asked: Any = text
    if picture:
        asked = [_image_part(picture), {"type": "text", "text": text}]
    elif inside:
        asked, left = [], text
        for n, address in enumerate(inside, 1):
            name = llm.picture_name(n)
            before, _, left = left.partition(name)
            asked += [{"type": "text", "text": before + name}, _image_part(address)]
        asked.append({"type": "text", "text": left})
    messages = [{"role": "system", "content": system}] if system else []
    body: dict[str, Any] = {
        "model": model.config["model"],
        "messages": [*messages, {"role": "user", "content": asked}],
    }
    if "temperature" in style:
        body["temperature"] = style["temperature"]
    if schema and style.get("json") == "schema":
        form = {"name": "labels", "schema": schema, "strict": True}
        body["response_format"] = {"type": "json_schema", "json_schema": form}
    elif schema and style.get("json") == "object":
        body["response_format"] = {"type": "json_object"}
    answer = await call(http, model, "/chat/completions", body)
    if plan:
        plan.tokens += _tokens_read(answer)
    try:
        choice = answer["choices"][0]
        said = choice["message"].get("content")
    except (KeyError, IndexError, TypeError) as exc:
        raise ModelError("The answer does not have the form of the OpenAI chat API") from exc
    if choice.get("finish_reason") == "length":
        raise ModelError("The answer was cut off. Raise the output limit or context of the model")
    if not said:
        raise ModelError(choice["message"].get("refusal") or "The model answered with nothing")
    return str(said)


def _image_part(address: str) -> dict[str, Any]:
    return {"type": "image_url", "image_url": {"url": address}}


def _tokens_read(answer: Any) -> int:
    usage = answer.get("usage") if isinstance(answer, dict) else None
    count = usage.get("prompt_tokens") if isinstance(usage, dict) else None
    return count if isinstance(count, int) else 0


# --- Items, as models get them -----------------------------------------------------------

# Of these, models get copies in layouts of our own, see media/__init__.py. openannotate.files in
# the Python SDK makes arrays of them.
_OWN_LAYOUT = {Modality.SERIES, Modality.POINTCLOUD, Modality.VOLUME}


def _without_models(content: dict[str, Any] | None) -> dict[str, Any] | None:
    """Remove the names of the models that wrote responses, which would bias a judge."""
    if not content or not content.get("responses"):
        return content
    responses = [{k: v for k, v in r.items() if k != "model"} for r in content["responses"]]
    return content | {"responses": responses}


def openable(link: str, model_url: str) -> str:
    """Return a link as a model can open it. Those of this installation begin with a /."""
    if not link.startswith("/"):
        return link
    public, internal = cfg_get("server", "public_url"), cfg_get("server", "internal_url")
    # What runs on the machine itself, beside Docker, is not in the network of the containers.
    beside = urlsplit(model_url).hostname == "host.docker.internal"
    return str(public if beside or not internal else internal).rstrip("/") + link


async def item_ref(item: Item, connection: StorageConnection | None, model_url: str) -> ItemRef:
    """Describe an item to a model, with the file that editors open."""
    url = await view_url(item, connection)
    same_file = item.checksum or hashlib.sha256(f"{item.id} {item.uri}".encode()).hexdigest()
    media_type = item.media_type
    if item.view_key and item.modality in _OWN_LAYOUT:
        media_type = f"application/vnd.openannotate.{item.modality}"
    elif item.view_key:
        media_type = media_type_of(item.view_key) or media_type
    return ItemRef(
        id=same_file,
        modality=item.modality,
        media_type=media_type,
        url=openable(url, model_url) if url else None,
        content=_without_models(item.content),
        width=item.width,
        height=item.height,
        fps=item.fps,
        frame_count=item.frame_count,
        duration_ms=item.duration_ms,
    )


def _data_url(picture: Image.Image) -> str:
    out = io.BytesIO()
    picture.save(out, "JPEG", quality=90)
    return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()


def _shrink(content: bytes) -> str:
    """Return a picture as browsers show it, at a size that models handle well."""
    with Image.open(io.BytesIO(content)) as picture:
        picture.draft("RGB", (_PICTURE_SIDE, _PICTURE_SIDE))  # decodes large JPEGs faster
        upright = ImageOps.exif_transpose(picture)
        upright.thumbnail((_PICTURE_SIDE, _PICTURE_SIDE))
        if upright.mode in ("RGBA", "LA", "P"):
            see_through = upright.convert("RGBA")
            upright = Image.new("RGBA", see_through.size, "white")
            upright.alpha_composite(see_through)
        return _data_url(upright.convert("RGB"))


async def _read_file(item: Item, connection: StorageConnection | None) -> bytes:
    if item.view_key:
        return await _read((own(), item.view_key), "")
    return await _read(locate(item.uri or "", connection), item.uri or "")


async def _read(found: tuple[Place, str] | None, uri: str) -> bytes:
    """Return a file from where it is stored, or from a public address when it is not."""
    if found:
        place, key = found
        result = await obstore.get_async(place.store, key)
        if result.meta["size"] > _MAX_PICTURE:
            raise ValueError("it is larger than 100 MB")
        return bytes(await result.bytes_async())
    content = b""
    async with net.client(seconds=30) as web, web.stream("GET", uri) as answer:
        answer.raise_for_status()
        async for chunk in answer.aiter_bytes():
            content += chunk
            if len(content) > _MAX_PICTURE:
                raise ValueError("it is larger than 100 MB")
    return content


async def _picture(model: ModelConnection, item: Item, connection: StorageConnection | None) -> str:
    """Return the address of an image for a model: a link when both are public, or its data."""
    is_link = item.uri is not None and item.uri.startswith("https://") and not item.view_key
    # Decision models refuse links in too many cases: redirects, large files, slow hosts.
    is_link = is_link and model.kind != "decision"
    if is_link and await net.is_public(item.uri or "") and await net.is_public(model.url):
        return item.uri or ""
    try:
        return await asyncio.to_thread(_shrink, await _read_file(item, connection))
    except Exception as exc:  # storage, network and image libraries each raise their own
        raise ModelError(f"The image cannot be read: {net.explain(exc)}") from exc


async def _pictures_inside(
    model: ModelConnection, item: Item, connection: StorageConnection | None, uris: Sequence[str]
) -> list[str]:
    """Return the addresses of the pictures in a chat for a model, like _picture."""
    found = []
    for uri in uris:
        is_link = uri.startswith("https://") and model.kind != "decision"
        if is_link and await net.is_public(uri) and await net.is_public(model.url):
            found.append(uri)
            continue
        try:
            if uri.startswith("data:"):
                content = base64.b64decode(uri.partition(",")[2])
            elif uri.startswith(UPLOADS) and not is_upload_of(item.org_id, uri):
                raise ValueError("it belongs to another organization")
            else:
                content = await _read(locate(uri, connection), uri)
            found.append(await asyncio.to_thread(_shrink, content))
        except Exception as exc:  # storage, network and image libraries each raise their own
            raise ModelError(f"A picture in this chat cannot be read: {net.explain(exc)}") from exc
    return found


def sees_pictures(model: ModelConnection) -> bool:
    """Return whether a model said that it can look at pictures."""
    return any(Modality.IMAGE in c.modalities for c in capabilities_of(model))


def _refuse_unseen(model: ModelConnection, item: Item) -> None:
    """Leave out a chat with something that a model would have to judge without seeing it.

    Raises:
        LeftOut: If there is any.
    """
    if item.modality != Modality.CHAT:
        return
    unseen = llm.media_in(item.content) - ({"pictures"} if sees_pictures(model) else set())
    if unseen:
        raise LeftOut(model, max(unseen))  # videos before pictures: no model takes those


# --- What to ask -------------------------------------------------------------------------


# What to call a class for a model, by its id: one wording, or several that are all asked.
Prompts = Mapping[str, str | list[str]]


@dataclass
class Plan:
    """What a model is asked about each item of a project."""

    model: ModelConnection
    modality: Modality
    checker: SchemaChecker
    instructions: str
    questions: list[Question] = field(default_factory=list)
    classes: list[ObjectClass] = field(default_factory=list)
    class_prompts: dict[str, str] = field(default_factory=dict)  # for models that read language
    # What a model with classes of its own calls those above, by their ids. See names.py.
    names: dict[str, list[str]] = field(default_factory=dict)
    calls: list[tuple[str, list[ClassHint]]] = field(default_factory=list)  # http: task, classes
    min_confidence: float = USUALLY_SURE
    tokens: int = 0  # read by the model so far, when it says so
    # For each comparison, how often it was asked in both orders, and how often both said the same.
    orders: dict[str, list[int]] = field(default_factory=dict)
    soon: bool = False  # somebody in front of a screen waits for it
    # Of documents: what each block that the model finds becomes, and how sure it has to be of a
    # class when that is not min_confidence. See reading.py.
    blocks: reading.Blocks = field(default_factory=dict)
    limits: Mapping[str, float] = field(default_factory=dict)

    def note_order(self, question_id: str, is_same: bool) -> None:
        """Count a comparison that was asked in both orders."""
        count = self.orders.setdefault(question_id, [0, 0])
        count[0] += 1
        count[1] += is_same


def capabilities_of(model: ModelConnection) -> list[Capability]:
    """Return what a model said it can do when it was last asked."""
    return [Capability.model_validate(c) for c in model.config.get("capabilities") or []]


def _can_become(made: Collection[str], wanted: Collection[str]) -> bool:
    """Return whether these kinds of labels, or what they turn into, contain a wanted kind.

    A model that does not say what it makes is given the chance.
    """
    reachable = set(made).union(*(_TURNS_INTO.get(k, ()) for k in made))
    return not made or bool(reachable & set(wanted))


def own_classes(model: ModelConnection, modality: Modality) -> dict[str, str]:
    """Return the names of all that a model finds, by id. Empty when it knows any, or none."""
    able = [c for c in capabilities_of(model) if modality in c.modalities]
    return {c.id: c.name for one in able for c in one.classes}


def known_to(
    model: ModelConnection, modality: Modality, project: Project, schema: LabelSchema
) -> dict[str, list[str]]:
    """Return what a model with classes of its own calls those of a project, by their ids.

    What somebody corrected comes before what the names say. See names.py.
    """
    known = own_classes(model, modality)
    said = ((project.workflow or {}).get("names") or {}).get(str(model.id), {})
    # A model that was trained on these classes has the same ids, whatever they are called now.
    same = {c.id: [known[c.id]] for c in schema.classes if c.id in known}
    return names.confirmed(schema.classes, list(known.values()), same | said)


def _can_label(
    model: ModelConnection,
    able: Capability,
    wanted: ObjectClass,
    kind: Kind | None,
    prompts: Prompts,
    called: Mapping[str, Sequence[str]],
) -> bool:
    """Return whether a model knows a class, and makes this kind of labels, or one that it takes."""
    if model.id == finder.ID and not finder.knows(", ".join(words_for(wanted, prompts))):
        return False
    if model.id == heart.ID:
        return wanted.moments and heart.knows(", ".join(words_for(wanted, prompts)))
    if able.classes and not {c.name for c in able.classes} & set(called.get(wanted.id, ())):
        return False
    return _can_become(able.kinds, [kind] if kind else wanted.kinds)


def words_for(c: ObjectClass, prompts: Prompts) -> list[str]:
    """Return what models look for to find a class: its words for models, or else its name."""
    given = prompts.get(c.id)
    return [given] if isinstance(given, str) and given else list(given or c.words or [c.name])


def is_sentence(words: str) -> bool:
    """Return whether a model that reads sentences gets these words, when there is one."""
    return len(words.split()) >= SENTENCE_WORDS


def class_hint(c: ObjectClass) -> ClassHint:
    """Describe a class to a model server that learns it."""
    return ClassHint(
        id=c.id, name=c.name, description=c.description, kinds=[str(k) for k in c.kinds]
    )


def rounds(
    able: Capability,
    classes: Sequence[ObjectClass],
    prompts: Prompts,
    called: Mapping[str, Sequence[str]],
) -> list[list[ClassHint]]:
    """Describe classes to a model server that looks for them, with one wording of each at a time.

    Detectors read all names as one text, where names of the same thing take its confidence from
    each other: next to "automobile" and "van", "car" found 1 of 139 cars. So each round has another
    wording, and the first one of the classes that have no more, because other names help.

    A model with classes of its own knows them by name, and gets all names at once.
    """
    if able.classes:
        known = {c.name for c in able.classes}
        hints = [
            class_hint(c).model_copy(update={"name": name})
            for c in classes
            for name in called[c.id]
            if name in known
        ]
        return [hints] if hints else []
    words = [words_for(c, prompts) for c in classes]
    return [
        [
            class_hint(c).model_copy(update={"name": own[n] if n < len(own) else own[0]})
            for c, own in zip(classes, words, strict=True)
        ]
        for n in range(max(map(len, words), default=0))
    ]


def _question_hint(q: Question, prompts: Prompts) -> ClassHint:
    given, options = prompts.get(q.id), [o.id for o in q.options]
    name = given if isinstance(given, str) and given else q.title
    return ClassHint(id=q.id, name=name, description=q.help, kinds=[Kind.ANSWER], options=options)


def _answerable(model: ModelConnection, questions: Sequence[Question]) -> list[Question]:
    """Return the questions that this kind of model can answer."""
    if model.kind == "openai":
        return list(questions)
    if model.kind == "decision":
        return [q for q in questions if decisions.can_ask(q)]
    return [q for q in questions if q.scope == "item"]  # it is not told of any parts


def _instructions(model: ModelConnection, project: Project) -> str:
    # Models cannot open the pictures in the instructions, but what they show is written there.
    text = _PICTURE.sub(r"(Picture: \1)", project.instructions)
    return f"{text}\n\n{model.config.get('prompt') or ''}".strip()


def plan_run(
    model: ModelConnection,
    project: Project,
    checker: SchemaChecker,
    class_prompts: Prompts,
    min_confidence: float,
) -> Plan:
    """Decide what a model can label by itself in a project.

    Each class is asked of the first capability that can label it. Those to segment and to track
    are left out: they begin with a click of a person. In a video, a class that takes boxes gets
    boxes, which move between the frames that a model looked at; outlines do not.

    Raises:
        Problem: 422 when the model can do nothing with the label schema.
    """
    modality, schema = Modality(project.modality), checker.schema
    plan = Plan(model, modality, checker, _instructions(model, project))
    plan.class_prompts = {k: v for k, v in class_prompts.items() if isinstance(v, str)}
    plan.min_confidence = min_confidence
    plan.names = known_to(model, modality, project, schema)
    able = [c for c in capabilities_of(model) if modality in c.modalities]
    waiting = list(schema.classes)
    if _plan_blocks(plan, project, able):
        waiting = [c for c in waiting if c not in plan.classes]
        if "text" in plan.blocks:  # OCR finds lines, and blocks are made of them
            able = [c for c in able if c.task != "ocr"]
    for c in able:
        if c.task == "classify":
            plan.questions = _answerable(model, schema.questions)
            hints = [_question_hint(q, class_prompts) for q in plan.questions]
        elif c.task in ("chat", "embed", "segment", "track", "layout", "read"):
            continue
        else:
            chosen = [
                x for x in waiting if _can_label(model, c, x, None, class_prompts, plan.names)
            ]
            waiting = [x for x in waiting if x not in chosen]
            plan.classes += chosen
            asked = rounds(c, chosen, class_prompts, plan.names)
            if modality == Modality.VIDEO and c.task == "detect":
                for hint in chain.from_iterable(asked):
                    hint.kinds = [Kind.BBOX] if Kind.BBOX in hint.kinds else hint.kinds
            plan.calls += [(c.task, hints) for hints in asked]
            continue
        if hints:
            plan.calls.append((c.task, hints))
    if not plan.calls:
        why = other_classes(model, modality, schema) or describe(model)
        raise Problem(
            422,
            "model_cannot_help",
            f"{model.name} cannot label anything in this project. {why}",
        )
    return plan


def _plan_blocks(plan: Plan, project: Project, able: Sequence[Capability]) -> bool:
    """Plan to take pages apart, if a model can and the project labels the blocks of pages."""
    layout = next((c for c in able if c.task == "layout"), None)
    if layout is None:
        return False
    kept = project.workflow.get("blocks") or {}
    blocks = reading.wanted(plan.checker.schema, layout.classes, kept)
    if not blocks:
        return False
    plan.blocks = blocks
    plan.classes = [c for c in plan.checker.schema.classes if c.id in blocks.values()]
    plan.calls = [("layout", [])]
    return True


def words_in(plan: Plan) -> dict[str, list[str]]:
    """Return the words that a plan looks for, by class.

    Models that read language get none, and neither do those with classes of their own.
    """
    found: dict[str, list[str]] = {}
    ids = {c.id for c in plan.classes} if plan.model.kind != "openai" else set()
    ids -= plan.names.keys()
    for _, hints in plan.calls:
        for hint in hints:
            if hint.id in ids and hint.name not in found.setdefault(hint.id, []):
                found[hint.id].append(hint.name)
    return found


def version_of(plan: Plan) -> str:
    """Return what the model that a plan asks calls itself, such as mm-grounding-dino-tiny."""
    tasks = {task for task, _ in plan.calls}
    tasks |= {"read"} if "layout" in tasks else set()
    able = [c for c in capabilities_of(plan.model) if plan.modality in c.modalities]
    asked = [c for c in able if c.task in tasks]
    names = [c.model for c in asked]
    if any(is_sentence(word) for words in words_in(plan).values() for word in words):
        names += [c.sentences for c in asked if c.sentences]
    return ", ".join(dict.fromkeys(names))


def other_classes(model: ModelConnection, modality: Modality, schema: LabelSchema) -> str | None:
    """Say what a model knows that makes the right kind of labels, but of none of these classes."""
    if model.id == heart.ID:
        return (
            "It marks heartbeats, and no class here stands for them. It needs one that marks "
            "moments and is called Normal beat, Heartbeat or QRS, or has such a word for models"
        )
    if model.id == finder.ID:
        if not any(Kind.BBOX in x.kinds for x in schema.classes):
            return "It only makes boxes, and none of the classes here is marked with a box"
        return "It knows 365 everyday things, and none of the classes here is one of them"
    names = dict.fromkeys(
        known.name
        for c in capabilities_of(model)
        if modality in c.modalities and any(_can_become(c.kinds, x.kinds) for x in schema.classes)
        for known in c.classes
    )
    if not names:
        return None
    more = f" and {len(names) - 3:,} more" if len(names) > 3 else ""
    some = ", ".join(list(names)[:3])
    return f"It knows only {some}{more}, and none of its classes is in this project"


def describe(model: ModelConnection) -> str:
    """Say what a model can do, for somebody who asked it for something else."""
    found = [
        f"{c.task} {', '.join(c.modalities)}" + (f" with {', '.join(c.kinds)}" if c.kinds else "")
        for c in capabilities_of(model)
    ]
    return f"It can {'; '.join(found)}" if found else "It says that it can do nothing"


_LETTERS_PER_TOKEN = 4


def tokens_per_item(plan: Plan, contents: Sequence[dict[str, Any] | None]) -> float | None:
    """Return about how much a model reads for each of these items, in all that it is asked.

    None where only the model can tell: for pictures, and for model servers.
    """
    asks = plan.model.kind in ("decision", "openai")
    seen = {what for content in contents for what in llm.media_in(content)}
    if not asks or plan.modality == Modality.IMAGE or "pictures" in seen or not contents:
        return None
    letters = sum(len(text) for content in contents for text in _asked_about(plan, content))
    return letters / _LETTERS_PER_TOKEN / len(contents)


def requests_per_item(plan: Plan, contents: Sequence[dict[str, Any] | None]) -> float | None:
    """Return how often a model is asked about each of these items. None for model servers."""
    if plan.model.kind not in ("decision", "openai") or not contents:
        return None
    return sum(len(_asked_about(plan, content)) for content in contents) / len(contents)


def _asked_about(plan: Plan, content: dict[str, Any] | None) -> list[str]:
    """Return what a model has to read in each request about an item."""
    if plan.model.kind == "openai":
        return [r.system + r.text for r in _requests(plan, content)]
    rounds = decisions.build(
        plan.modality, content, questions=plan.questions, instructions=plan.instructions
    )
    style = plan.model.config["style"]
    return [json.dumps(decisions.body(style, "", r), ensure_ascii=False) for r in rounds]


def _requests(plan: Plan, content: dict[str, Any] | None, hint: str = "") -> list[llm.Request]:
    return llm.build(
        plan.modality,
        content,
        questions=plan.questions,
        classes=plan.classes,
        instructions=plan.instructions + hint,
        class_prompts=plan.class_prompts,
    )


def plan_question(
    model: ModelConnection,
    project: Project,
    checker: SchemaChecker,
    task: str,
    class_ids: Sequence[str],
    kind: Kind | None = None,
) -> Plan:
    """Decide what to ask for one request from the editor. A kind leaves out the others.

    Raises:
        Problem: 422 when the model cannot do this.
    """
    modality, schema = Modality(project.modality), checker.schema
    able = [c for c in capabilities_of(model) if c.task == task and modality in c.modalities]
    if not able:
        raise Problem(
            422, "model_cannot_help", f"{model.name} cannot {task} {modality}. {describe(model)}"
        )
    plan = Plan(model, modality, checker, _instructions(model, project))
    if task == "chat":
        plan.calls = [(task, [])]
        return plan
    if task in ("layout", "read"):
        # Of a project that is about something else, people can still have boxes read.
        if _plan_blocks(plan, project, capabilities_of(model)) or task == "read":
            plan.calls = [(task, [])]
            return plan
        raise Problem(
            422,
            "model_cannot_help",
            f"{model.name} finds headings, paragraphs, tables and other blocks of a page, and no "
            "class of this project is like one of them. Whoever manages the project can say on its "
            "Models page what each block becomes",
        )
    if task == "classify":
        chosen = [q for q in schema.questions if not class_ids or q.id in class_ids]
        plan.questions = _answerable(model, chosen)
        plan.calls = (
            [(task, [_question_hint(q, {}) for q in plan.questions])] if plan.questions else []
        )
    else:
        plan.names = known_to(model, modality, project, schema)
        plan.classes = [
            c
            for c in schema.classes
            if (not class_ids or c.id in class_ids)
            and (kind is None or kind in c.kinds)
            and any(_can_label(model, a, c, kind, {}, plan.names) for a in able)
        ]
        kinds = {"kinds": [str(kind)]} if kind else {}
        plan.calls = [
            (task, [hint.model_copy(update=kinds) for hint in hints])
            for hints in rounds(able[0], plan.classes, {}, plan.names)
        ]
    if not plan.calls:
        what = "questions" if task == "classify" else "classes"
        raise Problem(
            422,
            "model_cannot_help",
            f"None of these {what} can be labeled by {model.name}. {describe(model)}",
        )
    return plan


# --- Asking ------------------------------------------------------------------------------


async def ask(
    http: httpx.AsyncClient,
    plan: Plan,
    item: Item,
    connection: StorageConnection | None,
    prompt: Prompt | None = None,
) -> tuple[list[PredictedLabel], str | None]:
    """Ask a model about an item. Returns labels that fit the label schema, and any text.

    Where it writes about the responses of a chat it calls them response_1, response_2 and so on.

    Raises:
        ModelError: If it gave no usable answer.
    """
    if plan.model.kind == finder.KIND:
        return await _ask_finder(plan, item, connection), None
    prompt = prompt or Prompt()
    if plan.model.kind == "openai":
        return await _ask_openai(http, plan, item, connection, prompt)
    if plan.model.kind == "decision":
        return await _ask_decision(http, plan, item, connection, prompt), None
    reference = await item_ref(item, connection, plan.model.url)
    labels: list[PredictedLabel] = []
    texts = []
    asked: set[tuple[str, str]] = set()
    # Where somebody points at a thing or says what it is, other wordings change nothing.
    is_shown = prompt.points or prompt.box or prompt.examples or prompt.text
    for task, hints in plan.calls[:1] if is_shown else plan.calls:
        new = {h.id for h in hints if (h.id, h.name) not in asked}
        asked |= {(h.id, h.name) for h in hints}
        request = _request(plan, reference, task, hints, prompt)
        found = await _predict(http, plan.model, request)
        if task == "layout":
            labels += await _blocks_of(http, plan, reference, found)
            continue
        fitting = fit(plan.checker, found.labels, hints, item.modality)
        labels += [x for x in fitting if x.class_id in new or not x.class_id]
        if plan.modality == Modality.VOLUME:
            _say_who_made_it(labels)
        texts += [found.text] if found.text else []
    wordings = Counter(class_id for class_id, _ in asked)
    return surest(labels, {id_ for id_, n in wordings.items() if n > 1}), "\n".join(texts) or None


def _say_who_made_it(labels: Sequence[PredictedLabel]) -> None:
    """Mark the slices of a scan as made by a model, which stays visible once people take them."""
    for label in labels:
        for keyframe in label.data.get("keyframes", ()):
            keyframe.setdefault("computed", "model")


def _request(
    plan: Plan, reference: ItemRef, task: str, hints: list[ClassHint], prompt: Prompt
) -> PredictRequest:
    return PredictRequest(
        task=task,  # type: ignore[arg-type]
        item=reference,
        prompt=prompt,
        model=plan.model.config.get("trained"),
        classes=hints,
        min_confidence=plan.min_confidence,
        is_run=not plan.soon,
    )


async def _predict(
    http: httpx.AsyncClient, model: ModelConnection, request: PredictRequest
) -> PredictResponse:
    """Ask a model server one thing about an item."""
    answer = await call(http, model, "/predict", request.model_dump(mode="json"))
    try:
        return PredictResponse.model_validate(answer)
    except ValidationError as exc:
        first = exc.errors()[0]
        where = ".".join(map(str, first["loc"]))
        raise ModelError(
            f"The answer does not follow the protocol: {where}: {first['msg']}"
        ) from exc


async def _blocks_of(
    http: httpx.AsyncClient, plan: Plan, reference: ItemRef, found: PredictResponse
) -> list[PredictedLabel]:
    """Return the blocks of pages as labels, in the order of reading, and how they belong together.

    In a run, what the file has no text for is read right away. In the editor people see the blocks
    first, and then ask for their text: see read_boxes.
    """
    blocks, relations = reading.as_labels(plan.checker, plan.blocks, found, _least(plan))
    if not plan.soon and any(c.task == "read" for c in capabilities_of(plan.model)):
        await _read_texts(http, plan, reference, blocks)
    relations += reading.over_pages(plan.checker, plan.blocks, blocks)
    return fit(plan.checker, blocks + reading.as_relations(plan.checker, blocks, relations), [])


async def page_of(
    http: httpx.AsyncClient, model: ModelConnection, reference: ItemRef, page: int
) -> list[PredictedLabel]:
    """Return the words on a page of a document, each with its place.

    Raises:
        ModelError: If the model gave no usable answer.
    """
    prompt = Prompt(page=page, words=True)
    request = PredictRequest(task="ocr", item=reference, prompt=prompt, min_confidence=_WORD_SURE)
    return (await _predict(http, model, request)).labels


async def read_boxes(
    http: httpx.AsyncClient,
    plan: Plan,
    item: Item,
    connection: StorageConnection | None,
    boxes: list[PredictedLabel],
) -> list[PredictedLabel]:
    """Have a model read boxes on a page. Returns those in which it found text.

    Raises:
        ModelError: If it gave no usable answer.
    """
    await _read_texts(http, plan, await item_ref(item, connection, plan.model.url), boxes)
    return fit(plan.checker, [x for x in boxes if x.attributes or x.data.get("cells")], [])


async def _read_texts(
    http: httpx.AsyncClient, plan: Plan, reference: ItemRef, boxes: list[PredictedLabel]
) -> None:
    async def read(blocks: list[TextBlock]) -> PredictResponse:
        request = _request(plan, reference, "read", [], Prompt(blocks=blocks))
        return await _predict(http, plan.model, request)

    await reading.read_texts(plan.checker, plan.blocks, boxes, _least(plan), read)


def _least(plan: Plan) -> dict[str, float]:
    """Return how sure a model has to be of each class."""
    return {id_: plan.limits.get(id_, plan.min_confidence) for id_ in plan.checker.classes}


async def teach(
    http: httpx.AsyncClient,
    model: ModelConnection,
    schema: LabelSchema,
    examples: Sequence[tuple[Item, StorageConnection | None, list[PredictedLabel]]],
) -> None:
    """Send a model items with their final labels, to learn from.

    Raises:
        ModelError: If it did not take them.
    """
    request = LearnRequest(
        classes=[
            *(_question_hint(q, {}) for q in schema.questions),
            *(class_hint(c) for c in schema.classes),
        ],
        examples=[
            Example(item=await item_ref(item, connection, model.url), labels=labels)
            for item, connection, labels in examples
        ],
    )
    await call(http, model, "/learn", request.model_dump(mode="json"))


async def _ask_finder(
    plan: Plan, item: Item, connection: StorageConnection | None
) -> list[PredictedLabel]:
    # It reads a name such as "car, van" as both.
    classes = {id_: ", ".join(names) for id_, names in words_in(plan).items()}
    try:
        if plan.model.id == heart.ID:
            found = await heart.in_recording(item, heart.class_in(classes))
        elif item.modality == Modality.VIDEO:
            found = await finder.in_video(item, connection, classes)
        else:
            found = await finder.in_picture(
                item, connection, classes, plan.min_confidence, soon=plan.soon
            )
    except (Unreadable, Unreachable) as exc:
        raise ModelError(str(exc)) from exc
    return fit(plan.checker, found, plan.calls[0][1], item.modality)


async def _ask_openai(
    http: httpx.AsyncClient,
    plan: Plan,
    item: Item,
    connection: StorageConnection | None,
    prompt: Prompt,
) -> tuple[list[PredictedLabel], str | None]:
    model, style = plan.model, plan.model.config.get("style") or {}
    _refuse_unseen(model, item)
    hint = f"\n\n{prompt.text}" if prompt.text else ""
    picture = None
    if plan.modality == Modality.IMAGE:
        picture = await _picture(model, item, connection)
    if plan.calls[0][0] == "chat":
        text, inside = llm.describe_item(plan.modality, item.content or {})
        said = await _chat(
            http,
            model,
            style,
            f"{text}{hint}",
            system=f"You help somebody who labels this item.\n\n{plan.instructions}",
            picture=picture,
            inside=await _pictures_inside(model, item, connection, inside),
        )
        return [], said
    requests = _requests(plan, item.content, hint)
    if not requests:
        return [], None  # such as a question about responses, for a chat without any
    size = (item.width, item.height) if item.width and item.height else None
    # Every request shows the same pictures, if in another order.
    shown = requests[0].pictures
    ready = await _pictures_inside(model, item, connection, shown)
    by_uri = dict(zip(shown, ready, strict=True))

    async def about(request: llm.Request) -> tuple[llm.Request, list[PredictedLabel], str]:
        said = await _chat(
            http,
            model,
            style,
            request.text,
            system=request.system,
            schema=request.schema,
            picture=picture,
            inside=[by_uri[uri] for uri in request.pictures],
            plan=plan,
        )
        try:
            return request, llm.read(request, said, size), ""
        except llm.Unusable as exc:
            return request, [], f"{exc}. The model wrote: {llm.beginning(said)}"

    if plan.soon:
        found = await asyncio.gather(*(about(request) for request in requests))
    else:
        found = [await about(request) for request in requests]
    problem = next((why for *_, why in found if why), "")
    if all(why for *_, why in found):
        raise ModelError(problem)
    labels, orders = llm.join([(request, some) for request, some, _ in found], plan.questions)
    for question_id, is_same in orders.items():
        plan.note_order(question_id, is_same)
    return fit(plan.checker, labels, []), None


async def _ask_decision(
    http: httpx.AsyncClient,
    plan: Plan,
    item: Item,
    connection: StorageConnection | None,
    prompt: Prompt,
) -> list[PredictedLabel]:
    model = plan.model
    _refuse_unseen(model, item)
    rounds = decisions.build(
        plan.modality,
        item.content,
        questions=plan.questions,
        instructions=f"{plan.instructions}\n\n{prompt.text or ''}",
    )
    if not rounds:
        return []  # such as a question about responses, for a chat without any
    picture = None
    if plan.modality == Modality.IMAGE:
        picture = await _picture(model, item, connection)
    style = model.config["style"]
    found = []
    for asked in rounds:
        inside = await _pictures_inside(model, item, connection, asked.pictures)
        pictures = [picture] if picture else inside
        found.append(await _weigh(http, model, style, asked, pictures, plan))
    for question_id, is_same in decisions.orders(rounds, found).items():
        plan.note_order(question_id, is_same)
    return fit(plan.checker, decisions.read(rounds, found), [])


def fit(
    checker: SchemaChecker,
    labels: Sequence[PredictedLabel],
    hints: Sequence[ClassHint],
    modality: str | None = None,
) -> list[PredictedLabel]:
    """Return the labels that fit the label schema, after repairing what is easy to repair.

    The modality is that of the item: only in time series may a label be a moment.

    Raises:
        ModelError: If there were labels and none of them fits.
    """
    kept: list[PredictedLabel] = []
    answers: dict[tuple[str, str | None], PredictedLabel] = {}
    problem = ""
    for label in labels:
        try:
            _repair(checker, label, hints)
            label.data = checker.check(label, modality)
        except ValueError as exc:
            errors = getattr(exc, "errors", None)
            problem = problem or (errors()[0]["msg"] if errors else str(exc))
            continue
        if label.kind != Kind.ANSWER:
            kept.append(label)
            continue
        # Some models return a guess for every option. A question has one answer: the likeliest.
        place = (label.class_id, label.data.get("target"))
        if place not in answers or (label.confidence or 0) > (answers[place].confidence or 0):
            answers[place] = label
    if labels and not kept and not answers:
        raise ModelError(f"Nothing in the answer fits the label schema: {problem}")
    # That none of the options applies is an answer, but nothing that somebody could check.
    return [*kept, *(a for a in answers.values() if not is_empty(a.data["value"]))]


def is_sure(label: PredictedLabel, limits: Mapping[str, float], otherwise: float) -> bool:
    """Return whether a model is sure enough of a label, by the limit of its class or the other."""
    return label.confidence is None or label.confidence >= limits.get(label.class_id, otherwise)


def surest(labels: list[PredictedLabel], several: Collection[str]) -> list[PredictedLabel]:
    """Return the labels without what was found again under another wording of its class.

    several are the classes with more than one wording.
    """
    if not several:
        return labels
    kept: list[PredictedLabel] = []
    for label in sorted(labels, key=lambda one: -(one.confidence or 0)):
        is_known = label.class_id in several and any(
            one.class_id == label.class_id and _is_same_thing(one, label) for one in kept
        )
        if not is_known:
            kept.append(label)
    return kept


def _is_same_thing(a: PredictedLabel, b: PredictedLabel) -> bool:
    if a.kind == b.kind == Kind.SEGMENT:
        (a0, a1), (b0, b1) = ((x.data["start_ms"], x.data["end_ms"]) for x in (a, b))
        return min(a1, b1) - max(a0, b0) > _SAME_THING * min(a1 - a0, b1 - b0)
    if a.kind == b.kind == Kind.SPAN:  # one name, also when one of them took a word more
        in_one = a.data.get("target") == b.data.get("target")
        return in_one and max(a.data["start"], b.data["start"]) < min(a.data["end"], b.data["end"])
    is_area = {a.kind, b.kind} <= _AREAS and "keyframes" not in a.data and "keyframes" not in b.data
    if not is_area or a.data.get("page") != b.data.get("page"):
        return a.data == b.data
    return geometry.iou(a.kind, a.data, b.kind, b.data) > _SAME_THING


def _turned(kind: Kind, shape: dict[str, Any], other: Kind) -> dict[str, Any]:
    """Return the outline or the box of an area."""
    if other == Kind.POLYGON:
        return geometry.to_polygon(kind, shape, tolerance=1)
    x0, y0, x1, y1 = geometry.bounds_of(kind, shape)
    return {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}


def _who_speaks(schema: LabelSchema, able: Collection[str], voice: int | None) -> str:
    """Return the class of what somebody says, by the number of the voice, or "" for nobody yet.

    Speaker 1 and Speaker 2 only tell voices apart, so the first voice is the first of them. Which
    voice is the agent and which the customer, a person has to say.
    """
    numbered = [c for c in schema.numbered if c in able]
    if numbered:
        return numbered[voice - 1] if voice and voice <= len(numbered) else ""
    names = {c.id: {c.id.casefold(), c.name.casefold()} for c in schema.classes if c.id in able}
    return next((id_ for id_, own in names.items() if "speech" in own), "")


def _repair(checker: SchemaChecker, label: PredictedLabel, hints: Sequence[ClassHint]) -> None:
    """Fill in the class it has to be, turn it into an allowed shape, drop bad attributes."""
    if not label.class_id:
        able = [h.id for h in hints if _can_become([label.kind], h.kinds)]
        is_one_of_many = label.kind == Kind.SEGMENT and len(able) > 1
        label.class_id = (
            _who_speaks(checker.schema, able, label.data.get("voice"))
            if is_one_of_many
            else next(iter(able), "")
        )
    owner = checker.classes.get(label.class_id)
    if owner is None:
        return
    allowed = {str(k) for k in owner.kinds}
    if label.kind not in allowed and label.kind in _TURNS_INTO:
        other = next((k for k in (Kind.POLYGON, Kind.BBOX) if k in allowed), None)
        if other and "keyframes" in label.data:
            for keyframe in label.data["keyframes"]:
                if keyframe.get("shape"):
                    keyframe["shape"] = _turned(label.kind, keyframe["shape"], other)
        elif other:
            page = {"page": label.data["page"]} if label.data.get("page") is not None else {}
            label.data = _turned(label.kind, label.data, other) | page
        label.kind = other or label.kind
    good = {}
    for name, value in label.attributes.items():
        try:
            checker.check_attributes(owner, {name: value})
        except ValueError:
            continue
        good[name] = value
    label.attributes = good
