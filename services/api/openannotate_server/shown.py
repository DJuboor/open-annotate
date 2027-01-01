"""Since when people are asked a question, so that an empty answer can be told from none at all.

Somebody who saw a question with several options and ticked none has answered it. Somebody who did
the work before the question existed has not, and neither has somebody whose labels came from a file
that says nothing about it.
"""

import uuid
from collections.abc import Iterable, Mapping
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.checks import Label, SchemaChecker
from openannotate_server.labels import Kind
from openannotate_server.models import OntologyVersion


async def asked_since(db: AsyncSession, version_id: uuid.UUID) -> dict[str, datetime]:
    """Return when each question was added that the first version of a label schema did not have."""
    used = await db.get_one(OntologyVersion, version_id)
    versions = select(OntologyVersion.created_at, OntologyVersion.label_schema).where(
        OntologyVersion.ontology_id == used.ontology_id, OntologyVersion.version <= used.version
    )
    found: dict[str, datetime] = {}
    first: set[str] = set()
    for added_at, schema in await db.execute(versions.order_by(OntologyVersion.version.desc())):
        first = {q["id"] for q in schema.get("questions", [])}
        found |= dict.fromkeys(first, added_at)
    return {q: at for q, at in found.items() if q not in first}


def nothing_ticked(
    checker: SchemaChecker,
    labels: Iterable[Label],
    content: dict[str, Any] | None,
    since: Mapping[str, datetime],
    submitted_at: datetime | None,
    *,
    is_from_file: bool,
) -> list[tuple[str, str | None]]:
    """Return the questions that somebody saw and ticked nothing in, with the part of the item.

    Args:
        checker: The label schema.
        labels: What this person said.
        content: What the item holds.
        since: When questions were added, see asked_since.
        submitted_at: When this person was done.
        is_from_file: The labels were imported. Then only an answer that says "none" is one.
    """
    labels = list(labels)
    said = {(x.class_id, x.data.get("target")) for x in labels if x.kind == Kind.ANSWER}
    return [
        asked
        for asked in checker.nothing_ticked(labels, content)
        if asked in said
        or not (is_from_file or (submitted_at and submitted_at < since.get(asked[0], submitted_at)))
    ]
