"""GeoJSON, as programs for maps and for microscopes read and write it."""

import json

import numpy as np
import pytest
import shapely
from pyproj import Transformer
from sqlalchemy import update

from openannotate_server import geometry
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import session
from openannotate_server.ground import ground_of
from openannotate_server.label_imports import Fitter, Problems, Target
from openannotate_server.labels import LabelSchema
from openannotate_server.models import Item, new_id
from tests.formats_help import label, read, record, write
from tests.test_label_imports import bring_in, labels_by_key
from tests.world import World

SHAPES = ["bbox", "polygon", "polyline", "keypoints", "mask"]
SCHEMA = {
    "classes": [
        {
            "id": "house",
            "name": "House",
            "color": "#D55E00",
            "kinds": SHAPES,
            "skeleton": {"points": [{"id": "middle", "name": "Middle"}], "edges": []},
            "attributes": [{"id": "roof", "name": "Roof", "type": "text"}],
        }
    ]
}
WIDTH, HEIGHT = 40_000, 30_000
# Three centimeters a pixel, turned a little, in the zone of Accra.
PLACE = {"crs": "EPSG:32630", "transform": [0.03, 0.002, 810_000.5, 0.002, -0.03, 617_000.25]}
RING = [(20_000.5, 10_000), (20_100, 10_010), (20_120, 10_100), (20_000, 10_090)]
HOLE = [(20_040, 10_040), (20_060, 10_040), (20_060, 10_060), (20_040, 10_060)]


def fit(content: object, metadata: dict, name: str = "mosaic.geojson"):
    """Return what an import makes of a file, for one picture, and the problems it had."""
    [item], _ = read("geojson", json.dumps(content), name)
    schema, problems = LabelSchema.model_validate(SCHEMA), Problems()
    fitter = Fitter(SchemaChecker(schema), {}, problems, is_suggestion=False)
    target = Target(new_id(), "mosaic.tif", WIDTH, HEIGHT, "image", ground=ground_of(metadata))
    return fitter.fit(item, target), problems.sentences()


def farthest(a: dict, b: dict) -> float:
    """Return by how many pixels two payloads of one kind differ."""

    def numbers(data: dict) -> list[float]:
        if "rings" in data:
            region = shapely.normalize(geometry.area_of_rings(data["rings"]))
            return shapely.get_coordinates(region).ravel().tolist()
        if "points" in data:
            points = data["points"]
            points = points.values() if isinstance(points, dict) else points
            return [n for p in points for n in p[:2]]
        return [data[k] for k in "xywh"]

    left, right = numbers(a), numbers(b)
    assert len(left) == len(right)
    return max(abs(x - y) for x, y in zip(left, right, strict=True))


@pytest.mark.parametrize("metadata", [PLACE, {}], ids=["degrees", "pixels"])
def test_every_shape_goes_out_and_comes_back_to_the_same_place(metadata: dict):
    """Given all shapes on a mosaic and on a slide, both come back to a hundredth of a pixel."""
    size = (HEIGHT, WIDTH)
    labels = [
        label("bbox", "house", {"attributes": {"roof": "tin"}}, x=100.25, y=200.5, w=300, h=80),
        label("bbox", "house", x=5000, y=6000, w=300, h=80, r=30),
        label("polygon", "house", rings=[RING, HOLE]),
        label("polyline", "house", points=[(1, 1), (39_999, 29_999), (7, 29_000)]),
        label("keypoints", "house", points={"middle": (12.5, 13.5, 2)}),
        label("mask", "house", **geometry.to_mask("polygon", {"rings": [RING, HOLE]}, size)),
    ]
    one = record("image", *labels, key="mosaic.tif", metadata=metadata, width=WIDTH, height=HEIGHT)
    written = write("geojson", SCHEMA, one)
    assert written.files == ["mosaic.geojson"] and written.warnings == {}
    content = json.loads(written.text("mosaic.geojson"))
    assert "crs" not in content, "RFC 7946 knows only one"
    found, problems = fit(content, metadata)
    assert problems == []
    assert [x.kind for x in found] == [
        "bbox",
        "bbox",
        "polygon",
        "polyline",
        "keypoints",
        "polygon",
    ]
    assert found[0].attributes == {"roof": "tin"}
    assert not found[0].data.get("r") and found[1].data["r"] == pytest.approx(30, abs=1e-3)
    for before, after in zip(labels[:-1], found, strict=False):
        assert farthest(before.data, after.data) < 0.01
    # A mask is an outline along its pixels then, which fills the same ones.
    assert geometry.to_mask("polygon", _rounded(found[-1].data), size) == labels[-1].data


def _rounded(data: dict) -> dict:
    return {"rings": [[(round(x), round(y)) for x, y in ring] for ring in data["rings"]]}


def test_places_are_where_other_programs_find_them():
    """Given a house on a mosaic, PROJ finds it at the same place, and holes run the other way."""
    house = label("polygon", "house", rings=[RING, HOLE])
    one = record("image", house, key="m.tif", metadata=PLACE)
    [feature] = json.loads(write("geojson", SCHEMA, one).text("m.geojson"))["features"]
    outline, hole = (np.array(r) for r in feature["geometry"]["coordinates"])
    a, b, c, d, e, f = PLACE["transform"]
    lon, lat = Transformer.from_crs(32630, 4326, always_xy=True).transform(
        *np.array([(a * x + b * y + c, d * x + e * y + f) for x, y in RING]).T
    )
    expected = shapely.normalize(shapely.Polygon(np.stack([lon, lat], 1)))
    assert shapely.equals_exact(shapely.normalize(shapely.Polygon(outline)), expected, 1e-9)
    assert shapely.LinearRing(outline).is_ccw and not shapely.LinearRing(hole).is_ccw
    assert feature["properties"] == {"class": "House"}


def test_a_slide_looks_like_an_export_of_qupath():
    """Given a tumor on a slide, its class, color and attributes are where QuPath has them."""
    one = record("image", label("polygon", "house", {"attributes": {"roof": "tin"}}, rings=[RING]))
    [feature] = json.loads(write("geojson", SCHEMA, one).text("one.geojson"))["features"]
    assert feature["properties"] == {
        "objectType": "annotation",
        "classification": {"name": "House", "color": [213, 94, 0]},
        "metadata": {"Roof": "tin"},
    }
    assert feature["geometry"]["coordinates"][0][0] == [20_000.5, 10_000]


def _square(x: float, y: float, side: float) -> list:
    return [[[x, y], [x + side, y], [x + side, y + side], [x, y + side], [x, y]]]


def test_files_of_other_programs_are_understood():
    """Given files in the system of the raster, in degrees and in pixels, all find their place."""
    ground = ground_of(PLACE)
    corner = np.array([[1000.0, 2000.0], [1010.0, 2000.0]])
    (east, north), _ = corner @ np.array([[0.03, 0.002], [0.002, -0.03]]) + (810_000.5, 617_000.25)
    lon, lat = ground.to_degrees(corner)[0]

    def file(x: float, y: float, side: float, properties: dict, **more: object) -> dict:
        shape = {"type": "MultiPolygon", "coordinates": [_square(x, y, side)]}
        feature = {"type": "Feature", "properties": properties, "geometry": shape}
        return {"type": "FeatureCollection", "features": [feature], **more}

    utm = {"type": "name", "properties": {"name": "urn:ogc:def:crs:EPSG::32630"}}
    files = [
        file(east, north, 0.3, {"Type": "House", "fid": 7}, crs=utm),  # QGIS
        file(east, north, 0.3, {"building": "no", "area": 0.09}, name="house"),
        file(lon, lat, 1e-6, {"class_name": "House", "osm_id": 4}),
        file(1000, 2000, 10, {"label": "House"}),
        [file(1000, 2000, 10, {"classification": {"name": "House"}})["features"][0]],  # QuPath
    ]
    for content in files:
        [found], _ = fit(content, PLACE)
        x0, y0, x1, y1 = geometry.bounds_of(found.kind, found.data)
        assert found.class_id == "house"
        assert min(abs(x0 - 1000), abs(x1 - 1000)) < 1.1 and x1 - x0 < 15
        assert min(abs(y0 - 2000), abs(y1 - 2000)) < 1.1 and y1 - y0 < 15
    _, problems = fit(files[0], {})
    assert problems[0].startswith("Left out 1 label, because they are at places on the earth")
    _, problems = fit(file(12.5, 41.9, 1e-4, {"class": "House"}), PLACE)
    assert problems[0].startswith("Left out 1 label, because they are at places that this picture")


async def test_a_layer_goes_to_the_pictures_it_lies_on(world: World):
    """Given two mosaics side by side and a layer with a name of its own, each gets its houses.

    One across the edge goes to both, and one that no picture shows is reported.
    """
    owner = await world.person("owner")
    schema = {
        "classes": [{"id": "house", "name": "House", "color": "#D55E00", "kinds": ["polygon"]}]
    }
    project = await world.project(owner, images=2, schema=schema)
    async with session() as db:
        for n in range(2):
            place = PLACE | {"transform": [0.03, 0, 810_000 + 30 * n, 0, -0.03, 617_000]}
            values = {"meta": place, "width": 1000, "height": 1000}
            await db.execute(update(Item).where(Item.key.like(f"%{n}.jpg")).values(**values))
        await db.commit()
    layer = {
        "type": "FeatureCollection",
        "name": "house",
        "crs": {"type": "name", "properties": {"name": "EPSG:32630"}},
        "features": [
            {
                "type": "Feature",
                "properties": {},
                "geometry": {"type": "Polygon", "coordinates": _square(east, 616_990, 3)},
            }
            for east in (810_033, 810_028, 820_000)
        ],
    }
    options = {"format": "auto", "use_as": "final"}
    done = await bring_in(world, owner, project, json.dumps(layer), "layer.geojson", **options)
    [problem] = [p for p in done["result"]["problems"] if "none shows" in p]
    assert problem.startswith("Left out 1 label")
    found = await labels_by_key(world, owner, project)
    left, right = (
        sorted(geometry.bounds_of("polygon", x["data"]) for x in found[f"0000{n}.jpg"])
        for n in range(2)
    )
    assert left == [pytest.approx((933.3, 233.3, 1000, 333.3), 0.01)]
    assert right == [
        pytest.approx((0, 233.3, 33.3, 333.3), 0.01, 0.1),
        pytest.approx((100, 233.3, 200, 333.3), 0.01),
    ]


async def test_people_choose_which_mosaic_gets_a_layer(world: World):
    """Given two mosaics of one town, the unfinished one gets the labels, also if the file has the
    name of the other one, and people can choose. What is counted is what was matched."""
    owner = await world.person("owner")
    house = {"id": "house", "name": "House", "color": "#D55E00", "kinds": ["polygon"]}
    project = await world.project(owner, images=3, schema={"classes": [house]})
    async with session() as db:
        for n in range(3):  # the third one touches the town
            place = PLACE | {"transform": [0.03, 0, 810_000 + 20 * (n == 2), 0, -0.03, 617_000]}
            values = {"meta": place, "width": 1000, "height": 1000}
            await db.execute(update(Item).where(Item.key.like(f"%{n}.jpg")).values(**values))
        await db.commit()
    features = [
        {"type": "Feature", "properties": {"class": "House"}}
        | {"geometry": {"type": "Polygon", "coordinates": _square(east, 616_990, 3)}}
        for east in (810_002, 810_006, 810_010, 810_024)
    ]
    crs = {"type": "name", "properties": {"name": "EPSG:32630"}}
    layer = json.dumps({"type": "FeatureCollection", "crs": crs, "features": features})
    options = {"format": "auto", "use_as": "final"}
    await bring_in(world, owner, project, layer, "00000.geojson", **options)

    path = f"/projects/{project.id}/label-imports/preview"
    body = {"uri": await world.upload("00000.geojson", layer.encode()), "use_as": "final"}
    found = await owner.post(path, body)
    first, second = found["pictures"]
    assert [(p["key"], p["labels"], p["is_chosen"]) for p in (first, second)] == [
        ("00001.jpg", 4, True),
        ("00000.jpg", 4, False),
    ]
    assert (found["first_keys"], found["changes"]) == (["00001.jpg"], 1)
    both = [first["task_id"], second["task_id"]]
    found = await owner.post(path, body | {"use_as": "suggestions", "pictures": both})
    assert (found["matched_items"], found["rows"]) == (2, 2)
    assert (found["annotations"], found["labels"]) == (8, 8)

    await bring_in(world, owner, project, layer, "00000.geojson", **options)
    labels = await labels_by_key(world, owner, project)
    assert {key: len(x) for key, x in labels.items() if x} == {"00000.jpg": 4, "00001.jpg": 4}
