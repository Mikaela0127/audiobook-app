"""The attribution worker: one background thread that runs queued "attribute" jobs.

It is a thread, not a process, because it must run inside the server process: the
server runs as a scheduled task in the user's logon session, the only place where
Windows Credential Manager (and so the API keys) can be read.

Only one worker may use a queue: a lock file next to the queue database stops a second
server process (started by hand, say) from taking the same jobs or writing the same
files.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from collections.abc import Callable
from pathlib import Path

from . import attribution, providers
from .jobqueue import JobQueue
from .library import BookDeleting, BookNotFound, Library

log = logging.getLogger(__name__)
KIND = "attribute"


class _Lock:
    """An exclusive, non-blocking lock on a file, released when the process ends."""

    def __init__(self, path: Path):
        self.path = path
        self._fd: int | None = None

    def acquire(self) -> bool:
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            return False
        self._fd = fd
        return True

    def release(self) -> None:
        if self._fd is None:
            return
        try:
            if os.name == "nt":
                import msvcrt

                os.lseek(self._fd, 0, os.SEEK_SET)
                msvcrt.locking(self._fd, msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(self._fd, fcntl.LOCK_UN)
        finally:
            os.close(self._fd)
            self._fd = None


class AttributionWorker:
    def __init__(self, library: Library, queue: JobQueue,
                 client_factory: Callable[[providers.Model], object], poll: float = 5.0):
        self.library = library
        self.queue = queue
        self.client_factory = client_factory
        self.poll = poll
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = _Lock(queue.path.with_name("attribution.lock"))

    def start(self) -> bool:
        if self._thread is not None and self._thread.is_alive():
            return True
        if not self._lock.acquire():
            log.error("attribution: another server process holds the queue; worker not started")
            return False
        try:
            self.queue.requeue_running(KIND)
        except BaseException:
            self._lock.release()
            raise
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="attribution", daemon=True)
        self._thread.start()
        return True

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout)
            if not self._thread.is_alive():
                self._thread = None
                self._lock.release()

    def wake(self) -> None:
        self._wake.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                job = self.queue.claim(KIND)
                if job is not None:
                    self._run(*job)
                    continue
            except Exception:  # noqa: BLE001 - keep the worker alive; the key is never in these
                log.exception("attribution: worker error")
                self._stop.wait(self.poll)
                continue
            self._wake.wait(self.poll)
            self._wake.clear()

    def _finish(self, job_id: int, state: str, error: str | None = None) -> None:
        for attempt in range(3):
            try:
                self.queue.finish(job_id, state, error)
                return
            except Exception:  # noqa: BLE001 - a locked database: try again
                if attempt == 2:
                    raise
                time.sleep(1)

    def _run(self, job_id: int, book_id: str) -> None:
        """Run a claimed job while holding its book (see Library.delete): a book being
        deleted is not started, and a delete waits until the job has returned (after the
        answer under way, since the request itself cannot be cut short)."""
        try:
            self.library.enter(book_id)
        except BookNotFound:
            self._finish(job_id, "failed", "no_book")
            return
        except BookDeleting:
            self._finish(job_id, "cancelled")
            return
        try:
            self._job(job_id, book_id)
        finally:
            self.library.leave(book_id)

    def _job(self, job_id: int, book_id: str) -> None:
        def cancelled() -> bool:
            if self._stop.is_set():
                return True
            try:
                return self.queue.state_of(job_id) != "running"
            except Exception:  # noqa: BLE001 - cannot tell now: keep going
                return False

        def wait(seconds: float) -> bool:
            """Sleep in short slices so that a cancel is seen within a second."""
            end = time.monotonic() + seconds
            while (left := end - time.monotonic()) > 0:
                if self._stop.wait(min(left, 1.0)) or cancelled():
                    return True
            return cancelled()

        try:
            folder = self.library.folder(book_id)
            if cancelled():
                result = "stopped"
            else:
                # Read once: a change in the control panel applies to the next start.
                model = attribution.book_model(folder, providers.read_choice(self.queue.path.parent), strict=True)
                result = attribution.run_book(folder, self.client_factory(model), cancelled, wait, model)
        except BookNotFound:
            self._finish(job_id, "failed", "no_book")
            return
        except attribution.AttributionError as exc:
            log.warning("attribution: book %s stopped: %s", book_id, exc.code)
            self._finish(job_id, "failed", exc.code)
            return
        except Exception:  # noqa: BLE001 - keep the worker alive; the key is never in these
            log.exception("attribution: book %s failed", book_id)
            self._finish(job_id, "failed", "internal")
            return
        if result == "done":
            self._finish(job_id, "done")
        elif not self._stop.is_set():
            self._finish(job_id, "cancelled")
        # Stopped by a server shutdown: the job stays running and is queued again at start.
