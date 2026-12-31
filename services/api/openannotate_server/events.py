"""What happened: the audit log for people, webhooks for programs."""

import uuid
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.auth import Caller
from openannotate_server.models import AuditEvent, Base, Project, Webhook, WebhookDelivery

EVENTS = {
    "task.submitted": "Somebody submitted labels",
    "task.completed": "A task is done and its labels are final",
    "task.returned": "A reviewer sent work back",
    "task.skipped": "Somebody skipped a task",
    "export.ready": "An export finished",
    "import.finished": "An import finished",
    "model.trained": "A model that learned from the labels of a project is ready",
    "project.completed": "The last open task of a project is done",
}


def record(
    db: AsyncSession,
    org_id: uuid.UUID,
    caller: Caller,
    action: str,
    target: Base | None = None,
    **detail: Any,
) -> None:
    """Add an entry to the audit log, in the transaction of the change it describes."""
    actor = caller.api_key.name if caller.api_key else caller.user.email
    is_project = isinstance(target, Project)
    db.add(
        AuditEvent(
            org_id=org_id,
            project_id=target.id if is_project else getattr(target, "project_id", None),
            actor_id=caller.user.id,
            actor=actor,
            action=action,
            target_type=target.__tablename__ if target is not None else None,
            target_id=getattr(target, "id", None),
            detail=detail,
            ip=caller.ip,
        )
    )


async def emit(
    db: AsyncSession,
    event: str,
    *payloads: dict[str, Any],
    org_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
) -> None:
    """Queue an event, or several of a kind, for every webhook that wants it.

    The deliveries commit with the change itself, so an event is never lost and never sent for
    something that was rolled back.
    """
    if event not in EVENTS:
        raise ValueError(f"unknown event {event!r}")
    hooks = await db.scalars(
        select(Webhook.id).where(
            Webhook.org_id == org_id,
            Webhook.enabled,
            Webhook.events.contains([event]),
            or_(Webhook.project_id.is_(None), Webhook.project_id == project_id),
        )
    )
    db.add_all(
        WebhookDelivery(webhook_id=h, event=event, payload=payload)
        for h in hooks.all()
        for payload in payloads
    )
