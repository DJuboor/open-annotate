"""Delivers events to the addresses people registered.

events.emit writes a delivery in the transaction of the change it reports. Every worker sends
what is due, with a signature over the time and the exact bytes of the body. A receiver checks
it like this:

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            sent = dict(p.split("=", 1) for p in self.headers["OpenAnnotate-Signature"].split(","))
            signed = hmac.new(SECRET.encode(), sent["t"].encode() + b"." + body, "sha256")
            fresh = abs(time.time() - int(sent["t"])) < 300
            genuine = fresh and hmac.compare_digest(signed.hexdigest(), sent["v1"])
            self.send_response(204 if genuine else 401)
            self.end_headers()
            if genuine:
                handle(json.loads(body))

The body is {"id", "event", "created_at", "payload"}. Any status from 200 to 299 means it
arrived. Everything else, and no answer within 15 seconds, is tried again for about a day.

An event can arrive twice, when a worker stops between sending it and noting that it did, and
events can overtake each other. Receivers should ignore an id they have seen.
"""

import asyncio
import json
import time
import uuid
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import httpx
import uuid_utils
from cryptography.fernet import InvalidToken
from sqlalchemy import Row, bindparam, delete, select, text, update

from openannotate_server import net
from openannotate_server.db import AsyncSession, session
from openannotate_server.models import DeliveryState, WebhookDelivery
from openannotate_server.queue import periodic
from openannotate_server.security import decrypt, sign_webhook

TEST_EVENT = "webhook.test"
# How long to wait after each failed attempt: about 23 hours in all.
DELAYS = [
    timedelta(seconds=10),
    timedelta(minutes=1),
    timedelta(minutes=5),
    timedelta(minutes=15),
    timedelta(hours=1),
    timedelta(hours=2),
    timedelta(hours=4),
    timedelta(hours=8),
    timedelta(hours=8),
]
KEEP = timedelta(days=30)

_ANSWER_SECONDS = 15
# A claimed delivery becomes due again after this time, in case its worker stopped.
_LEASE = timedelta(minutes=1)
# One receiver gets a small share of what a worker sends at once, so a slow one delays only itself.
_TOGETHER = 100
_PER_WEBHOOK = 5
_DELETE_TOGETHER = 5000


@dataclass(frozen=True)
class _Attempt:
    """How sending a delivery went. error is None when it arrived."""

    delivery_id: uuid.UUID
    number: int
    status_code: int | None
    error: str | None


async def _claim(db: AsyncSession, most: int, busy: Sequence[uuid.UUID]) -> Sequence[Row]:
    """Take due deliveries, a few from each webhook that is not busy."""
    found = await db.execute(
        text("""
            UPDATE webhook_deliveries d
            SET attempts = d.attempts + 1, attempted_at = now(), next_at = now() + :lease
            FROM webhooks h
            WHERE h.id = d.webhook_id AND d.id IN (
                SELECT due.id FROM webhooks w CROSS JOIN LATERAL (
                    SELECT id FROM webhook_deliveries
                    WHERE webhook_id = w.id AND state = 'queued' AND next_at <= now()
                    ORDER BY next_at LIMIT :each FOR UPDATE SKIP LOCKED
                ) due
                WHERE w.enabled AND w.id <> ALL(:busy)
                LIMIT :most
            )
            RETURNING d.id, d.webhook_id, d.event, d.payload, d.created_at, d.attempts,
                h.url, h.secret
        """),
        {"lease": _LEASE, "each": _PER_WEBHOOK, "busy": list(busy), "most": most},
    )
    return found.all()


async def _send(client: httpx.AsyncClient, delivery: Row) -> _Attempt:
    """Send one delivery. Whatever goes wrong becomes part of the result."""
    body = json.dumps(
        {
            "id": str(delivery.id),
            "event": delivery.event,
            "created_at": delivery.created_at.isoformat(),
            "payload": delivery.payload,
        }
    ).encode()
    status = None
    try:
        signature = sign_webhook(decrypt(delivery.secret), int(time.time()), body)
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "OpenAnnotate",
            "OpenAnnotate-Signature": signature,
        }
        async with (
            asyncio.timeout(_ANSWER_SECONDS),  # also stops an answer that trickles in forever
            client.stream("POST", delivery.url, content=body, headers=headers) as response,
        ):
            status = response.status_code
        error = _refusal(status)
    except InvalidToken:
        error = "The secret cannot be read, because OA_SECRET_KEY changed. Create the webhook again"
    except Exception as exc:
        error = net.explain(exc)
    return _Attempt(delivery.id, delivery.attempts, status, error)


def _refusal(status: int) -> str | None:
    """Return what an HTTP status means for a delivery, or None when it arrived."""
    if 200 <= status < 300:
        return None
    if 300 <= status < 400:
        return f"It answered with a redirect ({status}). Use the address it points to"
    return f"It answered with status {status}"


async def _note(db: AsyncSession, attempts: Sequence[_Attempt]) -> None:
    """Write down how deliveries went, and when to try the others again."""
    now = datetime.now(UTC)
    rows = []
    for a in attempts:
        state = DeliveryState.QUEUED if a.error else DeliveryState.DELIVERED
        if a.error and a.number > len(DELAYS):
            state = DeliveryState.FAILED
        wait = DELAYS[a.number - 1] if state == DeliveryState.QUEUED else timedelta()
        rows.append(
            {
                "delivery": a.delivery_id,
                "number": a.number,
                "new_state": state,
                "status": a.status_code,
                "problem": a.error,
                "next": now + wait,
            }
        )
    table = WebhookDelivery.__table__
    # When somebody pressed retry in the meantime, attempts differs and theirs counts.
    statement = (
        update(table)
        .where(table.c.id == bindparam("delivery"), table.c.attempts == bindparam("number"))
        .values(
            state=bindparam("new_state"),
            status_code=bindparam("status"),
            error=bindparam("problem"),
            next_at=bindparam("next"),
        )
    )
    await (await db.connection()).execute(statement, rows)


@periodic(timedelta(seconds=1))
async def deliver() -> None:
    """Send everything that is due. Returns when nothing is due and every answer is in."""
    sending: dict[asyncio.Task[_Attempt], uuid.UUID] = {}
    done: set[asyncio.Task[_Attempt]] = set()
    async with net.client(seconds=_ANSWER_SECONDS) as client:
        try:
            while True:
                per_webhook = Counter(sending.values())
                busy = [w for w, n in per_webhook.items() if n >= _PER_WEBHOOK]
                room = _TOGETHER - len(sending)
                async with session() as db:
                    if done:
                        await _note(db, [task.result() for task in done])
                    claimed = await _claim(db, room, busy) if room else []
                    await db.commit()
                for delivery in claimed:
                    task = asyncio.create_task(_send(client, delivery))
                    sending[task] = delivery.webhook_id
                if not sending:
                    return
                # The timeout lets new deliveries start while a slow receiver is still thinking.
                done, _ = await asyncio.wait(
                    sending, timeout=1, return_when=asyncio.FIRST_COMPLETED
                )
                for task in done:
                    del sending[task]
        finally:
            for task in sending:
                task.cancel()


@periodic(timedelta(hours=1))
async def remove_old_deliveries() -> None:
    """Forget deliveries after a month."""
    # Ids are ordered by time, so the primary key finds old rows without another index.
    month_ago = int((datetime.now(UTC) - KEEP).timestamp() * 1e9)
    before = uuid.UUID(bytes=uuid_utils.uuid7(nanoseconds=month_ago).bytes)
    old = select(WebhookDelivery.id).where(WebhookDelivery.id < before).limit(_DELETE_TOGETHER)
    removed = _DELETE_TOGETHER
    while removed == _DELETE_TOGETHER:
        async with session() as db:
            removed = (
                await db.execute(delete(WebhookDelivery).where(WebhookDelivery.id.in_(old)))
            ).rowcount
            await db.commit()
