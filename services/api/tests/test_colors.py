"""Colors for classes that come without one."""

import json
from pathlib import Path

from openannotate_server.colors import next_colors
from openannotate_server.labels import LabelSchema

# The test of the web app reads the same file.
CASES = json.loads((Path(__file__).parent / "files" / "class_colors.json").read_text())


def test_colors_are_those_of_the_web_app():
    """Given the same colors in use, the server chooses what the web app does: 365 different ones
    when there are none, and one that is new when there are 365 already."""
    assert len(set(CASES[0]["colors"])) == 365
    for case in CASES:
        assert next_colors(case["used"], len(case["colors"])) == case["colors"]


def test_classes_without_a_color_get_one():
    """Given a schema from a script, classes keep their colors and the others get new ones."""
    classes = [{"id": f"c{n}", "name": f"Class {n}", "kinds": ["bbox"]} for n in range(80)]
    classes[3]["color"] = "#0072B2"
    colors = [c.color for c in LabelSchema.model_validate({"classes": classes}).classes]
    assert colors[3] == "#0072B2"
    assert len(set(colors)) == 80
