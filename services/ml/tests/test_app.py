"""Every task from the request to the label, with small random models behind it."""

import itertools
import subprocess
import threading
import wave
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pypdfium2
import pytest
from PIL import Image, ImageDraw, ImageFont

from openannotate_ml.detect import Detector

BOX = {"box": [20, 20, 60, 50]}


@pytest.fixture
def picture(files):
    """A picture of 160 by 120 pixels, as an item."""
    image = Image.fromarray(np.random.default_rng(1).integers(0, 255, (120, 160, 3), np.uint8))
    image.save(files.folder / "a.png")
    return item(files, "a.png", "image", "image/png")


@pytest.fixture
def video(files):
    """A video of 40 frames, 160 by 120 pixels, in which a counter moves, as an item."""
    make_video(files.folder / "a.mp4")
    return item(files, "a.mp4", "video", "video/mp4")


def make_video(path, *options):
    source = "testsrc=size=160x120:rate=10:duration=4"
    command = ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", source, *options]
    subprocess.run([*command, "-pix_fmt", "yuv420p", str(path)], check=True)


def item(files, name, modality, media_type):
    return {"id": name, "modality": modality, "media_type": media_type, "url": files.url(name)}


def ask(client, task, item, **request):
    response = client.post("/predict", json={"task": task, "item": item, **request})
    assert response.status_code == 200, response.text
    return response.json()


def named(*kinds, **hint):
    return [{"id": "thing", "name": "cat", "kinds": kinds, **hint}]


@pytest.mark.parametrize("kind", ["mask", "polygon", "bbox"])
def test_a_click_gives_the_kind_the_class_takes(start, picture, contract, geometry, kind):
    """Given a class that takes one kind, a prompt gives a label of that kind in pixels."""
    [label] = ask(start(), "segment", picture, prompt=BOX, classes=named(kind))["labels"]

    assert (label["class_id"], label["kind"]) == ("thing", kind)
    contract.parse_payload(contract.Kind(kind), label["data"])
    if kind == "mask":
        assert label["data"]["size"] == [120, 160]
    x0, y0, x1, y1 = geometry.bounds_of(kind, label["data"])
    assert 0 <= x0 < x1 <= 160 and 0 <= y0 < y1 <= 120


def test_the_second_click_on_an_image_does_not_read_it_again(start, picture, files):
    """Given an image that was clicked, the next click neither downloads nor encodes it."""
    client = start()
    ask(client, "segment", picture, prompt={"points": [[80, 60, 1]]})
    ask(client, "segment", picture | {"url": None}, prompt={"points": [[80, 60, 1], [5, 5, 0]]})
    assert files.requests == ["/a.png"]


def test_labels_are_in_pixels_of_the_original(start, picture):
    """Given a link to a small copy of an image, the mask has the size of the original."""
    original = picture | {"width": 1600, "height": 1200}
    prompt = {"box": [200, 200, 600, 500]}
    [large] = ask(start(), "segment", original, prompt=prompt, classes=named("mask"))["labels"]
    assert large["data"]["size"] == [1200, 1600]


def test_a_prompt_must_point_at_something(start, picture):
    """Given only a point that is not on the object, the answer says what to do."""
    body = {"task": "segment", "item": picture, "prompt": {"points": [[5, 5, 0]]}}
    response = start().post("/predict", json=body)
    assert response.status_code == 422
    assert response.json() == {"detail": "Click on the object or draw a box around it first."}


@pytest.mark.parametrize("kind", ["bbox", "polygon", "mask"])
def test_objects_are_found_by_name(start, picture, contract, kind):
    """Given two classes, every object has the id of one of them and the kind it takes."""
    classes = [*named(kind), {"id": "light", "name": "traffic light", "kinds": [kind]}]
    answer = ask(start(), "detect", picture, classes=classes, min_confidence=0)
    assert {label["class_id"] for label in answer["labels"]} == {"thing", "light"}
    for label in answer["labels"]:
        assert label["kind"] == kind
        contract.parse_payload(contract.Kind(kind), label["data"])


def test_the_detector_gets_names_and_no_instructions(start, picture, monkeypatch):
    """Given a class with a short instruction for people, the detector looks for its name."""
    asked = []
    monkeypatch.setattr(Detector, "__call__", lambda _, __, names, *___: asked.append(names) or [])
    classes = named("bbox", description="Cars, vans and SUVs that carry people.")
    ask(start(), "detect", picture, classes=classes)
    assert asked == [["cat"]]


@pytest.mark.parametrize("kind", ["bbox", "polygon", "mask"])
def test_examples_give_labels_of_the_kind_that_is_wanted(start, picture, contract, kind):
    """Given a turned example, every answer is a label of the class, and boxes are turned, too."""
    prompt = {"examples": [{"x": 20, "y": 20, "w": 60, "h": 50, "r": 10}]}
    answer = ask(start(), "detect", picture, prompt=prompt, classes=named(kind), min_confidence=0)
    assert answer["labels"]
    for label in answer["labels"]:
        assert (label["class_id"], label["kind"]) == ("thing", kind)
        contract.parse_payload(contract.Kind(kind), label["data"])
    if kind == "bbox":
        assert all("r" in label["data"] for label in answer["labels"])


@pytest.mark.parametrize("kind", ["mask", "polygon", "bbox"])
@pytest.mark.parametrize("to", [30, 5])
def test_an_object_is_followed_through_a_video(start, video, contract, kind, to):
    """Given a box in frame 15, a track covers the frames up to track_to, in both directions."""
    prompt = {**BOX, "frame": 15, "track_to": to}
    [label] = ask(start(), "track", video, prompt=prompt, classes=named(kind))["labels"]
    track = contract.parse_payload(contract.Kind(kind), label["data"])
    assert min(15, to) <= track.keyframes[0].frame
    assert track.end_frame == max(15, to)


def test_a_track_ends_inside_the_video(start, video):
    """Given a frame that does not exist, the answer names the length of the video."""
    body = {"task": "track", "item": video, "prompt": {**BOX, "frame": 3, "track_to": 40}}
    response = start().post("/predict", json=body)
    assert response.status_code == 422
    assert response.json()["detail"] == "Frame 40 does not exist: the video has 40 frames."


def test_a_video_is_downloaded_once(start, video, files):
    """Given two questions about a video, its file is fetched for the first only."""
    client = start()
    ask(client, "segment", video, prompt={**BOX, "frame": 3})
    ask(client, "track", video, prompt={**BOX, "frame": 3, "track_to": 5})
    assert files.requests == ["/a.mp4"]


def test_images_and_texts_become_unit_vectors(start, picture, files):
    """Given a link that fails among good ones, its place holds null and the others a vector."""
    images = [files.url("a.png"), files.url("missing.png"), files.url("a.png")]
    body = {"images": images, "texts": ["A red car", "a red car", "snow"]}
    answer = start().post("/embed", json=body).json()

    first, missing, again = answer["images"]
    assert missing is None and first == pytest.approx(again, abs=1e-5)
    assert len(first) == 768 and np.linalg.norm(first) == pytest.approx(1, abs=1e-4)
    assert answer["texts"][0] == answer["texts"][1] != answer["texts"][2]
    assert answer["model"] == "siglip2-base-patch16-224"


def test_speech_becomes_segments_in_order(start, files, contract):
    """Given 65 seconds of sound, more than Whisper hears at once, segments cover it in order."""
    samples = np.random.default_rng(1).normal(0, 3000, 65 * 16000).astype(np.int16)
    with wave.open(str(files.folder / "a.wav"), "wb") as file:
        file.setparams((1, 2, 16000, 0, "NONE", ""))
        file.writeframes(samples.tobytes())
    sound = item(files, "a.wav", "audio", "audio/wav")
    prompt = {"start_ms": 2000, "end_ms": 64000}
    labels = ask(start(), "transcribe", sound, prompt=prompt, min_confidence=0)["labels"]

    segments = [contract.parse_payload(contract.Kind.SEGMENT, label["data"]) for label in labels]
    assert segments[0].start_ms >= 2000 and segments[-1].end_ms <= 64000
    assert segments[-1].end_ms > 32000  # past the first window
    assert all(a.end_ms <= b.start_ms for a, b in itertools.pairwise(segments))
    assert all(s.words for s in segments)  # the contract drops them where they do not fit


def test_text_is_read_from_pictures_and_pages(start, files, contract):
    """Given the same words in an image and on a page, both are read, in pixels and in points."""
    page = Image.new("RGB", (850, 1100), "white")
    font = ImageFont.load_default(40)
    ImageDraw.Draw(page).text((100, 200), "Invoice 20417", fill="black", font=font)
    page.save(files.folder / "a.png")
    page.save(files.folder / "a.pdf", resolution=100)
    client = start()

    image = ask(client, "ocr", item(files, "a.png", "image", "image/png"), classes=named("bbox"))
    [label] = image["labels"]
    assert image["text"] == label["attributes"]["text"] == "Invoice 20417"
    box = contract.parse_payload(contract.Kind.BBOX, label["data"])
    assert box.x == pytest.approx(100, abs=10) and box.y == pytest.approx(205, abs=12)

    pdf = item(files, "a.pdf", "document", "application/pdf")
    [label] = ask(client, "ocr", pdf, classes=named("polygon"))["labels"]
    outline = contract.parse_payload(contract.Kind.POLYGON, label["data"])
    assert outline.page == 0
    assert outline.rings[0][0][0] == pytest.approx(72, abs=10)  # 100 pixels at 100 per inch


def test_capabilities_say_what_is_there(start, tmp_path):
    """Given an installation without internet, only models whose files are there are offered."""
    offered = start().get("/capabilities").json()["capabilities"]
    [names] = [c for c in offered if c["modalities"] == ["text", "chat"]]
    assert (names["task"], names["kinds"]) == ("detect", ["span"])
    tasks = {c["task"]: c for c in offered if c != names}
    assert set(tasks) == {
        *("segment", "track", "detect", "embed", "transcribe", "ocr", "layout", "read")
    }
    assert tasks["segment"]["model"] == "sam2.1-hiera-tiny"
    assert tasks["segment"]["license"] == "Apache-2.0"
    assert not tasks["track"]["interactive"]  # too slow without a GPU
    assert tasks["transcribe"]["at_once"] == tasks["ocr"]["at_once"] == 2  # they take long

    alone = start(models_dir=tmp_path).get("/capabilities").json()["capabilities"]
    assert [c["task"] for c in alone] == ["ocr", "read"]  # it reads blocks that are drawn by hand


def test_without_the_segment_model_found_objects_are_boxes(start, picture):
    """Given no model for outlines, only boxes are offered, and a class that takes both gets one."""
    client = start(models={"segment": "off"})
    able = client.get("/capabilities").json()["capabilities"]
    offered = {c["task"]: c["kinds"] for c in able if "image" in c["modalities"]}
    assert {"segment", "track"}.isdisjoint(offered)
    assert offered["detect"] == ["bbox"]
    answer = ask(client, "detect", picture, classes=named("polygon", "bbox"), min_confidence=0)
    assert {label["kind"] for label in answer["labels"]} == {"bbox"}


def test_a_missing_model_is_not_downloaded_offline(start, picture, tmp_path, caplog):
    """Given no internet and no files, the log says how to get them and requests fail at once."""
    client = start(models_dir=tmp_path)
    assert "sam2.1-hiera-tiny is not in" in caplog.text
    assert "openannotate-ml download" in caplog.text
    body = {"task": "segment", "item": picture, "prompt": BOX}
    response = client.post("/predict", json=body)
    assert response.status_code == 422
    assert response.json() == {"detail": "This server has no model for segment."}


def test_many_requests_at_once_are_all_answered(start, picture):
    """Given 20 people who click at the same moment, everybody gets the same mask."""
    client = start()
    answers = []

    def click():
        answers.append(ask(client, "segment", picture, prompt=BOX))

    people = [threading.Thread(target=click) for _ in range(20)]
    for person in people:
        person.start()
    for person in people:
        person.join()
    assert len(answers) == 20 and all(answer == answers[0] for answer in answers)


def test_a_run_gets_the_same_answers_together_as_alone(start, files):
    """Given pictures that arrive at the same moment, each gets what it gets when it is alone."""
    client = start()
    pictures = []
    for n in range(6):
        size = (120, 160, 3) if n < 4 else (160, 120, 3)
        pixels = np.random.default_rng(n).integers(0, 255, size, np.uint8)
        Image.fromarray(pixels).save(files.folder / f"{n}.png")
        pictures.append(item(files, f"{n}.png", "image", "image/png"))

    def find(picture):
        # Two names for one class, as somebody may describe it in several ways.
        classes = [*named("bbox"), {"id": "thing", "name": "dog", "kinds": ["bbox"]}]
        found = ask(client, "detect", picture, classes=classes, min_confidence=0, is_run=True)
        assert {label["class_id"] for label in found["labels"]} == {"thing"}
        return sorted([*label["data"].values(), label["confidence"]] for label in found["labels"])

    alone = [find(picture) for picture in pictures]
    with ThreadPoolExecutor(6) as requests:
        together = list(requests.map(find, pictures))
    for one, other in zip(together, alone, strict=True):
        assert np.array(one) == pytest.approx(np.array(other), abs=0.05)


def test_pages_are_drawn_one_at_a_time(files, start):
    """Given a document of two pages, a prompt with a page reads only that one."""
    document = pypdfium2.PdfDocument.new()
    for _ in range(2):
        document.new_page(300, 300)
    document.save(files.folder / "b.pdf")
    pdf = item(files, "b.pdf", "document", "application/pdf")
    assert ask(start(), "ocr", pdf, prompt={"page": 1})["text"] == ""
    body = {"task": "ocr", "item": pdf, "prompt": {"page": 2}}
    assert start().post("/predict", json=body).json()["detail"].startswith("Page 2 does not exist")
