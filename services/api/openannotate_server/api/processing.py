"""Processing files again, after their cause of failure is gone. The work is in media/."""

from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import media  # noqa: F401  # registers the job that processes files
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.datasets import Affected
from openannotate_server.db import get_db
from openannotate_server.items import ItemFilter, Selection, process, selected
from openannotate_server.models import Dataset, Item, ItemState
from openannotate_server.schemas import In

router = APIRouter(tags=["data"])
Db = Annotated[AsyncSession, Depends(get_db)]


class ReprocessIn(In):
    """Which items to process again: those that failed, unless others are chosen."""

    items: Selection = Selection(filter=ItemFilter(state=ItemState.FAILED))


@router.post("/datasets/{dataset_id}/items/reprocess", status_code=202)
async def reprocess_items(
    body: ReprocessIn, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)], db: Db
) -> Affected:
    """Measure the files of items again. Text and chats that were added as content are left out."""
    again = await db.scalars(
        update(Item)
        .where(Item.id.in_(selected(grant.row.id, body.items)), Item.uri.is_not(None))
        .values(state=ItemState.PROCESSING, error=None, file_text=None)
        .returning(Item.id)
        .execution_options(synchronize_session=False)
    )
    item_ids = again.all()
    process(db, grant.row, item_ids)
    await db.commit()
    return Affected(count=len(item_ids))
