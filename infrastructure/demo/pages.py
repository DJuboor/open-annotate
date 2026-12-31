"""Write what Cloudflare serves without a container: the web app, and that this is a demo.

All of it comes from the server of the image, so it always fits what the container answers later.
"""

import gzip
import json
import shutil
import sys
from pathlib import Path

from openannotate_server import app, model_files
from openannotate_server.api.auth import AuthStatus
from starlette.testclient import TestClient

LARGEST = 25 * 2**20  # bytes that Cloudflare takes in one file
_OF_THE_FILE = {"accept-ranges", "content-length", "content-type", "etag", "last-modified"}


def write(to: Path) -> None:
    """Write the folder web, and what worker.js has to know, into a new folder."""
    web = to / "web"
    shutil.copytree(app.WEB, web, ignore=shutil.ignore_patterns("models"))
    for file in (web / "assets").iterdir():
        if file.stat().st_size > LARGEST:  # Smart select unpacks it, see worker.ts
            file.write_bytes(gzip.compress(file.read_bytes()))
    sizes = {}
    for model, folder in model_files.installed("browser").values():
        to_model = web / "models" / model.id
        to_model.mkdir(parents=True)
        for name, file in model.files.items():  # in parts, which worker.js joins
            sizes[f"{model.id}/{name}"] = file.size
            content = (folder / name).read_bytes()
            for start in range(0, file.size, LARGEST):
                part = to_model / f"{name}.{start // LARGEST}"
                part.write_bytes(content[start : start + LARGEST])
    headers = TestClient(app.create_app()).get("/").headers
    lines = ["/*", *(f"  {k}: {v}" for k, v in headers.items() if k not in _OF_THE_FILE)]
    # These have a name of their own for every content. Only pages have a policy.
    lines += ["/assets/*", "  ! content-security-policy", "  ! cache-control"]
    lines += ["  cache-control: public, max-age=31536000, immutable"]
    (web / "_headers").write_text("\n".join(lines) + "\n")
    status = AuthStatus(
        needs_setup=False, sso=False, mail=False, public_url="", version=app.VERSION, demo=True
    )
    (to / "status.json").write_text(status.model_dump_json())
    (to / "models.json").write_text(json.dumps({"part": LARGEST, "sizes": sizes}))


if __name__ == "__main__":
    write(Path(sys.argv[1]))
