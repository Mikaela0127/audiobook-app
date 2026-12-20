"""Books on disk: `<root>/<book-id>/` with source.txt, chapters.json and state.json,
position.json once a client has reported where the user is in the book, and
bookmarks.json once the user has set a bookmark.

Book ids are generated here (12 lowercase hex digits) and every id that arrives from
a client is checked against BOOK_ID_RE before it touches a path. Nothing the client
sends is ever used as a file name.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .chapters import Chapter, split_chapters
from .textio import MAX_CHAPTERS, MAX_PARAGRAPHS, TextError, paragraphs

BOOK_ID_RE = re.compile(r"\A[0-9a-f]{12}\Z")
SCHEMA_VERSION = 1
STAGING_PREFIX = ".staging-"
STALE_STAGING = timedelta(hours=1)
POSITION_FILE = "position.json"
POSITION_KEYS = ("chapter", "paragraph", "offset", "seconds", "updated")
# A client clock this far ahead of the laptop's is wrong: its time is cut back, so one
# bad clock cannot keep every later position from winning.
MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000
MAX_UPDATED_MS = 2**53 - 1  # the largest integer a JavaScript client holds exactly
# Reads and compare-then-write of a position never interleave between requests.
_POSITION_LOCK = threading.Lock()
BOOKMARKS_FILE = "bookmarks.json"
BOOKMARK_KEYS = ("chapter", "paragraph", "created", "updated", "deleted")
# Kept per book, the records of removed ones included (the oldest of those go first).
MAX_BOOKMARKS = 2000
_BOOKMARKS_LOCK = threading.Lock()


class BookNotFound(LookupError):
    pass


class TooManyBookmarks(ValueError):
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


def chapter_paragraphs(paras: list[str], chapter: dict) -> list[str]:
    """A chapter's paragraphs as the cast files and run keys number them: the heading
    line first when the chapter has one, then the body."""
    head = [paras[chapter["heading"]]] if chapter.get("heading") is not None else []
    return head + paras[chapter["start"]:chapter["end"]]


def _valid_position(data) -> dict | None:
    """A stored position with the expected shape, or None (missing or damaged file)."""
    if not isinstance(data, dict):
        return None
    # The same ranges as PositionIn in app.py: a damaged file must not hold a time no
    # client can ever beat, or a value the phone would refuse.
    limits = {"chapter": 999_999, "paragraph": MAX_PARAGRAPHS, "offset": 1_000_000,
              "updated": MAX_UPDATED_MS}
    if any(type(data.get(k)) is not int or not 0 <= data[k] <= top for k, top in limits.items()):
        return None
    seconds = data.get("seconds")
    if seconds is not None and (type(seconds) not in (int, float) or not 0 <= seconds <= 1_000_000):
        return None
    return {k: data.get(k) for k in POSITION_KEYS}


def _read_position(folder: Path) -> dict | None:
    """The stored position, or None if there is none or the file is damaged. A file that
    is only busy (Windows: being replaced, or scanned) is read again, and an error that
    stays is raised: "cannot read" must never pass for "nothing stored", or an older
    position could replace a newer one."""
    path = folder / POSITION_FILE
    try:
        return _valid_position(json.loads(_retry_on_lock(path.read_text, "utf-8")))
    except (FileNotFoundError, ValueError):  # ValueError: not UTF-8, or not JSON
        return None


def _valid_bookmark(data) -> dict | None:
    if not isinstance(data, dict):
        return None
    limits = {"chapter": 999_999, "paragraph": MAX_PARAGRAPHS, "created": MAX_UPDATED_MS,
              "updated": MAX_UPDATED_MS}
    if any(type(data.get(k)) is not int or not 0 <= data[k] <= top for k, top in limits.items()):
        return None
    if type(data.get("deleted")) is not bool:
        return None
    return {k: data[k] for k in BOOKMARK_KEYS}


def _read_bookmarks(folder: Path) -> dict[tuple[int, int], dict]:
    """The stored bookmarks by (chapter, paragraph), removed ones included; nothing if
    there is no file or it is damaged. As for the position, a file that stays unreadable
    is an error: it must not pass for "no bookmarks" and be written over."""
    try:
        data = json.loads(_retry_on_lock((folder / BOOKMARKS_FILE).read_text, "utf-8"))
    except (FileNotFoundError, ValueError):
        return {}
    entries = data.get("bookmarks") if isinstance(data, dict) else None
    marks = (_valid_bookmark(entry) for entry in (entries if isinstance(entries, list) else []))
    return {(m["chapter"], m["paragraph"]): m for m in marks if m is not None}


def _live_bookmarks(stored: dict[tuple[int, int], dict]) -> list[dict]:
    """The bookmarks a client shows, in reading order."""
    return [{k: m[k] for k in ("chapter", "paragraph", "created", "updated")}
            for _, m in sorted(stored.items()) if not m["deleted"]]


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

    def text(self, book_id: str, have: str | None = None) -> dict:
        """The whole book for reading on the phone: every chapter's paragraphs, numbered
        as in the cast files (see chapter_paragraphs), and a version that changes when
        the text or its split into chapters does. With `have` equal to the current
        version only {"version", "unchanged": True} comes back."""
        folder = self.folder(book_id)
        try:
            source = (folder / "source.txt").read_bytes()
            split = (folder / "chapters.json").read_bytes()
            version = hashlib.sha256(split + b"\0" + source).hexdigest()[:16]
            if have == version:
                return {"version": version, "unchanged": True}
            paras = paragraphs(source.decode("utf-8"))
            chapters = [
                {"index": c["index"], "heading": c.get("heading") is not None,
                 "paragraphs": chapter_paragraphs(paras, c)}
                for c in json.loads(split)["chapters"]
            ]
        except (OSError, ValueError, LookupError, TypeError) as exc:
            # LookupError: a chapters.json that points outside the text, too.
            raise BookNotFound(book_id) from exc  # damaged folder
        return {"version": version, "chapters": chapters}

    def position(self, book_id: str) -> dict | None:
        """Where the user is in the book (last reported by any client), or None."""
        folder = self.folder(book_id)
        with _POSITION_LOCK:
            return _read_position(folder)

    def set_position(self, book_id: str, position: dict, now_ms: int | None = None) -> dict:
        """Keep `position` if it is newer than the stored one (last write wins, by the
        client's `updated` time in ms). Returns the position that is stored afterwards."""
        folder = self.folder(book_id)
        new = {k: position.get(k) for k in POSITION_KEYS}
        with _POSITION_LOCK:
            # The clock is read inside the lock: a request that waited for it must not
            # judge what an earlier one stored by an older "now".
            now_ms = int(time.time() * 1000) if now_ms is None else now_ms
            latest = now_ms + MAX_CLOCK_AHEAD_MS
            new["updated"] = min(new["updated"], latest)
            old = _read_position(folder)
            # A stored time beyond `latest` cannot be right by this clock (the laptop's
            # clock was set back): it yields, or it would refuse every move until then.
            if old is not None and new["updated"] <= old["updated"] <= latest:
                return old
            _write_json(folder / POSITION_FILE, {"version": SCHEMA_VERSION, **new})
            return new

    def bookmarks(self, book_id: str) -> list[dict]:
        """The book's bookmarks, in reading order. One per paragraph: (chapter,
        paragraph) names it."""
        folder = self.folder(book_id)
        with _BOOKMARKS_LOCK:
            return _live_bookmarks(_read_bookmarks(folder))

    def merge_bookmarks(self, book_id: str, changes: list[dict],
                        now_ms: int | None = None) -> list[dict]:
        """Take in bookmarks set or removed (`deleted`) on a client, and return the
        book's bookmarks afterwards. For each paragraph the change made last wins, by
        the client's `updated` time in ms, as for the position. A removal stays on record,
        so that an older "set" from another device, arriving later, does not bring the
        bookmark back."""
        folder = self.folder(book_id)
        with _BOOKMARKS_LOCK:
            now_ms = int(time.time() * 1000) if now_ms is None else now_ms
            latest = now_ms + MAX_CLOCK_AHEAD_MS  # see set_position
            stored = _read_bookmarks(folder)
            changed = False
            for change in changes:
                new = {k: change[k] for k in BOOKMARK_KEYS}
                new["updated"] = min(new["updated"], latest)
                new["created"] = min(new["created"], new["updated"])
                key = (new["chapter"], new["paragraph"])
                old = stored.get(key)
                if old is not None and new["updated"] <= old["updated"] <= latest:
                    continue
                stored[key] = new
                changed = True
            if changed:
                live = sum(1 for m in stored.values() if not m["deleted"])
                if live > MAX_BOOKMARKS:
                    raise TooManyBookmarks(book_id)
                removed = sorted((m for m in stored.values() if m["deleted"]),
                                 key=lambda m: m["updated"], reverse=True)
                for m in removed[MAX_BOOKMARKS - live:]:
                    del stored[(m["chapter"], m["paragraph"])]
                _write_json(folder / BOOKMARKS_FILE, {
                    "version": SCHEMA_VERSION,
                    "bookmarks": [m for _, m in sorted(stored.items())]})
            return _live_bookmarks(stored)
