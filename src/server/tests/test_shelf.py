"""R1c: the shelf arrangement kept on the laptop, covers, delete to trash beside running
workers, and the trash."""

import json
import os
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from audiobook import attribution as at
from audiobook import shelf as shelves
from audiobook.app import Settings, create_app
from audiobook.auth import COOKIE_NAME
from audiobook.gpuworker import RENDER, GpuWorker
from audiobook.jobqueue import JobQueue
from audiobook.library import (TRASH_DIR, BookBusy, BookDeleting, BookExists, BookNotFound,
                               Library)
from audiobook.textio import normalise
from audiobook.worker import KIND as ATTRIBUTE, AttributionWorker
from tests.test_attribution import BOOK, CLIENT, HOST, TOKEN, FakeClient, upload, wait_for
from tests.test_voices import FakeGpu

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
WEBP = b"RIFF\x10\x00\x00\x00WEBPVP8 " + b"\x00" * 64


def make(tmp_path, **more):
    settings = Settings(root=tmp_path / "books", allowed_hosts=[HOST],
                        attribution_client=lambda _model: FakeClient(), run_worker=False, **more)
    c = TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}")
    c.cookies.set(COOKIE_NAME, TOKEN)
    return c, settings


def listed(c, book_id):
    return next(b for b in c.get("/api/books").json()["books"] if b["id"] == book_id)


def wait_until(check, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.01)
    return False


def in_thread(fn, *args):
    """Run fn in a thread; the returned dict gets "result" or "error" when it ends."""
    out: dict = {}

    def run():
        try:
            out["result"] = fn(*args)
        except BaseException as exc:  # noqa: BLE001 - handed to the test
            out["error"] = exc

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    out["thread"] = thread
    return out


# --- the arrangement ----------------------------------------------------------------------


def test_damaged_or_junk_shelf_data_is_dropped_never_an_error(tmp_path):
    c, settings = make(tmp_path)
    book_id = upload(c)
    path = settings.state_dir / shelves.SHELF_FILE
    group_list = json.dumps({"groups": [{"id": "0000000a", "name": "G"}], "books": {book_id: {"group": []}}})
    for junk, encoding in (("not json", "utf-8"), ("[1, 2]", "utf-8"),
                           (json.dumps({"books": [1], "groups": "x"}), "utf-8"),
                           (json.dumps({"groups": []}), "utf-16"),  # not UTF-8
                           (group_list, "utf-8")):  # an unhashable group
        path.write_text(junk, encoding=encoding)
        r = c.get("/api/books")
        assert r.status_code == 200
        book = r.json()["books"][0]
        assert (book["title"], book["author"], book["group"], book["pinned"]) == ("书", None, None, False)
        assert r.json()["groups"] == ([{"id": "0000000a", "name": "G", "order": 0}] if junk == group_list else [])
    path.write_text(json.dumps({
        "groups": [{"id": "0000000a", "name": "  Read\nlater ", "order": 3},
                   {"id": "0000000a", "name": "twice"}, {"id": "../x", "name": "bad id"},
                   {"id": "0000000b", "name": ""}, "junk"],
        "books": {book_id: {"title": "  Shown ", "author": 5, "group": "0000000a", "pinned": "yes",
                            "order": -1},
                  "../etc": {"title": "x"}, "0123456789ab": "junk"},
    }), encoding="utf-8")
    data = c.get("/api/books").json()
    assert data["groups"] == [{"id": "0000000a", "name": "Read later", "order": 0}]
    book = data["books"][0]
    assert (book["title"], book["original_title"], book["author"], book["group"], book["pinned"],
            book["order"]) == ("Shown", "书", None, "0000000a", False, None)


def test_shelf_data_per_book_merges_into_the_list_and_the_book(tmp_path):
    c, _ = make(tmp_path)
    book_id = upload(c)
    base = f"/api/books/{book_id}/shelf"
    assert c.post(base, json={"title": "新名"}).status_code == 403  # needs the client header
    r = c.post(base, json={"title": " 新名\t", "author": "某人", "pinned": True}, headers=CLIENT)
    assert r.status_code == 200 and r.json()["shelf"] == {"title": "新名", "author": "某人", "pinned": True}
    book = listed(c, book_id)
    assert (book["title"], book["original_title"], book["author"], book["pinned"]) == ("新名", "书", "某人", True)
    assert c.get(f"/api/books/{book_id}").json()["title"] == "新名"
    # Only the fields sent change; null or "" clears one.
    c.post(base, json={"author": None}, headers=CLIENT)
    c.post(base, json={"title": ""}, headers=CLIENT)
    book = listed(c, book_id)
    assert (book["title"], book["author"], book["pinned"]) == ("书", None, True)
    assert c.post(base, json={"pinned": False}, headers=CLIENT).json()["shelf"] == {}
    assert c.post(base, json={"group": "0000000a"}, headers=CLIENT).json() == {"error": "no_group"}
    bad = [{"colour": "red"}, {"pinned": "yes"}, {"group": "../x"}, {"title": "x" * 1001}]
    assert [c.post(base, json=b, headers=CLIENT).status_code for b in bad] == [422] * 4
    assert c.post("/api/books/0123456789ab/shelf", json={"pinned": True},
                  headers=CLIENT).status_code == 404


def test_groups_create_rename_order_and_delete_leaves_books_ungrouped(tmp_path):
    c, _ = make(tmp_path)
    book_id = upload(c)
    a = c.post("/api/shelf/groups", json={"name": "Later"}, headers=CLIENT).json()["group"]
    b = c.post("/api/shelf/groups", json={"name": "Done"}, headers=CLIENT).json()["group"]
    assert c.post("/api/shelf/groups", json={"name": " \n"}, headers=CLIENT).status_code == 422
    assert [g["name"] for g in c.get("/api/books").json()["groups"]] == ["Later", "Done"]
    c.post(f"/api/books/{book_id}/shelf", json={"group": b["id"]}, headers=CLIENT)
    assert listed(c, book_id)["group"] == b["id"]
    r = c.post(f"/api/shelf/groups/{a['id']}", json={"name": "Soon"}, headers=CLIENT)
    assert [g["name"] for g in r.json()["groups"]] == ["Soon", "Done"]
    r = c.post("/api/shelf/groups/order", json={"groups": [b["id"]]}, headers=CLIENT)
    assert [(g["name"], g["order"]) for g in r.json()["groups"]] == [("Done", 0), ("Soon", 1)]
    assert c.post("/api/shelf/groups/0000000f", json={"name": "x"}, headers=CLIENT).status_code == 404
    assert c.post("/api/shelf/groups/0000000f/delete", headers=CLIENT).status_code == 404
    r = c.post(f"/api/shelf/groups/{b['id']}/delete", headers=CLIENT)
    assert [g["name"] for g in r.json()["groups"]] == ["Soon"]
    assert listed(c, book_id)["group"] is None


def test_there_is_a_limit_on_groups(tmp_path, monkeypatch):
    monkeypatch.setattr(shelves, "MAX_GROUPS", 2)
    c, _ = make(tmp_path)
    for name in ("a", "b"):
        c.post("/api/shelf/groups", json={"name": name}, headers=CLIENT)
    r = c.post("/api/shelf/groups", json={"name": "c"}, headers=CLIENT)
    assert (r.status_code, r.json()) == (409, {"error": "too_many_groups"})


def test_manual_order_only_for_live_books(tmp_path, monkeypatch):
    c, settings = make(tmp_path)
    first, second = upload(c), upload(c)
    r = c.post("/api/shelf/order", json={"books": [second, "0123456789ab", "../x", first]},
               headers=CLIENT)
    assert r.status_code == 200
    assert (listed(c, second)["order"], listed(c, first)["order"]) == (0, 1)
    stored = json.loads((settings.state_dir / shelves.SHELF_FILE).read_text("utf-8"))
    assert set(stored["books"]) == {first, second}
    too_many = {"books": ["0123456789ab"] * 901}
    assert c.post("/api/shelf/order", json=too_many, headers=CLIENT).status_code in (413, 422)


# --- covers -------------------------------------------------------------------------------


def test_image_types_by_their_first_bytes():
    assert [shelves.image_type(d) for d in (PNG, JPEG, WEBP)] == ["image/png", "image/jpeg", "image/webp"]
    for data in (b"", b"GIF89a....", b"<svg xmlns='http://www.w3.org/2000/svg'/>", b"RIFF\0\0\0\0WAVE"):
        assert shelves.image_type(data) is None


def test_cover_upload_serve_and_remove(tmp_path):
    c, settings = make(tmp_path)
    book_id = upload(c)
    base = f"/api/books/{book_id}/cover"
    assert listed(c, book_id)["cover"] is None
    assert c.get(base).status_code == 404
    assert c.post(base, content=PNG).status_code == 403
    r = c.post(base, content=b"<svg/>", headers=CLIENT)
    assert (r.status_code, r.json()) == (415, {"error": "not_image"})
    r = c.post(base, content=PNG, headers=CLIENT)
    version = r.json()["cover"]
    assert r.status_code == 200 and version and listed(c, book_id)["cover"] == version
    got = c.get(base)
    assert got.content == PNG and got.headers["content-type"] == "image/png"
    assert got.headers["x-content-type-options"] == "nosniff"
    time.sleep(0.01)
    r = c.post(base, content=WEBP + b"\x01", headers=CLIENT)
    assert r.json()["cover"] != version and c.get(base).headers["content-type"] == "image/webp"
    assert c.post(base + "/remove", headers=CLIENT).json() == {"cover": None}
    assert c.get(base).status_code == 404 and listed(c, book_id)["cover"] is None
    assert c.post("/api/books/0123456789ab/cover", content=PNG, headers=CLIENT).status_code == 404


def test_cover_size_limit(tmp_path):
    c, _ = make(tmp_path)
    book_id = upload(c)
    big = PNG + b"\x00" * shelves.MAX_COVER_BYTES
    r = c.post(f"/api/books/{book_id}/cover", content=big, headers=CLIENT)
    assert r.status_code == 413
    ok = PNG + b"\x00" * (shelves.MAX_COVER_BYTES - len(PNG))
    assert c.post(f"/api/books/{book_id}/cover", content=ok, headers=CLIENT).status_code == 200
    # Other routes keep the small cap.
    assert c.post(f"/api/books/{book_id}/shelf", content=b"{" + b" " * 20_000 + b"}",
                  headers={**CLIENT, "Content-Type": "application/json"}).status_code == 413


# --- delete and the trash -------------------------------------------------------------------


def test_delete_moves_the_book_to_the_trash_and_restore_brings_it_back(tmp_path):
    c, settings = make(tmp_path)
    book_id = upload(c)
    other = upload(c)
    c.post(f"/api/books/{book_id}/shelf", json={"title": "Shown", "pinned": True}, headers=CLIENT)
    c.post(f"/api/books/{book_id}/cover", content=PNG, headers=CLIENT)
    assert c.post(f"/api/books/{book_id}/delete").status_code == 403
    r = c.post(f"/api/books/{book_id}/delete", headers=CLIENT)
    assert r.status_code == 200
    assert r.json()["deleted"]["id"] == book_id and r.json()["deleted"]["title"] == "Shown"
    assert [b["id"] for b in c.get("/api/books").json()["books"]] == [other]
    for path in ("", "/text", "/cover", "/position"):
        assert c.get(f"/api/books/{book_id}{path}").status_code == 404
    assert c.post(f"/api/books/{book_id}/delete", headers=CLIENT).status_code == 404
    assert (settings.root / TRASH_DIR / book_id / "source.txt").is_file()
    (trashed,) = c.get("/api/trash").json()["books"]
    assert trashed["id"] == book_id and trashed["title"] == "Shown" and trashed["size"] > len(PNG)
    assert trashed["deleted"].endswith("+00:00")
    assert c.post(f"/api/trash/{book_id}/restore").status_code == 403
    assert c.post(f"/api/trash/{book_id}/restore", headers=CLIENT).json() == {"restored": book_id}
    book = listed(c, book_id)
    assert (book["title"], book["pinned"], bool(book["cover"])) == ("Shown", True, True)
    assert not (settings.root / book_id / "deleted.json").exists()
    assert c.get("/api/trash").json() == {"books": []}
    assert c.post(f"/api/trash/{book_id}/restore", headers=CLIENT).status_code == 404


def test_restore_refuses_when_a_live_book_has_the_id(tmp_path):
    lib = Library(tmp_path)
    book_id = lib.create(normalise(BOOK), "书")
    lib.delete(book_id, lambda: None)
    (tmp_path / book_id).mkdir()
    with pytest.raises(BookExists):
        lib.restore(book_id)
    assert (tmp_path / TRASH_DIR / book_id / "source.txt").is_file()


def test_empty_and_remove_one_for_good(tmp_path):
    c, settings = make(tmp_path)
    ids = [upload(c) for _ in range(3)]
    for book_id in ids:
        c.post(f"/api/books/{book_id}/shelf", json={"author": "A"}, headers=CLIENT)
        c.post(f"/api/books/{book_id}/delete", headers=CLIENT)
    assert {b["id"] for b in c.get("/api/trash").json()["books"]} == set(ids)
    assert c.post(f"/api/trash/{ids[0]}/delete", headers=CLIENT).json() == {"removed": 1}
    assert c.post(f"/api/trash/{ids[0]}/delete", headers=CLIENT).status_code == 404
    assert c.post("/api/trash/empty", headers=CLIENT).json() == {"removed": 2}
    assert c.get("/api/trash").json() == {"books": []}
    assert os.listdir(settings.root / TRASH_DIR) == []
    stored = json.loads((settings.state_dir / shelves.SHELF_FILE).read_text("utf-8"))
    assert stored["books"] == {}  # the arrangement of books gone for good is dropped
    assert c.post("/api/trash/../x/delete", headers=CLIENT).status_code == 404


def test_empty_removes_only_the_books_the_client_listed(tmp_path):
    """The client confirms emptying the books it showed: a book deleted meanwhile (from
    another device) stays in the trash, restorable."""
    c, settings = make(tmp_path)
    shown = [upload(c) for _ in range(2)]
    for book_id in shown:
        c.post(f"/api/books/{book_id}/delete", headers=CLIENT)
    later = upload(c)
    c.post(f"/api/books/{later}/delete", headers=CLIENT)
    gone = "ffffffffffff"  # restored or removed meanwhile: nothing to do
    r = c.post("/api/trash/empty", json={"books": [*shown, gone]}, headers=CLIENT)
    assert r.json() == {"removed": 2}
    assert [b["id"] for b in c.get("/api/trash").json()["books"]] == [later]
    assert c.post("/api/trash/empty", json={"books": []}, headers=CLIENT).json() == {"removed": 0}
    assert c.post("/api/trash/empty", json={"books": ["../x"]}, headers=CLIENT).status_code == 422
    assert c.post("/api/trash/empty", json={"books": [later], "all": True}, headers=CLIENT).status_code == 422
    assert [b["id"] for b in c.get("/api/trash").json()["books"]] == [later]
    # Without a list (an older client), everything in the trash goes, as before.
    assert c.post("/api/trash/empty", headers=CLIENT).json() == {"removed": 1}
    assert c.get("/api/trash").json() == {"books": []}


def test_removing_for_good_never_follows_links_out_of_the_trash(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep", encoding="utf-8")
    lib = Library(tmp_path / "books")
    book_id = lib.create(normalise(BOOK), "书")
    lib.delete(book_id, lambda: None)
    trash = tmp_path / "books" / TRASH_DIR
    os.symlink(outside, trash / book_id / "link", target_is_directory=True)
    os.symlink(outside, trash / "0123456789ab", target_is_directory=True)  # an entry that is a link
    assert [b["id"] for b in lib.trash()] == [book_id]
    with pytest.raises(BookNotFound):
        lib.purge("0123456789ab")
    with pytest.raises(BookNotFound):
        lib.restore("0123456789ab")
    assert lib.empty_trash() == ([book_id], [])
    assert (outside / "keep.txt").read_text(encoding="utf-8") == "keep"
    assert os.path.islink(trash / "0123456789ab")  # left alone, never followed


def test_the_trash_is_not_a_book_and_the_staging_sweep_leaves_it(tmp_path):
    lib = Library(tmp_path)
    book_id = lib.create(normalise(BOOK), "书")
    lib.delete(book_id, lambda: None)
    old = time.time() - 3 * 3600
    os.utime(tmp_path / TRASH_DIR, (old, old))
    os.utime(tmp_path / TRASH_DIR / book_id, (old, old))
    lib = Library(tmp_path)  # sweeps staging folders at start
    assert (tmp_path / TRASH_DIR / book_id / "source.txt").is_file()
    assert lib.list() == []
    with pytest.raises(BookNotFound):
        lib.folder(TRASH_DIR)
    # A new upload never takes an id that is in the trash.
    assert lib.create(normalise(BOOK), "书") != book_id


# --- the order of a delete beside the workers -----------------------------------------------


def test_delete_marks_first_then_cancels_then_waits_for_holders(tmp_path):
    lib = Library(tmp_path)
    book_id = lib.create(normalise(BOOK), "书")
    seen = {}

    def cancel():
        seen["marked"] = lib.deleting(book_id)
        try:
            lib.enter(book_id)
        except BookDeleting:
            seen["refused"] = True

    lib.enter(book_id)  # a worker mid-job
    out = in_thread(lib.delete, book_id, cancel, None, 5.0)
    assert wait_until(lambda: "marked" in seen)
    assert seen == {"marked": True, "refused": True}
    time.sleep(0.2)
    assert out["thread"].is_alive() and (tmp_path / book_id).is_dir()  # waits for it
    lib.leave(book_id)
    out["thread"].join(5)
    assert out["result"]["id"] == book_id and not (tmp_path / book_id).exists()
    assert not lib.deleting(book_id)
    with pytest.raises(BookNotFound):
        lib.enter(book_id)


def test_delete_gives_up_and_leaves_the_book_when_holders_stay(tmp_path):
    lib = Library(tmp_path)
    book_id = lib.create(normalise(BOOK), "书")
    lib.enter(book_id)
    with pytest.raises(BookBusy):
        lib.delete(book_id, lambda: None, wait=0.2)
    lib.leave(book_id)
    assert not lib.deleting(book_id) and (tmp_path / book_id / "source.txt").is_file()
    with lib.hold(book_id):
        pass  # not marked any more
    assert lib.trash() == []


def test_delete_gives_up_when_the_folder_stays_in_use(tmp_path, monkeypatch):
    lib = Library(tmp_path)
    book_id = lib.create(normalise(BOOK), "书")
    real = os.rename

    def in_use(src, dst):
        if Path(src).name == book_id:
            raise PermissionError("in use")
        return real(src, dst)

    monkeypatch.setattr("audiobook.library.time.sleep", lambda s: None)
    monkeypatch.setattr(os, "rename", in_use)
    with pytest.raises(BookBusy):
        lib.delete(book_id, lambda: None)
    monkeypatch.setattr(os, "rename", real)
    assert (tmp_path / book_id).is_dir() and not lib.deleting(book_id)


@pytest.fixture
def analysed(tmp_path):
    lib = Library(tmp_path / "books")
    book_id = lib.create(normalise(BOOK), "书")
    folder = lib.folder(book_id)
    assert at.run_book(folder, FakeClient(), lambda: False, lambda s: None) == "done"
    return lib, book_id, folder


def test_delete_waits_for_a_gpu_job_mid_step_then_moves_the_book(analysed, tmp_path):
    lib, book_id, folder = analysed
    queue = JobQueue(tmp_path / "state" / "q.sqlite3")
    gpu = FakeGpu()
    gpu.gate = threading.Event()
    worker = GpuWorker(lib, queue, lambda: gpu, poll=0.05)
    job = queue.add(RENDER, book_id, {"chapters": [0, 1]})
    assert worker.start()
    try:
        assert wait_until(lambda: len(gpu.calls) == 1)  # the worker is inside a GPU call
        out = in_thread(lib.delete, book_id, lambda: queue.cancel_book(book_id), None, 10.0)
        assert wait_until(lambda: queue.state_of(job) == "cancelled")
        time.sleep(0.2)
        assert out["thread"].is_alive() and folder.is_dir()  # the step under way ends first
        gpu.gate.set()
        out["thread"].join(10)
        assert "result" in out, out.get("error")
        assert not folder.exists() and (lib.root / TRASH_DIR / book_id / "source.txt").is_file()
        assert len(gpu.calls) == 1  # no step after the cancel
        assert queue.state_of(job) == "cancelled"
        time.sleep(0.1)
        assert not folder.exists()  # nothing recreated the folder
    finally:
        gpu.gate.set()
        worker.stop()


def test_a_gpu_job_mid_step_that_outlasts_the_wait_leaves_the_book_in_place(analysed, tmp_path):
    lib, book_id, folder = analysed
    queue = JobQueue(tmp_path / "state" / "q.sqlite3")
    gpu = FakeGpu()
    gpu.gate = threading.Event()
    worker = GpuWorker(lib, queue, lambda: gpu, poll=0.05)
    job = queue.add(RENDER, book_id, {"chapters": [0]})
    assert worker.start()
    try:
        assert wait_until(lambda: len(gpu.calls) == 1)
        with pytest.raises(BookBusy):
            lib.delete(book_id, lambda: queue.cancel_book(book_id), wait=0.2)
        assert folder.is_dir() and not lib.deleting(book_id)
        gpu.gate.set()
        assert wait_until(lambda: not lib._holds)
        assert queue.state_of(job) == "cancelled" and len(gpu.calls) == 1
        # Tried again once the worker has left: it goes.
        lib.delete(book_id, lambda: queue.cancel_book(book_id), wait=5.0)
        assert not folder.exists()
    finally:
        gpu.gate.set()
        worker.stop()


def test_a_job_claimed_while_its_book_is_deleted_does_not_start(analysed, tmp_path):
    lib, book_id, folder = analysed
    queue = JobQueue(tmp_path / "state" / "q.sqlite3")
    gpu = FakeGpu()
    worker = GpuWorker(lib, queue, lambda: gpu)
    job = queue.add(RENDER, book_id, {"chapters": [0]})
    claimed = queue.claim_any(("voices", RENDER))  # claimed just before the delete began
    lib.enter(book_id)  # someone else still in it, so the delete is under way
    out = in_thread(lib.delete, book_id, lambda: None, None, 5.0)
    assert wait_until(lambda: lib.deleting(book_id))
    worker._run(*claimed)
    assert queue.state_of(job) == "cancelled" and gpu.calls == []
    lib.leave(book_id)
    out["thread"].join(5)
    assert not folder.exists()
    # Claimed before the delete, started after it: the book is gone, nothing is made again.
    job = queue.add(RENDER, book_id, {"chapters": [0]})
    worker._run(*queue.claim_any(("voices", RENDER)))
    assert queue.state_of(job) == "failed" and gpu.calls == [] and not folder.exists()


def test_delete_waits_for_the_attribution_worker_mid_request(tmp_path):
    lib = Library(tmp_path / "books")
    book_id = lib.create(normalise(BOOK), "书")
    queue = JobQueue(tmp_path / "state" / "q.sqlite3")
    asked, release = threading.Event(), threading.Event()

    class Slow(FakeClient):
        def complete(self, system, user, wait):
            asked.set()
            release.wait(5)  # a DeepSeek request cannot be cut short
            return super().complete(system, user, wait)

    worker = AttributionWorker(lib, queue, Slow, poll=0.05)
    job = queue.enqueue(ATTRIBUTE, book_id)
    assert worker.start()
    try:
        assert asked.wait(5)
        out = in_thread(lib.delete, book_id, lambda: queue.cancel_book(book_id), None, 10.0)
        time.sleep(0.2)
        assert out["thread"].is_alive() and (tmp_path / "books" / book_id).is_dir()
        release.set()
        out["thread"].join(10)
        assert "result" in out, out.get("error")
        assert queue.state_of(job) == "cancelled"
        assert not (tmp_path / "books" / book_id).exists()
        time.sleep(0.1)
        assert not (tmp_path / "books" / book_id).exists()
    finally:
        release.set()
        worker.stop()


def test_api_refuses_writes_while_a_delete_waits_for_the_gpu(tmp_path):
    gpu = FakeGpu()
    settings = Settings(root=tmp_path / "books", allowed_hosts=[HOST], attribution_client=lambda _model: FakeClient(),
                        gpu_factory=lambda: gpu, delete_wait=10.0)
    with TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}") as c:
        c.cookies.set(COOKIE_NAME, TOKEN)
        book_id = upload(c)
        base = f"/api/books/{book_id}"
        c.post(base + "/attribution", json={"action": "start"}, headers=CLIENT)
        wait_for(c, book_id, {"done"})
        gpu.gate = threading.Event()
        c.post(base + "/render", json={"action": "start"}, headers=CLIENT)
        assert wait_until(lambda: len(gpu.calls) == 1)
        out = in_thread(lambda: c.post(base + "/delete", headers=CLIENT))
        assert wait_until(lambda: c.post(base + "/position", headers=CLIENT, json={
            "chapter": 0, "paragraph": 0, "updated": 1}).status_code == 409)
        refused = [
            c.post(base + "/position", json={"chapter": 0, "paragraph": 0, "updated": 1}, headers=CLIENT),
            c.post(base + "/bookmarks", json={"bookmarks": []}, headers=CLIENT),
            c.post(base + "/render", json={"action": "start"}, headers=CLIENT),
            c.post(base + "/chapters/0/render-next", headers=CLIENT),
            c.post(base + "/attribution", json={"action": "start"}, headers=CLIENT),
            c.post(base + "/voices", json={"action": "start"}, headers=CLIENT),
            c.post(base + "/shelf", json={"pinned": True}, headers=CLIENT),
            c.post(base + "/cover", content=PNG, headers=CLIENT),
            c.post(base + "/delete", headers=CLIENT),
        ]
        assert [r.status_code for r in refused] == [409] * 9
        assert [r.json()["error"] for r in refused] == ["deleting"] * 8 + ["book_busy"]
        gpu.gate.set()
        out["thread"].join(10)
        assert out["result"].status_code == 200
        assert c.get(base).status_code == 404
        assert c.get("/api/queue").json()["jobs"]["queued"] == 0
        # Restored, the book is whole and works again.
        c.post(f"/api/trash/{book_id}/restore", headers=CLIENT)
        assert c.post(base + "/position", json={"chapter": 0, "paragraph": 0, "updated": 1},
                      headers=CLIENT).status_code == 200


def test_api_delete_answers_busy_when_the_worker_stays(tmp_path):
    gpu = FakeGpu()
    settings = Settings(root=tmp_path / "books", allowed_hosts=[HOST], attribution_client=lambda _model: FakeClient(),
                        gpu_factory=lambda: gpu, delete_wait=0.2)
    with TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}") as c:
        c.cookies.set(COOKIE_NAME, TOKEN)
        book_id = upload(c)
        base = f"/api/books/{book_id}"
        c.post(base + "/attribution", json={"action": "start"}, headers=CLIENT)
        wait_for(c, book_id, {"done"})
        gpu.gate = threading.Event()
        c.post(base + "/render", json={"action": "start"}, headers=CLIENT)
        assert wait_until(lambda: len(gpu.calls) == 1)
        r = c.post(base + "/delete", headers=CLIENT)
        assert (r.status_code, r.json()) == (409, {"error": "book_busy"})
        assert c.get(base).status_code == 200
        assert c.post(base + "/shelf", json={"pinned": True}, headers=CLIENT).status_code == 200
        gpu.gate.set()


# --- review findings ------------------------------------------------------------------------


def test_delete_cancels_again_what_a_request_queued_before_it_left(tmp_path):
    """A request that entered before the mark may queue a job after the first cancel (a
    render approval queues the remaining chapters at its end): the second cancel, once
    every holder has left, catches it, so no job is left queued for a book in the trash."""
    lib = Library(tmp_path)
    book_id = lib.create(normalise(BOOK), "书")
    queued: list[str] = []
    calls: list[list[str]] = []

    def cancel():
        calls.append(list(queued))
        queued.clear()

    lib.enter(book_id)  # a render approval under way
    out = in_thread(lib.delete, book_id, cancel, None, 5.0)
    assert wait_until(lambda: len(calls) == 1)
    queued.append("render chapter 2")  # queued by the request after the first cancel
    lib.leave(book_id)
    out["thread"].join(5)
    assert out["result"]["id"] == book_id
    assert calls == [[], ["render chapter 2"]] and queued == []


def test_delete_answers_busy_when_the_second_cancel_fails(tmp_path):
    lib = Library(tmp_path)
    book_id = lib.create(normalise(BOOK), "书")
    calls = []

    def cancel():
        calls.append(1)
        if len(calls) == 2:
            raise RuntimeError("database is locked")

    with pytest.raises(BookBusy):
        lib.delete(book_id, cancel)
    assert (tmp_path / book_id / "source.txt").is_file() and not lib.deleting(book_id)


def test_empty_trash_goes_on_past_a_busy_book_and_reports_what_it_removed(tmp_path, monkeypatch):
    c, settings = make(tmp_path)
    ids = [upload(c) for _ in range(3)]
    for book_id in ids:
        c.post(f"/api/books/{book_id}/shelf", json={"author": "A"}, headers=CLIENT)
        c.post(f"/api/books/{book_id}/delete", headers=CLIENT)
    busy = ids[1]
    real = os.rename

    def in_use(src, dst):
        if Path(src).name == busy:
            raise PermissionError("in use")
        return real(src, dst)

    monkeypatch.setattr("audiobook.library.time.sleep", lambda s: None)
    monkeypatch.setattr(os, "rename", in_use)
    r = c.post("/api/trash/empty", headers=CLIENT)
    assert (r.status_code, r.json()) == (409, {"error": "book_busy"})
    monkeypatch.setattr(os, "rename", real)
    assert [b["id"] for b in c.get("/api/trash").json()["books"]] == [busy]
    assert os.listdir(settings.root / TRASH_DIR) == [busy]
    stored = json.loads((settings.state_dir / shelves.SHELF_FILE).read_text("utf-8"))
    assert set(stored["books"]) == {busy}  # those removed for good are forgotten
    assert c.post("/api/trash/empty", headers=CLIENT).json() == {"removed": 1}


def test_listing_the_trash_does_not_hold_up_a_restore(tmp_path, monkeypatch):
    """Sizing the trashed books (gigabytes of audio) and sweeping leftover removals run
    outside the trash lock, which uploads, deletes and restores wait for."""
    lib = Library(tmp_path)
    book_id = lib.create(normalise(BOOK), "书")
    lib.delete(book_id, lambda: None)
    sizing, release = threading.Event(), threading.Event()
    real = __import__("audiobook.library", fromlist=["_tree_size"])._tree_size

    def slow_size(folder):
        sizing.set()
        release.wait(5)
        return real(folder)

    monkeypatch.setattr("audiobook.library._tree_size", slow_size)
    out = in_thread(lib.trash)
    assert sizing.wait(5)
    done = in_thread(lib.restore, book_id)
    done["thread"].join(2)
    restored_while_listing = not done["thread"].is_alive()
    release.set()
    out["thread"].join(5)
    assert restored_while_listing and "error" not in done
    assert (tmp_path / book_id / "source.txt").is_file()
    assert "error" not in out
