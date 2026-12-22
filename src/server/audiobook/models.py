"""The language model for speaker labelling and its API keys, as the clients set them.

One set of routes under /api/models, for the phone's server (app.py, behind the access
token) and for the control panel on this computer (panel.py, behind its secret). The two
are separate processes on the same files, so nothing is remembered between requests.

A service can have several keys; one of them is in use. The secrets are only in the
system's keyring (Windows Credential Manager), one entry per key; `model-keys.sqlite3`
holds what is needed to list them: a name, a date, which one is in use, and the entry's
name. Secrets go one way: no route returns a key or a part of one. A key belongs to its
service, the user's own model's to scheme, host and port of the address
(Provider.key_user), so no change of settings sends a stored key elsewhere.

A key saved before there could be several (an entry named just `<service>-api-key`)
joins the list by itself.
"""

from __future__ import annotations

import logging
import secrets
import sqlite3
import threading
from collections.abc import Callable
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, Body
from fastapi.responses import JSONResponse

from . import attribution, providers
from .providers import KEYRING_SERVICE, AttributionError, Model, Provider

log = logging.getLogger(__name__)

KEYS_FILE = "model-keys.sqlite3"
MAX_KEYS = 20  # per service
KEY_NAME_MAX = 40
KEY_MIN_CHARS = 20  # the known services' keys are all longer; a relay's may be short
TEST_TIMEOUT = 60  # seconds, unless the user's own model asks for longer
TEST_TIMEOUT_MAX = 300

_SCHEMA = """
CREATE TABLE IF NOT EXISTS keys (
    id TEXT PRIMARY KEY,
    service TEXT NOT NULL,
    entry TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    added TEXT,
    active INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS keys_one_active ON keys (service) WHERE active;
"""


class ModelError(Exception):
    """Answered as {"error": code} with this status."""

    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


class Keys:
    """The API keys. get, set and delete are keyring's functions; tests pass fakes."""

    def __init__(self, state_dir: Path, get: Callable[[str, str], str | None] | None = None,
                 set: Callable[[str, str, str], None] | None = None,
                 delete: Callable[[str, str], None] | None = None):
        if get is None or set is None or delete is None:
            import keyring

            get, set, delete = get or keyring.get_password, set or keyring.set_password, delete or keyring.delete_password
        self.path = Path(state_dir) / KEYS_FILE
        self._get, self._set, self._delete = get, set, delete

    def _connect(self) -> sqlite3.Connection:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.executescript(_SCHEMA)
        return db

    def _rows(self, db: sqlite3.Connection, provider: Provider) -> list[sqlite3.Row]:
        """The service's keys that the keyring still has, oldest first."""
        service = provider.key_user
        query = "SELECT * FROM keys WHERE service = ? ORDER BY added IS NOT NULL, added, rowid"
        rows = db.execute(query, (service,)).fetchall()
        kept = [r for r in rows if self._get(KEYRING_SERVICE, r["entry"])]
        if any(r["entry"] == service for r in rows) or not self._get(KEYRING_SERVICE, service):
            return kept
        # Saved before there could be several. In use unless another one is (one that is
        # gone from the keyring does not count).
        with db:
            db.execute("BEGIN IMMEDIATE")  # the server and the tray may both be here
            rows = db.execute(query, (service,)).fetchall()
            if any(r["entry"] == service for r in rows):  # the other one was first
                return [r for r in rows if self._get(KEYRING_SERVICE, r["entry"])]
            first = not any(r["active"] and self._get(KEYRING_SERVICE, r["entry"]) for r in rows)
            if first:
                db.execute("UPDATE keys SET active = 0 WHERE service = ?", (service,))
            db.execute("INSERT OR IGNORE INTO keys (id, service, entry, name, active) VALUES (?, ?, ?, '', ?)",
                       (secrets.token_hex(6), service, service, first))
        return [r for r in db.execute(query, (service,)) if self._get(KEYRING_SERVICE, r["entry"])]

    def list(self, provider: Provider) -> list[dict]:
        with closing(self._connect()) as db:
            return [{"id": r["id"], "name": r["name"], "added": r["added"], "active": bool(r["active"])}
                    for r in self._rows(db, provider)]

    def load(self, provider: Provider) -> str:
        """The key in use; AttributionError("no_key") when there is none."""
        try:
            with closing(self._connect()) as db:
                entry = next((r["entry"] for r in self._rows(db, provider) if r["active"]), None)
        except Exception as exc:  # noqa: BLE001 - any backend failure means no usable key
            log.warning("models: the keys cannot be read (%s)", type(exc).__name__)
            entry = None
        if entry is None:
            raise AttributionError("no_key", fatal=True)
        return providers.load_key(entry, self._get)

    def add(self, provider: Provider, key: str, name: str) -> None:
        """Keep one more key and use it from now on; the others stay."""
        service, id = provider.key_user, secrets.token_hex(6)
        entry = f"{service}#{id}"
        with closing(self._connect()) as db:
            if len(self._rows(db, provider)) >= MAX_KEYS:
                raise ModelError(409, "too_many_keys")
            # The row first: a secret without one could never be seen or deleted again, a
            # row without a secret is just not listed.
            with db:
                db.execute("INSERT INTO keys (id, service, entry, name, added) VALUES (?, ?, ?, ?, ?)",
                           (id, service, entry, name, datetime.now(timezone.utc).isoformat(timespec="seconds")))
            try:
                self._set(KEYRING_SERVICE, entry, key)
                saved = self._get(KEYRING_SERVICE, entry) == key
            except Exception as exc:  # noqa: BLE001 - its text could repeat what was stored
                log.warning("models: the keyring took no key (%s)", type(exc).__name__)
                saved = False
            if not saved:
                raise ModelError(500, "key_not_saved")
        self.use(id)

    def _find(self, db: sqlite3.Connection, id: str) -> sqlite3.Row:
        row = db.execute("SELECT * FROM keys WHERE id = ?", (id,)).fetchone()
        if row is None:
            raise ModelError(404, "no_such_key")
        return row

    def use(self, id: str) -> None:
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")  # the key cannot go between the look and the change
            row = self._find(db, id)
            if not self._get(KEYRING_SERVICE, row["entry"]):
                raise ModelError(404, "no_such_key")  # and the one in use stays
            db.execute("UPDATE keys SET active = 0 WHERE service = ?", (row["service"],))
            db.execute("UPDATE keys SET active = 1 WHERE id = ?", (id,))

    def delete(self, id: str) -> None:
        """Remove a key for good. When it was in use none is until the user picks one:
        another key may belong to an account that should not pay."""
        with closing(self._connect()) as db:
            entry = self._find(db, id)["entry"]
            try:
                self._delete(KEYRING_SERVICE, entry)
            except Exception as exc:  # noqa: BLE001 - also raised when it is already gone
                log.warning("models: deleting a key: %s", type(exc).__name__)
            try:
                gone = not self._get(KEYRING_SERVICE, entry)
            except Exception:  # noqa: BLE001
                gone = False
            if not gone:
                raise ModelError(500, "key_not_deleted")
            with db:
                db.execute("DELETE FROM keys WHERE id = ?", (id,))


# A made-up paragraph for the test request: the whole path is tried, answer included.
_TEST_LINE = "“船什么时候到？”阿澈问老陈。"
_TEST_TEXT = attribution.ChapterText(1, [_TEST_LINE], False, [attribution.quote_spans(_TEST_LINE)])


def try_model(client) -> str | None:
    """None when the model labels a made-up line; else the error code. Costs a fraction
    of a cent."""
    part = _TEST_TEXT.parts()[0]
    try:
        answer = client.complete(attribution.SYSTEM_PROMPT,
                                 attribution.user_message([], {}, part, 1, 1), lambda _seconds: True)
        _, labels = attribution.parse_answer(answer.content, part.markers)
    except AttributionError as exc:
        return exc.code
    return None if labels.get(part.markers[0], {}).get("speaker") else "bad_response"


def test_client(key: str, model: Model) -> providers.ChatClient:
    return providers.ChatClient(key, model=model, retry_waits=(),
                                timeout=min(model.timeout or TEST_TIMEOUT, TEST_TIMEOUT_MAX))


class ModelDesk:
    def __init__(self, state_dir: Path, keys: Keys, client: Callable[[str, Model], object] = test_client):
        self.state_dir = Path(state_dir)
        self.keys = keys
        self._client = client  # for the test request
        self._testing = threading.Lock()

    def client(self, model: Model) -> providers.ChatClient:
        """For a labelling job: with the key that is in use when the job starts."""
        return providers.ChatClient(self.keys.load(model.provider), model=model)

    def status(self) -> dict:
        chosen = providers.read_choice(self.state_dir)
        custom = providers.read_custom(self.state_dir)
        if chosen.provider.id == providers.CUSTOM:  # as in `custom`, should it have changed in between
            chosen = custom[0] if custom else providers.DEFAULT
        choices = [*providers.MODELS, *([custom[0]] if custom else [])]
        services = {m.provider.id: m.provider for m in choices}
        return {"provider": chosen.provider.id, "id": chosen.id,
                "choices": [m.describe() for m in choices],
                "keys": {id: self.keys.list(p) for id, p in services.items()},
                "custom": custom and custom[1]}

    def name_key(self, model: dict) -> None:
        """Add to a described model which key would pay ("api_key"; None: there is none
        yet). Left out when the keyring cannot be read: a book's page needs no keyring."""
        custom = providers.read_custom(self.state_dir) if model["provider"] == providers.CUSTOM else None
        provider = custom[0].provider if custom else providers.PROVIDERS.get(model["provider"])
        if provider is None:
            return
        try:
            model["api_key"] = next((k for k in self.keys.list(provider) if k["active"]), None)
        except Exception as exc:  # noqa: BLE001 - any backend failure
            log.warning("models: the keys cannot be read (%s)", type(exc).__name__)

    def _named(self, body: dict) -> Model:
        model = providers.find(body.get("provider"), body.get("id"), self.state_dir)
        if model is None:
            raise ModelError(400, "bad_model")
        return model

    def choose(self, body: dict) -> dict:
        """For books started from now on; a book under way keeps its model."""
        providers.write_choice(self.state_dir, self._named(body))
        return self.status()

    def set_custom(self, body: dict) -> dict:
        """Save the user's own model and choose it. Books that use it follow the change."""
        try:
            model = providers.write_custom(self.state_dir, body)
        except providers.BadCustom as exc:
            raise ModelError(400, str(exc)) from None
        providers.write_choice(self.state_dir, model)
        return self.status()

    def add_key(self, body: dict) -> dict:
        service, key, name = body.get("provider"), body.get("key"), body.get("name")
        fits = providers.usable_key(key)
        if service == providers.CUSTOM:
            custom = providers.read_custom(self.state_dir)
            provider = custom and custom[0].provider
            if provider and body.get("url") != provider.url:
                raise ModelError(409, "address_changed")  # typed for another address
        else:
            provider = providers.PROVIDERS.get(service) if isinstance(service, str) else None
            fits = fits and len(key) >= KEY_MIN_CHARS
        if provider is None:
            raise ModelError(400, "bad_model")
        if not fits:
            raise ModelError(400, "bad_key")
        name = "" if name is None else name
        if not isinstance(name, str) or len(name := name.strip()) > KEY_NAME_MAX or not name.isprintable():
            raise ModelError(400, "bad_key_name")
        # Pasted into the wrong field, where it is cut to the field's length: names are
        # stored and shown in the open.
        part = min(len(key), 12)
        if any(key[i:i + part] in name for i in range(len(key) - part + 1)):
            raise ModelError(400, "bad_key_name")
        self.keys.add(provider, key, name)
        return self.status()

    def test(self, body: dict) -> dict:
        """One small paid request with the key in use. {"error": None} when it worked."""
        model = self._named(body)
        if not self._testing.acquire(blocking=False):
            raise ModelError(409, "test_running")
        try:
            return {"error": try_model(self._client(self.keys.load(model.provider), model))}
        except AttributionError as exc:
            return {"error": exc.code}
        finally:
            self._testing.release()


def router(desk: ModelDesk, write: list) -> APIRouter:
    """`write`: extra checks (dependencies) for every route that changes something."""
    api = APIRouter(prefix="/models")

    def answer(work: Callable, *args):
        try:
            return work(*args)
        except ModelError as exc:
            return JSONResponse({"error": exc.code}, status_code=exc.status)

    @api.get("")
    def status():
        return desk.status()

    @api.post("/choose", dependencies=write)
    def choose(body: dict = Body(...)):
        return answer(desk.choose, body)

    @api.post("/custom", dependencies=write)
    def custom(body: dict = Body(...)):
        return answer(desk.set_custom, body)

    @api.post("/keys", dependencies=write)
    def add_key(body: dict = Body(...)):
        return answer(desk.add_key, body)

    @api.post("/keys/{id}/use", dependencies=write)
    def use_key(id: str):
        return answer(lambda: (desk.keys.use(id), desk.status())[1])

    @api.post("/keys/{id}/delete", dependencies=write)
    def delete_key(id: str):
        return answer(lambda: (desk.keys.delete(id), desk.status())[1])

    @api.post("/test", dependencies=write)
    def test(body: dict = Body(...)):
        return answer(desk.test, body)

    return api
