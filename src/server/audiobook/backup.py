"""Copies the finished chapters into a folder the user picks.

Meant for a folder that something else syncs: Google Drive for desktop, OneDrive, a NAS.
The tray process runs it, so it works while the server is stopped, and is the only writer
of its state file, `_server/backup.json`. It only reads the books.

- One folder per book, `<folder>/Audiobooks/<title> [<book id>]/<index> <chapter>.mp3`.
- A copy is written under a temporary name, read back and compared, then renamed into
  place. A re-rendered chapter replaces its own copy; nothing else is changed or deleted,
  so deleting a book in the app keeps its copies.
- The chosen folder is never created: a drive that is not there is an error to show and
  try again, not a new folder on the system disk.
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import json
import logging
import os
import re
import threading
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from . import render, shelf
from .library import BOOK_ID_RE, _retry_on_lock, _write_json

log = logging.getLogger(__name__)
STATE_FILE = "backup.json"
FOLDER_NAME = "Audiobooks"
POLL_SECONDS = 60.0
MAX_NAME = 60  # length of a title in a file or folder name
MIN_NAME = 10
MAX_PATH = 259  # Windows, in UTF-16 units, unless long paths are switched on
# /Audiobooks/ + " [<book id>]" + / + "00000 " + ".mp3.tmp"
FIXED_LENGTH = 12 + 15 + 1 + 6 + 8
DISK_FULL = (39, 112, 1295)  # Windows: disk full (two codes), quota exceeded
MAX_WAIT = 32  # times the poll time, between passes that keep failing
MAX_REFUSED = 3  # files that cannot be replaced (in use) before a pass gives up
INDEX_RE = re.compile(r"ch-(\d{5,})\.json")
RESERVED_RE = re.compile(r"(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)", re.I)


class BackupError(Exception):
    """`code`: what the panel shows ("folder_missing", "folder_full", ...)."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Item:
    """A finished chapter, and where its copy goes."""

    book: Path
    index: int
    signature: str
    folder: str
    file: str


def _length(text: str) -> int:
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def name_limit(folder: Path) -> int:
    """How long a title may be in a name under `folder`, so the whole path stays valid."""
    return min(MAX_NAME, (MAX_PATH - _length(str(folder)) - FIXED_LENGTH) // 2)


def safe_name(text: str, fallback: str, limit: int = MAX_NAME) -> str:
    """`text` as a part of a Windows file name."""
    text = unicodedata.normalize("NFC", text)
    text = "".join(" " if c in '<>:"/\\|?*' or c.isspace() else c for c in text
                   if c.isspace() or unicodedata.category(c)[0] != "C")
    text = re.sub(r" +", " ", text).strip(" .")
    if RESERVED_RE.match(text):
        text = "_" + text
    while _length(text) > limit:
        text = text[:-1]
    return text.strip(" .") or fallback


def _error_code(exc: OSError) -> str:
    if (exc.errno in (errno.ENOSPC, getattr(errno, "EDQUOT", errno.ENOSPC))
            or getattr(exc, "winerror", None) in DISK_FULL):
        return "folder_full"
    if isinstance(exc, PermissionError):
        return "folder_refused"
    return "folder_error"


class Backup:
    """`pick`: shows the folder dialog, starting at the given folder; None: cancelled."""

    def __init__(self, root: Path, pick: Callable[[str | None], str | None] | None = None,
                 poll: float = POLL_SECONDS):
        self.root = Path(root)
        self.state_path = self.root / "_server" / STATE_FILE
        self.pick = pick
        self.poll = poll
        self._lock = threading.Lock()  # the fields below
        self._state = self._load()
        self._generation = 0  # changes with the folder: a pass for the old one ends
        self._progress = {"running": False, "copied": None, "total": None, "error": None}
        self._choosing = False
        self._choose_error: str | None = None
        self._signatures: dict[Path, tuple[int, str | None]] = {}  # index file -> (mtime, signature)
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None

    # --- the user's choice ------------------------------------------------------------

    def _load(self) -> dict:
        empty = {"version": 1, "on": False, "folder": None, "books": {}}
        try:
            data = json.loads(self.state_path.read_text("utf-8"))
        except FileNotFoundError:
            return empty
        except (OSError, ValueError):
            log.error("backup: %s cannot be read; backup is off", STATE_FILE)
            return empty
        if (not isinstance(data, dict) or not isinstance(data.get("folder"), str)
                or not Path(data["folder"]).is_absolute() or not isinstance(data.get("books"), dict)):
            return empty
        books = {k: v for k, v in data["books"].items()
                 if isinstance(v, dict) and isinstance(v.get("chapters"), dict)}
        return {**empty, "on": data.get("on") is True, "folder": data["folder"], "books": books}

    def status(self) -> dict:
        with self._lock:
            return {"on": self._state["on"], "folder": self._state["folder"],
                    "choosing": self._choosing, "choose_error": self._choose_error,
                    **self._progress}

    def choose(self) -> bool:
        """Open the folder dialog and turn the backup on into what the user picks there.
        False when it is open already (or there is none on this system)."""
        with self._lock:
            if self._choosing or self.pick is None:
                return False
            self._choosing, self._choose_error = True, None
            current = self._state["folder"]
        threading.Thread(target=self._choose, args=(current,), name="backup-choose", daemon=True).start()
        return True

    def _choose(self, current: str | None) -> None:
        error = None
        try:
            folder = self.pick(current)
            if folder:
                with self._lock:
                    generation = self._generation  # picked now: a later "stop" still wins
                self.set_folder(folder, generation)
        except BackupError as exc:
            error = exc.code
        except Exception:  # noqa: BLE001 - shown in the panel
            log.exception("backup: choosing a folder failed")
            error = "folder_dialog"
        with self._lock:
            self._choosing, self._choose_error = False, error

    def turn_on(self) -> None:
        """On again, into the folder chosen before. Raises BackupError."""
        with self._lock:
            folder, generation = self._state["folder"], self._generation
        try:
            if folder is None:
                raise BackupError("folder_missing")
            self.set_folder(folder, generation)
        except BackupError as exc:
            with self._lock:
                self._choose_error = exc.code  # shown until the next choice, not one poll
            raise

    def set_folder(self, folder: str, generation: int | None = None) -> None:
        """Turn the backup on, into `folder`. Raises BackupError. With `generation`, only
        if nothing was changed since (looking at a network folder can take long)."""
        path = Path(folder)
        try:
            if not path.is_absolute() or not path.is_dir():
                raise BackupError("folder_missing")
            root = self.root.resolve()
            # Also the folder above books kept in one called "audiobooks" themselves:
            # Windows sees the same name.
            if any(p.resolve().is_relative_to(root) or _same(p.resolve(), root)
                   for p in (path, path / FOLDER_NAME)):
                raise BackupError("folder_inside")  # copies among the books themselves
        except OSError as exc:
            raise BackupError("folder_missing") from exc
        if name_limit(path) < MIN_NAME:
            raise BackupError("folder_long")
        with self._lock:
            if generation is not None and generation != self._generation:
                return
            # The same folder again: what is in it is known, and is not copied anew.
            known = self._state["folder"]
            books = self._state["books"] if known is not None and _same(known, path) else {}
            self._change({"version": 1, "on": True, "folder": str(path), "books": books})
        self.wake()

    def turn_off(self) -> None:
        """Stop copying. The copies, and the record of them, stay."""
        with self._lock:
            self._change({**self._state, "on": False})

    def _change(self, state: dict) -> None:
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            _write_json(self.state_path, state)
        except OSError as exc:
            raise BackupError("record_failed") from exc
        self._state = state
        self._generation += 1
        self._choose_error = None
        self._progress = {"running": False, "copied": None, "total": None, "error": None}

    # --- the thread -------------------------------------------------------------------

    def start(self) -> None:
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="backup", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout)

    def wake(self) -> None:
        self._wake.set()

    def _loop(self) -> None:
        failures = 0
        while True:
            self._wake.clear()
            if self._stop.is_set():  # after the clear, which would undo stop()'s wake
                return
            try:
                self.run_once()
            except Exception:  # noqa: BLE001 - keep the thread alive
                log.exception("backup: pass failed")
                self._report(None, running=False, error="folder_error")
            failures = failures + 1 if self._costly_error() else 0
            if self._wake.wait(self.poll * min(2 ** failures, MAX_WAIT)):
                failures = 0  # the user asked, or changed something

    def _costly_error(self) -> bool:
        """The last pass wrote and failed: the next ones wait longer, since each writes the
        same files again. Looking for a missing folder costs nothing."""
        with self._lock:
            return self._progress["error"] not in (None, "folder_missing", "books_unread")

    def _report(self, generation: int | None, **values) -> None:
        with self._lock:
            if generation is None or generation == self._generation:
                self._progress = {**self._progress, **values}

    def _current(self, generation: int) -> bool:
        with self._lock:
            return generation == self._generation and not self._stop.is_set()

    # --- one pass ---------------------------------------------------------------------

    def run_once(self) -> None:
        """Copy every finished chapter that is not in the folder yet."""
        with self._lock:
            state, generation = self._state, self._generation
        if not state["on"]:
            return
        try:
            self._pass(Path(state["folder"]), generation)
        except BackupError as exc:
            self._report(generation, running=False, error=exc.code)

    def _pass(self, folder: Path, generation: int) -> None:
        if not folder.is_dir():
            raise BackupError("folder_missing")
        items, unread = self._items(name_limit(folder))
        present: dict[str, dict[str, int]] = {}
        todo = []
        for item in items:
            if item.folder not in present:
                present[item.folder] = _sizes(folder / FOLDER_NAME / item.folder)
            if not self._is_copied(item, present[item.folder]):
                todo.append(item)
        copied, refused = len(items) - len(todo), 0
        self._report(generation, running=bool(todo), copied=copied, total=len(items))
        for item in todo:
            if not self._current(generation):
                return
            try:
                done = self._copy(folder, item, generation)
            except OSError as exc:
                code = _error_code(exc)
                log.warning("backup: chapter %d of %s: %s", item.index, item.book.name, code)
                refused += 1
                # One file held open by a player or the sync client leaves the others to
                # copy; anything else would fail for each of them alike.
                if code != "folder_refused" or refused >= MAX_REFUSED:
                    raise BackupError(code if folder.is_dir() else "folder_missing") from exc
                continue
            if done:
                copied += 1
                self._report(generation, copied=copied)
        self._report(generation, running=False,
                     error="folder_refused" if refused else "books_unread" if unread else None)

    def _record(self, item: Item) -> dict | None:
        book = self._state["books"].get(item.book.name)
        chapters = book.get("chapters") if isinstance(book, dict) else None
        record = chapters.get(str(item.index)) if isinstance(chapters, dict) else None
        return record if isinstance(record, dict) else None

    def _is_copied(self, item: Item, sizes: dict[str, int]) -> bool:
        with self._lock:
            record = self._record(item)
        return (record is not None and record.get("signature") == item.signature
                and record.get("file") == item.file and record.get("size") is not None
                and sizes.get(os.path.normcase(item.file)) == record["size"])

    def _copy(self, folder: Path, item: Item, generation: int) -> bool:
        """Copy one chapter; False when it is gone or replaced meanwhile (the next pass
        sees the new one). OSError is always about the target folder."""
        try:
            # Read whole and closed at once: Windows cannot delete or move a book while a
            # file in it is open, and a slow network folder would hold it for long.
            data = render.chapter_mp3(item.book, item.index, item.signature).read_bytes()
        except FileNotFoundError:
            return False
        except OSError as exc:
            log.warning("backup: chapter %d of %s cannot be read: %s", item.index, item.book.name, exc.strerror)
            return False
        digest = hashlib.sha256(data).hexdigest()
        target = folder / FOLDER_NAME / item.folder / item.file
        for part in (target.parent.parent, target.parent):  # never `folder` itself
            part.mkdir(exist_ok=True)
        tmp = target.with_name(target.name + ".tmp")
        try:
            with open(tmp, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            if _retry_on_lock(_digest, tmp) != digest:
                raise OSError(errno.EIO, "the copy differs")
            if not self._current(generation):  # stopped, or another folder, meanwhile
                tmp.unlink(missing_ok=True)
                return False
            _retry_on_lock(os.replace, tmp, target)
        except BaseException:
            with contextlib.suppress(OSError):
                tmp.unlink(missing_ok=True)
            raise
        with self._lock:
            if generation != self._generation:
                return False  # another folder now: this copy is not in its record
            books = self._state["books"]
            chapters = books.get(item.book.name, {}).get("chapters", {})
            state = {**self._state, "books": {**books, item.book.name: {"folder": item.folder, "chapters": {
                **chapters, str(item.index): {"signature": item.signature, "file": item.file,
                                              "size": len(data), "sha256": digest}}}}}
            try:
                _write_json(self.state_path, state)
            except OSError as exc:  # about the books' disk, not the folder
                raise BackupError("record_failed") from exc
            self._state = state
        return True

    # --- what there is to copy --------------------------------------------------------

    def _items(self, limit: int) -> tuple[list[Item], bool]:
        """The chapters, and whether some could not be read (a file locked or damaged)."""
        items: list[Item] = []
        unread = False
        seen: dict[Path, tuple[int, str | None]] = {}
        try:
            shown = shelf.Shelf(self.root / "_server").read()["books"]
        except OSError:
            shown = {}
        try:
            books = sorted(p for p in self.root.iterdir() if BOOK_ID_RE.fullmatch(p.name) and p.is_dir())
        except OSError:
            return [], True
        for book in books:
            try:
                title = str(json.loads((book / "state.json").read_text("utf-8"))["title"])
                title = shown.get(book.name, {}).get("title") or title
                chapters = json.loads((book / "chapters.json").read_text("utf-8"))["chapters"]
                titles = {c["index"]: str(c["title"]) for c in chapters}
                with os.scandir(render.audio_dir(book)) as entries:
                    indexes = [(int(m[1]), Path(e.path), e.stat().st_mtime_ns)
                               for e in entries if (m := INDEX_RE.fullmatch(e.name))]
            except FileNotFoundError:
                continue  # no audio yet, or being deleted
            except (OSError, ValueError, KeyError, TypeError):
                unread = True
                continue
            name = self._folder_name(book.name) or f"{safe_name(title, 'Book', limit)} [{book.name}]"
            for index, path, mtime in sorted(indexes):
                if index not in titles:
                    continue
                known = self._signatures.get(path)
                if known is None or known[0] != mtime:
                    try:
                        known = (mtime, self._signature(book, index))
                    except OSError:
                        unread = True
                        continue
                if known[1] is None:
                    continue  # not kept: its MP3 may still come
                seen[path] = known
                chapter = safe_name(titles[index], "", limit)
                items.append(Item(book, index, known[1], name, f"{index:05d} {chapter}".strip() + ".mp3"))
        self._signatures = seen
        return items, unread

    def _folder_name(self, book_id: str) -> str | None:
        """The folder a book's copies are in already: a new title does not start another."""
        with self._lock:
            book = self._state["books"].get(book_id)
        name = book.get("folder") if isinstance(book, dict) else None
        return name if isinstance(name, str) and name.endswith(f" [{book_id}]") and Path(name).name == name else None

    @staticmethod
    def _signature(book: Path, index: int) -> str | None:
        """None for a chapter with nothing to read, which has no MP3."""
        path = render.current_mp3(book, index)
        return path.stem.rsplit("-", 1)[1] if path is not None else None


def _same(a: str | Path, b: str | Path) -> bool:
    """One folder, on Windows also when written in other case."""
    return os.path.normcase(a) == os.path.normcase(b)


def _digest(path: Path) -> str:
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _sizes(folder: Path) -> dict[str, int]:
    """By name; on Windows in one case, as a file keeps the case it was made with."""
    out: dict[str, int] = {}
    try:
        with os.scandir(folder) as entries:
            for e in entries:
                with contextlib.suppress(OSError):  # one bad entry hides no other
                    if e.is_file():
                        out[os.path.normcase(e.name)] = e.stat().st_size
    except OSError:
        pass
    return out
