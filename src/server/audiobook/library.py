"""Books on disk: `<root>/<book-id>/` with source.txt, chapters.json and state.json,
position.json once a client has reported where the user is in the book (two places: where
the user reads and where the user listens, see Library.set_places), and bookmarks.json
once the user has set a bookmark.

A deleted book is moved whole to `<root>/_trash/<book-id>/` (see Library.delete), with
deleted.json saying when and under which title; it can be restored from there or removed
for good.

Book ids are generated here (12 lowercase hex digits) and every id that arrives from
a client is checked against BOOK_ID_RE before it touches a path. Nothing the client
sends is ever used as a file name.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import secrets
import shutil
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .chapters import Chapter, chapters_from_heads, split_chapters
from .textio import MAX_CHAPTERS, MAX_PARAGRAPHS, TextError, paragraphs, split_long

BOOK_ID_RE = re.compile(r"\A[0-9a-f]{12}\Z")
SCHEMA_VERSION = 1
PLACES_SCHEMA_VERSION = 2  # position.json with both places
BOOKMARKS_SCHEMA_VERSION = 2  # bookmarks.json with `evicted_before`
STAGING_PREFIX = ".staging-"
STALE_STAGING = timedelta(hours=1)
POSITION_FILE = "position.json"
POSITION_KEYS = ("chapter", "paragraph", "offset", "seconds", "updated")
# The two places per book: what the reader shows (the render order follows it) and what
# the voice reads. Each is a position of its own, and each keeps its newest write.
PLACES = ("reading", "listening")
# A client clock this far ahead of the laptop's is wrong: its time is cut back, so one
# bad clock cannot keep every later position from winning.
MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000
MAX_UPDATED_MS = 2**53 - 1  # the largest integer a JavaScript client holds exactly
# Reads and compare-then-write of a position never interleave between requests.
_POSITION_LOCK = threading.Lock()
BOOKMARKS_FILE = "bookmarks.json"
BOOKMARK_KEYS = ("chapter", "paragraph", "created", "updated", "deleted")
# Bookmarks set per book.
MAX_BOOKMARKS = 2000
# Records of removed bookmarks kept per book, apart from the ones set (the oldest go
# first): a removal is forgotten only after this many newer ones, however many are set.
MAX_REMOVALS = 2000
_BOOKMARKS_LOCK = threading.Lock()
TRASH_DIR = "_trash"  # never a book id, so the book list and book routes never see it
TRASH_INFO = "deleted.json"
PURGE_PREFIX = ".purge-"  # a trash entry being removed for good
# How long a delete waits for the workers to leave the book. A cast detection request
# holds the book until the language model answers (usually under a minute); a GPU step is shorter.
DELETE_WAIT = 90.0


class BookNotFound(LookupError):
    pass


class TooManyBookmarks(ValueError):
    pass


class BookDeleting(RuntimeError):
    """The book is being deleted: no new work on it starts."""


class BookBusy(RuntimeError):
    """The book cannot be moved now: work on it did not stop in time, or a file in it
    stayed in use. The book stays where it was, but its jobs were already cancelled and
    are not queued again: the user starts them again (the app says so)."""


class BookExists(RuntimeError):
    """A live book already has this id (restoring from the trash)."""


def _is_link(path: Path) -> bool:
    """A symbolic link or (Windows) a junction: never followed out of the library."""
    return path.is_symlink() or path.is_junction()


def _tree_size(folder: Path) -> int:
    """Bytes in the files under `folder`, links neither followed nor counted."""
    total = 0
    for top, dirs, files in os.walk(folder, followlinks=False):
        dirs[:] = [d for d in dirs if not _is_link(Path(top, d))]
        for name in files:
            try:
                st = os.lstat(os.path.join(top, name))
            except OSError:
                continue
            if not os.path.islink(os.path.join(top, name)):
                total += st.st_size
    return total


def _remove_tree(path: Path) -> bool:
    """Remove a folder that is no longer a book (renamed out of the trash first). rmtree
    never follows links or junctions inside; a file that stays in use leaves the folder
    for the next sweep."""
    for attempt in range(4):
        try:
            shutil.rmtree(path)
            return True
        except FileNotFoundError:
            return True
        except OSError:
            time.sleep(0.1 * (attempt + 1))
    return False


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


def _read_places(folder: Path) -> dict[str, dict | None]:
    """The stored places, each None if there is none or it is damaged. A file that is
    only busy (Windows: being replaced, or scanned) is read again, and an error that
    stays is raised: "cannot read" must never pass for "nothing stored", or an older
    position could replace a newer one.
    A file written before there were two places holds one position: it is both."""
    path = folder / POSITION_FILE
    try:
        data = json.loads(_retry_on_lock(path.read_text, "utf-8"))
    except (FileNotFoundError, ValueError):  # ValueError: not UTF-8, or not JSON
        return {place: None for place in PLACES}
    if isinstance(data, dict) and any(place in data for place in PLACES):
        return {place: _valid_position(data.get(place)) for place in PLACES}
    one = _valid_position(data)
    return {place: one for place in PLACES}


def _one_place(places: dict[str, dict | None]) -> dict | None:
    """The one position of a client that knows only one (the older apps and the web UI):
    the newer of the two places, as when there was one place and the last write won. On a
    tie, the listening place, which carries the time in the audio."""
    reading, listening = places["reading"], places["listening"]
    if reading is None or listening is None:
        return listening or reading
    return reading if reading["updated"] > listening["updated"] else listening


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


def _read_bookmarks(folder: Path) -> tuple[dict[tuple[int, int], dict], int]:
    """The stored bookmarks by (chapter, paragraph), removed ones included, and the
    newest `updated` of the removals ever dropped (0 if none); nothing if there
    is no file or it is damaged. As for the position, a file that stays unreadable is an
    error: it must not pass for "no bookmarks" and be written over."""
    try:
        data = json.loads(_retry_on_lock((folder / BOOKMARKS_FILE).read_text, "utf-8"))
    except (FileNotFoundError, ValueError):
        return {}, 0
    if not isinstance(data, dict):
        return {}, 0
    entries = data.get("bookmarks")
    marks = (_valid_bookmark(entry) for entry in (entries if isinstance(entries, list) else []))
    evicted = data.get("evicted_before")  # missing in a file written before version 2
    if type(evicted) is not int or not 0 <= evicted <= MAX_UPDATED_MS:
        evicted = 0
    return {(m["chapter"], m["paragraph"]): m for m in marks if m is not None}, evicted


def _live_bookmarks(stored: dict[tuple[int, int], dict]) -> list[dict]:
    """The bookmarks a client shows, in reading order."""
    return [{k: m[k] for k in ("chapter", "paragraph", "created", "updated")}
            for _, m in sorted(stored.items()) if not m["deleted"]]


def _dump(data: dict) -> str:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def _write_json(path: Path, data: dict) -> None:
    """Replace a JSON file in an existing book folder (write to a .tmp of its own, then
    rename): the server and the tray, or two requests, may write the same file at once."""
    tmp = path.with_name(f"{path.name}.{secrets.token_hex(4)}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(_dump(data))
            f.flush()
            os.fsync(f.fileno())  # a power cut must not leave an empty file behind
        _retry_on_lock(os.replace, tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        raise


class Library:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        # Who is working in which book folder (request handlers that write, and the two
        # workers while they run a job), and which books are being deleted. One condition
        # guards both, so "nobody is in it" and "nobody may enter" are decided together.
        self._cond = threading.Condition()
        self._holds: dict[str, int] = {}
        self._deleting: set[str] = set()
        # Every rename into, out of or inside the trash, and the choice of a new book id.
        self._trash_lock = threading.Lock()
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

    def create(self, text: str, title: str, heads: list[tuple[int, str]] | None = None) -> str:
        """Store normalised `text` as a new book and return its id. `heads`: the chapter
        starts the file itself gave (importers.Imported), else they are found in the text.

        Raises TextError if the text has more paragraphs or chapters than any real book.
        """
        paras = paragraphs(text)
        if len(paras) > MAX_PARAGRAPHS:
            raise TextError("too_many_lines", "the file has too many paragraphs")
        pieces, first = split_long(paras)
        if len(pieces) != len(paras):
            paras, text = pieces, "\n".join(pieces) + "\n"
            heads = [(first[i], title) for i, title in heads] if heads else heads
            if len(paras) > MAX_PARAGRAPHS:
                raise TextError("too_many_lines", "the file has too many paragraphs")
        chapters = chapters_from_heads(paras, heads) if heads else []
        if not any(c.kind == "chapter" for c in chapters):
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
            # Under the trash lock: an id in the trash is taken too (it can be restored).
            with self._trash_lock:
                for _ in range(8):
                    book_id = secrets.token_hex(6)
                    target = self.root / book_id
                    if target.exists() or (self.root / TRASH_DIR / book_id).exists():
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

    def places(self, book_id: str) -> dict[str, dict | None]:
        """Where the user reads and where the user listens (each last reported by any
        client), as {"reading": ..., "listening": ...}; None for a place never reported."""
        folder = self.folder(book_id)
        with _POSITION_LOCK:
            return _read_places(folder)

    def position(self, book_id: str) -> dict | None:
        """The one position of a client that knows only one (see _one_place), or None."""
        return _one_place(self.places(book_id))

    def set_places(self, book_id: str, changes: dict[str, dict],
                   now_ms: int | None = None) -> dict[str, dict | None]:
        """Keep each place in `changes` ("reading", "listening") that is newer than the
        stored one, each by its own `updated` (the client's clock, ms): the newer write
        wins per place, so a reading move and a listening move made at once on two
        devices both stay. Returns both places as stored afterwards."""
        folder = self.folder(book_id)
        with _POSITION_LOCK:
            # The clock is read inside the lock: a request that waited for it must not
            # judge what an earlier one stored by an older "now".
            now_ms = int(time.time() * 1000) if now_ms is None else now_ms
            latest = now_ms + MAX_CLOCK_AHEAD_MS
            places = _read_places(folder)
            changed = False
            for place in PLACES:
                if place not in changes:
                    continue
                new = {k: changes[place].get(k) for k in POSITION_KEYS}
                new["updated"] = min(new["updated"], latest)
                old = places[place]
                # A stored time beyond `latest` cannot be right by this clock (the
                # laptop's clock was set back): it yields, or it would refuse every move
                # until then.
                if old is not None and new["updated"] <= old["updated"] <= latest:
                    continue
                places[place] = new
                changed = True
            if changed:
                # The one position at the top too: a laptop rolled back to a version that
                # knew one place reads that, and the rest is ignored there.
                one = _one_place(places) or {}
                _write_json(folder / POSITION_FILE,
                            {"version": PLACES_SCHEMA_VERSION, **one, **places})
            return places

    def set_position(self, book_id: str, position: dict, now_ms: int | None = None) -> dict:
        """A position from a client that knows one place (see _one_place). With a time in
        the audio it was listening, and its reader showed the same place: both places.
        Without one it was reading: the reading place only, so the voice is not moved by
        an older app's reader. Returns the one position stored afterwards."""
        changes = {"reading": position}
        if position.get("seconds") is not None:
            changes["listening"] = position
        return _one_place(self.set_places(book_id, changes, now_ms))

    def bookmarks(self, book_id: str) -> list[dict]:
        """The book's bookmarks, in reading order. One per paragraph: (chapter,
        paragraph) names it."""
        folder = self.folder(book_id)
        with _BOOKMARKS_LOCK:
            return _live_bookmarks(_read_bookmarks(folder)[0])

    def merge_bookmarks(self, book_id: str, changes: list[dict],
                        now_ms: int | None = None) -> list[dict]:
        """Take in bookmarks set or removed (`deleted`) on a client, and return the
        book's bookmarks afterwards. For each paragraph the change made last wins, by
        the client's `updated` time in ms, as for the position. A removal stays on record,
        so that an older "set" from another device, arriving later, does not bring the
        bookmark back. Removals beyond MAX_REMOVALS leave their newest time behind
        (`evicted_before`), and a change no newer than that, for a paragraph with no
        record, is taken for an older one that lost to such a removal."""
        folder = self.folder(book_id)
        with _BOOKMARKS_LOCK:
            now_ms = int(time.time() * 1000) if now_ms is None else now_ms
            latest = now_ms + MAX_CLOCK_AHEAD_MS  # see set_position
            stored, evicted = _read_bookmarks(folder)
            changed = False
            for change in changes:
                new = {k: change[k] for k in BOOKMARK_KEYS}
                new["updated"] = min(new["updated"], latest)
                new["created"] = min(new["created"], new["updated"])
                key = (new["chapter"], new["paragraph"])
                old = stored.get(key)
                if old is not None and new["updated"] <= old["updated"] <= latest:
                    continue
                # A watermark beyond `latest` yields, as a stored time does (see set_places).
                if old is None and new["updated"] <= evicted <= latest:
                    continue
                stored[key] = new
                changed = True
            if changed:
                live = sum(1 for m in stored.values() if not m["deleted"])
                if live > MAX_BOOKMARKS:
                    raise TooManyBookmarks(book_id)
                removed = sorted((m for m in stored.values() if m["deleted"]),
                                 key=lambda m: m["updated"], reverse=True)
                for m in removed[MAX_REMOVALS:]:
                    del stored[(m["chapter"], m["paragraph"])]
                    evicted = max(evicted, m["updated"])
                _write_json(folder / BOOKMARKS_FILE, {
                    "version": BOOKMARKS_SCHEMA_VERSION, "evicted_before": evicted,
                    "bookmarks": [m for _, m in sorted(stored.items())]})
            return _live_bookmarks(stored)

    # --- working in a book, and deleting it ----------------------------------------------

    def enter(self, book_id: str) -> Path:
        """Register work in the book's folder (call leave() after). Refused with
        BookDeleting while the book is being deleted, BookNotFound once it is gone."""
        folder = self._book_dir(book_id)
        with self._cond:
            if book_id in self._deleting:
                raise BookDeleting(book_id)
            if not folder.is_dir():
                raise BookNotFound(book_id)
            self._holds[book_id] = self._holds.get(book_id, 0) + 1
        return folder

    def leave(self, book_id: str) -> None:
        with self._cond:
            n = self._holds.get(book_id, 0) - 1
            if n > 0:
                self._holds[book_id] = n
            else:
                self._holds.pop(book_id, None)
            self._cond.notify_all()

    @contextmanager
    def hold(self, book_id: str) -> Iterator[Path]:
        folder = self.enter(book_id)
        try:
            yield folder
        finally:
            self.leave(book_id)

    def deleting(self, book_id: str) -> bool:
        with self._cond:
            return book_id in self._deleting

    def delete(self, book_id: str, cancel: Callable[[], object], title: str | None = None,
               wait: float = DELETE_WAIT) -> dict:
        """Move a book into the trash, never while anything writes into its folder.

        The order, and why it is safe:
        1. Mark the book as being deleted. From here enter() refuses it, so no request
           handler starts writing into it or queues a job for it (they enter first), and a
           worker that claims one of its jobs does not start it (workers enter before they
           run a job, and drop it when refused).
        2. cancel(): the caller cancels the book's queued and running jobs. A running
           job sees the cancel at its next check and returns.
        3. Wait until no one is in the folder. Workers hold the book for the whole of a
           job, from before their first read to after their last write, so this waits
           for the step under way (a GPU call, a language model's answer) to end. A worker that
           claimed a job before step 2 but enters after step 1 is refused and stops.
           Then cancel() once more: a request that entered before step 1 may have queued
           a job after step 2 (a render approval queues the remaining chapters at its
           end). Every holder has left and no one can enter, so nothing is queued for
           the book after this second cancel, and no worker can claim a job of it later.
        4. One rename of the whole folder into the trash, on the same volume (retried
           while Windows reports a file in it as open): the book is either live or in the
           trash, never half moved. A worker that enters after this finds no folder.
        If step 3 or 4 does not succeed in time, BookBusy is raised and the book is left
        where it was; the mark comes off either way. Its jobs stay cancelled (the user
        starts them again).
        """
        folder = self._book_dir(book_id)
        with self._cond:
            if book_id in self._deleting:
                raise BookBusy(book_id)
            if not folder.is_dir():
                raise BookNotFound(book_id)
            self._deleting.add(book_id)
        try:
            try:
                cancel()
            except Exception as exc:  # noqa: BLE001 - e.g. the queue database is locked
                raise BookBusy(book_id) from exc
            with self._cond:
                if not self._cond.wait_for(lambda: not self._holds.get(book_id), timeout=wait):
                    raise BookBusy(book_id)
            try:
                cancel()  # what a request that has just left queued (step 3)
            except Exception as exc:  # noqa: BLE001
                raise BookBusy(book_id) from exc
            if not title:
                try:
                    title = str(json.loads((folder / "state.json").read_text("utf-8"))["title"])
                except (OSError, ValueError, KeyError, TypeError):
                    title = ""
            info = {"version": SCHEMA_VERSION, "id": book_id, "title": title, "deleted": _now()}
            with self._trash_lock:
                trash = self._trash_root(create=True)
                target = trash / book_id
                if target.exists() or _is_link(target):
                    raise BookBusy(book_id)  # cannot happen: ids in the trash are not reused
                try:
                    _retry_on_lock(os.rename, folder, target)
                except PermissionError as exc:
                    raise BookBusy(book_id) from exc
                try:
                    _write_json(target / TRASH_INFO, info)
                except OSError:
                    pass  # the trash list falls back to state.json and the folder's time
            return {k: info[k] for k in ("id", "title", "deleted")}
        finally:
            with self._cond:
                self._deleting.discard(book_id)
                self._cond.notify_all()

    # --- the trash -------------------------------------------------------------------------

    def _trash_root(self, create: bool = False) -> Path:
        trash = self.root / TRASH_DIR
        if create and not _is_link(trash):
            trash.mkdir(exist_ok=True)
        if _is_link(trash):
            raise OSError("the trash folder is a link")
        return trash

    def _trash_entry(self, book_id: str) -> Path | None:
        """A trashed book's folder, if it is a real folder inside the trash."""
        if not isinstance(book_id, str) or not BOOK_ID_RE.fullmatch(book_id):
            return None
        entry = self._trash_root() / book_id
        return entry if entry.is_dir() and not _is_link(entry) else None

    def _sweep_purged(self, trash: Path) -> None:
        """Finish removals cut short. Runs without the trash lock: a .purge- folder is
        never listed, restored or reused, so nothing else waits for it."""
        for entry in trash.iterdir():
            if entry.name.startswith(PURGE_PREFIX) and entry.is_dir() and not _is_link(entry):
                _remove_tree(entry)

    def trash(self) -> list[dict]:
        """The deleted books, newest first: id, title, when deleted, size in bytes.

        Only the listing takes the trash lock: sweeping leftover removals and walking each
        book for its size can take long (gigabytes of audio), and uploads, deletes and
        restores wait for that lock. An entry restored or removed meanwhile is left out,
        and one deleted meanwhile shows at the next listing."""
        out = []
        with self._trash_lock:
            trash = self._trash_root()
            if not trash.is_dir():
                return []
            entries = [e for e in trash.iterdir()
                       if BOOK_ID_RE.fullmatch(e.name) and not _is_link(e) and e.is_dir()]
        self._sweep_purged(trash)
        for entry in entries:
            if not entry.is_dir() or _is_link(entry):
                continue  # restored or removed meanwhile
            info = _small_json(entry / TRASH_INFO)
            title = info.get("title") if isinstance(info.get("title"), str) else ""
            if not title:
                state = _small_json(entry / "state.json")
                title = state.get("title") if isinstance(state.get("title"), str) else ""
            deleted = info.get("deleted") if isinstance(info.get("deleted"), str) else None
            if deleted is None:
                try:
                    deleted = datetime.fromtimestamp(entry.stat().st_mtime, timezone.utc) \
                        .isoformat(timespec="seconds")
                except OSError:
                    deleted = None
            out.append({"id": entry.name, "title": title, "deleted": deleted,
                        "size": _tree_size(entry)})
        out.sort(key=lambda b: b["deleted"] or "", reverse=True)
        return out

    def restore(self, book_id: str) -> None:
        """Move a book back from the trash. BookExists if a live book has its id."""
        with self._trash_lock:
            source = self._trash_entry(book_id)
            if source is None:
                raise BookNotFound(book_id)
            target = self.root / book_id
            if target.exists() or _is_link(target):
                raise BookExists(book_id)
            try:
                _retry_on_lock(os.rename, source, target)
            except PermissionError as exc:
                raise BookBusy(book_id) from exc
            try:
                _retry_on_lock((target / TRASH_INFO).unlink, True)
            except OSError:
                pass  # left behind: harmless, and replaced if the book is deleted again

    def purge(self, book_id: str) -> None:
        """Remove one book from the trash for good."""
        with self._trash_lock:
            source = self._trash_entry(book_id)
            if source is None:
                raise BookNotFound(book_id)
            doomed = self._doom(source)
        _remove_tree(doomed)

    def empty_trash(self, only: set[str] | None = None) -> tuple[list[str], list[str]]:
        """Remove every book in the trash for good, or only those of `only` that are in
        it. Returns the ids removed and the ids left in the trash because a file in them
        stayed in use: one busy book does not stop the others, and those already removed
        are reported either way."""
        removed, left, doomed = [], [], []
        with self._trash_lock:
            trash = self._trash_root()
            if not trash.is_dir():
                return [], []
            for entry in trash.iterdir():
                if only is not None and entry.name not in only:
                    continue
                if BOOK_ID_RE.fullmatch(entry.name) and entry.is_dir() and not _is_link(entry):
                    try:
                        doomed.append(self._doom(entry))
                    except BookBusy:
                        left.append(entry.name)
                        continue
                    removed.append(entry.name)
        for path in doomed:
            _remove_tree(path)
        self._sweep_purged(trash)
        return removed, left

    def _doom(self, entry: Path) -> Path:
        """Rename a trash entry out of the list first (one step), then remove it at
        leisure: a removal cut short never leaves a half book that looks restorable."""
        doomed = entry.with_name(f"{PURGE_PREFIX}{entry.name}-{secrets.token_hex(4)}")
        try:
            _retry_on_lock(os.rename, entry, doomed)
        except PermissionError as exc:
            raise BookBusy(entry.name) from exc
        return doomed


def _small_json(path: Path) -> dict:
    """A small JSON object from a file, or {} when missing, unreadable or not an object."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}
