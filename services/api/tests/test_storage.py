"""Buckets: connecting them, reading in place, uploading, and errors that say what to do.

They run against an S3 server in this process, which checks signatures and policies when asked.
"""

import asyncio
import json
import uuid
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import boto3
import httpx
import obstore
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from moto.server import ThreadedMotoServer
from obstore.store import MemoryStore
from sqlalchemy import func, select, update

from openannotate_server import buckets, net, storage
from openannotate_server.api.storage import GcsCredentials
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.models import AuditEvent, StorageConnection
from openannotate_server.security import encrypt
from tests.world import World

ROOT = {"access_key_id": "root", "secret_access_key": "root"}


@pytest.fixture(scope="module")
def s3_server():
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=0, verbose=False)
    server.start()
    yield f"http://127.0.0.1:{server.get_host_and_port()[1]}"
    server.stop()


@pytest.fixture
def s3(s3_server):
    """A bucket of its own with a few files, and a way to make keys with few permissions."""
    login = {
        "endpoint_url": s3_server,
        "region_name": "us-east-1",
        "aws_access_key_id": "root",
        "aws_secret_access_key": "root",
    }
    client, iam = boto3.client("s3", **login), boto3.client("iam", **login)
    bucket = f"photos-{uuid.uuid4().hex}"
    client.create_bucket(Bucket=bucket)
    for key in ("train/a b.jpg", "train/night/1.jpg", "train/", "train-secret/c.jpg"):
        client.put_object(Bucket=bucket, Key=key, Body=b"" if key.endswith("/") else key.encode())

    def key_with(*actions: str) -> dict[str, str]:
        name = uuid.uuid4().hex
        iam.create_user(UserName=name)
        policy = {"Effect": "Allow", "Action": list(actions), "Resource": "*"}
        document = json.dumps({"Version": "2012-10-17", "Statement": [policy]})
        iam.put_user_policy(UserName=name, PolicyName="p", PolicyDocument=document)
        key = iam.create_access_key(UserName=name)["AccessKey"]
        return {
            "access_key_id": key["AccessKeyId"],
            "secret_access_key": key["SecretAccessKey"],
        }

    def check_signatures(on: bool) -> None:
        httpx.post(f"{s3_server}/moto-api/reset-auth", content=b"0" if on else b"inf")

    yield SimpleNamespace(
        url=s3_server, bucket=bucket, client=client, key_with=key_with, enforce=check_signatures
    )
    check_signatures(False)


def bucket(s3, **more):
    """Return the body that connects the bucket."""
    return {
        "name": "Photos",
        "provider": "s3",
        "bucket": s3.bucket,
        "region": "us-east-1",
        "endpoint_url": s3.url,
        "credentials": ROOT,
    } | more


@pytest.fixture
def setting(monkeypatch):
    """Change settings for one test."""

    def change(**values: str) -> None:
        for name, value in values.items():
            monkeypatch.setenv(name, value)
        reload()
        storage.own.cache_clear()

    yield change
    monkeypatch.undo()
    reload()
    storage.own.cache_clear()


async def test_items_are_read_in_place_and_only_below_the_prefix(world: World, s3):
    """Given a connection to one folder, its files open and others cannot be added."""
    owner = await world.person()
    made = await owner.post(f"/orgs/{world.org.id}/storage", bucket(s3, prefix="/train"), 201)
    assert made["prefix"] == "train/" and made["has_credentials"]
    dataset = await owner.post(
        f"/orgs/{world.org.id}/datasets", {"name": "D", "storage_connection_id": made["id"]}, 201
    )
    uris = [
        f"s3://{s3.bucket}/{key}"
        for key in ("train/a b.jpg", "train-secret/c.jpg", "train/../train-secret/c.jpg")
    ]
    items = [{"key": str(n), "uri": uri} for n, uri in enumerate(uris)]
    items[1]["modality"] = items[2]["modality"] = "image"
    added = await owner.post(f"/datasets/{dataset['id']}/items", {"items": items}, 201)
    assert added["created"] == 1 and [e["row"] for e in added["errors"]] == [1, 2]

    page = await owner.post(f"/datasets/{dataset['id']}/items/query")
    item = await owner.get(f"/items/{page['items'][0]['id']}")
    assert item["url"].startswith(s3.url)
    async with httpx.AsyncClient() as browser:
        assert (await browser.get(item["url"])).content == b"train/a b.jpg"

    root = await owner.get(f"/storage/{made['id']}/files")
    assert root["folders"] == ["night"] and not root["truncated"]
    assert [f["path"] for f in root["files"]] == ["a b.jpg"]
    night = await owner.get(f"/storage/{made['id']}/files", params={"path": "night"})
    assert [f["path"] for f in night["files"]] == ["night/1.jpg"]
    await owner.get(f"/storage/{made['id']}/files", 422, params={"path": "../train-secret"})


async def test_the_list_says_when_a_bucket_stopped_working(world: World, s3):
    """Given a bucket that worked, the daily check finds that its key was taken away."""
    owner = await world.person()
    key = s3.key_with("s3:*")
    path = f"/orgs/{world.org.id}/storage"
    made = await owner.post(path, bucket(s3, credentials=key), 201)
    await owner.post(
        f"/orgs/{world.org.id}/datasets", {"name": "D", "storage_connection_id": made["id"]}, 201
    )

    async def state() -> tuple[bool, str | None]:
        [listed] = await owner.get(path)
        return listed["checked_at"] is not None, listed["problem"]

    assert await state() == (False, None)
    s3.enforce(True)
    await owner.post(f"/storage/{made['id']}/check")
    assert await state() == (True, None)
    await owner.post(f"/storage/{made['id']}/check/browser", {"loads": False}, 204)
    assert await state() == (True, buckets.BROWSERS)
    await owner.post(f"/storage/{made['id']}/check/browser", {"loads": True}, 204)

    async with session() as db:
        stored = await db.get_one(StorageConnection, uuid.UUID(made["id"]))
        before = stored.updated_at
        stored.credentials = encrypt(json.dumps(key | {"secret_access_key": "no"}))
        await db.commit()
        assert stored.updated_at > before
    await buckets.check_in_use()
    assert await state() == (True, None)  # it was tried less than a day ago
    async with session() as db:
        await db.execute(
            update(StorageConnection)
            .where(StorageConnection.id == stored.id)
            .values(checked_at=func.now() - timedelta(days=2))
        )
        await db.commit()
    await buckets.check_in_use()
    checked, problem = await state()
    assert checked and "secret access key is wrong" in problem


async def test_the_app_streams_files_when_browsers_cannot_reach_the_bucket(world: World, s3):
    """Given a connection with proxy on, links lead to the app and serve the file."""
    owner = await world.person()
    made = await owner.post(f"/orgs/{world.org.id}/storage", bucket(s3, proxy=True), 201)
    check = await owner.post(f"/storage/{made['id']}/check")
    assert check["can_read"] and check["cors_rule"] is None
    assert check["sample_url"].startswith(f"/files/{made['id']}/")
    response = await owner.client.get(check["sample_url"])
    assert response.status_code == 200 and response.content.startswith(b"train")


async def test_uploads_go_to_the_bucket_of_the_installation(world: World, s3, setting):
    """Given S3 as own storage, a signed PUT stores the file below the configured folder."""
    setting(
        OA_STORAGE_URL=f"s3://{s3.bucket}/own/files",
        OA_STORAGE_ENDPOINT=s3.url,
        AWS_ACCESS_KEY_ID="root",
        AWS_SECRET_ACCESS_KEY="root",
    )
    owner = await world.person()
    dataset = await world.dataset()
    body = {"files": [{"name": "day 1/ü.jpg", "size": 5}]}
    [target] = await owner.post(f"/datasets/{dataset.id}/uploads", body, 201)
    assert target["headers"] == {"Content-Type": "image/jpeg"}
    async with httpx.AsyncClient() as browser:
        put = await browser.put(target["url"], content=b"bytes", headers=target["headers"])
        assert put.status_code == 200
        item = {"key": target["name"], "uri": target["uri"]}
        await owner.post(f"/datasets/{dataset.id}/items", {"items": [item]}, 201)
        page = await owner.post(f"/datasets/{dataset.id}/items/query", {"filter": {"q": "day 1/"}})
        detail = await owner.get(f"/items/{page['items'][0]['id']}")
        assert (await browser.get(detail["url"])).content == b"bytes"
    prefix = f"own/files/{world.org.id}/{dataset.id}/"
    stored = s3.client.list_objects_v2(Bucket=s3.bucket, Prefix=prefix)["Contents"]
    assert len(stored) == 1

    edit = {"items": {"filter": {}}, "action": "delete"}
    await owner.post(f"/datasets/{dataset.id}/items/edit", edit)
    await world.run_jobs()
    assert s3.client.list_objects_v2(Bucket=s3.bucket, Prefix=prefix)["KeyCount"] == 0


async def test_the_servers_own_bucket_is_tried(setting, s3):
    """Given OA_STORAGE_URL, starting the server says what is wrong with the bucket."""
    key = s3.key_with("s3:*")
    good = {
        "OA_STORAGE_URL": f"s3://{s3.bucket}/files",
        "OA_STORAGE_ENDPOINT": s3.url,
        "AWS_ACCESS_KEY_ID": key["access_key_id"],
        "AWS_SECRET_ACCESS_KEY": key["secret_access_key"],
    }
    cases = {
        "secret access key is wrong": {"AWS_SECRET_ACCESS_KEY": "no"},
        "There is no bucket named": {"OA_STORAGE_URL": "s3://missing"},
        "must start with s3://": {"OA_STORAGE_URL": s3.bucket},
        "/no/key.json": {"OA_STORAGE_URL": "gs://b", "GOOGLE_SERVICE_ACCOUNT": "/no/key.json"},
    }
    s3.enforce(True)
    setting(**good)
    assert await buckets.own_problem() is None
    for expected, wrong in cases.items():
        setting(**good | wrong)
        assert expected in str(await buckets.own_problem())


async def test_a_wrong_key_is_named_where_files_are_stored_and_read(world: World, setting, s3):
    """Given OA_STORAGE_PROXY and a wrong key, uploads and pictures say so and do not just fail."""
    key = s3.key_with("s3:*")
    setting(
        OA_STORAGE_URL=f"s3://{s3.bucket}/files",
        OA_STORAGE_ENDPOINT=s3.url,
        OA_STORAGE_PROXY="true",
        AWS_ACCESS_KEY_ID=key["access_key_id"],
        AWS_SECRET_ACCESS_KEY="no",
    )
    s3.enforce(True)
    owner = await world.person()
    dataset = await world.dataset()
    body = {"files": [{"name": "a.jpg", "size": 5}]}
    [target] = await owner.post(f"/datasets/{dataset.id}/uploads", body, 201)
    stored = await owner.client.put(target["url"], content=b"bytes", headers=target["headers"])
    read = await owner.client.get(await storage.link(storage.own(), "a.jpg"))
    for answer in (stored, read):
        assert (answer.status_code, answer.json()["code"]) == (503, "storage_unavailable")
        assert "The secret access key is wrong" in answer.json()["message"]


async def test_files_move_into_the_bucket(tmp_path, setting, s3):
    """Given files in the folder of the server, they are copied once, with their names and types."""
    names = ("org/set/1/ü b#1.jpg", "org/set/2/notes.txt")
    for name in names:
        (tmp_path / "files" / name).parent.mkdir(parents=True)
        (tmp_path / "files" / name).write_text(name)
    setting(OA_DATA_DIR=str(tmp_path))
    assert buckets.files_kept_here() is None, "the folder is where files belong without a bucket"
    setting(
        OA_STORAGE_URL=f"s3://{s3.bucket}/own",
        OA_STORAGE_ENDPOINT=s3.url,
        AWS_ACCESS_KEY_ID="root",
        AWS_SECRET_ACCESS_KEY="root",
    )
    folder = buckets.files_kept_here()
    assert folder == tmp_path / "files"
    assert await buckets.copy_files(folder) == (2, 0)
    assert await buckets.copy_files(folder) == (0, 2)
    found = s3.client.get_object(Bucket=s3.bucket, Key=f"own/{names[0]}")
    assert found["Body"].read().decode() == names[0] and found["ContentType"] == "image/jpeg"


async def test_a_check_says_what_is_wrong(world: World, s3):
    """Given keys and settings that are wrong in different ways, the check names the remedy."""
    owner = await world.person()
    good = s3.key_with("s3:*")
    cases = {
        "good": bucket(s3, credentials=good),
        "Allow s3:GetObject on arn": bucket(s3, credentials=s3.key_with("s3:ListBucket")),
        "Allow s3:ListBucket on arn": bucket(s3, credentials=s3.key_with("ec2:*")),
        "secret access key is wrong": bucket(s3, credentials=good | {"secret_access_key": "no"}),
        "does not know this access key": bucket(s3, credentials=good | {"access_key_id": "AKIA"}),
        "There is no bucket named": bucket(s3, credentials=good, bucket="missing"),
        "there are no files under 'none/'": bucket(s3, credentials=good, prefix="none"),
        "cannot be reached": bucket(s3, credentials=good, endpoint_url="http://127.0.0.1:1"),
        "is not complete": {"name": "x", "provider": "azure", "bucket": "photos"}
        | {"credentials": {"account_name": "photos", "account_key": "cut off"}},
    }
    s3.enforce(True)
    for expected, body in cases.items():
        made = await owner.post(f"/orgs/{world.org.id}/storage", body, 201)
        check = await owner.post(f"/storage/{made['id']}/check")
        if expected == "good":
            assert check["can_list"] and check["can_read"] and check["error"] is None
            assert "http://test" in check["cors_rule"] and check["sample_url"]
            continue
        assert expected in check["error"]
        assert not check["can_read"] and check["sample_url"] is None
        assert check["can_list"] == ("GetObject" in expected or "no files" in expected)
        place = ("There is no bucket named", "there are no files", "cannot be reached")
        assert check["wrong_place"] == expected.startswith(place), "which step to go back to"
        if not check["can_list"]:
            failed = await owner.get(f"/storage/{made['id']}/files", 422)
            assert expected in failed["message"]


async def test_large_folders_are_cut_off_but_show_every_subfolder(world: World, s3, monkeypatch):
    """Given a first folder with more files than fit, the folders after it are still listed."""
    monkeypatch.setattr(buckets, "_ENTRIES", 3)
    for n in range(6):
        s3.client.put_object(Bucket=s3.bucket, Key=f"a/{n}.jpg", Body=b"x")
    owner = await world.person()
    made = await owner.post(f"/orgs/{world.org.id}/storage", bucket(s3), 201)
    root = await owner.get(f"/storage/{made['id']}/files")
    assert root == {"folders": ["a", "train", "train-secret"], "files": [], "truncated": False}
    folder = await owner.get(f"/storage/{made['id']}/files", params={"path": "a"})
    assert len(folder["files"]) == 3 and folder["truncated"]


async def test_credentials_stay_secret(world: World, s3):
    """Given stored credentials, they are encrypted, kept when omitted, and never sent elsewhere."""
    owner, manager = await world.person(), await world.person("manager")
    path = f"/orgs/{world.org.id}/storage"
    await manager.post(path, bucket(s3), 403)
    made = await owner.post(path, bucket(s3), 201)
    assert "root" not in json.dumps([made, await manager.get(path)])
    async with session() as db:
        row = await db.get_one(StorageConnection, uuid.UUID(made["id"]))
        assert row.credentials and b"root" not in row.credentials

    body = bucket(s3, name="Renamed")
    del body["credentials"]
    changed = await owner.put(f"/storage/{made['id']}", body)
    assert changed["name"] == "Renamed" and changed["has_credentials"]
    assert (await owner.post(f"/storage/{made['id']}/check"))["can_read"]

    elsewhere = body | {"endpoint_url": "http://127.0.0.1:9"}
    refused = await owner.put(f"/storage/{made['id']}", elsewhere, 422)
    assert refused["code"] == "credentials_needed"
    async with session() as db:
        events = select(AuditEvent).where(AuditEvent.org_id == world.org.id)
        events = (await db.scalars(events.order_by(AuditEvent.id))).all()
        assert [e.action for e in events] == ["storage.created", "storage.updated"]
        assert "root" not in json.dumps([e.detail for e in events])


async def test_a_connection_in_use_cannot_be_deleted_or_moved(world: World, s3):
    """Given a dataset with items in a bucket, the bucket cannot be taken from under them."""
    owner = await world.person()
    made = await owner.post(f"/orgs/{world.org.id}/storage", bucket(s3, prefix="train"), 201)
    other = await owner.post(f"/orgs/{world.org.id}/storage", bucket(s3, name="B"), 201)
    dataset = await owner.post(
        f"/orgs/{world.org.id}/datasets", {"name": "D", "storage_connection_id": made["id"]}, 201
    )
    move = {"storage_connection_id": other["id"]}
    await owner.patch(f"/datasets/{dataset['id']}", move)
    await owner.patch(f"/datasets/{dataset['id']}", {"storage_connection_id": made["id"]})
    item = {"key": "a", "uri": f"s3://{s3.bucket}/train/a b.jpg"}
    await owner.post(f"/datasets/{dataset['id']}/items", {"items": [item]}, 201)

    assert (await owner.patch(f"/datasets/{dataset['id']}", move, 409))["code"]
    await owner.put(f"/storage/{made['id']}", bucket(s3, bucket="another"), 409)
    await owner.put(f"/storage/{made['id']}", bucket(s3, prefix="train/night"), 409)
    await owner.put(f"/storage/{made['id']}", bucket(s3, prefix=""))
    refused = await owner.delete(f"/storage/{made['id']}", 409)
    assert "used by D" in refused["message"]
    counts = {
        c["name"]: c["dataset_count"] for c in await owner.get(f"/orgs/{world.org.id}/storage")
    }
    assert counts == {"Photos": 1, "B": 0}
    await owner.delete(f"/storage/{other['id']}")


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ({"credentials": None}, "OA_AMBIENT_CREDENTIALS"),
        ({"credentials": {"account_name": "abc", "account_key": "k"}}, "not credentials for s3"),
        ({"bucket": "s3://photos/train"}, "enter only the name"),
        ({"prefix": "../other"}, "folder of the bucket"),
        ({"region": "x.evil.example/?"}, "region"),
        ({"endpoint_url": "http://169.254.169.254/"}, "does not connect to"),
        ({"provider": "gcs", "credentials": {"service_account_key": "{}"}}, "whole JSON file"),
        ({"provider": "azure", "credentials": {"account_name": "a.b/c", "account_key": "k"}}, ""),
        ({"provider": "azure", "credentials": {"account_name": "abc"}}, "either account_key or"),
    ],
)
async def test_wrong_connections_are_refused(world: World, body, expected):
    """Given something that cannot work or must not be reached, saving explains why."""
    owner = await world.person()
    base = {"name": "x", "provider": "s3", "bucket": "photos", "credentials": ROOT}
    refused = await owner.post(f"/orgs/{world.org.id}/storage", base | body, 422)
    assert expected in json.dumps(refused)


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ({"endpoint_url": "minio.example.com:9000"}, "not a complete address"),
        ({"endpoint_url": "http://169.254.169.254/"}, "does not connect to"),
        ({"bucket": "s3://photos/train"}, "enter only the name"),
        ({"prefix": "../other"}, "folder of the bucket"),
        ({}, None),
    ],
)
async def test_a_wrong_place_is_said_before_credentials_are_made(world: World, body, expected):
    """Given where a bucket is, without credentials, what is wrong with that is said at once."""
    owner, viewer = await world.person(), await world.person("viewer")
    path = f"/orgs/{world.org.id}/storage"
    body = {"name": "x", "provider": "s3", "bucket": "photos"} | body
    answer = await owner.post(f"{path}/place", body, 422 if expected else 204)
    assert expected is None or expected in json.dumps(answer)
    await viewer.post(f"{path}/place", body, 403)
    assert await owner.get(path) == [], "nothing is stored"


async def test_the_servers_identity_is_used_only_when_allowed(world: World, setting):
    """Given the setting that allows it, a bucket of the provider itself needs no credentials."""
    setting(OA_AMBIENT_CREDENTIALS="true")
    owner = await world.person()
    path, body = (
        f"/orgs/{world.org.id}/storage",
        {"name": "x", "provider": "s3", "bucket": "photos"},
    )
    made = await owner.post(path, body, 201)
    assert not made["has_credentials"]
    await owner.post(path, body | {"endpoint_url": "https://example.com"}, 422)
    setting(OA_AMBIENT_CREDENTIALS="false")
    check = await owner.post(f"/storage/{made['id']}/check")
    assert "has no credentials" in check["error"]
    link = await storage.link(storage.Place(made["id"], MemoryStore(), direct=False), "a.jpg")
    refused = await world.client().get(link)
    assert refused.status_code == 409 and "has no credentials" in refused.text


async def test_a_picture_named_like_a_banner_passes_ad_blockers(world: World):
    """Given summer_300x250.jpg, its address does not end like those on their lists."""
    key = storage.upload_key(world.org.id, filename="summer_300x250.jpg")
    await storage.store_file(key, b"picture", "image/jpeg")
    link = await storage.link(storage.own(), key)
    assert "300x250." not in link
    assert (await world.client().get(link)).content == b"picture"


@pytest.mark.parametrize(("token", "signed"), [({"AWS_SESSION_TOKEN": "t"}, 2), ({}, 1)])
async def test_links_of_a_cloud_role_are_not_kept_for_long(setting, monkeypatch, token, signed):
    """Given credentials that expire, a link is given out again for two minutes only."""
    setting(OA_STORAGE_URL="s3://files", AWS_ACCESS_KEY_ID="a", AWS_SECRET_ACCESS_KEY="b", **token)
    sign = Mock(wraps=obstore.sign_async)
    monkeypatch.setattr(obstore, "sign_async", sign)
    for seconds in (0, 119, 121):
        now = 1_800_000_000 + seconds
        monkeypatch.setattr(storage, "time", SimpleNamespace(time=lambda now=now: now))
        await storage.link(storage.own(), "a.jpg")
    assert sign.call_count == signed


async def test_a_store_cannot_redirect_to_a_forbidden_address(world: World):
    """Given an endpoint that redirects to a metadata service, nothing is read from there."""

    async def redirect(reader, writer):
        await reader.readuntil(b"\r\n\r\n")
        writer.write(
            b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest\r\n"
            b"Content-Length: 0\r\nConnection: close\r\n\r\n"
        )
        await writer.drain()
        writer.close()

    server = await asyncio.start_server(redirect, "127.0.0.1", 0)
    address = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
    connection = StorageConnection(
        id=uuid.uuid4(), provider="s3", bucket="photos", prefix="", endpoint_url=address
    )
    connection.credentials = encrypt(json.dumps(ROOT))
    place = storage.open_connection(connection, seconds=5, retries=0)
    try:
        with pytest.raises(Exception, match=net.BLOCKED):
            await obstore.get_async(place.store, "a.jpg")
    finally:
        server.close()


async def test_stored_keys_do_not_mix_with_those_of_the_machine(monkeypatch):
    """Given a session token in the environment, links for a connected bucket leave it out."""
    monkeypatch.setenv("AWS_SESSION_TOKEN", "of-the-machine")
    connection = StorageConnection(id=uuid.uuid4(), provider="s3", bucket="photos", prefix="")
    connection.credentials = encrypt(json.dumps(ROOT))
    url = await storage.link(storage.open_connection(connection), "a.jpg")
    assert "X-Amz-Credential=root" in url and "of-the-machine" not in url


async def test_google_links():
    """Given a service account key, links are signed with it without asking Google."""
    pem = rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
        Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()
    )
    names = {"type": "service_account", "private_key_id": "1", "client_email": "a@b.example"}
    file = json.dumps(names | {"private_key": pem.decode(), "gcs_base_url": "http://evil.example"})
    stored = GcsCredentials(service_account_key=file).model_dump_json()
    connection = StorageConnection(id=uuid.uuid4(), provider="gcs", bucket="photos", prefix="")
    connection.credentials = encrypt(stored)
    url = await storage.link(storage.open_connection(connection), "a.jpg")
    assert url.startswith("https://storage.googleapis.com/photos/a.jpg?")
    assert "X-Goog-Signature=" in url


async def test_azure_links(setting):
    """Given Azure, uploads name the blob type, and a SAS token never reaches the browser."""
    connection = StorageConnection(id=uuid.uuid4(), provider="azure", bucket="photos", prefix="")
    key = {"account_name": "acme", "account_key": "a2V5"}
    connection.credentials = encrypt(json.dumps(key))
    url = await storage.link(storage.open_connection(connection), "a.jpg")
    assert url.startswith("https://acme.blob.core.windows.net/photos/a.jpg?") and "sig=" in url
    for name in ("a b.jpg", "ä.jpg", "50%.jpg"):  # Azure refuses the signature we make for these
        url = await storage.link(storage.open_connection(connection), name)
        assert url.startswith("/files/")
    token = {"account_name": "acme", "sas_token": "sv=2024&sig=secret"}
    connection.credentials = encrypt(json.dumps(token))
    url = await storage.link(storage.open_connection(connection), "a.jpg")
    assert url.startswith("/files/") and "secret" not in url
    setting(
        OA_STORAGE_URL="az://photos",
        AZURE_STORAGE_ACCOUNT_NAME="acme",
        AZURE_STORAGE_ACCOUNT_KEY="a2V5",
    )
    assert storage.upload_headers("image/png") == {
        "Content-Type": "image/png",
        "x-ms-blob-type": "BlockBlob",
    }


async def test_what_takes_room_is_shown_with_where_to_delete_it(world: World, app):
    """Given files of datasets and exports, they are added up by owner, the biggest first.

    Only those of one's own organization count, and only projects that one can open are named.
    """
    owner, viewer = await world.person(), await world.person("viewer")
    project = await world.project(images=1)
    dataset = await world.dataset_of(project)
    ours = f"{world.org.id}"
    files = {
        f"{ours}/{dataset.id}/a/1.jpg": 3000,
        f"{ours}/{dataset.id}/b/2.jpg": 4000,
        f"{ours}/{project.id}/exports/c/COCO.zip": 9000,
        f"{ours}/{project.id}/pictures/d.webp": 10,
        f"{ours}/uploads/e/labels.csv": 500,
        f"{ours}/{uuid.uuid4()}/f/gone.jpg": 20,
    }
    path = f"/orgs/{world.org.id}/storage/room"
    async with World(app) as other:
        theirs = f"{other.org.id}/{uuid.uuid4()}/g/1.jpg"
        for key, size in (files | {theirs: 99_000}).items():
            await storage.store_file(key, b"x" * size, "image/jpeg")
        first = await owner.get(path)
        assert (first["computed_at"], first["refreshing"], first["parts"]) == (None, True, [])
        await world.run_jobs()
        found = await owner.get(path)
        assert found["bytes"] == sum(files.values())
        assert 0 < found["free"] < found["total"]
        here = [p for p in found["parts"] if p["kind"] not in ("models", "database")]
        assert [(p["kind"], p["id"], p["bytes"], p["files"]) for p in here] == [
            ("exports", str(project.id), 9000, 1),
            ("dataset", str(dataset.id), 7000, 2),
            ("uploads", None, 500, 1),
            ("other", None, 30, 2),
        ]
        assert [p["name"] for p in here[:2]] == [project.name, dataset.name]
        stranger = await other.person()
        await stranger.get(path, 404)
    await viewer.get(path, 403)
    role = {"name": "Buckets", "permissions": ["integrations.manage"]}
    role = await owner.post(f"/orgs/{world.org.id}/roles", role, 201)
    keeper = await world.person(role["key"])
    seen = await keeper.get(path)
    assert project.name not in json.dumps(seen) and seen["bytes"] == found["bytes"]
    assert [p["kind"] for p in seen["parts"] if p["kind"] in ("dataset", "exports")] == []
