"""In a Space of Hugging Face: frames, signing in, and what outlives a restart."""

import subprocess

import pytest

from openannotate_server import app as app_module
from openannotate_server import config, spaces
from openannotate_server.app import create_app
from openannotate_server.db import session
from tests.providers import CLIENT_ID, CLIENT_SECRET, OidcProvider, one
from tests.test_sso import me, sign_in
from tests.world import World

SPACE = {
    "SPACE_ID": "ada/labels",
    "SPACE_HOST": "ada-labels.hf.space,labels.example.com",
    "SPACE_AUTHOR_NAME": "ada",
    "SPACE_CREATOR_USER_ID": "maker",
}


@pytest.fixture
def space(monkeypatch, tmp_path):
    """The variables of a Space, and a home of its own."""
    for name, value in SPACE.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("HOME", str(tmp_path))
    yield
    monkeypatch.undo()
    config.reload()


def cookies_of(response) -> list[str]:
    return [c for c in response.headers.get_list("set-cookie") if c.startswith("oa_session")]


def as_in_https(browser):
    """Let a browser of these tests, which use plain HTTP, send its cookies nevertheless."""
    for cookie in browser.cookies.jar:
        cookie.secure = False
    return browser


async def signed_in(world: World) -> tuple:
    """Sign in with a password, and return the browser and the answer."""
    person = await world.person(password="correct horse battery")
    browser = world.client()
    body = {"email": person.user.email, "password": "correct horse battery"}
    return browser, await browser.post("/api/v1/auth/login", json=body)


async def test_nobody_else_shows_an_ordinary_installation_in_a_frame(monkeypatch, tmp_path):
    """Given no Space, no other site may frame a page, and its requests carry no session."""
    (tmp_path / "index.html").write_text("<p>app")
    monkeypatch.setattr(app_module, "WEB", tmp_path)
    async with World(create_app()) as world:
        page = await world.client().get("/projects")
        assert page.headers["x-frame-options"] == "SAMEORIGIN"
        assert "frame-ancestors 'self'" in page.headers["content-security-policy"]
        assert "huggingface" not in page.headers["content-security-policy"]
        browser, answer = await signed_in(world)
        [cookie] = cookies_of(answer)
        assert "SameSite=lax" in cookie and "Partitioned" not in cookie
        assert (await browser.get("/api/v1/auth/status")).json()["space"] is None


async def test_a_space_works_in_a_frame_of_huggingface(space, monkeypatch, tmp_path):
    """Given a Space, that one site may frame it, and the session stays within that frame."""
    (tmp_path / "index.html").write_text("<p>app")
    monkeypatch.setattr(app_module, "WEB", tmp_path)
    async with World(create_app()) as world:
        for path in ("/projects", "/api/v1/auth/status"):
            headers = (await world.client().get(path)).headers
            assert "x-frame-options" not in headers
            policy = headers["content-security-policy"]
            assert policy.endswith("frame-ancestors 'self' https://huggingface.co")
        browser, answer = await signed_in(world)
        plain, for_frames = cookies_of(answer)
        assert all(word in plain for word in ("SameSite=none", "Secure", "HttpOnly"))
        assert for_frames == f"{plain}; Partitioned"
        # Another site cannot use the cookie, even where a browser sends it along.
        patch = {"json": {"name": "x"}, "headers": {"Origin": "https://huggingface.co"}}
        refused = await as_in_https(browser).patch("/api/v1/me", **patch)
        assert refused.status_code == 403
        gone = cookies_of(await browser.post("/api/v1/auth/logout"))
        assert len(gone) == 2 and all("Max-Age=0" in cookie for cookie in gone)


def test_settings_follow_from_the_space(space, monkeypatch, tmp_path):
    """Given a Space, its address and a folder that can be written are used without being asked."""
    for name in ("OA_PUBLIC_URL", "FORWARDED_ALLOW_IPS"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("OA_DATA_DIR", "/data")  # what the image says
    spaces.use_settings()
    config.reload()
    assert config.cfg_get("server", "public_url") == "https://ada-labels.hf.space"
    assert config.data_dir() == tmp_path / "openannotate"
    assert spaces.database_folder() is None  # with everything else
    monkeypatch.setattr(spaces, "keeps_data", lambda: True)
    spaces.use_settings()
    assert spaces.os.environ["OA_DATA_DIR"] == "/data"
    assert spaces.database_folder() == tmp_path / "openannotate/postgres"


async def test_the_maker_of_a_space_owns_it(space, empty_installation, monkeypatch, app):
    """Given a new Space, its maker signs in as the owner, and strangers need an invitation."""
    async with OidcProvider() as hub, session() as db:
        monkeypatch.setenv("OPENID_PROVIDER_URL", hub.issuer)
        monkeypatch.setenv("OAUTH_CLIENT_ID", CLIENT_ID)
        monkeypatch.setenv("OAUTH_CLIENT_SECRET", CLIENT_SECRET)
        await spaces.connect_sign_in(db)
        await spaces.connect_sign_in(db)  # at the next start
        world = World(app)
        status = (await world.client().get("/api/v1/auth/status")).json()
        assert not status["needs_setup"] and not status["space"]["keeps_data"]
        assert status["space"]["settings_url"].endswith("/spaces/ada/labels/settings")
        body = {"name": "Eve", "email": "eve@example.com", "password": "a" * 12}
        answer = await world.client().post("/api/v1/auth/setup", json=body | {"organization": "E"})
        assert answer.status_code == 409  # nobody is faster than the maker
        connection = {"start_url": status["space"]["sign_in_url"]}
        eve = {"sub": "eve", "email": "eve@example.com"}
        _, location = await sign_in(world, hub, connection, **eve)
        assert one(location)["sso_error"] == "not_invited"
        browser, location = await sign_in(
            world, hub, connection, sub="maker", email="ada@example.com"
        )
        assert location == "/"
        [org] = (await me(as_in_https(browser)))["organizations"]
        assert (org["name"], org["role"]) == ("ada", "owner")
        invited = {"emails": ["eve@example.com"], "role": "annotator"}
        path = f"/api/v1/orgs/{org['id']}/invitations"
        assert (await browser.post(path, json=invited)).is_success
        browser, _ = await sign_in(world, hub, connection, **eve)
        assert (await me(as_in_https(browser)))["organizations"][0]["role"] == "annotator"


async def test_nobody_owns_an_ordinary_installation_by_their_number(world: World, monkeypatch):
    """Given no Space, the variable that names its maker means nothing."""
    monkeypatch.setenv("SPACE_CREATOR_USER_ID", "maker")
    monkeypatch.setenv("OAUTH_CLIENT_ID", CLIENT_ID)
    async with OidcProvider() as provider:
        monkeypatch.setenv("OPENID_PROVIDER_URL", provider.issuer)
        owner = await world.person()
        body = {"name": "Okta", "config": provider.config(), "default_role": None}
        connection = await owner.post(f"/orgs/{world.org.id}/sso", body, 201)
        assert connection["default_role"] is None
        _, location = await sign_in(
            world, provider, connection, sub="maker", email="maker@example.com"
        )
        assert one(location)["sso_error"] == "not_invited"


def test_a_copy_in_the_bucket_brings_the_database_back(tmp_path):
    """Given a new disk after a restart, the database is as it was when last copied."""
    import pixeltable_pgserver as pgserver

    bucket = tmp_path / "bucket"
    bucket.mkdir()

    def ask(server, question: str) -> str:
        command = [str(server.bin_path / "psql"), "-XAtc", question, server.get_uri()]
        return subprocess.run(command, capture_output=True, text=True, check=True).stdout.strip()

    first = pgserver.get_server(tmp_path / "one")
    copies = spaces.Copies(first, bucket)
    copies.bring_back()  # there is none yet
    ask(first, "CREATE TABLE organizations (name text); INSERT INTO organizations VALUES ('Acme')")
    copies.make()
    made = (bucket / "database.dump").stat().st_mtime_ns
    copies.make()
    assert (bucket / "database.dump").stat().st_mtime_ns == made  # nothing changed
    with subprocess.Popen(
        [str(first.bin_path / "psql"), "-XAtq", first.get_uri()],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as person:

        def say(words: str) -> None:
            person.stdin.write(f"{words}\n")
            person.stdin.flush()
            person.stdout.readline()

        # Somebody who stays connected, and whose second change begins first and ends last.
        say("INSERT INTO organizations VALUES ('Borges') RETURNING name;")
        copies.make()
        say("BEGIN; INSERT INTO organizations VALUES ('Curie') RETURNING name;")
        ask(first, "INSERT INTO organizations VALUES ('Darwin')")
        copies.make()
        say("COMMIT; SELECT 'done';")
        copies.make()
        person.stdin.close()
    first.cleanup()

    second = pgserver.get_server(tmp_path / "two")
    names = "Acme Borges Curie Darwin"
    spaces.Copies(second, bucket).bring_back()
    assert ask(second, "SELECT string_agg(name, ' ') FROM organizations") == names
    spaces.Copies(second, bucket).bring_back()  # a database that is there wins
    second.cleanup()

    (bucket / "database.dump").write_bytes(b"half a file")
    third = pgserver.get_server(tmp_path / "three")
    with pytest.raises(SystemExit, match="cannot be read"):
        spaces.Copies(third, bucket).bring_back()
    assert (bucket / "database.dump").read_bytes() == b"half a file"
    third.cleanup()


async def test_a_key_also_comes_in_a_header_of_its_own(world: World):
    """Given a private Space, whose proxy reads Authorization, the key is sent beside it."""
    owner = await world.person()
    body = {"name": "k", "role": "manager"}
    key = (await owner.post(f"/orgs/{world.org.id}/api-keys", body, 201))["key"]
    program = world.client()
    program.headers.update({"Authorization": "Bearer hf_something", "X-API-Key": key})
    assert (await program.get(f"/api/v1/orgs/{world.org.id}/projects")).status_code == 200
