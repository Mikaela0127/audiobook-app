"""The model, its keys and the test request, over the phone's API (models.py)."""
import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from audiobook import attribution, models, providers
from audiobook.app import Settings, create_app
from audiobook.auth import COOKIE_NAME
from audiobook.library import Library

TOKEN = "t" * 43
HOST = "laptop.example.ts.net"
KEY = "sk-" + "b" * 32
RELAY = {"format": "chat", "url": "https://relay.example.com/v1", "model": "m"}
RELAY_URL = "https://relay.example.com/v1/chat/completions"


class Phone:
    def __init__(self, client):
        self.http = client

    def get(self, path="/api/models"):
        return self.http.get(path)

    def post(self, path, body=None, **headers):
        return self.http.post("/api/models" + path, json=body, headers={"X-Audiobook-Client": "1", **headers})

    def keys(self, service="openai"):
        return self.get().json()["keys"][service]

    def add(self, key=KEY, name=None, **more):
        return self.post("/keys", {"provider": "openai", "key": key, "name": name, **more})


@pytest.fixture
def phone(tmp_path):
    app = create_app(Settings(root=tmp_path / "books", allowed_hosts=[HOST], run_worker=False), TOKEN)
    client = TestClient(app, base_url=f"https://{HOST}")
    client.cookies.set(COOKIE_NAME, TOKEN)
    return Phone(client)


@pytest.fixture
def desk(tmp_path):
    return models.ModelDesk(tmp_path, models.Keys(tmp_path))


def test_every_route_needs_the_token_and_the_client_header(phone, memory_keyring):
    body = {"provider": "openai", "key": KEY, "id": "gpt-6-luna"}
    paths = ("/choose", "/custom", "/keys", "/keys/x/use", "/keys/x/delete", "/test")
    for path in paths:
        assert phone.post(path, body, **{"X-Audiobook-Client": "0"}).status_code == 403
        assert phone.post(path, body, Origin="https://evil.example").status_code == 403
    phone.http.cookies.clear()
    assert phone.get().status_code == 401
    assert all(phone.post(path, body).status_code == 401 for path in paths)
    assert not memory_keyring


def test_a_new_key_never_replaces_another(phone, memory_keyring):
    assert phone.add(name=" 個人 ").status_code == 200
    r = phone.add("sk-" + "c" * 32, "公司")
    assert [(k["name"], k["active"]) for k in r.json()["keys"]["openai"]] == [("個人", False), ("公司", True)]
    assert sorted(memory_keyring.values()) == [KEY, "sk-" + "c" * 32]
    assert r.json() == phone.get().json() and r.headers["cache-control"] == "no-store"
    assert KEY not in r.text and "c" * 32 not in r.text
    assert phone.keys("deepseek") == []


def test_keys_are_write_only_and_stay_out_of_the_files(phone, tmp_path):
    phone.add(name="a")
    held = b"".join(p.read_bytes() for p in (tmp_path / "books").rglob("*") if p.is_file())
    assert b"openai-api-key#" in held and KEY.encode() not in held


def test_use_and_delete(phone, desk, tmp_path, memory_keyring):
    phone.add(name="one")
    phone.add("sk-" + "c" * 32, "two")
    keys = models.Keys(tmp_path / "books" / "_server")
    one, two = phone.keys()
    assert keys.load(providers.OPENAI) == "sk-" + "c" * 32
    r = phone.post(f"/keys/{one['id']}/use")
    assert [k["active"] for k in r.json()["keys"]["openai"]] == [True, False]
    assert keys.load(providers.OPENAI) == KEY
    # The key in use goes: no other one steps in by itself.
    left = phone.post(f"/keys/{one['id']}/delete").json()["keys"]["openai"]
    assert left == [{**two, "active": False}] and list(memory_keyring.values()) == ["sk-" + "c" * 32]
    with pytest.raises(providers.AttributionError, match="no_key"):
        keys.load(providers.OPENAI)
    for path in (f"/keys/{one['id']}/use", f"/keys/{one['id']}/delete", "/keys/nope/use"):
        assert (phone.post(path).status_code, phone.post(path).json()) == (404, {"error": "no_such_key"})
    assert phone.post(f"/keys/{two['id']}/use").status_code == 200
    assert keys.load(providers.OPENAI) == "sk-" + "c" * 32


def test_a_key_from_before_joins_the_list(phone, memory_keyring):
    memory_keyring["audiobook-app", "openai-api-key"] = KEY
    old, = phone.keys()
    assert old["active"] and old["name"] == "" and old["added"] is None
    phone.add("sk-" + "c" * 32)
    assert [k["active"] for k in phone.keys()] == [False, True] and phone.keys()[0]["id"] == old["id"]
    phone.post(f"/keys/{old['id']}/delete")
    assert len(phone.keys()) == 1 and ("audiobook-app", "openai-api-key") not in memory_keyring
    # Saved by an older version again, or by hand: listed, but the one in use stays.
    memory_keyring["audiobook-app", "openai-api-key"] = KEY
    assert sorted((k["name"], k["active"]) for k in phone.keys()) == [("", False), ("", True)]


def test_a_key_that_is_gone_never_takes_the_place_of_another(phone, memory_keyring):
    phone.add(name="gone")
    phone.add("sk-" + "c" * 32, "here")
    gone, here = phone.keys()
    del memory_keyring[next(k for k, v in memory_keyring.items() if v == KEY)]
    assert phone.post(f"/keys/{gone['id']}/use").json() == {"error": "no_such_key"}
    assert phone.keys() == [here] and here["active"]
    # The one in use is gone too: a key from before is then the one in use.
    memory_keyring.clear()
    memory_keyring["audiobook-app", "openai-api-key"] = KEY
    assert [(k["name"], k["active"]) for k in phone.keys()] == [("", True)]


def test_a_key_gone_from_the_keyring_is_not_listed(phone, memory_keyring):
    phone.add()
    memory_keyring.clear()
    assert phone.keys() == []
    assert phone.post("/test", {"provider": "openai", "id": "gpt-6-luna"}).json() == {"error": "no_key"}


def test_bad_keys(phone, memory_keyring):
    for bad in ("short", KEY + " x", KEY + "\n", [KEY], None, "k" * 513, "k" * 30 + "é"):
        assert phone.add(bad).json() == {"error": "bad_key"}
    for bad in ("nobody", "", None, ["openai"], {}, "custom"):
        assert phone.post("/keys", {"provider": bad, "key": KEY}).json() == {"error": "bad_model"}
    for bad in ("x" * 41, "a\nb", 5, ["a"], KEY, KEY[:20]):  # the last two: pasted into the wrong field
        assert phone.add(name=bad).json() == {"error": "bad_key_name"}
    assert phone.http.post("/api/models/keys", content=b"[1]", headers={
        "X-Audiobook-Client": "1", "Content-Type": "application/json"}).status_code == 422
    assert not memory_keyring


def test_at_most_twenty_keys_a_service(phone, monkeypatch):
    monkeypatch.setattr(models, "MAX_KEYS", 2)
    phone.add()
    phone.add()
    assert (phone.add().status_code, phone.add().json()) == (409, {"error": "too_many_keys"})
    assert phone.post("/keys", {"provider": "gemini", "key": KEY}).status_code == 200


def test_a_keyring_that_fails(tmp_path):
    def refuse(*_):
        raise OSError("contains " + KEY)

    desk = models.ModelDesk(tmp_path, models.Keys(tmp_path, lambda s, u: None, refuse, refuse))
    with pytest.raises(models.ModelError, match="key_not_saved"):
        desk.add_key({"provider": "openai", "key": KEY})
    assert desk.status()["keys"]["openai"] == []

    store = {}
    keys = models.Keys(tmp_path, lambda s, u: store.get(u), lambda s, u, k: store.__setitem__(u, k), refuse)
    keys.add(providers.OPENAI, KEY, "")
    with pytest.raises(models.ModelError, match="key_not_deleted"):
        keys.delete(keys.list(providers.OPENAI)[0]["id"])
    assert keys.load(providers.OPENAI) == KEY  # still there, still listed

    broken = models.ModelDesk(tmp_path, models.Keys(tmp_path, refuse, refuse, refuse))
    with pytest.raises(providers.AttributionError, match="no_key"):
        broken.client(providers.DEFAULT)
    model = providers.DEFAULT.describe()
    broken.name_key(model)  # a book's page still opens
    assert "api_key" not in model


def test_one_key_in_use_even_when_two_processes_add(tmp_path):
    a, b = models.Keys(tmp_path), models.Keys(tmp_path)
    a.add(providers.OPENAI, KEY, "a")
    b.add(providers.OPENAI, "sk-" + "c" * 32, "b")
    assert [k["active"] for k in a.list(providers.OPENAI)] == [False, True]
    with sqlite3.connect(tmp_path / models.KEYS_FILE) as db, pytest.raises(sqlite3.IntegrityError):
        db.execute("UPDATE keys SET active = 1")


def test_two_processes_find_the_old_key_at_once(tmp_path):
    store = {"openai-api-key": KEY}
    other = models.Keys(tmp_path, lambda s, u: store.get(u), None, None)
    raced = []

    def get(service, entry):
        if not raced:  # the other process is quicker, after this one has read the empty list
            raced.append(other.list(providers.OPENAI))
        return store.get(entry)

    found = models.Keys(tmp_path, get, None, None).list(providers.OPENAI)
    assert found == raced[0] and [k["active"] for k in found] == [True]


def test_choosing_a_model(phone, tmp_path):
    model = phone.get().json()
    assert (model["provider"], model["id"]) == ("deepseek", "deepseek-flash")
    assert set(model["keys"]) == {"deepseek", "openai", "gemini", "claude"}
    assert phone.post("/choose", {"provider": "openai", "id": "gpt-6-luna"}).json()["id"] == "gpt-6-luna"
    for bad in ({"provider": "openai", "id": "deepseek-flash"}, {"provider": "openai"}, {},
                {"provider": ["openai"], "id": {}}, {"provider": "custom", "id": "custom"}):
        assert (phone.post("/choose", bad).status_code, phone.post("/choose", bad).json()) == (400, {"error": "bad_model"})
    assert phone.get().json()["id"] == "gpt-6-luna"
    (tmp_path / "books/_server/attribution.json").write_text("{", encoding="utf-8")
    assert phone.get().json()["id"] == "deepseek-flash"  # damaged: the default


def test_the_users_own_model(phone, memory_keyring):
    for bad, code in (({}, "custom_format"), ({**RELAY, "url": "http://relay.example.com"}, "custom_url")):
        assert (phone.post("/custom", bad).status_code, phone.post("/custom", bad).json()) == (400, {"error": code})
    assert phone.get().json()["custom"] is None  # nothing was kept

    model = phone.post("/custom", RELAY).json()
    assert (model["provider"], model["id"], model["keys"]["custom"]) == ("custom", "custom", [])
    assert model["custom"]["url"] == RELAY_URL and model["choices"][-1]["accuracy"] is None
    key = {"provider": "custom", "key": "short-key", "url": RELAY_URL}
    assert phone.post("/keys", {**key, "key": "a b"}).json() == {"error": "bad_key"}
    assert phone.post("/keys", key).status_code == 200
    (_, entry), = memory_keyring
    assert entry.startswith("custom-api-key@https://relay.example.com#")

    # Another address: the stored key stays behind, and one typed for the old address is refused.
    assert phone.post("/custom", {**RELAY, "url": "https://other.example.com"}).json()["keys"]["custom"] == []
    assert (phone.post("/keys", key).status_code, phone.post("/keys", key).json()) == (409, {"error": "address_changed"})
    assert phone.post("/test", {"provider": "custom", "id": "custom"}).json() == {"error": "no_key"}
    assert len(phone.post("/custom", RELAY).json()["keys"]["custom"]) == 1  # back again


class FakeModel:
    def __init__(self, content='{"characters": [], "labels": {"1": "a-che"}}', error=None):
        self.content, self.error, self.asked = content, error, []

    def complete(self, system, user, wait):
        self.asked.append(user)
        assert wait(10) is True  # a test request never waits to try again
        if self.error:
            raise providers.AttributionError(self.error, fatal=True)
        return providers.Answer(self.content, {})


def test_testing_a_model(tmp_path):
    used, fake = [], FakeModel()
    desk = models.ModelDesk(tmp_path, models.Keys(tmp_path), lambda key, model: used.append((key, model.id)) or fake)
    body = {"provider": "gemini", "id": "gemini-helium"}
    assert desk.test(body) == {"error": "no_key"} and not used
    desk.add_key({"provider": "gemini", "key": "g" * 39})
    assert desk.test(body) == {"error": None}
    assert used == [("g" * 39, "gemini-helium")] and "⟨1⟩" in fake.asked[0]
    for fake, code in ((FakeModel(error="balance"), "balance"), (FakeModel("sure!"), "bad_response"),
                       (FakeModel('{"labels": {"1": "-"}}'), "bad_response")):
        assert desk.test(body) == {"error": code}
    with pytest.raises(models.ModelError, match="bad_model"):
        desk.test({"provider": "x", "id": "y"})


def test_a_job_and_the_books_page_use_the_key_in_use(phone, tmp_path, desk):
    desk.add_key({"provider": "deepseek", "key": KEY})
    client = desk.client(providers.DEFAULT)
    assert client._key == KEY and KEY not in repr(client)

    root = tmp_path / "books"
    book = Library(root).create("第一章\n“好。”他说。\n", "t")
    page = lambda: phone.get(f"/api/books/{book}").json()["attribution"]  # noqa: E731
    assert page()["model"]["api_key"] is None
    phone.post("/keys", {"provider": "deepseek", "key": KEY, "name": "mine"})
    assert page()["model"]["api_key"]["name"] == "mine"
    attribution.write_options(root / book, None, False, providers.DEFAULT)
    phone.post("/custom", RELAY)
    info = page()
    assert info["model"]["provider"] == "deepseek" and info["other_model"]["api_key"] is None
    assert KEY not in json.dumps(info)
