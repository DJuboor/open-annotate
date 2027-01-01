"""The openannotate command: sign in, upload, label, import and export from the shell."""

import argparse
import getpass
import json
import sys
import warnings
import webbrowser
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from openannotate.client import Client
from openannotate.errors import NotFound, OpenAnnotateError
from openannotate.http import clean_url, save_login
from openannotate.resources import Dataset, Project
from openannotate.schema import Class, Question

_MARKED_WITH = {
    "text": "span", "chat": "span", "audio": "segment", "pointcloud": "cuboid",
    "series": "segment", "volume": "mask",
}  # fmt: skip


def main(argv: Sequence[str] | None = None) -> None:
    """Run a command. Exits with 1 when it did not work, and 2 when it was misspelled."""
    args = _parser().parse_args(argv)
    warnings.showwarning = lambda message, *_, **__: print(f"Note: {message}", file=sys.stderr)
    warnings.simplefilter("always", UserWarning)
    try:
        args.run(args)
    except (OpenAnnotateError, OSError, ValueError, TimeoutError) as exc:
        print(f"openannotate: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
    except KeyboardInterrupt:
        print("\nStopped. Run the same command again to go on.", file=sys.stderr)
        raise SystemExit(130) from None


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="openannotate",
        description="OpenAnnotate from the shell. Start with `openannotate login`.",
    )
    commands = parser.add_subparsers(metavar="COMMAND", required=True)

    def command(name: str, run: Callable[[Any], None], about: str) -> argparse.ArgumentParser:
        made = commands.add_parser(name, help=about, description=about)
        made.add_argument("--json", action="store_true", help="print JSON, for programs")
        made.set_defaults(run=run)
        return made

    login = command("login", _login, "Remember a server and an API key")
    login.add_argument("url", nargs="?", help="address of the server")
    login.add_argument("--key", help="API key; asked for when omitted, or read from a pipe")

    label = command("label", _label, "Label a file or folder: makes a project, prints its address")
    label.add_argument("path", help="a JSONL, CSV, Excel or Parquet file, a folder, or media")
    label.add_argument("--choose", metavar="A,B,C", help="answers to choose one from")
    label.add_argument("--mark", metavar="A,B,C", help="classes to mark: boxes, spans, segments")
    label.add_argument("--schema", help="a template or label schema instead")
    label.add_argument("--question", default="Which one fits?", help="what --choose answers")
    label.add_argument("--name", help="of the project and dataset (default: the name of the file)")
    label.add_argument("--open", action="store_true", help="open it in the browser")

    upload = command("upload", _upload, "Upload files or tables to a dataset; again to go on")
    upload.add_argument("paths", nargs="+", metavar="path", help="folders, files or tables")
    upload.add_argument("--to", required=True, metavar="DATASET", help="created when it is new")
    upload.add_argument("--workers", type=int, default=16, help="files at once (default: 16)")
    upload.add_argument("--limit", type=int, help="episodes to take of a dataset of LeRobot")

    command("datasets", _datasets, "List datasets")
    projects = command("projects", _projects, "List projects, or show how one is going")
    projects.add_argument("project", nargs="?", help="name or id")

    bring = command("import", _import, "Bring labels into a project")
    bring.add_argument("path", help="a file or folder with labels")
    bring.add_argument("--to", required=True, metavar="PROJECT")
    bring.add_argument("--source", required=True, help="name of the model or person they are from")
    bring.add_argument("--format", help="see `openannotate formats`; found out when left out")
    bring.add_argument("--as", dest="use_as", default="suggestions",
                       choices=("suggestions", "final", "gold", "everybody"))  # fmt: skip
    bring.add_argument("--add-classes", action="store_true", help="add classes that are missing")

    export = command("export", _export, "Export labels into a folder")
    export.add_argument("project", help="name or id")
    export.add_argument("to", help="a folder, or a name that ends in .zip")
    export.add_argument("--format", default="openannotate", help="see `openannotate formats`")
    export.add_argument("--splits", metavar="train=0.8,val=0.2")
    export.add_argument("--keep-together", metavar="metadata:video",
                        help="items in one folder, or with the same value of a field, go into the "
                        "same split: folder, or metadata: and its name")  # fmt: skip
    export.add_argument("--state", default="done", help="of the tasks, such as done,review")
    export.add_argument("--media", action="store_true", help="include the files")
    export.add_argument("--everybody", action="store_true", help="what each person said")

    command("formats", _formats, "List file formats")
    models = command("models", _models, "List connected models, connect one, or let one label")
    models.add_argument("--connect", nargs=2, metavar=("NAME", "URL"))
    models.add_argument("--kind", default="http", choices=("http", "openai", "decision"))
    models.add_argument("--model", help="which one to ask for, with openai and decision")
    models.add_argument("--api-key", help="for the model; - reads it from a pipe")
    models.add_argument("--run", nargs=2, metavar=("NAME", "PROJECT"), dest="suggest")
    models.add_argument("--limit", type=int, help="with --run: try this many first")

    mcp = command("mcp", _mcp, "Run the MCP server for agents, on standard input and output")
    mcp.add_argument("--read-only", action="store_true", help="agents can look, not change")
    mcp.add_argument("--name", default="agent", help="what suggestions of the agent are called")
    return parser


# --- Printing ----------------------------------------------------------------------------


def _say(args: argparse.Namespace, data: Any, *lines: str) -> None:
    """Print the data for programs, or the lines for people."""
    if args.json:
        print(json.dumps(data, default=str, ensure_ascii=False, indent=2))
    else:
        print("\n".join(lines))


def _table(head: Sequence[str], rows: Sequence[Sequence[Any]]) -> str:
    """Return aligned columns, numbers to the right."""
    text = [list(head)] + [[f"{c:,}" if isinstance(c, int) else str(c) for c in r] for r in rows]
    widths = [max(len(row[i]) for row in text) for i in range(len(head))]
    right = [bool(rows) and isinstance(rows[0][i], int) for i in range(len(head))]
    return "\n".join(
        "  ".join(
            c.rjust(w) if r else c.ljust(w) for c, w, r in zip(row, widths, right, strict=True)
        ).rstrip()
        for row in text
    )


# --- Commands ----------------------------------------------------------------------------


def _login(args: argparse.Namespace) -> None:
    url = clean_url(args.url or input("Address of the server: ").strip())
    key = args.key
    if key is None and not sys.stdin.isatty():
        key = sys.stdin.readline().strip()
    if key is None:
        print(f"Make a key at {url}/settings/api-keys and paste it here. It stays hidden.")
        key = getpass.getpass("API key: ").strip()
    with Client(url, key) as client:
        me = client.me
        path = save_login(url, key)
        org = client.org
    _say(
        args,
        {"url": url, "name": me["name"], "organization": org["name"], "role": org["role"]},
        f"Signed in to {org['name']} as {me['name']} ({org['role']}). The key is in {path}",
    )


def _dataset(client: Client, name: str) -> Dataset:
    """Return a dataset by name, creating it when there is none."""
    try:
        return client.datasets.get(name)
    except NotFound as exc:
        if exc.status != 404:  # several have this name
            raise
        return client.datasets.create(name)


def _split(words: str | None) -> list[str]:
    return [w.strip() for w in (words or "").split(",") if w.strip()]


def _label(args: argparse.Namespace) -> None:
    path = Path(args.path)
    if not path.exists():
        raise FileNotFoundError(f"There is no file {path}")
    name = args.name or path.resolve().stem
    with Client() as client:
        project = next((p for p in client.projects if p.name == name), None)
        if project is None and not (args.choose or args.mark or args.schema):
            raise ValueError(
                "Say what to label: --choose Billing,Delivery or --mark Person,Company or "
                f"--schema with one of {', '.join(client.templates())}"
            )
        data = _dataset(client, name)
        added = data.add(path)
        if project:
            project.add(data)
            project.refresh()
        else:
            project = _new_project(client, name, data, args)
        address = f"{project.url}/label"
        about = {"project_id": project.id, "dataset_id": data.id, "url": address}
        _say(
            args,
            about | {"added": added.created, "tasks": project.progress["todo"]},
            f"{added}. {project.progress['todo']:,} to label at",
            address,
        )
        if args.open:
            webbrowser.open(address)


def _new_project(client: Client, name: str, data: Dataset, args: argparse.Namespace) -> Project:
    if args.schema:
        return client.projects.create(name, dataset=data, schema=args.schema)
    kinds = [k for k, n in data.modalities.items() if n]
    kind = _MARKED_WITH.get(kinds[0], "bbox") if kinds else "bbox"
    parts: list[Class | Question] = [Class(c, kind) for c in _split(args.mark)]
    if options := _split(args.choose):
        parts.append(Question(args.question, options))
    # Whoever labels a file of their own needs nobody to check it.
    return client.projects.create(name, dataset=data, schema=parts, review_percent=0)


def _upload(args: argparse.Namespace) -> None:
    with Client() as client:
        data = _dataset(client, args.to)
        total = dict.fromkeys(("created", "updated", "described", "skipped", "failed"), 0)
        lines, errors = [], {}
        for path in args.paths:
            if not Path(path).exists():
                raise FileNotFoundError(f"There is no file {path}")
            added = data.add(Path(path), workers=args.workers, limit=args.limit)
            total = {k: n + getattr(added, k) for k, n in total.items()}
            errors |= added.errors
            lines.append(f"{path}: {added}")
        about = {"dataset_id": data.id, "url": data.url, "items": data.item_count}
        _say(
            args,
            about | total | {"errors": errors},
            *lines,
            f"{data.name} has {data.item_count:,} items: {data.url}",
        )
        if total["failed"]:
            raise SystemExit(1)


def _datasets(args: argparse.Namespace) -> None:
    with Client() as client:
        found = client.datasets.list()
        rows = [
            (d.name, d.item_count, ", ".join(k for k, n in d.modalities.items() if n))
            for d in found
        ]
        plain = [d.model_dump(exclude={"covers"}) for d in found]
        _say(args, plain, _table(("Dataset", "Items", "Kind"), rows) if rows else "No datasets yet")


def _projects(args: argparse.Namespace) -> None:
    with Client() as client:
        if args.project:
            _one_project(args, client.projects.get(args.project))
            return
        found = client.projects.list()
        states = ("todo", "review", "done", "skipped")
        rows = [(p.name, p.modality, *(p.progress[s] for s in states)) for p in found]
        head = ("Project", "Kind", "To label", "In review", "Done", "Skipped")
        plain = [p.model_dump(exclude={"covers"}) for p in found]
        _say(args, plain, _table(head, rows) if rows else "No projects yet")


def _one_project(args: argparse.Namespace, project: Project) -> None:
    stats, quality = project.stats(), project.quality()
    progress, forecast = stats["progress"], stats["forecast"]
    done, total = progress["done"], progress["total"]
    lines = [
        f"{project.name} ({project.modality})  {project.url}",
        f"{done:,} of {total:,} done, {progress['review']:,} in review, "
        f"{progress['todo']:,} to label, {progress['skipped']:,} skipped",
    ]
    if forecast["done_on"]:
        lines.append(f"Done around {forecast['done_on']} at {forecast['per_day']:.0f} a day")
    if quality["agreement"] is not None:
        items = quality["compared_items"]
        lines.append(f"People agree {quality['agreement']:.0%} on {items:,} items that several did")
    people = [
        (p["user"]["name"], p["submitted"], p["reviewed"], _percent(p["accepted_first_time"]))
        for p in stats["people"]
    ]
    if people:
        head = ("In the last 30 days", "Labeled", "Reviewed", "Accepted at once")
        lines += ["", _table(head, people)]
    _say(args, {"project": project.model_dump(), "stats": stats, "quality": quality}, *lines)


def _percent(share: float | None) -> str:
    return "" if share is None else f"{share:.0%}"


def _import(args: argparse.Namespace) -> None:
    with Client() as client:
        project = client.projects.get(args.to)
        result = project.import_labels(
            Path(args.path),
            args.source,
            format=args.format,
            use_as=args.use_as,
            add_classes=args.add_classes,
        )
        labels, items = result["annotations"], result["matched_items"]
        _say(
            args,
            result,
            f"{labels:,} labels for {items:,} items in {project.name}: {project.url}",
            f"Read as {result['format']}",
        )


def _export(args: argparse.Namespace) -> None:
    splits = {}
    for part in _split(args.splits):
        name, _, share = part.partition("=")
        splits[name] = float(share)
    with Client() as client:
        export = client.projects.get(args.project).export(
            args.format,
            args.to,
            state=_split(args.state),
            splits=splits,
            keep_together=args.keep_together,
            media=args.media,
            everybody=args.everybody,
            name=f"{args.format} from the shell",
        )
        counts = f"{export.annotation_count or 0:,} labels of {export.task_count or 0:,} items"
        _say(args, export.model_dump(), f"{counts} are in {export.path}")


def _formats(args: argparse.Namespace) -> None:
    with Client() as client:
        found = client.formats()
        rows = [
            (f["id"], f["name"], "yes" if f["can_export"] else "", "yes" if f["can_import"] else "",
             ", ".join(f["modalities"]))
            for f in found.values()
        ]  # fmt: skip
        _say(args, list(found.values()), _table(("Id", "Name", "Export", "Import", "For"), rows))


def _models(args: argparse.Namespace) -> None:
    with Client() as client:
        if args.connect:
            key = sys.stdin.readline().strip() if args.api_key == "-" else args.api_key
            made = client.models.connect(
                *args.connect, kind=args.kind, model=args.model, api_key=key
            )
            _say(args, made.model_dump(), f"{made.name} answers. {_abilities(made)}")
        elif args.suggest:
            name, project = args.suggest
            result = client.projects.get(project).suggest(name, limit=args.limit).result or {}
            failed = f", {result['failed']:,} failed" if result["failed"] else ""
            _say(args, result, f"{result['labeled']:,} tasks labeled{failed}. {result['origin']}")
        else:
            found = client.models.list()
            rows = [(m.name, m.kind, _abilities(m)) for m in found]
            table = _table(("Model", "Kind", "Can"), rows) if rows else "No models are connected"
            _say(args, [m.model_dump() for m in found], table)


def _abilities(model: Any) -> str:
    can = [f"{c['task']} {', '.join(c['modalities'])}" for c in model.capabilities]
    return "; ".join(can)


def _mcp(args: argparse.Namespace) -> None:
    try:
        from openannotate.agents import build
    except ModuleNotFoundError as exc:
        raise OpenAnnotateError(
            f'The MCP server needs one more package: pip install "openannotate-sdk[mcp]" ({exc})'
        ) from exc
    build(Client(), name=args.name, read_only=args.read_only).run("stdio")


if __name__ == "__main__":
    main()
