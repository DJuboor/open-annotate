"""What people write criteria for: the dataset in which others grade by them.

Somebody writes the criteria of a prompt as the answer to a question of the type rubric. Graded are
items of another dataset, which hold a copy of them. So whoever changes their answer later changes
nothing under the hands of those who grade, and both projects keep what they were about.
"""

import uuid
from collections import Counter

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.errors import Problem
from openannotate_server.items import connection_of, count_items_in, map_soon
from openannotate_server.labels import LabelSchema, Modality, Question
from openannotate_server.maps import holder, is_finished
from openannotate_server.models import (
    Annotation,
    Assignment,
    Dataset,
    Item,
    Project,
    Task,
    new_id,
)

_MOST_TAGS = 50
_LONGEST_NAME = 200


def question_in(schema: LabelSchema) -> Question:
    """Return the question that is answered with criteria.

    Raises:
        Problem: 422 when there is none.
    """
    found = next((q for q in schema.questions if q.type == "rubric"), None)
    if found is None:
        raise Problem(422, "no_rubric", "Nobody writes criteria in this project")
    return found


async def used_tags(db: AsyncSession, project_id: uuid.UUID, question: Question) -> list[str]:
    """Return the tags that criteria of a project have, the most frequent first."""
    found = await db.scalars(
        text("""
            SELECT tag
            FROM annotations a,
                jsonb_array_elements(a.data -> 'value') AS criterion,
                jsonb_array_elements_text(criterion -> 'tags') AS tag
            WHERE a.project_id = :project_id AND a.class_id = :question
            GROUP BY tag ORDER BY count(*) DESC, tag LIMIT :most
        """),
        {"project_id": project_id, "question": question.id, "most": _MOST_TAGS},
    )
    return list(found)


async def make_dataset(
    db: AsyncSession, project: Project, question: Question, user_id: uuid.UUID
) -> Dataset:
    """Make a dataset of the items whose criteria are finished, with these. The caller commits.

    Raises:
        Problem: 422 when none is finished.
    """
    rows = await db.execute(
        select(Task.item_id, Annotation.assignment_id, Annotation.id)
        .join(Assignment, Assignment.id == Task.final_assignment_id)
        .join(Annotation, Annotation.assignment_id == holder())
        .where(Task.project_id == project.id, is_finished(), Annotation.class_id == question.id)
        .order_by(Task.id)
    )
    finished = rows.all()
    if not finished:
        raise Problem(
            422, "nothing_finished", "No rubric is finished yet. Finish one, then make the dataset"
        )
    first = await db.get_one(Item, finished[0].item_id)
    connection = await connection_of(db, await db.get_one(Dataset, first.dataset_id))
    dataset = Dataset(
        org_id=project.org_id,
        name=f"{project.name[: _LONGEST_NAME - 20]}, to grade",
        description=f"The prompts of {project.name} with the criteria that were written for them",
        connection_id=connection.id if connection else None,
        created_by=user_id,
    )
    db.add(dataset)
    await db.flush()
    # Two datasets can have items of the same key, so the later ones get a part of their id.
    await db.execute(
        text("""
            WITH written AS (
                SELECT * FROM unnest(
                    CAST(:new_ids AS uuid[]), CAST(:item_ids AS uuid[]),
                    CAST(:assignment_ids AS uuid[]), CAST(:label_ids AS uuid[])
                ) AS w (new_id, item_id, assignment_id, label_id)
            )
            INSERT INTO items (
                id, org_id, dataset_id, key, modality, media_type, content, metadata, tags,
                signals, state
            )
            SELECT w.new_id, i.org_id, :dataset_id,
                CASE WHEN row_number() OVER (PARTITION BY i.key ORDER BY w.new_id) = 1
                    THEN i.key ELSE i.key || ' ' || left(i.id::text, 8) END,
                i.modality, i.media_type,
                jsonb_set(i.content, '{rubric}', (
                    SELECT jsonb_agg(c - 'met_by' - 'suggested' ORDER BY n)
                    FROM jsonb_array_elements(a.data -> 'value') WITH ORDINALITY AS t (c, n)
                )),
                i.metadata, i.tags, i.signals, i.state
            FROM written w
            JOIN items i ON i.id = w.item_id
            JOIN annotations a ON a.assignment_id = w.assignment_id AND a.id = w.label_id
        """),
        {
            "dataset_id": dataset.id,
            "new_ids": [new_id() for _ in finished],
            "item_ids": [row.item_id for row in finished],
            "assignment_ids": [row.assignment_id for row in finished],
            "label_ids": [row.id for row in finished],
        },
    )
    await count_items_in(db, dataset, Counter({Modality.CHAT: len(finished)}))
    await map_soon(db, dataset)
    return dataset
