"""API: token gate, pairing, upload validation, host and origin checks, queue."""

import json
from pathlib import Path
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from audiobook.app import Settings, create_app
from audiobook.auth import COOKIE_NAME
from audiobook.library import Library, TooManyBookmarks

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
        ("GET", "/api/books/0123456789ab/text"),
        ("GET", "/api/books/0123456789ab/position"),
        ("POST", "/api/books/0123456789ab/position"),
        ("GET", "/api/books/0123456789ab/bookmarks"),
        ("POST", "/api/books/0123456789ab/bookmarks"),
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
    r = upload(client, title="../../etc/passwd\u202e\n")
    book_id = r.json()["id"]
    assert client.get(f"/api/books/{book_id}").json()["title"] == "../../etc/passwd"
    assert sorted(p.name for p in settings.root.iterdir()) == sorted(["_server", book_id])


def test_upload_without_title_gets_placeholder(client):
    book_id = upload(client, title="").json()["id"]
    assert client.get(f"/api/books/{book_id}").json()["title"] == "Untitled"


def test_upload_epub_gives_title_author_cover_and_chapters(client):
    from .test_importers import COVER, PNG, TWO, TWO_TOC, epub

    data = epub(TWO, TWO_TOC, meta="<dc:title>雾港纪事</dc:title><dc:creator>甲</dc:creator>",
                manifest=COVER.format(' properties="cover-image"'), files={"OEBPS/c.png": PNG})
    book_id = upload(client, data=data, title="file-name").json()["id"]
    listed = client.get("/api/books").json()["books"][0]
    assert (listed["title"], listed["author"]) == ("雾港纪事", "甲")
    assert client.get(f"/api/books/{book_id}/cover").content == PNG
    book = client.get(f"/api/books/{book_id}").json()
    assert (book["split"], [c["title"] for c in book["chapters"]]) == ("headings", ["第一章 雾港", "第二章 来信"])


def test_upload_survives_a_cover_and_author_that_cannot_be_kept(client, monkeypatch):
    from audiobook import shelf

    from .test_importers import TWO, epub

    def fail(*args):
        raise OSError("disk")

    monkeypatch.setattr(shelf.Shelf, "update_book", fail)
    data = epub(TWO, meta="<dc:creator>甲</dc:creator>")
    assert upload(client, data=data).status_code == 201


def test_upload_file_name_tells_markdown(client):
    data = "## 雾\n雾很大。\n## 信\n信到了。\n".encode()
    for name, titles in (("书.md", ["雾", "信"]), ("书.txt", [""])):
        book_id = upload(client, data=data, headers={"X-Book-File": quote(name)}).json()["id"]
        chapters = client.get(f"/api/books/{book_id}").json()["chapters"]
        assert [c["title"] for c in chapters] == titles


@pytest.mark.parametrize("code, status", [
    ("encoding", 415), ("not_text", 415), ("unsupported", 415), ("damaged", 415), ("pdf", 415),
    ("mobi", 415), ("drm", 415), ("too_large", 413), ("no_text", 400), ("empty", 400),
])
def test_upload_error_statuses(client, monkeypatch, code, status):
    from audiobook import app
    from audiobook.textio import TextError

    def refuse(data, filename):
        raise TextError(code, "")

    monkeypatch.setattr(app, "read_upload", refuse)
    r = upload(client)
    assert (r.status_code, r.json()) == (status, {"error": code})


def test_upload_pdf_is_refused(client, settings):
    r = upload(client, data=b"%PDF-1.7")
    assert (r.status_code, r.json()) == (415, {"error": "pdf"})
    assert [p.name for p in settings.root.iterdir()] == ["_server"]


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
        (b"PK\x03\x04\x14\x00\x00\x00", 415, "damaged"),
        (b"\x00\x01\x02\x03" * 8, 415, "not_text"),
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


# --- text and position ---------------------------------------------------------------

PREFACED = "作者的话\n第一章 开端\n他走进房间。\n“谁？”她问。\n第二章 转折\n雨下了一夜。\n".encode("utf-8")


def test_text_has_every_chapter_with_the_heading_first(client):
    book_id = upload(client, PREFACED).json()["id"]
    r = client.get(f"/api/books/{book_id}/text")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    data = r.json()
    assert len(data["version"]) == 16
    assert data["chapters"] == [
        {"index": 0, "heading": False, "paragraphs": ["作者的话"]},
        {"index": 1, "heading": True, "paragraphs": ["第一章 开端", "他走进房间。", "“谁？”她问。"]},
        {"index": 2, "heading": True, "paragraphs": ["第二章 转折", "雨下了一夜。"]},
    ]
    # Same chapters, same order as the book itself.
    book = client.get(f"/api/books/{book_id}").json()
    assert [c["index"] for c in book["chapters"]] == [c["index"] for c in data["chapters"]]


def test_text_paragraph_numbers_match_the_run_keys(tmp_path):
    # The player finds a run's paragraph by its key "p.s": p must index the same list.
    from audiobook import attribution, render
    from audiobook.library import Library

    lib = Library(tmp_path / "books")
    book_id = lib.create(PREFACED.decode("utf-8"), "t")
    folder = lib.folder(book_id)
    text = lib.text(book_id)["chapters"][1]["paragraphs"]
    record = {"paragraphs": [
        {"p": p, "hash": attribution.text_hash(para),
         "segments": [{"start": 0, "end": len(para), "kind": "narration"}]}
        for p, para in enumerate(text)]}
    attribution.cast_dir(folder).mkdir(parents=True, exist_ok=True)
    attribution.chapter_file(folder, 1).write_text(json.dumps(record), encoding="utf-8")
    runs = render.plan(folder, 1, set())
    assert [(u.key, u.text) for r in runs for u in r.units] == [
        ("0.0", "第一章 开端"), ("1.0", "他走进房间。"), ("2.0", "谁？她问。")]


def test_text_unchanged_when_the_phone_has_the_version(client, settings):
    book_id = upload(client).json()["id"]
    version = client.get(f"/api/books/{book_id}/text").json()["version"]
    assert client.get(f"/api/books/{book_id}/text", params={"have": version}).json() == {
        "version": version, "unchanged": True}
    assert "chapters" in client.get(f"/api/books/{book_id}/text", params={"have": "0" * 16}).json()
    # A new split of the same text is a new version.
    path = settings.root / book_id / "chapters.json"
    split = json.loads(path.read_text(encoding="utf-8"))
    split["chapters"][0]["title"] = "序"
    path.write_text(json.dumps(split), encoding="utf-8")
    assert client.get(f"/api/books/{book_id}/text").json()["version"] != version


def test_text_of_unknown_or_damaged_book_is_404(client, settings):
    assert client.get("/api/books/0123456789ab/text").status_code == 404
    book_id = upload(client).json()["id"]
    path = settings.root / book_id / "chapters.json"
    split = json.loads(path.read_text(encoding="utf-8"))
    split["chapters"][0]["heading"] = 99  # points outside the text
    for damaged in (json.dumps(split), "{"):
        path.write_text(damaged, encoding="utf-8")
        assert client.get(f"/api/books/{book_id}/text").status_code == 404


def position(chapter=1, paragraph=3, updated=1_000, **more):
    return {"chapter": chapter, "paragraph": paragraph, "updated": updated, **more}


def test_position_last_write_wins(client, settings):
    book_id = upload(client).json()["id"]
    url = f"/api/books/{book_id}/position"
    assert client.get(url).json() == {"position": None}
    r = client.post(url, json=position(seconds=12.345), headers=CLIENT)
    assert r.status_code == 200
    stored = {"chapter": 1, "paragraph": 3, "offset": 0, "seconds": 12.35, "updated": 1_000}
    assert r.json() == {"position": stored}
    assert client.get(url).json() == {"position": stored}
    # An older or equally old report loses: the answer is what the laptop keeps.
    for updated in (999, 1_000):
        r = client.post(url, json=position(chapter=0, paragraph=0, updated=updated), headers=CLIENT)
        assert r.json() == {"position": stored}
    newer = client.post(url, json=position(chapter=0, paragraph=1, offset=7, updated=2_000),
                        headers=CLIENT).json()["position"]
    assert newer == {"chapter": 0, "paragraph": 1, "offset": 7, "seconds": None, "updated": 2_000}
    assert client.get(url).json() == {"position": newer}
    assert (settings.root / book_id / "position.json").is_file()


def test_position_from_a_clock_far_ahead_is_cut_back(tmp_path):
    from audiobook.library import MAX_CLOCK_AHEAD_MS, Library

    lib = Library(tmp_path / "books")
    book_id = lib.create(TEXT.decode("utf-8"), "t")
    ahead = lib.set_position(book_id, {**position(updated=10**15), "offset": 0, "seconds": None},
                             now_ms=5_000)
    assert ahead["updated"] == 5_000 + MAX_CLOCK_AHEAD_MS
    later = lib.set_position(book_id, {**position(chapter=0, updated=ahead["updated"] + 1),
                                       "offset": 0, "seconds": None}, now_ms=ahead["updated"])
    assert later["chapter"] == 0


def test_position_stored_in_the_laptops_future_yields(tmp_path):
    # The laptop's clock was set back an hour: the stored time is beyond anything a
    # client may claim now, and must not refuse every move for that hour.
    from audiobook.library import Library

    lib = Library(tmp_path / "books")
    book_id = lib.create(TEXT.decode("utf-8"), "t")
    hour = 3_600_000
    more = {"offset": 0, "seconds": None}
    lib.set_position(book_id, {**position(updated=10 * hour), **more}, now_ms=10 * hour)
    moved = lib.set_position(book_id, {**position(chapter=0, updated=10 * hour + 5), **more},
                             now_ms=9 * hour)
    assert moved["chapter"] == 0 and moved["updated"] < 10 * hour
    assert lib.position(book_id) == moved


def test_position_that_cannot_be_read_is_an_error_not_an_empty_one(tmp_path, monkeypatch):
    # "Cannot read" must not pass for "nothing stored": an older position would win.
    from pathlib import Path

    from audiobook import library
    from audiobook.library import Library

    lib = Library(tmp_path / "books")
    book_id = lib.create(TEXT.decode("utf-8"), "t")
    more = {"offset": 0, "seconds": None}
    lib.set_position(book_id, {**position(updated=2_000), **more})
    real, busy = Path.read_text, [2]

    def read_text(self, *args, **kwargs):
        if self.name == "position.json" and busy[0] > 0:
            busy[0] -= 1
            raise PermissionError("in use")
        return real(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", read_text)
    monkeypatch.setattr(library.time, "sleep", lambda _s: None)
    # Busy twice, then readable: the stored position still wins over the older one.
    kept = lib.set_position(book_id, {**position(chapter=0, updated=1_000), **more})
    assert kept["updated"] == 2_000
    busy[0] = 10**6  # never readable
    with pytest.raises(PermissionError):
        lib.set_position(book_id, {**position(chapter=0, updated=1_000), **more})
    busy[0] = 0
    assert lib.position(book_id)["updated"] == 2_000


@pytest.mark.parametrize("body", [
    {},
    position(chapter=-1),
    position(chapter="1"),
    position(paragraph=1.5),
    position(updated=-1),
    position(seconds=-1),
    position(seconds=float("inf")),
    position(seconds=float("nan")),
    position(seconds=True),
    position(seconds="3.5"),
    position(updated=2**53),
    position(updated=True),
    position(offset=-1),
    position(extra=1),
])
def test_position_rejects_bad_bodies(client, body):
    book_id = upload(client).json()["id"]
    r = client.post(f"/api/books/{book_id}/position", content=json.dumps(body),
                    headers={**CLIENT, "Content-Type": "application/json"})
    assert r.status_code == 422
    assert client.get(f"/api/books/{book_id}/position").json() == {"position": None}


def test_position_needs_a_chapter_of_the_book_and_the_client_header(client):
    book_id = upload(client).json()["id"]
    url = f"/api/books/{book_id}/position"
    r = client.post(url, json=position(chapter=2), headers=CLIENT)
    assert (r.status_code, r.json()) == (400, {"error": "bad_chapter"})
    assert client.post(url, json=position()).status_code == 403
    assert client.post("/api/books/0123456789ab/position", json=position(),
                       headers=CLIENT).status_code == 404
    assert client.get("/api/books/0123456789ab/position").status_code == 404


def test_damaged_position_file_reads_as_none_and_is_replaced(client, settings):
    book_id = upload(client).json()["id"]
    path = settings.root / book_id / "position.json"
    for damaged in ("{", "[]", json.dumps({"chapter": 0, "paragraph": "x", "offset": 0, "updated": 5}),
                    json.dumps({"chapter": 0, "paragraph": 0, "offset": 0, "updated": 2**60})):
        path.write_text(damaged, encoding="utf-8")
        assert client.get(f"/api/books/{book_id}/position").json() == {"position": None}
    path.write_bytes(b"\xff\xfe{not utf-8")
    assert client.get(f"/api/books/{book_id}/position").json() == {"position": None}
    r = client.post(f"/api/books/{book_id}/position", json=position(updated=1), headers=CLIENT)
    assert r.json()["position"]["updated"] == 1


# --- bookmarks ---------------------------------------------------------------------


def mark(chapter=1, paragraph=3, updated=1_000, created=None, **more):
    return {"chapter": chapter, "paragraph": paragraph, "updated": updated,
            "created": updated if created is None else created, **more}


def post_marks(client, book_id, *marks):
    return client.post(f"/api/books/{book_id}/bookmarks", json={"bookmarks": list(marks)},
                       headers=CLIENT)


def test_bookmarks_are_one_per_paragraph_and_the_last_change_wins(client, settings):
    book_id = upload(client).json()["id"]
    url = f"/api/books/{book_id}/bookmarks"
    assert client.get(url).json() == {"bookmarks": []}
    r = post_marks(client, book_id, mark(1, 1), mark(0, 0, updated=900))
    assert r.status_code == 200
    both = [{"chapter": 0, "paragraph": 0, "created": 900, "updated": 900},
            {"chapter": 1, "paragraph": 1, "created": 1_000, "updated": 1_000}]
    assert r.json() == {"bookmarks": both}  # in reading order, whatever order they came in
    assert client.get(url).json() == {"bookmarks": both}
    # Removed on one device: gone, and an older or equally old "set" from another device,
    # arriving later, does not bring it back. A later one does.
    assert post_marks(client, book_id, mark(1, 1, updated=2_000, deleted=True)).json() == {
        "bookmarks": both[:1]}
    for updated in (1_500, 2_000):
        assert post_marks(client, book_id, mark(1, 1, updated=updated)).json() == {"bookmarks": both[:1]}
    again = post_marks(client, book_id, mark(1, 1, updated=3_000, created=2_500)).json()["bookmarks"]
    assert again == [both[0], {"chapter": 1, "paragraph": 1, "created": 2_500, "updated": 3_000}]
    # Nothing to take in: the answer is what is kept, and no file is rewritten.
    stamp = (settings.root / book_id / "bookmarks.json").stat().st_mtime_ns
    assert post_marks(client, book_id).json() == {"bookmarks": again}
    assert post_marks(client, book_id, mark(0, 0, updated=1, deleted=True)).json() == {"bookmarks": again}
    assert (settings.root / book_id / "bookmarks.json").stat().st_mtime_ns == stamp


def test_bookmark_times_from_a_clock_far_ahead_are_cut_back(tmp_path):
    library = Library(tmp_path)
    book_id = library.create("第一章 开端\n他走进房间。\n", "t")
    ahead = 1_000_000 + 24 * 3600 * 1000
    kept = library.merge_bookmarks(book_id, [mark(0, 1, updated=ahead, deleted=False)], now_ms=1_000_000)
    latest = 1_000_000 + 5 * 60 * 1000
    assert kept == [{"chapter": 0, "paragraph": 1, "created": latest, "updated": latest}]
    # So a removal made a little later on a right clock still wins.
    assert library.merge_bookmarks(book_id, [mark(0, 1, updated=latest + 1, deleted=True)],
                                   now_ms=1_000_000 + 60_000) == []
    assert library.bookmarks(book_id) == []


def test_bookmarks_only_in_chapters_of_the_book_but_any_can_be_removed(client, settings):
    book_id = upload(client).json()["id"]
    r = post_marks(client, book_id, mark(2, 0), mark(1, 0))
    assert r.json() == {"bookmarks": [{"chapter": 1, "paragraph": 0, "created": 1_000, "updated": 1_000}]}
    assert post_marks(client, book_id, mark(2, 0, updated=5_000, deleted=True)).status_code == 200
    url = f"/api/books/{book_id}/bookmarks"
    assert client.post(url, json={"bookmarks": [mark()]}).status_code == 403  # no client header
    assert client.get("/api/books/0123456789ab/bookmarks").status_code == 404
    assert post_marks(client, "0123456789ab", mark()).status_code == 404


@pytest.mark.parametrize("body", [
    {},
    {"bookmarks": {}},
    {"bookmarks": [mark(updated=True)]},
    {"bookmarks": [mark(paragraph=-1)]},
    {"bookmarks": [mark(deleted="yes")]},
    {"bookmarks": [mark(extra=1)]},
    {"bookmarks": [{"chapter": 0, "paragraph": 0, "updated": 1}]},
    {"bookmarks": [mark(0, n) for n in range(101)]},
    {"bookmarks": [], "extra": 1},
])
def test_bookmarks_reject_bad_bodies(client, body):
    book_id = upload(client).json()["id"]
    r = client.post(f"/api/books/{book_id}/bookmarks", content=json.dumps(body),
                    headers={**CLIENT, "Content-Type": "application/json"})
    assert r.status_code == 422
    assert client.get(f"/api/books/{book_id}/bookmarks").json() == {"bookmarks": []}


def test_a_full_batch_of_bookmarks_fits_in_one_request(client):
    book_id = upload(client).json()["id"]
    r = post_marks(client, book_id, *[mark(1, n, updated=1_797_000_000_000 + n) for n in range(100)])
    assert r.status_code == 200 and len(r.json()["bookmarks"]) == 100


def test_damaged_bookmarks_are_left_out_and_the_file_is_replaced(client, settings):
    book_id = upload(client).json()["id"]
    path = settings.root / book_id / "bookmarks.json"
    good = {"chapter": 0, "paragraph": 1, "created": 5, "updated": 5, "deleted": False}
    for damaged in ("{", "[]", json.dumps({"bookmarks": "x"})):
        path.write_text(damaged, encoding="utf-8")
        assert client.get(f"/api/books/{book_id}/bookmarks").json() == {"bookmarks": []}
    path.write_text(json.dumps({"bookmarks": [good, {**good, "paragraph": "x"}, {**good, "deleted": 1}, 7]}),
                    encoding="utf-8")
    assert client.get(f"/api/books/{book_id}/bookmarks").json() == {
        "bookmarks": [{"chapter": 0, "paragraph": 1, "created": 5, "updated": 5}]}
    post_marks(client, book_id, mark(1, 0))
    assert [b["chapter"] for b in json.loads(path.read_text(encoding="utf-8"))["bookmarks"]] == [0, 1]


def test_bookmarks_that_cannot_be_read_are_an_error_not_an_empty_list(tmp_path, monkeypatch):
    library = Library(tmp_path)
    book_id = library.create("第一章 开端\n他走进房间。\n", "t")
    library.merge_bookmarks(book_id, [mark(0, 1, deleted=False)])
    real = Path.read_text

    def locked(self, *args, **kwargs):
        if self.name == "bookmarks.json":
            raise PermissionError("in use")
        return real(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", locked)
    monkeypatch.setattr("audiobook.library.time.sleep", lambda s: None)
    with pytest.raises(PermissionError):
        library.bookmarks(book_id)
    with pytest.raises(PermissionError):  # and nothing is written over the unread file
        library.merge_bookmarks(book_id, [mark(0, 0, updated=9_000, deleted=False)])
    monkeypatch.undo()
    assert [b["paragraph"] for b in library.bookmarks(book_id)] == [1]


def test_bookmarks_have_a_limit_and_old_removals_are_dropped(tmp_path, monkeypatch):
    monkeypatch.setattr("audiobook.library.MAX_BOOKMARKS", 3)
    monkeypatch.setattr("audiobook.library.MAX_REMOVALS", 1)
    library = Library(tmp_path)
    book_id = library.create("第一章 开端\n他走进房间。\n", "t")
    library.merge_bookmarks(book_id, [mark(0, n, updated=10 + n, deleted=n < 3) for n in range(5)])
    stored = json.loads((tmp_path / book_id / "bookmarks.json").read_text(encoding="utf-8"))["bookmarks"]
    # Two set, three removed: only the newest removal is kept.
    assert [(b["paragraph"], b["deleted"]) for b in stored] == [(2, True), (3, False), (4, False)]
    library.merge_bookmarks(book_id, [mark(0, 5, updated=50, deleted=False)])
    with pytest.raises(TooManyBookmarks):
        library.merge_bookmarks(book_id, [mark(0, 6, updated=60, deleted=False)])
    assert [b["paragraph"] for b in library.bookmarks(book_id)] == [3, 4, 5]  # nothing was stored


def test_a_dropped_removal_is_not_brought_back_by_an_older_set(tmp_path, monkeypatch):
    monkeypatch.setattr("audiobook.library.MAX_REMOVALS", 1)
    library = Library(tmp_path)
    book_id = library.create("第一章 开端\n他走进房间。\n", "t")
    # The removals of paragraphs 0 and 1 (times 10 and 11) are dropped.
    library.merge_bookmarks(book_id, [mark(0, n, updated=10 + n, deleted=n < 3) for n in range(5)])
    path = tmp_path / book_id / "bookmarks.json"
    assert json.loads(path.read_text(encoding="utf-8"))["evicted_before"] == 11
    # An offline device sends the "set" it made before those removals: it stays removed.
    for old in (mark(0, 0, updated=5, deleted=False), mark(0, 1, updated=11, deleted=False)):
        assert [b["paragraph"] for b in library.merge_bookmarks(book_id, [old])] == [3, 4]
    # A set made after them still lands.
    assert [b["paragraph"] for b in library.merge_bookmarks(
        book_id, [mark(0, 0, updated=40, deleted=False)])] == [0, 3, 4]


def test_removals_are_not_dropped_for_room_while_the_bookmarks_are_near_the_limit(
        tmp_path, monkeypatch):
    monkeypatch.setattr("audiobook.library.MAX_BOOKMARKS", 3)
    library = Library(tmp_path)
    book_id = library.create("第一章 开端\n他走进房间。\n", "t")
    library.merge_bookmarks(book_id, [mark(0, n, updated=10, deleted=False) for n in range(2)])
    # A few sets and removals with the bookmarks at the limit.
    for change in (mark(0, 2, updated=90, deleted=False), mark(0, 2, updated=100, deleted=True),
                   mark(0, 3, updated=150, deleted=False), mark(0, 3, updated=160, deleted=True)):
        library.merge_bookmarks(book_id, [change])
    path = tmp_path / book_id / "bookmarks.json"
    assert json.loads(path.read_text(encoding="utf-8"))["evicted_before"] == 0
    # A set an offline device made before those removals, on another paragraph, lands.
    assert [b["paragraph"] for b in library.merge_bookmarks(
        book_id, [mark(0, 4, updated=50, deleted=False)])] == [0, 1, 4]


def test_a_removal_watermark_beyond_the_clock_yields(tmp_path):
    library = Library(tmp_path)
    book_id = library.create("第一章 开端\n他走进房间。\n", "t")
    path = tmp_path / book_id / "bookmarks.json"
    # The laptop's clock went back: a watermark no client may claim now does not block.
    path.write_text(json.dumps({"version": 2, "evicted_before": 10**12, "bookmarks": []}), "utf-8")
    assert library.merge_bookmarks(book_id, [mark(0, 1, updated=1_000, deleted=False)],
                                   now_ms=1_000) != []
    # A damaged watermark counts as none.
    path.write_text(json.dumps({"version": 2, "evicted_before": "x", "bookmarks": []}), "utf-8")
    assert library.merge_bookmarks(book_id, [mark(0, 0, updated=1, deleted=False)]) != []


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
        "/manifest.webmanifest": "application/manifest+json", "/models.js": "text/javascript",
        "/models-i18n.js": "text/javascript", "/models.css": "text/css",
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

    def slow_create(self, *args):
        time.sleep(0.3)
        return real_create(self, *args)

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
