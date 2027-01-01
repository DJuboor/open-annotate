"""In which order people see the responses of a chat, and the letters they know them by.

Whoever compares responses favors the first a little, and soon learns that the second is always
the new model. So every task has an order of its own. It is the same for everybody on the task,
because people write "A forgets the deadline" and others must understand it.

Labels never depend on it: a preference and a target always refer to the item.
"""

import hashlib
import re
import uuid
from typing import Any

# What models call the responses in what they write.
NAMED = re.compile(r"\bresponse[_ ](\d+)\b", re.IGNORECASE)


def order_of(task_id: uuid.UUID, content: dict[str, Any] | None) -> list[str]:
    """Return the ids of the responses as they stand on the screen, the first is A."""
    ids = [r["id"] for r in (content or {}).get("responses") or []]
    return sorted(ids, key=lambda i: hashlib.sha256(f"{task_id}/{i}".encode()).digest())


def letters_of(task_id: uuid.UUID, content: dict[str, Any] | None) -> dict[str, str]:
    """Return the letter of each response, by its id."""
    return {r: chr(ord("A") + n) for n, r in enumerate(order_of(task_id, content))}


def in_letters(text: str, task_id: uuid.UUID, content: dict[str, Any] | None) -> str:
    """Return what a model wrote with the letters that people see.

    Models get the responses in the order of the item, named response_1, response_2 and so on.
    """
    letters = letters_of(task_id, content)
    names = {
        str(n): letters[r["id"]] for n, r in enumerate((content or {}).get("responses") or [], 1)
    }
    return NAMED.sub(lambda found: names.get(found[1], found[0]), text)
