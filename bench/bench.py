"""A load test: a million items, ten million labels, and hundreds of people who work at once.

`fill` writes invented work into the empty database that DATABASE_URL names. `run` starts the
server and a worker on it, lets invented annotators and managers use the API as their browsers
do, and checks afterwards that no work was lost or handed out twice. README.md has the results.
"""

import argparse
import asyncio
import contextlib
import json
import multiprocessing
import os
import platform
import random
import statistics
import subprocess
import sys
import tempfile
import time
import uuid
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import asyncpg
import httpx
from openannotate_server.auth import COOKIE
from openannotate_server.models import new_id
from openannotate_server.security import hash_token

LABELS = 14  # boxes per image
CLASSES = ("car", "truck", "bus", "bicycle", "motorcycle", "pedestrian", "traffic_light", "sign")
MANAGERS = 20
PORT = 18080


def fixed(kind: int, n: str | int) -> str:
    """Return an id as SQL. kind tells tables apart, n counts rows and can be an expression."""
    return f"('01900000-0000-7000-a{kind:03x}-' || lpad(to_hex({n}), 12, '0'))::uuid"


ORG, DATASET, SCHEMA, VERSION, PROJECT = (f"01900000-0000-7000-a{kind:03x}-000000000001" for kind in range(5))
USER, ITEM, TASK, WORK, BATCH, OTHER = range(0x10, 0x16)

LABEL_SCHEMA = {
    "classes": [
        {
            "id": name,
            "name": name.replace("_", " ").capitalize(),
            "color": color,
            "kinds": ["bbox"],
            "attributes": [{"id": "occluded", "name": "Occluded", "type": "boolean"}],
        }
        for name, color in zip(
            CLASSES,
            ["#0072B2", "#E69F00", "#009E73", "#CC79A7", "#56B4E9", "#D55E00", "#F0E442", "#999999"],
            strict=True,
        )
    ]
}


# --- Filling the database ----------------------------------------------------------------


async def fill(items: int, people: int) -> None:
    """Write an organization in the middle of a large project: 70% done, 5% in review."""
    address = os.environ["DATABASE_URL"]
    subprocess.run([sys.executable, "-m", "openannotate_server.cli", "migrate"], check=True)
    pool = await asyncpg.create_pool(address, min_size=4, max_size=4, command_timeout=3600)
    if await pool.fetchval("SELECT count(*) FROM organizations"):
        raise SystemExit("This database is in use. Name an empty one in DATABASE_URL.")
    began = time.monotonic()

    async def write(what: str, sql: str, *values: Any, rows: int = 0) -> None:
        """Run a statement, in four parts at once when it is about many rows ($1 to $2)."""
        started = time.monotonic()
        if rows:
            step = max(rows // 40, 1)
            parts = [(n, min(n + step - 1, rows)) for n in range(1, rows + 1, step)]
            gate = asyncio.Semaphore(4)

            async def part(span: tuple[int, int]) -> None:
                async with gate:
                    await pool.execute(sql, *span)

            await asyncio.gather(*map(part, parts))
        else:
            await pool.execute(sql, *values)
        print(f"  {what}: {time.monotonic() - started:.0f} s", flush=True)

    everybody = people + MANAGERS + 1
    await pool.execute("INSERT INTO organizations (id, name, slug) VALUES ($1, 'Load test', 'load')", ORG)
    await pool.execute(
        f"""INSERT INTO users (id, email, name)
        SELECT {fixed(USER, "n")}, 'person' || n || '@example.com', 'Person ' || n
        FROM generate_series(1, $1) n""",
        everybody,
    )
    await pool.execute(
        f"""INSERT INTO memberships (org_id, user_id, role)
        SELECT $1, {fixed(USER, "n")},
            CASE WHEN n <= $2 THEN 'annotator' WHEN n <= $2 + $3 THEN 'manager' ELSE 'owner' END
        FROM generate_series(1, $4) n""",
        ORG, people, MANAGERS, everybody,
    )  # fmt: skip
    await pool.execute(
        """INSERT INTO datasets (id, org_id, name, item_count, modalities)
        VALUES ($1, $2, 'Street cameras', $3, jsonb_build_object('image', $3::int))""",
        DATASET, ORG, items,
    )  # fmt: skip
    await pool.execute(
        "INSERT INTO ontologies (id, org_id, name, latest_version) VALUES ($1, $2, 'Traffic', 1)", SCHEMA, ORG
    )
    await pool.execute(
        "INSERT INTO ontology_versions (id, ontology_id, version, label_schema) VALUES ($1, $2, 1, $3)",
        VERSION, SCHEMA, json.dumps(LABEL_SCHEMA),
    )  # fmt: skip
    await pool.execute(
        """INSERT INTO projects (id, org_id, name, modality, ontology_version_id, workflow)
        VALUES ($1, $2, 'Traffic', 'image', $3, '{"review_percent": 10}')""",
        PROJECT, ORG, VERSION,
    )  # fmt: skip
    await pool.execute(
        f"""INSERT INTO projects (id, org_id, name, modality, ontology_version_id)
        SELECT {fixed(OTHER, "n")}, $1, 'Project ' || n, 'image', $2 FROM generate_series(1, 49) n""",
        ORG, VERSION,
    )  # fmt: skip
    members = (
        f"INSERT INTO project_members (project_id, user_id) SELECT $1, {fixed(USER, 'n')} FROM generate_series(1, $2) n"
    )
    await pool.execute(members, PROJECT, people)
    await pool.execute(
        f"""INSERT INTO batches (id, project_id, name, task_count)
        SELECT {fixed(BATCH, "n")}, $1, 'Batch ' || n, $2 / 20 FROM generate_series(1, 20) n""",
        PROJECT, items,
    )  # fmt: skip
    counted = "INSERT INTO project_datasets (project_id, dataset_id, task_count) VALUES ($1, $2, $3)"
    await pool.execute(counted, PROJECT, DATASET, items)
    await write(
        f"{items:,} items",
        f"""INSERT INTO items (id, org_id, dataset_id, key, modality, media_type, uri, width, height,
            size_bytes, metadata, tags, signals)
        SELECT {fixed(ITEM, "n")}, '{ORG}', '{DATASET}',
            'camera-' || n % 48 || '/' || lpad(n::text, 9, '0') || '.jpg', 'image', 'image/jpeg',
            'upload://load/' || n || '.jpg', 1920, 1080, 400000 + n % 90000,
            jsonb_build_object('camera', n % 48, 'weather', (ARRAY['clear','rain','fog','snow'])[1 + n % 4]),
            CASE WHEN n % 10 = 0 THEN ARRAY['night'] ELSE '{{}}' END,
            jsonb_build_object('brightness', round((random() * 255)::numeric, 1))
        FROM generate_series($1::int, $2::int) n""",
        rows=items,
    )
    state = "CASE WHEN n % 20 < 14 THEN 'done' WHEN n % 20 = 14 THEN 'review' ELSE 'todo' END"
    await write(
        f"{items:,} tasks",
        f"""INSERT INTO tasks (id, project_id, item_id, batch_id, state, open_slots, annotation_count,
            final_assignment_id, completed_at)
        SELECT {fixed(TASK, "n")}, '{PROJECT}', {fixed(ITEM, "n")},
            {fixed(BATCH, f"1 + (n - 1) * 20 / {items}")}, {state},
            CASE WHEN n % 20 < 14 THEN 0 ELSE 1 END, CASE WHEN n % 20 <= 14 THEN {LABELS} ELSE 0 END,
            CASE WHEN n % 20 < 14 THEN {fixed(WORK, "n")} END,
            CASE WHEN n % 20 < 14 THEN now() - interval '1 day' * (n % 90) END
        FROM generate_series($1::int, $2::int) n""".replace("(n - 1) * 20", "(n - 1)::bigint * 20"),
        rows=items,
    )
    await write(
        "the work on them",
        f"""INSERT INTO assignments (id, task_id, project_id, user_id, stage, state, version,
            active_ms, submitted_at)
        SELECT {fixed(WORK, "n")}, {fixed(TASK, "n")}, '{PROJECT}', {fixed(USER, f"1 + n % {people}")},
            'annotate', 'submitted', 3, 12000 + n % 30000, now() - interval '1 day' * (n % 90)
        FROM generate_series($1::int, $2::int) n WHERE n % 20 <= 14""",
        rows=items,
    )
    await write(
        f"{items * 3 // 4 * LABELS:,} labels",
        f"""INSERT INTO annotations (assignment_id, id, project_id, task_id, class_id, kind, data, attributes)
        SELECT {fixed(WORK, "n")}, gen_random_uuid(), '{PROJECT}', {fixed(TASK, "n")},
            (ARRAY{list(CLASSES)})[1 + (n + k) % {len(CLASSES)}], 'bbox',
            jsonb_build_object('x', (n * 7 + k * 131) % 1700, 'y', (n * 3 + k * 71) % 900,
                'w', 40 + (n + k) % 180, 'h', 30 + (n * k) % 140),
            jsonb_build_object('occluded', k % 5 = 0)
        FROM generate_series($1::int, $2::int) n, generate_series(1, {LABELS}) k WHERE n % 20 <= 14""",
        rows=items,
    )
    await write(
        "the history",
        f"""INSERT INTO submissions (id, project_id, task_id, assignment_id, user_id, action, round, active_ms)
        SELECT gen_random_uuid(), '{PROJECT}', {fixed(TASK, "n")}, {fixed(WORK, "n")},
            {fixed(USER, f"1 + n % {people}")}, 'submit', 1, 12000 + n % 30000
        FROM generate_series($1::int, $2::int) n WHERE n % 20 <= 14""",
        rows=items,
    )
    await write(
        "daily numbers",
        f"""INSERT INTO daily_stats (project_id, user_id, day, stage, submitted, annotations, active_ms)
        SELECT project_id, user_id, submitted_at::date, 'annotate', count(*), count(*) * {LABELS},
            sum(active_ms)
        FROM assignments GROUP BY 1, 2, 3""",
    )
    await write("VACUUM ANALYZE", "VACUUM ANALYZE")
    size = await pool.fetchval("SELECT pg_size_pretty(pg_database_size(current_database()))")
    print(f"{size} in {time.monotonic() - began:.0f} s")
    await pool.close()


# --- People ------------------------------------------------------------------------------

Times = dict[str, list[tuple[float, float]]]


class Browser:
    """Requests of one signed-in person: when each began, and how many ms it took."""

    def __init__(self, client: httpx.AsyncClient, token: str, took: Times) -> None:
        self.client, self.took = client, took
        self.cookies = {"Cookie": f"{COOKIE}={token}"}

    async def ask(self, what: str, method: str, path: str, body: Any = None) -> Any:
        """Send a request and return the answer. Anything but success ends the test."""
        began, started = time.time(), time.perf_counter()
        try:
            r = await self.client.request(method, path, json=body, headers=self.cookies)
        except httpx.TransportError as error:
            took = time.perf_counter() - started
            raise RuntimeError(f"{what}: no answer from {method} {path} after {took:.0f} s") from error
        self.took[what].append((began, (time.perf_counter() - started) * 1000))
        if r.status_code >= 300:
            raise RuntimeError(f"{method} {path} answered {r.status_code}: {r.text[:300]}")
        return r.json() if r.content else None


def boxes(count: int) -> list[dict[str, Any]]:
    """Return new labels, as the editor sends them."""
    return [
        {
            "id": str(uuid.uuid4()),
            "class_id": random.choice(CLASSES),
            "kind": "bbox",
            "data": {
                "x": random.randint(0, 1700),
                "y": random.randint(0, 900),
                "w": random.randint(20, 200),
                "h": random.randint(20, 160),
            },
            "attributes": {"occluded": random.random() < 0.2},
        }
        for _ in range(count)
    ]


async def annotate(browser: Browser, until: float, pace: float) -> None:
    """Take an image, draw 14 boxes while the editor saves twice, submit, and take the next one."""
    await asyncio.sleep(random.uniform(0, pace))  # nobody starts at the same moment
    while time.time() < until:
        shown = await browser.ask("next image", "POST", f"/projects/{PROJECT}/next", {})
        if not shown:
            raise RuntimeError("No image is left to label. Fill an empty database with more of them.")
        path, version = f"/tasks/{shown['task']['id']}", shown["work"]["version"]
        for part in (6, 5):
            await asyncio.sleep(random.uniform(0.5, 1.5) * pace / 3)
            change = {"base_version": version, "upserts": boxes(part), "active_ms": 5000}
            saved = await browser.ask("save", "PUT", f"{path}/annotations", change)
            version = saved["version"]
        await asyncio.sleep(random.uniform(0.5, 1.5) * pace / 3)
        last = {"base_version": version, "upserts": boxes(LABELS - 11), "active_ms": 5000}
        await browser.ask("submit", "POST", f"{path}/submit", last)


PAGES: list[tuple[str, str, str, Any]] = [
    ("project list", "GET", f"/orgs/{ORG}/projects", None),
    ("project", "GET", f"/projects/{PROJECT}", None),
    ("tasks in review", "POST", f"/projects/{PROJECT}/tasks/query", {"filter": {"states": ["review"]}}),
    ("tasks with a class", "POST", f"/projects/{PROJECT}/tasks/query", {"filter": {"class_id": "bus"}}),
    ("numbers", "GET", f"/projects/{PROJECT}/stats", None),
    ("items, newest", "POST", f"/datasets/{DATASET}/items/query", {}),
    ("items by metadata", "POST", f"/datasets/{DATASET}/items/query", {"filter": {"metadata": {"camera": 7}}}),
    ("items by name", "POST", f"/datasets/{DATASET}/items/query", {"filter": {"q": "000123"}}),
]  # fmt: skip


async def manage(browser: Browser, until: float) -> None:
    """Look at one page after the other, as somebody who keeps an eye on the work."""
    while time.time() < until:
        for what, method, path, body in random.sample(PAGES, len(PAGES)):
            await asyncio.sleep(random.uniform(0.5, 3))
            await browser.ask(f"page: {what}", method, path, body)


def crowd(annotators: list[str], managers: list[str], until: float, pace: float) -> Times:
    """Let people work at the same time, in this process."""
    took: Times = defaultdict(list)

    async def everybody() -> None:
        limits = httpx.Limits(max_connections=len(annotators) + len(managers))
        base = f"http://127.0.0.1:{PORT}/api/v1"
        async with httpx.AsyncClient(base_url=base, limits=limits, timeout=60) as client:
            await asyncio.gather(
                *(annotate(Browser(client, t, took), until, pace) for t in annotators),
                *(manage(Browser(client, t, took), until) for t in managers),
            )

    asyncio.run(everybody())
    return dict(took)


# --- Running -----------------------------------------------------------------------------


def usage(pid: int) -> tuple[float, float]:
    """Return the processor seconds and the memory in MB of a process and those it started."""
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,rss=,time="], capture_output=True, text=True).stdout
    rows = {int(p): (int(parent), int(rss), t) for p, parent, rss, t in map(str.split, out.splitlines())}
    family = {pid}
    while more := {p for p, (parent, *_) in rows.items() if parent in family} - family:
        family |= more
    seconds = 0.0
    for p in family & rows.keys():
        *hours, last = rows[p][2].replace("-", ":").split(":")
        seconds += float(last) + sum(int(n) * 60 ** (i + 1) for i, n in enumerate(reversed(hours)))
    return seconds, sum(rows[p][1] for p in family & rows.keys()) / 1024


def table(took: dict[str, list[float]], seconds: float) -> str:
    """Return how often each request was made and how long it took, as Markdown."""
    lines = [
        "| Request | per second | half within | 95% within | 99% within |",
        "|---|---:|---:|---:|---:|",
    ]
    for what, ms in took.items():
        if not ms:  # nobody asked for it in the time that counts
            continue
        cuts = statistics.quantiles(ms, n=100) if len(ms) > 1 else ms * 99
        lines.append(
            f"| {what} | {len(ms) / seconds:.1f} | " + " | ".join(f"{cuts[p]:.0f} ms" for p in (49, 94, 98)) + " |"
        )
    return "\n".join(lines)


class Trial:
    """The server under test, a worker, and the people who are signed in."""

    def __init__(self, processes: int, clients: int) -> None:
        self.processes, self.clients = processes, clients
        self.tokens: dict[str, list[str]] = {}

    async def start(self) -> None:
        """Sign everybody in and start the server."""
        with contextlib.suppress(httpx.TransportError):
            httpx.get(f"http://127.0.0.1:{PORT}/readyz")
            raise SystemExit(f"Another server answers on port {PORT}. Stop it first.")
        self.db = await asyncpg.connect(os.environ["DATABASE_URL"])
        env = os.environ | {
            "OA_INLINE_WORKER": "false",
            "OA_SECRET_KEY": "load-test",
            "OA_PORT": str(PORT),
        }
        self.files = tempfile.TemporaryDirectory(prefix="oa-bench-")
        env["OA_DATA_DIR"] = self.files.name
        command = [sys.executable, "-m", "openannotate_server.cli"]
        quiet = {"env": env, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
        self.web = subprocess.Popen([*command, "up", "--workers", str(self.processes)], **quiet)
        self.worker = subprocess.Popen([*command, "worker"], **quiet)
        for role in ("annotator", "manager"):
            people = await self.db.fetch("SELECT user_id FROM memberships WHERE role = $1 ORDER BY user_id", role)
            self.tokens[role] = [uuid.uuid4().hex for _ in people]
            await self.db.executemany(
                """INSERT INTO sessions (id, user_id, token_hash, expires_at)
                VALUES ($1, $2, $3, now() + interval '1 day')""",
                [(new_id(), p["user_id"], hash_token(t)) for p, t in zip(people, self.tokens[role], strict=True)],
            )
        for _ in range(120):
            try:
                if httpx.get(f"http://127.0.0.1:{PORT}/readyz").status_code == 200:
                    return
            except httpx.TransportError:
                pass
            await asyncio.sleep(0.5)
        await self.stop()
        raise SystemExit("The server did not start")

    async def work(self, people: int, managers: int, seconds: float, pace: float) -> dict[str, Any]:
        """Let people work, measure once everybody has begun, and check that nothing went missing."""
        annotators, bosses = self.tokens["annotator"][:people], self.tokens["manager"][:managers]
        before = usage(self.web.pid)[0]
        opened = time.time()
        start = opened + 5 + pace  # processes take a moment to start, people begin one by one
        end = start + seconds
        loop = asyncio.get_running_loop()
        with ProcessPoolExecutor(self.clients, multiprocessing.get_context("spawn")) as pool:
            parts = await asyncio.gather(*(
                loop.run_in_executor(pool, crowd, annotators[i :: self.clients], bosses[i :: self.clients], end, pace)
                for i in range(self.clients)
            ))  # fmt: skip
        processor, memory = usage(self.web.pid)
        submitted = sum(len(part["submit"]) for part in parts)
        measured: dict[str, list[float]] = defaultdict(list)
        for part in parts:
            for what, times in part.items():
                measured[what] += [ms for began, ms in times if start <= began < end]
        return {
            "people": people,
            "managers": managers,
            "seconds_per_image": pace,
            "images_per_second": round(len(measured["submit"]) / seconds, 1),
            "requests_per_second": round(sum(map(len, measured.values())) / seconds),
            "web_processor_ms_per_image": round((processor - before) * 1000 / max(submitted, 1), 1),
            "web_memory_mb": round(memory),
            "submitted": submitted,
            "wrong": await self._what_is_wrong(datetime.fromtimestamp(opened, UTC), submitted),
            "table": table(measured, seconds),
        }

    async def _what_is_wrong(self, began: datetime, submitted: int) -> list[str]:
        """Compare what people were told with what the database holds."""
        done = await self.db.fetchrow(
            """SELECT count(DISTINCT a.id) AS submitted, count(DISTINCT a.task_id) AS tasks, count(n.id) AS labels
            FROM assignments a LEFT JOIN annotations n ON n.assignment_id = a.id
            WHERE a.submitted_at >= $1""",
            began,
        )
        oversold = await self.db.fetchval(
            """SELECT count(*) FROM tasks t WHERE t.updated_at >= $1 AND t.state = 'todo' AND t.open_slots <>
            t.labels_wanted - (SELECT count(*) FROM assignments a WHERE a.task_id = t.id
                AND a.stage = 'annotate' AND a.state IN ('assigned', 'active', 'submitted', 'returned'))""",
            began,
        )
        told = {"submitted": submitted, "tasks": submitted, "labels": submitted * LABELS}
        wrong = [f"{told[k]} {k} were confirmed, the database has {done[k]}" for k in told if told[k] != done[k]]
        return wrong + ([f"{oversold} tasks can be taken by too many or too few people"] if oversold else [])

    async def export(self) -> dict[str, Any]:
        """Export one of the 20 batches as COCO."""
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{PORT}/api/v1", timeout=60) as client:
            boss = Browser(client, self.tokens["manager"][0], defaultdict(list))
            batch = await self.db.fetchval("SELECT id FROM batches WHERE name = 'Batch 1'")
            order = {"name": "Load test", "format": "coco", "options": {"batch_ids": [str(batch)]}}
            started = time.monotonic()
            made = await boss.ask("export", "POST", f"/projects/{PROJECT}/exports", order)
            while made["job"]["finished_at"] is None:
                await asyncio.sleep(0.5)
                made = await boss.ask("export", "GET", f"/exports/{made['id']}")
            return {
                "seconds": round(time.monotonic() - started, 1),
                "labels": made["annotation_count"],
                "images": made["task_count"],
                "error": made["job"]["error"],
            }

    async def stop(self) -> None:
        """End the server and its worker."""
        for process in (self.web, self.worker):
            process.terminate()
        for process in (self.web, self.worker):
            process.wait()
        self.files.cleanup()
        await self.db.close()


async def run(people: int, processes: int, clients: int, seconds: float) -> dict[str, Any]:
    """Measure a normal day, then how much fits, then an export."""
    trial = Trial(processes, clients)
    await trial.start()
    try:
        size = await trial.db.fetchrow(
            """SELECT pg_size_pretty(pg_database_size(current_database())) AS size,
            (SELECT reltuples::bigint FROM pg_class WHERE relname = 'items') AS items,
            (SELECT reltuples::bigint FROM pg_class WHERE relname = 'annotations') AS labels,
            current_setting('server_version') AS postgres"""
        )
        machine = f"{platform.system()} {platform.machine()}, {os.cpu_count()} processors"
        found = {
            "machine": machine,
            "load_before": os.getloadavg()[0],
            "web_processes": processes,
            **size,
        }
        print(json.dumps(found), flush=True)
        for name, crowd_size, bosses, pace in (("day", people, 5, 20.0), ("limit", 64, 0, 0.0)):
            found[name] = await trial.work(crowd_size, bosses, seconds, pace)
            shown = {k: v for k, v in found[name].items() if k != "table"}
            print(f"\n{name}: {json.dumps(shown)}\n{found[name]['table']}", flush=True)
        found["export"] = await trial.export()
        print(f"\nexport: {json.dumps(found['export'])}", flush=True)
        return found
    finally:
        await trial.stop()


def main() -> None:
    """Read the command line."""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    filling = commands.add_parser("fill", help="write invented work into an empty database")
    filling.add_argument("--items", type=int, default=1_000_000)
    filling.add_argument("--people", type=int, default=500)
    running = commands.add_parser("run", help="let people work and measure")
    running.add_argument("--people", type=int, default=500)
    running.add_argument("--processes", type=int, default=4, help="web processes of the server")
    running.add_argument("--clients", type=int, default=4, help="processes that play the people")
    running.add_argument("--seconds", type=float, default=60, help="measured in each of two parts")
    running.add_argument("--json", type=Path, help="also write the results to this file")
    args = parser.parse_args()
    if not os.environ.get("DATABASE_URL"):
        raise SystemExit("Set DATABASE_URL to the database to use.")
    if args.command == "fill":
        asyncio.run(fill(args.items, args.people))
        return
    found = asyncio.run(run(args.people, args.processes, args.clients, args.seconds))
    if args.json:
        args.json.write_text(json.dumps(found, indent=2) + "\n")
    if any(found[part]["wrong"] for part in ("day", "limit")):
        raise SystemExit("Work was lost or handed out twice, see above.")


if __name__ == "__main__":
    main()
