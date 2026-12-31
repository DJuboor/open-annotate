"""Pascal VOC: one XML file per image with upright boxes in whole pixels.

VOC counts pixels from 1 and includes the last one, so a box over the whole of a 640 pixel wide
image goes from 1 to 640. Ours goes from 0 to 640.
"""

from collections.abc import Iterator
from pathlib import PurePosixPath
from xml.etree import ElementTree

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
    box_of,
    is_set,
    leave_out,
    stem,
    to_xml,
    warn_about_canary,
    warn_about_edges,
)
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.labels import Kind, Modality

_KINDS = frozenset({Kind.BBOX, Kind.POLYGON, Kind.MASK, Kind.KEYPOINTS})
_FLAGS = ("truncated", "difficult", "occluded")


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive, self._info = archive, info
        self._names = unique_names(info.schema.classes)
        self._attributes = AttributeNames(info.schema)
        for split in info.splits:
            self._list(split)

    def _list(self, split: str | None):  # noqa: ANN202  # the file, as Archive.open returns it
        return self._archive.open(f"ImageSets/Main/{split or 'trainval'}.txt")

    def add(self, record: Record) -> None:
        name, item = record.name, record.item
        root = ElementTree.Element("annotation")
        add_text(root, "folder", "JPEGImages")
        add_text(root, "filename", name)
        add_text(ElementTree.SubElement(root, "source"), "database", self._info.project)
        size = ElementTree.SubElement(root, "size")
        add_text(size, "width", item.width or 0)
        add_text(size, "height", item.height or 0)
        add_text(size, "depth", 3)
        add_text(root, "segmented", 0)
        for label in record.labels:
            self._add_object(root, record, label)
        self._archive.write(f"Annotations/{stem(name)}.xml", to_xml(root))
        self._list(record.split).write(f"{stem(name)}\n".encode())

    def _add_object(self, root: ElementTree.Element, record: Record, label: ExportLabel) -> None:
        if label.kind not in _KINDS:
            leave_out(self._archive, label.kind)
            return
        box = box_of(self._archive, label.kind, label.data)
        if box is None:
            return
        width, height = record.item.width or float("inf"), record.item.height or float("inf")
        left, right = max(round(box.x), 0), min(round(box.x + box.w), width)
        top, bottom = max(round(box.y), 0), min(round(box.y + box.h), height)
        if left >= width or top >= height or right <= 0 or bottom <= 0:
            self._archive.leave_out("Left out {n boxes} outside the image")
            return
        warn_about_edges(self._archive, box, (width, height))
        if any(v != int(v) for v in box):
            self._archive.warn("Rounded {n boxes} to whole pixels")
        node = ElementTree.SubElement(root, "object")
        add_text(node, "name", self._names[label.class_id])
        add_text(node, "pose", self._pose(label) or "Unspecified")
        for flag in _FLAGS:
            add_text(node, flag, int(is_set(label, flag)))
        bounds = ElementTree.SubElement(node, "bndbox")
        # A box thinner than a pixel still covers the one it is in.
        add_text(bounds, "xmin", left + 1)
        add_text(bounds, "ymin", top + 1)
        add_text(bounds, "xmax", max(right, left + 1))
        add_text(bounds, "ymax", max(bottom, top + 1))
        held = (*_FLAGS, "pose")
        others = {k: v for k, v in label.attributes.items() if k not in held and v is not None}
        if others:
            attributes = ElementTree.SubElement(node, "attributes")
            for key, value in self._attributes.of(label.class_id, others).items():
                attribute = ElementTree.SubElement(attributes, "attribute")
                add_text(attribute, "name", key)
                add_text(attribute, "value", as_text(value))

    def _pose(self, label: ExportLabel) -> str:
        value = label.attributes.get("pose")
        return as_text(self._attributes.value(label.class_id, "pose", value))

    def finish(self) -> None:
        """Write the classes. Every program knows the 20 of VOC, but of others some want a list."""
        colors = ((c, bytes.fromhex(c.color[1:])) for c in self._info.schema.classes)
        lines = [f"{self._names[c.id]}:{','.join(map(str, rgb))}::\n" for c, rgb in colors]
        self._archive.write("labelmap.txt", "".join(["# label:color_rgb:parts:actions\n", *lines]))


def _object(source: Source, node: ElementTree.Element) -> ImportLabel | None:
    bounds = node.find("bndbox")
    if bounds is None:
        source.warn("Left out {n objects} without a box")
        return None
    left, top, right, bottom = (
        float(bounds.findtext(k, "")) for k in ("xmin", "ymin", "xmax", "ymax")
    )
    attributes = {f: True for f in _FLAGS if node.findtext(f, "0").strip() == "1"}
    if (pose := node.findtext("pose", "").strip()) not in ("", "Unspecified"):
        attributes["pose"] = pose
    for _ in node.iterfind("part"):
        source.warn("Left out {n parts} of objects, such as the head and hands of a person")
    if node.find("actions") is not None:
        source.warn("Left out the actions of {n objects}")
    for attribute in node.iterfind("attributes/attribute"):
        attributes[attribute.findtext("name", "")] = attribute.findtext("value", "")
    data = {"x": left - 1, "y": top - 1, "w": right - left + 1, "h": bottom - top + 1}
    return ImportLabel(node.findtext("name", "").strip(), Kind.BBOX, data, attributes)


def _read(source: Source) -> Iterator[ImportItem]:
    files = source.files(".xml")
    if not files:
        raise ValueError("there are no .xml files in it")
    for name in files:
        try:
            root = ElementTree.fromstring(source.text(name))  # noqa: S314  # expat limits entities
            if root.tag != "annotation":
                raise ValueError(f"expected <annotation> but found <{root.tag}>")
            labels = [_object(source, node) for node in root.iterfind("object")]
            width, height = (
                int(float(root.findtext(f"size/{k}") or 0)) for k in ("width", "height")
            )
        except (ElementTree.ParseError, ValueError) as exc:
            raise ValueError(f"{name}: {exc}") from exc
        yield ImportItem(
            _key(name, root.findtext("filename", "").strip()),
            [x for x in labels if x],
            size=(width, height) if width and height else None,
            is_unread=bool(labels) and not any(labels),
            is_checked=True,
        )


def _key(name: str, filename: str) -> str:
    """Return what to call the image: its name, in the folder that the XML file is in."""
    path = PurePosixPath(name)
    parts = path.parts[:-1]
    if "Annotations" in parts:
        parts = parts[parts.index("Annotations") + 1 :]
    if "/" in filename:
        return filename
    return "/".join([*parts, filename or path.stem])


register(
    Format(
        id="voc",
        name="Pascal VOC XML",
        description="One XML file per image, with upright boxes in whole pixels.",
        modalities=frozenset({Modality.IMAGE}),
        kinds=frozenset({Kind.BBOX}),
        writer=_Writer,
        reader=_read,
        media_path=lambda r: f"JPEGImages/{r.name}",
        how_to_load=(
            "Annotations/ has one XML file per image, ImageSets/Main/ the list of images of each\n"
            "split, and JPEGImages/ the images when they were included.\n\n"
            "Pixels are counted from 1 and xmax and ymax belong to the box, as in the original\n"
            "data set: subtract 1 from xmin and ymin to get coordinates that start at 0."
        ),
    )
)
