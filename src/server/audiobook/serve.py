"""Start the server on this machine's Tailscale address over HTTPS.

    audiobook-serve            # or: pythonw -m audiobook.serve (Task Scheduler)

Refuses to start unless the bind address is inside 100.64.0.0/10, the Tailscale
certificate can be fetched, and the access token is in the OS keyring. Never binds
0.0.0.0 or a LAN address. Logs go to <root>/_server/server.log.

At logon Tailscale may not be up yet, so startup waits for it (up to TAILNET_WAIT).
The certificate (90 days, Let's Encrypt) is re-fetched every CERT_REFRESH. When the
files changed, the new pair is first checked in a throwaway SSLContext and then loaded
into the live one on the event-loop thread, so no handshake runs while the context is
being changed. A laptop that sleeps instead of rebooting thus never serves an expired
certificate.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import logging.config
import os
import ssl
import sys
import time
from pathlib import Path

DEFAULT_PORT = 8443
TAILNET_WAIT = 15 * 60.0
CERT_REFRESH = 12 * 3600.0
CERT_RETRY = 5 * 60.0  # first retry after a failed refresh, doubling up to CERT_REFRESH


def data_root() -> Path:
    return Path(os.environ.get("AUDIOBOOK_ROOT") or Path.home() / "audiobooks")


def tls_dir(state_dir: Path) -> Path:
    """Where `tailscale cert` writes the key. On Windows: %LOCALAPPDATA% (owner-only,
    never roamed or synced), whatever AUDIOBOOK_ROOT is set to."""
    local = os.environ.get("LOCALAPPDATA")
    if sys.platform == "win32" and local:
        return Path(local) / "audiobook-server" / "tls"
    return state_dir / "tls"


def port_from_env() -> int:
    raw = os.environ.get("AUDIOBOOK_PORT") or str(DEFAULT_PORT)
    if not (raw.isascii() and raw.isdigit()) or not 1 <= int(raw) <= 65535:
        raise ValueError(f"AUDIOBOOK_PORT must be 1-65535, not {raw!r}")
    return int(raw)


class _DropQuery(logging.Filter):
    """Access log: keep the path, drop any query string (the app uses none, and a
    mistyped pairing link with ?pair= must not put the token in the log)."""

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) == 5 and isinstance(args[2], str):
            record.args = (args[0], args[1], args[2].split("?", 1)[0], args[3], args[4])
        return True


def _log_config(log_file: Path) -> dict:
    handler = {
        "class": "logging.handlers.RotatingFileHandler",
        "filename": str(log_file),
        "maxBytes": 2 * 1024 * 1024,
        "backupCount": 3,
        "encoding": "utf-8",
        "formatter": "plain",
    }
    logger = {"handlers": ["file"], "level": "INFO", "propagate": False}
    return {
        "version": 1,
        "disable_existing_loggers": False,
        "formatters": {"plain": {"format": "%(asctime)s %(levelname)s %(name)s: %(message)s"}},
        "filters": {"drop_query": {"()": _DropQuery}},
        "handlers": {"file": handler},
        "loggers": {
            **{name: dict(logger) for name in ("uvicorn", "uvicorn.error", "audiobook")},
            "uvicorn.access": {**logger, "filters": ["drop_query"]},
        },
    }


def _wait_for_tailnet(tailnet, log):
    deadline = time.monotonic() + TAILNET_WAIT
    delay = 5.0
    while True:
        try:
            return tailnet.identity()
        except tailnet.TailnetError as exc:
            if time.monotonic() + delay > deadline:
                raise
            log.warning("waiting for Tailscale: %s", exc)
            time.sleep(delay)
            delay = min(delay * 2, 60.0)


def _digest(*paths: Path) -> str:
    h = hashlib.sha256()
    for path in paths:
        h.update(path.read_bytes())
    return h.hexdigest()


def _fetch_and_check(tailnet, me, tls_dir) -> tuple[Path, Path, str]:
    """Blocking part of a refresh (runs in a worker thread)."""
    cert, key = tailnet.fetch_cert(me, tls_dir)
    probe = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    probe.load_cert_chain(str(cert), str(key))  # raises if unreadable or mismatched
    return cert, key, _digest(cert, key)


async def _refresh_cert_forever(
    tailnet, me, tls_dir, config, loaded: str, log, retry_soon: bool = False
) -> None:
    """Re-fetch every CERT_REFRESH; after a failure (often just after resume from sleep,
    before the network is back) retry after CERT_RETRY, doubling up to CERT_REFRESH."""
    retry = CERT_RETRY if retry_soon else None
    while True:
        await asyncio.sleep(retry if retry is not None else CERT_REFRESH)
        try:
            cert, key, digest = await asyncio.to_thread(_fetch_and_check, tailnet, me, tls_dir)
            if digest != loaded:
                # On the event-loop thread: no handshake can start while this runs.
                config.ssl.load_cert_chain(str(cert), str(key))
                loaded = digest
                log.info("TLS certificate renewed")
            retry = None
        except Exception:
            retry = CERT_RETRY if retry is None else min(retry * 2, CERT_REFRESH)
            log.exception("TLS certificate refresh failed; keeping the current one")


def _initial_cert(tailnet, me, folder: Path, log) -> tuple[Path, Path, bool]:
    """Fetch the certificate; if that fails (offline at boot), use the pair on disk if it
    loads (its expiry is not checked). The flag says whether the disk copy was used."""
    try:
        cert, key, _ = _fetch_and_check(tailnet, me, folder)
        return cert, key, False
    except Exception:
        cert, key = folder / f"{me.dns_name}.crt", folder / f"{me.dns_name}.key"
        if not (cert.exists() and key.exists()):
            raise
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(str(cert), str(key))
        log.exception("tailscale cert failed; using the certificate already on disk")
        return cert, key, True


async def _serve(server, refresh) -> None:
    task = asyncio.create_task(refresh)
    try:
        await server.serve()
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


def main() -> int:
    root = data_root()
    state_dir = root / "_server"
    state_dir.mkdir(parents=True, exist_ok=True)
    log_config = _log_config(state_dir / "server.log")
    logging.config.dictConfig(log_config)
    log = logging.getLogger("audiobook.serve")

    try:
        # Imported after logging is set up, so that a broken environment is logged
        # (pythonw has no console to show it).
        import uvicorn

        from . import auth, tailnet
        from .app import Settings, create_app

        me = _wait_for_tailnet(tailnet, log)
        if not tailnet.is_tailnet_ipv4(me.ip):  # identity() already checks; belt and braces
            raise tailnet.TailnetError(f"refusing to bind non-tailnet address {me.ip}")
        port = port_from_env()
        folder = tls_dir(state_dir)
        cert, key, cached = _initial_cert(tailnet, me, folder, log)
        token = auth.load_token()
        if not token:
            raise RuntimeError("no access token in the keyring; run `audiobook-token new` first")
        app = create_app(Settings(root=root, allowed_hosts=[me.dns_name]), token)
        config = uvicorn.Config(
            app,
            host=me.ip,
            port=port,
            ssl_certfile=str(cert),
            ssl_keyfile=str(key),
            log_config=None,  # configured above; a second dictConfig would reopen the file
            ws="none",
            proxy_headers=False,
            server_header=False,
            date_header=False,
            limit_concurrency=32,
            timeout_keep_alive=10,
            timeout_graceful_shutdown=10,
        )
        config.load()
        loaded = _digest(cert, key)
    except Exception:
        log.exception("startup failed")
        return 1

    log.info("serving https://%s:%d/ on %s", me.dns_name, port, me.ip)
    try:
        refresh = _refresh_cert_forever(tailnet, me, folder, config, loaded, log, retry_soon=cached)
        # On Windows this is the ProactorEventLoop (uvicorn's choice without
        # reload/workers), so the 512-socket select() limit does not apply.
        with asyncio.Runner(loop_factory=config.get_loop_factory()) as runner:
            runner.run(_serve(uvicorn.Server(config), refresh))
    except Exception:
        log.exception("server stopped with an error")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
