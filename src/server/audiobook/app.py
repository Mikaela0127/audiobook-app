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
from collections.abc import Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal
from urllib.parse import unquote

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictFloat, StrictInt
from starlette.concurrency import run_in_threadpool
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import attribution, render, voices
from .gpu import Gpu, default_specs
from .gpuworker import KIND as VOICES, RENDER, GpuWorker
from .auth import COOKIE_MAX_AGE, COOKIE_NAME, MIN_TOKEN_CHARS, token_matches
from .guard import PairLimiter, RequestGuard
from .jobqueue import JobQueue
from .library import MAX_UPDATED_MS, BookNotFound, Library, TooManyBookmarks, _dump
from .textio import MAX_PARAGRAPHS, TextError, clean_title, decode_upload
from .worker import KIND as ATTRIBUTE, AttributionWorker, default_client

MiB = 1024 * 1024
DEFAULT_WEB_DIR = Path(__file__).resolve().parents[2] / "web"

# The phone UI: a fixed list of files with fixed media types. No path from the request
# ever reaches the file system (on Windows a path like \\host\share would make the OS
# open an SMB connection), and the registry cannot change the types.
WEB_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/i18n.js": ("i18n.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
}


@dataclass
class Settings:
    root: Path  # books live in <root>/<book-id>/, server state in <root>/_server/
    allowed_hosts: list[str]
    web_dir: Path = field(default_factory=lambda: DEFAULT_WEB_DIR)
    max_upload_bytes: int = 32 * MiB
    # Makes the DeepSeek client for each attribution job (tests pass a fake).
    attribution_client: Callable[[], object] = default_client
    # Makes the GPU model hosts (tests pass fakes); None: the TTS envs under ~/tts.
    gpu_factory: Callable[[], Gpu] | None = None
    run_worker: bool = True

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


def _error(status: int, code: str) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status)


def create_app(settings: Settings, token: str):
    if not token or len(token) < MIN_TOKEN_CHARS:
        raise ValueError("access token missing or too short")
    library = Library(settings.root)
    queue = JobQueue(settings.state_dir / "queue.sqlite3")
    pair_limiter = PairLimiter()
    upload_slot = asyncio.Semaphore(1)  # one upload at a time; more get 429
    worker = AttributionWorker(library, queue, settings.attribution_client)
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
        return {"books": library.list()}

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
            try:
                text = await run_in_threadpool(decode_upload, data)
                del data
                book_id = await run_in_threadpool(library.create, text, title)
            except TextError as exc:
                return _error(415 if exc.code in ("encoding", "not_text") else 400, exc.code)
            return JSONResponse({"id": book_id}, status_code=201)

    def book_folder(book_id: str) -> Path:
        try:
            return library.folder(book_id)
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    def attribution_state(book_id: str, folder: Path, chapters: list[dict]) -> dict:
        job = queue.latest(ATTRIBUTE, book_id)
        state = job["state"] if job else "none"
        info = attribution.summary(folder, chapters)
        info["waiting_offpeak"] = info["waiting_offpeak"] and state == "running"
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

    @api.post("/books/{book_id}/position", dependencies=[Depends(require_same_origin)])
    def set_position(book_id: str, body: PositionIn):
        if body.chapter not in chapter_indexes(book_id):
            return _error(400, "bad_chapter")
        position = body.model_dump()
        if position["seconds"] is not None:
            position["seconds"] = round(position["seconds"], 2)
        try:
            return {"position": library.set_position(book_id, position)}
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    @api.get("/books/{book_id}/bookmarks")
    def get_bookmarks(book_id: str) -> dict:
        try:
            return {"bookmarks": library.bookmarks(book_id)}
        except BookNotFound:
            raise HTTPException(status_code=404, detail="no such book") from None

    @api.post("/books/{book_id}/bookmarks", dependencies=[Depends(require_same_origin)])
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

    def render_state(book_id: str, folder: Path, chapters: list[dict]) -> dict:
        jobs = queue.active(RENDER, book_id)
        running = next((j for j in jobs if j["state"] == "running"), None)
        latest = queue.latest(RENDER, book_id)
        progress = gpu_worker.progress.get(book_id, {})
        job = {"state": running["state"] if running else jobs[0]["state"] if jobs else
               (latest["state"] if latest else "none"),
               "error": latest["error"] if latest and not jobs else None}
        if running and progress.get("job") == running["id"]:
            job.update(done=progress["done"], total=progress["total"])
        return {"job": job, "approved": bool(render.read_book_state(folder).get("approved")),
                "first": render.first_chapter(chapters, attribution.done_chapters(folder))
                if chapters else None}

    def chapter_indexes(book_id: str) -> list[int]:
        return [c["index"] for c in book_info(book_id)["chapters"]]

    @api.post("/books/{book_id}/render", dependencies=[Depends(require_same_origin)])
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
                # Chapters already up to date finish at once (nothing to do).
                info = render.chapter_audio_info(folder)
                for c in chapters:
                    behind = c["index"] not in info or info[c["index"]]["stale"]
                    if behind and c["index"] in done and (c["index"],) not in queued:
                        queue.add(RENDER, book_id, {"chapters": [c["index"]], "ahead": True})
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

    @api.post("/books/{book_id}/chapters/{index}/flag", dependencies=[Depends(require_same_origin)])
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

    @api.post("/books/{book_id}/attribution", dependencies=[Depends(require_same_origin)])
    def control_attribution(book_id: str, body: AttributionControl) -> dict:
        folder = book_folder(book_id)
        chapters = book_info(book_id)["chapters"]
        if body.action == "start":
            if body.chapters is not None and not set(body.chapters) <= {c["index"] for c in chapters}:
                raise HTTPException(status_code=400, detail="bad_chapters")
            attribution.write_options(folder, body.chapters, body.offpeak)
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

    @api.post("/books/{book_id}/voices", dependencies=[Depends(require_same_origin)])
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

    @api.post("/books/{book_id}/voices/describe", dependencies=[Depends(require_same_origin)])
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

    @api.post("/books/{book_id}/voices/pick", dependencies=[Depends(require_same_origin)])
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

    @api.get("/queue")
    def queue_status() -> dict:
        return queue.status()

    @api.post("/queue", dependencies=[Depends(require_same_origin)])
    def set_queue(body: QueueIn) -> dict:
        queue.set_paused(body.paused)
        gpu_worker.wake()  # pause: unload the model now; resume: start the next job
        return queue.status()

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
