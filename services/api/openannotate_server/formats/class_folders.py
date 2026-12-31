"""A folder for each class with its files in it, as most programs that train classifiers read it.

files.txt lists where each file belongs. It is enough to read the labels, without the files.
"""

import re
from collections import Counter
from collections.abc import Iterator, Sequence
from itertools import takewhile
from pathlib import PurePosixPath
from typing import Any

from openannotate_server.file_names import PURPOSES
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
    safe_name,
)
from openannotate_server.formats.common import leave_out
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality
from openannotate_server.letters import decoded

_LIST = "files.txt"
_ENDINGS = (
    *(".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff", ".webp", ".avif", ".heic", ".jp2"),
    *(".wav", ".mp3", ".flac", ".ogg", ".opus", ".m4a", ".aac", ".aif", ".aiff"),
    *(".mp4", ".mov", ".avi", ".mkv", ".webm", ".m4v", ".mpg", ".mpeg", ".pdf"),
)
_BESIDE = re.compile(r"(^|/)((read.?me|licen[cs]e)[^/]*|files\.txt|thumbs\.db|desktop\.ini)$", re.I)
_NO_CLASS = re.compile(rf"({PURPOSES}|(19|20)\d\d([-_.]?\d\d){{0,2}})$", re.IGNORECASE)


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._question = next(
            (
                q
                for q in info.schema.questions
                if q.scope == "item" and q.type in ("select", "boolean", "rating")
            ),
            None,
        )
        options = self._question.options if self._question else ()
        # Two answers never share a folder, also when their names differ only in a slash.
        self._folders = unique_names(
            o.model_copy(update={"name": safe_name(re.sub(r"[/\\]", "_", o.name))}) for o in options
        )
        self._said_where = False

    def _is_folder(self, label: ExportLabel) -> bool:
        return (
            self._question is not None
            and label.kind is Kind.ANSWER
            and label.class_id == self._question.id
        )

    def _folder(self, value: Any) -> str:
        if isinstance(value, bool):
            return "yes" if value else "no"
        return self._folders.get(value, str(value)) if isinstance(value, str) else f"{value:g}"

    def media_path(self, record: Record) -> str:
        """Return where the file of an item belongs, or nothing when no answer says it."""
        found = next((x for x in record.labels if self._is_folder(x)), None)
        if found is None:
            return ""
        folder = self._folder(found.data["value"])
        # A folder in here would be another class to programs that look for them.
        return f"{record.split or 'train'}/{folder}/{record.name.replace('/', '__')}"

    def add(self, record: Record) -> None:
        for label in record.labels:
            if not self._is_folder(label):
                leave_out(self._archive, label.kind)
        path = self.media_path(record)
        if not path:
            asked = f" to “{self._question.title}”" if self._question else ""
            self._archive.warn(f"Left out {{n items}} without an answer{asked}")
            return
        self._archive.open(_LIST).write(f"{path}\n".encode())
        if (text := (record.item.content or {}).get("text")) is not None:
            self._archive.write(path, text)
        elif not record.media_path and not self._said_where:
            self._said_where = True
            self._archive.warn(f"The files are not in this archive. {_LIST} says where they belong")

    def finish(self) -> None:
        """Everything is written already."""


# --- Reading -----------------------------------------------------------------------------


def _class_in(folders: Sequence[str]) -> str | None:
    """Return the class that a file is in: the nearest folder that does not say what it is for."""
    return next((f for f in reversed(folders) if not _NO_CLASS.match(f)), None)


def _text(source: Source, name: str) -> str:
    with source.open(name) as file:
        try:
            return decoded(file.read())
        except UnicodeError as exc:
            raise ValueError(f"{name} is no text, although it is called like one") from exc


def _has_words(source: Source, names: Sequence[str]) -> bool:
    """Return whether these are texts to label. Labels of other tools have more digits."""
    said = "".join(_text(source, name) for name in names[:5])
    return sum(map(str.isalpha, said)) > sum(map(str.isdigit, said))


def _read(source: Source) -> Iterator[ImportItem]:
    names = source.files(*_ENDINGS)
    if not names and (lists := source.files(_LIST)):
        lines = (line.strip().replace("\\", "/") for line in source.lines(lists[0]))
        names = [line for line in lines if line.lower().endswith(_ENDINGS)]
    if are_texts := not names:
        names = [n for n in source.files(".txt") if not _BESIDE.search(n)]
    folders = [PurePosixPath(name).parts[:-1] for name in names]
    # Folders that all files are in say nothing, such as "flowers" in flowers/rose/1.jpg.
    ends = zip(min(folders, default=()), max(folders, default=()), strict=False)
    shared = sum(1 for _ in takewhile(lambda pair: pair[0] == pair[1], ends))
    classes = [_class_in(parts[shared:]) for parts in folders]
    sizes = Counter(c for c in classes if c)
    # A folder for every patient is no class.
    is_sorted = len(sizes) > 1 and sizes.total() >= 2 * len(sizes)
    if not is_sorted or (are_texts and not _has_words(source, names)):
        raise ValueError("the files are not in a folder for each class")
    known = {*names}
    for name in source.files():
        if name not in known and not _BESIDE.search(name):
            source.warn("Left out {n files} that nothing here can read labels from")
    for name, found in zip(names, classes, strict=True):
        said = ImportLabel("Class", Kind.ANSWER, {"value": found}, is_typed=False)
        labels = [said] if found else []
        if are_texts:
            yield ImportItem(name, labels, content={"text": _text(source, name)})
        else:
            yield ImportItem(name, labels, file=name)


def has_only_files(source: Source) -> bool:
    """Return whether there are pictures or recordings, or their names, and nothing about them."""
    return all(n.lower().endswith(_ENDINGS) or _BESIDE.search(n) for n in source.files())


register(
    Format(
        id="class_folders",
        name="Folder for each class",
        description="The files in a folder for each answer to a question, for training.",
        modalities=frozenset(
            {Modality.IMAGE, Modality.AUDIO, Modality.VIDEO, Modality.DOCUMENT, Modality.TEXT}
        ),
        kinds=frozenset({Kind.ANSWER}),
        writer=_Writer,
        reader=_read,
        how_to_load=(
            "There is one folder per split, with a folder for each answer in it. files.txt lists\n"
            "all files. A folder of an item is a part of its name here: a/1.jpg is a__1.jpg.\n\n"
            "    from torchvision.datasets import ImageFolder\n"
            '    data = ImageFolder("train")\n\n'
            "Keras reads it with image_dataset_from_directory or text_dataset_from_directory,\n"
            "Ultralytics with yolo classify train data=., and scikit-learn reads texts with\n"
            'load_files("train", encoding="utf-8").'
        ),
    )
)
