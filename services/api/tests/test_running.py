"""Starting and stopping the server the way containers do."""

import asyncio
import logging
import os
import signal
import socket
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

import asyncpg
import httpx
import psutil
import pytest
from sqlalchemy import func, update
from sqlalchemy.exc import TimeoutError as NoneFree
from sqlalchemy.ext.asyncio import create_async_engine

from openannotate_server import app, cli, db, errors, queue
from openannotate_server.config import reload
from openannotate_server.db import database_url, session
from openannotate_server.models import Job, JobState


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _logged(path: str) -> str:
    """Return what the log of requests says about a request, once the app was built."""
    app.create_app()
    record = logging.LogRecord(
        "uvicorn.access",
        logging.INFO,
        __file__,
        1,
        '%s - "%s %s HTTP/%s" %d',
        ("10.0.0.1:5000", "GET", path, "1.1", 200),
        None,
    )
    assert logging.getLogger("uvicorn.access").filter(record)
    return record.getMessage()


@asynccontextmanager
async def _server(*args: str, **env: str) -> AsyncIterator[asyncio.subprocess.Process]:
    """Run openannotate-server as its own process and make sure that it ends."""
    # Tests that a script starts in the background ignore Ctrl+C, and so would the server.
    before = signal.signal(signal.SIGINT, signal.default_int_handler)
    process = await asyncio.create_subprocess_exec(
        *(sys.executable, "-m", "openannotate_server.cli", *args),
        env=os.environ | env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    signal.signal(signal.SIGINT, before)
    try:
        yield process
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


@pytest.fixture
async def empty_database(database: str) -> AsyncIterator[str]:
    """A database without tables, as on the first start."""
    name = f"oa_test_start_{os.getpid()}"
    connection = await asyncpg.connect(database)
    await connection.execute(f'CREATE DATABASE "{name}"')
    head, _, query = database.partition("?")
    yield f"{head.rsplit('/', 1)[0]}/{name}" + (f"?{query}" if query else "")
    await connection.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
    await connection.close()


async def test_a_web_process_does_not_load_what_only_some_jobs_need():
    """Given a server, when it starts, then the 130 MB with all medical terms and the library that
    runs models are not in the memory of every process."""
    look = (
        "import sys; from openannotate_server.app import create_app; create_app(); "
        "print([m for m in ('pydicom.sr', 'onnxruntime') if m in sys.modules])"
    )
    process = await asyncio.create_subprocess_exec(
        *(sys.executable, "-W", "ignore", "-c", look), stdout=asyncio.subprocess.PIPE
    )
    assert (await process.communicate())[0].decode().strip() == "[]"


async def test_the_web_interface_may_only_run_code_of_this_server(tmp_path, monkeypatch):
    """Given a built web interface, every address of a page gets it, with a policy; files do not."""
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("<!doctype html>")
    (tmp_path / "assets" / "main-1a2b.js").write_text("start()")
    monkeypatch.setattr(app, "WEB", tmp_path)
    transport = httpx.ASGITransport(app.create_app())
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        page = await client.get("/projects/some-project")
        script = await client.get("/assets/main-1a2b.js")
        gone = await client.get("/assets/main-older.js")
    assert page.text == "<!doctype html>"
    assert "script-src 'self'" in page.headers["Content-Security-Policy"]
    assert page.headers["Cache-Control"] == "no-cache", "a new version is seen at once"
    assert "immutable" in script.headers["Cache-Control"]
    assert script.headers["X-Content-Type-Options"] == "nosniff"
    assert gone.status_code == 404, "a page in place of a script would break in a confusing way"


@pytest.mark.parametrize(
    ("path", "logged"),
    [
        ("/invite/SECRET", "/invite/…"),
        ("/reset/a1.99.SECRET", "/reset/…"),
        ("/email/a1.99.SECRET.YQ", "/email/…"),
        ("/api/v1/invitations/SECRET/accept", "/api/v1/invitations/…/accept"),
        ("/api/v1/auth/reset/a1.99.SECRET", "/api/v1/auth/reset/…"),
        ("/api/v1/auth/email/a1.99.SECRET.YQ", "/api/v1/auth/email/…"),
        ("/sign-in?next=%2Finvite%2FSECRET", "/sign-in?next=%2Finvite%2F…"),
        ("/files/own/a/b.jpg?e=99&s=SECRET", "/files/own/a/b.jpg?e=99&s=…"),
        (
            "/api/v1/auth/sso/7/callback?code=SECRET&state=SECRET",
            "/api/v1/auth/sso/7/callback?code=…&state=…",
        ),
        ("/api/v1/auth/sso/7/complete?ticket=SECRET", "/api/v1/auth/sso/7/complete?ticket=…"),
        ("/api/v1/sso/7/test?result=SECRET", "/api/v1/sso/7/test?result=…"),
        ("/api/v1/orgs/invitations/7", "/api/v1/orgs/invitations/7"),
        ("/api/v1/projects/7/tasks?state=done", "/api/v1/projects/7/tasks?state=done"),
    ],
)
def test_the_log_of_requests_holds_no_secrets(path: str, logged: str):
    """Given an address that opens an account or a file by itself, the log leaves that part out."""
    assert _logged(path) == f'10.0.0.1:5000 - "GET {logged} HTTP/1.1" 200'


@pytest.mark.parametrize("has_web", [True, False])
async def test_a_mistyped_address_of_the_api_is_explained(tmp_path, monkeypatch, has_web):
    """Given no such address, every method gets 404. Given another method, it gets 405."""
    if has_web:
        (tmp_path / "index.html").write_text("<!doctype html>")
    monkeypatch.setattr(app, "WEB", tmp_path)
    transport = httpx.ASGITransport(app.create_app())
    async with httpx.AsyncClient(transport=transport, base_url="http://test/api") as client:
        for method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            for path in ("/nothing", "/v1/projectz", "/v1/me/"):
                answer = await client.request(method, path)
                assert answer.status_code == 404, (method, path)
                assert answer.json() == {
                    "code": "not_found",
                    "message": "There is no such address. See /api/docs",
                    "fields": [],
                }
        for method, path, allowed in (
            ("GET", "/v1/auth/login", "POST"),
            ("PUT", "/v1/me/work", "GET"),
        ):
            answer = await client.request(method, path)
            assert (answer.status_code, answer.headers["allow"]) == (405, allowed)
            assert answer.json()["code"] == "method_not_allowed"


async def test_up_prepares_an_empty_database_and_stops_when_asked(empty_database: str):
    """Given an empty database, `up` answers on its health checks and ends cleanly on SIGTERM."""
    port = _free_port()
    env = {"DATABASE_URL": empty_database, "OA_FETCH_MODELS": "false"}
    async with _server("up", "--port", str(port), **env) as process:
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}") as client:
            for _ in range(120):
                try:
                    ready = await client.get("/readyz")
                    break
                except httpx.ConnectError:
                    assert process.returncode is None, await process.stdout.read()
                    await asyncio.sleep(0.25)
            assert ready.json() == {"status": "ok"}
            assert (await client.get("/healthz")).json()["status"] == "ok"
        process.send_signal(signal.SIGTERM)
        assert await asyncio.wait_for(process.wait(), 20) == 0


async def test_up_keeps_one_worker_that_ends_with_it(empty_database: str):
    """Given `up`, its worker starts again after a crash, and is not left behind after another."""

    async def worker_of(process: asyncio.subprocess.Process, but: int = 0) -> int:
        for _ in range(240):
            for child in psutil.Process(process.pid).children():
                if child.pid != but:
                    return child.pid
            await asyncio.sleep(0.25)
        raise AssertionError("it has no worker")

    env = {"DATABASE_URL": empty_database, "OA_FETCH_MODELS": "false", "OA_INLINE_WORKER": "true"}
    async with _server("up", "--port", str(_free_port()), **env) as process:
        first = await worker_of(process)
        os.kill(first, signal.SIGKILL)
        second = await worker_of(process, but=first)
        process.kill()
        await process.wait()
        for _ in range(240):
            if not psutil.pid_exists(second):
                return
            await asyncio.sleep(0.25)
        raise AssertionError("the worker was left behind")


async def test_a_worker_waits_for_a_database_that_is_away():
    """Given no database, a worker says so in one line for each try, and tries less and less."""
    url = f"postgresql://nobody@127.0.0.1:{_free_port()}/none"
    said = []
    async with _server("worker", DATABASE_URL=url) as process:
        while not said or "Next try in 4 s" not in said[-1]:
            line = await asyncio.wait_for(process.stdout.readline(), 60)
            assert line, f"it ended after {said}"
            said.append(line.decode())
    assert len(said) == 3 and "the database does not answer" in said[0], said


async def test_a_worker_outlives_a_minute_with_too_much_to_do(monkeypatch: pytest.MonkeyPatch):
    """Given that every connection is in use for longer than others wait, a worker goes on."""
    narrow = create_async_engine(database_url(), pool_size=1, max_overflow=0, pool_timeout=0.01)
    monkeypatch.setattr(db, "engine", lambda: narrow)
    db._factory.cache_clear()
    async with narrow.connect():
        worker = asyncio.create_task(queue.run_worker(1))
        await asyncio.sleep(0.3)
        assert not worker.done(), worker.exception()
        worker.cancel()
    db._factory.cache_clear()
    await narrow.dispose()


async def test_a_request_says_that_the_database_is_away(monkeypatch: pytest.MonkeyPatch):
    """Given no database or no free connection, the API says so, and other errors stay errors."""

    async def gone() -> OSError:
        return ConnectionRefusedError(61, "refused")

    def no_session() -> None:
        raise ConnectionRefusedError(61, "refused")

    def none_free() -> None:
        raise NoneFree("all in use")

    monkeypatch.setattr(app, "session", none_free)
    transport = httpx.ASGITransport(app.create_app())
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        assert (await client.get("/readyz")).status_code == 503
        monkeypatch.setattr(app, "session", no_session)
        with pytest.raises(ConnectionRefusedError):  # it answers now, so something else is wrong
            await client.get("/readyz")
        monkeypatch.setattr(errors, "why_away", gone)
        answer = await client.get("/readyz")
    assert (answer.status_code, answer.json()["code"]) == (503, "unavailable")
    assert "cannot reach its database" in answer.json()["message"]


async def test_monitoring_hears_that_no_worker_takes_the_jobs(empty_installation: None):
    """Given a job that is due for a quarter of an hour, one address answers with 503.

    Maps that nobody asked for may wait as long, because a worker makes one after the other.
    """
    transport = httpx.ASGITransport(app.create_app())
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        async with session() as db:
            later = queue.enqueue(db, "map", priority=queue.LATER)
            later.run_at = datetime.now(UTC) - timedelta(minutes=15)
            await db.commit()
        assert (await client.get("/healthz/jobs")).status_code == 200
        async with session() as db:
            job = queue.enqueue(db, "waits")
            job.run_at = datetime.now(UTC) - timedelta(minutes=15)
            await db.commit()
        answer = await client.get("/healthz/jobs")
        async with session() as db:
            await db.execute(
                update(Job).where(Job.id == job.id).values(state="failed", finished_at=func.now())
            )
            await db.commit()
        after = await client.get("/healthz/jobs")
    assert (answer.status_code, answer.json()["status"]) == (503, "stuck")
    assert answer.json()["longest_wait_seconds"] >= 900
    assert after.status_code == 200
    assert after.json()["failed_in_a_day"] == answer.json()["failed_in_a_day"] + 1


async def _says(*args: str, **env: str) -> str:
    """Return what a command that ends by itself printed."""
    async with _server(*args, **env) as process:
        return (await asyncio.wait_for(process.stdout.read(), 60)).decode()


async def test_an_empty_folder_is_all_it_needs(tmp_path):
    """Given no database and no port, `up` finds both. A second one says where it runs."""
    env = {"DATABASE_URL": "", "OA_DATA_DIR": str(tmp_path / "data"), "OA_FETCH_MODELS": "false"}
    env["OA_PUBLIC_URL"] = ""  # with an address that people were given, the port is not free
    with socket.create_server(("127.0.0.1", 0)) as other:
        taken = other.getsockname()[1]
        said = await _says("up", "--port", str(taken), **env)
        assert f"already uses port {taken}" in said and f"--port {taken + 1}" in said
    async with _server("--no-browser", **env) as process:
        said = ""
        while "OpenAnnotate is at" not in said:
            line = await asyncio.wait_for(process.stdout.readline(), 60)
            assert line, said
            said += line.decode()
        address = said.rsplit("is at ", 1)[1].strip()
        again = await _says("up", **env)
        assert f"runs already, at {address}" in again and "Traceback" not in again
        process.send_signal(signal.SIGINT)
        assert await asyncio.wait_for(process.wait(), 30) == 0
    assert not (tmp_path / "data/running.json").exists()


async def test_stopping_the_first_start_does_no_harm(tmp_path):
    """Given Ctrl+C while the database is made, it says so without errors, and starts next time."""
    env = {"DATABASE_URL": "", "OA_DATA_DIR": str(tmp_path / "data"), "OA_FETCH_MODELS": "false"}
    async with _server("up", "--port", str(_free_port()), **env) as process:
        while not (tmp_path / "data/postgres/PG_VERSION").exists():
            assert process.returncode is None, (await process.stdout.read()).decode()
            await asyncio.sleep(0.01)
        process.send_signal(signal.SIGINT)
        said = (await asyncio.wait_for(process.stdout.read(), 30)).decode()
        assert "Stopped" in said and "Traceback" not in said
    assert "Traceback" not in await _says("migrate", **env)


async def test_a_folder_that_cannot_be_written_is_explained(tmp_path):
    """Given a place without permission, starting names the folder and how to choose another."""
    (tmp_path / "closed").mkdir(mode=0o555)
    said = await _says("up", DATABASE_URL="", OA_DATA_DIR=str(tmp_path / "closed/data"))
    assert str(tmp_path / "closed/data") in said and "OA_DATA_DIR=" in said
    assert "Traceback" not in said


def test_only_a_port_that_nobody_chose_gives_way(monkeypatch, capsys):
    """Given a port in use, the next one is taken, unless somebody asked for this one."""
    monkeypatch.setattr(cli, "_is_taken", lambda port: port in (8080, 8081))
    monkeypatch.delenv("OA_PORT", raising=False)
    monkeypatch.delenv("OA_PUBLIC_URL", raising=False)
    reload()
    assert cli._choose_port(None) == 8082
    assert "uses port 8080, so this is at 8082" in capsys.readouterr().out
    with pytest.raises(SystemExit, match="--port 8081"):
        cli._choose_port(8080)
    monkeypatch.setenv("OA_PUBLIC_URL", "https://labels.example.com")
    with pytest.raises(SystemExit, match="already uses port 8080"):
        cli._choose_port(None)


async def test_a_wrong_password_or_name_is_explained(database: str):
    """Given a database that does not exist, starting names it and says what to check.

    An @ in the password would end it early, so it is named, and nothing of the password is shown.
    """
    said = await _says("migrate", DATABASE_URL="postgresql://oe:p@ss@db.example.com/app")
    assert "Write it as %40" in said and "ss" not in said.replace("password", "")
    head, _, query = database.partition("?")
    url = f"{head.rsplit('/', 1)[0]}/no_such_database" + (f"?{query}" if query else "")
    async with _server("migrate", DATABASE_URL=url) as process:
        output = (await asyncio.wait_for(process.stdout.read(), 30)).decode()
    assert "no_such_database" in output
    assert "Check DATABASE_URL" in output
    assert "Traceback" not in output


async def test_going_back_to_an_older_version_is_explained(empty_database: str):
    """Given a database that a newer version has changed, starting says what to do."""
    await _says("migrate", DATABASE_URL=empty_database)
    connection = await asyncpg.connect(empty_database)
    await connection.execute("UPDATE alembic_version SET version_num = 'next year'")
    await connection.close()
    said = await _says("migrate", DATABASE_URL=empty_database)
    assert "restore the backup from before the upgrade" in said and "Traceback" not in said


def test_hosted_database_addresses_work_as_given(monkeypatch: pytest.MonkeyPatch):
    """Given libpq's sslmode in DATABASE_URL, the driver gets the option under its own name."""
    monkeypatch.setenv("DATABASE_URL", "postgres://u:p@db.example.com/app?a=1&sslmode=require")
    reload()
    try:
        assert database_url() == "postgresql+asyncpg://u:p@db.example.com/app?a=1&ssl=require"
    finally:
        monkeypatch.undo()
        reload()


async def test_a_stopping_worker_hands_its_job_back(world, monkeypatch: pytest.MonkeyPatch):
    """Given a job in progress, stopping the worker queues it again without using up a try."""
    started = asyncio.Event()

    async def slow(_: queue.Running) -> None:
        started.set()
        await asyncio.sleep(60)

    monkeypatch.setitem(queue._handlers, "test.slow", slow)
    async with session() as db:
        job = queue.enqueue(db, "test.slow", priority=1000)
        await db.commit()
    worker = asyncio.create_task(queue.run_one())
    await asyncio.wait_for(started.wait(), 10)
    worker.cancel()
    with pytest.raises(asyncio.CancelledError):
        await worker
    async with session() as db:
        after = await db.get(Job, job.id)
        assert (after.state, after.attempts, after.locked_until) == (JobState.QUEUED, 0, None)
        await db.delete(after)
        await db.commit()


@pytest.mark.parametrize("error", [ConnectionRefusedError(61, "refused"), NoneFree("all in use")])
async def test_a_long_job_keeps_its_lease_after_a_short_outage(world, monkeypatch, error):
    """Given no connection for a moment, nobody else starts a job that still runs."""
    opened = []

    def away_once():
        opened.append(1)
        if len(opened) == 2:  # the first renewal, after the job was claimed
            raise error
        return session()

    leases = []

    async def slow(job: queue.Running) -> None:
        for _ in range(2):
            async with session() as db:
                leases.append((await db.get(Job, job.id)).locked_until)
            await asyncio.sleep(0.7)

    monkeypatch.setitem(queue._handlers, "test.slow", slow)
    monkeypatch.setattr(queue, "LEASE", timedelta(seconds=0.9))
    async with session() as db:
        queue.enqueue(db, "test.slow", priority=1000)
        await db.commit()
    monkeypatch.setattr(queue, "session", away_once)
    assert await queue.run_one()
    assert leases[1] > leases[0]
