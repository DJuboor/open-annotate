"""Which criteria that came with the items people read differently, because they are badly written.

Every prompt brings its own criteria, so each is answered a few times and says little about how
well people agree. All of them together do: agreement.py takes them as one question.
"""

from collections.abc import Mapping, Sequence
from itertools import combinations
from typing import Any

from openannotate_server.agreement import AnyLabel, Comparer
from openannotate_server.checks import criterion_in, targets_of
from openannotate_server.judging import wilson
from openannotate_server.labels import OWN_WORDS, LabelSchema
from openannotate_server.response_order import letters_of

Json = dict[str, Any]

_SHOWN = 50  # criteria
_EXAMPLES = 5  # of each


class Readings:
    """Collects which criteria people answer differently about the same response.

    Criteria with the same words are one, whichever prompt they came with.
    """

    def __init__(self, schema: LabelSchema) -> None:
        self._comparer = Comparer(schema)
        self._questions = [
            q for q in schema.questions if q.scope == "criterion" and q.type not in OWN_WORDS
        ]
        self._found: dict[tuple[str, str], Json] = {}

    def add(
        self, task_id: Any, key: str, content: Json | None, labels: Mapping[str, Sequence[AnyLabel]]
    ) -> None:
        """Add an item, with the labels of each person by their id."""
        said = {who: self._comparer.read(theirs).answers for who, theirs in labels.items()}
        letters = letters_of(task_id, content) if self._questions else {}
        for question in self._questions:
            for target in targets_of(question, content or {}):
                asked = (question.id, target)
                given = {who: answers[asked] for who, answers in said.items() if asked in answers}
                criterion = criterion_in(content, target)
                if len(given) < 2 or criterion is None or target is None:
                    continue
                words = " ".join(criterion["criterion"].split())
                row = self._found.setdefault(
                    (question.id, words.casefold()),
                    {
                        "class_id": question.id,
                        "criterion": words,
                        "pairs": 0,
                        "differ": 0,
                        "items": set(),
                        "examples": [],
                    },
                )
                pairs = list(combinations(given.values(), 2))
                differ = sum(a != b for a, b in pairs)
                row["items"].add(key)
                row["pairs"] += len(pairs)
                row["differ"] += differ
                is_new = all(e["key"] != key for e in row["examples"])
                if differ and is_new and len(row["examples"]) < _EXAMPLES:
                    response = target.removeprefix("responses/").partition("/")[0]
                    row["examples"].append(
                        {
                            "task_id": str(task_id),
                            "key": key,
                            "response": letters.get(response),
                            "said": [{"user_id": w, "value": v} for w, v in given.items()],
                        }
                    )

    def result(self) -> Json | None:
        """Return the criteria that people read differently, the clearest first."""
        if not self._questions:
            return None
        rows = [row | {"items": len(row["items"])} for row in self._found.values()]
        differing = sorted(
            (row for row in rows if row["differ"]),
            key=lambda row: (-wilson(row["differ"], row["pairs"])[0], row["criterion"]),
        )
        return {"compared": len(rows), "differ": len(differing), "worst": differing[:_SHOWN]}
