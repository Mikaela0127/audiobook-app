"""The shelf as the user arranges it, kept on the laptop so every client sees the same
shelf: per book an optional display title, author, group, pin and manual position, and
the user's groups. One small JSON file in the server state folder (`<root>/_server/`),
replaced whole on every change.

Covers live in the book's own folder (`cover.img`), so they go to the trash and come back
with the book. Only PNG, JPEG and WebP are kept, recognised by their first bytes.

What is read is checked and anything malformed is dropped, so a damaged or hand-edited
file costs the arrangement, never the book list.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import threading
from pathlib import Path

from .library import BOOK_ID_RE, SCHEMA_VERSION, _retry_on_lock, _write_json
from .textio import clean_title

SHELF_FILE = "shelf.json"
GROUP_ID_RE = re.compile(r"\A[0-9a-f]{8}\Z")
MAX_GROUPS = 50
MAX_GROUP_NAME = 40
MAX_AUTHOR = 100
MAX_ORDER = 1_000_000
BOOK_FIELDS = ("title", "author", "group", "pinned", "order")

COVER_FILE = "cover.img"
MAX_COVER_BYTES = 2 * 1024 * 1024


class ShelfError(ValueError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def clean_name(raw, cap: int) -> str:
    """A display name from client input (one line, no control characters), capped."""
    return clean_title(raw if isinstance(raw, str) else "")[:cap]


def _valid_groups(raw) -> list[dict]:
    groups, seen = [], set()
    for g in raw if isinstance(raw, list) else []:
        if not isinstance(g, dict):
            continue
        gid, name, order = g.get("id"), clean_name(g.get("name"), MAX_GROUP_NAME), g.get("order")
        if not isinstance(gid, str) or not GROUP_ID_RE.fullmatch(gid) or gid in seen or not name:
            continue
        if type(order) is not int or not 0 <= order <= MAX_ORDER:
            order = MAX_ORDER
        seen.add(gid)
        groups.append({"id": gid, "name": name, "order": order})
        if len(groups) == MAX_GROUPS:
            break
    groups.sort(key=lambda g: g["order"])  # stable: equal orders keep the file's order
    return [{**g, "order": i} for i, g in enumerate(groups)]


def _valid_entry(raw, groups: set[str]) -> dict:
    if not isinstance(raw, dict):
        return {}
    out: dict = {}
    title = clean_name(raw.get("title"), 1000)
    if title:
        out["title"] = title
    author = clean_name(raw.get("author"), MAX_AUTHOR)
    if author:
        out["author"] = author
    if isinstance(raw.get("group"), str) and raw["group"] in groups:  # a list is unhashable
        out["group"] = raw["group"]
    if raw.get("pinned") is True:
        out["pinned"] = True
    order = raw.get("order")
    if type(order) is int and 0 <= order <= MAX_ORDER:
        out["order"] = order
    return out


def validate(data) -> dict:
    """The stored shelf with anything malformed dropped: {"books": {...}, "groups": [...]}."""
    if not isinstance(data, dict):
        data = {}
    groups = _valid_groups(data.get("groups"))
    ids = {g["id"] for g in groups}
    books = {}
    raw = data.get("books")
    for book_id, entry in (raw.items() if isinstance(raw, dict) else ()):
        if isinstance(book_id, str) and BOOK_ID_RE.fullmatch(book_id):
            clean = _valid_entry(entry, ids)
            if clean:
                books[book_id] = clean
    return {"books": books, "groups": groups}


class Shelf:
    def __init__(self, state_dir: Path):
        self.path = Path(state_dir) / SHELF_FILE
        # Reads and read-change-writes never interleave (and on Windows a read holding
        # the file would make the replace fail).
        self._lock = threading.Lock()

    def _read(self) -> dict:
        """A file that is only busy is read again; one that stays unreadable is an error,
        so a change is never written over an arrangement that could not be read."""
        try:
            raw = _retry_on_lock(self.path.read_text, "utf-8")
        except FileNotFoundError:
            return validate(None)
        except UnicodeDecodeError:
            return validate(None)  # not UTF-8: damaged, like bad JSON below
        try:
            return validate(json.loads(raw))
        except ValueError:
            return validate(None)  # damaged: the arrangement is lost, the books are not

    def _write(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        _write_json(self.path, {"version": SCHEMA_VERSION, **data})

    def read(self) -> dict:
        with self._lock:
            return self._read()

    def update_book(self, book_id: str, changes: dict) -> dict:
        """Set some of a book's fields; None or "" clears one. Returns the book's entry."""
        with self._lock:
            data = self._read()
            entry = dict(data["books"].get(book_id, {}))
            for key, value in changes.items():
                if key not in BOOK_FIELDS:
                    raise ShelfError("invalid")
                entry[key] = value
            if entry.get("group") is not None and entry["group"] not in {g["id"] for g in data["groups"]}:
                raise ShelfError("no_group")
            clean = _valid_entry(entry, {g["id"] for g in data["groups"]})
            if clean:
                data["books"][book_id] = clean
            else:
                data["books"].pop(book_id, None)
            self._write(data)
            return clean

    def set_order(self, book_ids: list[str]) -> None:
        """The manual order: each listed book takes its place in the list."""
        with self._lock:
            data = self._read()
            for i, book_id in enumerate(dict.fromkeys(book_ids)):
                if BOOK_ID_RE.fullmatch(book_id):
                    data["books"].setdefault(book_id, {})["order"] = i
            self._write(data)

    def forget(self, book_ids: list[str]) -> None:
        """Drop the entries of books removed for good."""
        with self._lock:
            data = self._read()
            if any(b in data["books"] for b in book_ids):
                for book_id in book_ids:
                    data["books"].pop(book_id, None)
                self._write(data)

    # --- groups -------------------------------------------------------------------------

    def add_group(self, name: str) -> dict:
        name = clean_name(name, MAX_GROUP_NAME)
        if not name:
            raise ShelfError("invalid")
        with self._lock:
            data = self._read()
            if len(data["groups"]) >= MAX_GROUPS:
                raise ShelfError("too_many_groups")
            taken = {g["id"] for g in data["groups"]}
            gid = secrets.token_hex(4)
            while gid in taken:
                gid = secrets.token_hex(4)
            group = {"id": gid, "name": name, "order": len(data["groups"])}
            data["groups"].append(group)
            self._write(data)
            return group

    def rename_group(self, gid: str, name: str) -> None:
        name = clean_name(name, MAX_GROUP_NAME)
        if not name:
            raise ShelfError("invalid")
        with self._lock:
            data = self._read()
            group = next((g for g in data["groups"] if g["id"] == gid), None)
            if group is None:
                raise ShelfError("no_group")
            group["name"] = name
            self._write(data)

    def order_groups(self, gids: list[str]) -> None:
        """Groups listed go first in that order; any not listed keep theirs after them."""
        with self._lock:
            data = self._read()
            rank = {gid: i for i, gid in enumerate(dict.fromkeys(gids))}
            data["groups"].sort(key=lambda g: (rank.get(g["id"], len(rank)), g["order"]))
            data["groups"] = [{**g, "order": i} for i, g in enumerate(data["groups"])]
            self._write(data)

    def delete_group(self, gid: str) -> None:
        """Remove a group; its books stay on the shelf, ungrouped."""
        with self._lock:
            data = self._read()
            if not any(g["id"] == gid for g in data["groups"]):
                raise ShelfError("no_group")
            data["groups"] = [{**g, "order": i} for i, g in
                              enumerate(g for g in data["groups"] if g["id"] != gid)]
            for book_id, entry in list(data["books"].items()):
                if entry.get("group") == gid:
                    entry.pop("group")
                    if not entry:
                        del data["books"][book_id]
            self._write(data)


def decorate(book: dict, entry: dict, cover: str | None) -> dict:
    """A listed book with the user's arrangement: `title` is the one shown (the display
    title, else the uploaded one), `original_title` the uploaded one."""
    book["original_title"] = book["title"]
    if entry.get("title"):
        book["title"] = entry["title"]
    book["author"] = entry.get("author")
    book["group"] = entry.get("group")
    book["pinned"] = bool(entry.get("pinned"))
    book["order"] = entry.get("order")
    book["cover"] = cover
    return book


# --- covers ---------------------------------------------------------------------------------


def image_type(data: bytes) -> str | None:
    """The media type of a PNG, JPEG or WebP picture by its first bytes, else None."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def cover_version(folder: Path) -> str | None:
    """Changes whenever the cover does (for the phone's cache), from a stat only."""
    try:
        st = (folder / COVER_FILE).stat()
    except OSError:
        return None
    return hashlib.sha256(f"{st.st_size}:{st.st_mtime_ns}".encode()).hexdigest()[:16]


def cover(folder: Path) -> tuple[Path, str] | None:
    """The cover file and its media type, if the book has a usable one."""
    path = folder / COVER_FILE
    try:
        with open(path, "rb") as f:
            head = f.read(16)
    except OSError:
        return None
    kind = image_type(head)
    return (path, kind) if kind else None


def save_cover(folder: Path, data: bytes) -> None:
    tmp = folder / (COVER_FILE + ".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    _retry_on_lock(os.replace, tmp, folder / COVER_FILE)


def remove_cover(folder: Path) -> None:
    _retry_on_lock((folder / COVER_FILE).unlink, True)
