"""How the work is going, and how good it is."""

import copy
import uuid
from collections import Counter, defaultdict
from collections.abc import Sequence
from datetime import date, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query
from fastapi.responses import StreamingResponse
from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import firstpass, learned, paper, preferred, quality, stats, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.db import get_db
from openannotate_server.differences import Differ, Mixup, in_words
from openannotate_server.errors import Problem
from openannotate_server.evaluation import NONE, OTHERS, cell_key
from openannotate_server.events import record
from openannotate_server.items import Look, looks
from openannotate_server.labels import LabelSchema
from openannotate_server.models import (
    Assignment,
    DailyStat,
    Dataset,
    Job,
    JobState,
    Membership,
    Organization,
    Project,
    Stage,
    Task,
    TaskState,
    User,
)
from openannotate_server.progress import Progress, progress_of
from openannotate_server.queue import enqueue
from openannotate_server.reports import Latest, latest
from openannotate_server.schemas import JobOut, Out, UserRef
from openannotate_server.stats import Period
from openannotate_server.tasklist import TaskRow, task_rows
from openannotate_server.work import checker_for

router = APIRouter(tags=["quality"])
Db = Annotated[AsyncSession, Depends(get_db)]
Since = Annotated[date | None, Query(description="First day, 30 days ago when omitted")]
Until = Annotated[date | None, Query(description="Last day, today when omitted")]
_LOWEST = 10


# Mix-ups in an answer, enough for a matrix of many classes, and how many of those with pictures.
MIXUPS = 500
PICTURED = 20
# The color of a class, or of an answer with its question.
Colors = dict[tuple[str | None, str], str | None]


class MixupOut(Out):
    """What side a said where side b said something else, and how often."""

    question_id: str | None = Field(description="null for objects, whose class was mixed up")
    question: str | None
    a: str = Field(description="Id of a class or answer; - for nothing")
    b: str
    a_name: str | None = Field(description="In words; null for nothing")
    b_name: str | None
    a_color: str | None
    b_color: str | None
    count: int
    tasks: int = Field(description="Tasks in which it happened; at most 30 for a model")
    looks: list[Look] = Field(description="Up to five of those, for the most frequent mix-ups")


class UseOut(Out):
    """How often a class or an answer was given, and how often both sides gave it."""

    question_id: str | None = Field(description="null for a class")
    id: str
    name: str
    color: str | None
    a: int = Field(description="How often side a gave it: answers, or objects of a class")
    b: int
    both: int
    looks: list[Look] = Field(description="Up to five items for which both did")


class Computed(Out):
    """Numbers that a job computes, because they look at the labels themselves.

    The last ones are returned at once. Ask again after a second or two while refreshing is true.
    """

    computed_at: datetime | None = Field(description="null until they exist for the first time")
    refreshing: bool = Field(description="A job is computing newer numbers now")
    refresh_error: str | None = Field(description="Why the last attempt to compute them failed")
    sampled: bool = Field(description="From a random sample, because the project is very large")


class DayStats(Out):
    """What happened in a project on one day."""

    day: date
    submitted: int
    accepted: int
    corrected: int = Field(description="Tasks that a reviewer gave other labels")
    returned: int
    skipped: int
    completed: int = Field(description="Tasks whose labels became final")
    active_ms: int


class PersonStats(Out):
    """What one person did in the period. The lists have a number for every day of it."""

    user: UserRef
    submitted: int
    reviewed: int
    skipped: int
    annotations: int
    active_ms: int
    tasks_per_hour: float | None
    median_task_ms: int | None
    accepted_first_time: float | None = Field(
        description="Share of reviewed work that was not sent back, and got no other labels"
    )
    decided_count: int = Field(description="Work that a reviewer decided about")
    gold_score: float | None = Field(description="Mean score on tasks with known answers")
    gold_count: int = Field(description="Tasks with known answers they did")
    agreement: float | None = Field(
        description="Mean agreement with others on the same items, over the whole project"
    )
    agreement_count: int = Field(
        description="How often they were compared with somebody, over the whole project"
    )
    submitted_by_day: list[int]
    reviewed_by_day: list[int]
    active_ms_by_day: list[int]


class ClassCount(Out):
    """How often a class or answer was used in finished labels.

    Questions that offer a choice have one row for each answer; its value says which.
    """

    class_id: str
    name: str
    value: str | None = Field(None, description="The answer, for questions that offer a choice")
    color: str | None
    count: int
    task_count: int


class NumberSpread(Out):
    """How the finished answers to a question for a number are spread."""

    question_id: str
    mean: float
    low: float = Field(description="The start of the scale, or the lowest answer")
    high: float
    counts: list[int] = Field(description="Answers in each of 20 equal parts from low to high")


class Forecast(Out):
    """When the project will be done at the pace of the last seven active days."""

    remaining: int
    per_day: float = Field(
        description="Tasks finished on an active day. 0 without a pace, and while the project "
        "gives out no tasks"
    )
    done_on: date | None = Field(description="null without a pace, and when nothing remains")


class Steps(Out):
    """How often a model was this much better than another."""

    by: int = Field(description="In steps of the scale; less than 0 when it was worse")
    count: int


class LostExample(Out):
    """A comparison in which the other model was preferred."""

    task_id: uuid.UUID
    turn: int | None = Field(description="Of the conversation, from 0; null for other chats")
    by: float
    asked: str = Field(description="How what they answered begins")


class Preference(Out):
    """How often people preferred a model."""

    model: str
    compared: int
    preferred: int
    equal: int
    low: float = Field(description="The share of preferred lies between low and high, with 95 %")
    high: float
    is_better: bool | None = Field(
        description="Whether it is better than what it was compared with. null when these "
        "comparisons do not say so yet"
    )


class PreferenceOver(Preference):
    """How often people preferred a model to the one that is named here."""

    steps: list[Steps] = Field(description="Empty for rankings and ratings")
    lost: list[LostExample] = Field(description="Where the other one was better by the most")


class ModelStrength(Out):
    """How often a model would be preferred to an average one of those it was compared with.

    It follows from all comparisons together, so it does not depend on whom a model met. An equal
    counts as half, so an average model has 0.5.
    """

    share: float
    low: float = Field(description="The true share lies between low and high, with 95 %")
    high: float


class RankedModel(Preference):
    """How often people preferred a model, and its place among all."""

    strength: ModelStrength
    compared_in: int = Field(
        description="Models with another number were never compared with this one, not even "
        "through others, so nothing says which is better"
    )


class PreferredModel(RankedModel):
    """How often people preferred a model to all others, and to each of them."""

    at_equal_length: ModelStrength | None = Field(
        description="Its strength if all answers were equally long. Empty when there are too few "
        "comparisons to tell"
    )
    against: list[PreferenceOver]


class PreferredIn(Out):
    """What people preferred in one part of the items, such as those of a category."""

    name: str
    compared: int
    models: list[RankedModel]


class AnsweredByModel(Out):
    """Comparisons that a model answered and no person. They count nowhere else."""

    name: str
    compared: int


class LongerPreferred(Out):
    """How often the longer answer was preferred, where one was longer and one was better."""

    compared: int
    preferred: int
    low: float = Field(description="The share of preferred lies between low and high, with 95 %")
    high: float


class PreferredBy(Out):
    """What people said to one question about which answer is better."""

    id: str
    title: str
    compared: int = Field(
        description="Every person who compared two answers counts, and a reviewer who changed the "
        "answer counts once beside them"
    )
    people: int = Field(description="How many people these comparisons are from")
    brought_in: int = Field(
        description="How many of them came in a file that does not say who made them"
    )
    by_models: list[AnsweredByModel]
    longer: LongerPreferred | None
    models: list[PreferredModel] = Field(description="The most preferred first")
    groups: list[PreferredIn] = Field(description="Those with the most comparisons. See by")


class SplitChoice(Out):
    """Something that tells the items apart: the groups of the map, or a column of the data."""

    by: str
    name: str


class PreferredModels(Computed):
    """Which model people prefer, by question. Empty while nothing names a model."""

    questions: list[PreferredBy]
    in_review: int = Field(description="Judged tasks that are not counted until they are reviewed")
    to_judge: int = Field(description="Judged tasks that are not counted until more people did it")
    splits: list[SplitChoice]


class ProjectStats(Computed):
    """Progress, throughput and people. The classes are what computed_at is about."""

    progress: Progress
    days: list[DayStats] = Field(
        description="completed counts tasks that are still done, whoever or whatever finished them"
    )
    people: list[PersonStats]
    classes: list[ClassCount]
    numbers: list[NumberSpread]
    forecast: Forecast
    done_by_day: list[int] = Field(
        description="Tasks that were done at the end of each day, counted back from now"
    )


class Ranged(Out):
    """A number about a sample of items, and where it lies for all such items with 95 %.

    low and high are null when it comes from a single item.
    """

    value: float
    low: float | None
    high: float | None


Coefficient = Literal["krippendorff_alpha", "distance_alpha"]
_COEFFICIENT = (
    "krippendorff_alpha for answers and for classes that exclude each other. distance_alpha for "
    "everything else that people mark: 1 - how much two people differ about the same item / how "
    "much labels of different items of about the same size differ (Braylan, Alonso, Lease 2022)"
)
_LEVEL = "nominal, ordinal or interval, for krippendorff_alpha"
_BY_CHANCE = "How much people agree who guess, in the same measure as agreement"


class Beyond(Out):
    """How much of the agreement is more than luck: 1 is perfect, 0 is what guessing gives.

    It is null when everybody always gave the same answer, because then guessing would be right
    as well.
    """

    value: float | None
    low: float | None = Field(description="It lies between low and high, with 95 %")
    high: float | None
    coefficient: Coefficient | None = Field(description=_COEFFICIENT)
    level: str | None = Field(description=_LEVEL)
    distance: str | None = Field(description="What counts as how different")
    by_chance: float | None = Field(description=_BY_CHANCE)
    agreement: float | None = Field(description="In the items where somebody said something")
    agreement_low: float | None
    agreement_high: float | None
    item_count: int = Field(description="Items in which somebody said something")
    more_items: int | None = Field(
        description="How many more items it takes to know it to within 0.1. null when it is known"
    )


class Unaided(Out):
    """The agreement about items for which nobody started from suggestions of a model."""

    item_count: int
    agreement: float | None
    agreement_low: float | None
    agreement_high: float | None
    beyond_chance: Beyond


class Gwet(Ranged):
    """Gwet's coefficient. It stays high where nearly all answers are the same one."""

    name: Literal["AC1", "AC2"] = Field(description="AC2 is for answers with an order")


class Icc(Ranged):
    """ICC(A,1): how well a single number from one person stands for what everybody would say."""

    item_count: int = Field(description="Items that the same people all answered")
    people: int


class Rare(Out):
    """The answers to a question where at least 9 of 10 are the same one."""

    usual: str | None = Field(description="The usual answer, in words; null for no option at all")
    other: str | None = Field(description="The rare one, in words; null when there are several")
    item_count: int = Field(description="Items in which somebody gave a rare answer")
    agreement: float = Field(description="When one person gives one, how often another does too")


class ClassAgreement(Out):
    """How well people agree about one class or question.

    metric says how to read agreement. For a question ("alpha") it is how close answers are. For a
    class ("iou") it is the mean overlap of its objects, where one that only one person marked
    counts 0. For a relation ("f1"), it is the share both drew.

    alpha is how much of that is more than luck, see coefficient: 1 is perfect, 0 is what guessing
    would give. It is null when everybody always gave the same answer, because then guessing would
    be right as well.
    """

    class_id: str
    name: str
    metric: Literal["alpha", "iou", "f1"]
    agreement: float | None
    agreement_low: float | None = Field(None, description="It lies between low and high, with 95 %")
    agreement_high: float | None = None
    alpha: float | None
    low: float | None = Field(None, description="alpha lies between low and high, with 95 %")
    high: float | None = None
    coefficient: Coefficient | None = Field(None, description=_COEFFICIENT)
    level: str | None = Field(None, description=_LEVEL)
    distance: str | None = Field(None, description="What counts as how different")
    by_chance: float | None = Field(None, description=_BY_CHANCE)
    item_count: int
    people: int = Field(0, description="Who is compared with somebody about it")
    presence: Ranged | None = Field(
        None, description="Krippendorff's alpha of whether an item has one at all, for classes"
    )
    gwet: Gwet | None = Field(None, description="For questions with a few possible answers")
    icc: Icc | None = Field(None, description="For questions for a number")
    rare: Rare | None = Field(None, description="Where nearly all answers are the same one")
    group: str | None = Field(description="The rubric or heading a question belongs to")
    weight: float | None = Field(description="The weight of a question in its rubric")


class MeasureOut(Ranged):
    """What papers about this kind of data report, as a share of 1 where more is better."""

    measure: str
    class_id: str | None = Field(description="null for everything that people marked")
    class_name: str | None
    item_count: int
    people: int = 0


class RubricAgreement(Out):
    """How well people agree about the weighted score of a rubric, which goes from 0 to 1."""

    group: str
    criteria: list[str] = Field(description="Ids of the questions that count; see classes")
    agreement: float | None = Field(description="1 minus the mean difference between two scores")
    agreement_low: float | None = Field(None, description="It lies between low and high, with 95 %")
    agreement_high: float | None = None
    alpha: float | None
    low: float | None = Field(None, description="alpha lies between low and high, with 95 %")
    high: float | None = None
    item_count: int


class Verdict(Out):
    """What one person said about a criterion."""

    user: UserRef
    value: Any


class CriterionExample(Out):
    """A response about which people differ."""

    task_id: uuid.UUID
    key: str
    response: str | None = Field(description="Its letter in the task. null without responses")
    said: list[Verdict]


class DisputedCriterion(Out):
    """A criterion that people answer differently about the same response."""

    class_id: str = Field(description="The question that is asked about it")
    criterion: str
    pairs: int = Field(description="How often two people said whether the same response meets it")
    differ: int = Field(description="How often they said something else")
    items: int
    examples: list[CriterionExample]


class CriteriaReadings(Out):
    """Which criteria that came with the items people read differently."""

    compared: int = Field(description="Criteria that several people answered. Same words are one")
    differ: int
    worst: list[DisputedCriterion] = Field(description="The clearest first, at most 50")


class PairBeyond(Out):
    """How much of the agreement of two people is more than luck.

    kappa is Cohen's for questions and for classes that exclude each other. For everything else
    that people mark, luck is how much labels of different items in the project agree.
    """

    agreement: float
    kappa: float | None = Field(description="null when both always gave the same answer")
    low: float | None = Field(None, description="kappa lies between low and high, with 95 %")
    high: float | None = None
    item_count: int


class PairClass(PairBeyond):
    """How often two people agree about one class or question."""

    class_id: str
    coefficient: Literal["cohen_kappa", "distance_alpha"]


class PairAgreement(PairBeyond):
    """How often two people agree on the items both labeled. kappa is about all they said."""

    a: UserRef
    b: UserRef
    by_class: list[PairClass] = []


class GoldResult(Out):
    """How somebody did on tasks with known answers."""

    user: UserRef
    score: float
    task_count: int


class Quality(Computed):
    """Agreement between people and against known answers."""

    agreement: float | None = Field(description="The mean over items, which all weigh the same")
    agreement_low: float | None = Field(description="It lies between low and high, with 95 %")
    agreement_high: float | None
    beyond_chance: Beyond | None
    suggestions: Unaided | None = Field(
        description="Set when somebody started from suggestions, which makes people agree more"
    )
    suggested_items: int = Field(description="Compared items in which somebody did that")
    compared_items: int
    measures: list[MeasureOut]
    classes: list[ClassAgreement]
    rubrics: list[RubricAgreement]
    criteria: CriteriaReadings | None = Field(
        description="Where items bring criteria of their own. All of them together are in classes"
    )
    pairs: list[PairAgreement]
    lowest: list[TaskRow]
    gold: list[GoldResult]


class ClassScore(Out):
    """How good a model is at one class."""

    class_id: str
    name: str
    precision: float | None
    recall: float | None
    f1: float | None
    average_precision: float | None
    mean_iou: float | None
    support: int
    suggested_from: list[int] | None = Field(
        None,
        description="How many suggestions have at least a confidence of 0, 0.01, ... 1. "
        "null when suggestions have no confidence",
    )
    hits_from: list[int] | None = Field(None, description="How many of those are right")


class ModelMeasure(Out):
    """What papers report about a model for one kind of data, from all tasks together."""

    name: str = Field(
        description="same_50 and same_75 (F1 at that overlap), exact (F1 with the same edges), "
        "table_structure and table_text (GriTS), voxels (Dice), identity (IDF1), same_time, "
        "moments, edges_10, edges_20, edges_50, words, characters and overlap, where 1 is "
        "perfect, or the errors der, wer and cer, where 0 is"
    )
    class_id: str | None = Field(description="null for everything that was marked")
    value: float
    of: float = Field(
        description="What it is a share of: objects, milliseconds, parts, pixels, frames, edges, "
        "words or characters"
    )


class QuestionScore(Out):
    """How a model answers one question, compared with the final answers of people.

    confusion[i][j] counts final answers i for which the model answered j.
    """

    class_id: str
    name: str
    accuracy: float | None = Field(description="Share of its answers that are exactly right")
    agreement: float | None = Field(description="How close its answers are, from 0 to 1")
    kappa: float | None = Field(description="Cohen's kappa, weighted when answers have an order")
    support: int = Field(description="Final answers")
    answered: int = Field(description="Final answers for which the model has one too")
    confusion_ids: list[str] = Field([], description="The answers, as evaluation/tasks takes them")
    confusion_labels: list[str]
    confusion: list[list[int]]
    suggested_from: list[int] | None = Field(
        None,
        description="How many of its answers have at least a confidence of 0, 0.01, ... 1. "
        "null when they have no confidence",
    )
    hits_from: list[int] | None = Field(None, description="How many of those are right")


class Evaluation(Computed):
    """A model's suggestions compared with final labels.

    confusion[i][j] counts labels of class i that the model gave class j; the last row and
    column stand for "nothing there". Average precision looks at every suggestion, whatever
    min_confidence is, and is null when suggestions have no confidence.
    """

    origin: str
    task_count: int = Field(description="Finished tasks that were compared")
    total_tasks: int = Field(description="Finished tasks with suggestions of this origin")
    seen_tasks: int = Field(
        0, description="Those among them where people started from suggestions, which flatters it"
    )
    accuracy: float | None = Field(description="Share of answers to questions that are right")
    mean_ap: float | None
    classes: list[ClassScore]
    measures: list[ModelMeasure] = []
    questions: list[QuestionScore]
    confusion_ids: list[str] = Field([], description="Class ids; - for nothing, * for the others")
    confusion_labels: list[str]
    confusion: list[list[int]]
    mixups: list[MixupOut] = Field(
        description="What people said (a) where the model said something else (b)"
    )
    uses: list[UseOut] = Field(description="Classes and answers that people or the model gave")
    worst: list[TaskRow]


class FirstPassPoint(Out):
    """What a model would finish from one threshold on, and how well."""

    threshold: float = Field(description="How sure the model has to be of every answer")
    share: float = Field(description="Share of items it is at least as sure of")
    open: int = Field(description="Items among them that nobody has started")
    finishes: int = Field(
        description="How many of those it would finish: all but the blind_percent kept to check"
    )
    compared: int = Field(description="How many of those people answered too")
    agreed: int = Field(description="How many of these got the same answers from both")
    low: float = Field(description="Lower end of the 95 % interval of agreed / compared")
    high: float


class QuestionMatch(Out):
    """How a model does on one question, compared with people who did not see its answers."""

    class_id: str
    name: str
    compared: int
    agreed: int
    left_open: int = Field(description="How often the model had no answer where people had one")


class Mistake(Out):
    """Something model and people often see differently. null means that one did not say it."""

    class_id: str
    name: str
    model: str | None
    people: str | None
    count: int


class BothAnswers(Out):
    """What a model and people answered to one question. null means nothing."""

    name: str
    target: str | None = Field(description="The part of the item it is about, if not all of it")
    model: str | None
    people: str | None


class FirstPassExample(Out):
    """An item that a model and people answered."""

    task: TaskRow
    sureness: float
    is_right: bool = Field(description="People gave the same answers")
    answers: list[BothAnswers] = Field(description="Only those that differ, when some do")


class Check(Out):
    """How well people agree with a model since it was allowed to finish items.

    It counts the last 200 items that the model was sure enough of and that people answered
    without seeing its answers.
    """

    since: datetime
    min_confidence: float
    goal: float | None = Field(description="The agreement that somebody asked for back then")
    compared: int
    agreed: int
    low: float
    high: float
    misses: bool = Field(description="It does so badly that chance is no longer a likely reason")
    waiting: int = Field(description="Items kept to check that nobody has answered yet")


class Lacking(Out):
    """A question that a model often did not answer."""

    class_id: str
    name: str
    count: int = Field(description="Items to which it gave no answer, among those in suggested")


class Share(Out):
    """How often something was the same, and between which shares the true one surely lies."""

    share: float
    low: float = Field(description="Lower end of the 95 % interval")
    high: float
    items: int = Field(description="On how many items it was measured")


class CorrectedRate(Out):
    """How often one answer is right, when the errors of a model are taken into account."""

    value: str | bool = Field(description="The answer: the id of an option, or true")
    name: str
    says: float = Field(description="The share of all items to which the model gives this answer")
    corrected: float = Field(description="The share to which people would have given it")
    low: float = Field(description="Lower end of the 95 % interval of corrected")
    high: float


class Agreed(Out):
    """Whether a model gives the same answers as people, and whether people do among themselves.

    people is null while fewer than 20 items have answers of several people. When it is there,
    model is measured on the same items.
    """

    people: Share | None = Field(description="Two people gave the same answer")
    model: Share | None = Field(description="The model gave the same answer as a person")
    several: int = Field(description="Items that several people answered")
    testable: int = Field(
        description="People with at least 30 of these items. The alternative annotator test needs "
        "three, and 50 items in all"
    )
    tested: int = Field(description="People the model was tested against. 0 when that is too early")
    as_good: int = Field(
        description="With how many of them the model agrees with the others as well as they do, "
        "for certain (alternative annotator test, 0.1 in favor of people)"
    )


class JudgedQuestion(Agreed):
    """Whether a model may answer one question in place of people."""

    class_id: str
    name: str
    orders: Share | None = Field(
        description="For a comparison of responses: the model gave the same answer when it was "
        "asked again in the opposite order"
    )
    random: int = Field(
        description="Items that people answered and that were chosen at random. Shares are "
        "corrected from 30 on"
    )
    pool: Literal["open", "finished"] = Field(
        description="What the shares are about: all items the model answered, or only those that "
        "people had finished before"
    )
    rates: list[CorrectedRate] = Field(
        description="For yes or no and for options. Empty while there are too few random items"
    )
    more: int | None = Field(
        description="How many more random items with answers of people halve the widest range"
    )


class Judged(Out):
    """Whether a model may judge in place of people: for each question, and all together."""

    questions: list[JudgedQuestion]
    whole: Agreed = Field(description="All questions of an item have the same answer")


class FirstPass(Computed):
    """Whether a model can finish items of a project without people.

    points go from high thresholds to low ones, and start where 20 items were compared. best is
    the lowest threshold that surely reaches the goal, null as long as none does. In a project
    with things to mark there are no points and no examples: people look at every item there, and
    GET /projects/{project_id}/evaluation says how good the model is.
    """

    origin: str
    suggested: int = Field(description="Items the model answered")
    open: int = Field(description="Those among them that are still to do")
    in_review: int = Field(
        description="Those that people labeled without seeing its answers and that wait for a "
        "reviewer, so that they count when they are done"
    )
    finished: int = Field(description="Those that the model finished without a person")
    unanswered: int = Field(description="Open items of the project that the model did not answer")
    left_out: dict[str, int] = Field(
        description="Items the last run did not send, by what the model cannot take: pictures, "
        "videos, sounds or files"
    )
    lacking: list[Lacking] = Field(description="Required questions that it left open")
    compared: int = Field(description="Those that people finished without seeing its answers")
    needed: int = Field(description="How many compared items a threshold needs at least")
    points: list[FirstPassPoint]
    best: FirstPassPoint | None
    more: int | None = Field(
        description="About how many more items to compare until a threshold may reach the goal. "
        "null when one does, or when people agree too rarely"
    )
    check: Check | None = Field(description="Set while the model has finished items")
    questions: list[QuestionMatch]
    mistakes: list[Mistake]
    examples: list[FirstPassExample] = Field(
        description="Up to 40 items it was right about and 40 it was wrong about, the surest "
        "first. They are spread over all thresholds"
    )
    judged: Judged | None = Field(description="null in a project with things to mark")


class Origin(Out):
    """A model or import whose suggestions can be evaluated."""

    origin: str
    task_count: int = Field(description="Tasks with suggestions of this origin")
    last_at: datetime = Field(description="When the last of them was made")


class OrgStats(Out):
    """An organization at a glance."""

    projects: int
    items: int
    annotations: int = Field(description="Labels on all tasks, also those that were imported")
    members: int = Field(description="People, without the accounts of API keys")
    storage_bytes: int = Field(description="Size of all files, wherever they are stored")
    days: list[DayStats]


# --- Helpers -----------------------------------------------------------------------------


def _state_of(report: Latest, *, sampled: bool) -> dict[str, Any]:
    return {
        "computed_at": report.computed_at,
        "refreshing": report.refreshing,
        "refresh_error": report.error,
        "sampled": sampled,
    }


async def _report(
    db: AsyncSession, project: Project, kind: str, params: dict[str, Any] | None = None
) -> Latest:
    small = await quality.is_small(db, project)
    return await latest(
        db, kind, org_id=project.org_id, project_id=project.id, params=params, at_once=small
    )


def _class_counts(schema: LabelSchema, report: dict[str, Any]) -> list[ClassCount]:
    """Return a row for every class and answer of the schema, also for those never used."""
    counted = {(c["class_id"], c["value"]): c for c in report["counts"]}
    rows: list[ClassCount] = []

    def add(class_id: str, name: str, color: str | None = None, value: str | None = None) -> None:
        found = counted.get((class_id, value), {"count": 0, "task_count": 0})
        given = found | {"class_id": class_id, "name": name, "color": color, "value": value}
        rows.append(ClassCount(**given))

    for mark in (*schema.markable, *schema.relations):
        add(mark.id, mark.name, mark.color)
    for q in schema.questions:
        if q.options:
            for option in q.options:
                add(q.id, f"{q.title}: {option.name}", option.color, option.id)
        elif q.type == "boolean":
            add(q.id, f"{q.title}: Yes", value="true")
            add(q.id, f"{q.title}: No", value="false")
        elif q.type in ("rating", "preference"):
            scale = range(int(q.min or 0), int(q.max or 0) + 1)
            for step in scale if q.type == "rating" else q.comparisons():
                add(q.id, f"{q.title}: {step}", value=str(step))
        else:
            add(q.id, q.title)
    return rows


def _in_words(schema: LabelSchema, classes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Name the rare answers to questions the way people would say them."""
    questions = {q.id: q for q in schema.questions}

    def named(row: dict[str, Any]) -> dict[str, Any]:
        q, rare = questions.get(row["class_id"]), row.get("rare")
        if not (q and rare):
            return row
        words = {k: rare[k] for k in ("usual", "other") if rare[k] is not None}
        return row | {"rare": rare | {k: in_words(q, v) for k, v in words.items()}}

    return [named(row) for row in classes]


async def _users(db: AsyncSession, ids: set[str]) -> dict[str, UserRef]:
    found = await db.scalars(select(User).where(User.id.in_([uuid.UUID(i) for i in ids])))
    return {str(u.id): UserRef.model_validate(u) for u in found}


async def tasks_in_order(db: AsyncSession, ids: list[str]) -> list[TaskRow]:
    """Return tasks as lists show them, in the order of these ids."""
    found = await db.scalars(select(Task).where(Task.id.in_([uuid.UUID(i) for i in ids])))
    tasks = {str(t.id): t for t in found}
    return await task_rows(db, [tasks[i] for i in ids if i in tasks])


def colors_of(schema: LabelSchema) -> Colors:
    """Return the colors that people gave to classes and answers."""
    found: Colors = {(None, m.id): m.color for m in (*schema.classes, *schema.relations)}
    return found | {(q.id, o.id): o.color for q in schema.questions for o in q.options}


async def pictures_of(db: AsyncSession, items: Sequence[Sequence[uuid.UUID]]) -> list[list[Look]]:
    """Return up to five pictures for each group of items."""
    groups = {uuid.uuid4(): ids for ids in items}
    found = await looks(db, groups)
    return [found[key] for key in groups]


async def _mixed_up(
    db: AsyncSession, schema: LabelSchema, report: dict[str, Any]
) -> dict[str, list[MixupOut] | list[UseOut]]:
    """Read what a model mixed up out of the confusion matrices of an evaluation."""
    colors, differ = colors_of(schema), Differ(schema)
    cells = report.get("cells", {})
    counts: Counter[Mixup] = Counter()
    names: dict[tuple[str | None, str], str | None] = {}
    for table in (report, *report["questions"]):
        q = table.get("class_id")  # the matrix of the classes has none
        if q and q not in differ.questions:
            continue  # the schema has changed since
        ids = table.get("confusion_ids", [])
        for i, label in zip(ids, table["confusion_labels"], strict=False):
            is_side = q and differ.questions[q].type == "preference"  # better, whatever how much
            words = differ.names_of(Mixup(q, i, i))[1] if q and not is_side else label
            names[q, i] = None if i == NONE else words
        for truth, row in zip(ids, table["confusion"], strict=False):
            counts.update({Mixup(q, truth, said): n for said, n in zip(ids, row, strict=True) if n})
    counts = Counter({m: n for m, n in counts.items() if OTHERS not in (m.a, m.b)})
    most = [m for m, _ in counts.most_common() if m.a != m.b][:MIXUPS]
    used = [k for k in names if k[1] not in (NONE, OTHERS)]
    happened = {m: _tasks_in(cells, m) for m in most}
    same = [_tasks_in(cells, Mixup(q, i, i))[:5] for q, i in used]
    shown = [happened[m][:5] for m in most[:PICTURED]] + same
    wanted = select(Task.id, Task.item_id).where(Task.id.in_({t for ids in shown for t in ids}))
    item_of = dict((await db.execute(wanted)).all())
    pictures = await pictures_of(db, [[item_of[t] for t in ids if t in item_of] for ids in shown])
    of_mixups, of_uses = pictures[: -len(same) or None], pictures[len(pictures) - len(same) :]
    of_mixups += [[]] * (len(most) - len(of_mixups))
    totals: dict[tuple[str | None, str], list[int]] = defaultdict(lambda: [0, 0])
    for m, n in counts.items():
        totals[m.question_id, m.a][0] += n
        totals[m.question_id, m.b][1] += n
    titles = schema.titles
    return {
        "mixups": [
            MixupOut(
                question_id=m.question_id,
                question=titles.get(m.question_id or ""),
                a=m.a,
                b=m.b,
                a_name=names[m.question_id, m.a],
                b_name=names[m.question_id, m.b],
                a_color=colors.get((m.question_id, m.a)),
                b_color=colors.get((m.question_id, m.b)),
                count=counts[m],
                tasks=len(happened[m]),
                looks=found,
            )
            for m, found in zip(most, of_mixups, strict=True)
        ],
        "uses": [
            UseOut(
                question_id=q,
                id=i,
                name=names[q, i] or i,
                color=colors.get((q, i)),
                a=totals[q, i][0],
                b=totals[q, i][1],
                both=counts[Mixup(q, i, i)],
                looks=found,
            )
            for (q, i), found in zip(used, of_uses, strict=True)
            if any(totals[q, i])
        ],
    }


def _tasks_in(cells: dict[str, list[tuple[str, int]]], m: Mixup) -> list[uuid.UUID]:
    return [uuid.UUID(t) for t, _ in cells.get(cell_key(m.question_id, m.a, m.b), [])]


# --- Routes ------------------------------------------------------------------------------


@router.get("/projects/{project_id}/stats")
async def get_project_stats(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)],
    db: Db,
    since: Since = None,
    until: Until = None,
) -> ProjectStats:
    """Return progress and throughput for a period, and people to who may see their work."""
    project, period = grant.row, Period.of(since, until, grant.user)
    found = (await _report(db, project, "quality")).result or {"people": {}}
    counted = await _report(db, project, "labels")
    labels = counted.result or {"numbers": [], "counted_all": True}
    schema = (await checker_for(db, project)).schema
    comparisons = found.get("comparisons", {})
    by_day = await stats.by_day(db, DailyStat.project_id == project.id, period, DailyStat.user_id)
    progress = (await progress_of(db, [project]))[project.id]
    days = await stats.days(db, DailyStat.project_id == project.id, period)
    finished = await stats.finished_by_day(db, project.id, period.first, grant.user.utc_offset)
    remaining = progress.todo + progress.review
    forecast = Forecast(remaining=remaining, per_day=0, done_on=None)
    if not project.archived_at and work.has_something_to_label(project, schema):
        expected = (await stats.forecasts(db, {project.id: remaining}))[project.id]
        forecast = Forecast(remaining=remaining, **expected._asdict())
    return ProjectStats(
        progress=progress,
        days=[DayStats(**d | {"completed": finished.get(d["day"], 0)}) for d in days],
        people=[
            PersonStats(
                user=UserRef.model_validate(user),
                agreement=found["people"].get(str(user.id)),
                agreement_count=comparisons.get(str(user.id), 0),
                **by_day[user.id],
                **numbers,
            )
            for user, numbers in await stats.people(db, project.id, period)
            if grant.can(P.ANALYTICS_READ)
        ],
        classes=_class_counts(schema, labels) if counted.result else [],
        numbers=labels["numbers"],
        forecast=forecast,
        done_by_day=stats.done_by_day(progress.done, finished, period),
        **_state_of(counted, sampled=not labels["counted_all"]),
    )


@router.get("/projects/{project_id}/stats.csv", response_class=StreamingResponse)
async def download_people_stats(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)],
    db: Db,
    since: Since = None,
    until: Until = None,
) -> StreamingResponse:
    """Download one row per person and day, for payroll and reports."""
    period = Period.of(since, until, grant.user)
    name = f"people-{period.first}-{period.last}.csv"
    record(
        db,
        grant.org_id,
        grant.caller,
        "report.downloaded",
        grant.row,
        since=str(period.first),
        until=str(period.last),
        project=grant.row.name,
    )
    await db.commit()
    return StreamingResponse(
        stats.people_csv(DailyStat.project_id == grant.row.id, period),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{name}"'},
    )


@router.get("/projects/{project_id}/quality")
async def get_quality(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)], db: Db
) -> Quality:
    """Return agreement between people and scores on gold tasks."""
    project = grant.row
    report = await _report(db, project, "quality")
    found = report.result or {}
    schema = (await checker_for(db, project)).schema
    pairs = found.get("pairs", [])
    criteria = copy.deepcopy(found.get("criteria"))
    examples = [e for row in (criteria or {}).get("worst", []) for e in row["examples"]]
    people = {p[side] for p in pairs for side in ("a", "b")}
    people |= {said["user_id"] for e in examples for said in e["said"]}
    users = await _users(db, people)
    for example in examples:
        said = [v | {"user": users[v["user_id"]]} for v in example["said"] if v["user_id"] in users]
        example["said"] = said
    lowest = (
        select(Task)
        .where(
            Task.project_id == project.id,
            Task.agreement < 1,
            Task.gold.is_(None),
            Task.state.in_([TaskState.REVIEW, TaskState.DONE]),
        )
        .order_by(Task.agreement)
        .limit(_LOWEST)
    )
    return Quality(
        agreement=found.get("agreement"),
        agreement_low=found.get("agreement_low"),
        agreement_high=found.get("agreement_high"),
        beyond_chance=found.get("beyond_chance"),
        suggestions=found.get("suggestions"),
        suggested_items=found.get("suggested_items", 0),
        compared_items=found.get("compared", 0),
        measures=found.get("measures", []),
        classes=_in_words(schema, found.get("classes", [])),
        rubrics=found.get("rubrics", []),
        criteria=criteria,
        pairs=[
            PairAgreement(**p | {"a": users[p["a"]], "b": users[p["b"]]})
            for p in pairs
            if p["a"] in users and p["b"] in users
        ],
        lowest=await task_rows(db, (await db.scalars(lowest)).all()),
        gold=[
            GoldResult(user=UserRef.model_validate(user), score=score, task_count=count)
            for user, score, count in await stats.gold_scores(db, project.id)
        ],
        **_state_of(report, sampled=found.get("sampled", 0) < found.get("compared", 0)),
    )


@router.get("/projects/{project_id}/quality/paper.zip", response_class=StreamingResponse)
async def download_agreement(
    grant: Annotated[Grant[Project], allow(Project, P.LABELS_EXPORT)], db: Db
) -> StreamingResponse:
    """Download the agreement between people for a paper, with every answer it was computed from.

    It has every number with its range (agreement.csv), what each person answered, with a number in
    place of their name (ratings.csv), and how each number is computed (README.md).
    """
    project = grant.row
    report = await _report(db, project, "quality")
    found = report.result
    if report.computed_at is None or found is None or "beyond_chance" not in found:
        message = "The agreement is still being counted. Try again in a minute"
        raise Problem(409, "not_ready", message)
    if found["agreement"] is None:
        message = (
            "Nobody labeled the same item as somebody else yet, so there is nothing to compare"
        )
        raise Problem(409, "nothing_to_compare", message)
    record(db, grant.org_id, grant.caller, "agreement.downloaded", project)
    await db.commit()
    return StreamingResponse(
        paper.archive(project.id, project.name, found, report.computed_at),
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="agreement.zip"'},
    )


@router.get("/projects/{project_id}/preferred-models")
async def get_preferred_models(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)],
    db: Db,
    by: Annotated[
        str | None,
        Query(pattern="^(region|metadata:.+)$", description="Count each group, too: by of a split"),
    ] = None,
) -> PreferredModels:
    """Say which model people prefer, and how sure that is.

    It counts comparisons in final labels: of the answers in conversations with models, and of
    responses that name their model. Who still judges answers may not know it.
    """
    if not grant.knows_models:
        raise Problem(403, "forbidden", "Whoever judges the answers may not know the models")
    report = await _report(db, grant.row, preferred.KIND, {"by": by} if by else None)
    found = report.result or {}
    waiting = await preferred.not_final_yet(db, grant.row.id)
    return PreferredModels(
        questions=found.get("questions", []),
        in_review=waiting.get(TaskState.REVIEW, 0),
        to_judge=waiting.get(TaskState.TODO, 0),
        splits=found.get("splits", []),
        **_state_of(report, sampled=found.get("sampled", False)),
    )


@router.post("/projects/{project_id}/quality/recompute", status_code=202)
async def recompute_quality(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Score every finished task again, after the workflow or label schema changed."""
    project = grant.row
    # Whoever asks second gets the job that has not started yet.
    waiting = select(Job).where(
        Job.project_id == project.id,
        Job.kind == "quality.recompute",
        Job.state == JobState.QUEUED,
    )
    job = await db.scalar(waiting.limit(1))
    if job is None:
        job = enqueue(
            db,
            "quality.recompute",
            org_id=grant.org_id,
            project_id=project.id,
            created_by=grant.user.id,
        )
        record(db, grant.org_id, grant.caller, "quality.recomputed", project)
        await db.commit()
    return JobOut.model_validate(job)


@router.get("/projects/{project_id}/evaluations")
async def list_origins(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)], db: Db
) -> list[Origin]:
    """List the models and imports whose suggestions can be compared with final labels."""
    count = func.count(Assignment.task_id.distinct())
    query = (
        select(Assignment.origin, count, func.max(Assignment.created_at))
        .where(
            Assignment.project_id == grant.row.id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin.is_not(None),
            # Neither is a model that said something about all items.
            Assignment.origin.not_in([work.BY_AREA, work.CHECKED, learned.NAME]),
        )
        .group_by(Assignment.origin)
        .order_by(Assignment.origin)
    )
    return [
        Origin(origin=origin, task_count=n, last_at=at) for origin, n, at in await db.execute(query)
    ]


async def _need_origin(db: AsyncSession, project: Project, origin: str) -> None:
    exists = select(Assignment.id).where(
        Assignment.project_id == project.id,
        Assignment.stage == Stage.SUGGEST,
        Assignment.origin == origin,
    )
    if await db.scalar(exists.limit(1)) is None:
        raise Problem(404, "not_found", f"This project has no suggestions from {origin!r}")


async def evaluation_of(
    db: AsyncSession, project: Project, origin: str, iou: float, min_confidence: float
) -> Latest:
    """Return the report on a model at two thresholds."""
    await _need_origin(db, project, origin)
    params = {
        "origin": origin,
        "iou": max(round(iou, 2), 0.01),
        "min_confidence": round(min_confidence, 2),
    }
    return await latest(
        db,
        "evaluation",
        org_id=project.org_id,
        project_id=project.id,
        params=params,
        at_once=await quality.is_small(db, project),
    )


@router.get("/projects/{project_id}/evaluation")
async def evaluate_origin(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)],
    db: Db,
    origin: str,
    iou: Annotated[float, Query(gt=0, le=1, description="1 for exactly the same")] = 0.5,
    min_confidence: Annotated[float, Query(ge=0, le=1)] = 0.0,
) -> Evaluation:
    """Measure a model against the final labels of a project.

    Both thresholds are rounded to two digits.
    """
    report = await evaluation_of(db, grant.row, origin, iou, min_confidence)
    found = report.result or _NO_EVALUATION
    schema = (await checker_for(db, grant.row)).schema
    return Evaluation(
        origin=origin,
        **found
        | await _mixed_up(db, schema, found)
        | {"worst": await tasks_in_order(db, found["worst"])},
        **_state_of(report, sampled=found["task_count"] < found["total_tasks"]),
    )


@router.get("/projects/{project_id}/first-pass")
async def get_first_pass(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)],
    db: Db,
    origin: str,
    goal: Annotated[float, Query(gt=0, lt=1, description="Agreement with people to reach")] = 0.95,
    blind_percent: Annotated[
        int, Query(ge=0, le=100, description="Share of items that people would keep checking")
    ] = 5,
) -> FirstPass:
    """Compare a model with people who did not see its answers, at every threshold."""
    project = grant.row
    await _need_origin(db, project, origin)
    report = await latest(
        db,
        "first_pass",
        org_id=project.org_id,
        project_id=project.id,
        params={"origin": origin},
        at_once=await quality.is_small(db, project),
    )
    found = _NO_FIRST_PASS | (report.result or {})
    points = [
        p | {"open": p["finishes"][0], "finishes": p["finishes"][blind_percent]}
        for p in found["points"]
    ]
    best = firstpass.propose(points, goal)
    examples = {e["task_id"]: e for e in found["examples"]}
    tasks = await tasks_in_order(db, list(examples))
    return FirstPass(
        origin=origin,
        needed=firstpass.NEEDED,
        best=best,
        more=None if best else firstpass.outlook(points, found["compared"], goal),
        **found
        | {
            "points": points,
            "examples": [examples[str(t.id)] | {"task": t} for t in tasks],
        },
        **_state_of(report, sampled=False),
    )


_NO_FIRST_PASS: dict[str, Any] = {
    "suggested": 0,
    "open": 0,
    "in_review": 0,
    "finished": 0,
    "unanswered": 0,
    "left_out": {},
    "judged": None,
    "lacking": [],
    "check": None,
    "compared": 0,
    "points": [],
    "questions": [],
    "mistakes": [],
    "examples": [],
}

_NO_EVALUATION: dict[str, Any] = {
    "task_count": 0,
    "total_tasks": 0,
    "accuracy": None,
    "mean_ap": None,
    "classes": [],
    "questions": [],
    "confusion_labels": [],
    "confusion": [],
    "worst": [],
}


@router.get("/orgs/{org_id}/stats")
async def get_org_stats(
    grant: Annotated[Grant[Organization], allow(Organization, P.ANALYTICS_READ)], db: Db
) -> OrgStats:
    """Return an organization at a glance."""
    org_id = grant.org_id
    live = select(Project.id).where(Project.org_id == org_id, Project.deleted_at.is_(None))
    projects = (await db.scalars(live)).all()
    items = select(func.coalesce(func.sum(Dataset.item_count), 0)).where(
        Dataset.org_id == org_id, Dataset.deleted_at.is_(None)
    )
    members = (
        select(func.count())
        .select_from(Membership)
        .join(User, User.id == Membership.user_id)
        .where(Membership.org_id == org_id, User.is_service.is_(False))
    )
    in_projects = DailyStat.project_id.in_(projects)
    annotations = select(func.coalesce(func.sum(Task.annotation_count), 0)).where(
        Task.project_id.in_(projects)
    )
    last_days = Period.of(None, None, grant.user)
    # The first visit waits for the sum over all files; after that a job refreshes it.
    kept = await latest(db, "organization", org_id=org_id, wait_for_first=True)
    assert kept.result is not None
    return OrgStats(
        projects=len(projects),
        items=await db.scalar(items),
        annotations=await db.scalar(annotations),
        members=await db.scalar(members),
        storage_bytes=kept.result["storage_bytes"],
        days=[DayStats(**d) for d in await stats.days(db, in_projects, last_days)],
    )
