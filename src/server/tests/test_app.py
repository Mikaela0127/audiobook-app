"""API: token gate, pairing, upload validation, host and origin checks, queue."""

import json
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from audiobook.app import Settings, create_app
from audiobook.auth import COOKIE_NAME

TOKEN = "t" * 43
HOST = "laptop.example.ts.net"
CLIENT = {"X-Audiobook-Client": "1"}
TEXT = "第一章 开端\n他走进房间。\n第二章 转折\n雨下了一夜。\n".encode("utf-8")


@pytest.fixture
def settings(tmp_path):
    return Settings(
        root=tmp_path / "books",
        allowed_hosts=[HOST],
        max_upload_bytes=4096,
    )


@pytest.fixture
def anon(settings):
    return TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}")


@pytest.fixture
def client(anon):
    anon.cookies.set(COOKIE_NAME, TOKEN)
    return anon


def upload(client, data=TEXT, title="我的书", headers=None):
    h = {**CLIENT, "X-Book-Title": quote(title), "Content-Type": "text/plain"}
    h.update(headers or {})
    return client.post("/api/books", content=data, headers=h)


# --- token gate --------------------------------------------------------------------


@pytest.mark.parametrize(
    "method, path",
    [
        ("GET", "/api/session"),
        ("GET", "/api/books"),
        ("GET", "/api/books/0123456789ab"),
        ("GET", "/api/queue"),
        ("POST", "/api/queue"),
        ("POST", "/api/books"),
    ],
)
def test_api_needs_token(anon, method, path):
    r = anon.request(method, path, headers=CLIENT, json={"paused": True} if path == "/api/queue" else None)
    assert r.status_code == 401


def test_wrong_cookie_rejected(anon):
    anon.cookies.set(COOKIE_NAME, "x" * 43)
    assert anon.get("/api/books").status_code == 401


def test_static_ui_is_public_and_has_security_headers(anon):
    r = anon.get("/")
    assert r.status_code == 200
    assert "<title>" in r.text
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-content-type-options"] == "nosniff"
    assert anon.get("/app.js").headers["content-type"].startswith("text/javascript")


def test_no_docs_endpoints(client):
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(path).status_code == 404


# --- pairing -----------------------------------------------------------------------


def test_pair_sets_strict_cookie(anon):
    r = anon.post("/api/pair", json={"token": TOKEN}, headers=CLIENT)
    assert r.status_code == 204
    cookie = r.headers["set-cookie"]
    assert cookie.startswith(f"{COOKIE_NAME}=")
    for attr in ("HttpOnly", "Secure", "SameSite=strict", "Path=/"):
        assert attr.lower() in cookie.lower()
    assert "domain=" not in cookie.lower()
    assert anon.get("/api/session").status_code == 200


def test_pair_wrong_token(anon):
    r = anon.post("/api/pair", json={"token": "nope"}, headers=CLIENT)
    assert r.status_code == 401
    assert "set-cookie" not in r.headers


def test_pair_needs_client_header(anon):
    assert anon.post("/api/pair", json={"token": TOKEN}).status_code == 403


# --- host, origin, body limits -----------------------------------------------------


def test_foreign_host_rejected(settings):
    other = TestClient(create_app(settings, TOKEN), base_url="https://evil.example")
    other.cookies.set(COOKIE_NAME, TOKEN)
    assert other.get("/api/books").status_code == 400
    assert other.get("/").status_code == 400


def test_cross_origin_post_rejected(client):
    r = upload(client, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    r = client.post("/api/queue", json={"paused": True}, headers={**CLIENT, "Origin": "null"})
    assert r.status_code == 403


def test_same_origin_post_allowed(client):
    assert upload(client, headers={"Origin": f"https://{HOST}"}).status_code == 201


def test_post_without_client_header_rejected(client):
    r = client.post("/api/books", content=TEXT, headers={"Content-Type": "text/plain"})
    assert r.status_code == 403


def test_small_body_cap_on_non_upload_routes(anon):
    big = json.dumps({"token": "x" * 20000})
    r = anon.post("/api/pair", content=big, headers={**CLIENT, "Content-Type": "application/json"})
    assert r.status_code == 413


def test_chunked_body_refused_on_non_upload_routes(anon):
    def gen():
        yield b'{"token": "'
        yield b'x"}'

    r = anon.post("/api/pair", content=gen(), headers={**CLIENT, "Content-Type": "application/json"})
    assert r.status_code == 411


# --- upload ------------------------------------------------------------------------


def test_upload_then_list_and_get(client, settings):
    r = upload(client)
    assert r.status_code == 201
    book_id = r.json()["id"]
    assert len(book_id) == 12 and all(c in "0123456789abcdef" for c in book_id)

    books = client.get("/api/books").json()["books"]
    assert [(b["id"], b["title"], b["chapter_count"]) for b in books] == [(book_id, "我的书", 2)]

    book = client.get(f"/api/books/{book_id}").json()
    assert [c["title"] for c in book["chapters"]] == ["第一章 开端", "第二章 转折"]
    assert book["stage"] == "uploaded"

    folder = settings.root / book_id
    assert sorted(p.name for p in folder.iterdir()) == ["chapters.json", "source.txt", "state.json"]
    assert (folder / "source.txt").read_bytes() == TEXT


def test_upload_title_is_cleaned_and_never_a_path(client, settings):
    r = upload(client, title="../../etc/passwd‮\n")
    book_id = r.json()["id"]
    assert client.get(f"/api/books/{book_id}").json()["title"] == "../../etc/passwd"
    assert sorted(p.name for p in settings.root.iterdir()) == sorted(["_server", book_id])


def test_upload_without_title_gets_placeholder(client):
    book_id = upload(client, title="").json()["id"]
    assert client.get(f"/api/books/{book_id}").json()["title"] == "Untitled"


def test_upload_too_large_by_header(client, settings):
    r = upload(client, data=b"a" * (settings.max_upload_bytes + 1))
    assert r.status_code == 413
    assert r.json() == {"error": "too_large"}


def test_upload_too_large_streamed(client, settings):
    def gen():
        for _ in range(10):
            yield b"a" * 1000

    r = client.post("/api/books", content=gen(), headers={**CLIENT, "Content-Type": "text/plain"})
    assert r.status_code == 413
    assert list(settings.root.iterdir()) == [settings.root / "_server"]


def test_upload_exactly_at_limit_is_accepted(client, settings):
    data = ("第一章 开端\n" + "a" * settings.max_upload_bytes).encode("utf-8")[: settings.max_upload_bytes]
    assert upload(client, data=data).status_code == 201


@pytest.mark.parametrize(
    "data, status, code",
    [
        (b"", 400, "empty"),
        (b"\n \n", 400, "empty"),
        (b"PK\x03\x04\x14\x00\x00\x00", 415, "not_text"),
        (b"\x80\xff\xfe\x81", 415, "encoding"),
    ],
)
def test_upload_rejects_non_text(client, settings, data, status, code):
    r = upload(client, data=data)
    assert (r.status_code, r.json()) == (status, {"error": code})
    assert not [p for p in settings.root.iterdir() if p.name != "_server"]


@pytest.mark.parametrize("value", ["abc", "\u00b2", "-1", "1e3"])
def test_bad_content_length(settings, value):
    """Raw ASGI call: httpx would recompute the header."""
    import asyncio

    app = create_app(settings, TOKEN)
    sent = []
    headers = [
        (b"host", HOST.encode()),
        (b"cookie", f"{COOKIE_NAME}={TOKEN}".encode()),
        (b"x-audiobook-client", b"1"),
        (b"content-length", value.encode("latin-1")),
    ]
    scope = {"type": "http", "method": "POST", "path": "/api/books", "headers": headers,
             "query_string": b"", "scheme": "https", "server": (HOST, 443), "http_version": "1.1"}

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    asyncio.run(app(scope, receive, send))
    assert sent[0]["status"] == 400


def test_slow_body_times_out(settings, monkeypatch):
    import asyncio

    from audiobook import guard

    monkeypatch.setattr(guard, "IDLE_TIMEOUT", 0.05)
    app = create_app(settings, TOKEN)
    sent = []
    scope = {"type": "http", "method": "POST", "path": "/api/pair", "query_string": b"",
             "headers": [(b"host", HOST.encode()), (b"content-length", b"100"),
                         (b"x-audiobook-client", b"1")],
             "scheme": "https", "server": (HOST, 443), "http_version": "1.1"}

    async def receive():
        await asyncio.sleep(10)  # the body never arrives

    async def send(message):
        sent.append(message)

    asyncio.run(app(scope, receive, send))
    assert sent[0]["status"] == 408


def test_unauthenticated_requests_rejected_before_body_parsing(anon):
    r = anon.post("/api/queue", content=b"not json", headers={**CLIENT, "Content-Type": "application/json"})
    assert r.status_code == 401
    assert anon.get("/api/books/").status_code == 401  # no redirect leak
    assert anon.get("/api/nothing-here").status_code == 401


def test_unknown_api_path_is_404_not_static(client):
    assert client.get("/api/nothing-here").status_code == 404
    assert client.get("/api/books/").status_code == 404


def test_pair_lone_surrogate_is_rejected_not_500(anon):
    body = '{"token": "\\ud800' + "x" * 40 + '"}'
    r = anon.post("/api/pair", content=body, headers={**CLIENT, "Content-Type": "application/json"})
    assert (r.status_code, r.json()) == (422, {"error": "invalid"})


def test_pair_attempts_are_rate_limited(anon):
    for _ in range(10):
        assert anon.post("/api/pair", json={"token": "wrong"}, headers=CLIENT).status_code == 401
    assert anon.post("/api/pair", json={"token": TOKEN}, headers=CLIENT).status_code == 429


def test_cross_site_fetch_metadata_rejected(client):
    r = client.post("/api/queue", json={"paused": True}, headers={**CLIENT, "Sec-Fetch-Site": "cross-site"})
    assert r.status_code == 403


@pytest.mark.parametrize("book_id", ["../_server", "ABCDEF012345", "0123456789a", "..", "%2e%2e"])
def test_bad_book_ids_are_404(client, book_id):
    assert client.get(f"/api/books/{book_id}").status_code == 404


# --- queue -------------------------------------------------------------------------


def test_queue_pause_resume_persists(client, settings):
    assert client.get("/api/queue").json() == {
        "paused": False,
        "jobs": {"queued": 0, "running": 0, "done": 0, "failed": 0, "cancelled": 0},
    }
    assert client.post("/api/queue", json={"paused": True}, headers=CLIENT).json()["paused"] is True
    # A new app over the same folder (a server restart) still sees the pause.
    again = TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}")
    again.cookies.set(COOKIE_NAME, TOKEN)
    assert again.get("/api/queue").json()["paused"] is True
    assert client.post("/api/queue", json={"paused": False}, headers=CLIENT).json()["paused"] is False


def test_queue_rejects_bad_body(client):
    r = client.post("/api/queue", json={"paused": "maybe"}, headers=CLIENT)
    assert r.status_code == 422


def test_short_token_refused(settings):
    with pytest.raises(ValueError):
        create_app(settings, "short")


def test_head_error_has_no_body(anon):
    r = anon.head("/api/books")
    assert r.status_code == 401
    assert r.content == b""


def test_get_with_body_rejected(client):
    r = client.request("GET", "/api/books", content=b"x")
    assert r.status_code == 413


@pytest.mark.parametrize(
    "path", ["/%5c%5c100.64.0.9%5cshare", "/a%5cb", "/C:%5cWindows", "/x%00", "/con:"]
)
def test_windows_special_paths_rejected_before_any_file_access(anon, path):
    assert anon.get(path).status_code == 400


@pytest.mark.parametrize("path", ["/con", "/nul", "/web/index.html", "/../pyproject.toml", "/.env", "/api"])
def test_only_listed_web_files_are_served(anon, path):
    assert anon.get(path).status_code in (400, 404)


def test_web_files_and_types(anon):
    expected = {
        "/": "text/html", "/index.html": "text/html", "/app.js": "text/javascript",
        "/i18n.js": "text/javascript", "/style.css": "text/css", "/icon.svg": "image/svg+xml",
        "/manifest.webmanifest": "application/manifest+json",
    }
    for path, media in expected.items():
        r = anon.get(path)
        assert r.status_code == 200, path
        assert r.headers["content-type"].startswith(media), path
    assert anon.head("/app.js").status_code == 200


@pytest.mark.parametrize("host", [f"{HOST}:abc", f"{HOST}:", "[::1]:8443", f"x.{HOST}"])
def test_malformed_or_foreign_host_rejected(settings, host):
    c = TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}")
    assert c.get("/", headers={"Host": host}).status_code == 400


def test_host_with_port_accepted(anon):
    assert anon.get("/", headers={"Host": f"{HOST}:8443"}).status_code == 200


def test_too_many_chapters_rejected(client, settings, monkeypatch):
    from audiobook import library

    monkeypatch.setattr(library, "MAX_CHAPTERS", 3)
    data = "".join(f"第{i}章\n正文。\n" for i in range(1, 6)).encode()
    r = upload(client, data=data)
    assert (r.status_code, r.json()) == (400, {"error": "too_many_chapters"})
    assert not [p for p in settings.root.iterdir() if p.name != "_server"]


def test_too_many_paragraphs_rejected(client, monkeypatch):
    from audiobook import library

    monkeypatch.setattr(library, "MAX_PARAGRAPHS", 3)
    r = upload(client, data="一\n二\n三\n四\n".encode())
    assert (r.status_code, r.json()) == (400, {"error": "too_many_lines"})


def test_list_reads_state_only(client, settings):
    book_id = upload(client).json()["id"]
    (settings.root / book_id / "chapters.json").write_text("damaged", encoding="utf-8")
    books = client.get("/api/books").json()["books"]
    assert books[0]["chapter_count"] == 2
    assert client.get(f"/api/books/{book_id}").status_code == 404


def test_second_concurrent_upload_is_busy(settings):
    import asyncio

    app = create_app(settings, TOKEN)
    results = []

    def scope():
        return {"type": "http", "method": "POST", "path": "/api/books", "query_string": b"",
                "headers": [(b"host", HOST.encode()), (b"cookie", f"{COOKIE_NAME}={TOKEN}".encode()),
                            (b"x-audiobook-client", b"1"), (b"content-length", str(len(TEXT)).encode())],
                "scheme": "https", "server": (HOST, 443), "http_version": "1.1", "client": ("100.64.0.2", 1)}

    async def one():
        sent = []
        first = True

        async def receive():
            nonlocal first
            if first:
                first = False
                return {"type": "http.request", "body": TEXT, "more_body": False}
            await asyncio.sleep(3600)

        async def send(message):
            sent.append(message)

        await app(scope(), receive, send)
        results.append(sent[0]["status"])

    async def go():
        await asyncio.gather(one(), one())

    # Hold the upload slot by making library.create slow.
    import time
    from audiobook import library as lib

    real_create = lib.Library.create

    def slow_create(self, text, title):
        time.sleep(0.3)
        return real_create(self, text, title)

    lib.Library.create = slow_create
    try:
        asyncio.run(go())
    finally:
        lib.Library.create = real_create
    assert sorted(results) == [201, 429]


def test_websocket_scope_is_closed(settings):
    import asyncio

    app = create_app(settings, TOKEN)
    sent = []

    async def receive():
        return {"type": "websocket.connect"}

    async def send(message):
        sent.append(message)

    asyncio.run(app({"type": "websocket", "path": "/", "headers": []}, receive, send))
    assert sent == [{"type": "websocket.close", "code": 1008}]
