"""Label schemas: drafts to edit, published versions that never change."""

import hashlib
import json
import uuid
from collections.abc import Collection, Sequence
from datetime import datetime
from functools import cache
from pathlib import Path
from typing import Annotated, Any

import yaml
from fastapi import APIRouter, Depends, Query
from fastapi.exceptions import RequestValidationError
from pydantic import Field, GetJsonSchemaHandler, ValidationError, field_validator
from sqlalchemy import ColumnElement, Select, Text, and_, cast, func, or_, select
from sqlalchemy.dialects.postgresql import JSONPATH
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server.access import Grant, P, allow
from openannotate_server.api.auth import Me_, Name
from openannotate_server.auth import Caller
from openannotate_server.db import get_db
from openannotate_server.errors import FieldError, Problem
from openannotate_server.events import record
from openannotate_server.labels import LabelSchema, Lane, Modality, problems_in
from openannotate_server.models import (
    AuditEvent,
    Export,
    Ontology,
    OntologyVersion,
    Organization,
    Project,
    User,
)
from openannotate_server.schema_diff import Change, compare, count_labels
from openannotate_server.schemas import In, Out, Talk, UserRef

router = APIRouter(tags=["label schemas"])
Db = Annotated[AsyncSession, Depends(get_db)]


class _LikeLabelSchema:
    """Describes data as a label schema without checking that it is a right one."""

    @staticmethod
    def __get_pydantic_json_schema__(_: Any, handler: GetJsonSchemaHandler) -> dict[str, Any]:
        return handler(LabelSchema.__pydantic_core_schema__)


# The contents of a draft, which may have mistakes that only matter when it is published.
Unfinished = Annotated[Any, _LikeLabelSchema]
TEMPLATES = Path(__file__).parent.parent / "templates"


class OntologyIn(In):
    """A new label schema. Its contents start as a draft."""

    name: Name
    description: str | None = None
    label_schema: LabelSchema = Field(
        LabelSchema(), description="Give the contents of another version to copy it"
    )


class OntologyPatch(In):
    """Changes to a label schema.

    label_schema replaces the draft and has to be right. draft does the same, but may have
    mistakes that somebody still has to correct: they come back in problems.
    """

    name: Name | None = None
    description: str | None = None
    label_schema: LabelSchema | None = None
    draft: Unfinished = None
    base_revision: str | None = Field(
        None,
        description="The revision these changes start from. When somebody else changed the "
        "contents since, nothing is saved and the answer is 409 with the code draft_changed",
    )


class OntologyOut(Out):
    """A label schema, as lists show it."""

    id: uuid.UUID
    name: str
    description: str | None
    latest_version: int = Field(description="0 until it is first published")
    has_draft: bool
    class_count: int
    question_count: int
    project_count: int
    beginning: Unfinished = Field(
        description="Its first classes and questions, enough for a small picture"
    )
    created_at: datetime
    updated_at: datetime

    @field_validator("beginning")
    @classmethod
    def _is_small(cls, beginning: dict[str, Any]) -> dict[str, Any]:
        """Leave out what a small picture does not show."""
        for thing in beginning["classes"]:
            thing.pop("skeleton", None)
            thing["attributes"] = [a | {"options": []} for a in thing.get("attributes", [])]
        return beginning


class VersionOut(Out):
    """A published version."""

    id: uuid.UUID
    version: int
    label_schema: LabelSchema
    note: str | None
    created_by: UserRef | None
    created_at: datetime
    project_count: int


class OntologyDetail(OntologyOut):
    """A label schema with its draft and its latest version."""

    draft: Unfinished | None
    latest: VersionOut | None
    problems: list[FieldError] = Field(description="What to correct in the draft to publish it")
    revision: str = Field(description="Changes whenever the contents do. See base_revision")
    changed_by: UserRef | None = Field(description="Who changed it last")


class PublishIn(In):
    """What changed, for people who read the history."""

    note: str | None = None
    base_revision: str | None = Field(
        None, description="Publish only if the draft is still this one"
    )


class SchemaChange(Out):
    """One difference between two versions, and the labels it affects."""

    kind: str = Field(description="What changed and how, such as class.removed or option.added")
    path: str = Field(description="Ids that lead to it, such as classes/car/attributes/make")
    message: str
    breaking: bool = Field(description="Labels that were fine before are invalid or incomplete now")
    label_count: int = Field(
        description="Labels it affects in all projects with this schema, with those of every "
        "annotator and suggestions. A label that a reviewer changed counts once"
    )
    exact: bool = Field(
        description="False when all copies of labels of the class were counted, because there are "
        "too many to look inside; label_count is then the most it can be"
    )


class SchemaTemplate(Out):
    """A ready-made label schema for a common task."""

    id: str
    name: str
    description: str
    modality: Modality
    label_schema: LabelSchema
    talk: Talk | None = Field(None, description="Set when people talk with models: how that goes")
    topics: list[str] = Field([], description="Examples of what people could talk about")
    instructions: str = Field("", description="Markdown for the people who label")
    shown_fields: list[str] = Field([], description="Metadata to show beside the items")


# --- Reading label schemas ---------------------------------------------------------------


def _found(path: str, contents: ColumnElement[Any] | None = None) -> ColumnElement[Any]:
    """Select parts of a label schema: of its latest version, or of the draft before that."""
    if contents is None:
        contents = func.coalesce(OntologyVersion.label_schema, Ontology.draft)
    return func.jsonb_path_query_array(contents, cast(path, JSONPATH))


def _summaries() -> Select[Any]:
    """Select every label schema with the counts that lists show, in one statement."""
    used = aliased(OntologyVersion)
    project_count = (
        select(func.count())
        .select_from(Project)
        .join(used, used.id == Project.ontology_version_id)
        .where(used.ontology_id == Ontology.id, Project.deleted_at.is_(None))
        .scalar_subquery()
    )
    classes = _found("$.classes[*] ? (@.kinds.size() > 0)")  # without those that are only headings
    questions = _found("$.questions[*]")

    return select(
        Ontology.id,
        Ontology.name,
        Ontology.description,
        Ontology.latest_version,
        Ontology.draft.is_not(None).label("has_draft"),
        func.jsonb_array_length(classes).label("class_count"),
        func.jsonb_array_length(questions).label("question_count"),
        project_count.label("project_count"),
        func.jsonb_build_object(
            "classes",
            _found("$[0 to 7]", classes),
            "questions",
            _found("$[0 to 3]", questions),
        ).label("beginning"),
        Ontology.created_at,
        Ontology.updated_at,
    ).outerjoin(
        OntologyVersion,
        and_(
            OntologyVersion.ontology_id == Ontology.id,
            OntologyVersion.version == Ontology.latest_version,
        ),
    )


async def _versions(
    db: AsyncSession, ontology_id: uuid.UUID, version: int | None = None
) -> list[VersionOut]:
    """Return the published versions of a label schema, or one of them, newest first."""
    project_count = (
        select(func.count())
        .where(Project.ontology_version_id == OntologyVersion.id, Project.deleted_at.is_(None))
        .scalar_subquery()
    )
    query = (
        select(OntologyVersion, User, project_count)
        .outerjoin(User, User.id == OntologyVersion.created_by)
        .where(OntologyVersion.ontology_id == ontology_id)
        .order_by(OntologyVersion.version.desc())
    )
    if version is not None:
        query = query.where(OntologyVersion.version == version)
    return [
        VersionOut(
            id=row.id,
            version=row.version,
            label_schema=LabelSchema.model_validate(row.label_schema),
            note=row.note,
            created_by=UserRef.model_validate(user) if user else None,
            created_at=row.created_at,
            project_count=projects,
        )
        for row, user, projects in await db.execute(query)
    ]


async def _detail(db: AsyncSession, ontology: Ontology) -> OntologyDetail:
    summary = (await db.execute(_summaries().where(Ontology.id == ontology.id))).one()
    latest = await _versions(db, ontology.id, ontology.latest_version)
    problems = problems_in(ontology.draft) if ontology.draft is not None else []
    return OntologyDetail(
        **summary._mapping,
        draft=ontology.draft,
        latest=latest[0] if latest else None,
        problems=[FieldError(path=".".join(map(str, p)), message=m) for p, m in problems],
        revision=await _revision(db, ontology),
        changed_by=await _changed_by(db, ontology),
    )


async def _revision(db: AsyncSession, ontology: Ontology) -> str:
    """Return a fingerprint of the draft, or of the latest version when there is no draft."""
    contents = ontology.draft
    if contents is None:
        contents = await db.scalar(_latest(ontology))
    text = json.dumps(contents, sort_keys=True)
    return hashlib.sha256(text.encode()).hexdigest()[:20]


async def _changed_by(db: AsyncSession, ontology: Ontology) -> UserRef | None:
    user = await db.scalar(
        select(User)
        .join(AuditEvent, AuditEvent.actor_id == User.id)
        .where(AuditEvent.org_id == ontology.org_id, AuditEvent.target_id == ontology.id)
        .order_by(AuditEvent.id.desc())
        .limit(1)
    )
    return UserRef.model_validate(user) if user else None


async def _refuse_if_changed(db: AsyncSession, ontology: Ontology, base: str | None) -> None:
    """Keep somebody from replacing, or publishing, changes that they have not seen."""
    if base is None or base == await _revision(db, ontology):
        return
    who = await _changed_by(db, ontology)
    text = f"{who.name if who else 'Somebody'} changed this label schema at the same time"
    raise Problem(409, "draft_changed", text)


def _latest(ontology: Ontology) -> Select[Any]:
    return select(OntologyVersion.label_schema).where(
        OntologyVersion.ontology_id == ontology.id,
        OntologyVersion.version == ontology.latest_version,
    )


async def _latest_schema(db: AsyncSession, ontology: Ontology) -> LabelSchema | None:
    found = await db.scalar(_latest(ontology))
    return LabelSchema.model_validate(found) if found is not None else None


async def _lock(db: AsyncSession, ontology: Ontology) -> None:
    """Wait for other changes to this label schema and see their result."""
    found = await db.scalar(
        select(Ontology)
        .where(Ontology.id == ontology.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if found is None:
        raise Problem(404, "not_found", "Somebody just deleted this label schema")


def _stored(schema: LabelSchema) -> dict[str, Any]:
    return schema.model_dump(mode="json")


async def with_counts(
    db: AsyncSession, changes: Sequence[Change], project_ids: Collection[uuid.UUID]
) -> list[SchemaChange]:
    """Return changes with the number of labels each affects in these projects."""
    counts = await count_labels(db, changes, project_ids)
    return [
        SchemaChange(
            kind=change.kind,
            path=change.path,
            message=change.message,
            breaking=change.breaking,
            label_count=labels.count,
            exact=labels.exact,
        )
        for change, labels in zip(changes, counts, strict=True)
    ]


def _stored_draft(draft: Any) -> dict[str, Any]:
    """Return a draft the way it is stored: complete when it is right, and as it is otherwise."""
    try:
        return draft if problems_in(draft) else _stored(LabelSchema.model_validate(draft))
    except ValidationError as exc:
        errors = [e | {"loc": ("body", "draft", *e["loc"])} for e in exc.errors()]
        raise RequestValidationError(errors) from exc


# --- Routes ------------------------------------------------------------------------------


@router.get("/schema-templates")
def list_templates(caller: Me_) -> list[SchemaTemplate]:
    """List ready-made label schemas, those for the same kind of data together."""
    return _templates()


@cache
def _templates() -> list[SchemaTemplate]:
    """Read the templates that come with the package. They never change, so this happens once."""
    files = TEMPLATES.glob("*.yaml")
    found = [SchemaTemplate.model_validate(yaml.safe_load(f.read_text("utf-8"))) for f in files]
    return sorted(found, key=lambda t: (list(Modality).index(t.modality), t.name))


@router.get("/orgs/{org_id}/ontologies")
async def list_ontologies(
    grant: Annotated[Grant[Organization], allow(Organization, P.DATA_READ)],
    db: Db,
    q: Annotated[
        str, Query(max_length=200, description="Words in its name, description or classes")
    ] = "",
) -> list[OntologyOut]:
    """List the label schemas of an organization by name.

    The counts are those of the latest version, or of the draft before the first one.
    """
    query = _summaries().where(Ontology.org_id == grant.org_id)
    names = cast(_found("$.classes[*].name"), Text)
    said = func.concat_ws(" ", Ontology.name, Ontology.description, names)
    query = query.where(*(said.icontains(word, autoescape=True) for word in q.split()))
    rows = await db.execute(query.order_by(func.lower(Ontology.name), Ontology.id))
    return [OntologyOut.model_validate(row) for row in rows]


@router.post("/orgs/{org_id}/ontologies", status_code=201)
async def create_ontology(
    body: OntologyIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.ONTOLOGY_WRITE)],
    db: Db,
) -> OntologyDetail:
    """Create a label schema. To copy one, give the contents of any of its versions."""
    ontology = Ontology(
        org_id=grant.org_id,
        name=body.name,
        description=body.description,
        draft=_stored(body.label_schema),
    )
    db.add(ontology)
    await db.flush()
    record(db, grant.org_id, grant.caller, "ontology.created", ontology, name=body.name)
    await db.commit()
    await db.refresh(ontology)
    return await _detail(db, ontology)


@router.get("/ontologies/{ontology_id}")
async def get_ontology(
    grant: Annotated[Grant[Ontology], allow(Ontology, P.DATA_READ)], db: Db
) -> OntologyDetail:
    """Return a label schema with its draft and latest version."""
    return await _detail(db, grant.row)


@router.patch("/ontologies/{ontology_id}")
async def update_ontology(
    body: OntologyPatch,
    grant: Annotated[Grant[Ontology], allow(Ontology, P.ONTOLOGY_WRITE)],
    db: Db,
) -> OntologyDetail:
    """Rename a label schema or save its draft. A draft equal to the latest version is dropped."""
    ontology = grant.row
    await _lock(db, ontology)
    await _refuse_if_changed(db, ontology, body.base_revision)
    wanted: dict[str, Any] = {}
    if body.name is not None:
        wanted["name"] = body.name
    if "description" in body.model_fields_set:
        wanted["description"] = body.description
    draft = _stored(body.label_schema) if body.label_schema is not None else None
    if body.draft is not None:
        draft = _stored_draft(body.draft)
    if draft is not None:
        latest = await _latest_schema(db, ontology)
        wanted["draft"] = None if latest and draft == _stored(latest) else draft
    changed = [field for field, value in wanted.items() if getattr(ontology, field) != value]
    if changed:
        for field in changed:
            setattr(ontology, field, wanted[field])
        record(
            db,
            grant.org_id,
            grant.caller,
            "ontology.updated",
            ontology,
            name=ontology.name,
            changed=changed,
        )
    await db.commit()
    await db.refresh(ontology)
    return await _detail(db, ontology)


@router.delete("/ontologies/{ontology_id}", status_code=204)
async def delete_ontology(
    grant: Annotated[Grant[Ontology], allow(Ontology, P.ONTOLOGY_WRITE)], db: Db
) -> None:
    """Delete a label schema that no project uses."""
    ontology = grant.row
    await _lock(db, ontology)
    # Locking the versions keeps projects from starting to use one of them until this is done.
    versions = list(
        await db.scalars(
            select(OntologyVersion.id)
            .where(OntologyVersion.ontology_id == ontology.id)
            .with_for_update()
        )
    )
    await _refuse_if_used(db, versions)
    record(db, grant.org_id, grant.caller, "ontology.deleted", ontology, name=ontology.name)
    await db.delete(ontology)
    await db.commit()


async def _refuse_if_used(db: AsyncSession, versions: list[uuid.UUID]) -> None:
    exported = select(Export.project_id).where(Export.ontology_version_id.in_(versions))
    projects = list(
        await db.scalars(
            select(Project)
            .where(or_(Project.ontology_version_id.in_(versions), Project.id.in_(exported)))
            .order_by(Project.name)
        )
    )
    using = [p for p in projects if p.deleted_at is None and p.ontology_version_id in versions]
    if using:
        text = f"{_names(using)} still label with this schema. Delete them or keep the schema"
        if len(using) == 1:
            text = f"{_names(using)} still labels with this schema. Delete it or keep the schema"
        raise Problem(409, "in_use", text)
    if exporting := [p for p in projects if p.deleted_at is None]:
        text = f"{_names(exporting)} has exports made with this schema. Delete those exports first"
        raise Problem(409, "in_use", text)
    if projects:
        text = "A deleted project is still being removed. Try again in a few minutes"
        raise Problem(409, "in_use", text)


def _names(projects: list[Project]) -> str:
    """Name up to five projects, and say how many more there are."""
    names = [f"“{p.name}”" for p in projects[:5]]
    if len(projects) > 5:
        names.append(f"{len(projects) - 5} more")
    return " and ".join(filter(None, [", ".join(names[:-1]), names[-1]]))


@router.delete("/ontologies/{ontology_id}/draft", status_code=204)
async def discard_draft(
    grant: Annotated[Grant[Ontology], allow(Ontology, P.ONTOLOGY_WRITE)], db: Db
) -> None:
    """Throw the draft away and keep the latest version."""
    ontology = grant.row
    await _lock(db, ontology)
    if ontology.latest_version == 0:
        text = (
            "This label schema was never published, so its draft is all there is. Delete it whole"
        )
        raise Problem(409, "never_published", text)
    if ontology.draft is not None:
        ontology.draft = None
        record(
            db, grant.org_id, grant.caller, "ontology.draft_discarded", ontology, name=ontology.name
        )
    await db.commit()


@router.get("/ontologies/{ontology_id}/changes")
async def preview_changes(
    grant: Annotated[Grant[Ontology], allow(Ontology, P.DATA_READ)],
    db: Db,
    before: Annotated[int | None, Query(description="A version. Without it, the latest")] = None,
    after: Annotated[int | None, Query(description="A version. Without it, the draft")] = None,
) -> list[SchemaChange]:
    """Compare the draft with the latest version, or any two versions with each other.

    Every change says how many labels it affects in the projects that use this label schema.
    """
    ontology = grant.row
    if after is None and ontology.draft is None:
        return []
    old = await _version_schema(db, ontology, before)
    new = _finished(ontology) if after is None else await _version_schema(db, ontology, after)
    changes = compare(old, new)
    projects = await db.scalars(
        select(Project.id)
        .join(OntologyVersion, OntologyVersion.id == Project.ontology_version_id)
        .where(OntologyVersion.ontology_id == ontology.id, Project.deleted_at.is_(None))
    )
    return await with_counts(db, changes, list(projects))


async def _version_schema(db: AsyncSession, ontology: Ontology, version: int | None) -> LabelSchema:
    """Return what a version holds, by default the latest. Before the first one that is nothing."""
    if version is None:
        return await _latest_schema(db, ontology) or LabelSchema()
    if found := await _versions(db, ontology.id, version):
        return found[0].label_schema
    raise Problem(404, "not_found", f"“{ontology.name}” has no version {version}")


def _finished(ontology: Ontology) -> LabelSchema:
    """Return the draft when nothing in it is wrong.

    Raises:
        Problem: When something has to be corrected first.
    """
    if problems := problems_in(ontology.draft):
        more = len(problems) - 1
        also = f", and {more} more to correct" if more else ""
        raise Problem(422, "unfinished", f"{problems[0][1]}{also}")
    return LabelSchema.model_validate(ontology.draft)


@router.post("/ontologies/{ontology_id}/publish", status_code=201)
async def publish_ontology(
    body: PublishIn, grant: Annotated[Grant[Ontology], allow(Ontology, P.ONTOLOGY_WRITE)], db: Db
) -> VersionOut:
    """Publish the draft as a new version. Projects keep theirs until somebody moves them."""
    ontology = grant.row
    await _lock(db, ontology)
    if ontology.draft is None:
        text = f"There is nothing to publish: version {ontology.latest_version} is up to date"
        raise Problem(409, "no_draft", text)
    await _refuse_if_changed(db, ontology, body.base_revision)
    schema = _finished(ontology)
    if not (schema.classes or schema.questions):
        raise Problem(422, "empty_schema", "Add at least one class or question before publishing")
    ontology.draft = None
    _add_version(db, ontology, schema, body.note, grant.caller)
    await db.commit()
    return (await _versions(db, ontology.id, ontology.latest_version))[0]


def _add_version(
    db: AsyncSession, ontology: Ontology, schema: LabelSchema, note: str | None, caller: Caller
) -> OntologyVersion:
    ontology.latest_version += 1
    version = OntologyVersion(
        ontology_id=ontology.id,
        version=ontology.latest_version,
        label_schema=_stored(schema),
        note=note or None,
        created_by=caller.user.id,
    )
    db.add(version)
    record(
        db,
        ontology.org_id,
        caller,
        "ontology.published",
        ontology,
        name=ontology.name,
        version=ontology.latest_version,
    )
    return version


async def publish_lanes(
    db: AsyncSession, version_id: uuid.UUID, lanes: Sequence[Lane], caller: Caller
) -> OntologyVersion:
    """Publish a version that differs from another only in what people see of a recording.

    Somebody may be at work on a draft. It gets the same lanes, and everything else in it stays.

    Raises:
        Problem: When somebody published other changes since, which this version would take back.
    """
    version = await db.get_one(OntologyVersion, version_id)
    ontology = await db.get_one(Ontology, version.ontology_id)
    await _lock(db, ontology)
    schema = LabelSchema.model_validate(version.label_schema)
    if schema.lanes == list(lanes):
        return version
    if version.version != ontology.latest_version:
        text = (
            f"This project labels with version {version.version} of “{ontology.name}”, and there "
            f"is version {ontology.latest_version}. Move the project to it first, in the settings "
            "of the project"
        )
        raise Problem(409, "not_latest_version", text)
    wanted = {"lanes": [lane.model_dump(mode="json") for lane in lanes]}
    if ontology.draft is not None:
        ontology.draft = ontology.draft | wanted
    try:
        schema = LabelSchema.model_validate(_stored(schema) | wanted)
    except ValidationError as exc:
        raise RequestValidationError(
            [e | {"loc": ("body", *e["loc"])} for e in exc.errors()]
        ) from exc
    return _add_version(db, ontology, schema, "How channels are shown", caller)


@router.get("/ontologies/{ontology_id}/versions")
async def list_versions(
    grant: Annotated[Grant[Ontology], allow(Ontology, P.DATA_READ)], db: Db
) -> list[VersionOut]:
    """List published versions, newest first."""
    return await _versions(db, grant.row.id)
