"""Shapes shared by several API modules. Shapes used by one module live in that module."""

import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

import email_validator
from pydantic import AfterValidator, BaseModel, ConfigDict, EmailStr, Field, model_validator

from openannotate_server.labels import Kind, Slug
from openannotate_server.models import JobState, Source

# Company networks without internet access use addresses such as ada@lab.local.
if "local" in email_validator.SPECIAL_USE_DOMAIN_NAMES:
    email_validator.SPECIAL_USE_DOMAIN_NAMES.remove("local")

# Accounts are found by the lowercase address.
Email = Annotated[EmailStr, AfterValidator(str.lower)]
# A time without a zone is read as UTC.
Moment = Annotated[datetime, AfterValidator(lambda t: t if t.tzinfo else t.replace(tzinfo=UTC))]


class In(BaseModel):
    """Base for request bodies: unknown fields are errors, so typos never pass silently."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


Percent = Annotated[int, Field(ge=0, le=100)]
# How sure a model has to be, from 0 to 1, by the id of the class.
Limits = dict[Slug, Annotated[float, Field(ge=0, le=1)]]


class Speaker(In):
    """A model that people talk with while they label."""

    model_id: uuid.UUID = Field(description="A connected model that answers messages")
    name: str = Field(
        "",
        max_length=80,
        description="What the results call it, which people who label never see. Empty for the "
        "name of the connection",
    )
    system: str = Field("", max_length=50_000, description="Instructions that it gets first")
    temperature: float | None = Field(None, ge=0, le=2, description="null leaves it to the model")


class Talk(In):
    """How people hold conversations with models while they label."""

    models: list[Speaker] = Field([], max_length=8, description="Who may answer")
    answers: int = Field(
        2,
        ge=1,
        le=4,
        description="How many models answer each message. With more models than that, every "
        "conversation draws its own and keeps them",
    )
    min_turns: int = Field(1, ge=1, le=100, description="Messages before it may end")
    max_turns: int = Field(10, ge=1, le=100)
    rewrite: bool = Field(True, description="People may write a better answer than the models")
    max_tokens: int = Field(
        8192,
        ge=16,
        le=100_000,
        description="How long an answer may be, with what a model thinks before it",
    )

    @model_validator(mode="after")
    def _is_possible(self) -> "Talk":
        if self.min_turns > self.max_turns:
            raise ValueError("a conversation cannot need more turns than it may have")
        if 0 < len(self.models) < self.answers:
            raise ValueError(f"{self.answers} answers to a message need as many models")
        return self


class Workflow(In):
    """How items become finished labels."""

    labels_per_item: int = Field(1, ge=1, le=25, description="People who label each item")
    review_percent: Percent = Field(10, description="Share of finished work a reviewer checks")
    min_agreement: float | None = Field(
        None,
        ge=0,
        le=1,
        description="With several people per item, a reviewer checks tasks about which they agree "
        "less than this, on the whole, about one question, or about everything they marked",
    )
    ask_more: int = Field(
        0,
        ge=0,
        le=10,
        description="When people disagree, how many more label the task before a reviewer has to "
        "look at it",
    )
    gold_percent: Percent = Field(0, description="Share of each person's work with known answers")
    lease_minutes: int = Field(60, ge=5, le=10_080, description="Idle time before work is freed")
    allow_skip: bool = True
    blind_percent: Percent = Field(
        0,
        description="Share of items people label without seeing what a model suggested, which "
        "measures the model. On the others they start from its suggestions",
    )
    object_goal: float = Field(
        0.9,
        ge=0.5,
        le=0.99,
        description="How good a model has to be at finding each class before pictures are finished "
        "with objects that nobody looked at: the share of right ones among those it marked, and "
        "the share it found of those that are there",
    )
    blind_review: bool = Field(False, description="Hide from reviewers who made the labels")
    shown_fields: list[str] = Field(
        [],
        max_length=20,
        description="Metadata that people see beside the item, such as the prompt a video was made "
        "from. Without permission to read data they get no other metadata",
    )
    answers_from_tags: dict[str, Annotated[str, Field(pattern="^[^:]+:.")]] = Field(
        {},
        max_length=1000,
        description="What the tags of an item say about a question. Items that come into the "
        "project with these tags get the answer as a suggestion. A tag with a slash at the end, "
        "as in cat/, is the folder that an item is in. Each value is the id of a question, a "
        "colon, and the id of an option, as in topic:billing",
    )
    limits: dict[str, Limits] = Field(
        {},
        description="How sure a model has to be of a class before what it marks is suggested, by "
        "the id of the model and then of the class. 0.3 for the others",
    )
    names: dict[str, dict[str, list[str]]] = Field(
        {},
        description="What a model with classes of its own calls the classes of this project, where "
        "its names were corrected: by the id of the model and then of the class. No name means "
        "that it does not label this class",
    )
    blocks: dict[str, Slug | None] = Field(
        {},
        description="Which class each block becomes that a model finds on pages, by what the model "
        "calls it, and null to leave it out. The others are guessed by their names, see "
        "GET /projects/{project_id}/blocks",
    )
    talk: Talk | None = Field(
        None,
        description="For projects of chats that do not exist yet: people talk with models, and "
        "judge the answers. It is decided when a project is made",
    )


class Out(BaseModel):
    """Base for responses. Reads database rows directly."""

    model_config = ConfigDict(from_attributes=True)


class UserRef(Out):
    """A person, as other people in the organization see them."""

    id: uuid.UUID
    name: str
    email: str = Field(description="Empty for a name without an account")
    has_account: bool = Field(
        True, description="Without one it is a name that came with labels made elsewhere"
    )

    @model_validator(mode="after")
    def _hide_made_up_address(self) -> "UserRef":
        if not self.has_account:
            self.email = ""
        return self


class AnswerIn(In):
    """An answer to a question of the label schema."""

    question_id: Slug
    target: str | None = Field(
        None, description="The message, response or document of a chat that it is about"
    )
    value: Any = Field(description="null takes the answer away")


class AnnotationOut(Out):
    """A saved label."""

    id: uuid.UUID
    class_id: str
    kind: Kind
    data: dict[str, Any]
    attributes: dict[str, Any]
    source: Source
    confidence: float | None
    edited: bool = Field(
        description="A person changed or confirmed it after a model or an import made it"
    )


class TurnResponseOut(Out):
    """What a model answered in a conversation. Who labels or reviews gets only the first part."""

    id: str = Field(description="a, b, c or d, in the order in which people see them")
    state: Literal["writing", "done", "failed"]
    content: str = Field(description="What there is so far")
    problem: str | None = Field(None, description="Why it failed, and what to do about it")
    cut: bool = Field(False, description="It ended because it reached the greatest length")
    model: str | None = Field(None, description="Only for those who manage the project")
    version: str | None = Field(None, description="What the model calls itself")
    error: str | None = Field(None, description="What went wrong in detail")
    tokens: int | None = None
    ms: int | None = Field(None, description="From the question to the last word")


class TurnOut(Out):
    """What a person wrote to models while labeling, what they answered, and how it went on."""

    message: str | None = Field(description="null when the models answer the item's last message")
    responses: list[TurnResponseOut]
    chosen: str | None = Field(
        description="The answer that the conversation goes on with. null when nobody has said so "
        "yet: it follows from the comparison then"
    )
    rewritten: str | None = Field(description="What the person wrote in place of the chosen one")
    created_at: datetime


class JobOut(Out):
    """Background work and how far it is."""

    id: uuid.UUID
    kind: str
    state: JobState
    progress: float
    message: str | None
    error: str | None
    result: dict[str, Any] | None
    project_id: uuid.UUID | None
    created_at: datetime
    finished_at: datetime | None
