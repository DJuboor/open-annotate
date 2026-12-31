"""Paging through lists by id: page 10,000 is as fast as page 1, and rows never repeat."""

import uuid
from typing import Annotated, Any

from fastapi import Query
from pydantic import BaseModel
from sqlalchemy import Select
from sqlalchemy.ext.asyncio import AsyncSession


class Page[T](BaseModel):
    """One page of a list. Pass next as `after` to get the following page."""

    items: list[T]
    next: uuid.UUID | None = None


class PageQuery(BaseModel):
    """Which page to return."""

    after: uuid.UUID | None = None
    limit: int = Query(50, ge=1, le=500)


Paging = Annotated[PageQuery, Query()]


async def page_of(
    db: AsyncSession, query: Select[Any], id_column: Any, page: PageQuery, *, newest_first: bool
) -> tuple[list[Any], uuid.UUID | None]:
    """Run a query for one page. Returns the rows and the cursor of the next page."""
    if page.after:
        query = query.where(id_column < page.after if newest_first else id_column > page.after)
    query = query.order_by(id_column.desc() if newest_first else id_column).limit(page.limit + 1)
    rows = list((await db.execute(query)).unique().all())
    rows = [row[0] if len(row) == 1 else row for row in rows]
    if len(rows) <= page.limit:
        return rows, None
    last = rows[page.limit - 1]
    return rows[: page.limit], getattr(last, "id", None) or last[0].id
