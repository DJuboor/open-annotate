"""Label Studio: its JSON for every type of data it has, with the labeling configuration.

Differences this module bridges:
    - Shapes are in percent of the image and turn around their top left corner; ours are in
      pixels and turn around their center.
    - Text offsets count UTF-16 units, as browsers do; ours count code points.
    - Frames of a video start at 1, and a track says after which keyframe the object is gone.
    - One region is several results that share an id: its shape, its label, and what was answered
      about it.
"""

import math
import mimetypes
import re
import uuid
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit
from xml.etree import ElementTree as ET

from openannotate_server import geometry
from openannotate_server.formats import label_studio_masks
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    ImportSet,
    JsonList,
    LabelSource,
    Record,
    Source,
    moment,
    register,
)
from openannotate_server.formats.common import MOST_PIXELS, leave_out
from openannotate_server.formats.language import (
    criteria_text,
    from_utf16,
    json_objects,
    plain_text,
    texts_in,
    to_utf16,
)
from openannotate_server.formats.names import slug, unique_names
from openannotate_server.labels import OWN_WORDS, Attribute, Kind, LabelSchema, Modality, Question
from openannotate_server.series import own_time

Data = dict[str, Any]

_MODALITIES = frozenset(set(Modality) - {Modality.POINTCLOUD, Modality.VOLUME})
_KINDS = frozenset(set(Kind) - {Kind.CUBOID, Kind.POLYLINE, Kind.TABLE})
_OBJECTS = {
    Modality.IMAGE: ("Image", "image"),
    Modality.VIDEO: ("Video", "video"),
    Modality.AUDIO: ("Audio", "audio"),
    Modality.TEXT: ("Text", "text"),
    Modality.DOCUMENT: ("Pdf", "document"),
    Modality.CHAT: ("Paragraphs", "chat"),
    Modality.SERIES: ("TimeSeries", "series"),
}
# How strong a choice between two is taken to be. Label Studio does not ask.
_CHOSEN = 2
_WHO = "completed_by"  # beside the task: who labeled without an address of their own
_ELLIPSE_POINTS = 48


# --- Rotation ----------------------------------------------------------------------------


def _turned(x: float, y: float, degrees: float) -> tuple[float, float]:
    cos, sin = math.cos(math.radians(degrees)), math.sin(math.radians(degrees))
    return x * cos - y * sin, x * sin + y * cos


def _box_to_percent(box: Data, width: float, height: float) -> Data:
    """Return a box as Label Studio has it, turned around its top left corner."""
    w, h, r = box["w"], box["h"], box.get("r") or 0
    dx, dy = _turned(-w / 2, -h / 2, r)
    x, y = box["x"] + w / 2 + dx, box["y"] + h / 2 + dy
    return {
        "x": 100 * x / width,
        "y": 100 * y / height,
        "width": 100 * w / width,
        "height": 100 * h / height,
        "rotation": r % 360,
    }


def _box_from_percent(value: Data, width: float, height: float) -> Data:
    x, w = value["x"] * width / 100, value["width"] * width / 100
    y, h = value["y"] * height / 100, value["height"] * height / 100
    r = value.get("rotation") or 0
    dx, dy = _turned(w / 2, h / 2, r)
    return {"x": x + dx - w / 2, "y": y + dy - h / 2, "w": w, "h": h, "r": r}


# --- Writing -----------------------------------------------------------------------------

_REGIONS = {
    Kind.BBOX: "bbox",
    Kind.POLYGON: "polygon",
    Kind.MASK: "mask",
    Kind.SPAN: "span",
    Kind.SEGMENT: "segment",
}
_INVITE = (
    "Invite the people who labeled to Label Studio before you import tasks.json, because it "
    "refuses a file that names somebody who is not a member. Or remove completed_by from the "
    "annotations"
)


def _region_controls(schema: LabelSchema) -> dict[Kind, str]:
    """Return what the control of each kind of region is called.

    The first has the name that it has in Label Studio's own templates, because most programs that
    read such files look for it. All others keep a name of their own, so a project that gets more
    of them changes none. Questions are called by their id, which is their name in a project that
    came from Label Studio.
    """
    first = next((kind for c in schema.classes for kind in c.kinds if kind in _REGIONS), None)
    if first is None or any(q.id == "label" for q in schema.questions):
        return _REGIONS
    return _REGIONS | {first: "label"}


def _member(name: str) -> Data | int | None:
    """Return a person as Label Studio knows its members, or None when it cannot know them."""
    if number := re.fullmatch(r"User (\d+)", name):  # as they were called in one of its files
        return int(number[1])
    return {"email": name} if re.fullmatch(r"[^\s@]+@[^\s@]+", name) else None


def _content_of(labels: Sequence[ExportLabel]) -> list[str]:
    """Return what labels say, to compare sets of them whatever their ids are."""
    return sorted(repr((x.class_id, x.kind, x.data, x.attributes)) for x in labels)


class _LabelStudio:
    """Writes tasks to import into Label Studio, and the configuration of a project for them."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive, self._schema = archive, info.schema
        self._tasks = JsonList(archive.open("tasks.json"))
        self._classes = {c.id: c for c in info.schema.classes}
        self._names = unique_names(info.schema.classes) | unique_names(info.schema.relations)
        self._questions = {q.id: q for q in info.schema.questions}
        self._drawing = _region_controls(info.schema)
        self._suggested: dict[uuid.UUID, ExportLabel] = {}  # for the item that is written
        self._has_people = False
        self._modalities: dict[Modality, None] = {}
        self._parts = {"response": 0, "context": 0}
        self._axis: Data | None = None  # of the first time series, and its channels
        self._channels: dict[str, str | None] = {}

    # Tasks

    def add(self, record: Record) -> None:
        item = record.item
        if item.modality not in _OBJECTS:
            self._archive.leave_out(
                "Left out: a point cloud, which Label Studio cannot show", len(record.labels)
            )
            return
        self._modalities[item.modality] = None
        if item.series:
            self._axis = self._axis or item.series["axis"]
            self._channels = {c["name"]: c.get("unit") for c in item.series["channels"]} | (
                self._channels
            )
        data = self._data(record)
        # Label Studio shows data as columns. Our own reader would take a list in there for a
        # conversation, and an address for the file that the task is about.
        shown = {
            k: v
            for k, v in item.metadata.items()
            if k not in data
            and not isinstance(v, list | dict)
            and not (isinstance(v, str) and _is_file(v))
        }
        meta = {k: v for k, v in item.metadata.items() if k not in shown}
        task: Data = {"data": data | shown, "annotations": [], "predictions": []}
        suggestions = [made for made in record.everybody if made.stage == "suggest"]
        self._suggested = {x.id: x for made in suggestions for x in made.labels}
        by_people = self._by_people(record)
        if by_people:
            task["annotations"] = [made for made, _ in by_people]
            unknown = [name for _, name in by_people]
            if any(unknown):
                meta[_WHO] = unknown
        elif record.labels or record.completed_at:
            results = self._results(record, record.labels)
            annotation: Data = {"result": results, "was_cancelled": False}
            if record.completed_at:
                annotation["created_at"] = record.completed_at
            task["annotations"].append(annotation)
        if meta:
            task["meta"] = meta
        left_out = self._archive.left_out  # of the final labels, which are the ones that count
        for made in suggestions:
            prediction: Data = {
                "model_version": made.origin or "unknown",
                "result": self._results(record, made.labels),
            }
            sure = [label.confidence for label in made.labels if label.confidence is not None]
            if sure:
                prediction["score"] = sum(sure) / len(sure)
            task["predictions"].append(prediction)
        self._archive.left_out = left_out
        self._tasks.add(task)

    def _by_people(self, record: Record) -> list[tuple[Data, str | None]]:
        """Return what each person made of an item, with their name where it has no place there.

        What a reviewer made of it comes last, unless it is what one of the others said.
        """
        people = [made for made in record.everybody if made.stage == "annotate"]
        final = next((made for made in record.everybody if made.is_final), None)
        was_decided = any(m.stage == "review" and not m.is_skipped for m in record.everybody)
        if final and final.stage == "review":
            wanted = _content_of(final.labels)
            same = [m for m in people if not m.is_skipped and _content_of(m.labels) == wanted]
            if not same:
                people.append(final)
            final = same[0] if same else final
        counted = final or next((m for m in reversed(people) if not m.is_skipped), None)
        found = []
        for made in people:
            left_out = self._archive.left_out, self._archive.answers_left_out
            is_truth = was_decided and made is final
            found.append(self._annotation(record, made, is_truth=is_truth))
            if made is not counted:
                self._archive.left_out, self._archive.answers_left_out = left_out
        return found

    def _annotation(
        self, record: Record, made: LabelSource, *, is_truth: bool
    ) -> tuple[Data, str | None]:
        annotation: Data = {
            "result": self._results(record, made.labels),
            "was_cancelled": made.is_skipped,
            "ground_truth": is_truth,
        }
        if made.submitted_at:
            annotation["created_at"] = made.submitted_at
        if made.active_ms:
            annotation["lead_time"] = made.active_ms / 1000
        member = _member(made.user) if made.user else None
        if member is None:
            return annotation, made.user
        self._has_people = True
        return annotation | {"completed_by": member}, None

    def _data(self, record: Record) -> Data:
        """Return what the task shows, under the names that the configuration uses."""
        item = record.item
        name = _OBJECTS[item.modality][1]
        data: Data = {"key": item.key}
        if record.split:
            data["split"] = record.split
        if record.canary:
            data["canary"] = record.canary
        if item.modality is Modality.CHAT:
            return data | self._chat_data(item.content or {})
        if item.content is not None:
            return data | {name: item.content.get("text", "")}
        if not record.media_path and (item.uri or "").startswith("upload://"):
            self._archive.warn(
                "A file is stored in this installation, where Label Studio cannot load it. Include "
                "the files in the export and replace their paths with addresses"
            )
        data[name] = record.media_path or item.uri or item.key
        if item.modality is Modality.VIDEO:
            data["fps"] = item.fps or 24
        return data

    def _chat_data(self, content: Data) -> Data:
        messages = [
            {"role": m["role"], "content": plain_text(m.get("content")) or ""}
            for m in content.get("messages") or []
        ]
        data: Data = {"messages": messages}
        responses, context = content.get("responses") or [], content.get("context") or []
        self._parts["response"] = max(self._parts["response"], len(responses))
        self._parts["context"] = max(self._parts["context"], len(context))
        for n, response in enumerate(responses, 1):
            data[f"response_{n}"] = plain_text(response.get("content")) or "\n\n".join(
                plain_text(m.get("content")) or "" for m in response.get("messages") or []
            )
        if responses:
            data["response_ids"] = [r["id"] for r in responses]
            data["responses"] = [
                {"id": r["id"], "title": r["id"], "body": data[f"response_{n}"]}
                for n, r in enumerate(responses, 1)
            ]
        for n, document in enumerate(context, 1):
            data[f"context_{n}"] = document["text"]
        return data

    def _results(self, record: Record, labels: Sequence[ExportLabel]) -> list[Data]:
        results: list[Data] = []
        for label in labels:
            if label.kind is Kind.ANSWER:
                results += self._answer(record, label)
            elif label.kind is Kind.RELATION:
                results.append(
                    {
                        "type": "relation",
                        "from_id": str(label.data["source"]),
                        "to_id": str(label.data["target"]),
                        "direction": "right",
                        "labels": [self._names.get(label.class_id, label.class_id)],
                    }
                )
            else:
                results += self._region(record, label)
        return results

    def _region(self, record: Record, label: ExportLabel) -> list[Data]:
        """Return the shape of a label, then the values of its attributes."""
        shapes = self._shapes(record, label)
        for shape in shapes:
            shape |= {"origin": self._origin(label)}
            if label.confidence is not None:
                shape["score"] = label.confidence
        if not shapes:
            return []
        first = shapes[0]
        owner = self._classes.get(label.class_id)
        about = [(a, label.attributes.get(a.id)) for a in (owner.attributes if owner else [])]
        shared = {k: first[k] for k in first if k not in ("from_name", "type", "value", "score")}
        extra = [
            shared | {"from_name": f"{label.class_id}__{a.id}"} | _control_value(a, value)
            for a, value in about
            if value is not None
        ]
        if label.kind is Kind.SEGMENT and label.data.get("text"):
            said = {"type": "textarea", "value": {"text": [label.data["text"]]}}
            extra.append(shared | {"from_name": "transcript"} | said)
        return shapes + extra

    def _origin(self, label: ExportLabel) -> str:
        if label.source != "model":
            return "manual"  # also those that people made in another tool
        was = self._suggested.get(label.id)
        # People who accept a suggestion as it is count as having edited it.
        is_same = was and _content_of([was]) == _content_of([label])
        return "prediction-changed" if label.edited and not is_same else "prediction"

    def _shapes(self, record: Record, label: ExportLabel) -> list[Data]:
        item, name = record.item, self._names.get(label.class_id, label.class_id)
        if label.kind is Kind.SPAN:
            return self._span(record, label, name)
        if label.kind is Kind.SEGMENT:
            return self._segment(record, label, name)
        if label.kind in (Kind.CUBOID, Kind.POLYLINE, Kind.TABLE):
            leave_out(self._archive, label.kind)
            return []
        if item.modality is Modality.DOCUMENT:
            self._archive.leave_out(
                "Left out: a shape on a page. Label Studio labels documents as a whole"
            )
            return []
        if not item.width or not item.height:
            self._archive.leave_out("Left out: a shape on an image whose size is not known")
            return []
        size = (item.width, item.height)
        shared = {
            "id": str(label.id),
            "original_width": item.width,
            "original_height": item.height,
            "image_rotation": 0,
            "to_name": _OBJECTS[item.modality][1],
        }
        if item.modality is Modality.VIDEO:
            return self._track(record, label, name, shared)
        return [shared | shape for shape in self._still(label, name, size)]

    def _still(self, label: ExportLabel, name: str, size: tuple[int, int]) -> list[Data]:
        """Return a shape on an image."""
        width, height = size
        data = label.data
        if label.kind is Kind.BBOX:
            value = _box_to_percent(data, width, height) | {"rectanglelabels": [name]}
            control = self._drawing[label.kind]
            return [{"from_name": control, "type": "rectanglelabels", "value": value}]
        if label.kind is Kind.KEYPOINTS:
            if any(p[2] == 1 for p in data["points"].values()):
                self._archive.warn("Label Studio does not record that a key point is hidden")
            return [
                {
                    "id": f"{label.id}_{point}",
                    "from_name": f"keypoints__{label.class_id}",
                    "type": "keypointlabels",
                    "value": {
                        "x": 100 * x / width,
                        "y": 100 * y / height,
                        "width": 0.5,
                        "keypointlabels": [self._point_name(label.class_id, point)],
                    },
                }
                for point, (x, y, _) in data["points"].items()
            ]
        if label.kind is Kind.POLYGON and len(data["rings"]) == 1:
            points = [[100 * x / width, 100 * y / height] for x, y in data["rings"][0]]
            value = {"points": points, "closed": True, "polygonlabels": [name]}
            control = self._drawing[label.kind]
            return [{"from_name": control, "type": "polygonlabels", "value": value}]
        if label.kind is Kind.POLYGON:
            self._archive.warn(
                "A polygon with holes or several parts became a mask, because Label Studio has "
                "only single outlines"
            )
        if width * height > MOST_PIXELS:
            self._archive.leave_out(
                "Left out {n masks} on images that are too large for the masks of Label Studio"
            )
            return []
        bitmap = geometry.rasterize(label.kind.value, data, (height, width))
        value = {"format": "rle", "rle": label_studio_masks.encode(bitmap), "brushlabels": [name]}
        return [{"from_name": self._drawing[Kind.MASK], "type": "brushlabels", "value": value}]

    def _point_name(self, class_id: str, point: str) -> str:
        owner = self._classes.get(class_id)
        return unique_names(owner.skeleton.points)[point] if owner and owner.skeleton else point

    def _track(self, record: Record, label: ExportLabel, name: str, shared: Data) -> list[Data]:
        """Return a box that is followed through a video."""
        if label.kind is not Kind.BBOX:
            self._archive.leave_out(
                "Left out: a track that is not a box. Label Studio tracks only boxes"
            )
            return []
        track = label.data
        if "keyframes" not in track:
            track = {"keyframes": [{"frame": 0, "shape": track}]}
        if any(k.get("attributes") for k in track["keyframes"]):
            self._archive.warn("Left out: attributes that change along a track")
        fps = record.item.fps or 24
        sequence = [
            _box_to_percent(shape, shared["original_width"], shared["original_height"])
            | {"frame": frame + 1, "enabled": stays, "time": (frame + 1) / fps}
            for frame, shape, stays in _lifespan(track)
        ]
        if not sequence:
            return []
        value: Data = {"sequence": sequence, "labels": [name]}
        if record.item.frame_count:
            value["framesCount"] = record.item.frame_count
        if record.item.duration_ms:
            value["duration"] = record.item.duration_ms / 1000
        return [shared | {"from_name": "track", "type": "videorectangle", "value": value}]

    def _span(self, record: Record, label: ExportLabel, name: str) -> list[Data]:
        target = label.data.get("target")
        text = texts_in(record.item.content).get(target)
        start, end = label.data["start"], label.data["end"]
        if text is None or end > len(text):
            self._archive.leave_out("Left out: a text label outside the text it belongs to")
            return []
        first, last = to_utf16(text, start), to_utf16(text, end)
        shared: Data = {"id": str(label.id), "to_name": self._part(record, target)}
        said = {"text": text[start:end]}
        control = self._drawing[label.kind]
        if target is not None and target.startswith("messages/"):
            n = target.partition("/")[2]
            value = {"start": n, "end": n, "startOffset": first, "endOffset": last}
            value |= said | {"paragraphlabels": [name]}
            return [shared | {"from_name": control, "type": "paragraphlabels", "value": value}]
        value = {"start": first, "end": last} | said | {"labels": [name]}
        if target is not None:
            control += f"__{shared['to_name']}"
        return [shared | {"from_name": control, "type": "labels", "value": value}]

    def _segment(self, record: Record, label: ExportLabel, name: str) -> list[Data]:
        start, end = label.data["start_ms"], label.data["end_ms"]
        value: Data
        shared: Data = {"id": str(label.id), "to_name": _OBJECTS[record.item.modality][1]}
        control = self._drawing[label.kind]
        if record.item.modality is Modality.SERIES:
            if not record.item.series:
                self._archive.leave_out("Left out: a label of a recording that was not read yet")
                return []
            if label.data.get("channels"):
                self._archive.warn("Label Studio does not record which channels a label is about")
            axis = record.item.series["axis"]
            value = {"start": own_time(axis, start), "end": own_time(axis, end)}
            value |= {"instant": start == end, "timeserieslabels": [name]}
            return [shared | {"from_name": control, "type": "timeserieslabels", "value": value}]
        if record.item.modality is Modality.AUDIO:
            value = {"start": start / 1000, "end": end / 1000, "channel": 0, "labels": [name]}
            if record.item.duration_ms:
                shared["original_length"] = record.item.duration_ms / 1000
            return [shared | {"from_name": control, "type": "labels", "value": value}]
        if not record.item.fps:
            self._archive.leave_out("Left out: a segment of a video whose frame rate is not known")
            return []
        self._archive.warn("Times in video became whole frames")
        first = round(start * record.item.fps / 1000) + 1
        last = max(first, round(end * record.item.fps / 1000))
        value = {"ranges": [{"start": first, "end": last}], "timelinelabels": [name]}
        return [shared | {"from_name": "timeline", "type": "timelinelabels", "value": value}]

    def _part(self, record: Record, target: str | None) -> str:
        """Return the name of the tag that shows a part of an item."""
        if target is None or target.startswith("messages/"):
            return _OBJECTS[record.item.modality][1]
        part, _, name = target.partition("/")
        if part == "context":
            return f"context_{int(name) + 1}"
        ids = [r["id"] for r in (record.item.content or {}).get("responses") or []]
        return f"response_{ids.index(name) + 1}" if name in ids else "response_1"

    def _answer(self, record: Record, label: ExportLabel) -> list[Data]:
        question = self._questions.get(label.class_id)
        if question is None:
            return []
        if question.scope == "criterion":
            self._archive.leave_out(
                "Left out: an answer about a criterion of one item. Label Studio asks the same"
                " about all items"
            )
            return []
        value, target = label.data["value"], label.data.get("target")
        part = self._part(record, target)
        control = label.class_id
        shared: Data = {"id": str(label.id), "from_name": control, "to_name": part}
        shared["origin"] = self._origin(label)
        if target is not None and target.startswith("messages/"):
            shared["item_index"] = int(target.partition("/")[2])
        elif target is not None:
            shared["from_name"] += f"__{part}"
        if question.type == "preference":
            if value == 0:
                self._archive.leave_out(
                    "Left out: a tie, because Label Studio only knows left and right",
                    is_answer=True,
                )
                return []
            self._archive.warn("Label Studio keeps which response is better, not by how much")
            chosen = {"selected": "left" if value < 0 else "right"}
            # The tag compares two texts, but a result that names both is not shown.
            found = shared | {"to_name": "response_1", "type": "pairwise", "value": chosen}
        elif question.type == "ranking":
            if any(len(group) > 1 for group in value):
                self._archive.warn(
                    "Ties in a ranking were put in order, because Label Studio has none"
                )
            order = {label.class_id: [r for group in value for r in group]}
            found = shared | {"to_name": "ranked", "type": "ranker", "value": {"ranker": order}}
        else:
            found = shared | _control_value(question, value)
        note = label.data.get("note")
        if not note:
            return [found]
        reason = {"from_name": f"{shared['from_name']}__reason", "id": f"{label.id}_reason"}
        said = {"type": "textarea", "value": {"text": [note]}}
        return [found, shared | reason | said]

    # The configuration

    def finish(self) -> None:
        self._tasks.finish()
        root = ET.Element("View")
        for modality in self._modalities or {Modality.TEXT: None}:
            self._configure(root, modality)
        ET.indent(root)
        self._archive.write("labeling_config.xml", ET.tostring(root, "unicode") + "\n")
        if self._has_people:
            self._archive.warn(_INVITE)

    def _configure(self, root: ET.Element, modality: Modality) -> None:
        tag, name = _OBJECTS[modality]
        if modality is Modality.CHAT:
            keys = {"nameKey": "role", "textKey": "content", "layout": "dialogue"}
            ET.SubElement(root, tag, name=name, value="$messages", **keys)
        else:
            shown = ET.SubElement(root, tag, name=name, value=f"${name}")
            if modality is Modality.VIDEO:
                shown.set("frameRate", "$fps")
            elif modality is Modality.SERIES:
                self._configure_channels(shown)
        parts = {p: [f"{p}_{n}" for n in range(1, count + 1)] for p, count in self._parts.items()}
        if modality is Modality.CHAT:
            for part in (*parts["response"], *parts["context"]):
                ET.SubElement(root, "Text", name=part, value=f"${part}")
        self._configure_regions(root, modality, name, [*parts["response"], *parts["context"]])
        for question in self._schema.questions:
            control = question.id
            if question.scope == "item":
                self._configure_question(root, question, control, name)
            elif modality is Modality.CHAT and question.scope == "message":
                self._configure_question(root, question, control, name, perItem="true")
            elif modality is Modality.CHAT and question.scope != "criterion":
                for part in parts[question.scope]:
                    self._configure_question(root, question, f"{control}__{part}", part)
        if self._schema.relations:
            relations = ET.SubElement(root, "Relations")
            for relation in self._schema.relations:
                ET.SubElement(relations, "Relation", value=self._names[relation.id])

    def _configure_channels(self, shown: ET.Element) -> None:
        """Say which columns of the table hold the time and the values."""
        shown.set("valueType", "url")
        axis = self._axis or {}
        if name := axis.get("name"):
            shown.set("timeColumn", name)
        if axis.get("unit") is None and axis.get("epoch_ms") is not None:
            shown.set("timeFormat", "%Y-%m-%dT%H:%M:%S")
            self._archive.warn("Set timeFormat in the configuration to how your files write dates")
        for name, unit in self._channels.items():
            more = {"units": unit} if unit else {}
            column = f"{name} ({unit})" if unit else name
            ET.SubElement(shown, "Channel", column=column, displayName=name, **more)
        if self._channels:
            self._archive.warn(
                "Check that the columns in the configuration are called like those of your files"
            )

    def _configure_regions(
        self, root: ET.Element, modality: Modality, name: str, parts: list[str]
    ) -> None:
        names = self._drawing
        controls = {
            Modality.IMAGE: [
                (Kind.BBOX, "RectangleLabels", names[Kind.BBOX]),
                (Kind.POLYGON, "PolygonLabels", names[Kind.POLYGON]),
                (Kind.MASK, "BrushLabels", names[Kind.MASK]),
            ],
            Modality.VIDEO: [
                (Kind.BBOX, "Labels", "track_label"),
                (Kind.SEGMENT, "TimelineLabels", "timeline"),
            ],
            Modality.AUDIO: [(Kind.SEGMENT, "Labels", names[Kind.SEGMENT])],
            Modality.SERIES: [(Kind.SEGMENT, "TimeSeriesLabels", names[Kind.SEGMENT])],
            Modality.TEXT: [(Kind.SPAN, "Labels", names[Kind.SPAN])],
            Modality.CHAT: [(Kind.SPAN, "ParagraphLabels", names[Kind.SPAN])],
        }.get(modality, [])
        used = set()
        for kind, tag, control in controls:
            # Polygons with holes are written as masks, so masks need their classes too.
            also = {Kind.POLYGON} if kind is Kind.MASK else set()
            classes = [c for c in self._schema.classes if {kind, *also} & set(c.kinds)]
            if not classes:
                continue
            used |= {c.id for c in classes}
            places = [(control, name)]
            if modality is Modality.CHAT:
                places += [(f"{control}__{part}", part) for part in parts]
            for control_name, to_name in places:
                kept = tag if to_name == name else "Labels"
                labels = ET.SubElement(root, kept, name=control_name, toName=to_name)
                for c in classes:
                    ET.SubElement(labels, "Label", value=self._names[c.id], background=c.color)
            if control == "track_label":
                ET.SubElement(root, "VideoRectangle", name="track", toName=name)
            if kind is Kind.SEGMENT:
                more = {"perRegion": "true", "editable": "true"}
                ET.SubElement(root, "TextArea", name="transcript", toName=name, **more)
        for c in self._schema.classes:
            if modality is Modality.IMAGE and Kind.KEYPOINTS in c.kinds and c.skeleton:
                used.add(c.id)
                control = f"keypoints__{c.id}"
                labels = ET.SubElement(root, "KeyPointLabels", name=control, toName=name)
                for point in unique_names(c.skeleton.points).values():
                    ET.SubElement(labels, "Label", value=point, background=c.color)
            if c.id in used:
                for a in c.attributes:
                    only = {"perRegion": "true", "whenLabelValue": self._names[c.id]}
                    self._configure_question(root, a, f"{c.id}__{a.id}", name, **only)

    @staticmethod
    def _configure_question(
        root: ET.Element, question: Question | Attribute, name: str, to_name: str, **more: str
    ) -> None:
        """Add the tag that asks a question, or for an attribute, under its title."""
        title = question.title if isinstance(question, Question) else question.name
        ET.SubElement(root, "Header", value=title)
        low, high = (question.min, question.max) if isinstance(question, Question) else (None, None)
        common = {"name": name, "toName": to_name, **more}
        if question.required:
            common["required"] = "true"
        if question.type in ("select", "multiselect", "boolean"):
            choice = "multiple" if question.type == "multiselect" else "single"
            choices = ET.SubElement(root, "Choices", choice=choice, **common)
            names = unique_names(question.options).values() if question.options else ("Yes", "No")
            for value in names:
                ET.SubElement(choices, "Choice", value=value)
        elif question.type in OWN_WORDS:
            ET.SubElement(root, "TextArea", **common)
        elif question.type == "preference":
            ET.SubElement(root, "Pairwise", **common | {"toName": "response_1,response_2"})
        elif question.type == "ranking":
            ET.SubElement(root, "List", name="ranked", value="$responses", title=title)
            ET.SubElement(root, "Ranker", name=name, toName="ranked")
        elif question.type == "rating" and low == 1:
            ET.SubElement(root, "Rating", maxRating=f"{high:g}", **common)
        else:
            limits = {"min": low, "max": high}
            more = {k: f"{v:g}" for k, v in limits.items() if v is not None}
            ET.SubElement(root, "Number", **common, **more)
        if isinstance(question, Question) and question.explain:
            reason = {"name": f"{name}__reason", "placeholder": "Reason"}
            ET.SubElement(root, "TextArea", **{**common, **reason, "required": "false"})


def _control_value(question: Question | Attribute, value: Any) -> Data:
    """Return the type and value of the result for an answer or attribute."""
    if question.type in ("select", "multiselect"):
        names = unique_names(question.options)
        chosen = value if isinstance(value, list) else [value]
        return {"type": "choices", "value": {"choices": [names.get(v, v) for v in chosen]}}
    if question.type == "boolean":
        return {"type": "choices", "value": {"choices": ["Yes" if value else "No"]}}
    if question.type == "text":
        return {"type": "textarea", "value": {"text": [value]}}
    if question.type == "rubric":
        return {"type": "textarea", "value": {"text": [criteria_text(value)]}}
    if question.type == "rating" and isinstance(question, Question) and question.min == 1:
        return {"type": "rating", "value": {"rating": value}}
    return {"type": "number", "value": {"number": value}}


def _lifespan(track: Data) -> Iterator[tuple[int, Data, bool]]:
    """Yield the keyframes of a track as frame, shape, and whether the object is still there after.

    A track that is hidden from a frame on gets a last keyframe just before it.
    """
    keyframes = track["keyframes"]
    for n, keyframe in enumerate(keyframes):
        if keyframe.get("hidden"):
            continue
        frame, shape = keyframe["frame"], keyframe["shape"]
        following = keyframes[n + 1] if n + 1 < len(keyframes) else None
        if following is None:
            last = track.get("end_frame")
        else:
            last = following["frame"] - 1 if following.get("hidden") else None
        yield frame, shape, last is None or last > frame
        if last is not None and last > frame:
            yield last, shape, False


# --- Reading -----------------------------------------------------------------------------

_ASKED = {"choices", "taxonomy", "rating", "number", "textarea", "pairwise", "ranker", "datetime"}
_PATH = re.compile(r"\S+\.\w{2,5}(\?\S*)?$|\w+://\S+$|/data/\S+$")
_UPLOADED = re.compile(r"^/?data/upload/(?:\d+/)?(?:[0-9a-f]{8}-)?")
_SOUND = re.compile(r"\.(wav|mp3|flac|ogg|opus|m4a|aac|mp4|webm|mov)(\?|$)", re.IGNORECASE)
_PART = re.compile(r"__(?:response|context)_\d+$")
_POINT = re.compile(r"^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})_(.+)$")
_ROLES = {"system", "developer", "user", "assistant", "tool"}


@dataclass
class _Region:
    """The results that share an id."""

    control: str = ""
    shapes: list[tuple[Kind, Data]] = field(default_factory=list)
    classes: list[str] = field(default_factory=list)
    attributes: dict[str, Any] = field(default_factory=dict)
    text: str | None = None
    score: float | None = None


@dataclass
class _Layout:
    """What a labeling configuration says about the fields of the data."""

    fields: dict[str, str] = field(default_factory=dict)  # by the name of what shows them
    texts: list[str] = field(default_factory=list)
    responses: list[str] = field(default_factory=list)  # compared or ranked
    files: list[str] = field(default_factory=list)


def config_in(source: Source) -> str | None:
    """Return the labeling configuration that is with the tasks, if there is one."""
    for name in source.files(".xml", ".txt"):
        content = source.text(name)
        if re.match(r"\s*(<\?xml[^>]*>|<!--.*?-->|\s)*<view[\s>]", content, re.I | re.S):
            return content
    return None


def _layout_of(config: str | None) -> _Layout:
    layout = _Layout()
    if config is None or "<!DOCTYPE" in config or "<!ENTITY" in config:
        return layout
    try:
        root = ET.fromstring(config.strip())  # noqa: S314  # entities are refused above
    except ET.ParseError:
        return layout
    for element in root.iter():
        value = element.get("value") or element.get("valueList") or ""
        if not value.startswith("$") or not (name := element.get("name")):
            continue
        layout.fields[name] = value[1:]
        tag = element.tag.lower()
        if tag in ("text", "hypertext"):
            layout.texts.append(value[1:])
        elif tag in ("image", "video", "audio", "audioplus", "pdf", "timeseries"):
            layout.files.append(value[1:])
    for element in root.iter():
        if element.tag.lower() == "pairwise":
            names = [n.strip() for n in element.get("toName", "").split(",")]
            layout.responses += [layout.fields[n] for n in names if n in layout.fields]
    return layout


def _read(source: Source) -> Iterator[ImportItem]:
    """Read tasks with the best annotation of each, or else the newest prediction."""
    layout = _layout_of(config_in(source))
    for name in source.files(".json", ".jsonl"):
        for n, task in enumerate(json_objects(source, name), 1):
            if not isinstance(task.get("data"), dict):
                raise ValueError(
                    f"{name}: task {n} has no data. Export from Label Studio as JSON, not JSON-MIN"
                )
            yield _read_task(task, source, layout, n)


_LABELED = "Left out {n predictions} of tasks that people labeled"
_OLDER = "Left out {n predictions} of tasks that have a newer one"
_NUMBERS = "Left out {n predictions}, because the file has only their numbers"
_SKIPPED_BY_NOBODY = (
    "Left {n tasks} to label that somebody skipped, because the file does not say who that was"
)


def _read_task(task: Data, source: Source, layout: _Layout, n: int) -> ImportItem:
    """Return an item with its best annotation, and with what each person made or skipped."""
    opened = task.get("annotations") or task.get("completions") or []
    made = [a for a in opened if not a.get("was_cancelled")]
    by_person = {_person(a) or n: a for n, a in enumerate(made)}  # the newest of each
    truth = next((a for a in made if a.get("ground_truth")), None)
    chosen = truth or (made[-1] if made else None)
    item = _Task(task, source, layout).read(n, chosen)
    predictions = task.get("predictions") or []
    in_full = [p for p in predictions if isinstance(p, dict)]
    for _ in predictions if made or not in_full else in_full[:-1]:
        source.warn(_LABELED if made else _OLDER if in_full else _NUMBERS)
    for who, annotation in by_person.items():
        is_read = annotation is chosen
        found = item if is_read else _Task(task, source, layout).read(n, annotation)
        item.everybody.append(
            _set_of(
                who if isinstance(who, str) else "",
                annotation,
                found.labels,
                is_final=annotation is truth,
                is_unread=found.is_unread,
            )
        )
    skipped = {_person(a): a for a in opened if a.get("was_cancelled")}
    for who, annotation in skipped.items():
        if who and who not in by_person:
            item.everybody.append(_set_of(who, annotation, [], is_skipped=True))
    if item.was_skipped and item.labels:
        # A model suggested these.
        item.everybody.append(ImportSet("Label Studio", item.labels, "suggest", by_person=False))
    if skipped.keys() == {None} and not made:
        source.warn(_SKIPPED_BY_NOBODY)
    return item


def _set_of(who: str, annotation: Data, labels: list[ImportLabel], **more: Any) -> ImportSet:
    """Return what somebody said about a task, with the times that an annotation has."""
    return ImportSet(
        who,
        labels,
        submitted_at=moment(annotation.get("created_at")),
        active_ms=int(1000 * (annotation.get("lead_time") or 0)),
        **more,
    )


def _person(annotation: Data) -> str | None:
    """Return who made an annotation: an address, or else what the number of a user is."""
    made_by = annotation.get("completed_by")
    if isinstance(made_by, dict):
        made_by = made_by.get("email") or made_by.get("id")
    if isinstance(made_by, int):
        return f"User {made_by}"
    return str(made_by) if made_by else None


class _Task:
    """Turns one task into an item with labels."""

    def __init__(self, task: Data, source: Source, layout: _Layout) -> None:
        self._task, self._data, self._source = task, task["data"], source
        self._layout = layout
        self._responses: dict[str, str] = {}  # ids by field, of texts that are compared
        self._used: set[str] = {"key", "response_ids"}
        self._size: tuple[int, int] | None = None
        self._relative = False
        self._regions: dict[str, _Region] = {}

    def read(self, number: int, annotation: Data | None) -> ImportItem:
        """Return the item with the labels of an annotation, or else of the newest prediction.

        number names the item when nothing in the task does.
        """
        results, score, is_suggested = self._results_of(annotation)
        content = self._content(results)
        file = self._field_of_file(is_text=content is not None)
        at = self._data[file] if file else ""
        self._used.add(file or "")
        asked: list[Data] = []
        links: list[Data] = []
        for result in results:
            kind = str(result.get("type", "")).lower()
            if kind == "relation":
                links.append(result)
            elif kind in _ASKED:
                asked.append(result)
            elif isinstance(result.get("value"), dict):
                self._add_region(result)
        answers = self._answers(asked)
        ids: dict[str, uuid.UUID] = {}
        labels = [*self._labels(ids, score), *answers, *self._links(links, ids)]
        meta = self._task.get("meta")
        beside = {k: v for k, v in meta.items() if k != _WHO} if isinstance(meta, dict) else {}
        return ImportItem(
            key=self._key(at, number),
            labels=labels,
            relative=self._relative and self._size is None,
            size=self._size,
            content=content,
            uri=at if not content and re.fullmatch(r"\w+://\S+", at) else None,
            metadata=beside
            | {
                k: v
                for k, v in self._data.items()
                if k not in self._used and isinstance(v, str | int | float | bool)
            },
            is_suggested=is_suggested,
            is_unread=bool(results) and not labels,
            times="file" if any(map(_is_in_series, results)) else "ms",
        )

    def _results_of(self, annotation: Data | None) -> tuple[list[Data], float | None, bool]:
        """Return the results to read, how sure a model was, and whether they are a prediction."""
        if annotation is not None:
            return annotation.get("result") or [], None, False
        predictions = [p for p in self._task.get("predictions") or [] if isinstance(p, dict)]
        if predictions:
            return predictions[-1].get("result") or [], predictions[-1].get("score"), True
        return [], None, False

    # What the task is about

    def _key(self, at: str, number: int) -> str:
        """Return the key of an item we exported, or the path of the file, or the task's id."""
        if isinstance(self._data.get("key"), str):
            return self._data["key"]
        if not at:
            return str(self._data.get("id") or self._task.get("id") or number)
        if at.startswith("/data/local-files/"):
            return parse_qs(urlsplit(at).query).get("d", [at])[0]
        if _UPLOADED.match(at):
            return unquote(_UPLOADED.sub("", at))
        return at.partition("?")[0]

    def _field_of_file(self, *, is_text: bool) -> str | None:
        """Return the field that says where the file is, or in which file the text was."""
        found = {
            k: v
            for k, v in self._data.items()
            if k not in self._used and isinstance(v, str) and _PATH.match(v)
        }
        if is_text:
            return next((k for k, v in found.items() if "://" not in v), None)
        shown = [f for f in self._layout.files if f in found]
        return next(iter([*shown, *sorted(found, key=lambda k: _is_page(k, found[k]))]), None)

    def _is_about_file(self, results: list[Data], texts: dict[str, str]) -> bool:
        """Tell a file from a text that has an address beside it, such as the page it is from."""
        if self._layout.files or any(map(_is_in_series, results)):
            return True
        files = {k for k, v in texts.items() if _is_file(v)}
        shown = {*self._layout.texts, *map(self._field_of, results)} & texts.keys()
        if shown or not files:
            return bool(files) and shown <= files
        # Nothing says what people saw. A text is called that most of the time.
        return "text" not in texts or not all(_is_page(k, texts[k]) for k in files)

    def _content(self, results: list[Data]) -> Data | None:
        """Return the item itself when it is text or a chat."""
        messages = next((v for v in self._data.values() if _is_dialogue(v)), None)
        if messages is not None:
            content: Data = {"messages": [_message(m) for m in messages]}
            ids = self._data.get("response_ids") or []
            content["responses"] = [
                {"id": i, "content": self._data.get(f"response_{n}")} for n, i in enumerate(ids, 1)
            ]
            context = [v for k, v in self._data.items() if re.fullmatch(r"context_\d+", k)]
            content["context"] = [{"text": text} for text in context]
            parts = r"(response|context)_\d+"
            self._used |= {k for k in self._data if re.fullmatch(parts, k)}
            return {k: v for k, v in content.items() if v}
        texts = {k: v for k, v in self._data.items() if isinstance(v, str) and k != "key"}
        if self._is_about_file(results, texts):
            return None
        if compared := self._compared(results, texts):
            return compared
        shown = [t for t in self._layout.texts if t in texts]
        about = [self._field_of(r) for r in results]
        wanted = [t for t in shown if t in about] or shown or [t for t in about if t in texts]
        if not wanted and texts:
            wanted = ["text"] if "text" in texts else [max(texts, key=lambda t: len(texts[t]))]
        self._used |= set(wanted[:1])
        return {"text": texts[wanted[0]]} if wanted else None

    def _field_of(self, result: Data) -> str:
        """Return the name of the field that a result is about."""
        shown = str(result.get("to_name") or "")
        return self._layout.fields.get(shown) or str(result.get("source") or shown).lstrip("$")

    def _compared(self, results: list[Data], texts: dict[str, str]) -> Data | None:
        """Return a chat when texts are compared with each other or ranked."""
        listed = next((v for v in self._data.values() if _is_ranked(v)), None)
        if listed is not None:
            responses = [
                {"id": slug(str(r["id"])), "content": "\n\n".join(_words_of(r))} for r in listed
            ]
        else:
            fields = [f for f in self._layout.responses if f in texts]
            for result in results if not fields else ():
                if str(result.get("type")).lower() == "pairwise":
                    fields = [n for n in str(result.get("to_name")).split(",") if n in texts]
                    fields = fields if len(fields) == 2 else list(texts)[-2:]
            if len(fields) < 2:
                return None
            self._responses = {f: slug(f) for f in fields}
            responses = [{"id": i, "content": texts[f]} for f, i in self._responses.items()]
        asked = [t for t in self._layout.texts or texts if t in texts and t not in self._responses]
        self._used |= {*self._responses, *asked}
        content: Data = {"responses": responses}
        if asked:
            said = "\n\n".join(texts[t] for t in asked)
            content["messages"] = [{"role": "user", "content": said}]
        return content

    def _text(self, result: Data) -> str | None:
        """Return the text that a result is about."""
        found = self._data.get(self._field_of(result))
        if isinstance(found, str) and not _is_file(found):
            return found
        texts = [v for k, v in self._data.items() if k != "key" and isinstance(v, str)]
        texts = [t for t in texts if not _is_file(t)]
        said = result["value"].get("text")
        holding = [t for t in texts if isinstance(said, str) and said in t]
        return (holding or texts or [None])[0]

    def _target(self, result: Data) -> str | None:
        """Return the part of a chat that a result is about."""
        if str(result.get("type")).lower() == "pairwise":
            return None  # it is about both, whichever it names
        if self._responses:
            name = self._field_of(result)
            if name in self._responses:
                return f"responses/{self._responses[name]}"
            return "messages/0" if "text" in result.get("value", {}) else None
        part, _, number = str(result.get("to_name", "")).rpartition("_")
        if part == "response" and number.isdigit():
            ids = self._data.get("response_ids") or []
            index = int(number) - 1
            return f"responses/{ids[index] if index < len(ids) else number}"
        if part == "context" and number.isdigit():
            return f"context/{int(number) - 1}"
        if "item_index" in result and any(_is_dialogue(v) for v in self._data.values()):
            return f"messages/{result['item_index']}"
        return None

    # Regions

    def _add_region(self, result: Data) -> None:
        value = result["value"]
        group, point = str(result.get("id") or uuid.uuid4()), None
        control = str(result.get("from_name") or "region")
        names = next((v for k, v in value.items() if k.endswith("labels") and v), None) or []
        if "x" in value and "width" in value and "height" not in value:
            # The key points of one skeleton share the first part of their id, or a parent.
            match = _POINT.match(group)
            group = match[1] if match else str(result.get("parentID") or group) + "/points"
            point = str(names[0]) if names else "point"
            names = [control.removeprefix("keypoints__")]
        region = self._regions.setdefault(group, _Region(control))
        region.classes += [str(n) for n in names if n not in region.classes]
        region.score = value.get("score", result.get("score", region.score))
        if point is None and region.shapes:
            return  # the shape again, with another label
        try:
            shapes = self._shapes(result, value, point)
        except (KeyError, TypeError, ValueError):
            self._source.warn(f"Left out: a {result.get('type')} that could not be read")
            return
        if point and region.shapes:
            region.shapes[0][1]["points"] |= shapes[0][1]["points"]
        else:
            region.shapes += shapes

    def _shapes(self, result: Data, value: Data, point: str | None) -> list[tuple[Kind, Data]]:
        """Return the shapes in a result. One can be several when a text label spans messages."""
        if _is_in_series(result):
            ends = {"start_ms": value["start"], "end_ms": value.get("end", value["start"])}
            return [(Kind.SEGMENT, ends)]
        if "startOffset" in value:
            return self._in_messages(value)
        if "ranges" in value:
            return self._in_frames(value)
        if "start" in value:
            return self._in_line(result, value)
        if result.get("item_index"):
            self._source.warn("Left out: a shape on a page after the first")
            return []
        if result.get("image_rotation"):
            self._source.warn("Left out: a shape on an image that was turned while labeling")
            return []
        width, height = result.get("original_width"), result.get("original_height")
        if width and height:
            self._size = (int(width), int(height))
            scale = (float(width), float(height))
        else:
            self._relative, scale = True, (1.0, 1.0)
            turned = [value, *(value.get("sequence") or [])]
            if any((v.get("rotation") or 0) % 360 for v in turned):
                self._source.warn("Left out: a turned shape on an image whose size is not known")
                return []
        if "rle" in value:
            if not self._size:
                self._source.warn("Left out: a mask on an image whose size is not known")
                return []
            bitmap = label_studio_masks.decode(value["rle"], *self._size)
            if not bitmap.any():
                self._source.warn("Left out: a mask without pixels")
                return []
            return [(Kind.MASK, geometry.encode(bitmap))]
        if "sequence" in value:
            return [(Kind.BBOX, _track(value["sequence"], *scale))]
        if "points" in value:
            ring = [(x * scale[0] / 100, y * scale[1] / 100) for x, y in value["points"]]
            if value.get("closed") is False:
                return [(Kind.POLYLINE, {"points": ring})]
            return [(Kind.POLYGON, {"rings": [ring]})]
        if "radiusX" in value:
            self._source.warn("Ellipses became polygons")
            return [(Kind.POLYGON, {"rings": [_ellipse(value, *scale)]})]
        if point is not None:
            at = [value["x"] * scale[0] / 100, value["y"] * scale[1] / 100, 2]
            return [(Kind.KEYPOINTS, {"points": {point: at}})]
        return [(Kind.BBOX, _box_from_percent(value, *scale))]

    def _in_line(self, result: Data, value: Data) -> list[tuple[Kind, Data]]:
        """Return a range of text or of sound. Both have a start and an end."""
        text = self._text(result)
        is_sound = "original_length" in result or "channel" in value or text is None
        if is_sound and not isinstance(value["start"], str):
            start, end = round(value["start"] * 1000), round(value["end"] * 1000)
            if end <= start:
                self._source.warn("Left out: a segment without length")
                return []
            return [(Kind.SEGMENT, {"start_ms": start, "end_ms": end})]
        if text is None or not str(value["start"]).isdigit():
            self._source.warn("Left out: a label on HTML, whose position is a path in the page")
            return []
        return self._span(text, value, "start", "end", self._target(result))

    def _span(
        self, text: str, value: Data, first: str, last: str, target: str | None
    ) -> list[tuple[Kind, Data]]:
        start, end = int(value[first]), int(value[last])
        data: Data = {"start": from_utf16(text, start), "end": from_utf16(text, end)}
        # Predictions often come from Python, which counts code points. The text itself tells.
        said = value.get("text")
        if text[start:end] == said and text[data["start"] : data["end"]] != said:
            data = {"start": start, "end": end}
        if data["end"] <= data["start"]:
            self._source.warn("Left out: an empty text label")
            return []
        return [(Kind.SPAN, data | ({"target": target} if target else {}))]

    def _in_messages(self, value: Data) -> list[tuple[Kind, Data]]:
        """Return the spans of a label in a dialogue, one for each message it touches."""
        messages = next((v for v in self._data.values() if _is_dialogue(v)), None)
        if messages is None or not str(value["start"]).isdigit():
            self._source.warn("Left out: a label on HTML, whose position is a path in the page")
            return []
        first, last = int(value["start"]), int(value["end"])
        if first != last:
            self._source.warn("A text label across several messages became one for each of them")
        found = []
        for n in range(first, last + 1):
            text = _said(messages[n])
            here = {
                "start": value["startOffset"] if n == first else 0,
                "end": value["endOffset"] if n == last else to_utf16(text, len(text)),
                "text": value.get("text") if first == last else None,
            }
            found += self._span(text, here, "start", "end", f"messages/{n}")
        return found

    def _in_frames(self, value: Data) -> list[tuple[Kind, Data]]:
        fps = self._data.get("fps")
        if not fps and value.get("framesCount") and value.get("duration"):
            fps = value["framesCount"] / value["duration"]
        if not fps:
            self._source.warn("Left out: a segment of a video whose frame rate is not in the task")
            return []
        return [
            (
                Kind.SEGMENT,
                {
                    "start_ms": round((r["start"] - 1) * 1000 / float(fps)),
                    "end_ms": round(r["end"] * 1000 / float(fps)),
                },
            )
            for r in value["ranges"]
        ]

    # Answers and links

    def _answers(self, results: list[Data]) -> list[ImportLabel]:
        """Give answers about a region to it, and return those about the item or its parts."""
        found: dict[tuple[str, str | None], Data] = {}
        typed: set[str] = set()
        reasons: dict[tuple[str, str | None], str] = {}
        for result in results:
            control, value = str(result.get("from_name")), _answer_of(result)
            if value is None:
                self._source.warn(f"Left out: a {result.get('type')} that could not be read")
                continue
            if region := self._regions.get(str(result.get("id"))):
                is_first_text = result["type"].lower() == "textarea" and region.text is None
                timed = any(kind is Kind.SEGMENT for kind, _ in region.shapes)
                if is_first_text and timed:
                    region.text = "\n".join(value)
                else:
                    region.attributes[control.rpartition("__")[2]] = value
                continue
            target = self._target(result)
            if control.endswith("__reason"):
                asked = _PART.sub("", control.removesuffix("__reason"))
                reasons[asked, target] = "\n".join(value)
            else:
                name = _PART.sub("", control)
                found[name, target] = {"value": value}
                if result["type"].lower() == "textarea":
                    typed.add(name)
        for at, answer in found.items():
            if at[1]:
                answer["target"] = at[1]
            if at in reasons:
                answer["note"] = reasons[at]
        return [
            ImportLabel(name, Kind.ANSWER, data, is_typed=name in typed)
            for (name, _), data in found.items()
        ]

    def _labels(self, ids: dict[str, uuid.UUID], score: float | None) -> Iterator[ImportLabel]:
        for group, region in self._regions.items():
            for name in region.classes or [region.control]:
                for kind, data in region.shapes:
                    label_id = uuid.uuid4()
                    ids.setdefault(group, label_id)
                    if kind is Kind.SEGMENT and region.text:
                        data = data | {"text": region.text}
                    sure = region.score if region.score is not None else score
                    yield ImportLabel(name, kind, data, dict(region.attributes), sure, label_id)

    def _links(self, results: list[Data], ids: dict[str, uuid.UUID]) -> Iterator[ImportLabel]:
        for result in results:
            ends = [ids.get(str(result.get(end))) for end in ("from_id", "to_id")]
            if None in ends:
                self._source.warn("Left out: a relation to a region that is not in the task")
                continue
            source, target = map(str, ends)
            direction = result.get("direction") or "right"
            pairs = [(source, target)] if direction != "left" else [(target, source)]
            if direction == "bi":
                pairs.append((target, source))
            for name in result.get("labels") or ["relation"]:
                for a, b in pairs:
                    yield ImportLabel(str(name), Kind.RELATION, {"source": a, "target": b})


def _is_in_series(result: Data) -> bool:
    """Tell a label of a time series, whose times are those of the file."""
    return str(result.get("type", "")).lower() == "timeserieslabels"


def _is_file(value: str) -> bool:
    """Tell addresses and paths from text."""
    return bool(
        re.fullmatch(r"\w+://\S+|/[^/\s]+/\S+", value)
        or (" " not in value and _SOUND.search(value))
    )


def _is_page(name: str, address: str) -> bool:
    """Tell the address of a page from that of a picture, a recording or another file."""
    kind = mimetypes.guess_type(urlsplit(address).path)[0]
    is_named = re.search(r"image|img|photo|picture|audio|sound|video|file|pdf", name, re.I)
    return "://" in address and kind in (None, "text/html") and not is_named


def _is_ranked(value: Any) -> bool:
    """Tell the items of a List, which a Ranker puts in order."""
    return (
        isinstance(value, list)
        and len(value) > 1
        and all(isinstance(r, dict) and "id" in r and _words_of(r) for r in value)
    )


def _words_of(entry: Data) -> list[str]:
    return [str(entry[k]) for k in ("title", "body", "html") if entry.get(k)]


def _is_dialogue(value: Any) -> bool:
    return (
        isinstance(value, list)
        and bool(value)
        and all(isinstance(m, dict) and ("text" in m or "content" in m) for m in value)
    )


def _said(message: Data) -> str:
    return str(message.get("content") or message.get("text") or "")


def _message(message: Data) -> Data:
    """Return a message of a dialogue. Speakers that are no roles of a chat become users."""
    who = message.get("role") or message.get("author") or message.get("speaker")
    if who in _ROLES:
        return {"role": who, "content": _said(message)}
    named = {"name": str(who)} if who else {}
    return {"role": "user", "content": _said(message)} | named


def _answer_of(result: Data) -> Any:
    """Return the value of a control that asks something, with options by name."""
    kind, value = str(result["type"]).lower(), result.get("value") or {}
    if kind == "taxonomy":
        return [" / ".join(map(str, path)) for path in value.get("taxonomy") or []]
    if kind == "textarea":
        text = value.get("text")
        return [text] if isinstance(text, str) else text
    if kind == "pairwise":
        return {"left": -_CHOSEN, "right": _CHOSEN}.get(value.get("selected"))
    if kind == "ranker":
        lists = value.get("ranker")
        ranked = list(lists.values()) if isinstance(lists, dict) else []
        return [[str(r)] for r in ranked[0]] if len(ranked) == 1 else None
    return value.get(kind)


def _track(sequence: list[Data], width: float, height: float) -> Data:
    """Return the keyframes of a video region as a track."""
    keyframes: list[Data] = []
    end: int | None = None
    ordered = sorted(sequence, key=lambda k: k["frame"])
    for n, at in enumerate(ordered):
        frame = at["frame"] - 1
        shape = _box_from_percent(at, width, height)
        is_last, stays = n + 1 == len(ordered), at.get("enabled", True)
        repeats = (
            bool(keyframes)
            and not keyframes[-1].get("hidden")
            and _same(keyframes[-1]["shape"], shape)
        )
        if stays or not repeats:
            keyframes.append({"frame": frame, "shape": shape})
        if not stays and is_last:
            end = frame
        elif not stays and ordered[n + 1]["frame"] - 1 > frame + 1:
            keyframes.append({"frame": frame + 1, "shape": shape, "hidden": True})
    return {"keyframes": keyframes} | ({} if end is None else {"end_frame": end})


def _same(a: Data, b: Data) -> bool:
    return all(math.isclose(a[k], b[k], abs_tol=1e-6) for k in a)


def _ellipse(value: Data, width: float, height: float) -> list[tuple[float, float]]:
    x, y = value["x"] * width / 100, value["y"] * height / 100
    a, b = value["radiusX"] * width / 100, value["radiusY"] * height / 100
    ring = []
    for n in range(_ELLIPSE_POINTS):
        angle = 2 * math.pi * n / _ELLIPSE_POINTS
        dx, dy = _turned(a * math.cos(angle), b * math.sin(angle), value.get("rotation") or 0)
        ring.append((x + dx, y + dy))
    return ring


register(
    Format(
        id="label_studio",
        name="Label Studio",
        description="Tasks as JSON with a labeling configuration to create the project with. "
        "Importing reads the annotations of everybody, or predictions where there are none, of "
        "images, video, audio, text, dialogues and time series. Exporting writes the final labels, "
        "or what each person said.",
        modalities=_MODALITIES,
        kinds=_KINDS,
        writer=_LabelStudio,
        reader=_read,
        holds_everybody=True,
        how_to_load=(
            "Create a project in Label Studio, paste labeling_config.xml into the code of its\n"
            "labeling interface, and import tasks.json."
        ),
    )
)
