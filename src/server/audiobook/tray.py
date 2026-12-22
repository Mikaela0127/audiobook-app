"""Windows tray supervisor and local control-panel host (docs/windows-app.md).

Process layout (runs in the user's interactive logon session under pythonw):

    audiobook.tray
      ├─ tray icon (pystray): Open control panel · Pause/Resume rendering · Restart server · Quit
      ├─ control panel HTTP server (uvicorn on 127.0.0.1:<panel_port> in a daemon thread)
      ├─ child: python -m audiobook.serve  (tailnet HTTPS server, supervised with back-off)
      ├─ backup thread: copies finished chapters into a folder the user picks (backup.py)
      ├─ on-demand child: powershell, the Windows folder dialog for that folder
      └─ on-demand child: powershell ... windows\\setup-tts.ps1  (voice-model installer)

Running inside the user's interactive session makes Windows Credential Manager available
to both the control panel and the supervised server without a console window. A single
instance per user is coordinated via the panel port on 127.0.0.1 and the per-launch secret
written to ``%LOCALAPPDATA%\\audiobook-app\\panel.key`` (removed on exit). Secrets (the
panel key, access token and API keys) are never written to ``tray.log``.
"""

from __future__ import annotations

import base64
import contextlib
import importlib.metadata
import logging
import logging.handlers
import math
import os
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from collections import deque
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from . import auth, models, panel, providers, serve, tailnet
from .backup import Backup
from .jobqueue import JobQueue

log = logging.getLogger("audiobook.tray")

SERVER_DIR = Path(__file__).resolve().parents[1]
SETUP_SCRIPT = SERVER_DIR / "windows" / "setup-tts.ps1"

TOKEN_RECHECK_SECONDS = 5.0
STARTING_WINDOW_SECONDS = 10.0
FAST_CRASH_WINDOW_SECONDS = 60.0
CRASH_BACKOFF_SECONDS: tuple[float, ...] = (5.0, 30.0, 120.0)
STOP_TIMEOUT_SECONDS = 10.0
MONITOR_POLL_SECONDS = 1.0
TAILNET_CACHE_SECONDS = 10.0
SETUP_LOG_MAX_LINES = 500
FOLDER_DIALOG_SECONDS = 600.0
POWERSHELL = (Path(os.environ.get("SystemRoot") or r"C:\Windows")
              / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe")

# The folder dialog, in a process of its own (it needs a single-threaded apartment). The
# start folder comes in and the picked one goes out as base64 of UTF-8, so no path is ever
# part of a command and no console code page can damage it. The dialog is above the browser
# only because its owner is a topmost window that is really shown (fully transparent).
FOLDER_DIALOG = """
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$utf8 = [Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form -Property @{
  TopMost = $true; ShowInTaskbar = $false; Opacity = 0; FormBorderStyle = 'None'
  StartPosition = 'CenterScreen'; Width = 1; Height = 1
}
$owner.Show()
$owner.Activate()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Audiobooks: backup folder'
if ($env:AUDIOBOOK_START_FOLDER) {
  try {
    $dialog.SelectedPath = $utf8.GetString([Convert]::FromBase64String($env:AUDIOBOOK_START_FOLDER))
  } catch { }  # a start folder it refuses: start at the top instead
}
if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write([Convert]::ToBase64String($utf8.GetBytes($dialog.SelectedPath)))
}
$owner.Close()
"""


def default_tts_root() -> Path:
    return Path(os.environ.get("AUDIOBOOK_TTS_ROOT") or Path.home() / "tts")


def panel_key_path() -> Path:
    local = os.environ.get("LOCALAPPDATA")
    if local:
        base = Path(local)
    elif sys.platform == "win32":
        base = Path.home() / "AppData" / "Local"
    else:
        base = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state")
    return base / "audiobook-app" / "panel.key"


def _creationflags() -> int:
    return subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0


def pick_folder(current: str | None) -> str | None:
    """Show the Windows folder dialog; the folder picked, or None when cancelled."""
    env = {**os.environ,
           "AUDIOBOOK_START_FOLDER": base64.b64encode((current or "").encode("utf-8")).decode("ascii")}
    try:
        result = subprocess.run(
            [str(POWERSHELL), "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand",
             base64.b64encode(FOLDER_DIALOG.encode("utf-16-le")).decode("ascii")],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            timeout=FOLDER_DIALOG_SECONDS,
            creationflags=_creationflags(),
        )
    except subprocess.TimeoutExpired:
        return None  # left open: closed, as if cancelled
    if result.returncode != 0:
        raise OSError(f"the folder dialog ended with exit code {result.returncode}")
    return base64.b64decode(result.stdout.strip(), validate=True).decode("utf-8") or None


def _configure_logging(log_file: Path) -> None:
    log_file.parent.mkdir(parents=True, exist_ok=True)
    handler = logging.handlers.RotatingFileHandler(
        log_file,
        maxBytes=1024 * 1024,
        backupCount=3,
        encoding="utf-8",
    )
    handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    )
    root_logger = logging.getLogger("audiobook")
    root_logger.setLevel(logging.INFO)
    root_logger.propagate = False
    for existing in list(root_logger.handlers):
        root_logger.removeHandler(existing)
        existing.close()
    root_logger.addHandler(handler)


def _is_port_bound(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.5)
        if probe.connect_ex(("127.0.0.1", port)) == 0:
            return True
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as bind_probe:
        if os.name == "posix":
            bind_probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            bind_probe.bind(("127.0.0.1", port))
        except OSError:
            return True
    return False


def _write_panel_key(path: Path, secret: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(secret, encoding="utf-8")
    if os.name != "nt":
        with contextlib.suppress(OSError):
            path.chmod(0o600)


def _delete_panel_key(path: Path) -> None:
    with contextlib.suppress(OSError):
        path.unlink(missing_ok=True)


def _panel_url(port: int, secret: str) -> str:
    return f"http://127.0.0.1:{port}/#k={secret}"


def _panel_answers(port: int, secret: str) -> bool:
    """True when 127.0.0.1:<port> is this app's panel and accepts the key. Never through
    a proxy: the key must not leave this machine."""
    import urllib.request

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/status",
                                 headers={panel.KEY_HEADER: secret})
    try:
        with opener.open(req, timeout=3) as res:
            return res.status == 200
    except Exception:
        return False


def _open_panel_url(url: str) -> None:
    try:
        webbrowser.open(url)
    except Exception:
        # Never log exc_info here: an exception from webbrowser could include the URL fragment.
        log.error("failed to open control panel in the browser")


def _stop_process(proc: subprocess.Popen[Any], timeout: float = STOP_TIMEOUT_SECONDS) -> None:
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError as exc:  # it may still be running: wait, then kill, all the same
        log.warning("cannot terminate the server child (pid %s): %s", proc.pid, exc)
    try:
        proc.wait(timeout=timeout)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        proc.kill()
        proc.wait(timeout=5.0)
    except (OSError, subprocess.TimeoutExpired):
        log.warning("server child (pid %s) did not exit after kill", proc.pid)


class ServerSupervisor:
    """Supervises ``python -m audiobook.serve`` with token checks and crash back-off."""

    def __init__(
        self,
        *,
        command: Sequence[str] | None = None,
        token_loader: Callable[[], str | None] = auth.load_token,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], int] = lambda: int(time.time()),
        poll_interval: float = MONITOR_POLL_SECONDS,
    ) -> None:
        self._command = list(command) if command is not None else [sys.executable, "-m", "audiobook.serve"]
        self._token_loader = token_loader
        self._clock = clock
        self._wall_clock = wall_clock
        self._poll_interval = poll_interval

        self._lock = threading.Lock()
        self._state = "stopped"
        self._since = self._wall_clock()
        self._wanted = False
        self._proc: subprocess.Popen[bytes] | None = None
        self._started_at = 0.0
        self._failures = 0
        self._retry_at: float | None = None
        self._next_token_check: float | None = None

        self._closed = threading.Event()
        self._monitor = threading.Thread(target=self._run_monitor, daemon=True, name="server-supervisor")
        self._monitor.start()

    def _set_state_locked(self, state: str) -> None:
        if self._state != state:
            self._state = state
            self._since = self._wall_clock()

    def _has_token(self) -> bool:
        try:
            return bool(self._token_loader())
        except Exception:
            log.error("keyring check for access token failed")
            return False

    def _spawn_locked(self, now: float) -> None:
        try:
            proc = subprocess.Popen(
                self._command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=_creationflags(),
            )
        except OSError as exc:
            log.error("cannot start audiobook.serve: %s", exc)
            self._proc = None
            self._record_failure_locked(now)
            return
        self._proc = proc
        self._started_at = now
        self._retry_at = None
        self._next_token_check = None
        self._set_state_locked("starting")
        log.info("started audiobook.serve (pid %s)", proc.pid)

    def _record_failure_locked(self, now: float) -> None:
        self._set_state_locked("failed")
        if self._failures < len(CRASH_BACKOFF_SECONDS):
            delay = CRASH_BACKOFF_SECONDS[self._failures]
            self._failures += 1
            self._retry_at = now + delay
            log.warning("audiobook.serve failed; restarting in %.0fs (attempt %d/%d)",
                        delay, self._failures, len(CRASH_BACKOFF_SECONDS))
        else:
            self._retry_at = None
            log.error("audiobook.serve failed repeatedly; staying failed until restarted")

    def status(self) -> dict[str, Any]:
        with self._lock:
            return {"state": self._state, "since": self._since}

    def start(self) -> None:
        with self._lock:
            if self._closed.is_set():
                return  # Quit already ran: a late restart must not leave a server behind
            if self._wanted and self._proc is not None and self._proc.poll() is None:
                return
            self._proc = None
            self._wanted = True
            self._failures = 0
            self._retry_at = None
            now = self._clock()
            if not self._has_token():
                self._next_token_check = now + TOKEN_RECHECK_SECONDS
                self._set_state_locked("waiting_for_token")
                return
            self._spawn_locked(now)

    def stop(self) -> None:
        with self._lock:
            self._wanted = False
            self._retry_at = None
            self._next_token_check = None
            proc = self._proc
            self._proc = None
            self._set_state_locked("stopped")
        if proc is not None:
            log.info("stopping audiobook.serve (pid %s)", proc.pid)
            _stop_process(proc)

    def restart(self) -> None:
        self.stop()
        self.start()

    def close(self) -> None:
        self._closed.set()
        self.stop()

    def _tick(self) -> None:
        with self._lock:
            if not self._wanted or self._closed.is_set():
                return
            now = self._clock()

            if self._state == "waiting_for_token":
                if self._next_token_check is None or now >= self._next_token_check:
                    if self._has_token():
                        self._spawn_locked(now)
                    else:
                        self._next_token_check = now + TOKEN_RECHECK_SECONDS
                return

            if self._proc is not None:
                rc = self._proc.poll()
                uptime = now - self._started_at
                if rc is None:
                    if self._state == "starting" and uptime >= STARTING_WINDOW_SECONDS:
                        self._set_state_locked("running")
                    if uptime >= FAST_CRASH_WINDOW_SECONDS:
                        self._failures = 0
                    return

                self._proc = None
                log.warning("audiobook.serve exited with code %s after %.1fs", rc, uptime)
                if not self._has_token():
                    self._failures = 0
                    self._retry_at = None
                    self._next_token_check = now + TOKEN_RECHECK_SECONDS
                    self._set_state_locked("waiting_for_token")
                    return
                if uptime >= FAST_CRASH_WINDOW_SECONDS:
                    self._failures = 0
                self._record_failure_locked(now)
                return

            if self._state == "failed" and self._retry_at is not None and now >= self._retry_at:
                self._retry_at = None
                if not self._has_token():
                    self._failures = 0
                    self._next_token_check = now + TOKEN_RECHECK_SECONDS
                    self._set_state_locked("waiting_for_token")
                else:
                    self._spawn_locked(now)

    def _run_monitor(self) -> None:
        while not self._closed.wait(self._poll_interval):
            try:
                self._tick()
            except Exception:
                log.exception("unexpected error in supervisor monitor")


class SetupRunner:
    """Runs ``windows\\setup-tts.ps1`` in the background and retains the last 500 output lines."""

    def __init__(
        self,
        tts_root: Path | None = None,
        *,
        script: Path = SETUP_SCRIPT,
        command: Sequence[str] | None = None,
    ) -> None:
        self._tts_root = Path(tts_root) if tts_root is not None else default_tts_root()
        self._script = Path(script)
        self._command = (
            list(command)
            if command is not None
            else [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(self._script),
            ]
        )
        self._lock = threading.Lock()
        self._state = "idle"
        self._lines: deque[str] = deque(maxlen=SETUP_LOG_MAX_LINES)
        self._proc: subprocess.Popen[str] | None = None
        self._closed = False

    def status(self) -> dict[str, Any]:
        with self._lock:
            return {"state": self._state, "lines": list(self._lines)}

    def start(self) -> bool:
        with self._lock:
            if self._state == "running" or self._closed:
                return False
            self._lines.clear()
            self._state = "running"
        threading.Thread(target=self._run, daemon=True, name="setup-tts").start()
        return True

    def _append(self, line: str) -> None:
        with self._lock:
            self._lines.append(line)

    def _run(self) -> None:
        env = {**os.environ, "AUDIOBOOK_TTS_ROOT": str(self._tts_root)}
        log.info("starting TTS setup (%s)", self._script)
        try:
            proc = subprocess.Popen(
                self._command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
                creationflags=_creationflags(),
            )
        except OSError as exc:
            log.error("cannot start TTS setup: %s", exc)
            self._append(f"ERROR: {exc}")
            with self._lock:
                self._state = "failed"
            return
        with self._lock:
            self._proc = proc
            closed = self._closed
        if closed:  # Quit ran while the process was being created
            _kill_tree(proc)

        assert proc.stdout is not None
        try:
            for raw in proc.stdout:
                self._append(raw.rstrip("\r\n"))
        except OSError as exc:
            self._append(f"ERROR: {exc}")
        finally:
            with contextlib.suppress(OSError):
                proc.stdout.close()

        rc = proc.wait()
        final_state = "done" if rc == 0 else "failed"
        with self._lock:
            self._state = final_state
            self._proc = None
        log.info("TTS setup finished with exit code %s (%s)", rc, final_state)


    def close(self) -> None:
        """End a running install with all its children (uv, git, hf), so a later launch
        never runs a second install over a half-finished one."""
        with self._lock:
            self._closed = True
            proc = self._proc
        if proc is not None:
            _kill_tree(proc)


def _kill_tree(proc: subprocess.Popen[Any]) -> None:
    if proc.poll() is not None:
        return
    if sys.platform == "win32":
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           creationflags=_creationflags(), timeout=15)
    with contextlib.suppress(OSError):
        proc.kill()
    with contextlib.suppress(subprocess.TimeoutExpired):
        proc.wait(timeout=5)


def cached_tailnet_identity(
    loader: Callable[[], tailnet.Identity] = tailnet.identity,
    *,
    ttl: float = TAILNET_CACHE_SECONDS,
    clock: Callable[[], float] = time.monotonic,
) -> Callable[[], tuple[str, str]]:
    """Thread-safe 10-second cache around ``tailnet.identity()``, returning ``(dns_name, ip)``."""
    lock = threading.Lock()
    expires = -math.inf
    cached: tuple[str, str] | None = None
    cached_error: Exception | None = None

    def get() -> tuple[str, str]:
        nonlocal expires, cached, cached_error
        with lock:
            if clock() < expires:
                if cached_error is not None:
                    raise cached_error
                assert cached is not None
                return cached
            try:
                me = loader()
            except Exception as exc:
                cached = None
                cached_error = exc
                expires = clock() + ttl
                raise
            cached = (me.dns_name, me.ip)
            cached_error = None
            expires = clock() + ttl
            return cached

    return get


def _draw_tray_image() -> Any:
    from PIL import Image, ImageDraw

    image = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.ellipse((2, 2, 61, 61), fill="#ebe3ff")
    # Open-book pages with a centre spine gap so the shape stays legible at 16x16.
    draw.polygon([(14, 19), (30, 23), (30, 46), (14, 42)], fill="#4d367a")
    draw.polygon([(50, 19), (34, 23), (34, 46), (50, 42)], fill="#4d367a")
    return image


def _package_version() -> str:
    try:
        return importlib.metadata.version("audiobook-server")
    except importlib.metadata.PackageNotFoundError:
        return "0.0.0"


def _needs_initial_setup(root: Path, tts_dir: Path) -> bool:
    try:
        provider = providers.read_choice(root / "_server").provider
        has_token = bool(auth.load_token())
        has_model_key = any(k["active"] for k in models.Keys(root / "_server").list(provider))
    except Exception:
        log.error("keyring check at startup failed")
        return True
    tts = panel.tts_present(tts_dir)
    return not (has_token and has_model_key and all(tts.values()))


def main() -> int:
    root = serve.data_root()
    state_dir = root / "_server"
    _configure_logging(state_dir / "tray.log")

    try:
        port = panel.panel_port()
    except ValueError as exc:
        log.error("invalid panel port: %s", exc)
        return 1

    key_file = panel_key_path()
    if _is_port_bound(port):
        try:
            existing = key_file.read_text(encoding="utf-8").strip()
        except OSError:
            log.warning("panel port %d is already bound, but panel.key could not be read", port)
            return 0
        if panel.SECRET_RE.fullmatch(existing) and _panel_answers(port, existing):
            log.info("existing tray instance detected on port %d; opening browser", port)
            _open_panel_url(_panel_url(port, existing))
        else:
            log.error("panel port %d is held by something that is not this app's panel", port)
            return 1
        return 0

    try:
        import pystray
        import uvicorn
    except Exception:
        log.exception("missing runtime dependency for tray startup")
        return 1

    secret = panel.new_secret()
    key_written = False

    tts_dir = default_tts_root()
    supervisor: ServerSupervisor | None = None
    setup: SetupRunner | None = None
    backup: Backup | None = None
    panel_server: Any = None
    panel_thread: threading.Thread | None = None
    stop_watcher = threading.Event()

    try:
        queue = JobQueue(state_dir / "queue.sqlite3")
        supervisor = ServerSupervisor()
        setup = SetupRunner(tts_dir)
        if sys.platform == "win32":  # the folder dialog is Windows only
            backup = Backup(root, pick=pick_folder)
        settings = panel.PanelSettings(
            secret=secret,
            port=port,
            root=root,
            tts_root=tts_dir,
            server_port=serve.port_from_env(),
            version=_package_version(),
            supervisor=supervisor,
            setup=setup,
            tailnet_identity=cached_tailnet_identity(),
            backup=backup,
        )
        config = uvicorn.Config(
            panel.create_panel(settings),
            host="127.0.0.1",
            port=port,
            ws="none",
            proxy_headers=False,
            server_header=False,
            date_header=False,
            log_config=None,
            access_log=False,
        )
        panel_server = uvicorn.Server(config)
        panel_thread = threading.Thread(target=panel_server.run, daemon=True, name="panel-uvicorn")
        panel_thread.start()

        deadline = time.monotonic() + 3.0
        while (
            not getattr(panel_server, "started", False)
            and panel_thread.is_alive()
            and time.monotonic() < deadline
        ):
            time.sleep(0.02)

        if not getattr(panel_server, "started", False):
            # Another instance won the port between the probe and the bind: leave its
            # panel.key alone and do not start a second server.
            log.error("control panel could not listen on 127.0.0.1:%d", port)
            return 1
        _write_panel_key(key_file, secret)
        key_written = True
        log.info("control panel listening on http://127.0.0.1:%d/", port)
        supervisor.start()
        if backup is not None:
            backup.start()

        url = _panel_url(port, secret)
        if _needs_initial_setup(root, tts_dir):
            _open_panel_url(url)

        def on_open(_icon: Any, _item: Any) -> None:
            _open_panel_url(url)

        def on_toggle_pause(icon: Any, _item: Any) -> None:
            paused = not queue.is_paused()
            queue.set_paused(paused)
            log.info("rendering %s from tray menu", "paused" if paused else "resumed")
            with contextlib.suppress(Exception):
                icon.update_menu()

        def on_restart(_icon: Any, _item: Any) -> None:
            threading.Thread(target=supervisor.restart, daemon=True, name="tray-restart").start()

        def on_quit(icon: Any, _item: Any) -> None:
            log.info("quit requested from tray menu")
            stop_watcher.set()
            setup.close()
            supervisor.close()
            panel_server.should_exit = True
            icon.stop()

        menu = pystray.Menu(
            pystray.MenuItem("Open control panel", on_open, default=True),
            pystray.MenuItem(
                lambda _item: "Resume rendering" if queue.is_paused() else "Pause rendering",
                on_toggle_pause,
                checked=lambda _item: queue.is_paused(),
            ),
            pystray.MenuItem("Restart server", on_restart),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Quit", on_quit),
        )
        icon = pystray.Icon("audiobook-app", _draw_tray_image(), "Audiobooks", menu)

        def watch_pause_state() -> None:
            last = queue.is_paused()
            while not stop_watcher.wait(2.0):
                try:
                    current = queue.is_paused()
                    if current != last:
                        last = current
                        icon.update_menu()
                except Exception:
                    pass

        threading.Thread(target=watch_pause_state, daemon=True, name="tray-menu-sync").start()
        icon.run()
    except Exception:
        log.exception("tray stopped with an error")
        return 1
    finally:
        stop_watcher.set()
        if setup is not None:
            setup.close()
        if backup is not None:
            backup.stop()
        if supervisor is not None:
            supervisor.close()
        if panel_server is not None:
            panel_server.should_exit = True
        if panel_thread is not None:
            panel_thread.join(timeout=3.0)
        if key_written:
            _delete_panel_key(key_file)

    return 0


if __name__ == "__main__":
    sys.exit(main())
