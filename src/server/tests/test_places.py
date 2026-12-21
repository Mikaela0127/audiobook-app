"""R2a: two places per book, where the user reads and where the user listens.

Each place keeps its newest write by its own `updated` time; a client that knows one
place (/position) keeps working; the render order follows the reading place only."""

import json
import threading

import pytest

import audiobook.library as library_mod
from audiobook.library import MAX_CLOCK_AHEAD_MS, PLACES_SCHEMA_VERSION, Library
from tests.test_app import CLIENT, TEXT, client, anon, settings, upload  # noqa: F401 (fixtures)
from tests.test_render_order import claim_order, laptop  # noqa: F401 (fixture)


def pos(chapter=1, paragraph=0, updated=1_000, offset=0, seconds=None):
    return {"chapter": chapter, "paragraph": paragraph, "offset": offset, "seconds": seconds,
            "updated": updated}


@pytest.fixture
def lib(tmp_path):
    lib = Library(tmp_path / "books")
    return lib, lib.create(TEXT.decode("utf-8"), "t")


# --- the library ------------------------------------------------------------------------


def test_each_place_keeps_its_own_newest_write(lib):
    lib, book_id = lib
    assert lib.places(book_id) == {"reading": None, "listening": None}
    lib.set_places(book_id, {"reading": pos(paragraph=1, updated=2_000),
                             "listening": pos(paragraph=1, updated=2_000, seconds=3.5)})
    # An older listening write loses on the listening place only; a newer reading write
    # made at the same time on another device stays.
    after = lib.set_places(book_id, {"reading": pos(paragraph=4, updated=2_500),
                                     "listening": pos(paragraph=9, updated=1_500, seconds=80)})
    assert after == {"reading": pos(paragraph=4, updated=2_500),
                     "listening": pos(paragraph=1, updated=2_000, seconds=3.5)}
    assert lib.places(book_id) == after
    # Equally old loses too: the first write of a time stays.
    same = lib.set_places(book_id, {"listening": pos(paragraph=7, updated=2_000, seconds=1)})
    assert same["listening"]["paragraph"] == 1
    newer = lib.set_places(book_id, {"listening": pos(chapter=0, updated=3_000, seconds=1)})
    assert newer["listening"]["chapter"] == 0 and newer["reading"]["paragraph"] == 4


def test_two_writers_at_once_never_lose_the_newer_place(lib):
    # The reader and the player of one phone, or two devices, writing at the same moment:
    # whatever the order in which they arrive, each place ends with its newest write.
    lib, book_id = lib
    writes = [{"reading": pos(paragraph=n, updated=1_000 + n)} for n in range(20)]
    writes += [{"listening": pos(paragraph=n, updated=5_000 + n, seconds=n)} for n in range(20)]
    writes += [{"reading": pos(paragraph=99, updated=900), "listening": pos(paragraph=99, updated=900)}]
    start = threading.Barrier(len(writes))

    def write(change):
        start.wait()
        lib.set_places(book_id, change)

    threads = [threading.Thread(target=write, args=(w,)) for w in reversed(writes)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    places = lib.places(book_id)
    assert places["reading"]["updated"] == 1_019 and places["reading"]["paragraph"] == 19
    assert places["listening"]["updated"] == 5_019 and places["listening"]["seconds"] == 19


def test_a_second_writer_reads_only_after_the_first_has_written(lib, monkeypatch):
    # Without the lock both writers would read the empty file, and the one that wrote
    # last would put back the other's place as None. Each read waits here for the other
    # writer to read too; with the lock it never can, so the wait times out and the
    # writers take turns.
    lib, book_id = lib
    real = library_mod._read_places
    both_read = threading.Barrier(2, timeout=1.0)

    def read_then_wait(folder):
        places = real(folder)
        try:
            both_read.wait()
        except threading.BrokenBarrierError:
            pass
        return places

    monkeypatch.setattr(library_mod, "_read_places", read_then_wait)
    threads = [threading.Thread(target=lib.set_places, args=(book_id, change)) for change in (
        {"reading": pos(paragraph=4, updated=2_000)},
        {"listening": pos(paragraph=7, updated=3_000, seconds=5)})]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    monkeypatch.undo()
    places = lib.places(book_id)
    assert places["reading"] == pos(paragraph=4, updated=2_000)
    assert places["listening"] == pos(paragraph=7, updated=3_000, seconds=5)


def test_the_clock_rules_hold_per_place(lib):
    lib, book_id = lib
    ahead = lib.set_places(book_id, {"listening": pos(updated=10**15, seconds=1)}, now_ms=5_000)
    assert ahead["listening"]["updated"] == 5_000 + MAX_CLOCK_AHEAD_MS
    assert ahead["reading"] is None
    # The laptop's clock went back an hour: a stored time beyond what any client may
    # claim now yields, on each place.
    hour = 3_600_000
    lib.set_places(book_id, {"reading": pos(updated=10 * hour)}, now_ms=10 * hour)
    moved = lib.set_places(book_id, {"reading": pos(chapter=0, updated=10 * hour + 5)}, now_ms=9 * hour)
    assert moved["reading"]["chapter"] == 0 and moved["reading"]["updated"] < 10 * hour


def test_a_file_with_one_position_is_both_places(lib):
    # Written before there were two places (or by a laptop rolled back meanwhile).
    lib, book_id = lib
    one = pos(paragraph=2, updated=1_234, seconds=9.5)
    (lib.folder(book_id) / "position.json").write_text(json.dumps({"version": 1, **one}), "utf-8")
    assert lib.places(book_id) == {"reading": one, "listening": one}
    assert lib.position(book_id) == one


def test_the_file_keeps_the_one_position_for_a_rolled_back_laptop(lib):
    lib, book_id = lib
    lib.set_places(book_id, {"reading": pos(paragraph=5, updated=3_000),
                             "listening": pos(paragraph=1, updated=2_000, seconds=4)})
    data = json.loads((lib.folder(book_id) / "position.json").read_text("utf-8"))
    assert data["version"] == PLACES_SCHEMA_VERSION
    # The keys an older laptop reads: the newer place.
    assert {k: data[k] for k in ("chapter", "paragraph", "updated")} == {
        "chapter": 1, "paragraph": 5, "updated": 3_000}


def test_one_damaged_place_does_not_take_the_other(lib):
    lib, book_id = lib
    good = pos(paragraph=3, updated=10, seconds=2)
    (lib.folder(book_id) / "position.json").write_text(
        json.dumps({"version": 2, "reading": {"chapter": "x"}, "listening": good}), "utf-8")
    assert lib.places(book_id) == {"reading": None, "listening": good}


# --- a client that knows one place --------------------------------------------------------


def test_an_old_client_reading_moves_only_the_reading_place(lib):
    lib, book_id = lib
    lib.set_places(book_id, {"listening": pos(paragraph=1, updated=2_000, seconds=30)})
    one = lib.set_position(book_id, pos(paragraph=8, updated=3_000))
    assert one == pos(paragraph=8, updated=3_000)  # the newer of the two
    places = lib.places(book_id)
    assert places["listening"]["seconds"] == 30 and places["reading"]["paragraph"] == 8


def test_an_old_client_listening_moves_both_places(lib):
    lib, book_id = lib
    lib.set_places(book_id, {"reading": pos(paragraph=1, updated=2_000)})
    lib.set_position(book_id, pos(paragraph=6, updated=2_500, seconds=12))
    places = lib.places(book_id)
    assert places["reading"] == places["listening"] == pos(paragraph=6, updated=2_500, seconds=12)


def test_an_old_client_sees_the_newer_place(lib):
    lib, book_id = lib
    lib.set_places(book_id, {"reading": pos(paragraph=2, updated=1_000),
                             "listening": pos(paragraph=7, updated=4_000, seconds=1)})
    assert lib.position(book_id)["paragraph"] == 7
    # Its own older write loses on the reading place, and it is told the newer one.
    assert lib.set_position(book_id, pos(paragraph=3, updated=900))["paragraph"] == 7


# --- the API ------------------------------------------------------------------------------


def test_places_route(client):
    book_id = upload(client).json()["id"]
    url = f"/api/books/{book_id}/places"
    assert client.get(url).json() == {"reading": None, "listening": None}
    body = {"reading": pos(paragraph=1, updated=2_000), "listening": pos(paragraph=1, updated=2_000, seconds=1.234)}
    r = client.post(url, json=body, headers=CLIENT)
    assert r.status_code == 200
    assert r.json() == {"reading": pos(paragraph=1, updated=2_000),
                        "listening": pos(paragraph=1, updated=2_000, seconds=1.23)}
    # One place alone; the other stays as it is.
    r = client.post(url, json={"listening": pos(chapter=0, updated=3_000, seconds=5)}, headers=CLIENT)
    assert r.json()["reading"]["chapter"] == 1 and r.json()["listening"]["chapter"] == 0
    assert client.get(url).json() == r.json()
    # The one-place route sees the newer of the two.
    assert client.get(f"/api/books/{book_id}/position").json()["position"]["chapter"] == 0


@pytest.mark.parametrize("body", [
    {},
    {"reading": None, "listening": None},
    {"reading": pos(chapter=-1)},
    {"listening": {**pos(), "seconds": "3"}},
    {"reading": {**pos(), "extra": 1}},
    {"reading": pos(), "elsewhere": pos()},
    {"reading": [1, 2]},
])
def test_places_rejects_bad_bodies(client, body):
    book_id = upload(client).json()["id"]
    r = client.post(f"/api/books/{book_id}/places", content=json.dumps(body),
                    headers={**CLIENT, "Content-Type": "application/json"})
    assert r.status_code == 422
    assert client.get(f"/api/books/{book_id}/places").json() == {"reading": None, "listening": None}


def test_places_needs_chapters_of_the_book_and_the_client_header(client):
    book_id = upload(client).json()["id"]
    url = f"/api/books/{book_id}/places"
    r = client.post(url, json={"reading": pos(chapter=1), "listening": pos(chapter=2)}, headers=CLIENT)
    assert (r.status_code, r.json()) == (400, {"error": "bad_chapter"})
    assert client.get(url).json() == {"reading": None, "listening": None}  # nothing kept
    assert client.post(url, json={"reading": pos()}).status_code == 403
    assert client.post("/api/books/0123456789ab/places", json={"reading": pos()},
                       headers=CLIENT).status_code == 404
    assert client.get("/api/books/0123456789ab/places").status_code == 404


def test_places_route_needs_the_token(anon):
    for method in ("get", "post"):
        r = getattr(anon, method)("/api/books/0123456789ab/places")
        assert r.status_code == 401


# --- the render order follows the reading place ---------------------------------------------


def places(c, base, reading=None, listening=None, updated=[10_000]):
    updated[0] += 1
    body = {}
    if reading is not None:
        body["reading"] = {"chapter": reading, "paragraph": 0, "updated": updated[0]}
    if listening is not None:
        body["listening"] = {"chapter": listening, "paragraph": 0, "seconds": 1, "updated": updated[0]}
    r = c.post(base + "/places", json=body, headers=CLIENT)
    assert r.status_code == 200
    return r.json()


def test_the_render_order_follows_the_reading_place_not_the_listening_one(laptop):  # noqa: F811
    c, base, queue, book_id, _ = laptop
    places(c, base, reading=2)
    c.post(base + "/render", json={"action": "approve"}, headers=CLIENT)
    assert claim_order(queue, book_id) == [2, 3, 4, 5, 6, 7, 8, 9, 1]
    # Listening far away moves nothing.
    places(c, base, listening=8)
    assert claim_order(queue, book_id) == [2, 3, 4, 5, 6, 7, 8, 9, 1]
    # Reading far away re-orders, also when both move together (following the voice).
    places(c, base, reading=8, listening=8)
    assert claim_order(queue, book_id) == [8, 9, 1, 2, 3, 4, 5, 6, 7]
    # An older reading write that loses moves nothing either.
    r = c.post(base + "/places", json={"reading": {"chapter": 2, "paragraph": 0, "updated": 1}},
               headers=CLIENT).json()
    assert r["reading"]["chapter"] == 8
    assert claim_order(queue, book_id) == [8, 9, 1, 2, 3, 4, 5, 6, 7]


def test_approval_queues_from_the_reading_place_not_the_listening_one(laptop):  # noqa: F811
    c, base, queue, book_id, _ = laptop
    places(c, base, reading=6, listening=3)
    c.post(base + "/render", json={"action": "approve"}, headers=CLIENT)
    assert claim_order(queue, book_id) == [6, 7, 8, 9, 1, 2, 3, 4, 5]


def test_an_old_client_listening_still_moves_the_render_order(laptop):  # noqa: F811
    c, base, queue, book_id, _ = laptop
    c.post(base + "/render", json={"action": "approve"}, headers=CLIENT)
    assert claim_order(queue, book_id) == list(range(1, 10))
    r = c.post(base + "/position", json={"chapter": 8, "paragraph": 0, "seconds": 3, "updated": 50_000},
               headers=CLIENT)
    assert r.json()["position"]["chapter"] == 8
    assert claim_order(queue, book_id) == [8, 9, 1, 2, 3, 4, 5, 6, 7]
