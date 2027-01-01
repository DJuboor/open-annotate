"""Database tables.

How work is modeled:
    - A Dataset holds Items (files in storage, or inline text and chats).
    - A Project puts items to work: an ontology version says what to label, the workflow says
      how many people label each item and who checks it.
    - A Task is one item in one project. An Assignment is one attempt at that task, by a person
      or by a model, and owns its annotations. Pre-labels, consensus and review are all the same
      thing: an assignment based on another one.
    - A Submission records every time work changes hands.

Rules that keep it fast at millions of tasks:
    - The queue is a partial index over open tasks, claimed with FOR UPDATE SKIP LOCKED.
    - Counters (tasks.open_slots, daily_stats) change in the same transaction as the work,
      so no page counts annotations to draw a number.
    - Lists page by id. Ids are UUIDv7, so id order is creation order.
    - A foreign key costs a lookup whenever the row it points at is deleted, so tables with many
      rows have one only where an index starts with that column.
"""

import uuid
from datetime import UTC, date, datetime
from enum import StrEnum
from typing import Any

import uuid_utils
from pgvector.sqlalchemy import HALFVEC
from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    LargeBinary,
    MetaData,
    PrimaryKeyConstraint,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


def new_id() -> uuid.UUID:
    """Return a time-ordered UUIDv7."""
    return uuid.UUID(bytes=uuid_utils.uuid7().bytes)


def id_at(moment: datetime) -> uuid.UUID:
    """Return the smallest id that a row made at a moment can have, to find rows by time."""
    return uuid.UUID(int=max(0, int(moment.timestamp() * 1000)) << 80)


class Base(DeclarativeBase):
    """Declarative base: predictable constraint names, JSONB for dicts, zoned timestamps."""

    # Values the database computes come back with the statement, so reading them never queries.
    __mapper_args__ = {"eager_defaults": True}

    metadata = MetaData(
        naming_convention={
            "ix": "ix_%(table_name)s_%(column_0_N_name)s",
            "uq": "uq_%(table_name)s_%(column_0_N_name)s",
            "ck": "ck_%(table_name)s_%(constraint_name)s",
            "fk": "fk_%(table_name)s_%(column_0_name)s",
            "pk": "pk_%(table_name)s",
        }
    )
    type_annotation_map = {
        dict[str, Any]: JSONB(none_as_null=True),  # None is NULL, never the JSON value null
        list[dict[str, Any]]: JSONB(none_as_null=True),
        list[str]: ARRAY(Text),
        datetime: DateTime(timezone=True),
        str: Text,
    }


class Identified:
    """Mixin: UUIDv7 key and creation time."""

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=new_id)
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


def _now() -> datetime:
    return datetime.now(UTC)


class Updated:
    """Mixin: time of the last change.

    It is not the database that sets it, because then changes to many rows would be sent one by
    one, each to bring its time back.
    """

    updated_at: Mapped[datetime] = mapped_column(server_default=func.now(), onupdate=_now)


class Removable:
    """Mixin: marked as deleted at once, and removed by a job (purge.py), as that can take long."""

    deleted_at: Mapped[datetime | None]


def one_of(column: str, values: type[StrEnum]) -> CheckConstraint:
    """Return a CHECK that limits a text column to the values of an enum."""
    allowed = ", ".join(f"'{v.value}'" for v in values)
    return CheckConstraint(f"{column} IN ({allowed})", name=column)


def owned_by(target: str, **kwargs: Any) -> Mapped[Any]:
    """Return a foreign key column whose rows are deleted together with their owner."""
    return mapped_column(ForeignKey(target, ondelete="CASCADE"), **kwargs)


def refers_to(target: str, **kwargs: Any) -> Mapped[Any]:
    """Return a nullable foreign key column that outlives the row it points at."""
    return mapped_column(ForeignKey(target, ondelete="SET NULL"), nullable=True, **kwargs)


# --- People and access -------------------------------------------------------------------


class User(Identified, Updated, Base):
    """A person. One account can belong to several organizations."""

    __tablename__ = "users"

    email: Mapped[str] = mapped_column(String(320), unique=True)  # always stored lowercase
    name: Mapped[str]
    password_hash: Mapped[str | None]  # null when the person only signs in through SSO
    mfa_secret: Mapped[bytes | None] = mapped_column(LargeBinary)  # encrypted
    mfa_enabled: Mapped[bool] = mapped_column(server_default=text("false"))
    recovery_codes: Mapped[list[str]] = mapped_column(server_default="{}")  # hashed
    mfa_last_step: Mapped[int | None] = mapped_column(BigInteger)  # a code works only once
    is_service: Mapped[bool] = mapped_column(server_default=text("false"))  # owns API keys
    # Set for somebody without an account, whose name came with labels made elsewhere. Only this
    # organization knows the name. It has no membership and no way in, see answers.py.
    named_in: Mapped[uuid.UUID | None] = owned_by("organizations.id", index=True)
    # The member that such a name is, once somebody said so. Labels under the name are theirs.
    member_id: Mapped[uuid.UUID | None] = refers_to("users.id", index=True)
    disabled_at: Mapped[datetime | None]
    last_seen_at: Mapped[datetime | None]
    # How many minutes their clock is ahead of UTC, as their browser said. It decides on which day
    # their work counts.
    utc_offset: Mapped[int] = mapped_column(server_default="0")

    @property
    def has_account(self) -> bool:
        """Whether this is somebody who can sign in, and not only a name."""
        return self.named_in is None


class RateLimit(Base):
    """Attempts per key in the current window, shared by every process."""

    __tablename__ = "rate_limits"
    __table_args__ = ({"prefixes": ["UNLOGGED"]},)

    key: Mapped[str] = mapped_column(primary_key=True)
    count: Mapped[int]
    resets_at: Mapped[datetime]


class Session(Identified, Base):
    """A signed-in browser. The cookie holds the token, this table only its hash."""

    __tablename__ = "sessions"

    user_id: Mapped[uuid.UUID] = owned_by("users.id", index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    mfa_pending: Mapped[bool] = mapped_column(server_default=text("false"))
    # Deleted with its provider: without one it would count as a password session, which opens more.
    sso_connection_id: Mapped[uuid.UUID | None] = owned_by("sso_connections.id", index=True)
    ip: Mapped[str | None]
    user_agent: Mapped[str | None]
    last_seen_at: Mapped[datetime] = mapped_column(server_default=func.now())
    expires_at: Mapped[datetime]


class Organization(Identified, Updated, Removable, Base):
    """A tenant. Nothing is ever shared between organizations except user accounts."""

    __tablename__ = "organizations"

    name: Mapped[str]
    slug: Mapped[str] = mapped_column(String(80), unique=True)
    settings: Mapped[dict[str, Any]] = mapped_column(server_default="{}")


class Membership(Base):
    """What a user may do in an organization, through a built-in or custom role."""

    __tablename__ = "memberships"
    __table_args__ = (PrimaryKeyConstraint("org_id", "user_id"),)

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id")
    user_id: Mapped[uuid.UUID] = owned_by("users.id", index=True)
    role: Mapped[str] = mapped_column(String(64))
    # Joined through SSO while the account had a password that anybody may have chosen, because
    # whoever invites an address sees the link. It opens nothing here until a mail shows whose
    # address it is.
    needs_sso: Mapped[bool] = mapped_column(server_default=text("false"))
    # An office, a shift or a supplier, to tell people apart by. No right hangs on it, and a team
    # exists while somebody has it.
    team: Mapped[str | None] = mapped_column(String(60))
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class Role(Identified, Updated, Base):
    """A custom role: a named set of permissions."""

    __tablename__ = "roles"
    __table_args__ = (UniqueConstraint("org_id", "key"),)

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id")
    key: Mapped[str] = mapped_column(String(64))
    name: Mapped[str]
    permissions: Mapped[list[str]]


class Invitation(Identified, Base):
    """A pending invitation. The link holds the token, this table only its hash."""

    __tablename__ = "invitations"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    email: Mapped[str] = mapped_column(String(320))
    role: Mapped[str] = mapped_column(String(64))
    project_ids: Mapped[list[str]] = mapped_column(server_default="{}")
    team: Mapped[str | None] = mapped_column(String(60))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    invited_by: Mapped[uuid.UUID | None] = refers_to("users.id")
    expires_at: Mapped[datetime]
    accepted_at: Mapped[datetime | None]
    mail_job_id: Mapped[uuid.UUID | None] = refers_to("jobs.id")  # tells whether it was sent


class ApiKey(Identified, Base):
    """A key for the SDK and integrations.

    It acts as user_id inside org_id only: its creator for a personal key, or a service
    account with its own role, which keeps working when the creator leaves.
    """

    __tablename__ = "api_keys"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    name: Mapped[str]
    prefix: Mapped[str] = mapped_column(String(16))  # shown in lists to tell keys apart
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    user_id: Mapped[uuid.UUID] = owned_by("users.id", index=True)
    created_by: Mapped[uuid.UUID | None] = refers_to("users.id")
    last_used_at: Mapped[datetime | None]
    expires_at: Mapped[datetime | None]
    revoked_at: Mapped[datetime | None]


class SsoConnection(Identified, Updated, Base):
    """An OIDC or SAML identity provider for one organization."""

    __tablename__ = "sso_connections"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    name: Mapped[str]
    protocol: Mapped[str] = mapped_column(String(8))
    config: Mapped[dict[str, Any]]
    secret: Mapped[bytes | None] = mapped_column(LargeBinary)  # encrypted
    domains: Mapped[dict[str, Any]] = mapped_column(server_default="{}")  # domain: time claimed
    default_role: Mapped[str] = mapped_column(String(64), server_default="annotator")
    enabled: Mapped[bool] = mapped_column(server_default=text("true"))
    # When somebody first got through with these settings, in a test or to sign in.
    tested_at: Mapped[datetime | None]


class ExternalIdentity(Base):
    """Links an account to a subject at an identity provider, so email is never trusted alone."""

    __tablename__ = "external_identities"
    __table_args__ = (PrimaryKeyConstraint("connection_id", "subject"),)

    connection_id: Mapped[uuid.UUID] = owned_by("sso_connections.id")
    subject: Mapped[str] = mapped_column(String(512))
    user_id: Mapped[uuid.UUID] = owned_by("users.id", index=True)


class AuditEvent(Identified, Base):
    """Who did what, append-only."""

    __tablename__ = "audit_events"
    __table_args__ = (
        Index(None, "org_id", "id"),
        Index(None, "org_id", "action", "id"),
        Index(None, "project_id", "id", postgresql_where=text("project_id IS NOT NULL")),
    )

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id")
    # The project that changed, or that has what changed. Like actor_id it is not a foreign key,
    # because events outlive both.
    project_id: Mapped[uuid.UUID | None]
    actor_id: Mapped[uuid.UUID | None]
    actor: Mapped[str]  # email or API key name at the time
    action: Mapped[str] = mapped_column(String(64))
    target_type: Mapped[str | None] = mapped_column(String(32))
    target_id: Mapped[uuid.UUID | None]
    detail: Mapped[dict[str, Any]] = mapped_column(server_default="{}")
    ip: Mapped[str | None]


# --- Data --------------------------------------------------------------------------------


class StorageConnection(Identified, Updated, Base):
    """A bucket the organization owns. Items are read in place, never copied."""

    __tablename__ = "storage_connections"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    name: Mapped[str]
    provider: Mapped[str] = mapped_column(String(8))
    bucket: Mapped[str]
    prefix: Mapped[str] = mapped_column(server_default="")
    region: Mapped[str | None]
    endpoint_url: Mapped[str | None]
    credentials: Mapped[bytes | None] = mapped_column(LargeBinary)  # encrypted; null = ambient
    proxy: Mapped[bool] = mapped_column(server_default=text("false"))  # stream through the app
    # What came of the last time it was tried, see buckets.remember.
    checked_at: Mapped[datetime | None]
    problem: Mapped[str | None]


class Dataset(Identified, Updated, Removable, Base):
    """A collection of items, reusable across projects."""

    __tablename__ = "datasets"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    name: Mapped[str]
    description: Mapped[str | None]
    connection_id: Mapped[uuid.UUID | None] = refers_to("storage_connections.id")
    # Kept by items.count_items_in, in the transaction that adds or deletes items.
    item_count: Mapped[int] = mapped_column(server_default="0")
    modalities: Mapped[dict[str, Any]] = mapped_column(server_default="{}")  # items by modality
    # Whether EDF files that are uploaded keep the day on which somebody was measured.
    keep_dates: Mapped[bool] = mapped_column(server_default="false")
    created_by: Mapped[uuid.UUID | None] = refers_to("users.id")


class ItemState(StrEnum):
    """Whether an item can be opened yet."""

    PROCESSING = "processing"
    READY = "ready"
    FAILED = "failed"


class Item(Identified, Updated, Base):
    """One thing to label. uri points at a file (see storage.py); content holds text and chats."""

    __tablename__ = "items"
    __table_args__ = (
        UniqueConstraint("dataset_id", "key"),
        # The included columns let filters and sorts by signal read the index and not the table.
        Index(None, "dataset_id", "id", postgresql_include=["modality", "state", "signals"]),
        Index(
            "ix_items_not_ready",
            "dataset_id",
            "state",
            "id",
            postgresql_where=text("state <> 'ready'"),
        ),
        # Tells which uploads are in use, before their files are deleted.
        Index(
            "ix_items_uploads",
            "uri",
            postgresql_using="hash",
            postgresql_where=text("uri LIKE 'upload://%'"),
        ),
        Index(
            "ix_items_metadata",
            "metadata",
            postgresql_using="gin",
            postgresql_ops={"metadata": "jsonb_path_ops"},
        ),
        Index("ix_items_tags", "tags", postgresql_using="gin"),
        CheckConstraint("(uri IS NULL) <> (content IS NULL)", name="uri_or_content"),
        one_of("state", ItemState),
    )

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    dataset_id: Mapped[uuid.UUID] = owned_by("datasets.id")
    key: Mapped[str]  # path or external id, unique in the dataset, so imports are idempotent
    modality: Mapped[str] = mapped_column(String(16))
    media_type: Mapped[str] = mapped_column(String(128))
    uri: Mapped[str | None]
    content: Mapped[dict[str, Any] | None]
    # What is written in a PDF (media/documents.py) or said in a recording or a video, as a small
    # model wrote it down (alike/speech.py). To find them by that.
    file_text: Mapped[str | None] = mapped_column(deferred=True)
    meta: Mapped[dict[str, Any]] = mapped_column("metadata", server_default="{}")
    tags: Mapped[list[str]] = mapped_column(server_default="{}")
    width: Mapped[int | None]
    height: Mapped[int | None]
    duration_ms: Mapped[int | None] = mapped_column(BigInteger)  # a month is too long for 32 bits
    fps: Mapped[float | None]
    frame_count: Mapped[int | None]
    page_count: Mapped[int | None]
    size_bytes: Mapped[int | None] = mapped_column(BigInteger)
    checksum: Mapped[str | None] = mapped_column(String(64))
    look: Mapped[bytes | None] = mapped_column(LargeBinary, deferred=True)  # see media/images.py
    phash: Mapped[int | None] = mapped_column(BigInteger)  # look-alikes differ in few bits
    # The same on duplicates that somebody decided to keep together, see search.keep_duplicates.
    kept_with: Mapped[uuid.UUID | None]
    signals: Mapped[dict[str, Any]] = mapped_column(server_default="{}")  # brightness, ...
    # The channels and the clock of a time series, see media/series.py.
    series: Mapped[dict[str, Any] | None] = mapped_column(deferred=True)
    thumb_key: Mapped[str | None]
    view_key: Mapped[str | None]  # a copy for the editor, when browsers cannot open the original
    levels_key: Mapped[str | None]  # a very large image in squares, see media/__init__.py
    # What editors show along with the item, see items.BesideIn: the cameras of a robot, another
    # series of the same patient. Of its videos, the part that belongs to the item is copied.
    beside: Mapped[list[dict[str, Any]] | None]
    videos: Mapped[list[dict[str, Any]] | None]  # those copies, in the order of beside
    peaks_key: Mapped[str | None]  # the waveform of audio and video, so long files draw at once
    words_key: Mapped[str | None]  # the words of scanned pages with their places, see page_words.py
    origin_key: Mapped[str | None]  # where the slices of a medical image came from, see voxels.py
    notes: Mapped[list[str]] = mapped_column(server_default="{}")  # what to know before opening it
    state: Mapped[str] = mapped_column(String(16), server_default="ready")
    error: Mapped[str | None]


# --- What to label -----------------------------------------------------------------------


class Ontology(Identified, Updated, Base):
    """A label schema shared by projects. Versions are immutable; draft is what comes next."""

    __tablename__ = "ontologies"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    name: Mapped[str]
    description: Mapped[str | None]
    draft: Mapped[dict[str, Any] | None]
    latest_version: Mapped[int] = mapped_column(server_default="0")


class OntologyVersion(Identified, Base):
    """A published label schema."""

    __tablename__ = "ontology_versions"
    __table_args__ = (UniqueConstraint("ontology_id", "version"),)

    ontology_id: Mapped[uuid.UUID] = owned_by("ontologies.id")
    version: Mapped[int]
    label_schema: Mapped[dict[str, Any]]
    note: Mapped[str | None]
    created_by: Mapped[uuid.UUID | None] = refers_to("users.id")


# --- Work --------------------------------------------------------------------------------


class Project(Identified, Updated, Removable, Base):
    """Items plus an ontology version, a workflow and the people who do the work."""

    __tablename__ = "projects"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    name: Mapped[str]
    description: Mapped[str | None]
    modality: Mapped[str] = mapped_column(String(16))
    ontology_version_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("ontology_versions.id"), index=True
    )
    instructions: Mapped[str] = mapped_column(server_default="")
    workflow: Mapped[dict[str, Any]] = mapped_column(server_default="{}")
    stats: Mapped[dict[str, Any]] = mapped_column(server_default="{}")  # refreshed by the worker
    stats_at: Mapped[datetime | None]
    archived_at: Mapped[datetime | None]
    created_by: Mapped[uuid.UUID | None] = refers_to("users.id")


class ProjectMember(Base):
    """Access to one project, for people whose organization role does not cover all of them."""

    __tablename__ = "project_members"
    __table_args__ = (PrimaryKeyConstraint("project_id", "user_id"),)

    project_id: Mapped[uuid.UUID] = owned_by("projects.id")
    user_id: Mapped[uuid.UUID] = owned_by("users.id", index=True)
    role: Mapped[str | None] = mapped_column(String(64))  # null keeps the organization role


class Batch(Identified, Base):
    """Items added to a project together, with a priority and a due date."""

    __tablename__ = "batches"

    project_id: Mapped[uuid.UUID] = owned_by("projects.id", index=True)
    name: Mapped[str]
    priority: Mapped[int] = mapped_column(server_default="0")
    due_at: Mapped[datetime | None]
    task_count: Mapped[int] = mapped_column(server_default="0")
    created_by: Mapped[uuid.UUID | None] = refers_to("users.id")


class ProjectDataset(Base):
    """How many items of a dataset a project has, so that nobody reads all its tasks to know."""

    __tablename__ = "project_datasets"
    __table_args__ = (PrimaryKeyConstraint("project_id", "dataset_id"),)

    project_id: Mapped[uuid.UUID] = owned_by("projects.id")
    dataset_id: Mapped[uuid.UUID] = owned_by("datasets.id", index=True)
    # Kept by items.count_tasks_in, in the transaction that adds or deletes tasks.
    task_count: Mapped[int] = mapped_column(server_default="0")


class TaskState(StrEnum):
    """Where a task is. Skipped tasks wait for a manager to reopen or drop them."""

    TODO = "todo"
    REVIEW = "review"
    DONE = "done"
    SKIPPED = "skipped"


class Task(Identified, Updated, Base):
    """One item in one project."""

    __tablename__ = "tasks"
    __table_args__ = (
        UniqueConstraint("project_id", "item_id"),
        Index(
            "ix_tasks_annotate_queue",
            "project_id",
            text("priority DESC"),
            "id",
            postgresql_where=text("state = 'todo' AND open_slots > 0"),
        ),
        Index(
            "ix_tasks_review_queue",
            "project_id",
            text("priority DESC"),
            "id",
            postgresql_where=text("state = 'review' AND open_slots > 0"),
        ),
        Index("ix_tasks_gold", "project_id", postgresql_where=text("gold IS NOT NULL")),
        Index(None, "project_id", "id"),
        Index(
            "ix_tasks_agreement",
            "project_id",
            "agreement",
            postgresql_where=text("agreement IS NOT NULL"),
        ),
        Index(
            "ix_tasks_least_agreement",
            "project_id",
            "least_agreement",
            postgresql_where=text("least_agreement IS NOT NULL"),
        ),
        Index(None, "project_id", "state", "id"),
        Index(
            "ix_tasks_finished",
            "project_id",
            "completed_at",
            postgresql_where=text("state = 'done' AND gold IS NULL"),
        ),
        Index(None, "batch_id", "id"),
        Index(None, "batch_id", "state"),
        Index(None, "item_id"),
        one_of("state", TaskState),
        CheckConstraint("open_slots >= 0", name="open_slots"),
    )

    project_id: Mapped[uuid.UUID] = owned_by("projects.id")
    item_id: Mapped[uuid.UUID] = owned_by("items.id")
    batch_id: Mapped[uuid.UUID | None] = refers_to("batches.id")
    state: Mapped[str] = mapped_column(String(16), server_default="todo")
    priority: Mapped[float] = mapped_column(server_default="0")
    labels_wanted: Mapped[int] = mapped_column(server_default="1")  # people per item
    open_slots: Mapped[int] = mapped_column(server_default="1")  # claims still available now
    round: Mapped[int] = mapped_column(server_default="1")  # grows each time work is sent back
    gold: Mapped[list[dict[str, Any]] | None]  # known answer; never sent to annotators
    agreement: Mapped[float | None]
    least_agreement: Mapped[float | None]  # see agreement.Agreement
    annotation_count: Mapped[int] = mapped_column(server_default="0")
    final_assignment_id: Mapped[uuid.UUID | None]
    completed_at: Mapped[datetime | None]


class Stage(StrEnum):
    """What a person is doing with a task."""

    ANNOTATE = "annotate"
    REVIEW = "review"
    SUGGEST = "suggest"  # a model or an import, so there is no user


class AssignmentState(StrEnum):
    """ASSIGNED was handed out by a manager; ACTIVE is open under a lease.

    RELEASED means the lease ran out: the labels are kept, but somebody else may take the task.
    """

    ASSIGNED = "assigned"
    ACTIVE = "active"
    RELEASED = "released"
    RETURNED = "returned"
    SUBMITTED = "submitted"
    SKIPPED = "skipped"


class Assignment(Identified, Updated, Base):
    """One attempt at a task, by a person or a model.

    While version is 0 the work is still identical to the assignment it is based on, and reads
    go there. The first change copies those annotations, keeping their ids, so untouched reviews
    cost nothing and a reviewer's changes can be compared label by label.
    """

    __tablename__ = "assignments"
    __table_args__ = (
        UniqueConstraint("task_id", "user_id", "stage"),
        Index(None, "user_id", "project_id", "state", "submitted_at"),
        Index(
            "ix_assignments_origin",
            "project_id",
            "origin",
            "task_id",
            postgresql_where=text("stage = 'suggest'"),
        ),
        Index("ix_assignments_leases", "lease_until", postgresql_where=text("state = 'active'")),
        one_of("stage", Stage),
        one_of("state", AssignmentState),
    )

    task_id: Mapped[uuid.UUID] = owned_by("tasks.id")
    project_id: Mapped[uuid.UUID]  # copied from the task
    user_id: Mapped[uuid.UUID | None] = owned_by("users.id")
    based_on: Mapped[uuid.UUID | None]  # an assignment of the same task
    origin: Mapped[str | None]  # the model or file it came from, when it was not made here
    stage: Mapped[str] = mapped_column(String(16))
    state: Mapped[str] = mapped_column(String(16))
    lease_until: Mapped[datetime | None]
    version: Mapped[int] = mapped_column(server_default="0")  # grows with every save
    active_ms: Mapped[int] = mapped_column(BigInteger, server_default="0")
    counted_ms: Mapped[int] = mapped_column(BigInteger, server_default="0")  # in daily_stats
    # Which parts of a very large image were looked at closely, see web/src/editor/image/seen.ts.
    seen: Mapped[str | None]
    gold_score: Mapped[float | None]
    submitted_at: Mapped[datetime | None]


class Source(StrEnum):
    """Who made an annotation first."""

    HUMAN = "human"
    MODEL = "model"
    IMPORT = "import"


class Annotation(Updated, Base):
    """One label. Ids come from the client, so saving twice never creates a duplicate."""

    __tablename__ = "annotations"
    __table_args__ = (
        PrimaryKeyConstraint("assignment_id", "id"),
        Index(None, "project_id", "class_id", "task_id"),
        one_of("source", Source),
    )

    assignment_id: Mapped[uuid.UUID] = owned_by("assignments.id")
    id: Mapped[uuid.UUID]
    project_id: Mapped[uuid.UUID]  # copied from the assignment, to count labels by class
    task_id: Mapped[uuid.UUID]
    class_id: Mapped[str] = mapped_column(String(64))  # an object class or a question
    kind: Mapped[str] = mapped_column(String(16))
    data: Mapped[dict[str, Any]]
    attributes: Mapped[dict[str, Any]] = mapped_column(server_default="{}")
    source: Mapped[str] = mapped_column(String(8), server_default="human")
    confidence: Mapped[float | None]
    edited: Mapped[bool] = mapped_column(server_default=text("false"))  # changed after import
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class FoundObject(Identified, Base):
    """An object that a model suggested, and what somebody said who looked at it by itself.

    There is one for every object in pictures that are still to be labeled, in the order in which
    they are looked at. What was decided stays when the picture is finished, and when the model runs
    again: it says how good the model is. See objects.py.
    """

    __tablename__ = "found_objects"
    __table_args__ = (
        UniqueConstraint("task_id", "label_id"),
        Index(
            "ix_found_objects_least_sure",
            "project_id",
            "class_id",
            "place",
            "id",
            postgresql_where=text("verdict IS NULL"),
        ),
        Index(
            "ix_found_objects_by_chance",
            "project_id",
            "class_id",
            "draw",
            postgresql_where=text("verdict IS NULL"),
        ),
        Index(
            "ix_found_objects_decided",
            "project_id",
            "task_id",
            postgresql_where=text("verdict IS NOT NULL"),
        ),
    )

    project_id: Mapped[uuid.UUID]  # copied from the task
    task_id: Mapped[uuid.UUID] = owned_by("tasks.id")
    suggestion_id: Mapped[uuid.UUID | None]  # where the model said it; none when it no longer does
    label_id: Mapped[uuid.UUID]
    class_id: Mapped[str] = mapped_column(String(64))  # what the model said
    kind: Mapped[str] = mapped_column(String(16))
    data: Mapped[dict[str, Any] | None]  # its shape, kept from the decision on
    confidence: Mapped[float | None]
    place: Mapped[float]  # from the least sure to the surest, and from small to large
    draw: Mapped[float]  # chance, from 0 to 1. It never changes
    held_by: Mapped[uuid.UUID | None]  # who has it on the screen, so that nobody else gets it
    held_until: Mapped[datetime | None]
    verdict: Mapped[str | None] = mapped_column(String(8))
    # right, wrong or other. kept when its picture was finished without anybody looking at it
    became: Mapped[str | None] = mapped_column(String(64))  # the class that a person gave it
    decided_by: Mapped[uuid.UUID | None]  # not a foreign key: this outlives accounts
    decided_at: Mapped[datetime | None]


class Turn(Updated, Base):
    """What a person wrote to models while labeling, and what they answered.

    The judgments about the answers are annotations like all others, with a target such as
    "turns/0". Each of the responses is a dict: id, model (what the results call it), model_id,
    version, state (writing, done or failed), content, problem (for the person), error (for those
    who manage the project), cut, tokens, ms and seen_at. They stand in the order people see.
    """

    __tablename__ = "turns"
    __table_args__ = (PrimaryKeyConstraint("assignment_id", "number"),)

    assignment_id: Mapped[uuid.UUID] = owned_by("assignments.id")
    number: Mapped[int]
    message: Mapped[str | None]  # none when an item's own is answered
    responses: Mapped[list[dict[str, Any]]]
    chosen: Mapped[str | None]  # the response that the conversation goes on with
    rewritten: Mapped[str | None]  # what a person wrote in its place
    created_at: Mapped[datetime] = mapped_column(server_default=func.now())


class Submission(Identified, Base):
    """Work changing hands, append-only. This is the history of a task.

    The labels themselves stay in the assignment. They are copied here only when they are about
    to change, because the work was returned or the task reopened.
    """

    __tablename__ = "submissions"
    __table_args__ = (Index(None, "task_id", "id"), Index(None, "project_id", "user_id", "id"))

    project_id: Mapped[uuid.UUID] = owned_by("projects.id")
    task_id: Mapped[uuid.UUID] = owned_by("tasks.id")
    assignment_id: Mapped[uuid.UUID | None]  # may be gone by now
    user_id: Mapped[uuid.UUID | None]  # not a foreign key: history outlives accounts
    action: Mapped[str] = mapped_column(String(16))  # submit, accept, return, skip, reopen, ...
    round: Mapped[int]
    annotations: Mapped[list[dict[str, Any]] | None]
    active_ms: Mapped[int] = mapped_column(BigInteger, server_default="0")
    comment: Mapped[str | None]


class Comment(Identified, Updated, Base):
    """A discussion on a task, optionally pinned to a label or a place in the item."""

    __tablename__ = "comments"

    project_id: Mapped[uuid.UUID] = owned_by("projects.id", index=True)
    task_id: Mapped[uuid.UUID] = owned_by("tasks.id", index=True)
    author_id: Mapped[uuid.UUID | None] = refers_to("users.id", index=True)
    # Written by somebody who labels the task and does not see the work of others. People who label
    # the same task do not read these, and everybody else who comments answers them.
    from_labeler: Mapped[bool] = mapped_column(server_default=text("false"))
    body: Mapped[str]
    anchor: Mapped[dict[str, Any] | None]
    resolved_at: Mapped[datetime | None]
    seen_at: Mapped[datetime | None]  # when its author last opened the task, to tell new answers


class ItemEmbedding(Base):
    """A vector for each way in which an item can be compared with others, see alike/__init__.py."""

    __tablename__ = "item_embeddings"
    __table_args__ = (
        PrimaryKeyConstraint("item_id", "way"),
        Index(
            "ix_item_embeddings_cosine",
            "embedding",
            postgresql_using="hnsw",
            postgresql_ops={"embedding": "halfvec_cosine_ops"},
        ),
    )

    item_id: Mapped[uuid.UUID] = owned_by("items.id")
    way: Mapped[str] = mapped_column(String(8))
    dataset_id: Mapped[uuid.UUID] = owned_by("datasets.id", index=True)
    model: Mapped[str]
    # NULL where the model found nothing of this kind, such as a voice in a recording of rain.
    embedding: Mapped[Any | None] = mapped_column(HALFVEC(768))


class DatasetMap(Identified, Base):
    """Where the items of a dataset lie when similar ones are close together. See maps.py.

    There is one for each way to compare them. A map never changes. When the dataset has, a new one
    is made and the last one goes away. One without points says that nothing can be compared so.
    """

    __tablename__ = "dataset_maps"
    __table_args__ = (Index(None, "dataset_id", "way", "id"),)

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    dataset_id: Mapped[uuid.UUID] = owned_by("datasets.id")
    way: Mapped[str] = mapped_column(String(8))
    model: Mapped[str]  # made the vectors that say what is similar
    count: Mapped[int]  # points
    aspect: Mapped[float]  # width of the map divided by its height
    regions: Mapped[list[dict[str, Any]]]  # groups of similar items: name, place, size, examples
    # Numbers of every point, packed one after another in the order of the points, little-endian.
    places: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)  # uint16: x and y
    region_of: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)  # uint16, 65535: none
    oddness: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)  # uint8, 255: oddest
    near: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)  # uint32: the closest points


class MapPoint(Base):
    """Which item a point of a map is. n is its position in the packed numbers of the map."""

    __tablename__ = "map_points"
    __table_args__ = (PrimaryKeyConstraint("map_id", "n"), Index(None, "map_id", "item_id"))

    map_id: Mapped[uuid.UUID] = owned_by("dataset_maps.id")
    n: Mapped[int] = mapped_column(autoincrement=False)
    item_id: Mapped[uuid.UUID]  # not a foreign key: a deleted item leaves its point behind


class DailyStat(Base):
    """Per person, per day totals. Written with the work, so dashboards never scan it."""

    __tablename__ = "daily_stats"
    __table_args__ = (PrimaryKeyConstraint("project_id", "day", "user_id", "stage"),)

    project_id: Mapped[uuid.UUID] = owned_by("projects.id")
    user_id: Mapped[uuid.UUID] = owned_by("users.id", index=True)
    day: Mapped[date]  # where that person is, see User.utc_offset
    stage: Mapped[str] = mapped_column(String(16))
    # The one they were in then. What somebody did in none counts for the team they are in now.
    team: Mapped[str | None]
    submitted: Mapped[int] = mapped_column(server_default="0")
    # What a reviewer decided about their labels: that they are right, to give the task other ones,
    # or to send it back.
    accepted: Mapped[int] = mapped_column(server_default="0")
    corrected: Mapped[int] = mapped_column(server_default="0")
    returned: Mapped[int] = mapped_column(server_default="0")
    skipped: Mapped[int] = mapped_column(server_default="0")
    completed: Mapped[int] = mapped_column(server_default="0")  # tasks whose labels became final
    annotations: Mapped[int] = mapped_column(server_default="0")
    active_ms: Mapped[int] = mapped_column(BigInteger, server_default="0")
    gold_sum: Mapped[float] = mapped_column(server_default="0")
    gold_count: Mapped[int] = mapped_column(server_default="0")


class Report(Identified, Base):
    """Numbers that take long to compute, kept for the pages that show them. See reports.py."""

    __tablename__ = "reports"
    __table_args__ = (
        UniqueConstraint(
            "org_id", "project_id", "kind", "params", postgresql_nulls_not_distinct=True
        ),
        Index(None, "project_id"),
    )

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id")
    project_id: Mapped[uuid.UUID | None] = owned_by("projects.id")
    kind: Mapped[str] = mapped_column(String(32))
    params: Mapped[dict[str, Any]] = mapped_column(server_default="{}")
    result: Mapped[dict[str, Any] | None]  # null until it is computed for the first time
    seconds: Mapped[float] = mapped_column(server_default="0")  # how long computing it took
    computed_at: Mapped[datetime | None]
    job_id: Mapped[uuid.UUID | None] = refers_to(
        "jobs.id", index=True
    )  # the last one that was asked for


# --- Background work and integrations ----------------------------------------------------


class JobState(StrEnum):
    """Lifecycle of background work."""

    QUEUED = "queued"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELLED = "cancelled"


class Job(Identified, Base):
    """Background work, claimed by workers with SKIP LOCKED. Postgres is the only broker."""

    __tablename__ = "jobs"
    __table_args__ = (
        Index(
            "ix_jobs_queue",
            text("priority DESC"),
            "run_at",
            postgresql_where=text("state = 'queued'"),
        ),
        Index("ix_jobs_running", "locked_until", postgresql_where=text("state = 'running'")),
        Index(None, "org_id", "id"),
        one_of("state", JobState),
    )

    org_id: Mapped[uuid.UUID | None] = owned_by("organizations.id")
    project_id: Mapped[uuid.UUID | None] = owned_by("projects.id", index=True)
    kind: Mapped[str] = mapped_column(String(64))
    payload: Mapped[dict[str, Any]] = mapped_column(server_default="{}")
    state: Mapped[str] = mapped_column(String(16), server_default="queued")
    priority: Mapped[int] = mapped_column(server_default="0")
    attempts: Mapped[int] = mapped_column(server_default="0")
    max_attempts: Mapped[int] = mapped_column(server_default="3")
    run_at: Mapped[datetime] = mapped_column(server_default=func.now())
    locked_until: Mapped[datetime | None]
    progress: Mapped[float] = mapped_column(server_default="0")
    message: Mapped[str | None]
    result: Mapped[dict[str, Any] | None]
    error: Mapped[str | None]
    created_by: Mapped[uuid.UUID | None]  # not a foreign key: history outlives accounts
    finished_at: Mapped[datetime | None]


class Export(Identified, Base):
    """A frozen copy of a project's labels: the version a model was trained on."""

    __tablename__ = "exports"

    project_id: Mapped[uuid.UUID] = owned_by("projects.id", index=True)
    job_id: Mapped[uuid.UUID | None] = refers_to("jobs.id", index=True)
    name: Mapped[str]
    format: Mapped[str] = mapped_column(String(32))
    options: Mapped[dict[str, Any]] = mapped_column(server_default="{}")
    ontology_version_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("ontology_versions.id"))
    file_key: Mapped[str | None]
    size_bytes: Mapped[int | None] = mapped_column(BigInteger)
    checksum: Mapped[str | None] = mapped_column(String(64))
    task_count: Mapped[int | None]
    annotation_count: Mapped[int | None]
    warnings: Mapped[list[str]] = mapped_column(server_default="{}")  # what the format cannot hold
    canary: Mapped[str | None]  # a string that is nowhere else, to find this data in a model
    created_by: Mapped[uuid.UUID | None] = refers_to("users.id")


class TrainedModel(Identified, Base):
    """A model that a model server made from the final labels of a project. See training.py."""

    __tablename__ = "trained_models"

    project_id: Mapped[uuid.UUID] = owned_by("projects.id", index=True)
    job_id: Mapped[uuid.UUID | None] = refers_to("jobs.id", index=True)
    server_id: Mapped[uuid.UUID | None] = refers_to("model_connections.id", index=True)
    # The model, once it is there. It is one more connected model.
    connection_id: Mapped[uuid.UUID | None] = refers_to("model_connections.id", index=True)
    name: Mapped[str]
    created_by: Mapped[uuid.UUID | None] = refers_to("users.id")
    ontology_version_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("ontology_versions.id"))
    lesson: Mapped[dict[str, Any]] = mapped_column(server_default="{}")  # what it learned from
    training: Mapped[dict[str, Any]] = mapped_column(server_default="{}")  # protocol.Training
    # On the pictures kept aside for the newest model that it is compared with, or for itself.
    score: Mapped[dict[str, Any] | None]
    origin: Mapped[str | None]  # of what it said about them


class Webhook(Identified, Updated, Base):
    """A signed HTTP callback for events in an organization or one of its projects."""

    __tablename__ = "webhooks"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    project_id: Mapped[uuid.UUID | None] = owned_by("projects.id", index=True)
    url: Mapped[str]
    secret: Mapped[bytes] = mapped_column(LargeBinary)  # encrypted
    events: Mapped[list[str]]
    enabled: Mapped[bool] = mapped_column(server_default=text("true"))


class DeliveryState(StrEnum):
    """FAILED means it was given up, after about a day of trying."""

    QUEUED = "queued"
    DELIVERED = "delivered"
    FAILED = "failed"


class WebhookDelivery(Identified, Base):
    """One event for one webhook, written in the transaction that caused it."""

    __tablename__ = "webhook_deliveries"
    __table_args__ = (
        Index(
            "ix_webhook_deliveries_due",
            "webhook_id",
            "next_at",
            postgresql_where=text("state = 'queued'"),
        ),
        Index(None, "webhook_id", "id"),
        one_of("state", DeliveryState),
    )

    webhook_id: Mapped[uuid.UUID] = owned_by("webhooks.id")
    event: Mapped[str] = mapped_column(String(64))
    payload: Mapped[dict[str, Any]]
    state: Mapped[str] = mapped_column(String(16), server_default="queued")
    attempts: Mapped[int] = mapped_column(server_default="0")
    next_at: Mapped[datetime] = mapped_column(server_default=func.now())
    attempted_at: Mapped[datetime | None]
    status_code: Mapped[int | None]
    error: Mapped[str | None]


class ModelConnection(Identified, Updated, Base):
    """A model that suggests labels: a model server, a language model or a decision model."""

    __tablename__ = "model_connections"

    org_id: Mapped[uuid.UUID] = owned_by("organizations.id", index=True)
    name: Mapped[str]
    kind: Mapped[str] = mapped_column(String(16))
    url: Mapped[str]
    config: Mapped[dict[str, Any]] = mapped_column(server_default="{}")
    secret: Mapped[bytes | None] = mapped_column(LargeBinary)  # encrypted


class LearnedModel(Base):
    """What a project learned from the answers of people, and what that is used for.

    See learning.py. A connected model can learn from the same answers.
    """

    __tablename__ = "learned_models"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    learned_at: Mapped[datetime | None]
    answers: Mapped[int] = mapped_column(server_default="0")  # finished tasks it learned from
    weights: Mapped[bytes | None] = mapped_column(LargeBinary, deferred=True)  # see learned.pack
    result: Mapped[dict[str, Any]] = mapped_column(server_default="{}")  # how often it was right
    asks_first: Mapped[bool] = mapped_column(server_default="false")
    proposes: Mapped[bool] = mapped_column(server_default="false")
    # From then on people do not get items by chance, and see what it says about some.
    helps_since: Mapped[datetime | None]
    # The connected model that learns along, up to which task, and how many that were.
    pupil_id: Mapped[uuid.UUID | None] = refers_to("model_connections.id", index=True)
    taught_until: Mapped[datetime | None]
    taught: Mapped[int] = mapped_column(server_default="0")
    asked_after: Mapped[int] = mapped_column(server_default="0")  # as many, when it last answered
    pupil_problem: Mapped[str | None]
