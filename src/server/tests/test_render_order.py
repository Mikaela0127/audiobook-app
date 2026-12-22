"""R2b: chapters render ahead of the reading place, and "render this next"."""

import json
import sqlite3
import threading
import time
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

from audiobook import attribution as at
from audiobook import providers as pv
from audiobook import render, renderorder
from audiobook.app import Settings, create_app
from audiobook.auth import COOKIE_NAME
from audiobook.gpuworker import KINDS, RENDER, GpuWorker
from audiobook.jobqueue import JobQueue
from audiobook.library import Library
from audiobook.textio import normalise
from tests.test_attribution import CLIENT, HOST, TOKEN, FakeClient
from tests.test_voices import FakeGpu

NUMBERS = "一二三四五六七八九十"
CHAPTERS = 12
# Invented text: twelve short chapters, one quote each.
BOOK = "".join(
    f"第{NUMBERS[n] if n < 10 else '十' + NUMBERS[n - 10]}章 山路\n张三说：“走吧。”\n天黑了。\n"
    for n in range(CHAPTERS))


# --- the rules ---------------------------------------------------------------------------


def test_reading_order_starts_at_the_reading_place():
    chapters = [0, 1, 2, 3, 4, 5]
    assert renderorder.reading_order(chapters, 3) == [3, 4, 5, 0, 1, 2]
    assert renderorder.reading_order(chapters, 0) == chapters
    assert renderorder.reading_order(chapters, None) == chapters
    assert renderorder.reading_order(chapters, 99) == chapters  # not in the book
    assert renderorder.ranks(chapters, 4) == {4: 0, 5: 1, 0: 2, 1: 3, 2: 4, 3: 5}


def test_a_far_move_or_a_move_to_a_waiting_chapter_reorders():
    chapters = list(range(20))
    far = renderorder.FAR_CHAPTERS
    assert not renderorder.moved_far(chapters, 5, 5, {5})  # not moved
    assert not renderorder.moved_far(chapters, 5, 5 + far, set())  # reading on
    assert not renderorder.moved_far(chapters, 5, 5 - far, set())  # back a little
    assert renderorder.moved_far(chapters, 5, 6 + far, set())
    assert renderorder.moved_far(chapters, 5, 4 - far, set())
    assert renderorder.moved_far(chapters, 5, 6, {6})  # its job is still waiting
    assert renderorder.moved_far(chapters, None, 6, set())  # a first place


# --- the queue ---------------------------------------------------------------------------


def snapshot(q, where="1 = 1", args=()):
    with closing(sqlite3.connect(q.path)) as db:
        return db.execute(f"SELECT id, kind, book_id, priority, state, payload FROM jobs "
                          f"WHERE {where} ORDER BY id", args).fetchall()


def claim_order(q, book_id):
    """The book's queued render chapters in the order the worker takes them."""
    with closing(sqlite3.connect(q.path)) as db:
        rows = db.execute("SELECT payload FROM jobs WHERE kind = ? AND book_id = ? AND "
                          "state = 'queued' ORDER BY priority DESC, id", (RENDER, book_id))
        return [json.loads(raw)["chapters"][0] for (raw,) in rows]


def ahead(q, book_id, chapters):
    return [q.add(RENDER, book_id, {"chapters": [c], "ahead": True}) for c in chapters]


def test_reorder_moves_only_the_books_queued_read_ahead(tmp_path):
    q = JobQueue(tmp_path / "q.sqlite3")
    ahead(q, "a", [1])
    trial = q.add(RENDER, "a", {"chapters": [0]}, priority=5)
    ahead(q, "b", [1, 2])
    ahead(q, "a", [2, 3, 4, 5])
    ahead(q, "b", [3])
    q.add("attribute", "a", {})
    q.add("voices", "a", {"rounds": []})
    running = q.claim_any(KINDS)[0]  # the trial chapter (priority 5)
    assert running == trial
    others = snapshot(q, "book_id != 'a' OR kind != ? OR priority != 0", (RENDER,))
    ids = [row[0] for row in snapshot(q, "book_id = 'a' AND kind = ? AND priority = 0", (RENDER,))]
    ranks = renderorder.ranks([0, 1, 2, 3, 4, 5], 4)
    assert q.reorder(RENDER, "a", renderorder.AHEAD, ranks.__getitem__) == 5
    assert claim_order(q, "a") == [4, 5, 1, 2, 3]
    # The same jobs (ids, priority) in the same places; other books, other kinds and
    # the running trial chapter are untouched.
    after = snapshot(q, "book_id = 'a' AND kind = ? AND priority = 0", (RENDER,))
    assert [row[0] for row in after] == ids and {row[4] for row in after} == {"queued"}
    assert snapshot(q, "book_id != 'a' OR kind != ? OR priority != 0", (RENDER,)) == others
    assert q.state_of(trial) == "running"
    assert q.reorder(RENDER, "a", renderorder.AHEAD, ranks.__getitem__) == 0  # already so


def test_reorder_never_touches_the_running_job(tmp_path):
    q = JobQueue(tmp_path / "q.sqlite3")
    first, *_ = ahead(q, "a", [3, 4, 5, 6])
    assert q.claim(RENDER) == (first, "a")
    q.reorder(RENDER, "a", renderorder.AHEAD, renderorder.ranks([3, 4, 5, 6], 6).__getitem__)
    assert q.payload(first) == {"chapters": [3], "ahead": True}
    assert claim_order(q, "a") == [6, 4, 5]


def test_a_claim_during_a_reorder_waits_for_it(tmp_path):
    """The worker claims while the re-order is between its read and its writes: the claim
    blocks until the re-order commits, then takes the new first chapter."""
    q = JobQueue(tmp_path / "q.sqlite3")
    ahead(q, "a", [1, 2, 3, 4])
    claimed = []
    claimer = threading.Thread(target=lambda: claimed.append(q.claim(RENDER)))
    ranks = renderorder.ranks([1, 2, 3, 4], 3)

    def rank(chapter):  # runs inside the re-order's transaction
        if not claimer.is_alive() and not claimed:
            claimer.start()
            time.sleep(0.3)
            assert not claimed  # held by the re-order's write lock
        return ranks[chapter]

    q.reorder(RENDER, "a", renderorder.AHEAD, rank)
    claimer.join(5)
    job_id, _ = claimed[0]
    assert q.payload(job_id)["chapters"] == [3]
    assert claim_order(q, "a") == [4, 1, 2]


def test_a_reorder_during_a_claim_leaves_the_claimed_job(tmp_path):
    """The claim holds the write lock (between its read and its update) when the re-order
    starts: the re-order waits, then finds that job running and leaves it."""
    q = JobQueue(tmp_path / "q.sqlite3")
    ids = ahead(q, "a", [1, 2, 3, 4])
    claim = sqlite3.connect(q.path, timeout=10, isolation_level=None)
    claim.execute("BEGIN IMMEDIATE")
    picked = claim.execute("SELECT id FROM jobs WHERE state = 'queued' "
                           "ORDER BY priority DESC, id LIMIT 1").fetchone()[0]
    done = threading.Event()

    def reorder():
        q.reorder(RENDER, "a", renderorder.AHEAD, renderorder.ranks([1, 2, 3, 4], 4).__getitem__)
        done.set()

    t = threading.Thread(target=reorder)
    t.start()
    assert not done.wait(0.3)  # waiting for the claim's lock
    claim.execute("UPDATE jobs SET state = 'running' WHERE id = ?", (picked,))
    claim.execute("COMMIT")
    claim.close()
    t.join(5)
    assert done.is_set() and picked == ids[0]
    assert q.state_of(picked) == "running" and q.payload(picked)["chapters"] == [1]
    assert claim_order(q, "a") == [4, 2, 3]


def test_move_to_front(tmp_path):
    q = JobQueue(tmp_path / "q.sqlite3")
    ahead(q, "a", [1, 2, 3, 4])
    ahead(q, "b", [1])
    b = snapshot(q, "book_id = 'b'")
    payload = {"chapters": [9], "ahead": True}
    # A queued read-ahead job is raised; a chapter without a job gets one.
    q.move_to_front(RENDER, "a", 3, renderorder.NEXT, {"chapters": [3], "ahead": True})
    assert claim_order(q, "a") == [3, 1, 2, 4]
    q.move_to_front(RENDER, "a", 9, renderorder.NEXT, payload)
    assert claim_order(q, "a") == [9, 3, 1, 2, 4]  # the latest request first
    q.move_to_front(RENDER, "a", 3, renderorder.NEXT, {"chapters": [3], "ahead": True})
    assert claim_order(q, "a") == [3, 9, 1, 2, 4]
    assert snapshot(q, "book_id = 'b'") == b
    # A flag's re-render (higher) stays where it is; a running chapter is not moved.
    flag = q.add(RENDER, "a", {"chapters": [2]}, priority=8)
    assert q.move_to_front(RENDER, "a", 2, renderorder.NEXT, {"chapters": [2]}) == flag
    assert claim_order(q, "a") == [2, 3, 9, 1, 2, 4]
    running = q.claim(RENDER)[0]
    assert q.move_to_front(RENDER, "a", 2, renderorder.NEXT, {"chapters": [2]}) is None
    assert q.state_of(running) == "running" and claim_order(q, "a") == [3, 9, 1, 2, 4]
    # Read-ahead re-ordering leaves "next" alone.
    q.reorder(RENDER, "a", renderorder.AHEAD, renderorder.ranks([1, 2, 3, 4, 9], 4).__getitem__)
    assert claim_order(q, "a") == [3, 9, 4, 1, 2]


def test_render_next_waits_for_another_books_trial_chapter(tmp_path):
    """A trial chapter is one chapter and the user waits on it: "render this next" in
    another book (any number of times) never delays it; a flag still goes first."""
    q = JobQueue(tmp_path / "q.sqlite3")
    trial = q.add(RENDER, "b", {"chapters": [0]}, priority=5)
    ahead(q, "a", [1, 2, 3])
    for chapter in (3, 2):
        q.move_to_front(RENDER, "a", chapter, renderorder.NEXT, {"chapters": [chapter], "ahead": True})
    flag = q.add(RENDER, "c", {"chapters": [4]}, priority=8)
    taken = [q.claim_any(KINDS)[0] for _ in range(3)]
    assert taken[:2] == [flag, trial]
    assert q.payload(taken[2])["chapters"] == [2]  # then the latest "render this next"
    assert renderorder.AHEAD < renderorder.NEXT < 5


# --- the API -----------------------------------------------------------------------------


@pytest.fixture
def laptop(tmp_path):
    """A book of twelve chapters, ten analysed, the trial chapter rendered; no worker runs,
    so the queue stays as the routes leave it."""
    settings = Settings(root=tmp_path / "books", allowed_hosts=[HOST], attribution_client=lambda _model: FakeClient(),
                        gpu_factory=FakeGpu, run_worker=False)
    lib = Library(settings.root)
    book_id = lib.create(normalise(BOOK), "书")
    folder = lib.folder(book_id)
    at.write_options(folder, list(range(10)), False, pv.DEFAULT)
    assert at.run_book(folder, FakeClient(), lambda: False, lambda s: None) == "done"
    queue = JobQueue(settings.state_dir / "queue.sqlite3")
    with TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}") as c:
        c.cookies.set(COOKIE_NAME, TOKEN)
        base = f"/api/books/{book_id}"
        assert c.post(base + "/render", json={"action": "start"}, headers=CLIENT).status_code == 200
        worker = GpuWorker(lib, queue, FakeGpu)

        def run_next():
            job = queue.claim_any(KINDS)
            worker._run(*job)
            return job

        run_next()
        yield c, base, queue, book_id, run_next


def place(c, base, chapter, updated=[1_000]):
    updated[0] += 1
    r = c.post(base + "/position", json={"chapter": chapter, "paragraph": 0, "updated": updated[0]},
               headers=CLIENT)
    assert r.status_code == 200 and r.json()["position"]["chapter"] == chapter


def test_approval_queues_from_the_reading_place(laptop):
    c, base, queue, book_id, _ = laptop
    place(c, base, 6)
    r = c.post(base + "/render", json={"action": "approve"}, headers=CLIENT).json()
    # Chapter 0 has audio; 10 and 11 have no cast yet.
    assert claim_order(queue, book_id) == [6, 7, 8, 9, 1, 2, 3, 4, 5]
    assert [e["chapter"] for e in r["order"]] == [6, 7, 8, 9, 1, 2, 3, 4, 5]
    assert {e["state"] for e in r["order"]} == {"queued"}


def test_approval_without_a_reading_place_keeps_book_order(laptop):
    c, base, queue, book_id, _ = laptop
    c.post(base + "/render", json={"action": "approve"}, headers=CLIENT)
    assert claim_order(queue, book_id) == list(range(1, 10))


def test_the_queue_follows_a_far_move(laptop):
    c, base, queue, book_id, run_next = laptop
    other = queue.add(RENDER, "000000000000", {"chapters": [4], "ahead": True})
    place(c, base, 2)
    c.post(base + "/render", json={"action": "approve"}, headers=CLIENT)
    later = queue.add(RENDER, "111111111111", {"chapters": [4], "ahead": True})
    queue.add("attribute", book_id, {})
    others = snapshot(queue, "id = ? OR kind = 'attribute'", (later,))
    assert claim_order(queue, book_id) == [2, 3, 4, 5, 6, 7, 8, 9, 1]
    # Back to the rendered chapter 0, two chapters away: the order stays.
    place(c, base, 0)
    assert claim_order(queue, book_id) == [2, 3, 4, 5, 6, 7, 8, 9, 1]
    # The worker takes the other book's older job, then chapter 2.
    assert run_next()[2] == "000000000000"
    job_id, _, _ = run_next()
    assert queue.state_of(job_id) == "done"
    running = queue.claim(RENDER)[0]  # chapter 3, left running
    assert queue.payload(running)["chapters"] == [3]
    # A far jump re-orders what waits; the running chapter is left as it is.
    place(c, base, 8)
    assert claim_order(queue, book_id) == [8, 9, 1, 4, 5, 6, 7]
    assert queue.state_of(running) == "running" and queue.payload(running)["chapters"] == [3]
    # A move of one chapter to a chapter that still waits re-orders too.
    place(c, base, 7)
    assert claim_order(queue, book_id) == [7, 8, 9, 1, 4, 5, 6]
    assert snapshot(queue, "id = ? OR kind = 'attribute'", (later,)) == others
    book = c.get(base).json()
    assert [(e["chapter"], e["state"]) for e in book["render"]["order"][:2]] == [(3, "running"), (7, "queued")]


def test_render_this_next(laptop):
    c, base, queue, book_id, run_next = laptop

    def next_(index):
        return c.post(f"{base}/chapters/{index}/render-next", headers=CLIENT)

    assert c.post(f"{base}/chapters/4/render-next").status_code == 403
    r = next_(4)
    assert (r.status_code, r.json()) == (409, {"error": "not_approved"})
    assert (next_(11).status_code, next_(11).json()) == (409, {"error": "no_cast"})
    assert next_(99).status_code == 404
    place(c, base, 2)
    c.post(base + "/render", json={"action": "approve"}, headers=CLIENT)
    r = next_(0)
    assert (r.status_code, r.json()) == (409, {"error": "up_to_date"})
    assert (next_(11).status_code, next_(11).json()) == (409, {"error": "no_cast"})
    r = next_(7)
    assert r.status_code == 200
    assert [e["chapter"] for e in r.json()["order"]] == [7, 2, 3, 4, 5, 6, 8, 9, 1]
    assert claim_order(queue, book_id) == [7, 2, 3, 4, 5, 6, 8, 9, 1]
    r = next_(9).json()
    assert [e["chapter"] for e in r["order"]][:3] == [9, 7, 2]
    # A far move re-orders read-ahead behind what the user asked for.
    place(c, base, 6)
    assert claim_order(queue, book_id) == [9, 7, 6, 8, 1, 2, 3, 4, 5]
    # Rendered chapter 9: now up to date. The running one stays where it is.
    run_next()
    assert next_(9).json() == {"error": "up_to_date"}
    running = queue.claim(RENDER)[0]
    assert queue.payload(running)["chapters"] == [7]
    r = next_(7)
    assert r.status_code == 200 and r.json()["order"][0] == {"chapter": 7, "state": "running", "raised": True}
    assert queue.state_of(running) == "running"
    # A chapter whose audio is out of date (a new flag fix) can be put first again.
    folder = Library(queue.path.parents[1]).folder(book_id)
    render.set_fix(folder, 9, render.plan(folder, 9, {"zhang-san"})[0].key, None)
    assert next_(9).json()["order"][1] == {"chapter": 9, "state": "queued", "raised": True}
    # Plain read-ahead is not raised: the app still offers the button for it.
    assert next_(9).json()["order"][2]["raised"] is False
