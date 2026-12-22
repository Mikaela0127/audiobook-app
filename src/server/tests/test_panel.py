import json

import pytest
from fastapi.testclient import TestClient

from audiobook import panel

SECRET = "s" * 43
PORT = 8442
HOST = f"127.0.0.1:{PORT}"
ORIGIN = f"http://{HOST}"


class FakeSupervisor:
    def __init__(self):
        self.calls = []

    def status(self):
        return {"state": "running", "since": 1}

    def start(self):
        self.calls.append("start")

    def stop(self):
        self.calls.append("stop")

    def restart(self):
        self.calls.append("restart")


class FakeSetup:
    def __init__(self):
        self.running = False

    def status(self):
        return {"state": "running" if self.running else "idle", "lines": ["one"]}

    def start(self):
        if self.running:
            return False
        self.running = True
        return True


@pytest.fixture
def env(tmp_path):
    store = {}
    page = tmp_path / "page"
    page.mkdir()
    (page / "index.html").write_text("<p>panel</p>")
    sup, setup = FakeSupervisor(), FakeSetup()
    settings = panel.PanelSettings(
        secret=SECRET, port=PORT, root=tmp_path / "books", tts_root=tmp_path / "tts",
        server_port=8443, version="0.2.0", supervisor=sup, setup=setup,
        tailnet_identity=lambda: ("laptop.example.ts.net", "100.101.102.103"),
        keyring_get=lambda svc, user: store.get((svc, user)),
        keyring_set=lambda svc, user, value: store.__setitem__((svc, user), value),
        keyring_delete=lambda svc, user: store.pop((svc, user)),
        page_dir=page,
    )
    client = TestClient(panel.create_panel(settings), base_url=f"http://{HOST}")
    return client, store, sup, setup, settings


KEYH = {"X-Audiobook-Panel-Key": SECRET}


def post(client, path, body, **headers):
    data = json.dumps(body)
    h = {"X-Audiobook-Panel-Key": SECRET, "Content-Type": "application/json", "Origin": ORIGIN}
    h.update(headers)
    return client.post(path, content=data, headers={k: v for k, v in h.items() if v is not None})


def get(client, path, **headers):
    h = dict(KEYH)
    h.update(headers)
    return client.get(path, headers={k: v for k, v in h.items() if v is not None})


def test_api_needs_the_key_header(env):
    client, *_ = env
    assert client.get("/api/status").status_code == 401
    assert get(client, "/api/status", **{"X-Audiobook-Panel-Key": "x" * 43}).status_code == 401
    r = get(client, "/api/status")
    assert r.status_code == 200
    assert r.json()["server"]["url"] == "https://laptop.example.ts.net:8443/"
    assert r.headers["cache-control"] == "no-store"
    assert "access-control-allow-origin" not in r.headers
    assert "set-cookie" not in r.headers


def test_key_in_a_cookie_does_not_count(env):
    client, *_ = env
    r = client.get("/api/status", headers={"Cookie": f"ab_panel={SECRET}"})
    assert r.status_code == 401


def test_repeated_key_header_is_refused(env):
    client, *_ = env
    r = client.get("/api/status", headers=[("X-Audiobook-Panel-Key", SECRET),
                                           ("X-Audiobook-Panel-Key", SECRET)])
    assert r.status_code == 401


@pytest.mark.parametrize("host", ["localhost:8442", "127.0.0.1", "127.0.0.1:8443", "evil.example:8442",
                                  "127.0.0.1:8442.evil"])
def test_other_hosts_are_refused(env, host):
    client, *_ = env
    assert get(client, "/api/status", Host=host).status_code == 400
    assert client.get("/", headers={"Host": host}).status_code == 400


def test_post_checks_origin_type_and_length(env):
    client, *_ = env
    assert post(client, "/api/pause", {"paused": True}, Origin="http://evil.example").status_code == 403
    assert post(client, "/api/pause", {"paused": True}, Origin="null").status_code == 403
    assert post(client, "/api/pause", {"paused": True}, Origin="http://127.0.0.1:9000").status_code == 403
    assert post(client, "/api/pause", {"paused": True}, **{"Content-Type": "text/plain"}).status_code == 415
    assert post(client, "/api/pause", {"paused": True}, Origin=None).status_code == 204
    assert post(client, "/api/models/keys", {"provider": "openai", "key": "a" * 17000}).status_code == 413


def test_repeated_origin_is_refused(env):
    client, *_ = env
    r = client.post("/api/pause", content=b'{"paused": true}', headers=[
        ("X-Audiobook-Panel-Key", SECRET), ("Content-Type", "application/json"),
        ("Origin", ORIGIN), ("Origin", "http://evil.example")])
    assert r.status_code == 403


def test_chunked_post_is_refused(env):
    client, *_ = env
    r = client.post("/api/pause", content=iter([b'{"paused": true}']),
                    headers={**KEYH, "Content-Type": "application/json"})
    assert r.status_code == 411


def test_head_options_and_other_methods(env):
    client, *_ = env
    r = client.head("/api/status", headers=KEYH)
    assert r.status_code == 405 and r.content == b""
    r = client.options("/api/status", headers={"Origin": "http://evil.example",
                                               "Access-Control-Request-Method": "GET"})
    assert r.status_code == 405 and "access-control-allow-origin" not in r.headers
    assert client.delete("/api/status", headers=KEYH).status_code == 405


def test_unknown_routes_answer_in_the_error_shape(env):
    client, *_ = env
    assert get(client, "/api/nothing").json() == {"error": "not_found"}
    assert post(client, "/api/status", {}).json() == {"error": "method_not_allowed"}


def test_token_create_replace_and_qr(env):
    client, store, sup, *_ = env
    assert get(client, "/api/pair.svg").json() == {"error": "no_token"}
    assert post(client, "/api/token", {"replace": False}).status_code == 204
    first = store[("audiobook-app", "access-token")]
    assert sup.calls == ["restart"]
    assert post(client, "/api/token", {"replace": False}).json() == {"error": "token_exists"}
    assert post(client, "/api/token", {"replace": True}).status_code == 204
    assert store[("audiobook-app", "access-token")] != first
    r = get(client, "/api/pair.svg")
    assert r.status_code == 200 and r.headers["content-type"].startswith("image/svg+xml")
    assert store[("audiobook-app", "access-token")].encode() not in r.content  # only as QR modules
    assert get(client, "/api/status").json()["token"] is True


def test_the_model_routes_are_the_shared_ones(env):
    """What they do: test_models.py."""
    client, store, *_ = env
    assert client.post("/api/models/keys", json={"provider": "openai", "key": "k" * 30}).status_code == 401
    assert client.get("/api/models").status_code == 401
    assert post(client, "/api/models/keys", {"provider": "openai", "key": "k" * 30},
                Origin="http://evil.example").status_code == 403 and not store
    assert post(client, "/api/models/keys", {"provider": "openai", "key": "k" * 30}).status_code == 200
    assert list(store.values()) == ["k" * 30]
    status = get(client, "/api/status")
    assert status.json()["model"] == get(client, "/api/models").json()
    assert "k" * 30 not in status.text and status.json()["model"]["keys"]["openai"][0]["active"]


def test_server_actions_pause_and_setup(env):
    client, _, sup, setup, _ = env
    assert post(client, "/api/server", {"action": "stop"}).status_code == 204
    assert post(client, "/api/server", {"action": "__init__"}).status_code == 400
    assert sup.calls == ["stop"]
    assert post(client, "/api/pause", {"paused": "yes"}).status_code == 400
    assert post(client, "/api/pause", {"paused": True}).status_code == 204
    assert get(client, "/api/status").json()["paused"] is True
    assert post(client, "/api/setup", {}).status_code == 204
    assert post(client, "/api/setup", {}).json() == {"error": "running"}
    assert get(client, "/api/setup").json()["state"] == "running"


def test_bad_json_is_a_plain_400(env):
    client, *_ = env
    r = client.post("/api/pause", content=b"{", headers={**KEYH, "Content-Type": "application/json"})
    assert r.status_code == 400 and r.json() == {"error": "bad_request"}


def test_page_files_need_no_key(env):
    client, *_ = env
    r = client.get("/")
    assert r.status_code == 200 and "frame-ancestors 'none'" in r.headers["content-security-policy"]
    assert client.get("/panel.js").json() == {"error": "not_found"}  # not written in this test
    assert client.get("/api/log").status_code == 401


def test_log_tail(env, tmp_path):
    client, *_ = env
    log = tmp_path / "books" / "_server" / "server.log"
    log.write_text("\n".join(f"line {i}" for i in range(500)))
    lines = get(client, "/api/log").json()["lines"]
    assert len(lines) == 200 and lines[-1] == "line 499"


def test_panel_port(monkeypatch):
    monkeypatch.delenv("AUDIOBOOK_PANEL_PORT", raising=False)
    assert panel.panel_port() == 8442
    for bad in ("abc", "-1", "80", "70000", "８４４２"):
        monkeypatch.setenv("AUDIOBOOK_PANEL_PORT", bad)
        with pytest.raises(ValueError):
            panel.panel_port()


def test_short_secret_is_refused(tmp_path):
    with pytest.raises(ValueError):
        panel.PanelSettings(secret="short;x", port=PORT, root=tmp_path, tts_root=tmp_path,
                            server_port=8443, version="x", supervisor=FakeSupervisor(),
                            setup=FakeSetup(), tailnet_identity=lambda: ("a", "b"),
                            keyring_get=lambda *a: None, keyring_set=lambda *a: None)


def test_backup_actions(tmp_path):
    from audiobook.backup import BackupError

    class FakeBackup:
        calls, open = [], False

        def status(self):
            return {"on": False}

        def choose(self):
            return not self.open

        def turn_on(self):
            raise BackupError("folder_missing")

        def turn_off(self):
            self.calls.append("off")

        def wake(self):
            self.calls.append("copy")

    fake = FakeBackup()
    settings = panel.PanelSettings(
        secret=SECRET, port=PORT, root=tmp_path / "books", tts_root=tmp_path / "tts",
        server_port=8443, version="0.2.0", supervisor=FakeSupervisor(), setup=FakeSetup(),
        tailnet_identity=lambda: ("laptop.example.ts.net", "100.101.102.103"),
        keyring_get=lambda *a: None, keyring_set=lambda *a: None, backup=fake)
    client = TestClient(panel.create_panel(settings), base_url=f"http://{HOST}")
    assert get(client, "/api/status").json()["backup"] == {"on": False}
    assert post(client, "/api/backup", {"action": "choose"}).status_code == 204
    fake.open = True
    assert post(client, "/api/backup", {"action": "choose"}).json() == {"error": "dialog_open"}
    assert post(client, "/api/backup", {"action": "on"}).json() == {"error": "folder_missing"}
    for action in ("off", "copy"):
        assert post(client, "/api/backup", {"action": action}).status_code == 204
    assert fake.calls == ["off", "copy"]
    # A path from the page is never taken.
    assert post(client, "/api/backup", {"folder": "/tmp"}).status_code == 400
    assert client.post("/api/backup", json={"action": "off"}).status_code == 401


def test_backup_without_a_tray(env):
    client, *_ = env
    assert get(client, "/api/status").json()["backup"] is None
    assert post(client, "/api/backup", {"action": "choose"}).status_code == 400
