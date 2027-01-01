"""Measures a model server at work: how much it does in an hour, and how long somebody who clicks waits meanwhile.

    uv run --project ../services/api python models.py --pictures 1000 --speech 60 --pages 200

It asks as a run over a project does, as many items at once as the server wants. Every few seconds somebody clicks on an
object in a picture that the server has not seen. The pictures, voices and invoices are the samples that come with the
product, as often as needed, or your own pictures. README.md has the results, and how to send us yours.
"""

import argparse
import functools
import itertools
import json
import platform
import random
import statistics
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
import openannotate_server
import pypdfium2
from PIL import Image

SAMPLES = Path(openannotate_server.__file__).parent / "samples"
NAMES = ("car", "bus", "person", "bicycle", "traffic light", "boat", "umbrella", "handbag")
TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}
AT_ONCE = 8  # of a server that does not say how many it wants
Ask = Callable[[int], tuple[float, int]]  # about the item with a number
PAUSE = 3  # seconds from an answer to the next click


class Quiet(SimpleHTTPRequestHandler):
    """Serves the files without writing a line for each."""

    def log_message(self, *args: Any) -> None:
        """Say nothing."""


class Server:
    """The model server that is measured."""

    def __init__(self, address: str, key: str | None, files: str) -> None:
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        self._http = httpx.Client(base_url=address, headers=headers, timeout=None)
        self._files = files
        answer = self._http.get("/capabilities")
        answer.raise_for_status()
        self.can = {c["task"]: c for c in answer.json()["capabilities"] if not c.get("id")}

    def about(self) -> dict[str, Any]:
        """Return what the server says about its device and its memory."""
        return self._http.get("/healthz").json()

    def ask(self, task: str, name: str, item: dict[str, Any], **more: Any) -> tuple[float, int]:
        """Ask about a file. Returns the seconds until the answer, and how many labels it has."""
        began = time.perf_counter()
        body = {"task": task, "item": {"id": name, "url": f"{self._files}/{quote(name)}"} | item, **more}
        answer = self._http.post("/predict", json=body)
        if answer.status_code != 200:
            raise SystemExit(f"{task} failed: {answer.text}")
        return time.perf_counter() - began, len(answer.json()["labels"])


class Clicks:
    """Somebody who clicks on an object, waits for its outline, and goes to the next picture."""

    def __init__(self, server: Server, pictures: list[tuple[str, dict[str, Any]]]) -> None:
        self._server, self._pictures, self._over = server, pictures, threading.Event()
        self.waited: list[float] = []
        self._thread = threading.Thread(target=self._go)

    def _go(self) -> None:
        for n in itertools.count():
            name, item = random.choice(self._pictures)
            at = [random.uniform(0.3, 0.7) * item[side] for side in ("width", "height")]
            unseen = item | {"id": f"click {time.time()} {n}"}
            seconds, _ = self._server.ask("segment", name, unseen, prompt={"points": [[*at, 1]]})
            self.waited.append(seconds)
            if self._over.wait(PAUSE):
                return

    def __enter__(self) -> "Clicks":
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._over.set()
        self._thread.join()


def measure(server: Server, task: str, ask: Ask, count: int, size: int, clicks: Any) -> dict[str, Any]:
    """Ask about many items, as many at once as the server wants, and return the numbers.

    size is how many minutes or pages an item has, which are counted then.
    """
    at_once = server.can[task].get("at_once") or AT_ONCE
    ask(-1)  # loads the model
    began = time.perf_counter()
    with clicks as somebody, ThreadPoolExecutor(at_once) as pool:
        answers = list(pool.map(ask, range(count)))
        seconds = time.perf_counter() - began
    waited = sorted(somebody.waited) if somebody else []
    return {
        "items": count * size,
        "labels": sum(found for _, found in answers),
        "seconds": round(seconds, 1),
        "items_per_hour": round(count * size / seconds * 3600),
        "at_once": at_once,
        "clicks": len(waited),
        "click_waits_median": round(statistics.median(waited), 2) if waited else None,
        "click_waits_longest": round(waited[-1], 2) if waited else None,
        "memory_mb": server.about().get("memory_mb"),
    }


def long_recording(folder: Path, minutes: int) -> str:
    """Write a recording with the voices of the samples again and again."""
    voices = itertools.cycle(sorted((SAMPLES / "voices").glob("*.mp3")))
    parts = folder / "voices.txt"
    parts.write_text("".join(f"file '{next(voices)}'\n" for _ in range(minutes * 30)))  # each is longer than 2 s
    command = ["ffmpeg", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(parts), "-t", str(minutes * 60)]
    subprocess.run([*command, "-ac", "1", str(folder / "speech.mp3")], check=True)
    return "speech.mp3"


def long_document(folder: Path, pages: int) -> str:
    """Write a PDF with the invoices of the samples again and again."""
    document = pypdfium2.PdfDocument.new()
    invoices = itertools.cycle(sorted((SAMPLES / "invoices").glob("*.pdf")))
    while len(document) < pages:
        with pypdfium2.PdfDocument(next(invoices)) as invoice:
            document.import_pages(invoice, list(range(min(len(invoice), pages - len(document)))))
    document.save(folder / "pages.pdf")
    return "pages.pdf"


def main() -> None:
    """Measure what was asked for, and print it."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--server", default="http://127.0.0.1:8090", help="the model server")
    parser.add_argument("--key", help="its OA_ML_KEY")
    parser.add_argument("--pictures", type=int, default=1000, help="how many, with boxes and with outlines")
    parser.add_argument("--folder", type=Path, default=SAMPLES / "street", help="your own pictures")
    parser.add_argument("--speech", type=int, default=0, metavar="MINUTES", help="how long the recording is")
    parser.add_argument("--pages", type=int, default=0, help="how many pages the document has")
    parser.add_argument("--host", default="127.0.0.1", help="this machine, as the model server reaches it")
    parser.add_argument("--no-clicks", action="store_true", help="nobody clicks meanwhile")
    parser.add_argument("--json", type=Path, help="write the numbers here as well")
    args = parser.parse_args()

    with tempfile.TemporaryDirectory() as name:
        folder = Path(name)
        pictures = []
        for path in sorted(args.folder.iterdir()):
            if path.suffix.lower() in TYPES:
                (folder / path.name).symlink_to(path.resolve())
                with Image.open(path) as picture:
                    size = {"width": picture.width, "height": picture.height}
                pictures.append((path.name, size | {"modality": "image", "media_type": TYPES[path.suffix.lower()]}))
        if not pictures:
            raise SystemExit(f"There is no picture in {args.folder}.")
        listen = "127.0.0.1" if args.host == "127.0.0.1" else ""
        web = ThreadingHTTPServer((listen, 0), functools.partial(Quiet, directory=name))
        threading.Thread(target=web.serve_forever, daemon=True).start()
        server = Server(args.server, args.key, f"http://{args.host}:{web.server_port}")
        numbers: dict[str, Any] = {"machine": platform.platform(), "server": server.about(), "models": {}}

        def run(what: str, task: str, ask: Ask, count: int = 1, size: int = 1) -> None:
            nobody = args.no_clicks or "segment" not in server.can
            found = measure(server, task, ask, count, size, nullcontext() if nobody else Clicks(server, pictures))
            numbers[what] = found
            numbers["models"][task] = server.can[task]["model"]
            waits = "nobody clicked"
            if found["clicks"]:
                waits = f"a click waits {found['click_waits_median']} s, at most {found['click_waits_longest']} s"
            print(f"{what:<22} {found['items_per_hour']:>7,} an hour, {found['labels']:,} labels. {waits}", flush=True)

        def look(kind: str, n: int) -> tuple[float, int]:
            name, item = pictures[n % len(pictures)]
            classes = [{"id": name_, "name": name_, "kinds": [kind]} for name_ in NAMES]
            unseen = item | {"id": f"{kind} {time.time()} {n}"}
            return server.ask("detect", name, unseen, classes=classes, is_run=True)

        if args.pictures and "detect" in server.can:
            run("pictures, boxes", "detect", functools.partial(look, "bbox"), args.pictures)
            if "polygon" in server.can["detect"]["kinds"]:
                run("pictures, outlines", "detect", functools.partial(look, "polygon"), args.pictures)
        if args.speech and "transcribe" in server.can:
            recording = long_recording(folder, args.speech)
            sound = {"modality": "audio", "media_type": "audio/mpeg", "duration_ms": args.speech * 60_000}
            whole = {"min_confidence": 0, "is_run": True}

            def listen_to(n: int) -> tuple[float, int]:
                if n < 0:  # a few seconds are enough to load the model
                    return server.ask("transcribe", recording, sound, prompt={"start_ms": 0, "end_ms": 5000})
                return server.ask("transcribe", recording, sound, **whole)

            run("minutes of speech", "transcribe", listen_to, size=args.speech)
        if args.pages and {"ocr", "layout"} & server.can.keys():
            document = long_document(folder, args.pages)
            pdf = {"modality": "document", "media_type": "application/pdf"}

            def read(task: str, n: int) -> tuple[float, int]:
                return server.ask(task, document, pdf, is_run=True, prompt={"page": 0} if n < 0 else {})

            if "ocr" in server.can:
                run("pages of a PDF", "ocr", functools.partial(read, "ocr"), size=args.pages)
            if "layout" in server.can:
                run("pages into blocks", "layout", functools.partial(read, "layout"), size=args.pages)
    if args.json:
        args.json.write_text(json.dumps(numbers, indent=2))


if __name__ == "__main__":
    main()
