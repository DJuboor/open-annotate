"""What a model calls the classes of a project."""

import pytest

from openannotate_server.labels import ObjectClass
from openannotate_server.names import confirmed, match

KNOWN = [
    *("liver", "spleen", "kidney_left", "kidney_right", "adrenal_gland_left", "urinary_bladder"),
    *("adrenal_gland_right", "gallbladder", "inferior_vena_cava", "small_bowel", "colon"),
    *("vertebrae_L1", "vertebrae_L2", "rib_left_1", "rib_right_1", "kidney_cyst_left", "stomach"),
    *("clavicula_left", "thyroid_gland", "portal_vein_and_splenic_vein", "pancreas"),
]


def classes_of(*names: str) -> list[ObjectClass]:
    about = {"color": "#0891B2", "kinds": ["mask"]}
    return [ObjectClass(id=f"c{n}", name=name, **about) for n, name in enumerate(names)]


def known_as(*names: str) -> list[list[str]]:
    classes = classes_of(*names)
    found = match(classes, KNOWN)
    return [found.get(c.id, []) for c in classes]


@pytest.mark.parametrize(
    ("written", "called"),
    [
        ("Left kidney", ["kidney_left"]),
        ("Kidney (L)", ["kidney_left"]),
        ("Kidneys", ["kidney_left", "kidney_right"]),
        ("Bladder", ["urinary_bladder"]),
        ("Right adrenal", ["adrenal_gland_right"]),
        ("Postcava", ["inferior_vena_cava"]),
        ("Inferior vena cava", ["inferior_vena_cava"]),
        ("Small intestine", ["small_bowel"]),
        ("Portal vein", ["portal_vein_and_splenic_vein"]),
        ("Vertebrae", ["vertebrae_L1", "vertebrae_L2"]),
        ("L1 vertebra", ["vertebrae_L1"]),
        ("Ribs", ["rib_left_1", "rib_right_1"]),
        ("Left renal cyst", ["kidney_cyst_left"]),
        ("Left clavicle", ["clavicula_left"]),
        ("Thyroid", ["thyroid_gland"]),
        ("Pancreas", ["pancreas"]),
        ("Tumor", []),
        ("Liver lesion", []),
        ("Left lung", []),
    ],
)
def test_names_are_matched_by_what_they_mean(written: str, called: list[str]):
    """Given how people write the name of an organ, the one that the model uses is found."""
    assert known_as(written) == [called]


def test_a_side_goes_to_the_class_that_names_it():
    """Given a class for the left kidney and one for kidneys, the second gets only the right one."""
    assert known_as("Kidney", "Left kidney") == [["kidney_right"], ["kidney_left"]]


def test_people_have_the_last_word():
    """Given a correction, it counts, nothing leaves the class out, and lost names are forgotten."""
    classes = classes_of("Mass", "Liver", "Spleen", "Colon")
    said = {"c0": ["kidney_cyst_left"], "c1": [], "c2": ["gone_since_then"]}
    assert confirmed(classes, KNOWN, said) == {
        "c0": ["kidney_cyst_left"],
        "c2": ["spleen"],
        "c3": ["colon"],
    }
