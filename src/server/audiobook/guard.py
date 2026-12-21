"""Outermost ASGI layer: host check, early token check, bounded body reads, headers.

It runs before FastAPI sees the request, so that:
- a request with a foreign Host header, or an /api request without the token cookie,
  is refused before any of its body is read;
- every body is read here in full, with a byte cap (MAX_SMALL_BODY, the upload cap
  for POST /api/books, or MAX_COVER_BODY for a book's cover picture) counted on the
  bytes actually received, an idle timeout per chunk and a total deadline, so a slow
  or endless body cannot hold a connection slot or memory; the application then gets
  the buffered body;
- security headers are added to every response.
The route-level token dependency in app.py stays as a second check.
"""

from __future__ import annotations

import asyncio
import json
import re
import threading
import time
from collections import deque

from starlette.datastructures import Headers, MutableHeaders
from starlette.requests import cookie_parser

from .auth import COOKIE_NAME, token_matches

PAIR_PATH = "/api/pair"
UPLOAD_PATH = "/api/books"
MAX_SMALL_BODY = 16 * 1024
# A cover picture: the same cap as shelf.MAX_COVER_BYTES, checked there again.
COVER_PATH_RE = re.compile(r"\A/api/books/[0-9a-f]{12}/cover\Z")
MAX_COVER_BODY = 2 * 1024 * 1024
COVER_DEADLINE = 120.0
IDLE_TIMEOUT = 30.0  # seconds without a body chunk
SMALL_BODY_DEADLINE = 5.0
UPLOAD_DEADLINE = 15 * 60.0

SECURITY_HEADERS = {
    "content-security-policy": (
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
        "media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; "
        "frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
    ),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "strict-transport-security": "max-age=31536000",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
}


class PairLimiter:
    """At most `limit` wrong pairing attempts per `window` seconds, for the whole server.

    The token has 256 bits, so this is not about guessing; it keeps a misbehaving
    client from making the server do work. Locking out pairing for a minute does not
    affect a phone that is already paired.
    """

    def __init__(self, limit: int = 10, window: float = 60.0):
        self.limit = limit
        self.window = window
        self._failures: deque[float] = deque()
        self._lock = threading.Lock()

    def _trim(self, now: float) -> None:
        while self._failures and now - self._failures[0] > self.window:
            self._failures.popleft()

    def blocked(self) -> bool:
        with self._lock:
            self._trim(time.monotonic())
            return len(self._failures) >= self.limit

    def record_failure(self) -> None:
        with self._lock:
            now = time.monotonic()
            self._trim(now)
            self._failures.append(now)


class _BodyError(Exception):
    def __init__(self, status: int, code: str):
        self.status = status
        self.code = code


class _Disconnected(Exception):
    pass


def _host_name(host_header: str) -> str:
    """The name part of a Host header, or "" when the header is malformed."""
    host = host_header.strip().lower()
    if host.startswith("["):  # IPv6 literal, never one of ours
        return ""
    name, sep, port = host.partition(":")
    if sep and not (port.isascii() and port.isdigit()):
        return ""
    return name


class RequestGuard:
    def __init__(self, app, *, token: str, allowed_hosts: list[str], max_upload_bytes: int,
                 pair_limiter: PairLimiter):
        self.app = app
        self.token = token
        self.allowed_hosts = {h.lower() for h in allowed_hosts}
        self.max_upload_bytes = max_upload_bytes
        self.pair_limiter = pair_limiter

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        if scope["type"] != "http":  # websockets are not served (uvicorn runs with ws="none")
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            return
        send = self._with_headers(scope, send)
        headers = Headers(scope=scope)
        method, path = scope["method"], scope["path"]

        async def reply(status: int, code: str) -> None:
            await _reply(send, status, code, head=method == "HEAD")

        if _host_name(headers.get("host", "")) not in self.allowed_hosts:
            await reply(400, "bad_host")
            return
        # Paths are percent-decoded; none of ours holds a backslash, colon or NUL.
        if any(c in path for c in "\\:\x00"):
            await reply(400, "bad_path")
            return
        if path.startswith("/api/") and path != PAIR_PATH:
            cookies = cookie_parser(headers.get("cookie", ""))
            if not token_matches(self.token, cookies.get(COOKIE_NAME)):
                await reply(401, "unauthorised")
                return
        if path == PAIR_PATH and self.pair_limiter.blocked():
            await reply(429, "too_many_attempts")
            return

        is_upload = method == "POST" and path == UPLOAD_PATH
        is_cover = method == "POST" and COVER_PATH_RE.fullmatch(path) is not None
        if is_upload:
            limit = self.max_upload_bytes
        elif is_cover:
            limit = MAX_COVER_BODY
        elif method in ("GET", "HEAD", "OPTIONS"):
            limit = 0
        else:
            limit = MAX_SMALL_BODY
        declared = headers.get("content-length")
        if declared is not None:
            if not (declared.isascii() and declared.isdigit()):
                await reply(400, "bad_length")
                return
            if int(declared) > limit:
                await reply(413, "too_large")
                return
        elif headers.get("transfer-encoding") and not is_upload:
            await reply(411, "length_required")
            return

        deadline = UPLOAD_DEADLINE if is_upload else COVER_DEADLINE if is_cover else SMALL_BODY_DEADLINE
        try:
            body = await _read_body(receive, limit, deadline)
        except _BodyError as exc:
            await reply(exc.status, exc.code)
            return
        except _Disconnected:
            return

        replayed = False

        async def replay():
            nonlocal replayed, body
            if not replayed:
                replayed = True
                chunk, body = body, b""  # hand the buffer over; keep no reference here
                return {"type": "http.request", "body": chunk, "more_body": False}
            return await receive()  # only http.disconnect can follow

        await self.app(scope, replay, send)

    @staticmethod
    def _with_headers(scope, send):
        is_api = scope["path"].startswith("/api")

        async def wrapped(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for name, value in SECURITY_HEADERS.items():
                    if name not in headers:
                        headers[name] = value
                if is_api:
                    headers["cache-control"] = "no-store"
                elif "cache-control" not in headers:
                    headers["cache-control"] = "no-cache"
            await send(message)

        return wrapped


async def _read_body(receive, limit: int, deadline: float) -> bytes:
    loop = asyncio.get_running_loop()
    end = loop.time() + deadline
    chunks: list[bytes] = []
    size = 0
    while True:
        wait = min(IDLE_TIMEOUT, end - loop.time())
        if wait <= 0:
            raise _BodyError(408, "timeout")
        try:
            message = await asyncio.wait_for(receive(), wait)
        except asyncio.TimeoutError:
            raise _BodyError(408, "timeout") from None
        if message["type"] == "http.disconnect":
            raise _Disconnected()
        chunk = message.get("body", b"")
        size += len(chunk)
        if size > limit:
            raise _BodyError(413, "too_large")
        if chunk:
            chunks.append(chunk)
        if not message.get("more_body", False):
            return b"".join(chunks)


async def _reply(send, status: int, code: str, head: bool = False) -> None:
    body = json.dumps({"error": code}).encode()
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode()),
                (b"connection", b"close"),
            ],
        }
    )
    await send({"type": "http.response.body", "body": b"" if head else body})
