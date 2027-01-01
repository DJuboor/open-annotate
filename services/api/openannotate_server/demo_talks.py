"""Conversations that people held with two versions of an invented assistant, to show the project.

They come as an export of ours, so they can be added to an organization in which nobody connected
a model: this writes a file for "Move from another tool" in "New project".

    uv run python -m openannotate_server.demo_talks talks.zip

With a name that ends in .json it writes what can be said in the open ones, for the public site.

The people are those of the demo. Where they have no account, they become names.
"""

import hashlib
import io
import json
import sys
import uuid
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import yaml

NAME = "Talk with the new assistant"
SUMMARY = (
    "Conversations with two versions of an assistant. People say which answer is better, and go on "
    "with it."
)
_MODELS = {"tuned": "Fjord 7B tuned", "base": "Fjord 7B"}
_SCHEMA = {
    "questions": [
        {
            "id": "better",
            "title": "Which answer is better?",
            "type": "preference",
            "required": True,
        },
        {
            "id": "solved",
            "title": "Did you get the help you wanted?",
            "type": "boolean",
            "required": True,
        },
    ]
}


def instructions() -> str:
    """Return the instructions of the template that such a project begins with."""
    template = Path(__file__).parent / "templates" / "talk-compare.yaml"
    return yaml.safe_load(template.read_text("utf-8"))["instructions"]


def packed(now: datetime) -> bytes:
    """Return the conversations as an export of ours, held in the four weeks before now."""
    lines = [
        json.dumps(_line(n, talk, now), ensure_ascii=False) for n, talk in enumerate(_talks(), 1)
    ]
    about = {
        "format": "openannotate/1",
        "talk": {"models": [{"name": m} for m in _MODELS.values()], "min_turns": 2, "max_turns": 8},
    }
    file = io.BytesIO()
    with zipfile.ZipFile(file, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("export.json", json.dumps(about))
        archive.writestr("schema.json", json.dumps(_SCHEMA))
        archive.writestr("labels.jsonl", "\n".join(lines))
    return file.getvalue()


def waiting() -> dict[str, list[dict[str, Any]]]:
    """Return what can be said in open conversations, by their topics, with the answers to it."""
    return {
        talk["topic"]: [
            {
                "message": said["me"],
                "responses": [
                    {"id": i, "content": said[m]} for i, m in _order(talk["topic"], n).items()
                ],
            }
            for n, said in enumerate(talk["waiting"])
        ]
        for talk in _talks()
        if "waiting" in talk
    }


def _talks() -> list[dict[str, Any]]:
    return yaml.safe_load(Path(__file__).with_suffix(".yaml").read_text("utf-8"))


def _order(key: str, turn: int) -> dict[str, str]:
    """Return which model is a and which is b, another one from turn to turn."""
    order = sorted(_MODELS, key=lambda m: hashlib.sha256(f"{key}{turn}{m}".encode()).digest())
    return dict(zip("ab", order, strict=True))


def _line(number: int, talk: dict[str, Any], now: datetime) -> dict[str, Any]:
    key = f"conversation-{number}"
    line = {"key": key, "item": {"content": {"topic": talk["topic"]}}, "labels": []}
    if "turns" not in talk:
        return line
    turns, labels = [], [_label(key, "solved", talk["solved"])]
    for n, said in enumerate(talk["turns"]):
        place = f"turns/{n}"
        order = _order(key, n)
        ids = {m: i for i, m in order.items()}
        better = said["better"] if order["a"] == "base" else -said["better"]
        note = said.get("note", "").format(**{m: i.upper() for m, i in ids.items()})
        labels.append(_label(key, "better", better, place, note))
        turns.append(
            {
                "message": said["me"],
                "responses": [
                    {"id": i, "model": _MODELS[m], "content": said[m]} for i, m in order.items()
                ],
                "chosen": "b" if better > 0 else "a",
                "rewritten": said.get("rewritten"),
            }
        )
    done = {
        "stage": "annotate",
        "user": f"{talk['by']}@example.com",
        "submitted_at": (now - timedelta(days=talk["days"], minutes=37 * number)).isoformat(),
        "active_ms": 170_000 * len(turns),
        "labels": labels,
        "turns": turns,
    }
    return line | {"labels": labels, "turns": turns, "label_sets": [done]}


def _label(key: str, question: str, value: Any, target: str = "", note: str = "") -> dict[str, Any]:
    data = {"value": value, "target": target, "note": note}
    return {
        "id": str(uuid.uuid5(uuid.NAMESPACE_OID, f"{key}/{question}/{target}")),
        "class_id": question,
        "kind": "answer",
        "data": {k: v for k, v in data.items() if v != ""},
    }


if __name__ == "__main__":
    to = Path(sys.argv[1])
    if to.suffix == ".json":
        to.write_text(json.dumps(waiting(), ensure_ascii=False), "utf-8")
    else:
        to.write_bytes(packed(datetime.now(UTC)))
