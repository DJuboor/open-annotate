"""What TotalSegmentator finds under an open license, and which of its models finds it.

TotalSegmentator has one model for the usual organs and about 50 for special things. Most of them
are Apache-2.0. Those for the chambers of the heart, tissue types, the face, arteries and some
others need a license of their own, also where the program itself does not say so. That is why this
is a list of those that need none, from its README, and not all that it has:
https://github.com/wasserthal/TotalSegmentator#subtasks
"""

from functools import cache

from totalsegmentator.registry import get_task_classes, requires_license

# Where two find the same thing, the first one counts.
CT = (
    "kidney_cysts",
    "total",
    "lung_vessels",
    "lung_nodules",
    "pleural_pericard_effusion",
    "liver_vessels",
    "liver_lesions",
    "liver_segments",
    "abdominal_muscles",
    "trunk_cavities",
    "breasts",
    "hip_implant",
    "body",
    "cerebral_bleed",
    "ventricle_parts",
    "head_glands_cavities",
    "headneck_bones_vessels",
    "headneck_muscles",
    "head_muscles",
    "oculomotor_muscles",
    "craniofacial_structures",
    "teeth",
    "vertebrae_body",
    "vertebrae_pp",
)
MR = ("vertebrae_mr", "total_mr", "liver_segments_mr", "liver_lesions_mr", "body_mr")
USUAL = ("total", "total_mr")  # those that can look at 3 mm, and for some organs only

# What people ask for and the model for CT only has in parts.
_LUNG = {
    "lung_left": ("lung_upper_lobe_left", "lung_lower_lobe_left"),
    "lung_right": ("lung_upper_lobe_right", "lung_middle_lobe_right", "lung_lower_lobe_right"),
}
# Both lungs as one, and all vertebrae as one. There are better ones for each of them.
_LEFT_OUT = {"lung", "vertebrae"}


@cache
def found_in(kind: str) -> dict[str, tuple[str, tuple[str, ...]]]:
    """Return what can be found in a CT or an MR: the task, and the names it has there."""
    found: dict[str, tuple[str, tuple[str, ...]]] = {}
    for task in MR if kind == "MR" else CT:
        if requires_license(task):  # it has changed since this list was written
            continue
        for name in get_task_classes(task).values():
            if name not in _LEFT_OUT:
                found.setdefault(name, (task, (name,)))
    if kind != "MR":
        found |= {name: ("total", parts) for name, parts in _LUNG.items()}
    return found


def names() -> list[str]:
    """Return everything that can be found in some scan, the usual organs first."""
    both = found_in("CT") | found_in("MR")
    return sorted(both, key=lambda name: both[name][0] not in USUAL)


def by_task(wanted: list[str], kind: str) -> dict[str, list[str]]:
    """Return which tasks find these names, and what they call them. What no task finds is left."""
    here, asked = found_in(kind), dict[str, list[str]]()
    for name in wanted:
        if name in here:
            task, parts = here[name]
            asked.setdefault(task, []).extend(parts)
    return asked
