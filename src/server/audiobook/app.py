"""The application: JSON API under /api, the static phone UI at /.

create_app() returns the FastAPI app wrapped in guard.RequestGuard, which checks the
Host header and the token cookie, reads bodies with caps and timeouts, and adds the
security headers (see guard.py). Inside, every /api route except /api/pair also
depends on the token cookie. State-changing routes require the `X-Audiobook-Client: 1`
header (a cross-site form or a simple fetch cannot send it without a CORS preflight,
which this server never answers) and, when the browser sends one, an Origin equal to
this server's own origin.
"""

from __future__ import annotations

import asyncio
import logging
import sqlite3
import threading
from collections.abc import Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal
from urllib.parse import unquote

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictFloat, StrictInt, StrictStr, model_validator
from starlette.concurrency import run_in_threadpool
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import attribution, models, providers, render, renderorder, voices
from . import shelf as shelves
from .gpu import Gpu, default_specs
from .gpuworker import KIND as VOICES, RENDER, GpuWorker
from .auth import COOKIE_MAX_AGE, COOKIE_NAME, MIN_TOKEN_CHARS, token_matches
from .guard import PairLimiter, RequestGuard
from .importers import Imported, read_upload
from .jobqueue import JobQueue
from .library import MAX_UPDATED_MS, BookNotFound, Library, TooManyBookmarks, _dump
from .library import BOOK_ID_RE, DELETE_WAIT, BookBusy, BookDeleting, BookExists
from .textio import MAX_PARAGRAPHS, TextError, clean_title
from .worker import KIND as ATTRIBUTE, AttributionWorker

log = logging.getLogger(__name__)

MiB = 1024 * 1024
DEFAULT_WEB_DIR = Path(__file__).resolve().parents[2] / "web"

MAX_FILE_NAME = 255
# Status per TextError code of an upload; any other code is a 400.
UPLOAD_ERRORS = {
    **dict.fromkeys(("encoding", "not_text", "unsupported", "damaged", "pdf", "mobi", "drm"), 415),
    "too_large": 413,
}

# The phone UI: a fixed list of files with fixed media types. No path from the request
# ever reaches the file system (on Windows a path like \\host\share would make the OS
# open an SMB connection), and the registry cannot change the types.
WEB_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/i18n.js": ("i18n.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/models.js": ("models.js", "text/javascript; charset=utf-8"),
    "/models-i18n.js": ("models-i18n.js", "text/javascript; charset=utf-8"),
    "/models.css": ("models.css", "text/css; charset=utf-8"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
}


@dataclass
class Settings:
    root: Path  # books live in <root>/<book-id>/, server state in <root>/_server/
    allowed_hosts: list[str]
    web_dir: Path = field(default_factory=lambda: DEFAULT_WEB_DIR)
    max_upload_bytes: int = 64 * MiB
    # Makes the language-model client for each attribution job (tests pass a fake); None: the
    # real one, with the key that is in use.
    attribution_client: Callable[[providers.Model], object] | None = None
    keys: models.Keys | None = None  # the API keys; None: in the system's keyring
    # Makes the GPU model hosts (tests pass fakes); None: the TTS envs under ~/tts.
    gpu_factory: Callable[[], Gpu] | None = None
    run_worker: bool = True
    # How long deleting a book waits for the workers to leave it (tests shorten it).
    delete_wait: float = DELETE_WAIT

    @property
    def state_dir(self) -> Path:
        return self.root / "_server"


class PairIn(BaseModel):
    token: str = Field(min_length=1, max_length=256)


class QueueIn(BaseModel):
    paused: bool


class AttributionIn(BaseModel):
    action: Literal["start", "stop"]


class AttributionControl(BaseModel):
    # A misspelt field must not quietly mean "all chapters at peak prices".
    model_config = ConfigDict(extra="forbid")
    action: Literal["start", "stop"]
    # On start: the chapters to attribute (None: all) and whether to wait for off-peak.
    chapters: list[StrictInt] | None = Field(default=None, min_length=1, max_length=100_000)
    offpeak: StrictBool = False
    # Go on with this model ("provider/id"), not the one the book has. It must be the one
    # now chosen (models.py): the user agreed to a name and a price.
    switch_to: StrictStr | None = Field(default=None, max_length=100)


class DescribeIn(BaseModel):
    character: str = Field(min_length=1, max_length=300)
    description: str = Field(min_length=1, max_length=2000)


class RenderIn(BaseModel):
    action: Literal["start", "approve", "stop"]


class FlagIn(BaseModel):
    unit: str = Field(min_length=3, max_length=12, pattern=r"^\d{1,6}\.\d{1,4}$")
    speaker: str | None = Field(default=None, min_length=1, max_length=300)


class PositionIn(BaseModel):
    """Where the user is: a paragraph of a chapter (numbered as in the cast files), a
    character offset in it, and for listening the time in the chapter's audio."""
    model_config = ConfigDict(extra="forbid")
    chapter: StrictInt = Field(ge=0, le=999_999)
    paragraph: StrictInt = Field(ge=0, le=MAX_PARAGRAPHS)
    offset: StrictInt = Field(default=0, ge=0, le=1_000_000)
    seconds: StrictFloat | StrictInt | None = Field(default=None, ge=0, le=1_000_000,
                                                    allow_inf_nan=False)
    updated: StrictInt = Field(ge=0, le=MAX_UPDATED_MS)  # the client's clock, ms since 1970


class PlacesIn(BaseModel):
    """The two places of a book (see Library.set_places): where the user reads and where
    the user listens. Either or both; each is kept only if it is newer than the stored one."""
    model_config = ConfigDict(extra="forbid")
    reading: PositionIn | None = None
    listening: PositionIn | None = None

    @model_validator(mode="after")
    def _some_place(self):
        if self.reading is None and self.listening is None:
            raise ValueError("no place")
        return self


MAX_BOOKMARK_CHANGES = 100  # per request: a small body (see guard.MAX_SMALL_BODY)


class BookmarkIn(BaseModel):
    """A bookmark, named by the paragraph it marks (numbered as in the book's text);
    `deleted` takes it away."""
    model_config = ConfigDict(extra="forbid")
    chapter: StrictInt = Field(ge=0, le=999_999)
    paragraph: StrictInt = Field(ge=0, le=MAX_PARAGRAPHS)
    created: StrictInt = Field(ge=0, le=MAX_UPDATED_MS)
    updated: StrictInt = Field(ge=0, le=MAX_UPDATED_MS)  # the client's clock, ms since 1970
    deleted: StrictBool = False


class BookmarksIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bookmarks: list[BookmarkIn] = Field(max_length=MAX_BOOKMARK_CHANGES)


class PickIn(BaseModel):
    character: str = Field(min_length=1, max_length=300)
    round: int = Field(ge=1, le=voices.MAX_ROUNDS)
    n: int = Field(ge=1, le=voices.CANDIDATES)


GROUP_ID_PATTERN = r"^[0-9a-f]{8}$"
MAX_ORDERED_BOOKS = 900  # per request: a small body (see guard.MAX_SMALL_BODY)


class ShelfBookIn(BaseModel):
    """A change to how a book shows on the shelf: only the fields sent change; null or
    an empty string clears one (the display title then is the uploaded title again)."""
    model_config = ConfigDict(extra="forbid")
    title: str | None = Field(default=None, max_length=1000)
    author: str | None = Field(default=None, max_length=1000)
    group: str | None = Field(default=None, pattern=GROUP_ID_PATTERN)
    pinned: StrictBool | None = None


class ShelfOrderIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    books: list[str] = Field(max_length=MAX_ORDERED_BOOKS)


class TrashEmptyIn(BaseModel):
    """The books the client showed when the user confirmed emptying the trash: only those
    go, never one deleted meanwhile (from another device)."""
    model_config = ConfigDict(extra="forbid")
    books: list[str] = Field(max_length=MAX_ORDERED_BOOKS)

    @model_validator(mode="after")
    def _book_ids(self):
        if not all(BOOK_ID_RE.fullmatch(b) for b in self.books):
            raise ValueError("bad book id")
        return self


class GroupIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=200)


class GroupOrderIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    groups: list[str] = Field(max_length=shelves.MAX_GROUPS)


class Refused(Exception):
    """Answered as {"error": code} with this status."""

    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


def _error(status: int, code: str) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status)


def create_app(settings: Settings, token: str):
    if not token or len(token) < MIN_TOKEN_CHARS:
        raise ValueError("access token missing or too short")
    library = Library(settings.root)
    queue = JobQueue(settings.state_dir / "queue.sqlite3")
    shelf = shelves.Shelf(settings.state_dir)
    pair_limiter = PairLimiter()
    upload_slot = asyncio.Semaphore(1)  # one upload at a time; more get 429
    # Held while a position is written and the queue re-ordered from it, and while
    # approval re-orders: every re-order uses the newest reading place, and a move is
    # judged against the place written just before it.
    render_order = threading.Lock()
    desk = models.ModelDesk(settings.state_dir, settings.keys or models.Keys(settings.state_dir))
    worker = AttributionWorker(library, queue, settings.attribution_client or desk.client)
    gpu_worker = GpuWorker(library, queue, settings.gpu_factory
                           or (lambda: Gpu(default_specs(), settings.state_dir)))

    @asynccontextmanager
    async def lifespan(_app):
        if settings.run_worker:
            worker.start()
            gpu_worker.start()
        try:
            yield
        finally:
            if settings.run_worker:
                await run_in_threadpool(worker.stop)
                await run_in_threadpool(gpu_worker.stop)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False,
                  lifespan=lifespan)

    @app.exception_handler(RequestValidationError)
    async def invalid_body(request: Request, exc: RequestValidationError) -> JSONResponse:
        # Never echo the input back: it may hold a token, and a lone surrogate in it
        # would make the default handler fail to encode its own response.
        return _error(422, "invalid")

    @app.exception_handler(Refused)
    async def refused(request: Request, exc: Refused) -> JSONResponse:
        return _error(exc.status, exc.code)

    def require_token(request: Request) -> None:
        if not token_matches(token, request.cookies.get(COOKIE_NAME)):
            raise HTTPException(status_code=401, detail="unauthorised")

    def require_same_origin(request: Request) -> None:
        if request.headers.get("x-audiobook-client") != "1":
            raise HTTPException(status_code=403, detail="missing client header")
        if request.headers.get("sec-fetch-site", "same-origin") != "same-origin":
            raise HTTPException(status_code=403, detail="cross-site request")
        origin = request.headers.get("origin")
        host = request.headers.get("host", "")
        # url.scheme is the real connection's (https in production; proxy headers are off).
        if origin is not None and origin != f"{request.url.scheme}://{host}":
            raise HTTPException(status_code=403, detail="cross-origin request")

    def hold_book(book_id: str):
        """For every route that writes into a book's folder or queues work for it: the
        request holds the book while it runs, so a delete waits for it, and it is refused
        while the book is being deleted (see Library.delete)."""
        try:
            library.enter(book_id)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None
        except BookDeleting:
            raise Refused(409, "deleting") from None
        try:
            yield
        finally:
            library.leave(book_id)

    book_write = [Depends(require_same_origin), Depends(hold_book)]

    # --- public: pairing -------------------------------------------------------------

    @app.post("/api/pair", status_code=204, dependencies=[Depends(require_same_origin)])
    async def pair(body: PairIn) -> Response:
        if not token_matches(token, body.token):
            pair_limiter.record_failure()
            raise HTTPException(status_code=401, detail="wrong token")
        response = Response(status_code=204)
        response.set_cookie(
            COOKIE_NAME,
            token,
            max_age=COOKIE_MAX_AGE,
            path="/",
            secure=True,
            httponly=True,
            samesite="strict",
        )
        return response

    # --- behind the token ------------------------------------------------------------

    api = APIRouter(prefix="/api", dependencies=[Depends(require_token)])

    @api.get("/session")
    def session() -> dict:
        return {"ok": True}

    @api.get("/books")
    def list_books() -> dict:
        """Every book with a production summary for the shelf and Studio: a few small
        files per book and three queries in all, never a book's chapters or audio index."""
        books = library.list()
        try:
            arranged = shelf.read()
        except OSError:
            arranged = shelves.validate(None)  # the file stays busy: listed unarranged
        for book in books:
            try:
                folder = library.folder(book["id"])
            except BookNotFound:
                folder = None
            shelves.decorate(book, arranged["books"].get(book["id"], {}),
                             shelves.cover_version(folder) if folder else None)
        latest_attribution = queue.latest_by_book(ATTRIBUTE)
        active_render = queue.active_by_book(RENDER)
        latest_render = queue.latest_by_book(RENDER)
        for book in books:
            try:
                folder = library.folder(book["id"])
                audio = render.audio_overview(folder)
                book["production"] = {
                    "analysed": len(attribution.done_chapters(folder)),
                    "audio": audio["chapters"],
                    "audio_updated": audio["updated"],
                    "attribution": (latest_attribution.get(book["id"]) or {}).get("state", "none"),
                    "render": render_job(book["id"], active_render.get(book["id"], []),
                                         latest_render.get(book["id"])),
                    "approved": bool(render.read_book_state(folder).get("approved")),
                }
            except (OSError, ValueError, BookNotFound):
                continue  # removed or damaged meanwhile: listed without it
        return {"books": books, "groups": arranged["groups"]}

    def keep_extras(book_id: str, book: Imported) -> None:
        """The cover and author from the file. The book is stored already, so a failure
        here must not fail the upload."""
        for value, keep in ((book.author, lambda: shelf.update_book(book_id, {"author": book.author})),
                            (book.cover, lambda: store_cover(book_id, book.cover))):
            try:
                if value:
                    keep()
            except Exception as exc:
                log.warning("author or cover of an upload not kept: %s", type(exc).__name__)

    @api.post("/books", status_code=201, dependencies=[Depends(require_same_origin)])
    async def upload_book(request: Request):
        if upload_slot.locked():
            return _error(429, "busy")
        async with upload_slot:
            # Already read and capped by RequestGuard; stream() does not keep a second
            # reference on the Request the way body() does.
            data = b"".join([chunk async for chunk in request.stream()])
            if len(data) > settings.max_upload_bytes:
                return _error(413, "too_large")
            title = clean_title(unquote(request.headers.get("x-book-title", ""), errors="replace"))
            # Only tells HTML and Markdown from plain text; never a path, never logged.
            filename = unquote(request.headers.get("x-book-file", ""), errors="replace")[-MAX_FILE_NAME:]
            try:
                book = await run_in_threadpool(read_upload, data, filename)
                del data
                book_id = await run_in_threadpool(
                    library.create, book.text, book.title or title, book.heads)
            except TextError as exc:
                return _error(UPLOAD_ERRORS.get(exc.code, 400), exc.code)
            await run_in_threadpool(keep_extras, book_id, book)
            return JSONResponse({"id": book_id}, status_code=201)

    def book_folder(book_id: str) -> Path:
        try:
            return library.folder(book_id)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    def attribution_state(book_id: str, folder: Path, chapters: list[dict]) -> dict:
        job = queue.latest(ATTRIBUTE, book_id)
        state = job["state"] if job else "none"
        info = attribution.summary(folder, chapters, chosen=providers.read_choice(settings.state_dir))
        info["waiting_offpeak"] = info["waiting_offpeak"] and state == "running"
        for model in (info["model"], info["other_model"]):
            if model:
                desk.name_key(model)
        return {"state": state, "error": job["error"] if job else None, **info}

    def book_info(book_id: str) -> dict:
        try:
            return library.get(book_id)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    @api.get("/books/{book_id}")
    def get_book(book_id: str) -> dict:
        book = book_info(book_id)
        folder = book_folder(book_id)
        try:
            entry = shelf.read()["books"].get(book_id, {})
        except OSError:
            entry = {}
        book["title"] = entry.get("title") or book["title"]  # as the shelf shows it
        book["author"] = entry.get("author")
        done = attribution.done_chapters(folder)
        for chapter in book["chapters"]:
            chapter["attributed"] = chapter["index"] in done
        book["attribution"] = attribution_state(book_id, folder, book["chapters"])
        audio = render.chapter_audio_info(folder)
        for chapter in book["chapters"]:
            info = audio.get(chapter["index"])
            chapter["audio_seconds"] = info["seconds"] if info else None  # 0: nothing to read
            chapter["audio_stale"] = bool(info and info["stale"])
        book["render"] = render_state(book_id, folder, book["chapters"])
        return book

    # --- text and position (kept on the phone for use without the laptop) -------------

    @api.get("/books/{book_id}/text")
    def book_text(book_id: str, have: str | None = None) -> Response:
        try:
            data = library.text(book_id, have)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None
        # Dumped here: a whole book is too much for the default encoder to walk.
        return Response(_dump(data), media_type="application/json")

    @api.get("/books/{book_id}/position")
    def get_position(book_id: str) -> dict:
        try:
            return {"position": library.position(book_id)}
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    # A client that knows one place (older apps, the web UI) uses /position; the app
    # keeps two places per book (reading and listening) and uses /places.
    @api.post("/books/{book_id}/position", dependencies=book_write)
    def set_position(book_id: str, body: PositionIn):
        indexes = chapter_indexes(book_id)
        if body.chapter not in indexes:
            return _error(400, "bad_chapter")
        position = rounded(body)
        try:
            with render_order:
                before = reading_chapter(book_id)
                stored = library.set_position(book_id, position)
                after = reading_chapter(book_id)
                if after is not None:
                    follow_reading_place(book_id, indexes, before, after)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None
        return {"position": stored}

    @api.get("/books/{book_id}/places")
    def get_places(book_id: str) -> dict:
        try:
            return library.places(book_id)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    @api.post("/books/{book_id}/places", dependencies=book_write)
    def set_places(book_id: str, body: PlacesIn):
        indexes = chapter_indexes(book_id)
        given = {place: getattr(body, place) for place in ("reading", "listening")
                 if getattr(body, place) is not None}
        if any(p.chapter not in indexes for p in given.values()):
            return _error(400, "bad_chapter")
        try:
            with render_order:
                before = reading_chapter(book_id)
                stored = library.set_places(book_id, {k: rounded(p) for k, p in given.items()})
                # The render order follows the reading place only (decision 6).
                after = stored["reading"]["chapter"] if stored["reading"] else None
                if after is not None:
                    follow_reading_place(book_id, indexes, before, after)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None
        return stored

    @api.get("/books/{book_id}/bookmarks")
    def get_bookmarks(book_id: str) -> dict:
        try:
            return {"bookmarks": library.bookmarks(book_id)}
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    @api.post("/books/{book_id}/bookmarks", dependencies=book_write)
    def merge_bookmarks(book_id: str, body: BookmarksIn):
        # A bookmark is set only in a chapter of the book; removing is always possible.
        known = set(chapter_indexes(book_id))
        changes = [b.model_dump() for b in body.bookmarks if b.deleted or b.chapter in known]
        try:
            return {"bookmarks": library.merge_bookmarks(book_id, changes)}
        except TooManyBookmarks:
            return _error(400, "too_many_bookmarks")
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    # --- chapter audio ----------------------------------------------------------------

    def render_job(book_id: str, jobs: list[dict], latest: dict | None) -> dict:
        """A book's render job as the clients see it: the running one with its progress,
        else the next queued, else how the last one ended. `jobs`: active, oldest first."""
        running = next((j for j in jobs if j["state"] == "running"), None)
        progress = gpu_worker.progress.get(book_id, {})
        job = {"state": running["state"] if running else jobs[0]["state"] if jobs else
               (latest["state"] if latest else "none"),
               "error": latest["error"] if latest and not jobs else None}
        if running and progress.get("job") == running["id"]:
            job.update(done=progress["done"], total=progress["total"])
        return job

    def render_state(book_id: str, folder: Path, chapters: list[dict]) -> dict:
        jobs = queue.active(RENDER, book_id)
        job = render_job(book_id, jobs, queue.latest(RENDER, book_id))
        return {"job": job, "approved": bool(render.read_book_state(folder).get("approved")),
                "first": render.first_chapter(chapters, attribution.done_chapters(folder))
                if chapters else None,
                "order": render_order_of(jobs)}

    def render_order_of(jobs: list[dict]) -> list[dict]:
        """The book's chapters with a render job, in the order the worker takes them: the
        running one, then the queued ones by priority and age (as claim_any picks).
        `raised`: the job already runs before every book's read-ahead (render this next or
        a flag), so asking again moves nothing. Other books' jobs are not in this list, so
        the first waiting chapter here is not necessarily the next one the GPU takes."""
        jobs = sorted(jobs, key=lambda j: (j["state"] != "running", -j["priority"], j["id"]))
        out: dict[int, dict] = {}
        for j in jobs:
            for index in job_chapters(j):
                out.setdefault(index, {"chapter": index, "state": j["state"],
                                       "raised": j["priority"] >= renderorder.NEXT})
        return list(out.values())

    def job_chapters(job: dict) -> list[int]:
        chapters = job["payload"].get("chapters")
        return [i for i in chapters if type(i) is int] if isinstance(chapters, list) else []

    def rounded(body: PositionIn) -> dict:
        position = body.model_dump()
        if position["seconds"] is not None:
            position["seconds"] = round(position["seconds"], 2)
        return position

    def reading_chapter(book_id: str) -> int | None:
        """The chapter of the book's reading place, or None (none yet, unreadable, or the
        book went away: then the queue keeps book order). Never the listening place: the
        audio is made ahead of what the user reads."""
        try:
            reading = library.places(book_id)["reading"]
        except (OSError, BookNotFound):
            return None
        return reading["chapter"] if reading else None

    def reorder_ahead(book_id: str, indexes: list[int], reading: int | None) -> None:
        """Re-order the book's queued read-ahead jobs from the reading place. The caller
        holds render_order."""
        ranks = renderorder.ranks(indexes, reading)
        queue.reorder(RENDER, book_id, renderorder.AHEAD, lambda c: ranks.get(c, len(ranks)))

    def follow_reading_place(book_id: str, indexes: list[int], before: int | None,
                             after: int) -> None:
        """After a position write (under render_order): re-order the queue when the
        reading place moved far. The position is kept either way, so a failure here is
        only logged."""
        if before == after:
            return
        try:
            waiting = {index for j in queue.active(RENDER, book_id) if j["state"] == "queued"
                       for index in job_chapters(j)}
            if waiting and renderorder.moved_far(indexes, before, after, waiting):
                reorder_ahead(book_id, indexes, after)
        except (sqlite3.Error, OSError):
            log.exception("render order: re-order of %s failed", book_id)

    def chapter_indexes(book_id: str) -> list[int]:
        return [c["index"] for c in book_info(book_id)["chapters"]]

    @api.post("/books/{book_id}/render", dependencies=book_write)
    def control_render(book_id: str, body: RenderIn):
        folder = book_folder(book_id)
        chapters = book_info(book_id)["chapters"]
        if body.action == "stop":
            queue.cancel_all(RENDER, book_id)
            return render_state(book_id, folder, chapters)
        if not chapters:
            return _error(409, "no_cast")
        done = attribution.done_chapters(folder)
        first = render.first_chapter(chapters, done)
        if first not in done:
            return _error(409, "no_cast")
        with voices.STATE_LOCK:
            queued = {tuple(j["payload"].get("chapters") or ())
                      for j in queue.active(RENDER, book_id)}
            if body.action == "start":
                if (first,) not in queued:
                    queue.add(RENDER, book_id, {"chapters": [first]}, priority=5)
            else:
                if first not in render.chapter_audio_info(folder):
                    return _error(409, "not_ready")
                render.approve(folder)
                # One job per chapter: a flag or a new voice waits for one chapter at
                # most, and each chapter is planned with the voices of the moment.
                # Chapters already up to date finish at once (nothing to do). They are
                # queued from the reading place on (decision 6), and the jobs already
                # queued are put in the same order.
                info = render.chapter_audio_info(folder)
                indexes = [c["index"] for c in chapters]
                for index in renderorder.reading_order(indexes, reading_chapter(book_id)):
                    behind = index not in info or info[index]["stale"]
                    if behind and index in done and (index,) not in queued:
                        queue.add(RENDER, book_id, {"chapters": [index], "ahead": True},
                                  priority=renderorder.AHEAD)
                with render_order:
                    reorder_ahead(book_id, indexes, reading_chapter(book_id))
        gpu_worker.wake()
        return render_state(book_id, folder, chapters)

    def chapter_or_404(book_id: str, index: int) -> Path:
        folder = book_folder(book_id)
        if index not in chapter_indexes(book_id):
            raise HTTPException(status_code=404, detail="no such chapter")
        return folder

    @api.get("/books/{book_id}/chapters/{index}/audio")
    def chapter_audio(book_id: str, index: int):
        path = render.current_mp3(chapter_or_404(book_id, index), index)
        if path is None:
            raise HTTPException(status_code=404, detail="not rendered")
        return FileResponse(path, media_type="audio/mpeg", headers={"Cache-Control": "no-cache"})

    @api.post("/books/{book_id}/chapters/{index}/render-next", dependencies=book_write)
    def render_next(book_id: str, index: int):
        """"Render this next" (decision 6): the chapter's render job, made if missing, goes
        to the front of the book's render jobs, before every book's read-ahead (a flag's
        re-render and any book's waiting trial chapter still come first). It queues work for
        the book, so it holds the book like every write route (a delete refuses it).
        Answers the book's render state."""
        folder = chapter_or_404(book_id, index)
        chapters = book_info(book_id)["chapters"]
        if index not in attribution.done_chapters(folder):
            return _error(409, "no_cast")
        with voices.STATE_LOCK:  # the same lock as approval's "already queued?" check
            if not render.read_book_state(folder).get("approved"):
                return _error(409, "not_approved")
            info = render.chapter_audio_info(folder).get(index)
            if info is not None and not info["stale"]:
                return _error(409, "up_to_date")
            queue.move_to_front(RENDER, book_id, index, renderorder.NEXT,
                                {"chapters": [index], "ahead": True})
        gpu_worker.wake()
        return render_state(book_id, folder, chapters)

    @api.get("/books/{book_id}/chapters/{index}/lines")
    def chapter_lines(book_id: str, index: int):
        folder = chapter_or_404(book_id, index)
        # pending first: a render that ends after this read is still reported as pending,
        # so the phone polls once more and gets the new runs with the new audio.
        pending = any(index in (j["payload"].get("chapters") or [])
                      for j in queue.active(RENDER, book_id))
        data = render.read_index(folder, index)
        if (data is None or not data["runs"]
                or not render.chapter_mp3(folder, index, data["signature"]).is_file()):
            raise HTTPException(status_code=404, detail="not rendered")
        # The chapter's text and where each unit lies in it, so the player can show the
        # whole chapter and mark what is being read. Not stored in the index: chapters
        # rendered before this existed get it too.
        render.add_text(folder, index, data)
        cast = attribution.cast(folder)
        data["names"] = {c["id"]: c["name"] for c in cast["characters"]}
        data["speakers"] = [c["id"] for c in cast["characters"]]
        data["pending"] = pending
        return data

    @api.post("/books/{book_id}/chapters/{index}/flag", dependencies=book_write)
    def flag_line(book_id: str, index: int, body: FlagIn):
        folder = chapter_or_404(book_id, index)
        data = render.read_index(folder, index)
        runs = data.get("runs") if isinstance(data, dict) else None
        run_of = {u.get("key"): r.get("key") for r in (runs if isinstance(runs, list) else [])
                  if isinstance(r, dict) for u in r.get("units", []) if isinstance(u, dict)}
        if body.unit not in run_of:
            return _error(404, "no_line")
        known = {c["id"] for c in attribution.cast(folder)["characters"]} | {render.NARRATOR}
        if body.speaker is not None and body.speaker not in known:
            return _error(404, "no_character")
        # A new take belongs to the run (one clip); a new speaker to the unit.
        render.set_fix(folder, index, run_of[body.unit] if body.speaker is None else body.unit,
                       body.speaker)
        queue.add(RENDER, book_id, {"chapters": [index]}, priority=8)
        gpu_worker.wake()
        return {"queued": True}

    @api.post("/books/{book_id}/attribution", dependencies=book_write)
    def control_attribution(book_id: str, body: AttributionControl) -> dict:
        folder = book_folder(book_id)
        chapters = book_info(book_id)["chapters"]
        if body.action == "start":
            if body.chapters is not None and not set(body.chapters) <= {c["index"] for c in chapters}:
                raise HTTPException(status_code=400, detail="bad_chapters")
            job = queue.latest(ATTRIBUTE, book_id)
            chosen = providers.read_choice(settings.state_dir)
            # A job under way keeps its model: it is called again to change its options.
            switch = body.switch_to is not None and not (job and job["state"] in ("queued", "running"))
            if switch and body.switch_to != chosen.key:
                raise HTTPException(status_code=409, detail="model_changed")
            if not switch and attribution.lost_model(folder):
                raise HTTPException(status_code=409, detail="model_lost")
            attribution.write_options(folder, body.chapters, body.offpeak,
                                      chosen if switch else attribution.book_model(folder, chosen))
            queue.enqueue(ATTRIBUTE, book_id)
            worker.wake()
        else:
            queue.cancel(ATTRIBUTE, book_id)
        return attribution_state(book_id, folder, chapters)

    # --- voices ---------------------------------------------------------------------

    def voices_state(book_id: str, folder: Path) -> dict:
        jobs = queue.active(VOICES, book_id)
        running = next((j for j in jobs if j["state"] == "running"), None)
        latest = queue.latest(VOICES, book_id)
        progress = gpu_worker.progress.get(book_id, {})
        job = {"state": running["state"] if running else jobs[0]["state"] if jobs else
               (latest["state"] if latest else "none"),
               "error": latest["error"] if latest and not jobs else None}
        if running and progress.get("job") == running["id"]:
            job.update(done=progress["done"], total=progress["total"])
        names = {c["id"]: c for c in attribution.cast(folder)["characters"]}
        members = voices.overview(folder)
        for m in members:
            c = names.get(m["id"], {})
            m["name"] = c.get("name", "")
            m["voice"] = c.get("voice", "") if not m["narrator"] else voices.NARRATOR_DESCRIPTION
        return {"job": job, "characters": members}

    def main_ids(folder: Path) -> set[str]:
        return {m["id"] for m in voices.main_cast(folder)}

    @api.get("/books/{book_id}/voices")
    def get_voices(book_id: str) -> dict:
        folder = book_folder(book_id)
        return voices_state(book_id, folder)

    @api.post("/books/{book_id}/voices", dependencies=book_write)
    def control_voices(book_id: str, body: AttributionIn):
        folder = book_folder(book_id)
        if body.action == "stop":
            queue.cancel_all(VOICES, book_id)
            return voices_state(book_id, folder)
        if not attribution.done_chapters(folder):
            return _error(409, "no_cast")
        with voices.STATE_LOCK:  # two quick taps must not queue two batches
            start_batch(book_id, folder)
        return voices_state(book_id, folder)

    def start_batch(book_id: str, folder: Path) -> None:
        """Queue every round that still lacks a candidate (first round if none yet)."""
        if not any(j["payload"].get("batch") for j in queue.active(VOICES, book_id)):
            rounds = []
            for member in voices.main_cast(folder):
                state = voices.read_state(folder, member["id"])
                if not state["rounds"]:
                    voices.new_round(folder, member["id"], None)
                    state = voices.read_state(folder, member["id"])
                for info in state["rounds"]:
                    for n in range(1, voices.CANDIDATES + 1):
                        done = (voices.candidate_dir(folder, member["id"], info["round"], n)
                                / "line.wav").exists()
                        if not done and str(n) not in info.get("failed", {}):
                            rounds.append([member["id"], info["round"]])
                            break
            if rounds:
                queue.add(VOICES, book_id, {"batch": True, "rounds": rounds})
                gpu_worker.wake()

    @api.post("/books/{book_id}/voices/describe", dependencies=book_write)
    def describe_voice(book_id: str, body: DescribeIn):
        folder = book_folder(book_id)
        if not attribution.done_chapters(folder):
            return _error(409, "no_cast")
        if body.character not in main_ids(folder):
            return _error(404, "no_character")
        text = voices.clean_description(body.description)
        if not text:
            return _error(422, "invalid")
        with voices.STATE_LOCK:
            try:
                number = voices.new_round(folder, body.character, text)
            except ValueError:
                return _error(409, "too_many_rounds")
            queue.add(VOICES, book_id, {"rounds": [[body.character, number]]}, priority=10)
        gpu_worker.wake()
        return voices_state(book_id, folder)

    @api.post("/books/{book_id}/voices/pick", dependencies=book_write)
    def pick_voice(book_id: str, body: PickIn):
        folder = book_folder(book_id)
        if body.character not in main_ids(folder):
            return _error(404, "no_character")
        try:
            voices.choose(folder, body.character, body.round, body.n)
        except FileNotFoundError:
            return _error(409, "not_ready")
        return voices_state(book_id, folder)

    @api.get("/books/{book_id}/voices/{slot}/{round_}/{n}/{which}")
    def voice_audio(book_id: str, slot: str, round_: int, n: int, which: str):
        folder = book_folder(book_id)
        if (not voices.SLOT_RE.fullmatch(slot) or not 1 <= round_ <= voices.MAX_ROUNDS
                or not 1 <= n <= voices.CANDIDATES or which not in ("line.wav", "ref.wav")):
            raise HTTPException(status_code=404, detail="not found")
        path = voices.voices_dir(folder) / slot / f"r{round_}" / str(n) / which
        if not path.is_file():
            raise HTTPException(status_code=404, detail="not found")
        return FileResponse(path, media_type="audio/wav",
                            headers={"Cache-Control": "private, max-age=86400"})

    @api.get("/books/{book_id}/cast")
    def get_cast(book_id: str) -> dict:
        return attribution.cast(book_folder(book_id))

    # --- the shelf: arrangement, covers, delete and trash --------------------------------

    def shelf_change(op, *args):
        try:
            return op(*args)
        except shelves.ShelfError as exc:
            raise Refused(404 if exc.code == "no_group" else 409 if exc.code == "too_many_groups"
                          else 422, exc.code) from None

    def shelf_state() -> dict:
        return {"groups": shelf.read()["groups"]}

    @api.post("/books/{book_id}/shelf", dependencies=book_write)
    def set_shelf(book_id: str, body: ShelfBookIn) -> dict:
        changes = {k: getattr(body, k) for k in body.model_fields_set}
        if "pinned" in changes and changes["pinned"] is None:
            changes["pinned"] = False
        return {"shelf": shelf_change(shelf.update_book, book_id, changes)}

    @api.post("/shelf/order", dependencies=[Depends(require_same_origin)])
    def set_shelf_order(body: ShelfOrderIn) -> dict:
        # Only live books: nothing the client sends becomes an entry for a book that is
        # not there.
        live = {b["id"] for b in library.list()}
        shelf.set_order([b for b in body.books if BOOK_ID_RE.fullmatch(b) and b in live])
        return {"ok": True}

    @api.post("/shelf/groups", dependencies=[Depends(require_same_origin)])
    def add_group(body: GroupIn) -> dict:
        group = shelf_change(shelf.add_group, body.name)
        return {"group": group, **shelf_state()}

    @api.post("/shelf/groups/order", dependencies=[Depends(require_same_origin)])
    def order_groups(body: GroupOrderIn) -> dict:
        shelf.order_groups(body.groups)
        return shelf_state()

    @api.post("/shelf/groups/{group_id}", dependencies=[Depends(require_same_origin)])
    def rename_group(group_id: str, body: GroupIn) -> dict:
        shelf_change(shelf.rename_group, group_id, body.name)
        return shelf_state()

    @api.post("/shelf/groups/{group_id}/delete", dependencies=[Depends(require_same_origin)])
    def delete_group(group_id: str) -> dict:
        shelf_change(shelf.delete_group, group_id)
        return shelf_state()

    @api.get("/books/{book_id}/cover")
    def get_cover(book_id: str):
        found = shelves.cover(book_folder(book_id))
        if found is None:
            raise HTTPException(status_code=404, detail="no cover")
        return FileResponse(found[0], media_type=found[1])

    def store_cover(book_id: str, data: bytes | None) -> dict:
        with library.hold(book_id) as folder:
            if data is None:
                shelves.remove_cover(folder)
            else:
                shelves.save_cover(folder, data)
            return {"cover": shelves.cover_version(folder)}

    def cover_change(book_id: str, data: bytes | None) -> dict:
        try:
            return store_cover(book_id, data)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None
        except BookDeleting:
            raise Refused(409, "deleting") from None
        except PermissionError:
            raise Refused(409, "book_busy") from None  # the old cover stayed in use

    @api.post("/books/{book_id}/cover", dependencies=[Depends(require_same_origin)])
    async def upload_cover(book_id: str, request: Request):
        # Read and capped by RequestGuard (MAX_COVER_BODY), checked again here.
        data = b"".join([chunk async for chunk in request.stream()])
        if len(data) > shelves.MAX_COVER_BYTES:
            return _error(413, "too_large")
        if shelves.image_type(data) is None:
            return _error(415, "not_image")
        return await run_in_threadpool(cover_change, book_id, data)

    @api.post("/books/{book_id}/cover/remove", dependencies=[Depends(require_same_origin)])
    def remove_cover(book_id: str) -> dict:
        return cover_change(book_id, None)

    @api.post("/books/{book_id}/delete", dependencies=[Depends(require_same_origin)])
    def delete_book(book_id: str) -> dict:
        try:
            title = shelf.read()["books"].get(book_id, {}).get("title")
        except OSError:
            title = None

        def cancel() -> None:
            queue.cancel_book(book_id)
            worker.wake()  # a worker waiting between jobs has nothing to do with it,
            gpu_worker.wake()  # but one paused mid-job notices the cancel sooner

        try:
            return {"deleted": library.delete(book_id, cancel, title, settings.delete_wait)}
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None
        except BookBusy:
            return _error(409, "book_busy")

    @api.get("/trash")
    def list_trash() -> dict:
        return {"books": library.trash()}

    @api.post("/trash/empty", dependencies=[Depends(require_same_origin)])
    def empty_trash(body: TrashEmptyIn | None = None) -> dict:
        # Without a list (an older client) everything in the trash goes.
        removed, left = library.empty_trash(None if body is None else set(body.books))
        shelf.forget(removed)
        if left:
            return _error(409, "book_busy")  # the rest is gone; the list shows what stayed
        return {"removed": len(removed)}

    @api.post("/trash/{book_id}/restore", dependencies=[Depends(require_same_origin)])
    def restore_book(book_id: str) -> dict:
        try:
            library.restore(book_id)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="not in the trash") from None
        except BookExists:
            return _error(409, "book_exists")
        except BookBusy:
            return _error(409, "book_busy")
        return {"restored": book_id}

    @api.post("/trash/{book_id}/delete", dependencies=[Depends(require_same_origin)])
    def purge_book(book_id: str) -> dict:
        try:
            library.purge(book_id)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="not in the trash") from None
        except BookBusy:
            return _error(409, "book_busy")
        shelf.forget([book_id])
        return {"removed": 1}

    @api.get("/queue")
    def queue_status() -> dict:
        return queue.status()

    @api.post("/queue", dependencies=[Depends(require_same_origin)])
    def set_queue(body: QueueIn) -> dict:
        queue.set_paused(body.paused)
        gpu_worker.wake()  # pause: unload the model now; resume: start the next job
        return queue.status()

    api.include_router(models.router(desk, [Depends(require_same_origin)]))

    @api.api_route("/{rest:path}", methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])
    def api_not_found(rest: str) -> None:
        raise HTTPException(status_code=404, detail="not found")

    app.include_router(api)

    def web_file(name: str, media_type: str):
        path = settings.web_dir / name
        if not path.is_file():
            raise FileNotFoundError(path)  # fail at startup, not on the first request

        def serve_file() -> FileResponse:
            return FileResponse(path, media_type=media_type)

        return serve_file

    for route, (name, media_type) in WEB_FILES.items():
        app.add_api_route(route, web_file(name, media_type), methods=["GET", "HEAD"],
                          include_in_schema=False)

    app.add_middleware(TrustedHostMiddleware, allowed_hosts=settings.allowed_hosts)

    return RequestGuard(
        app,
        token=token,
        allowed_hosts=settings.allowed_hosts,
        max_upload_bytes=settings.max_upload_bytes,
        pair_limiter=pair_limiter,
    )
