"""GeoJSON: shapes on a map or on a slide, as QGIS, QuPath and most programs for maps read them.

Of a picture that says where on the earth it is, coordinates are longitude and latitude in degrees
(WGS 84), as RFC 7946 wants them. Of others they are pixels, and the features look like those of
QuPath. Files that come in may also use another coordinate system, when they name it or when it is
that of the picture. Only the picture can tell, so the import converts them, see ImportItem.crs.
"""

import re
from collections.abc import Iterator
from pathlib import PurePosixPath
from typing import Any

import numpy as np
import shapely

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
from openannotate_server.formats.common import as_text, leave_out, stem, warn_about_canary
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.ground import ground_of
from openannotate_server.labels import Kind, Modality

_KINDS = frozenset({Kind.BBOX, Kind.POLYGON, Kind.POLYLINE, Kind.KEYPOINTS, Kind.MASK})
_DIGITS = 10  # of degrees: a hundredth of a millimeter
_PEEK = 1 << 16


# --- Writing -----------------------------------------------------------------------------

Ring = list[tuple[float, float]]


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._attributes = AttributeNames(info.schema)
        self._colors = {c.id: list(bytes.fromhex(c.color[1:])) for c in info.schema.classes}

    def add(self, record: Record) -> None:
        ground = ground_of(record.item.metadata)
        shapes = [(label, *found) for label in record.labels if (found := self._shape(label))]
        lines = [line for _, _, parts in shapes for part in parts for line in part]
        if lines:
            points = np.array([point for line in lines for point in line], np.float64)
            points = np.round(ground.to_degrees(points), _DIGITS) if ground else np.round(points, 3)
            ends = np.cumsum([len(line) for line in lines])[:-1]
            lines = [part.tolist() for part in np.split(points, ends)]
        placed = iter(lines)
        features = []
        for label, kind, parts in shapes:
            moved = [[next(placed) for _ in part] for part in parts]
            say = self._on_earth if ground else self._in_qupath
            feature = {"type": "Feature", "id": str(label.id), "geometry": _geometry(kind, moved)}
            features.append(feature | {"properties": say(label)})
        content = {
            "type": "FeatureCollection",
            # Not part of GeoJSON, which allows it. Programs that do not know it skip it.
            "picture": {
                "name": record.item.key,
                "width": record.item.width,
                "height": record.item.height,
            },
            "features": features,
        }
        name = "/".join(filter(None, [record.split, f"{stem(record.name)}.geojson"]))
        self._archive.write(name, content)

    def _shape(self, label: ExportLabel) -> tuple[str, list[list[Ring]]] | None:
        """Return the kind of a geometry and its parts, each an outline and its holes."""
        kind, data = label.kind, label.data
        if kind == Kind.POLYLINE:
            return "LineString", [[data["points"]]]
        if kind == Kind.KEYPOINTS and len(data["points"]) == 1:
            ((x, y, _),) = data["points"].values()
            return "Point", [[[(x, y)]]]
        if kind == Kind.BBOX:
            return "Polygon", [[geometry.corners(data)]]
        if kind not in _KINDS or kind == Kind.KEYPOINTS:
            leave_out(self._archive, kind)
            return None
        rings = data.get("rings", ())
        if len(rings) == 1 and shapely.Polygon(rings[0]).is_valid:
            return "Polygon", [rings]
        parts = geometry.parts_of(geometry.to_polygon(kind, data))
        if not parts:
            self._archive.leave_out("Left out {n labels} that enclose nothing")
            return None
        return ("Polygon" if len(parts) == 1 else "MultiPolygon"), parts

    def _on_earth(self, label: ExportLabel) -> dict[str, Any]:
        """Return what becomes the columns of a table."""
        about = self._attributes.of(label.class_id, label.attributes)
        if label.confidence is not None:
            about.setdefault("confidence", label.confidence)
        if label.kind == Kind.BBOX:
            about["shape"] = "box"
        return about | {"class": self._names[label.class_id]}

    def _in_qupath(self, label: ExportLabel) -> dict[str, Any]:
        """Return what QuPath shows of an annotation. Its metadata is text."""
        color = self._colors[label.class_id]
        about: dict[str, Any] = {
            "objectType": "annotation",
            "classification": {"name": self._names[label.class_id], "color": color},
        }
        attributes = self._attributes.of(label.class_id, label.attributes)
        said = {k: as_text(v) for k, v in attributes.items() if v not in (None, "", [])}
        if said:
            about["metadata"] = said
        if label.confidence is not None:
            about["confidence"] = label.confidence
        return about | ({"shape": "box"} if label.kind == Kind.BBOX else {})

    def finish(self) -> None:
        """Everything is written already."""


def _geometry(kind: str, parts: list[list[Any]]) -> dict[str, Any]:
    if kind == "Point":
        return {"type": kind, "coordinates": parts[0][0][0]}
    if kind == "LineString":
        return {"type": kind, "coordinates": parts[0][0]}
    # Outlines run counterclockwise and holes clockwise, as seen in degrees.
    closed = [
        [_turned([*ring, ring[0]], is_hole=n > 0) for n, ring in enumerate(part)] for part in parts
    ]
    return {"type": kind, "coordinates": closed[0] if kind == "Polygon" else closed}


def _turned(ring: list[Any], *, is_hole: bool) -> list[Any]:
    return ring if shapely.LinearRing(ring).is_ccw != is_hole else ring[::-1]


# --- Reading -----------------------------------------------------------------------------

# Where files have the class, the most certain first. Shapefiles cut names off after ten letters.
_CLASS = ("class", "class_name", "classname", "label", "category", "category_name", "type")
# Data of OpenStreetMap says "building": "yes", or "landuse": "forest".
_TAGS = ("building", "landuse", "natural", "highway", "waterway", "leisure", "amenity")
_OURS = {"shape", "confidence", "classification", "objecttype", "metadata", "measurements"}
# People draw layers with a few columns, which are attributes. Those from a database have dozens.
_MOST_COLUMNS = 8


def _features(source: Source, name: str) -> tuple[list[Any], dict[str, Any]]:
    """Return the features of a file, and what it says besides them.

    Raises:
        ValueError: If it is not GeoJSON.
    """
    with source.open(name) as f:
        if b'"Feature' not in f.read(_PEEK):
            raise ValueError(f"{name} is not GeoJSON: it has no features")
    content = source.json(name)
    if isinstance(content, list):  # as QuPath can write it
        return content, {}
    if content.get("type") == "Feature":
        return [content], {}
    if content.get("type") != "FeatureCollection" or not isinstance(content.get("features"), list):
        raise ValueError(f"{name} is not GeoJSON: it has no list of features")
    return content["features"], content


def _class_of(properties: dict[str, Any], otherwise: str) -> tuple[str, str | None]:
    """Return the class of a feature, and in which property it was."""
    found = properties.get("classification")
    if isinstance(found, dict):  # QuPath, which joins names of several levels like this itself
        names = found.get("names")
        name = found.get("name") or (": ".join(map(str, names)) if names else None)
        return str(name or otherwise), "classification"
    by_name = {str(k).lower(): k for k in properties}
    for wanted in _CLASS:
        value = properties.get(by_name.get(wanted, ""))
        if isinstance(value, str | int) and not isinstance(value, bool) and value != "":
            return str(value), by_name[wanted]
    for wanted in _TAGS:
        value = properties.get(by_name.get(wanted, ""))
        if isinstance(value, str) and value and value.lower() != "no":
            return (wanted if value.lower() == "yes" else value), by_name[wanted]
    return otherwise, None


def _shapes(shape: dict[str, Any], is_box: bool) -> Iterator[tuple[Kind, dict[str, Any]]]:
    """Yield the labels that a geometry is. Several lines or points are one each."""
    kind, places = shape["type"], shape.get("coordinates")
    if kind == "GeometryCollection":
        for part in shape["geometries"]:
            yield from _shapes(part, is_box)
    elif kind in ("Polygon", "MultiPolygon"):
        parts = [places] if kind == "Polygon" else places
        rings = [_open(ring) for part in parts for ring in part]
        rings = [ring for ring in rings if len(ring) > 2]
        if is_box and len(rings) == 1 and len(rings[0]) == 4:
            yield Kind.BBOX, {"rings": rings}
        elif rings:
            yield Kind.POLYGON, {"rings": rings}
    elif kind in ("LineString", "MultiLineString"):
        for line in [places] if kind == "LineString" else places:
            yield Kind.POLYLINE, {"points": [p[:2] for p in line]}
    elif kind in ("Point", "MultiPoint"):
        for x, y, *_ in [places] if kind == "Point" else places:
            yield Kind.KEYPOINTS, {"points": {"0": (x, y, 2)}}
    else:
        raise ValueError(f"{kind} is no geometry of GeoJSON")


def _open(ring: list[Any]) -> list[Any]:
    points = [p[:2] for p in ring]  # some have a height
    return points[:-1] if len(points) > 1 and points[0] == points[-1] else points


def _read(source: Source) -> Iterator[ImportItem]:
    files = source.files(".geojson", ".json")
    if not files:
        raise ValueError("there are no .geojson files in it")
    for name in files:
        features, about = _features(source, name)
        without_end = re.sub(r"\.(geo)?json$", "", name, flags=re.IGNORECASE)
        picture = about.get("picture") if isinstance(about.get("picture"), dict) else {}
        otherwise = str(about.get("name") or PurePosixPath(without_end).name)
        labels: list[ImportLabel] = []
        is_pixels = False
        try:
            for feature in features:
                properties = feature.get("properties") or {}
                is_pixels |= "objectType" in properties or "classification" in properties
                labels += _labels(feature, properties, otherwise)
            crs = _crs(about)
        except (KeyError, TypeError, AttributeError, ValueError, IndexError) as exc:
            what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
            raise ValueError(f"{name}: {what}") from exc
        size = (picture.get("width"), picture.get("height"))
        columns = {name for label in labels for name in label.attributes}
        yield ImportItem(
            str(picture.get("name") or without_end),
            labels,
            size=size if is_pixels and all(isinstance(n, int) for n in size) else None,
            crs=None if is_pixels and not crs else crs,
            is_table=len(columns) > _MOST_COLUMNS and not picture and not is_pixels,
        )


def _labels(
    feature: dict[str, Any], properties: dict[str, Any], otherwise: str
) -> Iterator[ImportLabel]:
    if not feature.get("geometry"):
        return
    name, where = _class_of(properties, otherwise)
    said = properties.get("metadata")
    if not isinstance(said, dict):
        said = {
            k: v
            for k, v in properties.items()
            if k != where and k.lower() not in _OURS and isinstance(v, str | int | float | bool)
        }
    confidence = properties.get("confidence")
    is_number = isinstance(confidence, int | float) and not isinstance(confidence, bool)
    for kind, data in _shapes(feature["geometry"], properties.get("shape") == "box"):
        yield ImportLabel(
            name, kind, data, dict(said), confidence=float(confidence) if is_number else None
        )


def _crs(about: dict[str, Any]) -> str:
    """Return the coordinate system a file names, or "" when it names none."""
    found = about.get("crs")
    return str(found["properties"]["name"]) if isinstance(found, dict) else ""


register(
    Format(
        id="geojson",
        name="GeoJSON",
        description="Outlines, lines and points on a map or a slide, for QGIS and QuPath.",
        modalities=frozenset({Modality.IMAGE}),
        kinds=_KINDS,
        writer=_Writer,
        reader=_read,
        how_to_load=(
            "Every picture has a .geojson file with the same name.\n\n"
            "Of a picture that says where on the earth it is, coordinates are longitude and\n"
            "latitude (WGS 84). Drag the file onto the map in QGIS, or load it with geopandas:\n\n"
            "    import geopandas\n"
            '    houses = geopandas.read_file("mosaic.geojson")\n\n'
            "Of all others, coordinates are pixels from the top left of the picture. Open the\n"
            "picture in QuPath and drag the file onto it.\n\n"
            "Boxes are polygons with four corners, whose property shape is box. Masks are\n"
            "outlines along the edges of their pixels."
        ),
    )
)
