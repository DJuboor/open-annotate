"""Conversations that people held with two versions of an invented assistant, to show the project.

They come as an export of ours, so they can be added to an organization in which nobody connected
a model: this writes a file for "Move from another tool" in "New project".

    uv run python -m openannotate_server.demo_talks talks.zip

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
            "explain": True,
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
    talks = yaml.safe_load(Path(__file__).with_suffix(".yaml").read_text("utf-8"))
    lines = [json.dumps(_line(n, talk, now), ensure_ascii=False) for n, talk in enumerate(talks, 1)]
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


def _line(number: int, talk: dict[str, Any], now: datetime) -> dict[str, Any]:
    key = f"conversation-{number}"
    line = {"key": key, "item": {"content": {"topic": talk["topic"]}}, "labels": []}
    if "turns" not in talk:
        return line
    turns, labels = [], [_label(key, "solved", talk["solved"])]
    for n, said in enumerate(talk["turns"]):
        place = f"turns/{n}"
        order = sorted(_MODELS, key=lambda m: hashlib.sha256(f"{key}{n}{m}".encode()).digest())
        ids = dict(zip(order, "ab", strict=True))
        better = said["better"] if order[0] == "base" else -said["better"]
        note = said.get("note", "").format(**{m: i.upper() for m, i in ids.items()})
        labels.append(_label(key, "better", better, place, note))
        turns.append(
            {
                "message": said["me"],
                "responses": [
                    {"id": ids[m], "model": _MODELS[m], "content": said[m]} for m in order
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
    Path(sys.argv[1]).write_bytes(packed(datetime.now(UTC)))
