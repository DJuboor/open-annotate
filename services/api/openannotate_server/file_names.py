r"""Finding items by what other files call them.

A table or a file with labels says cat1, 1 or C:\photos\cat1.jpg about the item train/cat1.jpg.
"""

import re
import uuid
from collections import defaultdict
from pathlib import PurePosixPath

# Folders that say what files are for or what is in them, and not of which kind they are.
PURPOSES = (
    r"train(ing)?|val(id(ation)?)?|dev|test(ing)?|data(set)?|raw|files?|images?|imgs?|photos?"
    r"|pictures?|pics?|frames?|audios?|sounds?|wavs?|clips?|videos?|texts?|txt|docs?|documents?"
    r"|jpe?g|png|downloads?|uploads?|dcim"
)
_SCAN = re.compile(r"\.nii(\.gz)?$", re.IGNORECASE)
_ROBOFLOW = re.compile(r"_[a-z]{3,4}\.rf\.\w+(\.\w+)?$", re.IGNORECASE)
_ANY_SCAN = {"ct", "cta", "mr", "mri", "pet", "image", "img", "scan", "volume"}


class FileNames:
    """The keys of many items, to find the ones that a name can mean."""

    def __init__(self) -> None:
        self._by_stem: dict[str, list[tuple[uuid.UUID, str]]] = {}
        self._by_number: dict[int, list[tuple[uuid.UUID, str]]] = defaultdict(list)

    def add(self, key: str, item: uuid.UUID) -> None:
        """Remember an item, or whatever else goes with it, by its key."""
        stem = _stem(key)
        # The ending of the pictures of Cityscapes, which its labels do not have.
        for each in {stem, stem.removesuffix("_leftImg8bit")}:
            self._by_stem.setdefault(each, []).append((item, key))
        if stem.isdecimal():
            self._by_number[int(stem)].append((item, key))

    def find(self, name: str) -> list[uuid.UUID]:
        """Return the items that a name can mean. The folders decide between files of one name."""
        path = name.replace("\\", "/")
        file, stem = PurePosixPath(path).name, _stem(path)
        same_stem = self._by_stem.get(stem, [])
        same_name = [c for c in same_stem if PurePosixPath(c[1]).name == file]
        found = same_name or self._by_stem.get(file, []) or same_stem
        if not found:  # Roboflow calls cat1.jpg cat1_jpg.rf.e2a4….jpg
            found = self._by_stem.get(_ROBOFLOW.sub("", file), [])
        if not found and "__" in file:  # our folders for classes have a__1.jpg for a/1.jpg
            return self.find(file.replace("__", "/"))
        if not found and stem.isdecimal():
            found = self._by_number.get(int(stem), [])  # 540502 is 000000540502.jpg
        if len(found) > 1:
            scores = [(key == path, _alike(path, key)) for _, key in found]
            found = [c for c, score in zip(found, scores, strict=True) if score == max(scores)]
        return [item for item, _ in found]


def _stem(key: str) -> str:
    """Return a file name without its extension, which is what other files are named after.

    A NIfTI file can say no more than what kind of scan it is, and is then called by its folder.
    nnU-Net adds the number of a channel to it.
    """
    path = PurePosixPath(key)
    if not _SCAN.search(path.name):
        # Files of DICOM are often called by an id, whose last number is no extension.
        return path.name if path.suffix[1:].isdecimal() else path.stem
    name = _SCAN.sub("", path.name).removesuffix("_0000")
    return path.parent.name if name.lower() in _ANY_SCAN and path.parent.name else name


def _alike(a: str, b: str) -> int:
    """Return how many folders two paths share, counted from the end."""
    pairs = zip(PurePosixPath(a).parts[-2::-1], PurePosixPath(b).parts[-2::-1], strict=False)
    n = 0
    for left, right in pairs:
        if left != right:
            break
        n += 1
    return n
