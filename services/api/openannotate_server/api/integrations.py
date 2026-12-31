"""Background jobs and webhooks."""

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from pydantic import Field, HttpUrl, field_validator
from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import net
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.auth import Me_
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import EVENTS, record
from openannotate_server.models import (
    DeliveryState,
    Job,
    JobState,
    Organization,
    Project,
    ProjectMember,
    Webhook,
    WebhookDelivery,
)
from openannotate_server.pages import Page, Paging, page_of
from openannotate_server.queue import has_no_worker
from openannotate_server.schemas import In, JobOut, Out
from openannotate_server.security import encrypt, new_token
from openannotate_server.webhooks import TEST_EVENT

router = APIRouter(tags=["integrations"])
Db = Annotated[AsyncSession, Depends(get_db)]


class WebhookIn(In):
    """Where to send events."""

    url: HttpUrl
    events: list[str] = Field(min_length=1)
    project_id: uuid.UUID | None = Field(None, description="Only events of this project")
    enabled: bool = True

    @field_validator("events")
    @classmethod
    def _events_exist(cls, events: list[str]) -> list[str]:
        if unknown := sorted(set(events) - set(EVENTS)):
            raise ValueError(f"unknown event {unknown[0]!r}. Choose from {', '.join(EVENTS)}")
        return sorted(set(events))


class WebhookOut(Out):
    """A webhook. secret signs every delivery and is returned only when it is created."""

    id: uuid.UUID
    url: str
    events: list[str]
    project_id: uuid.UUID | None
    enabled: bool
    last_status: int | None = Field(
        None, description="Status of the last delivery that ended, null when nothing answered"
    )
    last_delivery_at: datetime | None = None
    created_at: datetime
    secret: str | None = None


class DeliveryOut(Out):
    """An event for a webhook. While queued, it is tried again at next_at."""

    id: uuid.UUID
    event: str
    state: DeliveryState
    attempts: int
    status_code: int | None
    error: str | None
    payload: dict[str, Any]
    created_at: datetime
    attempted_at: datetime | None
    next_at: datetime


class EventType(Out):
    """Something webhooks can report."""

    name: str
    description: str


_ACTIVE = [JobState.QUEUED, JobState.RUNNING]


class JobPage(Page[JobOut]):
    """Background jobs, and whether somebody does them."""

    no_worker: bool = Field(
        False,
        description="Work waits and no worker of this server does it. Only told with active=true",
    )


def _may_see(grant: Grant[Job]) -> None:
    if not grant.can(P.DATA_READ) and grant.row.created_by != grant.user.id:
        raise Problem(404, "not_found", "Job not found")


@router.get("/orgs/{org_id}/jobs")
async def list_jobs(
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)],
    page: Paging,
    db: Db,
    project_id: uuid.UUID | None = None,
    active: bool = False,
) -> JobPage:
    """List the background jobs people started, newest first.

    Without the data.read permission, only the caller's own. Upkeep that nobody asked for, such
    as measuring each new file, is left out.
    """
    query = select(Job).where(Job.org_id == grant.row.id, Job.created_by.is_not(None))
    if not grant.can(P.DATA_READ):
        query = query.where(Job.created_by == grant.user.id)
    if not grant.can(P.PROJECTS_ALL):
        mine = select(ProjectMember.project_id).where(ProjectMember.user_id == grant.user.id)
        query = query.where(or_(Job.project_id.is_(None), Job.project_id.in_(mine)))
    if project_id:
        query = query.where(Job.project_id == project_id)
    if active:
        query = query.where(Job.state.in_(_ACTIVE))
    jobs, following = await page_of(db, query, Job.id, page, newest_first=True)
    return JobPage(
        items=[JobOut.model_validate(j) for j in jobs],
        next=following,
        no_worker=active and await has_no_worker(db),
    )


@router.get("/jobs/{job_id}")
async def get_job(grant: Annotated[Grant[Job], allow(Job, P.MEMBER)]) -> JobOut:
    """Return a background job."""
    _may_see(grant)
    return JobOut.model_validate(grant.row)


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(grant: Annotated[Grant[Job], allow(Job, P.MEMBER)], db: Db) -> JobOut:
    """Stop a background job at its next step. A finished job stays as it is.

    Anybody may stop what they started; stopping the work of others needs data.write.
    """
    _may_see(grant)
    job = grant.row
    if not grant.can(P.DATA_WRITE) and job.created_by != grant.user.id:
        raise Problem(403, "forbidden", "This needs the data.write permission")
    stopped = await db.execute(
        update(Job)
        .where(Job.id == job.id, Job.state.in_(_ACTIVE))
        .values(state=JobState.CANCELLED, locked_until=None, finished_at=func.now())
        .execution_options(synchronize_session=False)
    )
    if stopped.rowcount:
        record(db, grant.org_id, grant.caller, "job.cancelled", job, kind=job.kind)
    await db.commit()
    await db.refresh(job)
    return JobOut.model_validate(job)


# --- Webhooks ----------------------------------------------------------------------------


async def _check_webhook(db: AsyncSession, org_id: uuid.UUID, body: WebhookIn) -> None:
    """Refuse a project of somebody else, and addresses that would never work."""
    if body.project_id:
        project = await db.get(Project, body.project_id)
        if project is None or project.org_id != org_id or project.deleted_at:
            raise Problem(404, "not_found", "Project not found")
    await net.refuse_blocked(str(body.url))


async def _webhooks(db: AsyncSession, *conditions: Any) -> list[WebhookOut]:
    last = (
        select(WebhookDelivery.status_code, WebhookDelivery.attempted_at)
        .where(
            WebhookDelivery.webhook_id == Webhook.id,
            # One that is on its way has neither yet.
            or_(WebhookDelivery.status_code.is_not(None), WebhookDelivery.error.is_not(None)),
        )
        .order_by(WebhookDelivery.id.desc())
        .limit(1)
        .lateral()
    )
    rows = await db.execute(
        select(Webhook, last.c.status_code, last.c.attempted_at)
        .outerjoin(last, last.c.attempted_at.is_not(None))
        .outerjoin(Project, Project.id == Webhook.project_id)
        .where(Project.deleted_at.is_(None), *conditions)
        .order_by(Webhook.id)
    )
    return [
        WebhookOut(
            id=hook.id,
            url=hook.url,
            events=hook.events,
            project_id=hook.project_id,
            enabled=hook.enabled,
            created_at=hook.created_at,
            last_status=status,
            last_delivery_at=attempted_at,
        )
        for hook, status, attempted_at in rows
    ]


@router.get("/webhook-events")
async def list_event_types(caller: Me_) -> list[EventType]:
    """List the events webhooks can report."""
    return [EventType(name=name, description=text) for name, text in EVENTS.items()]


@router.get("/orgs/{org_id}/webhooks")
async def list_webhooks(
    grant: Annotated[Grant[Organization], allow(Organization, P.INTEGRATIONS_MANAGE)], db: Db
) -> list[WebhookOut]:
    """List webhooks."""
    return await _webhooks(db, Webhook.org_id == grant.row.id)


@router.post("/orgs/{org_id}/webhooks", status_code=201)
async def create_webhook(
    body: WebhookIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> WebhookOut:
    """Create a webhook. Keep the secret of the answer: it is not shown again."""
    await _check_webhook(db, grant.org_id, body)
    secret = new_token("whsec_")
    hook = Webhook(
        org_id=grant.org_id,
        secret=encrypt(secret),
        url=str(body.url),
        events=body.events,
        project_id=body.project_id,
        enabled=body.enabled,
    )
    db.add(hook)
    await db.flush()
    record(db, grant.org_id, grant.caller, "webhook.created", hook, url=hook.url)
    await db.commit()
    [made] = await _webhooks(db, Webhook.id == hook.id)
    return made.model_copy(update={"secret": secret})


@router.put("/webhooks/{webhook_id}")
async def update_webhook(
    body: WebhookIn, grant: Annotated[Grant[Webhook], allow(Webhook, P.INTEGRATIONS_MANAGE)], db: Db
) -> WebhookOut:
    """Change a webhook. While it is off, new events are not kept and retries wait."""
    await _check_webhook(db, grant.org_id, body)
    hook = grant.row
    hook.url, hook.events = str(body.url), body.events
    hook.project_id, hook.enabled = body.project_id, body.enabled
    record(db, grant.org_id, grant.caller, "webhook.updated", hook, url=hook.url)
    await db.commit()
    [changed] = await _webhooks(db, Webhook.id == hook.id)
    return changed


@router.delete("/webhooks/{webhook_id}", status_code=204)
async def delete_webhook(
    grant: Annotated[Grant[Webhook], allow(Webhook, P.INTEGRATIONS_MANAGE)], db: Db
) -> None:
    """Delete a webhook and its deliveries."""
    record(db, grant.org_id, grant.caller, "webhook.deleted", grant.row, url=grant.row.url)
    await db.delete(grant.row)
    await db.commit()


def _need_enabled(hook: Webhook) -> None:
    if not hook.enabled:
        raise Problem(409, "webhook_off", "This webhook is off. Turn it on first")


@router.post("/webhooks/{webhook_id}/test", status_code=202)
async def test_webhook(
    grant: Annotated[Grant[Webhook], allow(Webhook, P.INTEGRATIONS_MANAGE)], db: Db
) -> DeliveryOut:
    """Send a test event. It appears in the deliveries, with the answer, within seconds."""
    _need_enabled(grant.row)
    delivery = WebhookDelivery(
        webhook_id=grant.row.id,
        event=TEST_EVENT,
        payload={"message": "This is a test", "sent_by": grant.user.name},
    )
    db.add(delivery)
    await db.commit()
    return DeliveryOut.model_validate(delivery)


@router.get("/webhooks/{webhook_id}/deliveries")
async def list_deliveries(
    grant: Annotated[Grant[Webhook], allow(Webhook, P.INTEGRATIONS_MANAGE)], page: Paging, db: Db
) -> Page[DeliveryOut]:
    """List the deliveries of the last 30 days, newest first."""
    query = select(WebhookDelivery).where(WebhookDelivery.webhook_id == grant.row.id)
    found, following = await page_of(db, query, WebhookDelivery.id, page, newest_first=True)
    return Page(items=[DeliveryOut.model_validate(d) for d in found], next=following)


@router.post("/webhooks/{webhook_id}/deliveries/{delivery_id}/retry", status_code=202)
async def retry_delivery(
    delivery_id: uuid.UUID,
    grant: Annotated[Grant[Webhook], allow(Webhook, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> DeliveryOut:
    """Send a delivery again now, whether it failed or arrived, with a new day of retries."""
    delivery = await db.get(WebhookDelivery, delivery_id, with_for_update=True)
    if delivery is None or delivery.webhook_id != grant.row.id:
        raise Problem(404, "not_found", "Delivery not found")
    _need_enabled(grant.row)
    delivery.state, delivery.attempts = DeliveryState.QUEUED, 0
    delivery.next_at = func.now()
    delivery.status_code = delivery.error = None
    await db.commit()
    return DeliveryOut.model_validate(delivery)
