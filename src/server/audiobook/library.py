"""Books on disk: `<root>/<book-id>/` with source.txt, chapters.json and state.json.

Book ids are generated here (12 lowercase hex digits) and every id that arrives from
a client is checked against BOOK_ID_RE before it touches a path. Nothing the client
sends is ever used as a file name.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .chapters import Chapter, split_chapters
from .textio import MAX_CHAPTERS, MAX_PARAGRAPHS, TextError, paragraphs

BOOK_ID_RE = re.compile(r"\A[0-9a-f]{12}\Z")
SCHEMA_VERSION = 1
STAGING_PREFIX = ".staging-"
STALE_STAGING = timedelta(hours=1)


class BookNotFound(LookupError):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _retry_on_lock(op, *args, attempts: int = 8):
    """Run a rename, retrying while Windows reports the file as in use.

    Defender and the search indexer briefly hold handles on new files, and Windows
    refuses to rename a folder while any file inside it is open.
    """
    delay = 0.05
    for attempt in range(attempts):
        try:
            return op(*args)
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(delay)
            delay = min(delay * 2, 1.0)


def _dump(data: dict) -> str:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def _write_json(path: Path, data: dict) -> None:
    """Replace a JSON file in an existing book folder (write to .tmp, then rename)."""
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(_dump(data))
        f.flush()
        os.fsync(f.fileno())  # a power cut must not leave an empty file behind
    _retry_on_lock(os.replace, tmp, path)


class Library:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self._sweep_staging()

    def _sweep_staging(self) -> None:
        """Remove staging folders left by an upload that was cut off (server killed)."""
        cutoff = time.time() - STALE_STAGING.total_seconds()
        for entry in self.root.iterdir():
            if entry.name.startswith(STAGING_PREFIX) and entry.is_dir():
                try:
                    if entry.stat().st_mtime < cutoff:
                        shutil.rmtree(entry, ignore_errors=True)
                except OSError:
                    continue

    def _book_dir(self, book_id: str) -> Path:
        if not isinstance(book_id, str) or not BOOK_ID_RE.fullmatch(book_id):
            raise BookNotFound(book_id)
        return self.root / book_id

    def create(self, text: str, title: str) -> str:
        """Store normalised `text` as a new book and return its id.

        Raises TextError if the text has more paragraphs or chapters than any real book.
        """
        paras = paragraphs(text)
        if len(paras) > MAX_PARAGRAPHS:
            raise TextError("too_many_lines", "the file has too many paragraphs")
        chapters = split_chapters(paras)
        if len(chapters) > MAX_CHAPTERS:
            raise TextError("too_many_chapters", "the file has too many chapter headings")
        if not title:
            title = "Untitled"
        self._sweep_staging()
        staging = self.root / f"{STAGING_PREFIX}{secrets.token_hex(8)}"
        staging.mkdir()
        try:
            # Written in place: the folder rename below is what makes the book appear.
            (staging / "source.txt").write_text(text, encoding="utf-8", newline="\n")
            (staging / "chapters.json").write_text(_dump(
                {
                    "version": SCHEMA_VERSION,
                    "paragraphs": len(paras),
                    "split": "headings" if any(c.kind == "chapter" for c in chapters) else "none",
                    "chapters": [c.to_json() for c in chapters],
                }), encoding="utf-8")
            (staging / "state.json").write_text(_dump(
                {
                    "version": SCHEMA_VERSION,
                    "title": title,
                    "created": _now(),
                    "stage": "uploaded",
                    "chapter1_approved": False,
                    "position": None,
                    "chapter_count": len(chapters),
                    "chars": sum(c.chars for c in chapters),
                }), encoding="utf-8")
            for _ in range(8):
                book_id = secrets.token_hex(6)
                target = self.root / book_id
                if target.exists():
                    continue
                try:
                    _retry_on_lock(os.rename, staging, target)
                except FileExistsError:
                    continue
                return book_id
            raise RuntimeError("could not allocate a book id")
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise

    def _summary(self, book_id: str, folder: Path) -> dict:
        """From state.json only: the list never parses chapters.json."""
        state = json.loads((folder / "state.json").read_text(encoding="utf-8"))
        return {
            "id": book_id,
            "title": str(state["title"]),
            "created": state.get("created"),
            "stage": state.get("stage", "uploaded"),
            "chapter_count": int(state.get("chapter_count", 0)),
            "chars": int(state.get("chars", 0)),
        }

    def list(self) -> list[dict]:
        books = []
        for entry in self.root.iterdir():
            if entry.is_dir() and BOOK_ID_RE.fullmatch(entry.name):
                try:
                    books.append(self._summary(entry.name, entry))
                except (OSError, ValueError, KeyError, TypeError):
                    continue  # damaged folder: skip it, do not fail the list
        books.sort(key=lambda b: b["created"] or "", reverse=True)
        return books

    def get(self, book_id: str) -> dict:
        folder = self._book_dir(book_id)
        if not folder.is_dir():
            raise BookNotFound(book_id)
        try:
            summary = self._summary(book_id, folder)
            chapters = json.loads((folder / "chapters.json").read_text(encoding="utf-8"))
            summary["split"] = chapters["split"]
            summary["chapters"] = [
                {k: c[k] for k in ("index", "title", "kind", "chars")}
                for c in chapters["chapters"]
            ]
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise BookNotFound(book_id) from exc  # damaged folder
        return summary

    def folder(self, book_id: str) -> Path:
        folder = self._book_dir(book_id)
        if not folder.is_dir():
            raise BookNotFound(book_id)
        return folder

    def chapters(self, book_id: str) -> list[Chapter]:
        folder = self._book_dir(book_id)
        if not folder.is_dir():
            raise BookNotFound(book_id)
        data = json.loads((folder / "chapters.json").read_text(encoding="utf-8"))
        return [Chapter(**c) for c in data["chapters"]]
