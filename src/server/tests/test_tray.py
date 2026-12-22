"""Tray supervisor, setup runner and tailnet cache (audiobook/tray.py), without a GUI."""

import subprocess
import sys
import time

import pytest

from audiobook import tray

SLEEP = [sys.executable, "-c", "import time; time.sleep(60)"]
CRASH = [sys.executable, "-c", "raise SystemExit(3)"]


@pytest.fixture(autouse=True)
def reap_children(monkeypatch):
    """Every supervisor and setup runner a test makes is closed afterwards, and every
    child started is ended and waited for, even when the test failed before its close()
    or never closed it."""
    started, owners = [], []

    class Tracked(subprocess.Popen):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            started.append(self)

    def tracking(cls):
        real = cls.__init__

        def init(self, *args, **kwargs):
            real(self, *args, **kwargs)
            owners.append(self)
        monkeypatch.setattr(cls, "__init__", init)

    monkeypatch.setattr(tray.subprocess, "Popen", Tracked)
    tracking(tray.ServerSupervisor)
    tracking(tray.SetupRunner)
    yield
    for owner in owners:
        owner.close()
    # A setup runner starts its child on a thread of its own, possibly only now: closed,
    # it ends that child at once, and it stops "running" once the child was waited for.
    deadline = time.monotonic() + 10
    for owner in owners:
        while (isinstance(owner, tray.SetupRunner) and owner.status()["state"] == "running"
               and time.monotonic() < deadline):
            time.sleep(0.02)
    for proc in started:
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=10)


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def wait_exit(sup):
    proc = sup._proc
    if proc is not None:
        proc.wait(timeout=10)


def make(command, token="t", clock=None):
    box = {"token": token}
    sup = tray.ServerSupervisor(command=command, token_loader=lambda: box["token"],
                                clock=clock or Clock(), poll_interval=3600)
    return sup, box


def test_waits_for_a_token_then_starts():
    clock = Clock()
    sup, box = make(SLEEP, token=None, clock=clock)
    try:
        sup.start()
        assert sup.status()["state"] == "waiting_for_token"
        box["token"] = "t"
        sup._tick()  # before the recheck time: still waiting
        assert sup.status()["state"] == "waiting_for_token"
        clock.now += tray.TOKEN_RECHECK_SECONDS
        sup._tick()
        assert sup.status()["state"] == "starting"
        clock.now += tray.STARTING_WINDOW_SECONDS
        sup._tick()
        assert sup.status()["state"] == "running"
    finally:
        sup.close()
    assert sup.status()["state"] == "stopped"


def test_fast_crashes_back_off_then_stay_failed():
    clock = Clock()
    sup, _ = make(CRASH, clock=clock)
    try:
        sup.start()
        for delay in tray.CRASH_BACKOFF_SECONDS:
            wait_exit(sup)
            sup._tick()
            assert sup.status()["state"] == "failed"
            clock.now += delay - 0.5
            sup._tick()
            assert sup._proc is None  # not yet
            clock.now += 0.5
            sup._tick()
            assert sup.status()["state"] == "starting"
        wait_exit(sup)
        sup._tick()
        assert sup.status()["state"] == "failed" and sup._retry_at is None
        clock.now += 10_000
        sup._tick()
        assert sup._proc is None
        sup.start()  # the user's start resets the back-off
        assert sup.status()["state"] == "starting"
    finally:
        sup.close()


def test_stop_ends_the_child_and_restart_starts_a_new_one():
    sup, _ = make(SLEEP)
    try:
        sup.start()
        first = sup._proc
        sup.restart()
        assert first.poll() is not None
        assert sup._proc is not None and sup._proc is not first
        sup.stop()
        assert sup.status()["state"] == "stopped" and sup._proc is None
        sup._tick()  # nothing happens while stopped
        assert sup._proc is None
    finally:
        sup.close()


def test_setup_runner_collects_lines_and_state():
    script = "import sys; print('[step] one'); print('[step] two'); sys.exit(int(sys.argv[1]))"
    for code, final in ((0, "done"), (1, "failed")):
        runner = tray.SetupRunner(command=[sys.executable, "-c", script, str(code)])
        assert runner.start() is True
        deadline = time.monotonic() + 10
        while runner.status()["state"] == "running" and time.monotonic() < deadline:
            time.sleep(0.02)
        status = runner.status()
        assert status == {"state": final, "lines": ["[step] one", "[step] two"]}


def test_setup_runner_refuses_a_second_run():
    runner = tray.SetupRunner(command=[sys.executable, "-c", "import time; time.sleep(2)"])
    assert runner.start() is True
    assert runner.start() is False


def test_tailnet_cache():
    calls = []
    clock = Clock()

    class Me:
        dns_name, ip = "laptop.example.ts.net", "100.101.102.103"

    def loader():
        calls.append(1)
        if len(calls) == 3:
            raise RuntimeError("down")
        return Me

    get = tray.cached_tailnet_identity(loader, clock=clock)
    assert get() == ("laptop.example.ts.net", "100.101.102.103")
    assert get() and len(calls) == 1
    clock.now += tray.TAILNET_CACHE_SECONDS
    get()
    clock.now += tray.TAILNET_CACHE_SECONDS
    with pytest.raises(RuntimeError):
        get()
    with pytest.raises(RuntimeError):
        get()  # the error is cached too
    assert len(calls) == 3


def test_no_start_after_close():
    sup, _ = make(SLEEP)
    sup.close()
    sup.start()  # e.g. a restart thread that lost the race with Quit
    assert sup._proc is None and sup.status()["state"] == "stopped"


def test_close_ends_a_running_setup():
    runner = tray.SetupRunner(command=[sys.executable, "-c", "import time; print('x', flush=True); time.sleep(60)"])
    assert runner.start() is True
    deadline = time.monotonic() + 10
    while runner._proc is None and time.monotonic() < deadline:
        time.sleep(0.02)
    proc = runner._proc
    runner.close()
    assert proc.poll() is not None
    assert runner.start() is False


def test_a_child_that_cannot_be_terminated_is_still_killed():
    calls = []

    class Child:
        pid = 1

        def poll(self):
            return None

        def terminate(self):
            raise PermissionError("denied")

        def wait(self, timeout):
            calls.append("wait")
            if "kill" not in calls:
                raise tray.subprocess.TimeoutExpired("serve", timeout)

        def kill(self):
            calls.append("kill")

    tray._stop_process(Child(), timeout=0.01)
    assert calls == ["wait", "kill", "wait"]
