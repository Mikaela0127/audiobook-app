"""The job queue (SQLite): the pause switch, GPU jobs (M3) and attribution jobs (M2).

Pause stops new GPU jobs from starting; a running job finishes its current segment.
Attribution jobs (kind "attribute") use the network, not the GPU: pause does not hold
them, and they are left out of the GPU counts shown next to the pause button.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path

JOB_STATES = ("queued", "running", "done", "failed", "cancelled")
ACTIVE = ("queued", "running")
NOT_GPU = ("attribute",)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    book_id TEXT,
    priority INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    payload TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    updated TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX IF NOT EXISTS jobs_pick ON jobs (state, priority DESC, id);
"""


class JobQueue:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db, db:
            db.executescript(_SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self.path, timeout=10)

    def is_paused(self) -> bool:
        with closing(self._connect()) as db:
            row = db.execute("SELECT value FROM meta WHERE key = 'paused'").fetchone()
        return row is not None and row[0] == "1"

    def set_paused(self, paused: bool) -> None:
        with closing(self._connect()) as db, db:
            db.execute(
                "INSERT INTO meta (key, value) VALUES ('paused', ?) "
                "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                ("1" if paused else "0",),
            )

    def counts(self) -> dict[str, int]:
        """GPU jobs by state."""
        marks = ",".join("?" * len(NOT_GPU))
        with closing(self._connect()) as db:
            rows = db.execute(
                f"SELECT state, COUNT(*) FROM jobs WHERE kind NOT IN ({marks}) GROUP BY state",
                NOT_GPU,
            ).fetchall()
        result = {state: 0 for state in JOB_STATES}
        result.update({state: n for state, n in rows})
        return result

    def status(self) -> dict:
        return {"paused": self.is_paused(), "jobs": self.counts()}

    # --- jobs ---------------------------------------------------------------------

    def enqueue(self, kind: str, book_id: str) -> int:
        """Queue a job unless the book already has one of this kind queued or running;
        either way return that job's id."""
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT id FROM jobs WHERE kind = ? AND book_id = ? AND state IN (?, ?)",
                (kind, book_id, *ACTIVE),
            ).fetchone()
            if row:
                return row[0]
            return db.execute(
                "INSERT INTO jobs (kind, book_id) VALUES (?, ?)", (kind, book_id)
            ).lastrowid

    def claim(self, kind: str) -> tuple[int, str] | None:
        """Move the next queued job of this kind to running; (job id, book id)."""
        job = self.claim_any((kind,))
        return (job[0], job[2]) if job else None

    def claim_any(self, kinds: tuple[str, ...]) -> tuple[int, str, str] | None:
        """The next queued job of any of these kinds, highest priority first, moved to
        running; (job id, kind, book id)."""
        marks = ",".join("?" * len(kinds))
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                f"SELECT id, kind, book_id FROM jobs WHERE kind IN ({marks}) "
                "AND state = 'queued' ORDER BY priority DESC, id LIMIT 1",
                kinds,
            ).fetchone()
            if row is None:
                return None
            db.execute(
                "UPDATE jobs SET state = 'running', error = NULL, "
                "updated = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?",
                (row[0],),
            )
            return row[0], row[1], row[2]

    def state_of(self, job_id: int) -> str | None:
        with closing(self._connect()) as db:
            row = db.execute("SELECT state FROM jobs WHERE id = ?", (job_id,)).fetchone()
        return row[0] if row else None

    def finish(self, job_id: int, state: str, error: str | None = None) -> None:
        """Set the end state of a running job (a job cancelled meanwhile stays cancelled)."""
        if state not in ("done", "failed", "cancelled"):
            raise ValueError(state)
        with closing(self._connect()) as db, db:
            db.execute(
                "UPDATE jobs SET state = ?, error = ?, "
                "updated = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') "
                "WHERE id = ? AND state = 'running'",
                (state, error, job_id),
            )

    def cancel(self, kind: str, book_id: str) -> bool:
        """Cancel the book's queued or running job of this kind. A running job sees it
        at its next check and stops there."""
        with closing(self._connect()) as db, db:
            n = db.execute(
                "UPDATE jobs SET state = 'cancelled', "
                "updated = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') "
                "WHERE kind = ? AND book_id = ? AND state IN (?, ?)",
                (kind, book_id, *ACTIVE),
            ).rowcount
        return n > 0

    def requeue_running(self, kind: str) -> int:
        """At startup: jobs left running by a stopped server go back to the queue."""
        with closing(self._connect()) as db, db:
            return db.execute(
                "UPDATE jobs SET state = 'queued', "
                "updated = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') "
                "WHERE kind = ? AND state = 'running'",
                (kind,),
            ).rowcount

    def latest(self, kind: str, book_id: str) -> dict | None:
        with closing(self._connect()) as db:
            row = db.execute(
                "SELECT id, state, error FROM jobs WHERE kind = ? AND book_id = ? "
                "ORDER BY id DESC LIMIT 1",
                (kind, book_id),
            ).fetchone()
        return {"id": row[0], "state": row[1], "error": row[2]} if row else None

    def add(self, kind: str, book_id: str, payload: dict, priority: int = 0) -> int:
        """Queue a job with a payload (no check for an existing one)."""
        with closing(self._connect()) as db, db:
            return db.execute(
                "INSERT INTO jobs (kind, book_id, priority, payload) VALUES (?, ?, ?, ?)",
                (kind, book_id, priority, json.dumps(payload, ensure_ascii=False)),
            ).lastrowid

    def payload(self, job_id: int) -> dict:
        with closing(self._connect()) as db:
            row = db.execute("SELECT payload FROM jobs WHERE id = ?", (job_id,)).fetchone()
        return _payload(row[0] if row else None)

    def requeue(self, job_id: int) -> None:
        """A running job goes back to the queue (paused part-way)."""
        with closing(self._connect()) as db, db:
            db.execute(
                "UPDATE jobs SET state = 'queued', "
                "updated = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') "
                "WHERE id = ? AND state = 'running'",
                (job_id,),
            )

    def active(self, kind: str, book_id: str) -> list[dict]:
        """Queued and running jobs of a kind for a book, oldest first."""
        with closing(self._connect()) as db:
            rows = db.execute(
                "SELECT id, state, payload FROM jobs WHERE kind = ? AND book_id = ? "
                "AND state IN (?, ?) ORDER BY id",
                (kind, book_id, *ACTIVE),
            ).fetchall()
        return [{"id": job_id, "state": state, "payload": _payload(raw)}
                for job_id, state, raw in rows]

    def cancel_all(self, kind: str, book_id: str) -> int:
        with closing(self._connect()) as db, db:
            return db.execute(
                "UPDATE jobs SET state = 'cancelled', "
                "updated = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') "
                "WHERE kind = ? AND book_id = ? AND state IN (?, ?)",
                (kind, book_id, *ACTIVE),
            ).rowcount


def _payload(raw) -> dict:
    """A job's payload as a dict; anything else (NULL, damaged, a list) is {}."""
    if not isinstance(raw, str) or not raw:
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}
