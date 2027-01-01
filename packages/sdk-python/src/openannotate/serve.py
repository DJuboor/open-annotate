"""Your own model as a model server: a function goes in, suggestions in the editor come out.

A second function lets it learn from what people finish. A function that answers messages is
somebody to talk with while labeling.
"""

import base64
import hmac
import inspect
import io
import json
import tempfile
import threading
import traceback
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import chain
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from pydantic import ValidationError

from openannotate import files
from openannotate.data import plain
from openannotate.labels import Label, as_labels
from openannotate.protocol import (
    Capabilities,
    Capability,
    ClassHint,
    ItemRef,
    LearnRequest,
    PredictedLabel,
    PredictRequest,
    PredictResponse,
    ReplyPiece,
    ReplyRequest,
)

_LARGEST_REQUEST = 64 * 1024 * 1024


class ModelServer(ThreadingHTTPServer):
    """A model server that is running. Close it with close(), or use it with `with`."""

    daemon_threads = True
    request_queue_size = 128  # with the usual 5, connections break off when many are asked at once

    @property
    def url(self) -> str:
        """Its address on this computer."""
        return f"http://127.0.0.1:{self.server_port}"

    def close(self) -> None:
        """Stop answering."""
        self.shutdown()
        self.server_close()

    def __exit__(self, *_: object) -> None:
        self.close()


@dataclass(frozen=True)
class Example:
    """An item that people finished, for a model to learn from.

    Attributes:
        item: The item, in the form that the model takes.
        labels: Its final labels.
    """

    item: Any
    labels: list[Label]

    @property
    def answers(self) -> dict[str, Any]:
        """The answers about the whole item: options by id, by the id of their question."""
        whole = [x for x in self.labels if x.kind == "answer" and not x.data.get("target")]
        return {x.class_id: x.value for x in whole}


def serve(
    model: Callable[..., Any],
    *,
    takes: str,
    makes: str | Sequence[str] = "answer",
    name: str | None = None,
    port: int = 8009,
    host: str = "127.0.0.1",
    api_key: str | None = None,
    interactive: bool = True,
    learn: Callable[[list[Example]], Any] | None = None,
    background: bool = False,
) -> ModelServer:
    """Serve a function as a model that suggests labels.

    The function gets one item and returns its labels: made with oa.box, oa.span and so on, or
    answers as {"topic": "delivery"}. Classes, questions and options go by id or name. A picture
    comes as an image of Pillow, a text as str, a chat as dict, and a sound, video or document as
    the Path of a file. Recordings over time, point clouds and medical images come as arrays: see
    Series, Points, Drive and Volume in openannotate.files. With a second parameter it also gets
    the request: classes, prompt, min_confidence.

    >>> def topic(text):
    ...     return oa.answer("Topic", "Delivery" if "parcel" in text else "Quality", confidence=0.9)
    >>> server = oa.serve(topic, takes="text", port=0, background=True)
    >>> model = client.models.connect("keywords", server.url)
    >>> project.suggest(model).result["labeled"]
    2
    >>> server.close()

    With learn, it gets better while people label. That function gets what people finished as a
    list of examples, a few at a time and the oldest first. When a project has it learn along, it
    is told of everything finished so far, then of whatever is finished next, and it is asked
    about open items again.

    >>> seen = {}
    >>> def remember(examples):
    ...     seen.update({e.item: e.answers["topic"] for e in examples})
    >>> server = oa.serve(
    ...     lambda text: {"topic": seen[text]} if text in seen else None,
    ...     takes="text", name="memory", learn=remember, port=0, background=True,
    ... )
    >>> project.teach(client.models.connect("memory", server.url))
    >>> server.close()

    With makes="reply" people talk with it in projects of conversations. It gets the messages so
    far, as dicts with role and content, and returns its answer, or yields it piece by piece.

    >>> def parrot(messages):
    ...     for word in messages[-1]["content"].split():
    ...         yield word.upper() + " "
    >>> server = oa.serve(parrot, takes="chat", makes="reply", port=0, background=True)
    >>> client.models.connect("parrot", server.url).capabilities[0]["task"]
    'reply'
    >>> server.close()

    Args:
        model: The function. Several threads may call it at once.
        takes: image, text, chat, audio, video, document, series, pointcloud or volume.
        makes: What it returns: answer, or the kinds of marks, such as bbox, mask, span. Or reply,
            for the next message of a chat.
        name: How the model is called. By default as the function.
        port: Where to listen. 0 takes any free one.
        host: 0.0.0.0 lets other computers ask. Then set an api_key.
        api_key: What the server of OpenAnnotate has to send, the same as in its connection.
        interactive: It answers fast enough to be asked while somebody labels.
        learn: Learns from examples of what people finished. It can get one twice, when somebody
            changed the labels or when it failed.
        background: Return at once, for notebooks. Otherwise this runs until it is stopped.
    """
    kinds = [makes] if isinstance(makes, str) else list(makes)
    if "reply" in kinds and (takes != "chat" or len(kinds) > 1):
        raise ValueError('A function that makes "reply" takes "chat", and makes nothing else')
    server = ModelServer((host, port), _Handler)
    server.model = _Served(  # type: ignore[attr-defined]
        model,
        takes,
        kinds,
        name or getattr(model, "__name__", "model"),
        api_key,
        interactive,
        learn,
    )
    if background:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server
    print(
        f"{server.model.name} answers at http://{host}:{server.server_port}. Stop it with Ctrl+C."
    )  # type: ignore[attr-defined]
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
    return server


class _Served:
    """The function, and how to call it."""

    def __init__(
        self,
        model: Callable[..., Any],
        takes: str,
        kinds: list[str],
        name: str,
        api_key: str | None,
        interactive: bool,
        learn: Callable[[list[Example]], Any] | None,
    ) -> None:
        self._model, self._takes, self.name, self.api_key = model, takes, name, api_key
        self._learn = learn
        wanted = inspect.signature(model).parameters.values()
        places = [p for p in wanted if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
        self._wants_request = len([p for p in places if p.default is p.empty]) > 1
        marks = [k for k in kinds if k not in ("answer", "reply")]
        tasks: list[tuple[str, list[str]]] = [("reply", [])] if "reply" in kinds else []
        tasks += [("classify", ["answer"])] if "answer" in kinds else []
        tasks += [("transcribe" if marks == ["segment"] else "detect", marks)] if marks else []
        self.capabilities = Capabilities(
            capabilities=[
                Capability(
                    task=task,  # type: ignore[arg-type]
                    modalities=[takes],
                    kinds=made,
                    interactive=interactive,
                    model=name,
                )
                for task, made in tasks
            ],
            learns=learn is not None,
        )

    def predict(self, request: PredictRequest) -> PredictResponse:
        """Ask the function, and name classes as the request does."""
        with tempfile.TemporaryDirectory() as folder:
            args = [self._open(request.item, Path(folder))]
            args += [request] if self._wants_request else []
            labels = as_labels(self._model(*args))
        ids = {
            word.casefold(): hint
            for hint in reversed(request.classes)
            for word in (hint.name, hint.id)
        }
        found = []
        for label in labels:
            hint = ids.get(label.class_id.casefold())
            sure = label.confidence is None or label.confidence >= request.min_confidence
            if hint is None or not sure:  # nobody asked for it
                continue
            data = label.data
            if label.kind == "answer":
                data = data | {"value": _option(hint, label.value)}
            found.append(
                PredictedLabel(
                    class_id=hint.id,
                    kind=label.kind,
                    data=data,
                    attributes=label.attributes,
                    confidence=label.confidence,
                )
            )
        text = " ".join(
            x.data["text"] for x in labels if x.kind == "segment" and x.data.get("text")
        )
        return PredictResponse(labels=found, text=text or None)

    def reply(self, request: ReplyRequest) -> Iterator[str]:
        """Ask the function for the next message, and yield it as it comes."""
        said = self._model(request.messages, *([request] if self._wants_request else []))
        if isinstance(said, str):
            yield said
            return
        if not isinstance(said, Iterable):
            raise TypeError(f"{self.name} returned {type(said).__name__} and not text")
        yield from said

    def learn(self, request: LearnRequest) -> None:
        """Hand over what people finished."""
        assert self._learn is not None
        with tempfile.TemporaryDirectory() as folder:
            examples = []
            for n, given in enumerate(request.examples):
                place = Path(folder) / str(n)
                place.mkdir()
                plain = [label.model_dump(exclude={"id", "model"}) for label in given.labels]
                labels = [Label.model_validate(label) for label in plain]
                examples.append(Example(self._open(given.item, place), labels))
            self._learn(examples)

    def _open(self, item: ItemRef, folder: Path) -> Any:
        """Return an item in the form that the function takes."""
        if self._takes == "chat":
            return item.content
        if self._takes == "text" and item.content:
            return item.content.get("text", "")
        if item.url is None:
            raise ValueError("this item has no file")
        if item.url.startswith("data:"):
            content = base64.b64decode(item.url.partition(",")[2])
        else:
            if not item.url.startswith(("http://", "https://")):
                raise ValueError("the address of this file is not http")
            try:
                with urllib.request.urlopen(item.url, timeout=60) as answer:  # noqa: S310  # checked
                    content = answer.read()
            except urllib.error.HTTPError:
                raise
            except urllib.error.URLError as exc:
                raise ConnectionError(
                    f"This computer cannot reach {urlsplit(item.url).hostname}, where the file is. "
                    "Set OA_INTERNAL_URL of OpenAnnotate to an address that it reaches."
                ) from exc
        if self._takes == "text":
            return content.decode("utf-8", "replace")
        if self._takes == "image":
            from PIL import Image, ImageOps

            # Labels count pixels of the image as people see it.
            return ImageOps.exif_transpose(Image.open(io.BytesIO(content))).convert("RGB")
        if (arrays := files.read(content)) is not None:
            return arrays
        name = Path(item.url.partition("?")[0]).name or "file"
        path = folder / name
        path.write_bytes(content)
        return path


def _option(hint: ClassHint, value: Any) -> Any:
    """Return an option by its id when it was named in another way."""
    if isinstance(value, list):
        return [_option(hint, one) for one in value]
    if not isinstance(value, str) or value in hint.options:
        return value
    from openannotate.schema import slug

    by_name = {slug(o): o for o in hint.options}
    return by_name.get(slug(value), value)


class _Handler(BaseHTTPRequestHandler):
    server: ModelServer

    def do_GET(self) -> None:  # the name http.server calls
        served: _Served = self.server.model  # type: ignore[attr-defined]
        if self.path == "/healthz":
            self._answer(200, {"ok": True})
        elif self._may_ask(served):
            if self.path == "/capabilities":
                self._answer(200, served.capabilities.model_dump(mode="json"))
            else:
                self._answer(404, {"detail": f"{self.path} is not part of the protocol"})

    def do_POST(self) -> None:
        served: _Served = self.server.model  # type: ignore[attr-defined]
        size = int(self.headers.get("Content-Length") or 0)
        if size > _LARGEST_REQUEST:
            self.close_connection = True
            self._answer(413, {"detail": "This request is too large"})
            return
        body = self.rfile.read(size)
        if not self._may_ask(served):
            return
        learns = self.path == "/learn" and served.capabilities.learns
        replies = served.capabilities.capabilities[0].task == "reply"
        if self.path != ("/reply" if replies else "/predict") and not learns:
            only = "answers messages" if replies else "suggests labels"
            self._answer(404, {"detail": f"{served.name} only {only}"})
            return
        try:
            if replies:
                self._stream(served.reply(ReplyRequest.model_validate_json(body)))
                return
            if learns:
                served.learn(LearnRequest.model_validate_json(body))
                self._answer(200, {})
                return
            answer = served.predict(PredictRequest.model_validate_json(body))
        except ValidationError as exc:
            self._answer(422, {"detail": str(exc)})
        except Exception as exc:  # whatever the model raises is shown to the person who asked
            traceback.print_exc()
            self._answer(500, {"detail": f"{type(exc).__name__}: {exc}"})
        else:
            self._answer(200, answer.model_dump())

    def _stream(self, said: Iterator[str]) -> None:
        """Send an answer in pieces. What goes wrong before the first one is an ordinary error."""
        first = next(said, "")
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        try:
            for text in chain([first], said):
                self._piece(ReplyPiece(text=text))
            self._piece(ReplyPiece(done=True))
        except (BrokenPipeError, ConnectionResetError):
            pass  # nobody waits for the rest any more
        except Exception as exc:  # as in do_POST
            traceback.print_exc()
            self._piece(ReplyPiece(detail=f"{type(exc).__name__}: {exc}"))

    def _piece(self, piece: ReplyPiece) -> None:
        self.wfile.write(piece.model_dump_json(exclude_defaults=True).encode() + b"\n")
        self.wfile.flush()

    def _may_ask(self, served: _Served) -> bool:
        given = self.headers.get("Authorization", "").removeprefix("Bearer ")
        if served.api_key is None or hmac.compare_digest(given.encode(), served.api_key.encode()):
            return True
        self._answer(401, {"detail": "The API key is wrong"})
        return False

    def _answer(self, status: int, body: dict[str, Any]) -> None:
        content = json.dumps(body, default=plain).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def log_message(self, *_: object) -> None:
        """Stay quiet: errors are printed where they happen."""
