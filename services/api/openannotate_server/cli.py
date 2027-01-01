"""The openannotate-server command: start the app and look after an installation."""

import argparse
import asyncio
import contextlib
import json
import logging
import os
import secrets
import signal
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path

import asyncpg
import httpx
import uvicorn
from obstore.exceptions import BaseError

from openannotate_server import spaces
from openannotate_server.config import cfg_get, data_dir, reload
from openannotate_server.embedded import ensure_database

_ACCOUNT_COMMANDS = {
    "reset-link": "print a link with which somebody chooses a new password",
    "turn-off-mfa": "let somebody who lost their authenticator sign in with only a password",
    "disable-account": "keep somebody who left from signing in, also with single sign-on",
    "enable-account": "let a disabled account sign in again",
    "test-mail": "send an email to check the mail settings",
}


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="openannotate-server", description=__doc__)
    commands = parser.add_subparsers(dest="command")
    up = commands.add_parser("up", help="start the app, preparing the database first (default)")
    up.add_argument("--host", default="127.0.0.1")
    up.add_argument("--port", type=int, help="default: 8080, or the next one that is free")
    up.add_argument("--workers", type=int, default=1, help="web processes")
    up.add_argument("--reload", action="store_true", help="restart when the code changes")
    up.add_argument("--no-browser", action="store_true", help="do not open the app in a browser")
    worker = commands.add_parser("worker", help="run background jobs only")
    worker.add_argument("--beside", action="store_true", help=argparse.SUPPRESS)
    commands.add_parser("migrate", help="bring the database up to date")
    commands.add_parser("copy-files", help="copy the files kept here into the bucket")
    for name, what in _ACCOUNT_COMMANDS.items():
        commands.add_parser(name, help=what).add_argument("email")
    change = commands.add_parser("change-email", help="give an account another address")
    change.add_argument("email", help="the address it has now")
    change.add_argument("new")
    forget = commands.add_parser("forget-person", help="remove the name and address of somebody")
    forget.add_argument("email")
    forget.add_argument("--yes", action="store_true", help="do not ask first")
    demo = commands.add_parser("demo", help="fill an empty installation with invented work")
    demo.add_argument("--scale", type=int, default=1, help="how often to repeat every item")
    demo.add_argument("--password", help="for all invented people (default: a new one)")
    commands.add_parser("openapi", help="print the description of the API")
    fetch = commands.add_parser(
        "fetch-models",
        help="download the models for clicking, finding the rest, following in videos and finding "
        "by meaning",
    )
    fetch.add_argument("--to", type=Path, help="folder to put them in (default: data_dir/models)")
    fetch.add_argument("--only", nargs="+", default=[], metavar="MODEL", help="such as edgetam")
    return parser


async def _wait_for_database(seconds: float = 60) -> None:
    """Wait while the database starts, which it often does at the same moment as this process.

    Raises:
        SystemExit: If it does not answer in time, refuses the user or database name, or if its
            address is wrong.
    """
    from openannotate_server.db import engine, why_away

    try:
        address = engine().url.render_as_string(hide_password=True).replace("+asyncpg", "")
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from exc
    deadline = time.monotonic() + seconds
    while reason := await why_away():
        if not isinstance(reason, OSError | asyncpg.CannotConnectNowError):
            raise SystemExit(f"The database refused {address}: {reason}\nCheck DATABASE_URL.")
        if time.monotonic() > deadline:
            raise SystemExit(
                f"The database at {address} did not answer for {seconds:.0f} seconds:\n"
                f"{reason}\nCheck DATABASE_URL, and that this machine may connect to it."
            )
        logging.info("waiting for the database at %s", address)
        await asyncio.sleep(2)


async def _prepare() -> None:
    from openannotate_server import accounts
    from openannotate_server.db import engine, session
    from openannotate_server.migrate import Unusable, migrate

    await _wait_for_database()
    try:
        await migrate()
        await accounts.add_admin_from_settings()
        async with session() as db:
            await spaces.connect_sign_in(db)
    except (Unusable, accounts.Refused) as exc:
        raise SystemExit(str(exc)) from exc
    finally:
        await engine().dispose()  # its connections belong to this event loop


async def _account_command(command: str, email: str) -> None:
    from openannotate_server import accounts

    try:
        if command == "reset-link":
            link = await accounts.reset_link(email)
            print(f"This link works once, within the next hour:\n{link}")
        elif command == "turn-off-mfa":
            await accounts.turn_off_mfa(email)
            print(f"{email} now signs in with only a password")
        elif command in ("disable-account", "enable-account"):
            disabled = command == "disable-account"
            await accounts.set_disabled(email, disabled)
            print(f"{email} {'cannot sign in any more' if disabled else 'can sign in again'}")
        else:
            await accounts.send_test_mail(email)
            print(f"The mail server accepted an email to {email}")
    except accounts.Refused as exc:
        raise SystemExit(str(exc)) from exc


async def _change_email(email: str, new: str) -> None:
    from openannotate_server import accounts

    try:
        await accounts.change_email(email, new)
    except accounts.Refused as exc:
        raise SystemExit(str(exc)) from exc
    print(f"{email} now signs in as {new}")


async def _forget_person(email: str, *, sure: bool) -> None:
    from openannotate_server import forgetting
    from openannotate_server.accounts import Refused

    try:
        print(await forgetting.what_goes(email))
        if not sure:
            try:
                typed = input(f"\nType {email} to forget this person: ")
            except EOFError:
                typed = ""  # nobody is there to answer
            if typed.strip().lower() != email.strip().lower():
                raise SystemExit("Nothing was changed. To do it without a question, add --yes")
        label = await forgetting.forget_person(email)
    except Refused as exc:
        raise SystemExit(str(exc)) from exc
    print(f"\n{email} is now {label}")


async def _copy_files() -> None:
    from openannotate_server import buckets

    if not cfg_get("storage", "url"):
        raise SystemExit("Set OA_STORAGE_URL to the bucket first, such as s3://my-bucket")
    if problem := await buckets.own_problem():
        raise SystemExit(f"Files cannot be stored in OA_STORAGE_URL. {problem}")
    folder = buckets.files_kept_here()
    if folder is None:
        print("There are no files here that could be copied")
        return
    try:
        copied, known = await buckets.copy_files(folder)
    except (BaseError, OSError) as exc:
        reason = str(exc).partition("\n")[0]
        raise SystemExit(f"{reason}\nRun it again to go on where it stopped") from exc
    print(f"{copied:,} files were copied into the bucket, and {known:,} were in it already.")
    print(f"Start the app, look whether everything is there, and then delete {folder}")


# --- Starting on somebody's own computer ----------------------------------------------------


def _check_folder() -> None:
    """Stop when the folder for the data cannot be made or written."""
    try:
        folder = data_dir()
        if not os.access(folder, os.W_OK | os.X_OK):
            raise PermissionError("it belongs to somebody else, or is read-only")
    except OSError as exc:
        raise SystemExit(
            f"OpenAnnotate keeps its data in {cfg_get('server', 'data_dir')}, and that folder "
            f"cannot be written: {exc.strerror or exc}.\n"
            "Choose another one, for example OA_DATA_DIR=./openannotate"
        ) from exc


def _notes() -> Path:
    """Return the file that says where the app runs while it does."""
    return data_dir() / "running.json"


def _answers(url: str) -> bool:
    try:
        return httpx.get(f"{url}/healthz", timeout=2, trust_env=False).is_success
    except httpx.HTTPError:
        return False


def _where_it_runs() -> str | None:
    """Return the address of the app when it was started with this data already."""
    try:
        note = json.loads(_notes().read_text())
        os.kill(note["process"], 0)
    except (OSError, ValueError, KeyError):
        return None  # it was never started, or ended without tidying up
    return note["url"] if _answers(note["local"]) else None


def _is_taken(port: int) -> bool:
    """Return whether a program answers at this port, also one that listens to other addresses."""
    with contextlib.suppress(OSError), socket.create_connection(("localhost", port), timeout=1):
        return True
    return False


def _choose_port(asked: int | None) -> int:
    """Return the port to use. One that nobody chose gives way to a program that has it already."""
    port = asked or int(cfg_get("server", "port"))
    if not _is_taken(port):
        return port
    if asked is None and not (os.environ.get("OA_PORT") or os.environ.get("OA_PUBLIC_URL")):
        for other in range(port + 1, port + 20):
            if not _is_taken(other):
                print(f"Another program uses port {port}, so this is at {other}.")
                return other
    raise SystemExit(
        f"Another program already uses port {port}. Stop it, or choose another port, "
        f"for example --port {port + 1}"
    )


def _can_show_a_browser() -> bool:
    """Return whether whoever typed the command sits in front of a screen of this computer."""
    if not sys.stdout.isatty() or os.environ.get("SSH_CONNECTION"):
        return False
    has_screen = os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")
    return sys.platform in ("darwin", "win32") or bool(has_screen)


def _download_models() -> None:
    from openannotate_server.model_files import fetch

    try:
        fetch(say=lambda _: None)
    except (RuntimeError, OSError, httpx.HTTPError) as exc:
        logging.warning(
            "The models for finding by meaning, finding the rest and following objects in videos "
            "could not all be downloaded. "
            "Everything else works, and the next start tries again. %s",
            exc,
        )
    else:
        print(
            "  The models are there. Finding by meaning, Find the rest and following work.\n",
            flush=True,
        )


def _welcome(local: str, *, open_browser: bool) -> None:
    """Once the app answers, say where it is, show it, and get what it can do without for now."""
    from openannotate_server.model_files import missing_bytes

    while not _answers(local):
        time.sleep(0.1)
    url = cfg_get("server", "public_url")
    print(f"\n  OpenAnnotate is at {url}\n  Data is in {data_dir()}\n  Stop it with Ctrl+C\n")
    if open_browser:
        webbrowser.open(url)
    if cfg_get("huggingface", "fetch_models") and (size := missing_bytes()):
        print(f"  Downloading {size / 1e6:.0f} MB of models that find and follow things.")
        sys.stdout.flush()
        _download_models()
    sys.stdout.flush()


def _keep_worker(stop: threading.Event) -> None:
    """Run the background jobs in a process next to this one until stop is set.

    In the same process, reading thousands of files would hold up every page. A worker that a job
    takes down with it starts again.
    """
    command = [sys.executable, "-m", "openannotate_server.cli", "worker", "--beside"]
    level = logging.getLevelName(logging.getLogger().level)
    while not stop.is_set():
        # Its input closes however this process ends. Ctrl+C in a terminal reaches only this one,
        # because the other has a group of its own.
        with subprocess.Popen(  # noqa: S603
            command,
            stdin=subprocess.PIPE,
            env=os.environ | {"OA_LOG_LEVEL": level},
            process_group=0,
        ) as worker:
            while worker.poll() is None and not stop.wait(0.5):
                pass
            worker.stdin.close()  # type: ignore[union-attr]
            try:
                worker.wait(5)
            except subprocess.TimeoutExpired:  # its jobs are back in the queue by now
                worker.kill()
        if not stop.is_set():
            logging.error("the worker ended with %s and starts again", worker.returncode)
            stop.wait(2)


def _up(args: argparse.Namespace) -> None:
    asyncio.run(_prepare())
    from openannotate_server.buckets import files_kept_here, own_problem

    if problem := asyncio.run(own_problem()):
        logging.error("files cannot be stored in OA_STORAGE_URL. %s", problem)
    elif folder := files_kept_here():
        logging.warning(
            "files from before OA_STORAGE_URL was set are still in %s, where nobody sees them. "
            "openannotate-server copy-files brings them into the bucket. Then delete the folder",
            folder,
        )
    is_local = args.host in ("127.0.0.1", "localhost", "0.0.0.0")  # noqa: S104
    local = f"http://{'127.0.0.1' if is_local else args.host}:{args.port}"
    note = {"process": os.getpid(), "url": cfg_get("server", "public_url"), "local": local}
    _notes().write_text(json.dumps(note))
    on_own_computer = _can_show_a_browser() and not os.environ.get("OA_PUBLIC_URL")
    threading.Thread(
        target=_welcome,
        args=(local,),
        kwargs={"open_browser": on_own_computer and not args.no_browser},
        daemon=True,
    ).start()
    stop = threading.Event()
    worker = threading.Thread(target=_keep_worker, args=(stop,))
    # With --reload it stays in the web process, to get what changes in the code as well.
    if cfg_get("server", "inline_worker") and not args.reload:
        os.environ["OA_INLINE_WORKER"] = "false"
        reload()
        worker.start()
    try:
        uvicorn.run(
            "openannotate_server.app:create_app",
            factory=True,
            host=args.host,
            port=args.port,
            workers=None if args.reload else args.workers,
            reload=args.reload,
            log_level=logging.getLogger().level,
            proxy_headers=True,
            # Load balancers reuse connections for up to 60 seconds. One that the server closed
            # first makes them answer 502.
            timeout_keep_alive=75,
            timeout_graceful_shutdown=5 if spaces.is_here() else 30,
        )
    finally:
        stop.set()
        if worker.is_alive():
            worker.join()
        _notes().unlink(missing_ok=True)


def _register_jobs() -> None:
    from importlib import import_module
    from pkgutil import iter_modules

    from openannotate_server import api

    for module in iter_modules(api.__path__):
        import_module(f"openannotate_server.api.{module.name}")  # registers its job handlers


def _worker(*, beside: bool) -> None:
    from openannotate_server.queue import run_worker

    async def work() -> None:
        # Cancelling returns unfinished jobs to the queue, for the next worker to start at once.
        this = asyncio.current_task()
        loop = asyncio.get_running_loop()
        loop.add_signal_handler(signal.SIGTERM, this.cancel)  # type: ignore[union-attr]

        def wait_for_up() -> None:
            os.read(0, 1)  # returns when "up" closes its end, or is gone
            loop.call_soon_threadsafe(this.cancel)  # type: ignore[union-attr]

        if beside:
            threading.Thread(target=wait_for_up, daemon=True).start()
        with contextlib.suppress(asyncio.CancelledError):
            await run_worker(int(cfg_get("server", "worker_concurrency")))

    _register_jobs()
    # The event loop of the web process: it starts programs such as ffmpeg twice as fast.
    asyncio.run(work(), loop_factory=uvicorn.Config("").get_loop_factory())


async def _demo(args: argparse.Namespace) -> None:
    from openannotate_server import demo

    await _prepare()
    password = args.password or secrets.token_urlsafe(9)
    print("Inventing four weeks of work. This takes a minute or two.")
    try:
        await demo.fill(password, args.scale)
    except demo.NotEmpty as exc:
        raise SystemExit(str(exc)) from exc
    print(f"\n  Sign in at {cfg_get('server', 'public_url')}")
    print(f"  Email     {demo.EMAIL}\n  Password  {password}\n")
    print("  The invented colleagues have the same password:")
    for person in demo.PEOPLE:
        print(f"  {person.role:<10} {person.email}")


def _fetch_models(args: argparse.Namespace) -> None:
    from openannotate_server.model_files import fetch

    try:
        fetch(args.to, only=args.only)
    except (RuntimeError, OSError, httpx.HTTPError) as exc:
        raise SystemExit(f"The models could not be downloaded: {exc}") from exc


def main() -> None:
    """Run the command line."""
    given = sys.argv[1:]
    if not given or (given[0].startswith("-") and given[0] not in ("-h", "--help")):
        given = ["up", *given]
    args = _parser().parse_args(given)
    spaces.use_settings()
    reload()
    level = str(cfg_get("server", "log_level")).upper()
    if args.command == "up" and sys.stdout.isatty() and not (args.reload or level != "INFO"):
        level = "WARNING"  # a line for every picture would only hide the address
    logging.basicConfig(level=level, format="%(levelname)s %(message)s")
    # The addresses that httpx would log can contain signatures that give access to files.
    for chatty in ("httpx", "alembic.runtime.plugins", "pixeltable_pgserver"):
        logging.getLogger(chatty).setLevel(logging.WARNING)
    if args.command == "openapi":
        from openannotate_server.app import create_app

        print(json.dumps(create_app().openapi(), indent=2))
        return
    if args.command == "fetch-models":
        _fetch_models(args)
        return
    # Without a handler the first process of a container ignores this signal, and any other ends
    # before it can stop the embedded database.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    _check_folder()
    if args.command == "up":
        if url := _where_it_runs():
            print(f"OpenAnnotate runs already, at {url}\nIts data is in {data_dir()}")
            return
        args.port = _choose_port(args.port)
        os.environ["OA_PORT"] = str(args.port)
        reload()
        if not cfg_get("database", "url") and not (data_dir() / "postgres").exists():
            print("Preparing OpenAnnotate. This takes a moment the first time.", flush=True)
    server = copies = None
    try:
        server = ensure_database()
        if server is not None and spaces.database_folder():
            in_bucket = spaces.Copies(server)
            in_bucket.bring_back()
            copies = in_bucket  # only now, so that a copy that cannot be read is never replaced
            copies.keep_making()
        if args.command == "up":
            _up(args)
        elif args.command == "worker":
            _worker(beside=args.beside)
        elif args.command == "demo":
            _register_jobs()
            asyncio.run(_demo(args))
        elif args.command == "migrate":
            asyncio.run(_prepare())
        elif args.command == "copy-files":
            asyncio.run(_copy_files())
        elif args.command == "change-email":
            asyncio.run(_change_email(args.email, args.new))
        elif args.command == "forget-person":
            asyncio.run(_forget_person(args.email, sure=args.yes))
        elif args.command in _ACCOUNT_COMMANDS:
            asyncio.run(_account_command(args.command, args.email))
    except KeyboardInterrupt:  # before the app runs, which stops by itself
        print("\nStopped")
        sys.exit(130)
    finally:
        if copies:
            copies.make_safely()
        if server is not None:
            server.cleanup()


if __name__ == "__main__":
    main()
