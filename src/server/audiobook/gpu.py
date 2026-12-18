"""GPU model hosts: long-lived child processes, one per TTS model, each in its own env.

IndexTTS-2.5 and Qwen3-TTS VoiceDesign pin different `transformers`, so each runs in
its own environment as a child process (`src/server/gpu/*_child.py`) that loads the
model once and answers JSON lines on stdin/stdout. Only one model is on the GPU at a
time: the laptop's card has 12 GB and the desktop already uses about 4 GB.

Requests carry only paths the server built and text from the book; nothing from the
phone reaches a command line.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import subprocess
import sys
import threading
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger(__name__)

CHILD_DIR = Path(__file__).resolve().parents[1] / "gpu"
LOAD_TIMEOUT = 900  # seconds: first load after boot reads 4-5 GB from disk
CALL_TIMEOUT = 300
STOP_WAIT = 10  # seconds a child gets to exit after its stdin closes

_job_handle = None  # Windows job object holding this server and its children


def kill_children_with_this_process() -> bool:
    """Windows: put this process in a job object that kills every member when its last
    handle closes, i.e. when this process ends however it ends. Children (and the venv
    launcher's grandchildren) join the job on creation, so a model child can never
    outlive the server holding GPU memory. Elsewhere a no-op; children still end on
    stdin EOF."""
    global _job_handle
    if sys.platform != "win32" or _job_handle is not None:
        return _job_handle is not None
    import ctypes
    from ctypes import wintypes

    class Basic(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64),
                    ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD),
                    ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t),
                    ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t),
                    ("PriorityClass", wintypes.DWORD),
                    ("SchedulingClass", wintypes.DWORD)]

    class Io(ctypes.Structure):
        _fields_ = [(n, ctypes.c_uint64) for n in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class Extended(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", Basic), ("IoInfo", Io),
                    ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                                 ctypes.c_void_p, wintypes.DWORD]
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.GetCurrentProcess.argtypes = []
    for f in (kernel32.SetInformationJobObject, kernel32.AssignProcessToJobObject,
              kernel32.CloseHandle):
        f.restype = wintypes.BOOL
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        log.warning("gpu: CreateJobObject failed (%d)", ctypes.get_last_error())
        return False
    info = Extended()
    info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    ok = kernel32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)) \
        and kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess())
    if not ok:
        log.warning("gpu: job object not set up (%d); children end on stdin EOF only",
                    ctypes.get_last_error())
        kernel32.CloseHandle(job)
        return False
    _job_handle = job  # never closed: the kernel closes it when this process ends
    return True


class GpuError(Exception):
    """`code`: gpu_memory, tts_error, load_failed, crashed, timeout, no_env."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class ModelSpec:
    name: str  # "design" or "index"
    python: Path
    script: Path
    cwd: Path


def default_specs(tts_root: Path | None = None) -> dict[str, ModelSpec]:
    root = Path(os.environ.get("AUDIOBOOK_TTS_ROOT", tts_root or Path.home() / "tts"))
    scripts = "Scripts" if os.name == "nt" else "bin"
    exe = "python.exe" if os.name == "nt" else "python"
    index_dir = root / "index-tts"
    design_dir = root / "qwen3-tts"
    return {
        "design": ModelSpec("design", design_dir / ".venv" / scripts / exe,
                            CHILD_DIR / "design_child.py", design_dir),
        "index": ModelSpec("index", index_dir / ".venv" / scripts / exe,
                           CHILD_DIR / "index_child.py", index_dir),
    }


class ModelHost:
    def __init__(self, spec: ModelSpec, log_dir: Path):
        self.spec = spec
        self.log_path = log_dir / f"gpu-{spec.name}.log"
        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue = queue.Queue()
        self._next_id = 0
        # Guards _proc and _closed. A call holds it only to start or to swap the child,
        # never while waiting for the model, so stop() from another thread is not blocked.
        self._lock = threading.Lock()
        self._closed = False

    @property
    def running(self) -> bool:
        proc = self._proc
        return proc is not None and proc.poll() is None

    def _start(self) -> tuple[subprocess.Popen, queue.Queue]:
        """The running child and its output queue; starts one if needed."""
        with self._lock:
            if self._closed:
                raise GpuError("crashed")  # shutting down: no new child
            if self._proc is not None and self._proc.poll() is None:
                return self._proc, self._lines
            if not self.spec.python.is_file():
                raise GpuError("no_env")
            env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1")
            flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            try:
                with open(self.log_path, "ab") as logfile:  # the child keeps its own handle
                    proc = subprocess.Popen(
                        [str(self.spec.python), "-u", str(self.spec.script)],
                        cwd=self.spec.cwd, env=env, stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, stderr=logfile, creationflags=flags)
            except OSError:
                log.exception("gpu: cannot start the %s child", self.spec.name)
                raise GpuError("load_failed") from None
            lines: queue.Queue = queue.Queue()
            self._proc, self._lines = proc, lines
        threading.Thread(target=self._read, args=(proc, lines), daemon=True,
                         name=f"gpu-{self.spec.name}-out").start()
        reply = self._wait(proc, lines, LOAD_TIMEOUT)
        if not reply.get("ready"):
            self._end(proc)
            raise GpuError("gpu_memory" if reply.get("error") == "gpu_memory" else "load_failed")
        log.info("gpu: %s model loaded", self.spec.name)
        return proc, lines

    def start(self) -> None:
        self._start()

    @staticmethod
    def _read(proc: subprocess.Popen, lines: queue.Queue) -> None:
        try:
            for raw in proc.stdout:
                lines.put(raw)
        except (OSError, ValueError):
            pass
        finally:
            lines.put(None)  # the child closed its output: it ended
            try:
                proc.stdout.close()
            except OSError:
                pass

    def _wait(self, proc: subprocess.Popen, lines: queue.Queue, timeout: float) -> dict:
        try:
            raw = lines.get(timeout=timeout)
        except queue.Empty:
            self._end(proc, kill=True)
            raise GpuError("timeout") from None
        if raw is None:
            self._end(proc, kill=True)
            raise GpuError("crashed")
        try:
            message = json.loads(raw)
        except ValueError:
            self._end(proc, kill=True)
            raise GpuError("crashed") from None
        return message if isinstance(message, dict) else {}

    def call(self, request: dict, timeout: float = CALL_TIMEOUT) -> dict:
        proc, lines = self._start()
        self._next_id += 1
        message = {**request, "id": self._next_id}
        try:
            proc.stdin.write((json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8"))
            proc.stdin.flush()
        except (OSError, ValueError):
            self._end(proc, kill=True)
            raise GpuError("crashed") from None
        reply = self._wait(proc, lines, timeout)
        if reply.get("id") != self._next_id:
            self._end(proc, kill=True)
            raise GpuError("crashed")
        if not reply.get("ok"):
            code = reply.get("error")
            raise GpuError(code if code in ("gpu_memory", "tts_error") else "tts_error")
        return reply

    def _end(self, proc: subprocess.Popen, kill: bool = False) -> None:
        """End this child; clears _proc only if it still points at it."""
        with self._lock:
            if self._proc is proc:
                self._proc = None
        try:
            proc.stdin.close()
        except (OSError, ValueError):
            pass
        if not kill:
            try:
                proc.wait(timeout=STOP_WAIT)
                return
            except subprocess.TimeoutExpired:
                pass
        proc.kill()
        try:
            proc.wait(timeout=STOP_WAIT)
        except subprocess.TimeoutExpired:
            log.error("gpu: %s child %s did not die", self.spec.name, proc.pid)

    def stop(self, kill: bool = False) -> None:
        """Unload the model (frees its GPU memory). kill: do not wait for a clip to end."""
        with self._lock:
            proc = self._proc
        if proc is not None:
            self._end(proc, kill)
            log.info("gpu: %s model unloaded", self.spec.name)

    def close(self) -> None:
        """For shutdown: no new child from now on, and the current one is killed."""
        with self._lock:
            self._closed = True
        self.stop(kill=True)


class Gpu:
    """Both hosts; using one stops the other first, so one model is loaded at a time."""

    def __init__(self, specs: dict[str, ModelSpec], log_dir: Path):
        self.hosts = {name: ModelHost(spec, log_dir) for name, spec in specs.items()}
        kill_children_with_this_process()

    def call(self, name: str, request: dict) -> dict:
        for other, host in self.hosts.items():
            if other != name and host.running:
                host.stop()
        return self.hosts[name].call(request)

    def stop_all(self) -> None:
        for host in self.hosts.values():
            host.stop()

    def close(self) -> None:
        for host in self.hosts.values():
            host.close()
