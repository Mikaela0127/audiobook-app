"""The GPU worker: one thread that runs queued GPU jobs ("voices" in M3).

Pause (the button on the phone, for games) is checked before every clip: the worker
then unloads the model, so the GPU memory is free, and puts the job back in the queue;
on resume it continues from the first clip without a file. A job also unloads the model
when it ends and no other GPU job is waiting.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable

import struct
import wave

from . import render, voices
from .gpu import Gpu, GpuError
from .jobqueue import JobQueue
from .library import BookDeleting, BookNotFound, Library
from .worker import _Lock

log = logging.getLogger(__name__)
KIND = "voices"
RENDER = "render"
KINDS = (KIND, RENDER)
# Errors that stop the job (the model cannot run now); others fail only one clip.
JOB_ERRORS = ("gpu_memory", "no_env", "load_failed", "timeout", "crashed", "no_book")


class GpuWorker:
    def __init__(self, library: Library, queue: JobQueue, gpu_factory: Callable[[], Gpu],
                 poll: float = 3.0):
        self.library = library
        self.queue = queue
        self.gpu = gpu_factory()
        self.poll = poll
        self.progress: dict[str, dict] = {}  # book id -> {"done", "total"} of the running job
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = _Lock(queue.path.with_name("gpu.lock"))

    def start(self) -> bool:
        if self._thread is not None and self._thread.is_alive():
            return True
        if not self._lock.acquire():
            log.error("gpu: another server process holds the queue; worker not started")
            return False
        try:
            for kind in KINDS:
                self.queue.requeue_running(kind)
        except BaseException:
            self._lock.release()
            raise
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="gpu", daemon=True)
        self._thread.start()
        return True

    def stop(self, timeout: float = 15.0) -> None:
        self._stop.set()
        self._wake.set()
        # Kill the child now and allow no new one: a clip in progress is lost (its
        # output is written to a .part file first) and the job resumes at the next start.
        self.gpu.close()
        if self._thread is not None:
            self._thread.join(timeout)
            if not self._thread.is_alive():
                self._thread = None
                self._lock.release()

    def wake(self) -> None:
        self._wake.set()

    def _loop(self) -> None:
        try:
            self._serve()
        finally:
            self.gpu.stop_all()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                if self.queue.is_paused():
                    self.gpu.stop_all()
                else:
                    job = self.queue.claim_any(KINDS)
                    if job is not None:
                        try:
                            self._run(*job)
                        except Exception:  # noqa: BLE001 - a bug must not leave it running
                            log.exception("gpu: job %d failed", job[0])
                            self.gpu.stop_all()
                            if not self._stop.is_set():
                                self.queue.finish(job[0], "failed", "internal")
                        if self.queue.counts()["queued"] == 0:
                            self.gpu.stop_all()
                        continue
            except Exception:  # noqa: BLE001 - keep the worker alive
                log.exception("gpu: worker error")
                self.gpu.stop_all()
                self._stop.wait(self.poll)
                continue
            self._wake.wait(self.poll)
            self._wake.clear()

    def _run(self, job_id: int, kind: str, book_id: str) -> None:
        """Run a claimed job while holding its book (see Library.delete): a book being
        deleted is not started, and a delete waits until the job has returned."""
        try:
            self.library.enter(book_id)
        except BookNotFound:
            self.queue.finish(job_id, "failed", "no_book")
            return
        except BookDeleting:
            self.queue.finish(job_id, "cancelled")
            return
        try:
            self._job(job_id, kind, book_id)
        finally:
            self.library.leave(book_id)

    def _job(self, job_id: int, kind: str, book_id: str) -> None:
        try:
            book = self.library.folder(book_id)
        except BookNotFound:
            self.queue.finish(job_id, "failed", "no_book")
            return
        payload = self.queue.payload(job_id)
        if kind == RENDER:
            chapters = payload.get("chapters")
            chapters = list(dict.fromkeys(
                i for i in (chapters if isinstance(chapters, list) else []) if type(i) is int))
            cast = {c["id"]: c for c in voices.attribution.cast(book)["characters"]}
            steps = render.steps_for(book, chapters, cast)
            self._steps(job_id, book_id, kind, steps, lambda step: self._render_step(book, step))
            return
        items = payload.get("rounds")
        rounds = list(dict.fromkeys(
            (item[0], item[1]) for item in (items if isinstance(items, list) else [])
            if isinstance(item, list) and len(item) == 2 and isinstance(item[0], str)
            and isinstance(item[1], int) and not isinstance(item[1], bool)))
        cast = {c["id"]: c for c in voices.attribution.cast(book)["characters"]}
        lines = voices.pick_lines(book, {c for c, _ in rounds})
        tasks = voices.tasks_for(book, rounds, cast, lines)
        self._steps(job_id, book_id, kind, tasks, lambda task: self._do(book, task))

    def _steps(self, job_id, book_id, kind, steps, do) -> None:
        """Run a job's GPU steps in order, checking for stop, cancel and pause first."""
        progress = self.progress[book_id] = {"job": job_id, "kind": kind, "done": 0,
                                             "total": len(steps)}
        try:
            for step in steps:
                if self._stop.is_set():
                    return  # shutdown: stays running, queued again at start
                if self.queue.state_of(job_id) != "running":
                    return  # cancelled
                if self.queue.is_paused():
                    self.gpu.stop_all()
                    self.queue.requeue(job_id)
                    return
                do(step)
                progress["done"] += 1
        except GpuError as exc:
            log.warning("gpu: job %d stopped: %s", job_id, exc.code)
            self.gpu.stop_all()
            if not self._stop.is_set():
                self.queue.finish(job_id, "failed", exc.code)
            return
        finally:
            self.progress.pop(book_id, None)
        self.queue.finish(job_id, "done")

    def _call(self, model: str, request: dict) -> dict:
        """One GPU call; a crashed or stuck child is restarted once."""
        for attempt in range(2):
            try:
                return self.gpu.call(model, request)
            except GpuError as exc:
                if self._stop.is_set() or exc.code not in ("crashed", "timeout") or attempt:
                    raise
        raise AssertionError("unreachable")

    def _render_step(self, book, step: render.Step) -> None:
        if not book.is_dir():
            raise GpuError("no_book")
        step.out.parent.mkdir(parents=True, exist_ok=True)
        if step.kind == "design":
            self._call("design", step.request)
        elif step.kind == "emotions":
            try:
                self._call("index", step.request)
            except GpuError as exc:
                if exc.code not in ("tts_error", "gpu_memory"):
                    raise
                # Only a shortcut failed: the model asks about each line as it reads it.
                # If the card really is full, the next clip says so and stops the job.
                log.warning("gpu: emotions in a batch failed in chapter %d (%s)",
                            step.chapter, exc.code)
        elif step.kind == "clip":
            try:
                self._call("index", step.request)
            except GpuError as exc:
                if exc.code != "tts_error":
                    raise
                # One line the model cannot read must not block the book: a short
                # silence stands in, and flagging the line (a new take) tries again.
                log.warning("gpu: a line failed in chapter %d; silence instead", step.chapter)
                write_silence(step.out)
        elif step.kind == "empty":
            render.write_index(book, step, [])
        else:
            reply = self._call("index", step.request)
            durations = reply.get("durations")
            if not isinstance(durations, list) or not all(
                    isinstance(d, (int, float)) for d in durations):
                raise GpuError("tts_error")
            render.write_index(book, step, [float(d) for d in durations])

    def _do(self, book, task: voices.Task) -> None:
        if not book.is_dir():
            raise GpuError("no_book")
        if task.step == "line" and not (task.out.parent / "ref.wav").exists():
            voices.mark_failed(book, task, "no_reference")  # keeps an earlier cause
            return
        task.out.parent.mkdir(parents=True, exist_ok=True)
        model = "design" if task.step == "design" else "index"
        for attempt in range(2):
            try:
                self.gpu.call(model, task.request)
                return
            except GpuError as exc:
                if self._stop.is_set():
                    raise
                if exc.code == "tts_error":
                    voices.mark_failed(book, task, exc.code)
                    return
                if exc.code in ("crashed", "timeout") and attempt == 0:
                    continue  # the host restarts the child on the next call
                raise


def write_silence(path, seconds: float = 0.3, rate: int = 22050) -> None:
    tmp = path.with_name(path.name + ".part")
    with wave.open(str(tmp), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(struct.pack("<h", 0) * int(rate * seconds))
    tmp.replace(path)
