"""M4 chapter audio: the plan, the steps, the worker with a fake GPU, the API."""

import json
import time

import pytest
from fastapi.testclient import TestClient

from audiobook import attribution as at
from audiobook import render, voices
from audiobook.app import Settings, create_app
from audiobook.auth import COOKIE_NAME
from audiobook.gpuworker import RENDER, GpuWorker
from audiobook.jobqueue import JobQueue
from audiobook.library import Library
from audiobook.textio import normalise
from tests.test_attribution import BOOK, CLIENT, HOST, TOKEN, FakeClient, upload, wait_for
from tests.test_voices import FakeGpu


@pytest.fixture
def book(tmp_path):
    lib = Library(tmp_path / "books")
    book_id = lib.create(normalise(BOOK), "书")
    folder = lib.folder(book_id)
    assert at.run_book(folder, FakeClient(), lambda: False, lambda s: None) == "done"
    return lib, book_id, folder


def test_plan_reads_quotes_in_the_speakers_voice(book):
    _, _, folder = book
    runs = render.plan(folder, 0, {"zhang-san"})
    voices_ = [(r.voice, r.text) for r in runs]
    assert voices_[0] == ("narrator", "第一章 开端")
    assert ("narrator", "张三说：") in voices_ and ("zhang-san", "走吧。") in voices_
    assert all("“" not in t for _, t in voices_)
    assert runs[0].paragraph_end


def test_unknown_speakers_read_as_the_narrator(book):
    _, _, folder = book
    assert {r.voice for r in render.plan(folder, 0, set())} == {"narrator"}


def test_fixes_change_speaker_and_take(book):
    _, _, folder = book
    runs = render.plan(folder, 0, {"zhang-san"})
    quote = next(r for r in runs if r.voice == "zhang-san")
    render.set_fix(folder, 0, quote.key, "narrator")
    after = render.plan(folder, 0, {"zhang-san"})
    run = next(r for r in after if quote.key in [u.key for u in r.units])
    assert run.voice == "narrator" and len(run.units) == 2  # joins the narration before it
    render.set_fix(folder, 0, after[0].key, None)
    assert render.plan(folder, 0, {"zhang-san"})[0].take == 1


def test_author_notes_are_not_read(tmp_path):
    lib = Library(tmp_path / "books")
    folder = lib.folder(lib.create(normalise("第一章 甲\n今天天晴。\n作者有话说：谢谢大家。\n"), "书"))
    at.run_book(folder, FakeClient(), lambda: False, lambda s: None)
    assert [r.text for r in render.plan(folder, 0, set())] == ["第一章 甲", "今天天晴。"]


def test_steps_design_missing_voices_first_then_clips_then_join(book):
    _, _, folder = book
    cast = {c["id"]: c for c in at.cast(folder)["characters"]}
    steps = render.steps_for(folder, [0], cast)
    kinds = [s.kind for s in steps]
    assert kinds[:2] == ["design", "design"]  # narrator and zhang-san have no picked voice
    assert kinds[2] == "emotions" and kinds[-1] == "join" and set(kinds[3:-1]) == {"clip"}
    assert steps[-1].request["parts"][0][1] == render.GAP_PARAGRAPH_MS


def test_clips_are_rendered_voice_by_voice_after_their_emotions(book, monkeypatch):
    _, _, folder = book
    cast = {c["id"]: c for c in at.cast(folder)["characters"]}
    in_order = [r.text for r in render.plan(folder, 0, set(cast))]
    assert in_order == ["第一章 开端", "张三说：", "走吧。", "李四说：", "好。"]  # the voices alternate
    steps = render.steps_for(folder, [0], cast)[2:]
    clips = [s for s in steps if s.kind == "clip"]
    assert [s.request["text"] for s in clips] == ["第一章 开端", "张三说：", "李四说：", "走吧。", "好。"]
    assert len({s.request["ref"] for s in clips[:3]}) == len({s.request["ref"] for s in clips[3:]}) == 1
    assert steps[0].kind == "emotions" and steps[0].request == {
        "op": "emotions", "texts": [s.request["text"] for s in clips]}
    # The join still reads the clips in the book's order.
    by_text = {s.request["text"]: s.request["out"] for s in clips}
    assert [p[0] for p in steps[-1].request["parts"]] == [by_text[t] for t in in_order]

    monkeypatch.setattr(render, "EMOTION_CHUNK", 2)
    steps = render.steps_for(folder, [0], cast)[2:]
    assert [s.kind for s in steps] == ["emotions", "clip", "clip", "emotions", "clip", "clip",
                                       "clip", "join"]  # no batch for one last line
    assert steps[3].request["texts"] == ["李四说：", "走吧。"]


def test_the_same_line_twice_is_rendered_once(tmp_path):
    lib = Library(tmp_path / "books")
    text = "第一章 甲\n“好。”\n天亮了。\n“好。”\n第二章 乙\n“好。”\n"
    folder = lib.folder(lib.create(normalise(text), "书"))
    assert at.run_book(folder, FakeClient(), lambda: False, lambda s: None) == "done"
    cast = {c["id"]: c for c in at.cast(folder)["characters"]}
    steps = render.steps_for(folder, [0, 1], cast)
    said = [s for s in steps if s.kind == "clip" and s.request["text"] == "好。"]
    assert len(said) == 1 and said[0].chapter == 0
    joins = [s for s in steps if s.kind == "join"]
    assert [p[0] for p in joins[0].request["parts"]].count(said[0].request["out"]) == 2
    assert said[0].request["out"] in [p[0] for p in joins[1].request["parts"]]


def run_render(lib, queue, gpu, book_id, chapters):
    job_id = queue.add(RENDER, book_id, {"chapters": chapters})
    worker = GpuWorker(lib, queue, lambda: gpu)
    job = queue.claim_any(("voices", RENDER))
    assert job[0] == job_id
    worker._run(*job)
    return job[0]


def test_worker_renders_and_indexes_a_chapter(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    gpu = FakeGpu()
    job = run_render(lib, queue, gpu, book_id, [0])
    assert queue.state_of(job) == "done"
    assert render.current_mp3(folder, 0).is_file()
    index = json.loads(render.chapter_index(folder, 0).read_text(encoding="utf-8"))
    assert index["runs"][0]["start"] == 0 and index["runs"][1]["start"] == 1.45
    assert render.chapter_audio_info(folder) == {0: {"seconds": index["seconds"], "stale": False}}
    calls = len(gpu.calls)
    run_render(lib, queue, gpu, book_id, [0])
    assert len(gpu.calls) == calls  # up to date: nothing redone


def test_a_retake_renders_one_clip_and_joins_again(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    gpu = FakeGpu()
    run_render(lib, queue, gpu, book_id, [0])
    key = render.plan(folder, 0, {"zhang-san"})[1].key
    render.set_fix(folder, 0, key, None)
    before = len(gpu.calls)
    run_render(lib, queue, gpu, book_id, [0])
    assert [n for n, r in gpu.calls[before:]] == ["index", "index"]  # one clip, one join


def test_a_line_the_model_cannot_read_becomes_silence(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    gpu = FakeGpu(fail={4: "tts_error"})  # two designs, the emotions, then the first clip
    job = run_render(lib, queue, gpu, book_id, [0])
    assert queue.state_of(job) == "done" and render.current_mp3(folder, 0).is_file()


def test_failed_batch_emotions_do_not_stop_the_render(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    gpu = FakeGpu(fail={3: "tts_error"})  # two designs, then the emotions
    job = run_render(lib, queue, gpu, book_id, [0])
    assert gpu.calls[2][1]["op"] == "emotions"
    assert queue.state_of(job) == "done" and render.current_mp3(folder, 0).is_file()
    assert sum(1 for _, r in gpu.calls if "ref" in r) == 5  # every clip was still made

    def retake_two_lines(code):
        for n in (1, 3):
            render.set_fix(folder, 0, render.plan(folder, 0, {"zhang-san"})[n].key, None)
        gpu = FakeGpu(fail={1: code})
        job = run_render(lib, queue, gpu, book_id, [0])
        assert gpu.calls[0][1]["op"] == "emotions"
        return queue.state_of(job), sum(1 for _, r in gpu.calls if "ref" in r)

    assert retake_two_lines("gpu_memory") == ("done", 2)  # the batch was too big: line by line
    assert retake_two_lines("load_failed") == ("failed", 0)  # the model itself is not there


def test_api_render_approve_and_flag(tmp_path):
    gpu = FakeGpu()
    settings = Settings(root=tmp_path / "books", allowed_hosts=[HOST],
                        attribution_client=lambda _model: FakeClient(), gpu_factory=lambda: gpu)
    with TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}") as c:
        c.cookies.set(COOKIE_NAME, TOKEN)
        book_id = upload(c)
        base = f"/api/books/{book_id}"

        def listed():
            return next(b for b in c.get("/api/books").json()["books"] if b["id"] == book_id)["production"]
        assert listed() == {"analysed": 0, "audio": 0, "audio_updated": None, "attribution": "none",
                            "render": {"state": "none", "error": None}, "approved": False}
        assert c.post(base + "/render", json={"action": "start"}, headers=CLIENT).status_code == 409
        c.post(base + "/attribution", json={"action": "start"}, headers=CLIENT)
        wait_for(c, book_id, {"done"})
        summary = listed()
        assert (summary["analysed"], summary["attribution"], summary["audio"]) == (2, "done", 0)
        assert c.post(base + "/render", json={"action": "approve"}, headers=CLIENT).status_code == 409
        assert c.post(base + "/render", json={"action": "start"}).status_code == 403
        r = c.post(base + "/render", json={"action": "start"}, headers=CLIENT).json()
        assert r["first"] == 0 and r["approved"] is False

        def settle():
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                book = c.get(base).json()
                if book["render"]["job"]["state"] == "done":
                    return book
                time.sleep(0.05)
            raise AssertionError(book["render"])
        book = settle()
        assert book["chapters"][0]["audio_seconds"] > 0 and book["chapters"][1]["audio_seconds"] is None
        # The list says the trial chapter is there and waits for approval.
        summary = listed()
        assert (summary["audio"], summary["approved"], summary["render"]["state"]) == (1, False, "done")
        assert summary["audio_updated"].endswith("+00:00")
        assert c.get(base + "/chapters/0/audio").content.startswith(b"RIFF")
        assert c.get(base + "/chapters/1/audio").status_code == 404
        assert c.get(base + "/chapters/9/audio").status_code == 404
        lines = c.get(base + "/chapters/0/lines").json()
        assert lines["names"]["zhang-san"] == "张三" and lines["pending"] is False
        # The chapter's text comes with the lines, and every unit says where it lies in
        # it: the pieces of a run, without their quote marks, are the run's text.
        text = c.get(base + "/text").json()["chapters"][0]["paragraphs"]
        assert lines["paragraphs"] == text == ["第一章 开端", "张三说：“走吧。”", "李四说：“好。”"]
        for run in lines["runs"]:
            pieces = [text[int(u["key"].split(".")[0])][u["start"]:u["end"]] for u in run["units"]]
            assert "".join(pieces).translate(render.QUOTE_MARKS) == run["text"]
        unit = next(u["key"] for r in lines["runs"] for u in r["units"] if u["speaker"] == "zhang-san")
        bad = [{"unit": "99.0"}, {"unit": unit, "speaker": "nobody"}, {"unit": "../x"}]
        assert [c.post(base + "/chapters/0/flag", json=b, headers=CLIENT).status_code
                for b in bad] == [404, 404, 422]
        assert c.post(base + "/chapters/0/flag", json={"unit": unit, "speaker": "narrator"},
                      headers=CLIENT).json() == {"queued": True}
        settle()
        lines = c.get(base + "/chapters/0/lines").json()
        fixed = [u for r in lines["runs"] for u in r["units"] if u["key"] == unit][0]
        assert fixed["speaker"] == "narrator" and fixed["fixed"] is True
        r = c.post(base + "/render", json={"action": "approve"}, headers=CLIENT).json()
        assert r["approved"] is True
        book = settle()
        assert all(ch["audio_seconds"] for ch in book["chapters"])
        summary = listed()
        assert (summary["audio"], summary["approved"]) == (2, True)


def test_chapter_text_spans_skip_paragraphs_that_changed(book):
    _, _, folder = book
    paras, spans = render.chapter_text(folder, 0)
    assert paras == ["第一章 开端", "张三说：“走吧。”", "李四说：“好。”"]
    assert {k: paras[int(k.split(".")[0])][a:b] for k, (a, b) in spans.items()}["1.1"] == "“走吧。”"
    path = at.chapter_file(folder, 0)
    record = json.loads(path.read_text(encoding="utf-8"))
    record["paragraphs"][1]["hash"] = "0" * 16  # the book changed under the cast file
    record["paragraphs"][2]["segments"][0]["end"] = 999  # outside the paragraph
    path.write_text(json.dumps(record), encoding="utf-8")
    _, spans = render.chapter_text(folder, 0)
    assert not any(k.startswith("1.") for k in spans) and "2.0" not in spans and "0.0" in spans
    assert render.chapter_text(folder, 99) == ([], {})


def test_units_get_their_place_only_if_it_gives_the_text_the_run_reads(book):
    lib, _, folder = book
    cast = {c["id"] for c in at.cast(folder)["characters"]}

    def index():  # what read_index gives for a chapter rendered from the cast as it was
        return {"runs": [{"key": r.key, "text": r.text, "units": [{"key": u.key} for u in r.units]}
                         for r in render.plan(folder, 0, cast)]}

    data = index()
    render.add_text(folder, 0, data)
    assert data["paragraphs"] == ["第一章 开端", "张三说：“走吧。”", "李四说：“好。”"]
    assert all("start" in u for run in data["runs"] for u in run["units"])
    # The cast is redone after the audio was made: the quote in paragraph 1 is cut
    # elsewhere, under the same keys. Its runs are left without a place, the others keep theirs.
    data = index()
    path = at.chapter_file(folder, 0)
    record = json.loads(path.read_text(encoding="utf-8"))
    first, second = record["paragraphs"][1]["segments"][:2]
    first["end"] = second["start"] = first["end"] - 1
    path.write_text(json.dumps(record), encoding="utf-8")
    render.add_text(folder, 0, data)
    placed = {u["key"] for run in data["runs"] for u in run["units"] if "start" in u}
    assert not any(k.startswith("1.") for k in placed) and {"0.0", "2.0", "2.1"} <= placed


def test_a_new_take_gets_a_new_file_and_the_old_one_goes(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    run_render(lib, queue, FakeGpu(), book_id, [0])
    first = render.current_mp3(folder, 0)
    render.set_fix(folder, 0, render.plan(folder, 0, {"zhang-san"})[1].key, None)
    run_render(lib, queue, FakeGpu(), book_id, [0])
    assert render.current_mp3(folder, 0) != first and not first.exists()


def test_picking_another_voice_makes_the_chapter_stale(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    run_render(lib, queue, FakeGpu(), book_id, [0])
    r = voices.new_round(folder, "zhang-san", None)
    d = voices.candidate_dir(folder, "zhang-san", r, 1)
    d.mkdir(parents=True)
    (d / "ref.wav").write_bytes(b"x")
    (d / "line.wav").write_bytes(b"x")
    voices.choose(folder, "zhang-san", r, 1)
    assert render.chapter_audio_info(folder)[0]["stale"] is True
    gpu = FakeGpu()
    run_render(lib, queue, gpu, book_id, [0])
    assert render.chapter_audio_info(folder)[0]["stale"] is False
    assert all(req.get("ref", "").endswith("r1/1/ref.wav") for n, req in gpu.calls
               if n == "index" and "ref" in req and "zhang" in req.get("text", "走"))


def test_a_speaker_change_to_the_same_voice_still_updates_the_index(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    run_render(lib, queue, FakeGpu(), book_id, [0])
    key = next(u.key for r in render.plan(folder, 0, {"zhang-san"}) for u in r.units
               if u.speaker == "zhang-san")
    render.set_fix(folder, 0, key, "zhang-san+li-si")  # reads as zhang-san: same voice
    gpu = FakeGpu()
    run_render(lib, queue, gpu, book_id, [0])
    assert [n for n, _ in gpu.calls] == ["index"]  # no clip, one join
    index = render.read_index(folder, 0)
    unit = [u for r in index["runs"] for u in r["units"] if u["key"] == key][0]
    assert unit["speaker"] == "zhang-san+li-si" and unit["fixed"]


def test_silent_quotes_do_not_steal_the_paragraph_gap(tmp_path):
    lib = Library(tmp_path / "books")
    folder = lib.folder(lib.create(normalise("第一章 甲\n他说：“走吧。”“……”\n天黑了。\n"), "书"))
    at.run_book(folder, FakeClient(), lambda: False, lambda s: None)
    runs = render.plan(folder, 0, {"zhang-san"})
    assert [r.text for r in runs][-2:] == ["走吧。", "天黑了。"] and runs[-2].paragraph_end


def test_a_chapter_with_nothing_to_read_is_done_without_audio(tmp_path):
    lib = Library(tmp_path / "books")
    book_id = lib.create(normalise("……\n第一章 甲\n天晴。\n"), "书")  # front matter "……"
    folder = lib.folder(book_id)
    at.run_book(folder, FakeClient(), lambda: False, lambda s: None)
    queue = JobQueue(tmp_path / "q.sqlite3")
    run_render(lib, queue, FakeGpu(), book_id, [0])
    assert render.chapter_audio_info(folder) == {0: {"seconds": 0, "stale": False}}
    assert render.current_mp3(folder, 0) is None


def test_a_fix_not_rendered_yet_makes_the_chapter_stale(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    run_render(lib, queue, FakeGpu(), book_id, [0])
    render.set_fix(folder, 0, render.plan(folder, 0, {"zhang-san"})[1].key, None)
    assert render.chapter_audio_info(folder)[0]["stale"] is True
    run_render(lib, queue, FakeGpu(), book_id, [0])
    assert render.chapter_audio_info(folder)[0]["stale"] is False


def test_the_trial_chapter_is_the_first_analysed_one():
    chapters = [{"index": 0, "kind": "preamble"}, {"index": 1, "kind": "chapter"},
                {"index": 2, "kind": "chapter"}, {"index": 3, "kind": "chapter"}]
    assert render.first_chapter(chapters) == 1
    assert render.first_chapter(chapters, set()) == 1
    assert render.first_chapter(chapters, {3, 2}) == 2  # analysed from chapter 2 on
    assert render.first_chapter(chapters, {0}) == 0  # only the front matter


def test_audio_overview_counts_indexes_without_reading_them(tmp_path):
    book = tmp_path / "b"
    assert render.audio_overview(book) == {"chapters": 0, "updated": None}
    folder = render.audio_dir(book)
    folder.mkdir(parents=True)
    for name in ("ch-00000.json", "ch-00003.json", "ch-1.json", "state.json", "ch-00000-0123456789abcdef.mp3"):
        (folder / name).write_text("not parsed", encoding="utf-8")
    import os
    os.utime(folder / "ch-00000.json", (1_700_000_000, 1_700_000_000))
    os.utime(folder / "ch-00003.json", (1_800_000_000, 1_800_000_000))
    assert render.audio_overview(book) == {"chapters": 2, "updated": "2027-01-15T08:00:00+00:00"}


def test_queue_lookups_for_every_book_at_once(tmp_path):
    q = JobQueue(tmp_path / "q.sqlite3")
    assert q.latest_by_book(RENDER) == {} and q.active_by_book(RENDER) == {}
    a1 = q.add(RENDER, "a", {})
    a2 = q.add(RENDER, "a", {})
    b1 = q.add(RENDER, "b", {})
    q.add("attribute", "c", {})
    claimed = q.claim(RENDER)
    assert claimed == (a1, "a")
    q.finish(a1, "failed", "tts_error")
    assert q.latest_by_book(RENDER) == {"a": {"id": a2, "state": "queued", "error": None},
                                        "b": {"id": b1, "state": "queued", "error": None}}
    assert q.active_by_book(RENDER) == {"a": [{"id": a2, "state": "queued"}], "b": [{"id": b1, "state": "queued"}]}
    assert set(q.latest_by_book("attribute")) == {"c"}
    # The same as the one-book lookups the book page uses.
    for book in ("a", "b"):
        assert q.latest(RENDER, book) == q.latest_by_book(RENDER)[book]
        assert [{k: j[k] for k in ("id", "state")} for j in q.active(RENDER, book)] == q.active_by_book(RENDER)[book]
