"""The local control panel: HTTP on 127.0.0.1 for the tray app (docs/windows-app.md).

It shows the pairing QR code (the server's access token), picks the language model for
speaker labelling and stores its API keys (models.py, the same routes as the phone has),
so only the user's own browser, holding the per-launch secret, may use it:
- The secret comes from the tray (a fresh one per launch) in the URL fragment, which is
  never sent. The page keeps it in sessionStorage and sends it as `X-Audiobook-Panel-Key`
  on every /api request. No cookie: cookies on 127.0.0.1 are shared by every port, so
  any other local service would receive it. The custom header also forces a CORS
  preflight, which is never answered.
- PanelGuard (outermost ASGI layer) accepts exactly one Host header equal to
  `127.0.0.1:<port>`, GET and POST only, the key header on every /api route, and on
  POST an Origin (if any) equal to the panel's, `Content-Type: application/json` and a
  Content-Length body of at most MAX_BODY bytes (also enforced while reading).
- Secrets go one way: the API keys are write-only (a test request uses the stored one),
  and the token is only ever put into the QR image. The services' addresses are fixed in
  providers.py, except the user's own model's (`/api/models/custom`): its keys are stored
  under its address, so nothing sent to the panel can make a stored key go elsewhere.

The tray supplies the parts that touch processes (Supervisor, SetupRunner) and must make
them thread-safe: routes run in a thread pool. This module only reads files, the keyring
and Tailscale.
"""

from __future__ import annotations

import hmac
import io
import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Protocol

from fastapi import Body, FastAPI, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from starlette.datastructures import Headers, MutableHeaders
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import auth, models, providers
from .backup import Backup, BackupError
from .jobqueue import JobQueue

KEY_HEADER = "x-audiobook-panel-key"
MAX_BODY = 16 * 1024  # as guard.MAX_SMALL_BODY: the same model settings fit both
LOG_LINES = 200
SECRET_RE = re.compile(r"[A-Za-z0-9_-]{32,256}")  # fullmatch only
DEFAULT_PANEL_PORT = 8442

SECURITY_HEADERS = {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
}

# Panel page files, served by fixed name only. They hold no secrets.
PAGE_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/panel.css": ("panel.css", "text/css; charset=utf-8"),
    "/panel.js": ("panel.js", "text/javascript; charset=utf-8"),
    "/panel-i18n.js": ("panel-i18n.js", "text/javascript; charset=utf-8"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    # The card for the model and its keys, shared with the phone's page.
    "/models.js": ("../models.js", "text/javascript; charset=utf-8"),
    "/models-i18n.js": ("../models-i18n.js", "text/javascript; charset=utf-8"),
    "/models.css": ("../models.css", "text/css; charset=utf-8"),
}
DEFAULT_PAGE_DIR = Path(__file__).resolve().parents[2] / "web" / "panel"


def panel_port() -> int:
    raw = os.environ.get("AUDIOBOOK_PANEL_PORT", "")
    if raw == "":
        return DEFAULT_PANEL_PORT
    if not (raw.isascii() and raw.isdigit() and 1024 <= int(raw) <= 65535):
        raise ValueError("AUDIOBOOK_PANEL_PORT must be 1024-65535")
    return int(raw)


def new_secret() -> str:
    import secrets

    return secrets.token_urlsafe(32)


class Supervisor(Protocol):
    def status(self) -> dict: ...  # {"state": ..., "since": epoch seconds or None}
    def start(self) -> None: ...
    def stop(self) -> None: ...
    def restart(self) -> None: ...


class SetupRunner(Protocol):
    def status(self) -> dict: ...  # {"state": "idle"|"running"|"done"|"failed", "lines": [...]}
    def start(self) -> bool: ...  # False when already running


@dataclass
class PanelSettings:
    secret: str
    port: int
    root: Path  # books and _server/
    tts_root: Path
    server_port: int
    version: str
    supervisor: Supervisor
    setup: SetupRunner
    # Returns (dns_name, ip) or raises; tests pass a fake.
    tailnet_identity: Callable[[], tuple[str, str]]
    keyring_get: Callable[[str, str], str | None] = field(default=None)  # type: ignore[assignment]
    keyring_set: Callable[[str, str, str], None] = field(default=None)  # type: ignore[assignment]
    keyring_delete: Callable[[str, str], None] = field(default=None)  # type: ignore[assignment]
    page_dir: Path = DEFAULT_PAGE_DIR
    backup: Backup | None = None  # copies chapters into a folder; run by the tray
    # Makes the client for the test request; tests pass a fake.
    model_client: Callable[[str, providers.Model], object] = models.test_client

    def __post_init__(self):
        if not SECRET_RE.fullmatch(self.secret):
            raise ValueError("panel secret must be 32-256 URL-safe characters")
        if not 1024 <= self.port <= 65535:
            raise ValueError("panel port out of range")
        if self.keyring_get is None or self.keyring_set is None or self.keyring_delete is None:
            import keyring

            self.keyring_get = self.keyring_get or keyring.get_password
            self.keyring_set = self.keyring_set or keyring.set_password
            self.keyring_delete = self.keyring_delete or keyring.delete_password


def _matches(expected: str, given: str | None) -> bool:
    if not given or not isinstance(given, str) or not given.isascii():
        return False
    return hmac.compare_digest(expected.encode(), given.encode())


async def _reply(send, status: int, code: str, head: bool = False) -> None:
    body = json.dumps({"error": code}).encode()
    headers = [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
               (b"connection", b"close")]
    headers += [(k.encode(), v.encode()) for k, v in SECURITY_HEADERS.items()]
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": b"" if head else body})


def _one(headers: Headers, name: str) -> str | None:
    """The single value of a header; None when absent; "" when repeated (never valid)."""
    values = headers.getlist(name)
    if not values:
        return None
    return values[0] if len(values) == 1 else ""


class PanelGuard:
    def __init__(self, app, *, secret: str, port: int):
        if not SECRET_RE.fullmatch(secret):
            raise ValueError("bad panel secret")
        self.app = app
        self.secret = secret
        self.host = f"127.0.0.1:{port}"
        self.origin = f"http://127.0.0.1:{port}"

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        if scope["type"] != "http":
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            return
        headers = Headers(scope=scope)
        method, path = scope["method"], scope["path"]
        head = method == "HEAD"
        if (_one(headers, "host") or "").strip().lower() != self.host:
            await _reply(send, 400, "bad_host", head)
            return
        if any(c in path for c in "\\:\x00"):
            await _reply(send, 400, "bad_path", head)
            return
        if method not in ("GET", "POST"):
            await _reply(send, 405, "method_not_allowed", head)
            return
        if path.startswith("/api/") and not _matches(self.secret, _one(headers, KEY_HEADER)):
            await _reply(send, 401, "unauthorised")
            return
        if method == "POST":
            origin = _one(headers, "origin")
            if origin is not None and origin != self.origin:
                await _reply(send, 403, "bad_origin")
                return
            ctype = (_one(headers, "content-type") or "").split(";")[0].strip().lower()
            if ctype != "application/json":
                await _reply(send, 415, "json_only")
                return
            length = _one(headers, "content-length") or ""
            if not (length.isascii() and length.isdigit()) or headers.getlist("transfer-encoding"):
                await _reply(send, 411, "length_required")
                return
            if int(length) > MAX_BODY:
                await _reply(send, 413, "too_large")
                return
            receive = _capped(receive, MAX_BODY)

        async def wrapped(message):
            if message["type"] == "http.response.start":
                out = MutableHeaders(scope=message)
                for name, value in SECURITY_HEADERS.items():
                    out[name] = value
            await send(message)

        await self.app(scope, receive, wrapped)


def _capped(receive, limit: int):
    seen = 0

    async def wrapped():
        nonlocal seen
        message = await receive()
        if message["type"] == "http.request":
            seen += len(message.get("body", b""))
            if seen > limit:
                raise ValueError("request body over the limit")
        return message

    return wrapped


def _tail(path: Path, lines: int) -> list[str]:
    try:
        with path.open("rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 256 * 1024))
            data = f.read()
    except FileNotFoundError:
        return []
    return data.decode("utf-8", "replace").splitlines()[-lines:]


def tts_present(tts_root: Path) -> dict:
    scripts = "Scripts" if os.name == "nt" else "bin"
    exe = "python.exe" if os.name == "nt" else "python"
    index = tts_root / "index-tts"
    design = tts_root / "qwen3-tts"
    hf_home = Path(os.environ.get("HF_HOME") or Path.home() / ".cache" / "huggingface")
    design_model = hf_home / "hub" / "models--Qwen--Qwen3-TTS-12Hz-1.7B-VoiceDesign"
    return {
        "index": (index / ".venv" / scripts / exe).is_file() and (index / "checkpoints" / "gpt.pth").is_file(),
        "design": (design / ".venv" / scripts / exe).is_file() and design_model.is_dir(),
    }


def _qr_svg(text: str) -> bytes:
    import qrcode
    import qrcode.image.svg

    qr = qrcode.QRCode(border=2, error_correction=qrcode.constants.ERROR_CORRECT_M,
                       image_factory=qrcode.image.svg.SvgPathImage)
    qr.add_data(text)
    qr.make(fit=True)
    out = io.BytesIO()
    qr.make_image().save(out)
    return out.getvalue()


def create_panel(s: PanelSettings) -> PanelGuard:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    state_dir = s.root / "_server"
    queue = JobQueue(state_dir / "queue.sqlite3")
    keys = models.Keys(state_dir, s.keyring_get, s.keyring_set, s.keyring_delete)
    desk = models.ModelDesk(state_dir, keys, s.model_client)
    app.include_router(models.router(desk, []), prefix="/api")  # PanelGuard checks every request

    def token() -> str | None:
        return s.keyring_get(auth.KEYRING_SERVICE, auth.KEYRING_USER)

    def identity() -> tuple[str, str] | None:
        try:
            return s.tailnet_identity()
        except Exception:
            return None

    @app.get("/api/status")
    def status():
        me = identity()
        return {
            "version": s.version,
            "server": {**s.supervisor.status(),
                       "url": f"https://{me[0]}:{s.server_port}/" if me else None},
            "tailnet": {"up": me is not None, "dns_name": me[0] if me else None},
            "token": bool(token()),
            "model": desk.status(),
            "tts": tts_present(s.tts_root),
            "paused": queue.is_paused(),
            "queue": queue.counts(),
            "setup": s.setup.status()["state"],
            "backup": s.backup.status() if s.backup else None,
        }

    @app.post("/api/token", status_code=204)
    def make_token(body: dict = Body(...)):
        replace = isinstance(body, dict) and body.get("replace") is True
        if token() and not replace:
            raise HTTPException(409, "token_exists")
        s.keyring_set(auth.KEYRING_SERVICE, auth.KEYRING_USER, auth.new_token())
        s.supervisor.restart()  # the server reads the token at start
        return Response(status_code=204)

    @app.get("/api/pair.svg")
    def pair_svg():
        current = token()
        if not current:
            raise HTTPException(409, "no_token")
        me = identity()
        if not me:
            raise HTTPException(409, "no_tailnet")
        url = f"https://{me[0]}:{s.server_port}/#pair={current}"
        return Response(_qr_svg(url), media_type="image/svg+xml")

    @app.post("/api/server", status_code=204)
    def server(body: dict = Body(...)):
        action = body.get("action") if isinstance(body, dict) else None
        if action not in ("start", "stop", "restart"):
            raise HTTPException(400, "bad_action")
        getattr(s.supervisor, action)()
        return Response(status_code=204)

    @app.post("/api/pause", status_code=204)
    def pause(body: dict = Body(...)):
        paused = body.get("paused") if isinstance(body, dict) else None
        if not isinstance(paused, bool):
            raise HTTPException(400, "bad_paused")
        queue.set_paused(paused)
        return Response(status_code=204)

    @app.post("/api/backup", status_code=204)
    def backup(body: dict = Body(...)):
        """The folder itself never comes from the page: "choose" opens the system's own
        folder dialog on this computer, and only what is picked there is used."""
        action = body.get("action") if isinstance(body, dict) else None
        if s.backup is None or action not in ("choose", "on", "off", "copy"):
            raise HTTPException(400, "bad_action")
        if action == "choose":
            if not s.backup.choose():
                raise HTTPException(409, "dialog_open")
        elif action in ("on", "off"):
            try:
                s.backup.turn_on() if action == "on" else s.backup.turn_off()
            except BackupError as exc:
                raise HTTPException(409, exc.code)
        else:
            s.backup.wake()
        return Response(status_code=204)

    @app.get("/api/log")
    def log():
        return {"lines": _tail(state_dir / "server.log", LOG_LINES)}

    @app.post("/api/setup", status_code=204)
    def setup_start():
        if not s.setup.start():
            raise HTTPException(409, "running")
        return Response(status_code=204)

    @app.get("/api/setup")
    def setup_status():
        return s.setup.status()

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request, exc: StarletteHTTPException):
        code = exc.detail if isinstance(exc.detail, str) and exc.detail.islower() else "error"
        if exc.status_code == 404:
            code = "not_found"
        elif exc.status_code == 405:
            code = "method_not_allowed"
        return JSONResponse({"error": code}, status_code=exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def bad_request(request, exc):
        return JSONResponse({"error": "bad_request"}, status_code=400)

    def page(name: str, media_type: str):
        def handler():
            path = s.page_dir / name
            if not path.is_file():
                raise HTTPException(404, "not_found")
            return Response(path.read_bytes(), media_type=media_type)
        return handler

    for route, (name, media_type) in PAGE_FILES.items():
        app.add_api_route(route, page(name, media_type), methods=["GET"], include_in_schema=False)

    return PanelGuard(app, secret=s.secret, port=s.port)
