"""Builds organizations, people, data and projects for tests."""

import base64
import io
import secrets
import uuid
from collections import Counter
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import numpy as np
import obstore
from PIL import Image
from sqlalchemy import event, select, text

from openannotate_server import queue
from openannotate_server.alike import WAYS, Way
from openannotate_server.auth import COOKIE
from openannotate_server.db import engine, session
from openannotate_server.items import ItemIn, add_items, count_tasks_in
from openannotate_server.labels import Modality
from openannotate_server.models import (
    Annotation,
    Assignment,
    Dataset,
    DatasetMap,
    Item,
    ItemEmbedding,
    MapPoint,
    Membership,
    Ontology,
    OntologyVersion,
    Organization,
    Project,
    ProjectDataset,
    ProjectMember,
    Session,
    Task,
    User,
    new_id,
)
from openannotate_server.security import hash_password, hash_token
from openannotate_server.storage import own, upload_key

CARS = {
    "classes": [
        {
            "id": "car",
            "name": "Car",
            "color": "#2563EB",
            "kinds": ["bbox", "polygon"],
            "attributes": [
                {"id": "occluded", "name": "Occluded", "type": "boolean"},
            ],
        },
        {"id": "person", "name": "Person", "color": "#F97316", "kinds": ["bbox"]},
    ],
    "questions": [{"id": "blurry", "title": "Is it blurry?", "type": "boolean"}],
}


def box(x: float = 10, y: float = 10, class_id: str = "car", **more: Any) -> dict[str, Any]:
    """Return a bounding box annotation with a new id."""
    data = {"x": x, "y": y, "w": 50, "h": 40}
    return {"id": str(new_id()), "class_id": class_id, "kind": "bbox", "data": data} | more


class Visitor:
    """A browser on its own computer, in which nobody has to be signed in."""

    def __init__(self, client: httpx.AsyncClient) -> None:
        self.client = client

    async def call(self, method: str, path: str, expect: int = 200, **kwargs: Any) -> Any:
        """Call the API and return the decoded body, after checking the status."""
        response = await self.client.request(method, f"/api/v1{path}", **kwargs)
        assert response.status_code == expect, f"{response.status_code}: {response.text}"
        return response.json() if response.content else None

    async def get(self, path: str, expect: int = 200, **kwargs: Any) -> Any:
        return await self.call("GET", path, expect, **kwargs)

    async def post(self, path: str, json: Any = None, expect: int = 200, **kwargs: Any) -> Any:
        return await self.call("POST", path, expect, json=json or {}, **kwargs)

    async def put(self, path: str, json: Any = None, expect: int = 200, **kwargs: Any) -> Any:
        return await self.call("PUT", path, expect, json=json or {}, **kwargs)

    async def patch(self, path: str, json: Any = None, expect: int = 200, **kwargs: Any) -> Any:
        return await self.call("PATCH", path, expect, json=json or {}, **kwargs)

    async def delete(self, path: str, expect: int = 204, **kwargs: Any) -> Any:
        return await self.call("DELETE", path, expect, **kwargs)


class Person(Visitor):
    """Somebody with an account, and a client that is signed in as them."""

    def __init__(self, user: User, client: httpx.AsyncClient) -> None:
        super().__init__(client)
        self.user, self.id = user, user.id


class World:
    """One organization and what belongs to it."""

    def __init__(self, app: Any) -> None:
        self._app = app
        self._clients: list[httpx.AsyncClient] = []
        self.org: Organization

    async def __aenter__(self) -> "World":
        self.org = await self.add(Organization(name="Acme", slug=f"acme-{secrets.token_hex(6)}"))
        return self

    async def __aexit__(self, *_: object) -> None:
        for client in self._clients:
            await client.aclose()

    @staticmethod
    async def add[T](row: T) -> T:
        """Insert a row and return it."""
        async with session() as db:
            db.add(row)
            await db.commit()
        return row

    def client(self) -> httpx.AsyncClient:
        """Return a client that is not signed in, with an address of its own."""
        address = f"10.{secrets.randbelow(256)}.{secrets.randbelow(256)}.{secrets.randbelow(256)}"
        transport = httpx.ASGITransport(self._app, client=(address, 5000))
        client = httpx.AsyncClient(transport=transport, base_url="http://test")
        self._clients.append(client)
        return client

    def visitor(self) -> Visitor:
        """Return a browser in which nobody is signed in."""
        return Visitor(self.client())

    def program(self, key: str) -> Visitor:
        """Return a program that uses an API key."""
        client = self.client()
        client.headers["Authorization"] = f"Bearer {key}"
        return Visitor(client)

    async def person(
        self, role: str | None = "owner", name: str = "Ada", password: str | None = None
    ) -> Person:
        """Create an account, in this organization unless role is None, and sign it in."""
        email = f"{name.lower()}-{secrets.token_hex(6)}@example.com"
        password_hash = hash_password(password) if password else None
        user = await self.add(
            User(id=new_id(), email=email, name=name, password_hash=password_hash)
        )
        if role:
            await self.add(Membership(org_id=self.org.id, user_id=user.id, role=role))
        token = secrets.token_urlsafe()
        expires_at = datetime.now(UTC) + timedelta(days=1)
        await self.add(
            Session(user_id=user.id, token_hash=hash_token(token), expires_at=expires_at)
        )
        client = self.client()
        client.cookies.set(COOKIE, token)
        return Person(user, client)

    async def dataset(self, *contents: dict[str, Any], images: int = 0) -> Dataset:
        """Create a dataset with inline items, or with images that have no real file."""
        kinds = ["image"] * images + ["text" if "text" in c else "chat" for c in contents]
        counts = {"item_count": len(kinds), "modalities": dict(Counter(kinds))}
        dataset = await self.add(Dataset(org_id=self.org.id, name="Street", **counts))
        shared = {"org_id": self.org.id, "dataset_id": dataset.id}
        async with session() as db:
            for i in range(images):
                db.add(
                    Item(
                        **shared,
                        key=f"{i:05}.jpg",
                        modality="image",
                        media_type="image/jpeg",
                        uri=f"https://example.com/{i:05}.jpg",
                        width=640,
                        height=480,
                    )
                )
            for i, content in enumerate(contents):
                modality = "text" if "text" in content else "chat"
                db.add(
                    Item(
                        **shared,
                        key=f"{modality}-{i}",
                        modality=modality,
                        media_type="application/json",
                        content=content,
                    )
                )
            await db.commit()
        return dataset

    async def add_files(self, dataset: Dataset, files: dict[str, bytes | str]) -> dict[str, Item]:
        """Upload files, or link those given as an address, and return the items by key.

        The items are still to be processed: call run_jobs, and then items_of.
        """
        rows = []
        for name, data in files.items():
            uri = await self.upload(name, data) if isinstance(data, bytes) else data
            rows.append(ItemIn(key=name, uri=uri))
        async with session() as db:
            added = await add_items(db, await db.get_one(Dataset, dataset.id), rows)
            await db.commit()
        assert added.errors == []
        return await self.items_of(dataset)

    @staticmethod
    async def items_of(dataset: Dataset) -> dict[str, Item]:
        """Return the items of a dataset by key."""
        async with session() as db:
            items = await db.scalars(select(Item).where(Item.dataset_id == dataset.id))
            return {item.key: item for item in items}

    @staticmethod
    async def dataset_of(project: Project) -> Dataset:
        """Return the dataset that a project got its items from."""
        async with session() as db:
            found = select(Dataset).join(Item).join(Task).where(Task.project_id == project.id)
            return (await db.scalars(found.limit(1))).one()

    async def map_of(
        self,
        dataset: Dataset,
        places: Sequence[tuple[float, float]] = (),
        vectors: Sequence[Sequence[float]] = (),
        oddness: Sequence[int] = (),
        way: Way | None = None,
    ) -> tuple[DatasetMap, list[MapPoint]]:
        """Put the items of a dataset on a map, in the order of their names.

        Args:
            dataset: The items.
            places: Where they lie, from 0 to 1.
            vectors: What says how similar they are. The closest five of each go on the map.
            oddness: How unlike everything else they are, up to 255.
            way: How they were compared. By default what says most about them.
        """
        items = await self.items_of(dataset)
        count = len(items)
        way = way or WAYS[Modality(next(iter(items.values())).modality)][0]
        near = b""
        if len(vectors):
            unit = np.array(vectors) / np.linalg.norm(vectors, axis=1, keepdims=True)
            alike = unit @ unit.T - 9 * np.eye(count)
            near = np.argsort(-alike)[:, :5].astype("<u4").tobytes()
        at = np.array(places or [(0, 0)] * count) * 65535
        made = await self.add(
            DatasetMap(
                org_id=self.org.id,
                dataset_id=dataset.id,
                way=way,
                model="a model",
                count=count,
                aspect=1.5,
                regions=[],
                places=at.astype("<u2").tobytes(),
                region_of=bytes(2 * count),
                oddness=bytes(oddness or count),
                near=near,
            )
        )
        points = [
            MapPoint(map_id=made.id, n=n, item_id=items[key].id)
            for n, key in enumerate(sorted(items))
        ]
        async with session() as db:
            db.add_all(points)
            for point, vector in zip(points, vectors, strict=False):
                padded = [*vector, *[0] * (768 - len(vector))]
                more = {"dataset_id": dataset.id, "way": way, "model": made.model}
                db.add(ItemEmbedding(item_id=point.item_id, embedding=padded, **more))
            await db.commit()
        return made, points

    async def picture(self, item_id: uuid.UUID, picture: Image.Image) -> None:
        """Give an item a real image file."""
        out = io.BytesIO()
        picture.save(out, "PNG")
        uri = await self.upload(f"{item_id}.png", out.getvalue())
        async with session() as db:
            item = await db.get_one(Item, item_id)
            item.uri, (item.width, item.height) = uri, picture.size
            await db.commit()

    async def project(
        self,
        *people: Person,
        images: int = 3,
        contents: tuple[dict[str, Any], ...] = (),
        schema: dict[str, Any] | None = None,
        **workflow: Any,
    ) -> Project:
        """Create a project whose tasks are ready, with these people in it.

        A reviewer looks at everything unless the workflow says otherwise.
        """
        dataset = await self.dataset(*contents, images=0 if contents else images)
        modality = "image"
        if contents:
            modality = "text" if "text" in contents[0] else "chat"
        ontology = await self.add(Ontology(org_id=self.org.id, name="Cars", latest_version=1))
        version = await self.add(
            OntologyVersion(ontology_id=ontology.id, version=1, label_schema=schema or CARS)
        )
        project = await self.add(
            Project(
                org_id=self.org.id,
                name="Street signs",
                modality=modality,
                ontology_version_id=version.id,
                workflow={"review_percent": 100} | workflow,
            )
        )
        wanted = workflow.get("labels_per_item", 1)
        async with session() as db:
            for person in people:
                db.add(ProjectMember(project_id=project.id, user_id=person.id))
            items = await db.scalars(
                select(Item.id).where(Item.dataset_id == dataset.id).order_by(Item.key)
            )
            ids = items.all()
            for item_id in ids:
                db.add(
                    Task(
                        project_id=project.id,
                        item_id=item_id,
                        labels_wanted=wanted,
                        open_slots=wanted,
                    )
                )
            await count_tasks_in(db, project.id, dataset.id, len(ids))
            await db.commit()
        return project

    async def add_task(self, project: Project, item_id: uuid.UUID, **task: Any) -> Task:
        """Add an item of any dataset to a project."""
        async with session() as db:
            made = Task(project_id=project.id, item_id=item_id, **task)
            db.add(made)
            item = await db.get_one(Item, item_id)
            await count_tasks_in(db, project.id, item.dataset_id, 1)
            await db.commit()
            return made

    @staticmethod
    async def tasks_by_dataset(project_id: uuid.UUID | str) -> dict[uuid.UUID, int]:
        """Return how many items of each dataset a project has, as far as it is written down."""
        row = ProjectDataset
        query = select(row.dataset_id, row.task_count).where(row.project_id == project_id)
        async with session() as db:
            return dict((await db.execute(query)).all())

    async def labels(self, project: Project, *labels: dict[str, Any]) -> None:
        """Put labels on the first task of a project, as if somebody had submitted them."""
        async with session() as db:
            task_id = await db.scalar(select(Task.id).where(Task.project_id == project.id).limit(1))
            work = {"task_id": task_id, "project_id": project.id}
            assignment = Assignment(id=new_id(), **work, stage="annotate", state="submitted")
            db.add(assignment)
            await db.flush()
            db.add_all(
                Annotation(assignment_id=assignment.id, **work, **{"id": new_id(), **label})
                for label in labels
            )
            await db.commit()

    @staticmethod
    async def wrong_slots(project_id: uuid.UUID | str) -> list[dict[str, Any]]:
        """Return the tasks whose open_slots differ from what their assignments say."""
        query = text("""
            SELECT * FROM (
                SELECT t.id, t.state, t.labels_wanted, t.open_slots, CASE t.state
                    WHEN 'todo' THEN t.labels_wanted - count(a.id) FILTER (
                        WHERE a.stage = 'annotate'
                            AND a.state IN ('submitted', 'active', 'assigned', 'returned'))
                    WHEN 'review' THEN 1 - count(a.id) FILTER (
                        WHERE a.stage = 'review' AND a.state IN ('active', 'assigned'))
                    WHEN 'done' THEN 0
                    ELSE t.open_slots END AS expected
                FROM tasks t LEFT JOIN assignments a ON a.task_id = t.id
                WHERE t.project_id = :project_id AND t.gold IS NULL GROUP BY t.id
            ) counted WHERE open_slots <> expected
        """)
        async with session() as db:
            return [dict(r._mapping) for r in await db.execute(query, {"project_id": project_id})]

    async def upload(self, name: str, content: str | bytes) -> str:
        """Store a file as if somebody of this organization uploaded it, and return its uri."""
        key = upload_key(self.org.id, "uploads", filename=name)
        data = content.encode() if isinstance(content, str) else content
        await obstore.put_async(own().store, key, data)
        return f"upload://{key}"

    @staticmethod
    async def run_jobs() -> None:
        """Run every job that is due."""
        while await queue.run_one():
            pass


def connected(models: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Leave out the built-in model, which is listed first where its file is installed."""
    return [m for m in models if m["kind"] != "built-in"]


def uid(value: str) -> uuid.UUID:
    """Parse an id from a response."""
    return uuid.UUID(value)


def bits(*places: int, size: int = 2) -> str:
    """Write down points of a map as the web app does."""
    packed = bytearray(size)
    for n in places:
        packed[n // 8] |= 1 << n % 8
    return base64.b64encode(packed).decode()


@contextmanager
def statements() -> Iterator[list[str]]:
    """Note the SQL that is sent meanwhile, to see that it does not grow with the rows."""
    sent: list[str] = []

    def note(_connection, _cursor, statement, *_):
        sent.append(statement)

    event.listen(engine().sync_engine, "before_cursor_execute", note)
    try:
        yield sent
    finally:
        event.remove(engine().sync_engine, "before_cursor_execute", note)
