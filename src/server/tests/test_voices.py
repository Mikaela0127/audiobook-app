"""M3 voices: line picks, rounds, the GPU worker with a fake GPU, the API."""

import json
import time
from pathlib import Path

import pytest

from audiobook import attribution as at
from audiobook import voices
from audiobook.gpu import Gpu, GpuError, ModelHost, ModelSpec
from audiobook.gpuworker import KIND, GpuWorker
from audiobook.jobqueue import JobQueue
from audiobook.library import Library
from audiobook.textio import normalise

from tests.test_attribution import BOOK, CLIENT, FakeClient, upload, wait_for


class FakeGpu:
    """Writes a small file for every request; records which model did what."""

    def __init__(self, fail=None):
        self.calls = []
        self.fail = fail or {}  # call number -> GpuError code
        self.stops = 0
        self.gate = None  # threading.Event to hold a call

    def call(self, name, request):
        self.calls.append((name, request))
        if self.gate is not None:
            self.gate.wait(5)
        code = self.fail.get(len(self.calls))
        if code:
            raise GpuError(code)
        if request.get("op") == "emotions":
            return {"ok": True, "ready": len(request["texts"])}
        Path(request["out"]).write_bytes(b"RIFF" + name.encode())
        if request.get("op") == "join":
            return {"ok": True, "durations": [1.0] * len(request["parts"])}
        return {"ok": True, "seconds": 1.0}

    def stop_all(self):
        self.stops += 1

    def close(self):
        self.stops += 1


@pytest.fixture
def book(tmp_path):
    lib = Library(tmp_path / "books")
    book_id = lib.create(normalise(BOOK), "书")
    folder = lib.folder(book_id)
    assert at.run_book(folder, FakeClient(), lambda: False, lambda s: None) == "done"
    return lib, book_id, folder


def test_slot_names_are_safe_on_windows():
    for cid in ("con", "nul", "zhang-san", "a+b"):
        assert voices.SLOT_RE.fullmatch(voices.slot(cid))
    assert voices.slot("con") != voices.slot("nul")


def test_main_cast_starts_with_the_narrator(book):
    _, _, folder = book
    ids = [m["id"] for m in voices.main_cast(folder)]
    assert ids == ["narrator", "zhang-san"]


def test_lines_come_from_the_book_and_skip_quote_marks(book):
    _, _, folder = book
    lines = voices.pick_lines(folder, {"narrator", "zhang-san"})
    assert lines["zhang-san"] == "下雨了。"  # nearest to the best length, marks removed
    assert lines["narrator"] == "天黑了。"
    assert voices.pick_lines(folder, {"nobody"}) == {"nobody": voices.LINE_FALLBACK}


def test_instruct_uses_the_attribution_description():
    c = {"gender": "female", "age_band": "teen", "voice": "Bright, quick."}
    assert voices.instruct(c, None) == "A teenage female voice. Bright, quick."
    assert voices.instruct(c, "Low and husky.") == "Low and husky."
    assert voices.instruct(None, None) == voices.NARRATOR_DESCRIPTION


def test_tasks_load_each_model_once_and_resume(book):
    _, _, folder = book
    r = voices.new_round(folder, "zhang-san", None)
    cast = {c["id"]: c for c in at.cast(folder)["characters"]}
    lines = {"zhang-san": "走吧走吧走吧走吧。"}
    tasks = voices.tasks_for(folder, [("zhang-san", r)], cast, lines)
    assert [t.step for t in tasks] == ["design"] * 3 + ["line"] * 3
    assert len({t.request["instruct"] for t in tasks[:3]}) == 3
    tasks[0].out.parent.mkdir(parents=True)
    tasks[0].out.write_bytes(b"x")
    assert len(voices.tasks_for(folder, [("zhang-san", r)], cast, lines)) == 5


def test_rounds_are_capped(book, monkeypatch):
    _, _, folder = book
    monkeypatch.setattr(voices, "MAX_ROUNDS", 2)
    voices.new_round(folder, "zhang-san", None)
    voices.new_round(folder, "zhang-san", "x")
    with pytest.raises(ValueError):
        voices.new_round(folder, "zhang-san", "y")


def run_job(lib, queue, gpu, book_id, rounds):
    queue.add(KIND, book_id, {"rounds": rounds})
    worker = GpuWorker(lib, queue, lambda: gpu, poll=0.01)
    job = queue.claim_any((KIND,))
    worker._run(*job)
    return job[0]


def test_worker_makes_three_candidates(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    r = voices.new_round(folder, "zhang-san", None)
    gpu = FakeGpu()
    job = run_job(lib, queue, gpu, book_id, [["zhang-san", r]])
    assert queue.state_of(job) == "done"
    assert [n for n, _ in gpu.calls] == ["design"] * 3 + ["index"] * 3
    view = {m["id"]: m for m in voices.overview(folder)}["zhang-san"]
    assert [c["ready"] for c in view["rounds"][0]["candidates"]] == [True] * 3


def test_a_failed_clip_is_marked_and_the_rest_continue(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    r = voices.new_round(folder, "zhang-san", None)
    gpu = FakeGpu(fail={1: "tts_error"})
    run_job(lib, queue, gpu, book_id, [["zhang-san", r]])
    cands = {m["id"]: m for m in voices.overview(folder)}["zhang-san"]["rounds"][0]["candidates"]
    assert cands[0]["failed"] in ("tts_error", "no_reference")
    assert [c["ready"] for c in cands] == [False, True, True]


def test_gpu_memory_stops_the_job(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    r = voices.new_round(folder, "zhang-san", None)
    gpu = FakeGpu(fail={2: "gpu_memory"})
    job = run_job(lib, queue, gpu, book_id, [["zhang-san", r]])
    assert queue.latest(KIND, book_id)["error"] == "gpu_memory"
    assert queue.state_of(job) == "failed" and gpu.stops >= 1


def test_pause_unloads_and_requeues(book, tmp_path):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    r = voices.new_round(folder, "zhang-san", None)
    gpu = FakeGpu()
    orig = gpu.call

    def pause_after_first(name, request):
        out = orig(name, request)
        queue.set_paused(True)
        return out
    gpu.call = pause_after_first
    job = run_job(lib, queue, gpu, book_id, [["zhang-san", r]])
    assert queue.state_of(job) == "queued" and len(gpu.calls) == 1 and gpu.stops == 1
    queue.set_paused(False)
    gpu.call = orig
    claimed = queue.claim_any((KIND,))
    GpuWorker(lib, queue, lambda: gpu)._run(*claimed)
    assert queue.state_of(job) == "done" and len(gpu.calls) == 6  # resumed, nothing redone


def test_paused_queue_counts_voice_jobs(tmp_path):
    queue = JobQueue(tmp_path / "q.sqlite3")
    queue.add(KIND, "b", {"rounds": []})
    assert queue.counts()["queued"] == 1


# --- the model host, with a stand-in child process ----------------------------------

CHILD = r'''
import sys, json, os
sys.path.insert(0, {gpu!r})
from childio import serve
def load():
    print("noise on stdout goes to the log")
    if os.environ.get("FAIL_LOAD"): raise RuntimeError("CUDA out of memory")
    return "m"
def handle(model, req):
    print("more noise")
    if req.get("boom"): raise ValueError("bad")
    if req.get("die"): os._exit(3)
    return {{"echo": req["text"]}}
sys.exit(serve(load, handle))
'''


@pytest.fixture
def child(tmp_path):
    import sys
    gpu_dir = Path(__file__).resolve().parents[1] / "gpu"
    script = tmp_path / "child.py"
    script.write_text(CHILD.format(gpu=str(gpu_dir)))
    return ModelSpec("index", Path(sys.executable), script, tmp_path)


def test_host_talks_json_lines_despite_noise(child, tmp_path):
    host = ModelHost(child, tmp_path)
    try:
        assert host.call({"text": "你好"})["echo"] == "你好"
        with pytest.raises(GpuError) as e:
            host.call({"text": "x", "boom": True})
        assert e.value.code == "tts_error" and host.running  # one bad request keeps the model
        with pytest.raises(GpuError) as e:
            host.call({"text": "x", "die": True})
        assert e.value.code == "crashed" and not host.running
        assert host.call({"text": "again"})["echo"] == "again"  # restarted
    finally:
        host.stop()
    assert "noise" in (tmp_path / "gpu-index.log").read_text()


def test_host_load_failure(child, tmp_path, monkeypatch):
    monkeypatch.setenv("FAIL_LOAD", "1")
    host = ModelHost(child, tmp_path)
    with pytest.raises(GpuError) as e:
        host.call({"text": "x"})
    assert e.value.code == "gpu_memory" and not host.running


def test_missing_env(tmp_path):
    host = ModelHost(ModelSpec("design", tmp_path / "nope", tmp_path / "x.py", tmp_path), tmp_path)
    with pytest.raises(GpuError) as e:
        host.call({})
    assert e.value.code == "no_env"


def test_gpu_keeps_one_model_loaded(child, tmp_path):
    other = ModelSpec("design", child.python, child.script, child.cwd)
    gpu = Gpu({"index": child, "design": other}, tmp_path)
    try:
        gpu.call("index", {"text": "a"})
        gpu.call("design", {"text": "b"})
        assert gpu.hosts["design"].running and not gpu.hosts["index"].running
    finally:
        gpu.stop_all()


# --- API ----------------------------------------------------------------------------


def test_api_voices_flow(tmp_path):
    gpu = FakeGpu()
    from fastapi.testclient import TestClient

    from audiobook.app import Settings, create_app
    from audiobook.auth import COOKIE_NAME
    from tests.test_attribution import HOST, TOKEN
    settings = Settings(root=tmp_path / "books", allowed_hosts=[HOST],
                        attribution_client=lambda _model: FakeClient(), gpu_factory=lambda: gpu)
    with TestClient(create_app(settings, TOKEN), base_url=f"https://{HOST}") as c:
        c.cookies.set(COOKIE_NAME, TOKEN)
        book_id = upload(c)
        assert c.post(f"/api/books/{book_id}/voices", json={"action": "start"},
                      headers=CLIENT).status_code == 409  # no cast yet
        c.post(f"/api/books/{book_id}/attribution", json={"action": "start"}, headers=CLIENT)
        wait_for(c, book_id, {"done"})
        assert c.post(f"/api/books/{book_id}/voices", json={"action": "start"}).status_code == 403
        r = c.post(f"/api/books/{book_id}/voices", json={"action": "start"}, headers=CLIENT)
        assert r.status_code == 200
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            v = c.get(f"/api/books/{book_id}/voices").json()
            if v["job"]["state"] == "done":
                break
            time.sleep(0.05)
        assert v["job"]["state"] == "done", v
        assert [m["id"] for m in v["characters"]] == ["narrator", "zhang-san"]
        zs = v["characters"][1]
        assert zs["name"] == "张三" and all(x["ready"] for x in zs["rounds"][0]["candidates"])
        url = f"/api/books/{book_id}/voices/{zs['slot']}/1/2/line.wav"
        assert c.get(url).content == b"RIFFindex"
        assert c.get(f"/api/books/{book_id}/voices/{zs['slot']}/1/2/../../x").status_code == 404
        assert c.get(f"/api/books/{book_id}/voices/v-000000000000/1/2/line.wav").status_code == 404
        assert c.get(f"/api/books/{book_id}/voices/{zs['slot']}/1/2/source.txt").status_code == 404
        r = c.post(f"/api/books/{book_id}/voices/pick", headers=CLIENT,
                   json={"character": "zhang-san", "round": 1, "n": 2})
        assert r.json()["characters"][1]["chosen"] == {"round": 1, "n": 2}
        assert c.post(f"/api/books/{book_id}/voices/pick", headers=CLIENT, json={
            "character": "nobody", "round": 1, "n": 2}).status_code == 404
        assert c.post(f"/api/books/{book_id}/voices/pick", headers=CLIENT, json={
            "character": "zhang-san", "round": 9, "n": 1}).status_code == 409
        r = c.post(f"/api/books/{book_id}/voices/describe", headers=CLIENT,
                   json={"character": "zhang-san", "description": "Low, husky\x00 voice."})
        assert r.status_code == 200
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            v = c.get(f"/api/books/{book_id}/voices").json()
            if v["job"]["state"] == "done" and len(v["characters"][1]["rounds"]) == 2 \
                    and all(x["ready"] for x in v["characters"][1]["rounds"][1]["candidates"]):
                break
            time.sleep(0.05)
        r2 = v["characters"][1]["rounds"][1]
        assert r2["description"] == "Low, husky voice." and all(x["ready"] for x in r2["candidates"])
        assert any(req.get("instruct", "").startswith("Low, husky voice.") for _, req in gpu.calls)
        # a second start finds nothing left to make
        before = len(gpu.calls)
        c.post(f"/api/books/{book_id}/voices", json={"action": "start"}, headers=CLIENT)
        time.sleep(0.3)
        assert len(gpu.calls) == before


# --- review fixes -------------------------------------------------------------------


def test_punctuation_only_lines_are_not_picked(book, monkeypatch):
    _, _, folder = book
    real = voices.attribution.text_hash
    record = json.loads((folder / "cast" / "ch-00001.json").read_text(encoding="utf-8"))
    assert record  # chapter 2 has "下雨了。" by zhang-san
    monkeypatch.setattr(voices, "_speakable", lambda text: 0)
    assert voices.pick_lines(folder, {"zhang-san"}) == {"zhang-san": voices.LINE_FALLBACK}
    assert real  # untouched


def test_a_character_called_narrator_is_not_listed_twice(book):
    _, _, folder = book
    path = folder / "cast" / "characters.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["characters"][0]["id"] = "narrator"
    path.write_text(json.dumps(data), encoding="utf-8")
    status = folder / "cast" / "status.json"
    st = json.loads(status.read_text(encoding="utf-8"))
    st["lines"]["narrator"] = st["lines"].pop("zhang-san")
    status.write_text(json.dumps(st), encoding="utf-8")
    assert [m["id"] for m in voices.main_cast(folder)] == ["narrator"]


def test_failed_candidates_are_not_retried(book):
    _, _, folder = book
    r = voices.new_round(folder, "zhang-san", None)
    voices.mark_failed(folder, voices.Task("zhang-san", r, 2, "design", {}, folder), "tts_error")
    voices.mark_failed(folder, voices.Task("zhang-san", r, 2, "line", {}, folder), "no_reference")
    assert voices.read_state(folder, "zhang-san")["rounds"][0]["failed"] == {"2": "tts_error"}
    tasks = voices.tasks_for(folder, [("zhang-san", r)], {}, {"zhang-san": "走吧走吧。"})
    assert sorted({t.n for t in tasks}) == [1, 3]


def test_choose_needs_a_known_round(book):
    _, _, folder = book
    d = voices.candidate_dir(folder, "zhang-san", 1, 1)
    d.mkdir(parents=True)
    (d / "ref.wav").write_bytes(b"x")
    (d / "line.wav").write_bytes(b"x")
    with pytest.raises(FileNotFoundError):
        voices.choose(folder, "zhang-san", 1, 1)  # files exist, but no round 1 in state


def test_damaged_payloads_are_empty(tmp_path):
    queue = JobQueue(tmp_path / "q.sqlite3")
    for raw in ("null", "[]", "{", ""):
        job = queue.add(KIND, "b", {})
        import sqlite3
        with sqlite3.connect(queue.path) as db:
            db.execute("UPDATE jobs SET payload = ? WHERE id = ?", (raw, job))
        assert queue.payload(job) == {}
    assert all(j["payload"] == {} for j in queue.active(KIND, "b"))


def test_a_bug_in_a_job_fails_the_job(book, tmp_path, monkeypatch):
    lib, book_id, folder = book
    queue = JobQueue(tmp_path / "q.sqlite3")
    job = queue.add(KIND, book_id, {"rounds": [["zhang-san", 1]]})
    worker = GpuWorker(lib, queue, FakeGpu, poll=0.01)
    monkeypatch.setattr(voices, "pick_lines", lambda *a: 1 / 0)
    assert worker.start()
    try:
        deadline = time.monotonic() + 5
        while queue.state_of(job) != "failed" and time.monotonic() < deadline:
            time.sleep(0.02)
    finally:
        worker.stop()
    assert queue.latest(KIND, book_id)["error"] == "internal"


def test_closed_host_starts_no_child(child, tmp_path):
    host = ModelHost(child, tmp_path)
    host.call({"text": "a"})
    host.close()
    assert not host.running
    with pytest.raises(GpuError):
        host.call({"text": "b"})
    assert not host.running


def test_close_kills_a_child_that_is_busy(child, tmp_path):
    import threading
    script = child.script.read_text().replace('if req.get("die")', 'if req.get("hang"): time.sleep(60)\n    if req.get("die")').replace("import sys, json, os", "import sys, json, os, time")
    child.script.write_text(script)
    host = ModelHost(child, tmp_path)
    host.call({"text": "a"})
    errors = []

    def busy():
        try:
            host.call({"text": "b", "hang": True})
        except GpuError as exc:
            errors.append(exc.code)
    t = threading.Thread(target=busy)
    t.start()
    time.sleep(0.3)
    started = time.monotonic()
    host.close()
    t.join(5)
    assert errors == ["crashed"] and time.monotonic() - started < 3
