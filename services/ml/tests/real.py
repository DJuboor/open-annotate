"""Try the real models on your own files: time every request and draw the answers.

    openannotate-ml download
    python tests/real.py --image street.jpg --names "person, car" --click 420,310 \
        --video walk.mp4 --box 200,120,80,200 --sound talk.mp3 --out answers

Not part of the test run, because it needs the models. It starts the server, sends it requests
the way OpenAnnotate does, and writes pictures to the folder given with --out.
"""

import argparse
import colorsys
import importlib.util
import os
import socket
import subprocess
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import numpy as np
from PIL import Image, ImageDraw

GEOMETRY = Path(__file__).parents[2] / "api" / "openannotate_server" / "geometry.py"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", type=Path)
    parser.add_argument("--names", default="person")
    parser.add_argument("--click", help="x,y in the image")
    parser.add_argument("--video", type=Path)
    parser.add_argument("--box", help="x,y,width,height in the first frame")
    parser.add_argument("--frames", type=int, default=100)
    parser.add_argument("--sound", type=Path)
    parser.add_argument("--out", type=Path, default=Path("answers"))
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True)

    with Server() as server:
        if args.image:
            try_image(server, args)
        if args.video:
            try_video(server, args)
        if args.sound:
            answer = server.ask("transcribe", args.sound, "audio")
            for label in answer["labels"]:
                data = label["data"]
                print(f"  {data['start_ms']} to {data['end_ms']} ms: {data['text']}")
        print(server.http.get("/healthz").json())
        for one in server.http.get("/capabilities").json()["capabilities"]:
            print(f"  {one['task']:<11} interactive={one['interactive']}")


def try_image(server: "Server", args: argparse.Namespace) -> None:
    names = [name.strip() for name in args.names.split(",")]
    if args.click:
        x, y = map(float, args.click.split(","))
        for kind in ("mask", "polygon"):
            for _ in range(3):
                answer = server.ask(
                    "segment",
                    args.image,
                    "image",
                    prompt={"points": [[x, y, 1]]},
                    classes=[{"id": "a", "name": "a", "kinds": [kind]}],
                )
            draw(args.image, answer["labels"], args.out / f"click-{kind}.png", [(x, y)])
    if server.can("detect"):
        for kind in ("bbox", "polygon"):
            classes = [{"id": n, "name": n, "kinds": [kind]} for n in names]
            for _ in range(2):
                answer = server.ask("detect", args.image, "image", classes=classes)
            draw(args.image, answer["labels"], args.out / f"detect-{kind}.png")
    if server.can("embed"):
        start = time.perf_counter()
        body = {"images": [server.link(args.image)] * 16, "texts": names}
        answer = server.http.post("/embed", json=body).json()
        print(f"embed, 16 images and {len(names)} texts: {time.perf_counter() - start:.2f} s")
        for name, vector in zip(names, answer["texts"], strict=True):
            print(f"  {np.dot(vector, answer['images'][0]):.3f} {name}")
    if server.can("ocr"):
        answer = server.ask("ocr", args.image, "image")
        draw(args.image, answer["labels"], args.out / "ocr.png")


def try_video(server: "Server", args: argparse.Namespace) -> None:
    geometry = module_of(GEOMETRY)
    box = [float(n) for n in args.box.split(",")]
    for kind in ("bbox", "polygon", "mask"):
        prompt = {"box": box, "frame": 0, "track_to": args.frames - 1}
        classes = [{"id": "a", "name": "a", "kinds": [kind]}]
        [label] = server.ask("track", args.video, "video", prompt=prompt, classes=classes)["labels"]
        kept = [k["frame"] for k in label["data"]["keyframes"]]
        print(f"  {len(kept)} keyframes: {kept}")
        shown = [round(i * (args.frames - 1) / 5) for i in range(6)]
        for frame in shown:
            at = geometry.shape_at(label["data"], frame)
            still = args.out / "frame.png"
            choose = f"select=eq(n\\,{frame})"
            command = ["ffmpeg", "-loglevel", "error", "-y", "-i", str(args.video), "-vf", choose]
            subprocess.run([*command, "-frames:v", "1", str(still)], check=True)
            labels = [{**label, "data": at[0]}] if at else []
            draw(still, labels, args.out / f"track-{kind}-{frame:04}.png")


class Server:
    """The model server on a free port, and a server for the files next to it."""

    def __init__(self) -> None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        handler = partial(SimpleHTTPRequestHandler, directory="/")
        SimpleHTTPRequestHandler.log_message = lambda *args: None
        self._files = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        program = str(Path(sys.executable).with_name("openannotate-ml"))
        command = [program, "serve", "--port", str(port)]
        self._process = subprocess.Popen(
            command, env={**os.environ, "OA_ML_ALLOWED_HOSTS": "127.0.0.1"}
        )
        self.http = httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=600)

    def __enter__(self) -> "Server":
        threading.Thread(target=self._files.serve_forever, daemon=True).start()
        while self._process.poll() is None:
            try:
                self.http.get("/healthz")
                return self
            except httpx.ConnectError:
                time.sleep(0.2)
        raise SystemExit("the server did not start")

    def __exit__(self, *_: object) -> None:
        self._process.terminate()
        self._process.wait()
        self._files.shutdown()

    def can(self, task: str) -> bool:
        able = self.http.get("/capabilities").json()["capabilities"]
        return any(one["task"] == task for one in able)

    def link(self, path: Path) -> str:
        return f"http://127.0.0.1:{self._files.server_port}{path.resolve()}"

    def ask(self, task: str, path: Path, modality: str, **request: object) -> dict:
        item = {"id": path.name, "modality": modality, "media_type": "", "url": self.link(path)}
        start = time.perf_counter()
        response = self.http.post("/predict", json={"task": task, "item": item, **request})
        seconds = time.perf_counter() - start
        if response.status_code != 200:
            raise SystemExit(f"{task}: {response.status_code} {response.text}")
        print(f"{task}: {seconds:.2f} s, {len(response.json()['labels'])} labels")
        return response.json()


def draw(path: Path, labels: list[dict], out: Path, points: list | None = None) -> None:
    geometry = module_of(GEOMETRY)
    image = Image.open(path).convert("RGB")
    names = sorted({label["class_id"] for label in labels})
    colors = {
        name: tuple(int(255 * c) for c in colorsys.hsv_to_rgb(i / max(len(names), 1), 1, 1))
        for i, name in enumerate(names)
    }
    pixels = np.array(image)
    for label in labels:
        if label["kind"] in ("mask", "polygon"):
            inside = geometry.rasterize(label["kind"], label["data"], pixels.shape[:2])
            pixels[inside] = pixels[inside] * 0.5 + np.array(colors[label["class_id"]]) * 0.5
    pen = ImageDraw.Draw(image := Image.fromarray(pixels))
    for label in labels:
        color = colors[label["class_id"]]
        if label["kind"] == "polygon":
            for ring in label["data"]["rings"]:
                pen.polygon([tuple(p) for p in ring], outline="white")
                for x, y in ring:
                    pen.rectangle([x - 1, y - 1, x + 1, y + 1], fill="black")
        x0, y0, x1, y1 = geometry.bounds_of(label["kind"], label["data"])
        if label["kind"] == "bbox":
            pen.rectangle([x0, y0, x1, y1], outline=color, width=3)
        text = label["attributes"].get("text") or label["class_id"]
        pen.text(
            (x0 + 3, y0 + 3),
            f"{text} {label['confidence']:.2f}",
            fill="white",
            stroke_width=2,
            stroke_fill="black",
        )
    for x, y in points or []:
        pen.ellipse([x - 5, y - 5, x + 5, y + 5], fill="red", outline="white")
    image.save(out)


def module_of(path: Path):
    spec = importlib.util.spec_from_file_location("geometry", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


if __name__ == "__main__":
    main()
