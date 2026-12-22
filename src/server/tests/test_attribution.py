"""Attribution: quote cut, request text, answer checks, the run, the client, the API."""

import io
import json
import time
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from audiobook import attribution as at
from audiobook import providers as pv
from audiobook.app import Settings, create_app
from audiobook.auth import COOKIE_NAME
from audiobook.chapters import Chapter
from audiobook.jobqueue import JobQueue
from audiobook.library import Library
from audiobook.quotes import quote_spans
from audiobook.textio import normalise, paragraphs

PRIVATE = Path(__file__).resolve().parents[3] / "data" / "private"


# --- quote-split/1 ---------------------------------------------------------------------


@pytest.mark.parametrize("text, spans", [
    ("他说：“走吧。”", [(3, 8)]),
    ("“甲。”她说，“乙。”", [(0, 4), (7, 11)]),
    ("“长长的一段话，没有结束", [(0, 12)]),
    ("「走吧。」他说", [(0, 5)]),
    ("没有引号”的段落", []),
    ("“外面‘里面’外面”", [(0, 10)]),
    ("“开“还在”", [(0, 6)]),
])
def test_quote_spans(text, spans):
    assert quote_spans(text) == spans


# A local reference cut, made by hand for a book that is not part of the repository:
# data/private/quote-reference.json = {"quotes": "<quotes.json>", "chapters": {"<number>":
# "<chapter text file>", ...}}, paths relative to data/private.
REFERENCE = PRIVATE / "quote-reference.json"


@pytest.mark.skipif(not REFERENCE.exists(), reason="no local quote reference")
def test_quote_spans_match_the_reference_cut():
    manifest = json.loads(REFERENCE.read_text("utf-8"))
    ref = json.loads((PRIVATE / manifest["quotes"]).read_text("utf-8"))
    want = {k: (v["chapter"], v["p"], v["start"], v["end"]) for k, v in ref["quotes"].items()}
    got = {}
    for number, name in manifest["chapters"].items():
        number = int(number)
        text = (PRIVATE / name).read_text("utf-8")
        for p, para in enumerate(paragraphs(normalise(text))):
            if p == 0:
                continue  # the heading
            for n, (s, e) in enumerate(quote_spans(para), 1):
                got[f"{number}.{p}.{n}"] = (number, p, s, e)
    assert got == want


# --- request text ----------------------------------------------------------------------


PARAS = ["第一章 开端", "他说：“走吧。”", "天黑了。", "“好。”“真的？”"]


def chapter_text(paras=PARAS):
    return at.ChapterText.from_book(paras, Chapter(0, paras[0], "chapter", 0, 1, len(paras), 0))


def test_listing_marks_every_quote_and_keeps_the_heading_whole():
    text = chapter_text(["第一章 “标题”", *PARAS[1:]])
    (part,) = text.parts()
    assert part.text.splitlines() == [
        "p0 [heading]: 第一章 “标题”",
        "p1: 他说：⟨0.1.1⟩“走吧。”",
        "p2: 天黑了。",
        "p3: ⟨0.3.1⟩“好。”⟨0.3.2⟩“真的？”",
    ]
    assert part.markers == ["0.1.1", "0.3.1", "0.3.2"]


def test_long_chapters_are_cut_at_paragraphs(monkeypatch):
    monkeypatch.setattr(at, "CHUNK_CHARS", 12)
    parts = chapter_text().parts()
    assert [p.markers for p in parts] == [["0.1.1"], ["0.3.1", "0.3.2"]]


def test_parts_without_quotes_are_not_sent(monkeypatch):
    monkeypatch.setattr(at, "CHUNK_CHARS", 1)
    assert len(chapter_text().parts()) == 2  # p0 and p2 hold no quote


def test_oversized_paragraph_is_not_sent(monkeypatch):
    monkeypatch.setattr(at, "MAX_PART_CHARS", 5)
    with pytest.raises(pv.AttributionError) as exc:
        chapter_text().parts()
    assert exc.value.code == "too_long" and not exc.value.fatal


def test_system_prompt_does_not_change_with_the_list():
    part = chapter_text().parts()[0]
    a = at.user_message([], {}, part, 1, 1)
    b = at.user_message([at.clean_character({"id": "zhang-san", "name": "张三"})], {}, part, 1, 2)
    assert "zhang-san" in b and "part 1 of 2" in b and "zhang-san" not in a
    assert [m for m in part.markers if m in a] == [] and "⟨1⟩" in a  # numbered 1..n
    assert "{" not in at.SYSTEM_PROMPT.split("Return only JSON")[0]


# --- answers ---------------------------------------------------------------------------


def test_parse_answer_keeps_only_valid_labels():
    content = json.dumps({
        "characters": [{"id": "zhang-san", "name": "张三\u0007", "aliases": ["老张", 3, ""],
                        "gender": "male", "age_band": "old", "voice": "low", "minor": "yes"},
                       {"id": "Bad Id", "name": "x"}],
        "labels": {
            "1": "zhang-san", "2": "-", "3": "../etc", "4": "t:zhang-san", "5": "w:li-si",
            "6": "x:zhang-san", "7": {"speaker": "zhang-san"}, "9": "zhang-san",
        },
    })
    updates, labels = at.parse_answer(content, [f"0.{n}.1" for n in range(1, 9)])
    assert updates == [{"id": "zhang-san", "name": "张三", "aliases": ["老张"], "gender": "male",
                        "age_band": "unknown", "voice": "low", "minor": False}]
    assert labels == {"0.1.1": {"kind": "speech", "speaker": "zhang-san", "confidence": "high"},
                      "0.2.1": {"kind": "other", "confidence": "high"},
                      "0.4.1": {"kind": "thought", "speaker": "zhang-san", "confidence": "high"},
                      "0.5.1": {"kind": "written", "speaker": "li-si", "confidence": "high"}}


def test_new_people_who_say_nothing_are_not_added():
    known = [at.clean_character({"id": "a", "name": "甲"})]
    updates = [at.clean_character({"id": i}) for i in ("a", "b", "c", "d")]
    labels = {"m1": {"kind": "speech", "speaker": "b+c"}, "m2": {"kind": "other"}}
    assert [u["id"] for u in at.drop_silent_newcomers(known, updates, labels)] == ["a", "b", "c"]


@pytest.mark.parametrize("content", ["not json", "[]", "null"])
def test_parse_answer_rejects_non_objects(content):
    with pytest.raises(pv.AttributionError) as exc:
        at.parse_answer(content, [])
    assert exc.value.code == "bad_response" and not exc.value.fatal


@pytest.mark.parametrize("speaker, ok", [("a", True), ("zhang-san+li-si", True), ("a+b+c+d+e", False),
                                         ("A", False), ("a--b", False), ("a" * 65, False), ("", False)])
def test_valid_speaker(speaker, ok):
    assert at.valid_speaker(speaker) is ok


def test_merge_never_renames_and_unions_aliases():
    old = [at.clean_character({"id": "x", "name": "周伯", "aliases": ["老周"]})]
    new = [at.clean_character({"id": "x", "name": "周海生", "aliases": ["老周", "周叔"],
                               "gender": "male", "voice": "cool"}),
           at.clean_character({"id": "y", "name": "侍卫", "minor": True})]
    merged = at.merge_characters(old, new)
    assert [c["id"] for c in merged] == ["x", "y"]
    assert merged[0]["name"] == "周伯"
    assert merged[0]["aliases"] == ["老周", "周海生", "周叔"]
    assert merged[0]["gender"] == "male" and merged[0]["voice"] == "cool"


def test_unlisted_speakers_get_an_entry():
    chars = at.add_unlisted_speakers([], {"m": {"kind": "speech", "speaker": "a+b"}})
    assert [(c["id"], c["minor"]) for c in chars] == [("a", True), ("b", True)]


# --- the run ---------------------------------------------------------------------------


BOOK = "第一章 开端\n张三说：“走吧。”\n李四说：“好。”\n第二章 转折\n“下雨了。”\n天黑了。\n"


class FakeClient:
    """Labels every marker as speech by zhang-san, adding him on first sight."""

    def __init__(self, fail_on=None, drop=False):
        self.calls = []
        self.fail_on = fail_on or {}
        self.drop = drop

    def complete(self, system, user, wait):
        self.calls.append(user)
        n = len(self.calls)
        if n in self.fail_on:
            raise self.fail_on[n]
        markers = [line.split("⟩")[0] for line in user.split("⟨")[1:]]
        labels = {m: "zhang-san" for m in markers}
        if self.drop and n == 1:
            labels = {}
        content = {"characters": [] if "zhang-san" in user.split("Chapter")[0] else
                   [{"id": "zhang-san", "name": "张三", "aliases": [], "gender": "male",
                     "age_band": "adult", "voice": "calm", "minor": False}],
                   "labels": labels}
        return pv.Answer(json.dumps(content, ensure_ascii=False),
                         {"prompt_tokens": 1000, "completion_tokens": 2000})


# Friday 2026-12-18 10:00 Beijing time (peak) and Saturday 2026-12-19 10:00 (off-peak).
PEAK = datetime(2026, 12, 18, 2, 0, tzinfo=timezone.utc)
OFFPEAK = datetime(2026, 12, 19, 2, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def peak_clock(monkeypatch):
    now = {"t": PEAK}
    monkeypatch.setattr(at, "_utcnow", lambda: now["t"])
    return now


@pytest.fixture
def book(tmp_path):
    lib = Library(tmp_path)
    return lib.folder(lib.create(normalise(BOOK), "书"))


def never():
    return False


def test_run_labels_every_chapter(book):
    client = FakeClient()
    assert at.run_book(book, client, never, lambda s: False) == "done"
    assert len(client.calls) == 2
    status = json.loads((book / "cast/status.json").read_text("utf-8"))
    assert status["state"] == "done" and status["chapters_done"] == 2
    assert status["lines"] == {"zhang-san": {"speech": 3, "thought": 0, "written": 0}}
    assert status["usage"]["cost_cny"] == round((1000 * 2.0 + 2000 * 8.0) * 2 / 1e6, 5)
    ch = json.loads((book / "cast/ch-00000.json").read_text("utf-8"))
    assert ch["paragraph_count"] == 3 and ch["heading"] is True
    assert ch["paragraphs"][1]["segments"] == [
        {"start": 0, "end": 4, "kind": "narration"},
        {"start": 4, "end": 9, "kind": "speech", "confidence": "high", "speaker": "zhang-san"},
    ]
    cast = at.cast(book)
    assert [(c["id"], c["lines"]) for c in cast["characters"]] == [("zhang-san", 3)]
    assert at.done_chapters(book) == {0, 1}


def test_run_resumes_after_a_stop(book):
    calls = []

    def stop_after_first():
        return len(calls) >= 1

    client = FakeClient()
    orig = client.complete
    client.complete = lambda *a: calls.append(1) or orig(*a)
    assert at.run_book(book, client, stop_after_first, lambda s: False) == "stopped"
    assert at.done_chapters(book) == {0}
    second = FakeClient()
    assert at.run_book(book, second, never, lambda s: False) == "done"
    assert len(second.calls) == 1  # only chapter 2
    status = json.loads((book / "cast/status.json").read_text("utf-8"))
    assert status["lines"]["zhang-san"]["speech"] == 3  # counted once
    assert status["usage"]["requests"] == 2


def test_chapter_failure_is_recorded_and_skipped(book):
    client = FakeClient(fail_on={1: pv.AttributionError("content_filter", fatal=False)})
    assert at.run_book(book, client, never, lambda s: False) == "done"
    status = json.loads((book / "cast/status.json").read_text("utf-8"))
    assert status["failed"] == [{"index": 0, "code": "content_filter"}]
    assert at.done_chapters(book) == {1}
    # Starting again retries the failed chapter only.
    again = FakeClient()
    at.run_book(book, again, never, lambda s: False)
    assert len(again.calls) == 1 and at.done_chapters(book) == {0, 1}


def test_fatal_error_stops_the_run(book):
    client = FakeClient(fail_on={1: pv.AttributionError("auth", fatal=True)})
    with pytest.raises(pv.AttributionError):
        at.run_book(book, client, never, lambda s: False)
    assert len(client.calls) == 1
    assert json.loads((book / "cast/status.json").read_text("utf-8"))["state"] == "failed"


def test_missing_labels_are_asked_again_then_go_to_the_narrator(book):
    client = FakeClient(drop=True)
    at.run_book(book, client, never, lambda s: False)
    assert len(client.calls) == 3  # chapter 1 asked twice
    always_drop = FakeClient()
    always_drop.complete = lambda s, u, w: pv.Answer('{"labels": {}}', {})
    (book / "cast/ch-00001.json").unlink()
    at.run_book(book, always_drop, never, lambda s: False)
    seg = json.loads((book / "cast/ch-00001.json").read_text("utf-8"))["paragraphs"][1]["segments"]
    assert seg == [{"start": 0, "end": 6, "kind": "other", "confidence": "missing"}]


# --- the client ------------------------------------------------------------------------


KEY = "sk-test-not-a-real-key-0000000000"


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


def opener(*results):
    seen = []

    def open_(request, timeout):
        seen.append(request)
        result = results[len(seen) - 1]
        if isinstance(result, Exception):
            raise result
        return FakeResponse(json.dumps(result).encode())

    open_.seen = seen
    return open_


def http_error(code, body=b"{}"):
    return urllib.error.HTTPError("https://api.deepseek.com", code, "x", {}, io.BytesIO(body))


OK = {"choices": [{"message": {"content": "{}"}, "finish_reason": "stop"}],
      "usage": {"prompt_tokens": 5}}


def test_client_sends_the_key_only_in_the_header():
    open_ = opener(OK)
    answer = pv.ChatClient(KEY, open_).complete("s", "u", lambda s: False)
    assert answer.content == "{}" and answer.usage == {"prompt_tokens": 5}
    (req,) = open_.seen
    assert req.get_header("Authorization") == "Bearer " + KEY
    assert KEY not in req.data.decode() and KEY not in req.full_url
    assert KEY not in repr(pv.ChatClient(KEY, open_))


@pytest.mark.parametrize("error, code, fatal", [
    (http_error(401), "auth", True),
    (http_error(402), "balance", True),
    (http_error(400, b'{"error":{"message":"Content Exists Risk"}}'), "content_filter", False),
    (http_error(400), "bad_request", False),
])
def test_client_error_codes(error, code, fatal):
    with pytest.raises(pv.AttributionError) as exc:
        pv.ChatClient(KEY, opener(error)).complete("s", "u", lambda s: False)
    assert (exc.value.code, exc.value.fatal) == (code, fatal)
    assert KEY not in str(exc.value) and exc.value.__cause__ is None


def test_client_retries_busy_and_unreachable_api():
    waits = []
    open_ = opener(http_error(429), urllib.error.URLError("down"), http_error(503), OK)
    pv.ChatClient(KEY, open_).complete("s", "u", lambda s: waits.append(s) or False)
    assert waits == list(pv.RETRY_WAITS)


def test_client_gives_up_after_retries():
    open_ = opener(*[http_error(429)] * 4)
    with pytest.raises(pv.AttributionError) as exc:
        pv.ChatClient(KEY, open_).complete("s", "u", lambda s: False)
    assert exc.value.code == "rate" and exc.value.fatal


def test_client_stops_while_waiting():
    with pytest.raises(pv.AttributionError) as exc:
        pv.ChatClient(KEY, opener(http_error(500))).complete("s", "u", lambda s: True)
    assert exc.value.code == "stopped"


@pytest.mark.parametrize("body", [{}, {"choices": []},
                                  {"choices": [{"message": {"content": "{}"}, "finish_reason": "length"}]}])
def test_client_bad_answers(body):
    with pytest.raises(pv.AttributionError) as exc:
        pv.ChatClient(KEY, opener(body)).complete("s", "u", lambda s: False)
    assert exc.value.code == "bad_response" and not exc.value.fatal


def test_missing_key():
    with pytest.raises(pv.AttributionError) as exc:
        pv.load_key("deepseek-api-key", lambda s, u: None)
    assert exc.value.code == "no_key"


# --- the queue -------------------------------------------------------------------------


def test_queue_jobs(tmp_path):
    q = JobQueue(tmp_path / "q.sqlite3")
    a = q.enqueue("attribute", "b1")
    assert q.enqueue("attribute", "b1") == a  # one active job per book
    assert q.claim("attribute") == (a, "b1")
    assert q.claim("attribute") is None
    assert q.counts()["running"] == 0  # attribution is not a GPU job
    assert q.cancel("attribute", "b1")
    q.finish(a, "done")
    assert q.state_of(a) == "cancelled"  # a cancelled job stays cancelled
    b = q.enqueue("attribute", "b1")
    q.claim("attribute")
    assert q.requeue_running("attribute") == 1
    assert q.latest("attribute", "b1") == {"id": b, "state": "queued", "error": None}


# --- the API ---------------------------------------------------------------------------


TOKEN = "t" * 43
HOST = "laptop.example.ts.net"
CLIENT = {"X-Audiobook-Client": "1"}


def make_client(tmp_path, factory):
    settings = Settings(root=tmp_path / "books", allowed_hosts=[HOST],
                        attribution_client=factory)
    c = TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}")
    c.cookies.set(COOKIE_NAME, TOKEN)
    return c


def upload(c):
    r = c.post("/api/books", content=BOOK.encode(), headers={
        **CLIENT, "X-Book-Title": quote("书"), "Content-Type": "text/plain"})
    assert r.status_code == 201
    return r.json()["id"]


def wait_for(c, book_id, states, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        book = c.get(f"/api/books/{book_id}").json()
        if book["attribution"]["state"] in states:
            return book
        time.sleep(0.05)
    raise AssertionError(book["attribution"])


def test_api_runs_attribution_and_lists_the_cast(tmp_path):
    with make_client(tmp_path, lambda _model: FakeClient()) as c:
        book_id = upload(c)
        before = c.get(f"/api/books/{book_id}").json()
        assert before["attribution"]["state"] == "none"
        a = before["attribution"]
        assert a["cny_per_1k_chars_peak"] > 0 and a["estimate_cny_peak"] >= 0
        assert abs(a["estimate_cny_offpeak"] * 2 - a["estimate_cny_peak"]) <= 0.01
        assert [ch["attributed"] for ch in before["chapters"]] == [False, False]
        assert c.post(f"/api/books/{book_id}/attribution", json={"action": "start"}).status_code == 403
        r = c.post(f"/api/books/{book_id}/attribution", json={"action": "start"}, headers=CLIENT)
        assert r.status_code == 200
        book = wait_for(c, book_id, {"done"})
        assert book["attribution"]["chapters_done"] == 2
        assert [ch["attributed"] for ch in book["chapters"]] == [True, True]
        cast = c.get(f"/api/books/{book_id}/cast").json()
        assert cast["characters"][0]["name"] == "张三" and cast["characters"][0]["lines"] == 3


def test_api_reports_a_missing_key(tmp_path):
    def no_key(_model):
        raise pv.AttributionError("no_key", fatal=True)

    with make_client(tmp_path, no_key) as c:
        book_id = upload(c)
        c.post(f"/api/books/{book_id}/attribution", json={"action": "start"}, headers=CLIENT)
        book = wait_for(c, book_id, {"failed"})
        assert book["attribution"]["error"] == "no_key"


def test_api_attribution_rejects_bad_input(tmp_path):
    c = make_client(tmp_path, lambda _model: FakeClient())
    book_id = upload(c)
    assert c.post(f"/api/books/{book_id}/attribution", json={"action": "go"},
                  headers=CLIENT).status_code == 422
    assert c.post("/api/books/0123456789ab/attribution", json={"action": "start"},
                  headers=CLIENT).status_code == 404
    assert c.get("/api/books/0123456789ab/cast").status_code == 404
    assert c.get(f"/api/books/{book_id}/cast").json()["characters"] == []


def test_api_stop_cancels_a_running_job(tmp_path):
    started = []

    class Slow(FakeClient):
        def complete(self, system, user, wait):
            started.append(1)
            wait(0.3)
            return super().complete(system, user, wait)

    with make_client(tmp_path, lambda _model: Slow()) as c:
        book_id = upload(c)
        c.post(f"/api/books/{book_id}/attribution", json={"action": "start"}, headers=CLIENT)
        deadline = time.monotonic() + 5
        while not started and time.monotonic() < deadline:
            time.sleep(0.02)
        r = c.post(f"/api/books/{book_id}/attribution", json={"action": "stop"}, headers=CLIENT)
        assert r.json()["state"] == "cancelled"
        time.sleep(0.8)
        book = c.get(f"/api/books/{book_id}").json()
        assert book["attribution"]["state"] == "cancelled"
        assert book["attribution"]["chapters_done"] < 2
        # Starting again finishes the rest.
        c.post(f"/api/books/{book_id}/attribution", json={"action": "start"}, headers=CLIENT)
        assert wait_for(c, book_id, {"done"})["attribution"]["chapters_done"] == 2


# --- review fixes ----------------------------------------------------------------------


def test_authorization_is_not_forwarded_on_redirect():
    open_ = opener(OK)
    pv.ChatClient(KEY, open_).complete("s", "u", lambda s: False)
    (req,) = open_.seen
    assert "Authorization" in req.unredirected_hdrs and "Authorization" not in req.headers
    assert pv._NoRedirect().redirect_request(req, None, 302, "x", {}, "https://evil.example/") is None


def test_default_opener_has_no_proxy_and_no_redirect():
    import urllib.request

    opener_ = urllib.request.build_opener(urllib.request.ProxyHandler({}), pv._NoRedirect())
    proxies = [h for h in opener_.handlers if isinstance(h, urllib.request.ProxyHandler)]
    assert all(h.proxies == {} for h in proxies)
    assert any(isinstance(h, pv._NoRedirect) for h in opener_.handlers)


def test_redirect_status_stops_the_job():
    with pytest.raises(pv.AttributionError) as exc:
        pv.ChatClient(KEY, opener(http_error(302))).complete("s", "u", lambda s: False)
    assert (exc.value.code, exc.value.fatal) == ("redirect", True)


def test_huge_answer_is_refused(monkeypatch):
    monkeypatch.setattr(pv, "MAX_RESPONSE_BYTES", 100)

    def open_(request, timeout):
        return FakeResponse(b"x" * 1000)

    with pytest.raises(pv.AttributionError) as exc:
        pv.ChatClient(KEY, open_).complete("s", "u", lambda s: False)
    assert exc.value.code == "bad_response"


def test_broken_http_is_retried():
    import http.client

    open_ = opener(http.client.IncompleteRead(b""), OK)
    waits = []
    pv.ChatClient(KEY, open_).complete("s", "u", lambda s: waits.append(s) or False)
    assert len(open_.seen) == 2


def test_deeply_nested_answers_fail_the_chapter_only():
    nested = "[" * 100000 + "]" * 100000
    with pytest.raises(pv.AttributionError) as exc:
        at.parse_answer(nested, [])
    assert exc.value.code == "bad_response"
    with pytest.raises(pv.AttributionError):
        pv._answer(nested.encode())


def test_unbelievable_usage_is_ignored():
    total = {}
    at._add_usage(total, {"prompt_tokens": 10**309, "completion_tokens": True,
                          "prompt_cache_miss_tokens": -5})
    assert total["cost_cny"] == 0.0 and total["requests"] == 1
    json.dumps(total, allow_nan=False)


def test_failed_answers_still_count_their_cost():
    body = {"choices": [{"message": {"content": "{}"}, "finish_reason": "length"}],
            "usage": {"completion_tokens": 1000}}
    with pytest.raises(pv.AttributionError) as exc:
        pv.ChatClient(KEY, opener(body)).complete("s", "u", lambda s: False)
    assert exc.value.usage == {"completion_tokens": 1000}


@pytest.mark.parametrize("key", ["   ", "a b", "ab\nc", "ключ", None, ""])
def test_unusable_keys(key):
    with pytest.raises(pv.AttributionError) as exc:
        pv.load_key("deepseek-api-key", lambda s, u: key)
    assert exc.value.code == "no_key"


def test_speakers_outside_the_capped_list_go_to_the_narrator(monkeypatch):
    monkeypatch.setattr(at, "MAX_CHARACTERS", 1)
    labels = {"m1": {"kind": "speech", "speaker": "a"}, "m2": {"kind": "speech", "speaker": "b"},
              "m3": {"kind": "speech", "speaker": "a+b"}}
    chars = at.add_unlisted_speakers([], labels)
    assert [c["id"] for c in chars] == ["a"]
    assert at.drop_unknown_speakers(chars, labels) == {
        "m1": {"kind": "speech", "speaker": "a"},
        "m2": {"kind": "other", "confidence": "missing"},
        "m3": {"kind": "other", "confidence": "missing"},
    }


def test_prompt_list_leaves_out_quiet_walk_ons_first(monkeypatch):
    chars = [at.clean_character({"id": f"c{i}", "name": "人" * 10, "minor": i % 2 == 0})
             for i in range(10)]
    full = len(at.prompt_list(chars, {}))
    monkeypatch.setattr(at, "PROMPT_LIST_CHARS", full - 300)  # room for 6 of 10
    listed = json.loads(at.prompt_list(chars, {"c0": {"speech": 9}}))
    ids = [c["id"] for c in listed]
    assert len(at.prompt_list(chars, {})) <= full - 300
    assert ids == sorted(ids, key=lambda x: int(x[1:]))  # order kept
    assert "c1" in ids and "c0" in ids and "c2" not in ids  # minor with lines kept longer


def test_parts_are_capped_by_quote_count(monkeypatch):
    monkeypatch.setattr(at, "MAX_MARKERS_PER_PART", 2)
    parts = chapter_text().parts()
    assert [p.markers for p in parts] == [["0.1.1"], ["0.3.1", "0.3.2"]]
    monkeypatch.setattr(at, "MAX_MARKERS_PER_PART", 1)
    with pytest.raises(pv.AttributionError):
        chapter_text().parts()


def test_merge_ignores_a_missing_name():
    old = [at.clean_character({"id": "x", "name": "甲"})]
    merged = at.merge_characters(old, [at.clean_character({"id": "x", "aliases": ["甲", "乙"]})])
    assert merged[0]["aliases"] == ["乙"]


LONG = ("第一章 开端\n" + "张三说：“走吧。”\n" * 6 + "第二章 转折\n“下雨了。”\n")


@pytest.fixture
def long_book(tmp_path):
    lib = Library(tmp_path)
    return lib.folder(lib.create(normalise(LONG), "书"))


def test_long_chapter_resumes_at_the_next_part(long_book, monkeypatch):
    monkeypatch.setattr(at, "MAX_MARKERS_PER_PART", 2)  # chapter 1: 3 parts
    first = FakeClient()
    stop_after = lambda: len(first.calls) >= 2  # noqa: E731
    assert at.run_book(long_book, first, stop_after, lambda s: False) == "stopped"
    partial = json.loads((long_book / "cast/ch-00000.partial.json").read_text("utf-8"))
    assert partial["done"] == 2 and partial["parts"] == 3
    second = FakeClient()
    assert at.run_book(long_book, second, never, lambda s: False) == "done"
    assert len(second.calls) == 2  # part 3 of chapter 1, then chapter 2
    assert not (long_book / "cast/ch-00000.partial.json").exists()
    status = json.loads((long_book / "cast/status.json").read_text("utf-8"))
    assert status["lines"]["zhang-san"]["speech"] == 7


def test_repeated_failures_stop_the_job(tmp_path, monkeypatch):
    lib = Library(tmp_path)
    text = "".join(f"第{i}章 题\n“话。”\n" for i in range(1, 9))
    book = lib.folder(lib.create(normalise(text), "书"))
    refuse = FakeClient()
    refuse.complete = lambda s, u, w: (_ for _ in ()).throw(pv.AttributionError("content_filter", False))
    assert at.run_book(book, refuse, never, lambda s: False) == "done"  # refusals do not count
    broken = FakeClient()
    broken.complete = lambda s, u, w: (broken.calls.append(1),
                                       (_ for _ in ()).throw(pv.AttributionError("bad_request", False)))[1]
    with pytest.raises(pv.AttributionError) as exc:
        at.run_book(book, broken, never, lambda s: False)
    assert exc.value.code == "too_many_failures" and len(broken.calls) == at.MAX_CONSECUTIVE_FAILURES


def test_second_ask_keeps_the_first_answers_labels(book):
    answers = iter([
        {"labels": {"1": "a"}},  # 1 of 2: ask again
        {"labels": {}},
        {"labels": {"1": "-"}},
    ])
    client = FakeClient()
    client.complete = lambda s, u, w: pv.Answer(json.dumps(next(answers)), {})
    at.run_book(book, client, never, lambda s: False)
    segs = json.loads((book / "cast/ch-00000.json").read_text("utf-8"))["paragraphs"][1]["segments"]
    assert segs[1]["speaker"] == "a"


def test_only_one_worker_per_queue(tmp_path):
    from audiobook.worker import AttributionWorker

    lib, q = Library(tmp_path / "b"), JobQueue(tmp_path / "q.sqlite3")
    w1, w2 = AttributionWorker(lib, q, lambda _model: FakeClient()), AttributionWorker(lib, q, lambda _model: FakeClient())
    assert w1.start()
    try:
        assert not w2.start()
    finally:
        w1.stop()
    assert w2.start()
    w2.stop()


# --- review round 2 --------------------------------------------------------------------


def test_damaged_character_list_stops_instead_of_wiping(book):
    at.run_book(book, FakeClient(), never, lambda s: False)
    (book / "cast/characters.json").write_text("{broken", "utf-8")
    (book / "cast/ch-00001.json").unlink()
    with pytest.raises(pv.AttributionError) as exc:
        at.run_book(book, FakeClient(), never, lambda s: False)
    assert exc.value.code == "damaged_cast"
    assert (book / "cast/characters.json").read_text("utf-8") == "{broken"


def test_slow_answers_hit_the_deadline(monkeypatch):
    monkeypatch.setattr(pv, "CALL_DEADLINE", 0.05)

    class Drip(FakeResponse):
        def read1(self, n):
            time.sleep(0.03)
            return b"x"

    def open_(request, timeout):
        return Drip(b"")

    with pytest.raises(pv.AttributionError) as exc:
        pv.ChatClient(KEY, open_).complete("s", "u", lambda s: False)
    assert exc.value.code == "network"  # retried, then given up


def test_long_chapter_reports_cost_per_part(long_book, monkeypatch):
    monkeypatch.setattr(at, "MAX_MARKERS_PER_PART", 2)
    first = FakeClient()
    at.run_book(long_book, first, lambda: len(first.calls) >= 2, lambda s: False)
    status = json.loads((long_book / "cast/status.json").read_text("utf-8"))
    assert status["usage"]["requests"] == 2


def test_partial_ignored_without_a_character_list(long_book, monkeypatch):
    monkeypatch.setattr(at, "MAX_MARKERS_PER_PART", 2)
    first = FakeClient()
    at.run_book(long_book, first, lambda: len(first.calls) >= 2, lambda s: False)
    (long_book / "cast/characters.json").unlink()
    second = FakeClient()
    at.run_book(long_book, second, never, lambda s: False)
    assert len(second.calls) == 4  # chapter 1 from part 1 again, then chapter 2


def test_breaker_ignores_refusals_and_too_long_without_resetting(tmp_path):
    lib = Library(tmp_path)
    text = "".join(f"第{i}章 题\n“话。”\n" for i in range(1, 12))
    book = lib.folder(lib.create(normalise(text), "书"))
    codes = iter(["bad_request", "content_filter"] * 10)
    client = FakeClient()

    def complete(s, u, w):
        client.calls.append(1)
        raise pv.AttributionError(next(codes), False)

    client.complete = complete
    with pytest.raises(pv.AttributionError) as exc:
        at.run_book(book, client, never, lambda s: False)
    assert exc.value.code == "too_many_failures" and len(client.calls) == 9


def test_a_model_that_refuses_everything_is_stopped(tmp_path, monkeypatch):
    monkeypatch.setattr(at, "MAX_CONSECUTIVE_REFUSALS", 3)
    lib = Library(tmp_path)
    text = "".join(f"第{i}章 题\n“话。”\n" for i in range(1, 12))
    book = lib.folder(lib.create(normalise(text), "书"))
    calls = []

    class Refusing(FakeClient):
        def complete(self, system, user, wait):
            calls.append(1)
            if len(calls) == 3:  # one that is answered starts the count again
                return super().complete(system, user, wait)
            raise pv.AttributionError("content_filter", False)

    with pytest.raises(pv.AttributionError, match="too_many_failures"):
        at.run_book(book, Refusing(), never, lambda s: False)
    assert len(calls) == 6


def test_new_characters_of_this_chapter_stay_in_the_prompt(monkeypatch):
    chars = [at.clean_character({"id": f"c{i}", "name": "人" * 10, "minor": True}) for i in range(4)]
    full = len(at.prompt_list(chars, {}))
    monkeypatch.setattr(at, "PROMPT_LIST_CHARS", full - 100)
    ids = [c["id"] for c in json.loads(at.prompt_list(chars, {}, {"c3"}))]
    assert "c3" in ids and len(ids) < 4


def test_peak_hours():
    bj = at.BEIJING
    assert at.peak_ends(datetime(2026, 12, 18, 9, 0, tzinfo=bj)).hour == 12
    assert at.peak_ends(datetime(2026, 12, 18, 17, 59, tzinfo=bj)).hour == 18
    for off in (datetime(2026, 12, 18, 8, 59, tzinfo=bj), datetime(2026, 12, 18, 12, 0, tzinfo=bj),
                datetime(2026, 12, 18, 18, 0, tzinfo=bj), datetime(2026, 12, 19, 10, 0, tzinfo=bj)):
        assert not at.is_peak(off)


def test_off_peak_requests_cost_half(peak_clock):
    total = {}
    at._add_usage(total, {"prompt_tokens": 1000, "completion_tokens": 1000})
    peak_clock["t"] = OFFPEAK
    at._add_usage(total, {"prompt_tokens": 1000, "completion_tokens": 1000})
    assert total["cost_cny"] == round(1.5 * (1000 * 2.0 + 1000 * 8.0) / 1e6, 5)


def test_an_old_usd_total_is_carried_over_in_cny():
    total = {"cost_usd_peak": 0.012}
    assert at.cost_cny(total) == round(0.012 * 8.0 / 1.2, 5)
    at._add_usage(total, {"prompt_tokens": 0, "completion_tokens": 1000})
    assert total["cost_cny"] == round(0.012 * 8.0 / 1.2 + 0.008, 5)


def test_only_selected_chapters_are_attributed(book):
    at.write_options(book, [1], offpeak=False, model=pv.DEFAULT)
    client = FakeClient()
    assert at.run_book(book, client, never, lambda s: False) == "done"
    assert at.done_chapters(book) == {1}
    status = json.loads((book / "cast/status.json").read_text("utf-8"))
    assert status["chapters_total"] == 1 and status["chapters_done"] == 1
    chapters = [{"index": 0, "chars": 100}, {"index": 1, "chars": 100}]
    info = at.summary(book, chapters)
    assert info["chapters_total"] == 1 and info["chapters_done"] == 1 and info["selection"] == [1]
    assert info["estimate_cny_peak"] == 0  # nothing selected is left


def test_off_peak_only_waits_through_peak_hours(book, peak_clock):
    at.write_options(book, None, offpeak=True, model=pv.DEFAULT)
    client = FakeClient()
    waits = []

    def wait(seconds):
        waits.append(seconds)
        status = json.loads((book / "cast/status.json").read_text("utf-8"))
        assert status["state"] == "waiting_offpeak" and not client.calls
        peak_clock["t"] = OFFPEAK
        return False

    assert at.run_book(book, client, never, wait) == "done"
    assert waits == [at.OFFPEAK_RECHECK] and len(client.calls) == 2


def test_a_stop_while_waiting_for_off_peak(book):
    at.write_options(book, None, offpeak=True, model=pv.DEFAULT)
    client = FakeClient()
    assert at.run_book(book, client, never, lambda s: True) == "stopped"
    assert not client.calls


def test_api_start_never_changes_a_lost_model_by_itself(tmp_path):
    with make_client(tmp_path, lambda _model: FakeClient()) as c:
        book_id = upload(c)
        path = next(tmp_path.rglob("chapters.json")).parent / "cast/options.json"
        path.parent.mkdir(exist_ok=True)
        lost = '{"version": 1, "chapters": null, "offpeak": false, "provider": "custom", "model": "custom"}'
        path.write_text(lost, "utf-8")
        r = c.post(f"/api/books/{book_id}/attribution", headers=CLIENT, json={"action": "start"})
        assert (r.status_code, r.json()["detail"]) == (409, "model_lost") and path.read_text("utf-8") == lost
        # The page offers the chosen model, even when it is the one a book without a record has.
        other = c.get(f"/api/books/{book_id}").json()["attribution"]["other_model"]
        assert other["key"] == "deepseek/deepseek-flash"
        r = c.post(f"/api/books/{book_id}/attribution", headers=CLIENT, json={"action": "start", "switch_to": other["key"]})
        assert r.status_code == 200 and r.json()["other_model"] is None


def test_api_start_with_chapters_and_off_peak(tmp_path):
    with make_client(tmp_path, lambda _model: FakeClient()) as c:
        book_id = upload(c)
        r = c.post(f"/api/books/{book_id}/attribution", headers=CLIENT,
                   json={"action": "start", "chapters": [7]})
        assert r.status_code == 400
        r = c.post(f"/api/books/{book_id}/attribution", headers=CLIENT,
                   json={"action": "start", "chapters": []})
        assert r.status_code == 422
        r = c.post(f"/api/books/{book_id}/attribution", headers=CLIENT,
                   json={"action": "start", "chapters": [1], "offpeak": False})
        assert r.status_code == 200 and r.json()["selection"] == [1]
        book = wait_for(c, book_id, {"done"})
        assert [ch["attributed"] for ch in book["chapters"]] == [False, True]
        assert book["attribution"]["chapters_total"] == 1
        assert book["attribution"]["peak_now"] is True
        assert book["attribution"]["peak_ends"] == "2026-12-18T04:00:00+00:00"


def test_off_peak_is_checked_before_every_request(book, peak_clock):
    # The first answer is unusable, so the chapter is asked again: by then peak hours
    # have started, and the second request waits for them to end.
    at.write_options(book, None, offpeak=True, model=pv.DEFAULT)
    peak_clock["t"] = OFFPEAK
    client = FakeClient(drop=True)
    sent_at = []
    original = client.complete

    def complete(system, user, wait):
        sent_at.append(peak_clock["t"])
        answer = original(system, user, wait)
        peak_clock["t"] = PEAK
        return answer

    client.complete = complete
    waits = []

    def wait(seconds):
        waits.append(seconds)
        peak_clock["t"] = OFFPEAK
        return False

    assert at.run_book(book, client, never, wait) == "done"
    assert waits and all(t == OFFPEAK for t in sent_at)


def test_off_peak_waits_just_before_peak_hours(book, peak_clock):
    at.write_options(book, None, offpeak=True, model=pv.DEFAULT)
    peak_clock["t"] = datetime(2026, 12, 18, 0, 59, 50, tzinfo=timezone.utc)  # 08:59:50 Fri
    client = FakeClient()
    waits = []

    def wait(seconds):
        waits.append(seconds)
        peak_clock["t"] = OFFPEAK
        return False

    assert at.run_book(book, client, never, wait) == "done"
    assert waits and len(client.calls) == 2


def test_a_chapter_taken_out_of_the_selection_stops_being_asked(book):
    at.write_options(book, None, offpeak=False, model=pv.DEFAULT)
    client = FakeClient(drop=True)  # chapter 0 needs a second ask
    original = client.complete

    def complete(system, user, wait):
        if not client.calls:
            at.write_options(book, [1], offpeak=False, model=pv.DEFAULT)
        return original(system, user, wait)

    client.complete = complete
    assert at.run_book(book, client, never, lambda s: False) == "done"
    assert at.done_chapters(book) == {1} and len(client.calls) == 2


def test_a_chapter_added_during_the_run_is_not_passed_over(book):
    at.write_options(book, [1], offpeak=False, model=pv.DEFAULT)
    client = FakeClient()
    original = client.complete

    def complete(system, user, wait):
        if not client.calls:
            at.write_options(book, [0, 1], offpeak=False, model=pv.DEFAULT)
        return original(system, user, wait)

    client.complete = complete
    assert at.run_book(book, client, never, lambda s: False) == "done"
    assert at.done_chapters(book) == {0, 1}


def test_damaged_options_send_nothing(book):
    (book / "cast").mkdir(exist_ok=True)
    (book / "cast/options.json").write_text('{"chapters": "1", "offpeak": true}', "utf-8")
    client = FakeClient()
    with pytest.raises(pv.AttributionError) as err:
        at.run_book(book, client, never, lambda s: False)
    assert err.value.code == "damaged_options" and not client.calls
    assert at.read_options(book) == {"chapters": None, "offpeak": False, "model": None}


@pytest.mark.parametrize("body", [
    {"action": "start", "off_peak": True},
    {"action": "start", "chapters": ["1"]},
    {"action": "start", "chapters": [True]},
    {"action": "start", "offpeak": "yes"},
    {"action": "start", "switch_to": True},
    {"action": "start", "switch_model": True},
])
def test_api_start_rejects_loose_input(tmp_path, body):
    with make_client(tmp_path, lambda _model: FakeClient()) as c:
        book_id = upload(c)
        r = c.post(f"/api/books/{book_id}/attribution", headers=CLIENT, json=body)
        assert r.status_code == 422


def test_off_peak_holds_until_the_very_end_of_peak_hours(book, peak_clock):
    at.write_options(book, None, offpeak=True, model=pv.DEFAULT)
    peak_clock["t"] = datetime(2026, 12, 18, 3, 59, 50, tzinfo=timezone.utc)  # 11:59:50 Fri
    client = FakeClient()
    waits = []

    def wait(seconds):
        waits.append(seconds)
        peak_clock["t"] = datetime(2026, 12, 18, 4, 0, 1, tzinfo=timezone.utc)
        return False

    assert at.run_book(book, client, never, wait) == "done"
    assert waits == [10.0] and len(client.calls) == 2


def test_a_resend_after_an_error_waits_for_off_peak_too(book, peak_clock):
    at.write_options(book, None, offpeak=True, model=pv.DEFAULT)
    peak_clock["t"] = OFFPEAK
    gated = []

    class Retrying(FakeClient):
        def complete(self, system, user, wait):
            if not self.calls:
                peak_clock["t"] = PEAK  # the first send fails; peak hours begin meanwhile
                self.calls.append("failed")
                assert wait(5) is False
                gated.append(peak_clock["t"])
            return super().complete(system, user, wait)

    def wait(seconds):
        if peak_clock["t"] == PEAK:
            peak_clock["t"] = OFFPEAK
        return False

    assert at.run_book(book, Retrying(), never, wait) == "done"
    assert gated == [OFFPEAK]


def test_a_stop_is_saved_even_with_damaged_options(book):
    at.write_options(book, None, offpeak=False, model=pv.DEFAULT)
    client = FakeClient()
    original = client.complete

    def complete(system, user, wait):
        (book / "cast/options.json").write_text("not json", "utf-8")
        return original(system, user, wait)

    client.complete = complete
    with pytest.raises(pv.AttributionError):
        at.run_book(book, client, never, lambda s: False)
    status = json.loads((book / "cast/status.json").read_text("utf-8"))
    assert status["usage"]["cost_cny"] > 0


@pytest.mark.parametrize("slip", ["other", "t", "speech", "none", "unknown", "t:other", "zhang-san+null"])
def test_a_slip_of_the_model_is_no_speaker(slip):
    _, labels = at.parse_answer(json.dumps({"characters": [], "labels": {"1": slip, "2": "zhang-san"}}), ["0.1.1", "0.2.1"])
    assert list(labels) == ["0.2.1"]


# --- the choice of model over the API ----------------------------------------------------


def test_switching_a_book_to_the_model_now_chosen(tmp_path):
    asked = []
    with make_client(tmp_path, lambda model: asked.append(model.id) or FakeClient()) as c:
        book_id = upload(c)
        url = f"/api/books/{book_id}/attribution"

        def start(**more):
            return c.post(url, json={"action": "start", **more}, headers=CLIENT)

        start(chapters=[0])
        info = wait_for(c, book_id, {"done"})["attribution"]
        assert info["model"]["id"] == "deepseek-flash" and info["other_model"] is None
        luna = pv.find("openai", "gpt-6-luna")
        pv.write_choice(tmp_path / "books/_server", luna)
        start()  # as an older client does: the book keeps its model
        info = wait_for(c, book_id, {"done"})["attribution"]
        assert info["model"]["id"] == "deepseek-flash" and info["other_model"]["id"] == "gpt-6-luna"
        r = start(switch_to="gemini/gemini-helium")  # the panel was changed after the tick
        assert (r.status_code, r.json()["detail"]) == (409, "model_changed")
        start(switch_to="openai/gpt-6-luna")
        info = wait_for(c, book_id, {"done"})["attribution"]
        assert info["model"]["id"] == "gpt-6-luna" and info["other_model"] is None
        assert asked == ["deepseek-flash", "deepseek-flash", "gpt-6-luna"]


def test_a_running_job_keeps_its_model(tmp_path):
    class Slow(FakeClient):
        def complete(self, system, user, wait):
            wait(0.3)
            return super().complete(system, user, wait)

    with make_client(tmp_path, lambda _model: Slow()) as c:
        book_id = upload(c)
        c.post(f"/api/books/{book_id}/attribution", json={"action": "start"}, headers=CLIENT)
        wait_for(c, book_id, {"running"})
        pv.write_choice(tmp_path / "books/_server", pv.find("openai", "gpt-6-luna"))
        r = c.post(f"/api/books/{book_id}/attribution", json={"action": "start", "switch_to": "openai/gpt-6-luna"},
                   headers=CLIENT)
        assert r.json()["model"]["id"] == "deepseek-flash"
        wait_for(c, book_id, {"done"})
