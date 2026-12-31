"""CVAT 1.1 XML, for images and video, so that teams can move between CVAT and here."""

from collections.abc import Iterator
from copy import deepcopy
from dataclasses import replace
from pathlib import PurePosixPath
from typing import Any
from xml.etree import ElementTree
from xml.etree.ElementTree import Element, SubElement

from openannotate_server import geometry
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import (
    add_text,
    as_text,
    ellipse,
    every_frame,
    is_set,
    leave_out,
    outlines_of,
    stem,
    to_xml,
    warn_about_canary,
)
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.labels import Attribute, Kind, LabelSchema, Modality, ObjectClass

_SWITCHES = ("occluded",)  # what CVAT has a switch for beside the attributes
_KINDS = frozenset({Kind.BBOX, Kind.POLYGON, Kind.POLYLINE, Kind.KEYPOINTS, Kind.MASK})
_INPUT_TYPES = {"select": "select", "boolean": "checkbox", "number": "number"}
_TYPES = {
    Kind.BBOX: "rectangle",
    Kind.POLYGON: "polygon",
    Kind.POLYLINE: "polyline",
    Kind.KEYPOINTS: "skeleton",
    Kind.MASK: "mask",
}

# --- Writing -----------------------------------------------------------------------------


def _add_attribute(parent: Element, c: ObjectClass, a: Attribute, names: AttributeNames) -> None:
    node = SubElement(parent, "attribute")
    [(name, default)] = names.of(c.id, {a.id: a.default}).items()
    add_text(node, "name", name)
    add_text(node, "mutable", as_text(a.per_frame))
    add_text(node, "input_type", _INPUT_TYPES.get(a.type, "text"))
    add_text(node, "default_value", as_text(default))
    options = names.value(c.id, a.id, [o.id for o in a.options])
    add_text(node, "values", "\n".join(options))


def _add_labels(parent: Element, schema: LabelSchema) -> None:
    """Describe the classes, so that the same labels can be set up in CVAT."""
    names, labels = unique_names(schema.markable), SubElement(parent, "labels")
    spoken = AttributeNames(schema, own=_SWITCHES)
    for c in schema.markable:
        node = SubElement(labels, "label")
        add_text(node, "name", names[c.id])
        add_text(node, "color", c.color)
        add_text(node, "type", _TYPES.get(c.kinds[0], "any") if len(c.kinds) == 1 else "any")
        attributes = SubElement(node, "attributes")
        for a in c.attributes:
            _add_attribute(attributes, c, a, spoken)
        for point in c.skeleton.points if c.skeleton else ():
            joint = SubElement(labels, "label")
            add_text(joint, "name", point.id)
            add_text(joint, "type", "points")
            SubElement(joint, "attributes")
            add_text(joint, "parent", names[c.id])


def _pairs(points: Any) -> str:
    return ";".join(f"{x:.2f},{y:.2f}" for x, y in points)


def _mask(mask: dict[str, Any]) -> dict[str, str]:
    """Return a mask as CVAT has it: runs along the rows of the part that is filled."""
    part, left, top = geometry.cropped(mask)
    # geometry.encode counts down the columns, so the transpose is counted along the rows.
    runs = geometry.runs_of(geometry.encode(part.T)["counts"])
    return {
        "rle": ", ".join(map(str, runs)),
        "left": str(left),
        "top": str(top),
        "width": str(part.shape[1]),
        "height": str(part.shape[0]),
    }


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive, self._info = archive, info
        self._names = unique_names(info.schema.markable)
        self._attributes = AttributeNames(info.schema, own=_SWITCHES)
        self._image_count = 0

    def add(self, record: Record) -> None:
        if record.item.modality == Modality.VIDEO:
            self._add_video(record)
        else:
            self._add_image(record)

    # Images share one file, which grows with every image.

    def _add_image(self, record: Record) -> None:
        target = self._archive.open("annotations.xml")
        if self._image_count == 0:
            meta = Element("meta")
            task = SubElement(meta, "task")
            add_text(task, "name", self._info.project)
            add_text(task, "mode", "annotation")
            add_text(task, "created", self._info.created_at)
            for split in self._info.splits:
                add_text(SubElement(task, "subsets"), "subset", split)
            _add_labels(task, self._info.schema)
            head = '<?xml version="1.0" encoding="utf-8"?>\n<annotations>\n<version>1.1</version>\n'
            target.write((head + to_xml(meta)).encode())
        image = Element("image", id=str(self._image_count), name=record.name)
        if record.split:
            image.set("subset", record.split)
        image.set("width", str(record.item.width or 0))
        image.set("height", str(record.item.height or 0))
        for n, label in enumerate(record.labels, 1):
            for shape in self._shapes(label, label.data, n, record):
                self._describe(shape, label)
                self._add_values(shape, label, label.attributes)
                image.append(shape)
        target.write(to_xml(image).encode())
        self._image_count += 1

    def _describe(self, node: Element, label: ExportLabel) -> None:
        node.set("label", self._names[label.class_id])
        node.set("source", "manual" if label.source == "human" else "auto")
        if node.tag != "track":
            node.set("occluded", str(int(is_set(label, "occluded"))))
            node.set("z_order", "0")

    def _add_values(self, node: Element, label: ExportLabel, values: dict[str, Any]) -> None:
        for name, value in self._attributes.of(label.class_id, values).items():
            if value is not None:
                SubElement(node, "attribute", name=name).text = as_text(value)

    def _shapes(
        self, label: ExportLabel, data: dict[str, Any], n: int, record: Record
    ) -> list[Element]:
        """Return the elements a shape becomes: one, or one for each part of a polygon."""
        kind = label.kind
        if kind not in _KINDS:
            leave_out(self._archive, kind)
            return []
        if kind == Kind.BBOX:
            edges = {
                "xtl": data["x"],
                "ytl": data["y"],
                "xbr": data["x"] + data["w"],
                "ybr": data["y"] + data["h"],
            }
            box = Element("box", {k: f"{v:.2f}" for k, v in edges.items()})
            if data.get("r"):
                box.set("rotation", f"{data['r'] % 360:.2f}")
            return [box]
        if kind == Kind.POLYLINE:
            return [Element("polyline", points=_pairs(data["points"]))]
        if kind == Kind.KEYPOINTS:
            return [_skeleton(data)]
        if kind == Kind.POLYGON:
            outlines, has_holes, _ = outlines_of(data)
            width, height = record.item.width, record.item.height
            if not has_holes or not (width and height):
                if has_holes:
                    self._archive.warn("Holes were filled in {n polygons} of images without a size")
                group = {"group_id": str(n)} if len(outlines) > 1 else {}
                return [Element("polygon", {"points": _pairs(r)} | group) for r in outlines]
            self._archive.warn("Wrote {n polygons} as masks, because they have holes")
            data = geometry.to_mask(kind, data, (height, width))
        if not geometry.area("mask", data):
            self._archive.leave_out("Left out {n masks} without a single pixel")
            return []
        return [Element("mask", _mask(data))]

    # Every video has a file of its own, as every CVAT task has one video.

    def _add_video(self, record: Record) -> None:
        item = record.item
        root = Element("annotations")
        add_text(root, "version", "1.1")
        task = SubElement(SubElement(root, "meta"), "task")
        add_text(task, "name", record.name)
        add_text(task, "size", item.frame_count or 0)
        add_text(task, "mode", "interpolation")
        add_text(task, "start_frame", 0)
        add_text(task, "stop_frame", max((item.frame_count or 1) - 1, 0))
        if record.split:
            add_text(task, "subset", record.split)
        _add_labels(task, self._info.schema)
        size = SubElement(task, "original_size")
        add_text(size, "width", item.width or 0)
        add_text(size, "height", item.height or 0)
        add_text(task, "source", record.name)
        for n, label in enumerate(record.labels):
            if "keyframes" in label.data:
                root.append(self._track(label, n, record))
            else:
                leave_out(self._archive, label.kind)
        name = f"{stem(record.name)}.xml"
        self._archive.write(name, '<?xml version="1.0" encoding="utf-8"?>\n' + to_xml(root))

    def _track(self, label: ExportLabel, n: int, record: Record) -> Element:
        track = Element("track", id=str(n))
        self._describe(track, label)
        kind, frame_count = label.kind, record.item.frame_count
        is_simplified = False
        # CVAT goes on with the last value of an attribute until a keyframe has another one.
        unset = {
            name: False if isinstance(value, bool) else ""
            for keyframe in label.data["keyframes"]
            for name, value in (keyframe.get("attributes") or {}).items()
        }
        start: dict[str, Any] = {}  # the shape at the last keyframe
        joints: dict[str, Any] = {}  # where each one was last
        held: Element | None = None
        for moment in every_frame(label.data, frame_count):
            if moment.is_hidden and not moment.is_keyframe:
                continue
            if held is not None and moment.is_keyframe and not moment.is_hidden:
                # CVAT lets every shape move until the next keyframe, so one that stays needs two.
                held.set("keyframe", "1")
            data = moment.shape
            start = data if moment.is_keyframe else start
            stays = data is start and not moment.is_keyframe
            if kind in (Kind.POLYGON, Kind.MASK):
                data, was_simple = _largest_part(kind, data)
                is_simplified |= not was_simple
                if data is None:
                    continue
            shape = self._shapes(replace(label, kind=_traced(kind)), data, n, record)[0]
            if kind == Kind.KEYPOINTS:
                shape.extend(
                    _joint(k, at, 1) for k, at in joints.items() if k not in data["points"]
                )
                joints |= data["points"]
            held = shape if stays else None
            _place(shape, moment.frame, is_shown=not moment.is_hidden, is_key=moment.is_keyframe)
            is_occluded = moment.attributes.get("occluded", is_set(label, "occluded"))
            shape.set("occluded", str(int(is_occluded is True)))
            # CVAT reads attributes from the shapes only, also those of the whole track.
            self._add_values(shape, label, unset | label.attributes | moment.attributes)
            track.append(shape)
            last = moment.frame
        if len(track) and not moment.is_hidden and last + 1 < (frame_count or 0):
            ending = deepcopy(track[-1])
            _place(ending, last + 1, is_shown=False, is_key=True)
            track.append(ending)
        if kind == Kind.MASK:
            self._archive.warn("Wrote the masks of {n tracks} as outlines")
        if is_simplified:
            self._archive.warn("Kept only the largest outline in {n tracks}")
        return track

    def finish(self) -> None:
        """Close the file that all images share."""
        if self._image_count:
            self._archive.open("annotations.xml").write(b"</annotations>\n")


def _traced(kind: Kind) -> Kind:
    return Kind.POLYGON if kind == Kind.MASK else kind  # CVAT has no masks in tracks


def _largest_part(kind: Kind, data: dict[str, Any]) -> tuple[dict[str, Any] | None, bool]:
    """Return the largest outline of a shape, and whether that is all of it."""
    rings = geometry.to_polygon(kind, data, tolerance=1)["rings"]
    if not rings:
        return None, True
    outlines, has_holes, _ = outlines_of({"rings": rings})
    if not outlines:
        return None, True
    largest = max(outlines, key=lambda ring: geometry.area("polygon", {"rings": [ring]}))
    return {"rings": [largest]}, len(outlines) == 1 and not has_holes


def _skeleton(data: dict[str, Any]) -> Element:
    node = Element("skeleton")
    node.extend(_joint(name, at, 0) for name, at in data["points"].items())
    return node


def _joint(name: str, at: Any, outside: int) -> Element:
    x, y, visibility = at
    occluded = str(int(visibility == 1))
    place = {"label": name, "outside": str(outside), "occluded": occluded}
    return Element("points", place | {"points": _pairs([(x, y)])})


def _place(shape: Element, frame: int, *, is_shown: bool, is_key: bool) -> None:
    shape.set("frame", str(frame))
    shape.set("outside", str(int(not is_shown)))
    shape.set("keyframe", str(int(is_key)))
    for joint in shape.iterfind("points"):  # each has a track of its own in CVAT
        joint.set("keyframe", str(int(is_key)))
        if not is_shown:
            joint.set("outside", "1")


# --- Reading -----------------------------------------------------------------------------

_SHAPES = {"box", "polygon", "polyline", "points", "skeleton", "mask", "ellipse"}
Shape = tuple[Kind, dict[str, Any]]


def _points(text: str) -> list[list[float]]:
    return [[float(v) for v in pair.split(",")] for pair in text.split(";")]


def _shape(node: Element, size: tuple[int, int] | None) -> Shape:
    get = node.attrib
    if node.tag == "box":
        x, y = float(get["xtl"]), float(get["ytl"])
        box = {"x": x, "y": y, "w": float(get["xbr"]) - x, "h": float(get["ybr"]) - y}
        turn = float(get.get("rotation", 0))
        return Kind.BBOX, box | {"r": turn} if turn else box
    if node.tag == "polygon":
        return Kind.POLYGON, {"rings": [_points(get["points"])]}
    if node.tag == "polyline":
        return Kind.POLYLINE, {"points": _points(get["points"])}
    if node.tag == "points":
        found = enumerate(_points(get["points"]))
        visibility = 1 if get.get("occluded") == "1" else 2
        return Kind.KEYPOINTS, {"points": {str(n): (x, y, visibility) for n, (x, y) in found}}
    if node.tag == "skeleton":
        joints = {}
        for joint in node.iterfind("points"):
            if joint.get("outside") != "1":
                ((x, y),) = _points(joint.attrib["points"])
                joints[joint.attrib["label"]] = (x, y, 1 if joint.get("occluded") == "1" else 2)
        return Kind.KEYPOINTS, {"points": joints}
    if node.tag == "ellipse":
        cx, cy, rx, ry = (float(get[k]) for k in ("cx", "cy", "rx", "ry"))
        return Kind.POLYGON, ellipse(cx, cy, rx, ry, float(get.get("rotation", 0)))
    if size is None:
        raise ValueError("a mask needs the width and height of its image")
    left, top, width, height = (int(float(get[k])) for k in ("left", "top", "width", "height"))
    runs = [int(v) for v in get["rle"].split(",")]
    part = {"size": [width, height], "counts": geometry.text_of(runs)}
    return Kind.MASK, geometry.placed(geometry.decode(part).T, left, top, (size[1], size[0]))


def _values(node: Element) -> dict[str, Any]:
    """Return the attributes of a shape. "occluded" is a switch of its own in CVAT."""
    values: dict[str, Any] = {"occluded": True} if node.get("occluded") == "1" else {}
    for attribute in node.iterfind("attribute"):
        values[attribute.attrib["name"]] = attribute.text or ""
    return values


def _image(source: Source, node: Element) -> ImportItem:
    width, height = int(node.get("width") or 0), int(node.get("height") or 0)
    size = (width, height) if width and height else None
    labels: list[ImportLabel] = []
    groups: dict[tuple[str, str], ImportLabel] = {}
    for child in node:
        if child.tag not in _SHAPES:
            source.warn(f"Left out {{n shapes}} of the type {child.tag}")
            continue
        kind, data = _shape(child, size)
        name, group = child.attrib["label"], child.get("group_id", "0")
        if kind == Kind.POLYGON and group != "0":
            if (name, group) in groups:  # polygons of one class in one group are one object
                groups[name, group].data["rings"] += data["rings"]
                continue
            groups[name, group] = label = ImportLabel(name, kind, data, _values(child))
        else:
            label = ImportLabel(name, kind, data, _values(child))
        labels.append(label)
    return ImportItem(
        node.attrib["name"], labels, size=size, is_unread=len(node) > 0 and not labels
    )


def _track(source: Source, node: Element, size: tuple[int, int] | None) -> ImportLabel | None:
    """Return a track with the keyframes people set. CVAT also lists the frames in between."""
    keyframes: list[dict[str, Any]] = []
    kind, fixed = Kind.BBOX, _values(node)
    for child in node:
        # A joint can have a keyframe where its skeleton has none.
        is_key = any(n.get("keyframe", "1") == "1" for n in (child, *child.iterfind("points")))
        if child.tag not in _SHAPES or not is_key:
            continue
        kind, data = _shape(child, size)
        keyframe = {"frame": int(child.attrib["frame"]), "shape": data}
        keyframe["attributes"] = _values(child)
        if child.get("outside") == "1":
            keyframe["hidden"] = True
        elif child.tag == "skeleton" and not data["points"]:  # only its joints say that it is gone
            if not keyframes:
                continue
            keyframe |= {"shape": keyframes[-1]["shape"], "hidden": True}
        keyframes.append(keyframe)
    keyframes.sort(key=lambda k: k["frame"])
    # CVAT repeats on every shape what holds for the whole track.
    first, *others = [k["attributes"] for k in keyframes if not k.get("hidden")] or [{}]
    fixed |= {k: v for k, v in first.items() if all(o.get(k) == v for o in others)}
    for keyframe in keyframes:
        values = keyframe["attributes"].items()
        keyframe["attributes"] = {k: v for k, v in values if fixed.get(k) != v}
    track: dict[str, Any] = {"keyframes": keyframes}
    while keyframes and keyframes[-1].get("hidden"):
        track["end_frame"] = keyframes.pop()["frame"] - 1
    if not keyframes:
        source.warn("Left out {n tracks} without a visible shape")
        return None
    return ImportLabel(node.attrib["label"], kind, track, fixed)


def _read_file(source: Source, name: str) -> Iterator[ImportItem]:
    """Read a file piece by piece: elements are thrown away once they are used."""
    # The videos by the id of their task, which tracks name when there are several.
    videos: dict[str | None, ImportItem] = {None: ImportItem("", [])}
    images, depth = 0, 0
    with source.open(name) as file:
        for event, node in ElementTree.iterparse(file, ("start", "end")):  # noqa: S314
            depth += 1 if event == "start" else -1
            if event == "start":
                if depth == 1 and node.tag != "annotations":
                    raise ValueError(f"expected <annotations> but found <{node.tag}>")
                if depth == 1:
                    root = node
                continue
            if depth != 1:
                continue
            if node.tag == "meta":
                for label in node.iterfind(".//labels/label"):
                    if (class_name := label.findtext("name")) and not label.findtext("parent"):
                        source.classes[class_name] = label.findtext("color")
                tasks = node.findall("project/tasks/task")
                videos = {t.findtext("id"): _video(t) for t in tasks} or {None: _video(node)}
            elif node.tag == "image":
                images += 1
                yield _image(source, node)
            elif node.tag == "track":
                video = videos.get(node.get("task_id")) or next(iter(videos.values()))
                if track := _track(source, node, video.size):
                    video.labels.append(track)
            root.clear()
    has_tracks = any(v.labels for v in videos.values())
    for video in videos.values() if has_tracks or not images else ():
        video.key = video.key or str(PurePosixPath(name).with_suffix(""))
        yield video


def _video(about: Element) -> ImportItem:
    """Return the video of a task, which has no tracks yet."""
    width, height = (about.findtext(f".//original_size/{k}") for k in ("width", "height"))
    size = (int(width), int(height)) if width and height and width != "0" else None
    named = about.findtext(".//source") or about.findtext(".//task/name") or about.findtext("name")
    return ImportItem(named or "", [], size=size)


def _read(source: Source) -> Iterator[ImportItem]:
    files = source.files(".xml")
    if not files:
        raise ValueError("there is no .xml file in it")
    for name in files:
        try:
            yield from _read_file(source, name)
        except (ElementTree.ParseError, KeyError, ValueError) as exc:
            what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
            raise ValueError(f"{name}: {what}") from exc


register(
    Format(
        id="cvat",
        name="CVAT 1.1 XML",
        description="For images and video: boxes, polygons, paths, skeletons, masks and tracks.",
        modalities=frozenset({Modality.IMAGE, Modality.VIDEO}),
        kinds=_KINDS,
        writer=_Writer,
        reader=_read,
        media_path=lambda r: f"images/{r.name}",
        how_to_load=(
            "For images, annotations.xml is the format that CVAT calls CVAT for images 1.1. For\n"
            "video there is one XML file per video, in the format CVAT for video 1.1.\n\n"
            "To open them in CVAT, create a task with the same files and with the labels listed\n"
            "in <labels>, then choose Upload annotations.\n\n"
            "Tracks list every frame. Those with keyframe 1 were set by a person."
        ),
    )
)
