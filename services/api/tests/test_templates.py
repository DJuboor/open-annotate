"""Ready-made label schemas are valid, fit the data they are for, and can be told apart."""

from itertools import combinations

import numpy as np
import pytest

from openannotate_server.api.ontologies import TEMPLATES, SchemaTemplate, _templates
from openannotate_server.labels import Kind, Modality
from tests.world import World

SHAPES = {Kind.BBOX, Kind.POLYGON, Kind.POLYLINE, Kind.KEYPOINTS, Kind.MASK}
KINDS = {
    Modality.IMAGE: SHAPES,
    Modality.VIDEO: SHAPES | {Kind.SEGMENT},
    Modality.AUDIO: {Kind.SEGMENT},
    Modality.TEXT: {Kind.SPAN},
    Modality.DOCUMENT: {Kind.BBOX, Kind.POLYGON, Kind.TABLE},
    Modality.CHAT: {Kind.SPAN},
    Modality.POINTCLOUD: {Kind.CUBOID},
    Modality.VOLUME: SHAPES,
    Modality.SERIES: {Kind.SEGMENT},
}
EXPECTED = {
    "object-detection",
    "instance-segmentation",
    "human-pose",
    "road-scene",
    "image-classification",
    "receipt-ocr",
    "document-layout",
    "invoice-fields",
    "document-tables",
    "video-tracking",
    "video-clips",
    "named-entities",
    "entities-relations",
    "sentiment-topic",
    "summary-quality",
    "pairwise-preference",
    "chat-quality",
    "rubric-grading",
    "prompt-rubric",
    "write-rubric",
    "safety-review",
    "retrieval-groundedness",
    "agent-trace",
    "agent-failures",
    "solution-steps",
    "tool-calls",
    "translation-mqm",
    "speech-transcription",
    "words-and-sounds",
    "sound-events",
    "animal-calls",
    "driving-3d",
    "lesion-diameters",
    "organs-and-lesions",
    "xray-findings",
    "activities",
    "ecg-waves",
    "heartbeats",
    "sleep-stages",
    "sleep-study",
    "robot-episodes",
    "talk-compare",
    "talk-improve",
    "talk-red-team",
}
by_template = pytest.mark.parametrize("template", _templates(), ids=lambda t: t.id)


async def test_templates_are_listed_and_can_be_used(world: World):
    """Given the list of templates, each makes a label schema that publishes as it is."""
    owner = await world.person("owner")
    templates = await owner.get("/schema-templates")
    assert {t["id"] for t in templates} == EXPECTED == {f.stem for f in TEMPLATES.glob("*.yaml")}
    for template in templates:
        body = {"name": template["name"], "label_schema": template["label_schema"]}
        made = await owner.post(f"/orgs/{world.org.id}/ontologies", body, 201)
        published = await owner.post(f"/ontologies/{made['id']}/publish", expect=201)
        assert published["label_schema"] == template["label_schema"]


@by_template
def test_template_fits_its_modality(template: SchemaTemplate):
    """Given a template, everything in it can be done on the kind of data it names."""
    schema = template.label_schema
    chat = template.modality is Modality.CHAT
    assert {k for c in schema.classes for k in c.kinds} <= KINDS[template.modality]
    for question in schema.questions:
        assert chat or question.scope == "item", question.id
        assert chat or question.type not in ("ranking", "preference"), question.id
        assert question.type != "rating", "people agree more on yes or no than on a scale"
    for attribute in (a for c in schema.classes for a in c.attributes):
        moves = template.modality in (Modality.VIDEO, Modality.POINTCLOUD)  # drives have scans
        assert moves or not attribute.per_frame, attribute.id


@pytest.mark.parametrize("name", ["object-detection", "instance-segmentation"])
def test_an_item_without_objects_needs_no_answer(name: str):
    """Given a template that only marks objects, an empty item can be submitted as it is."""
    schema = next(t for t in _templates() if t.id == name).label_schema
    assert schema.classes and not schema.questions


def test_templates_to_talk_say_what_to_do():
    """Given a template for conversations with models, it brings topics and instructions."""
    talks = [t for t in _templates() if t.talk]
    assert len(talks) == 3
    for template in talks:
        assert len(template.topics) == 5, template.id
        assert "**Write" in template.instructions or "**Try" in template.instructions
        assert not template.talk.models, "whose models these are, nobody knows yet"


def _seen(color: str) -> np.ndarray:
    """Return a color in OKLab as most people, and people with protanopia or deuteranopia, see it.

    The matrices are from Machado, Oliveira and Fernandes (2009) at full severity.
    """
    rgb = np.array([int(color[i : i + 2], 16) for i in (1, 3, 5)]) / 255
    linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    views = [
        np.eye(3),
        [
            [0.152286, 1.052583, -0.204868],
            [0.114503, 0.786281, 0.099216],
            [-0.003882, -0.048116, 1.051998],
        ],
        [
            [0.367322, 0.860646, -0.227968],
            [0.280085, 0.672501, 0.047413],
            [-0.011820, 0.042940, 0.968881],
        ],
    ]
    to_cones = [
        [0.41222147, 0.53633254, 0.05144599],
        [0.2119035, 0.6806995, 0.10739696],
        [0.08830246, 0.28171884, 0.6299787],
    ]
    to_lab = [
        [0.21045426, 0.79361779, -0.00407205],
        [1.9779985, -2.42859221, 0.45059371],
        [0.02590404, 0.78277177, -0.80867577],
    ]
    return np.array(
        [np.array(to_lab) @ np.cbrt(to_cones @ np.clip(view @ linear, 0, 1)) for view in views]
    )


@by_template
def test_colors_can_be_told_apart(template: SchemaTemplate):
    """Given two classes of a template, color-blind people can also tell their colors apart."""
    for a, b in combinations(template.label_schema.markable, 2):
        distance = np.linalg.norm(_seen(a.color) - _seen(b.color), axis=1).min()
        assert distance > 0.07, f"{a.name} {a.color} looks like {b.name} {b.color}"


def test_human_pose_is_coco():
    """Given the pose template, its points and edges are those of COCO, in COCO's order."""
    pose = next(t for t in _templates() if t.id == "human-pose").label_schema.classes[0].skeleton
    ids = [p.id for p in pose.points]
    assert ids[:3] == ["nose", "left_eye", "right_eye"]
    assert (len(ids), len(pose.edges)) == (17, 19)
    coco = (
        "16-14 14-12 17-15 15-13 12-13 6-12 7-13 6-7 6-8 7-9 8-10 9-11 2-3 1-2 1-3 2-4 3-5 4-6 5-7"
    )
    assert [f"{ids.index(a) + 1}-{ids.index(b) + 1}" for a, b in pose.edges] == coco.split()
