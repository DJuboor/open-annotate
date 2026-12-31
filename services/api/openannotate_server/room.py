"""What takes room in the storage of this installation, so people know what to delete.

Files of an organization are kept in folders by owner, see storage.upload_key. A job adds them up,
because there can be millions.
"""

import asyncio
import shutil
from collections import defaultdict
from pathlib import Path
from typing import Any

import obstore
from sqlalchemy import func, select

from openannotate_server.config import cfg_get, data_dir
from openannotate_server.db import session
from openannotate_server.models import Report
from openannotate_server.reports import Progress, computes
from openannotate_server.storage import own

KIND = "room"


def _of_folder(folder: Path) -> tuple[int, int]:
    sizes = [path.stat().st_size for path in folder.rglob("*") if path.is_file()]
    return sum(sizes), len(sizes)


@computes(KIND)
async def _measure(report: Report, progress: Progress) -> dict[str, Any]:
    """Add up the files of an organization by the dataset or project that they belong to."""
    sums: defaultdict[tuple[str, str], list[int]] = defaultdict(lambda: [0, 0])
    read = 0
    async for chunk in obstore.list(own().store, prefix=f"{report.org_id}/", chunk_size=10_000):
        for file in chunk:
            _, owner, *rest = file["path"].split("/")
            part = "exports" if rest[0] == "exports" else "files"
            of_part = sums[owner, part]
            of_part[0] += file["size"]
            of_part[1] += 1
        read += len(chunk)
        await progress(0, f"{read:,} files looked at")
    result: dict[str, Any] = {
        "parts": [
            {"owner": owner, "part": part, "bytes": size, "files": files}
            for (owner, part), (size, files) in sums.items()
        ]
    }
    if cfg_get("storage", "url"):
        return result
    folder = data_dir()
    disk = await asyncio.to_thread(shutil.disk_usage, folder)
    size, files = await asyncio.to_thread(_of_folder, folder / "models")
    result |= {"free": disk.free, "total": disk.total, "models": {"bytes": size, "files": files}}
    if (folder / "postgres").exists():
        async with session() as db:
            size = await db.scalar(select(func.pg_database_size(func.current_database())))
        result["database"] = size
    return result
