"""The openannotate-ml command."""

import argparse
import logging
import sys

import uvicorn

from openannotate_ml.registry import all_models, models_in_use
from openannotate_ml.settings import Settings


def main() -> None:
    """Run the command that was typed."""
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s", stream=sys.stderr)
    parser = argparse.ArgumentParser(prog="openannotate-ml", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve", help="answer requests")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8090)
    commands.add_parser("download", help="fetch the models that the settings choose")
    commands.add_parser("models", help="list every model, with its license and size")
    args = parser.parse_args()

    settings = Settings.from_env()
    try:
        in_use = models_in_use(settings)
    except ValueError as error:
        sys.exit(str(error))
    if args.command == "serve":
        uvicorn.run("openannotate_ml.app:build", factory=True, host=args.host, port=args.port)
    elif args.command == "download":
        if settings.offline:
            sys.exit("OA_ML_OFFLINE is on. Run this without it, where there is internet access.")
        for model in in_use.values():
            folder = "part of the installation" if model.bundled else model.download(settings)
            print(f"{model.name}: {folder}")
    else:
        for model in all_models().values():
            state = "in use" if model in in_use.values() else ""
            print(
                f"{model.role:<11} {model.name:<30} {model.license:<11} {model.size_mb:>5} MB  "
                f"{model.source}  {state}".rstrip()
            )
