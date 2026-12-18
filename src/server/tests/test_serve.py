"""Certificate refresh: only a changed, valid pair is loaded, on the event loop."""

import asyncio
import shutil
import ssl
import subprocess

import pytest

from audiobook import serve

needs_openssl = pytest.mark.skipif(shutil.which("openssl") is None, reason="openssl CLI needed")


def make_pair(folder, name):
    cert, key = folder / f"{name}.crt", folder / f"{name}.key"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-subj", f"/CN={name}", "-keyout", str(key), "-out", str(cert)],
        check=True, capture_output=True,
    )
    return cert, key


class FakeTailnet:
    def __init__(self, pairs):
        self.pairs = list(pairs)

    def fetch_cert(self, me, tls_dir):
        return self.pairs.pop(0) if len(self.pairs) > 1 else self.pairs[0]


class FakeConfig:
    def __init__(self):
        self.ssl = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.loads = []
        real = self.ssl.load_cert_chain

        def tracked(cert, key):
            self.loads.append(cert)
            real(cert, key)

        self.ssl = type("Ctx", (), {"load_cert_chain": staticmethod(tracked)})()


class Log:
    def info(self, *a): pass
    def exception(self, *a): self.failed = True


def run_refresh(tailnet, config, loaded, rounds):
    async def go():
        task = asyncio.create_task(
            serve._refresh_cert_forever(tailnet, None, None, config, loaded, Log())
        )
        for _ in range(rounds):
            await asyncio.sleep(0.05)
        task.cancel()

    asyncio.run(go())


@needs_openssl
def test_unchanged_cert_is_not_reloaded_and_changed_one_is(tmp_path, monkeypatch):
    monkeypatch.setattr(serve, "CERT_REFRESH", 0.01)
    old = make_pair(tmp_path, "old")
    new = make_pair(tmp_path, "new")
    config = FakeConfig()
    run_refresh(FakeTailnet([old]), config, serve._digest(*old), rounds=3)
    assert config.loads == []
    run_refresh(FakeTailnet([new]), config, serve._digest(*old), rounds=3)
    assert config.loads == [str(new[0])]  # loaded once, then unchanged


@needs_openssl
def test_mismatched_pair_is_never_loaded(tmp_path, monkeypatch):
    monkeypatch.setattr(serve, "CERT_REFRESH", 0.01)
    a = make_pair(tmp_path, "a")
    b = make_pair(tmp_path, "b")
    config = FakeConfig()
    run_refresh(FakeTailnet([(a[0], b[1])]), config, "x", rounds=3)
    assert config.loads == []


def test_port_from_env(monkeypatch):
    monkeypatch.delenv("AUDIOBOOK_PORT", raising=False)
    assert serve.port_from_env() == 8443
    for bad in ("0", "70000", "-1", "8443x", "١"):
        monkeypatch.setenv("AUDIOBOOK_PORT", bad)
        with pytest.raises(ValueError):
            serve.port_from_env()


def test_access_log_drops_query_string():
    import logging

    record = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                               ("1.2.3.4:5", "GET", "/?pair=secret", "1.1", 200), None)
    serve._DropQuery().filter(record)
    assert "secret" not in record.getMessage()
    assert '"GET / HTTP/1.1"' in record.getMessage()


def test_refresh_survives_a_failing_load_and_retries(monkeypatch):
    monkeypatch.setattr(serve, "CERT_REFRESH", 0.02)
    monkeypatch.setattr(serve, "CERT_RETRY", 0.01)
    calls = []

    def fake_fetch(tailnet, me, tls_dir):
        calls.append(1)
        return "c", "k", f"digest{len(calls)}"

    class Ctx:
        def load_cert_chain(self, c, k):
            raise PermissionError("locked by a scanner")

    monkeypatch.setattr(serve, "_fetch_and_check", fake_fetch)
    run_refresh(None, type("C", (), {"ssl": Ctx()})(), "old", rounds=4)
    assert len(calls) >= 3  # kept going after each failure
