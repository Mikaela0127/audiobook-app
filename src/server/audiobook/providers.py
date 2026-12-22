"""The language-model services that can label speakers, and the client that calls them.

Most take the same chat-completions request, Claude its own Messages request; a preset
holds what differs: the address, the format, the model, extra request fields, and the
price. The user picks one on the phone or in the local control panel
(`<state dir>/attribution.json`), or describes a model of their own there
(`custom-model.json`: a relay, another service, a model on this computer). The API keys
are in Windows Credential Manager (models.py), read by the server process for each job;
the custom service's are filed under its address, so a changed address never gets them.

A key is sent only in a header to its own service (https, or this computer; no proxy, no
redirect) and never logged, stored, or put into an exception.
"""

from __future__ import annotations

import http.client
import ipaddress
import json
import logging
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from .library import _retry_on_lock, _write_json

log = logging.getLogger(__name__)

KEYRING_SERVICE = "audiobook-app"
KEY_MAX_CHARS = 512
CHOICE_FILE = "attribution.json"
CUSTOM_FILE = "custom-model.json"

CALL_TIMEOUT = 300  # seconds per socket read; a chapter takes about 5 s without thinking
CALL_DEADLINE = 600  # seconds for a whole answer
ERROR_DEADLINE = 10  # seconds for the body of an error
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
RETRY_WAITS = (10, 30, 60)  # seconds before each retry of a busy or unreachable API
CHUNK_CHARS = 8000  # one request covers at most this much text, cut at paragraphs
MAX_USAGE_TOKENS = 10**8  # a token count above this in an answer is not believed


class AttributionError(Exception):
    """`code` is shown in the UI. A fatal error stops the job (no key, rejected key, no
    balance, API unreachable); any other error fails only the chapter being labelled."""

    def __init__(self, code: str, fatal: bool, usage: dict | None = None):
        super().__init__(code)
        self.code = code
        self.fatal = fatal
        self.usage = usage or {}  # tokens the failed request still cost


# --- presets --------------------------------------------------------------------------


CUSTOM = "custom"  # the provider id, and the model id, of the user's own model


@dataclass(frozen=True)
class Provider:
    id: str
    name: str
    url: str  # of the endpoint, complete
    currency: str
    offpeak: bool = False  # half price outside DeepSeek's peak hours
    format: str = "chat"  # or "messages": Claude's

    @property
    def key_user(self) -> str:
        """What the service's keys are filed under in Credential Manager. The custom
        service's holds the address, so its keys cannot follow a change of address."""
        if self.id == CUSTOM:
            return f"{self.id}-api-key@{urllib.parse.urlsplit(self.url)._replace(path='').geturl()}"
        return f"{self.id}-api-key"


@dataclass(frozen=True)
class Model:
    provider: Provider
    id: str
    name: str
    # Per 1M tokens, at peak: input read from the cache, input, input written to the
    # cache, output (thinking included).
    price: tuple[float, float, float, float]
    # At peak, per 1,000 characters of book text, with a quarter added. A book with a
    # hundred or more characters costs more.
    # 0: the price is not known.
    per_1k_chars: float
    # Percent of spoken lines given to the right person in two made-up stories: one of
    # ordinary difficulty, one that seldom says who speaks. Means of 2 or 3 runs. None: untested.
    accuracy: tuple[int, int] | None
    fields: dict = field(default_factory=dict, hash=False)  # added to the request
    wire: str = ""  # the model's name in the request, when it is not `id`
    chunk_chars: int | None = None  # text per request; None: CHUNK_CHARS
    timeout: int | None = None  # seconds for an answer; None: CALL_TIMEOUT and CALL_DEADLINE

    @property
    def wire_id(self) -> str:
        return self.wire or self.id

    @property
    def key(self) -> str:
        return f"{self.provider.id}/{self.id}"

    def describe(self) -> dict:
        """What the clients show about it."""
        return {"provider": self.provider.id, "provider_name": self.provider.name, "id": self.id,
                "key": self.key, "name": self.name, "currency": self.provider.currency,
                "per_1k_chars": self.per_1k_chars,
                "accuracy": self.accuracy and list(self.accuracy), "has_offpeak": self.provider.offpeak}


DEEPSEEK = Provider("deepseek", "DeepSeek", "https://api.deepseek.com/chat/completions", "CNY",
                    offpeak=True)
OPENAI = Provider("openai", "OpenAI", "https://api.openai.com/v1/chat/completions", "USD")
GEMINI = Provider("gemini", "Gemini",
                  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "USD")

CLAUDE = Provider("claude", "Claude", "https://api.anthropic.com/v1/messages", "USD", format="messages")

_JSON = {"response_format": {"type": "json_object"}}
# Prices read 2026-12-22. OpenAI and Gemini 4 models take no temperature here (some of
# them reject or ignore it). Gemini's compatible endpoint does not document JSON mode, so
# it is not asked for; the prompt asks for JSON and _unfence() drops a code fence. Claude
# 5.x rejects a temperature, and thinks a little even at low effort (within max_tokens).
CLAUDE_MAX_TOKENS = 32_000
_CLAUDE = {"max_tokens": CLAUDE_MAX_TOKENS, "output_config": {"effort": "low"}}
MODELS = (
    # Measured on two chapters (9,409 characters): 0.0033 and 0.0045 CNY per 1,000.
    Model(DEEPSEEK, "deepseek-flash", "DeepSeek Flash", (0.04, 2.0, 2.0, 8.0), 0.005, (100, 93),
          {**_JSON, "temperature": 0, "thinking": {"type": "disabled"}}),
    # The other estimates: DeepSeek's tokens on real chapters, times how many more or fewer
    # each model used on the made-up test stories, times its price.
    Model(GEMINI, "gemini-helium", "Gemini Helium", (0.075, 1.5, 1.5, 7.5), 0.008, (100, 99),
          {"reasoning_effort": "low"}),
    Model(OPENAI, "gpt-6-luna", "GPT-6 Luna", (0.01, 0.1, 0.125, 0.5), 0.0003, (99, 78),
          {**_JSON, "reasoning_effort": "none", "store": False}),
    Model(OPENAI, "gpt-6.1-terra", "GPT-6.1 Terra", (0.05, 1.0, 1.25, 5.0), 0.0025, (100, 98),
          {**_JSON, "reasoning_effort": "none", "store": False}),
    Model(CLAUDE, "claude-sonnet-5-6", "Claude Sonnet 5.6", (0.1, 2.0, 2.5, 10.0), 0.009, (100, 99), _CLAUDE),
    Model(CLAUDE, "claude-haiku-5-5", "Claude Haiku 5.5", (0.01, 0.1, 0.125, 0.5), 0.0009, (100, 94), _CLAUDE),
)
DEFAULT = MODELS[0]
PROVIDERS = {m.provider.id: m.provider for m in MODELS}

# --- the user's own model -------------------------------------------------------------

LOCAL_HOSTS = ("localhost", "127.0.0.1", "[::1]")
CUSTOM_PATHS = {"chat": "/chat/completions", "messages": "/messages"}
RESERVED_FIELDS = ("model", "messages", "system", "stream")
# DeepSeek's tokens per character on real chapters (input, output), and what is added.
TOKENS_PER_CHAR, MARGIN = (1.23, 0.19), 1.25


class BadCustom(ValueError):
    """str(): `custom_` and the setting that cannot be used, for the UI."""


def custom_url(text, format: str) -> str:
    """The complete address. A bare host or one ending in /v1 gets the format's usual path."""
    try:
        if not (isinstance(text, str) and len(text) <= 300 and text.isascii() and text.isprintable()):
            raise ValueError
        parts = urllib.parse.urlsplit(text.strip())
        host, port, path = parts.hostname, parts.port, parts.path.rstrip("/")
        if ":" in (host or ""):
            host = f"[{ipaddress.IPv6Address(host)}]"
        elif not re.fullmatch(r"[a-z0-9._-]*[a-z0-9_-]", host or ""):
            raise ValueError
        if (port == 0 or not re.fullmatch(r"[\w/.:~%-]*", path)
                or parts.username is not None or parts.query or parts.fragment
                or not (parts.scheme == "https" or (parts.scheme == "http" and host in LOCAL_HOSTS))):
            raise ValueError
    except ValueError:
        raise BadCustom("custom_url") from None
    if not path:
        path = "/v1"
    for other in CUSTOM_PATHS.values():  # only the format was changed: its path goes along
        if re.search(rf"/v\d+{other}$", path):
            path = path.removesuffix(other)
    if re.search(r"/v\d+$", path):
        path += CUSTOM_PATHS[format]
    url = f"{parts.scheme}://{host}{f':{port}' if port is not None else ''}{path}"
    if len(url) > 300:  # it is read back through this function
        raise BadCustom("custom_url")
    return url


def custom_model(data) -> Model:
    """The model described by the clients' form or by the file; BadCustom if it cannot be used."""
    if not isinstance(data, dict):
        raise BadCustom("custom_url")

    def text(key: str, most: int, needed: bool = False) -> str:
        value = "" if data.get(key) is None else data[key]
        if not isinstance(value, str) or len(value := value.strip()) > most or not value.isprintable() or (
                needed and not value):
            raise BadCustom("custom_" + key)
        return value

    def number(key: str, low: float, high: float, whole: bool = False):
        value = data.get(key)
        if value is None:
            return None
        if type(value) not in ((int,) if whole else (int, float)) or not low <= value <= high:
            raise BadCustom("custom_" + key)
        return value

    format = data.get("format")
    if not isinstance(format, str) or format not in CUSTOM_PATHS:
        raise BadCustom("custom_format")
    url = custom_url(data.get("url"), format)
    wire = text("model", 120, needed=True)
    name = text("name", 40) or urllib.parse.urlsplit(url).hostname
    temperature, max_tokens = number("temperature", 0, 2), number("max_tokens", 256, 200_000, whole=True)
    extra = data.get("fields")
    extra = {} if extra is None else extra
    try:
        ok = (isinstance(extra, dict) and not any(k in extra for k in RESERVED_FIELDS)
              and len(json.dumps(extra, allow_nan=False, ensure_ascii=False).encode("utf-8")) <= 4000)
    except (ValueError, RecursionError):
        ok = False
    if not ok:
        raise BadCustom("custom_fields")
    fields = {}
    if temperature is not None:
        fields["temperature"] = temperature
    if max_tokens is not None or format == "messages":  # Claude's format requires it
        fields["max_tokens"] = max_tokens or CLAUDE_MAX_TOKENS
    fields.update(extra)
    currency = "USD" if data.get("currency") is None else data["currency"]
    if currency not in ("CNY", "USD"):
        raise BadCustom("custom_price")
    price_in, price_out = number("price_in", 0, 10_000), number("price_out", 0, 10_000)
    if (price_in is None) != (price_out is None):
        raise BadCustom("custom_price")
    price_in, price_out = price_in or 0, price_out or 0
    estimate = (TOKENS_PER_CHAR[0] * price_in + TOKENS_PER_CHAR[1] * price_out) * MARGIN / 1000
    return Model(Provider(CUSTOM, name, url, currency, format=format), CUSTOM, f"{wire} ({name})",
                 (price_in, price_in, price_in, price_out), float(f"{estimate:.2g}"), None, fields, wire,
                 number("chunk_chars", 1000, CHUNK_CHARS, whole=True),
                 number("timeout", 30, 1800, whole=True))


CUSTOM_SETTINGS = ("name", "format", "url", "model", "temperature", "max_tokens", "fields", "chunk_chars",
                   "timeout", "currency", "price_in", "price_out")


def read_custom(state_dir: Path) -> tuple[Model, dict] | None:
    """The user's own model and its settings as saved; None when there is none."""
    try:
        data = json.loads(_retry_on_lock((state_dir / CUSTOM_FILE).read_text, "utf-8"))
        return custom_model(data), {k: data.get(k) for k in CUSTOM_SETTINGS}
    except FileNotFoundError:
        return None
    except (OSError, ValueError, RecursionError):
        log.warning("attribution: %s cannot be used", CUSTOM_FILE)
        return None


def write_custom(state_dir: Path, data) -> Model:
    model = custom_model(data)
    state_dir.mkdir(parents=True, exist_ok=True)
    _write_json(state_dir / CUSTOM_FILE, {"version": 1, **{k: data.get(k) for k in CUSTOM_SETTINGS},
                                          "url": model.provider.url})
    return model


# --- which model ----------------------------------------------------------------------


def find(provider, model, state_dir: Path | None = None) -> Model | None:
    """A preset, or with the state folder also the user's own model."""
    if state_dir is not None and provider == CUSTOM and model == CUSTOM:
        custom = read_custom(state_dir)
        return custom and custom[0]
    return next((m for m in MODELS if m.provider.id == provider and m.id == model), None)


def read_choice(state_dir: Path) -> Model:
    """The model chosen in the control panel; the default when none was, or when the file
    is damaged or names a model this version does not have."""
    try:
        data = json.loads(_retry_on_lock((state_dir / CHOICE_FILE).read_text, "utf-8"))
    except FileNotFoundError:
        return DEFAULT
    except (OSError, ValueError, RecursionError):
        log.warning("attribution: %s cannot be read; using the default model", CHOICE_FILE)
        return DEFAULT
    chosen = find(data.get("provider"), data.get("model"), state_dir) if isinstance(data, dict) else None
    if chosen is None:
        log.warning("attribution: %s names no model of this version; using the default", CHOICE_FILE)
    return chosen or DEFAULT


def write_choice(state_dir: Path, model: Model) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    _write_json(state_dir / CHOICE_FILE, {"version": 1, "provider": model.provider.id, "model": model.id})


# --- keys -----------------------------------------------------------------------------


def usable_key(key) -> bool:
    return (isinstance(key, str) and 0 < len(key) <= KEY_MAX_CHARS and key.isascii()
            and key.isprintable() and not any(c.isspace() for c in key))


def load_key(entry: str, get: Callable[[str, str], str | None]) -> str:
    """One key from Credential Manager; AttributionError("no_key") if absent."""
    try:
        key = get(KEYRING_SERVICE, entry)
    except Exception:  # noqa: BLE001 - any backend failure means no usable key
        key = None
    key = key.strip() if isinstance(key, str) else None
    if not usable_key(key):
        raise AttributionError("no_key", fatal=True)
    return key


# --- the client -----------------------------------------------------------------------


@dataclass
class Answer:
    content: str
    usage: dict


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect becomes an HTTPError: the key and the book text never go elsewhere."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _default_opener():
    # No proxies (the system proxy settings are not consulted) and no redirects.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect()).open


def _read_capped(response, deadline: float, limit: int = MAX_RESPONSE_BYTES) -> bytes:
    chunks, size = [], 0
    while True:
        if time.monotonic() > deadline:
            raise TimeoutError("answer took too long")
        # read1 returns after one network read, so the deadline is checked between them.
        chunk = getattr(response, "read1", response.read)(64 * 1024)
        if not chunk:
            return b"".join(chunks)
        size += len(chunk)
        if size > limit:
            raise AttributionError("bad_response", fatal=False)
        chunks.append(chunk)


class ChatClient:
    """One question, one answer, over HTTPS with the stdlib, in either format. `wait(seconds)` sleeps between
    retries and returns True when the job should stop instead."""

    def __init__(self, key: str, opener=None, model: Model = DEFAULT,
                 retry_waits: tuple = RETRY_WAITS, timeout: float | None = None):
        if not usable_key(key):
            raise AttributionError("no_key", fatal=True)
        self.model = model
        self._key = key
        self._open = opener or _default_opener()
        self._waits = retry_waits
        self._timeout = timeout or model.timeout or CALL_TIMEOUT
        self._deadline = timeout or model.timeout or CALL_DEADLINE  # for reading the answer

    def __repr__(self) -> str:  # never show the key
        return f"ChatClient({self.model.key})"

    def complete(self, system: str, user: str, wait: Callable[[float], bool]) -> Answer:
        provider = self.model.provider
        claude = provider.format == "messages"
        turns = [{"role": "user", "content": user}]
        body = json.dumps({
            "model": self.model.wire_id,
            **({"system": system, "messages": turns} if claude else
               {"messages": [{"role": "system", "content": system}, *turns]}),
            **self.model.fields,
        }, ensure_ascii=False).encode("utf-8")
        last = "network"
        for attempt in range(len(self._waits) + 1):
            if attempt and wait(self._waits[attempt - 1]):
                raise AttributionError("stopped", fatal=True)
            request = urllib.request.Request(
                provider.url, data=body, method="POST",
                # Relays behind a bot filter refuse Python's own User-Agent.
                headers={"Content-Type": "application/json", "User-Agent": "audiobook-server"})
            if claude:
                request.add_unredirected_header("x-api-key", self._key)
                request.add_header("anthropic-version", "2023-06-01")  # the one relays know
            # Some relays want this one in Claude's format too; Anthropic itself does not.
            if not claude or urllib.parse.urlsplit(provider.url).hostname != "api.anthropic.com":
                request.add_unredirected_header("Authorization", "Bearer " + self._key)
            try:
                with self._open(request, timeout=self._timeout) as response:
                    raw = _read_capped(response, time.monotonic() + self._deadline)
            except urllib.error.HTTPError as exc:
                error = _http_error(exc, provider)
                exc.close()
                if exc.code >= 500 or error.code in ("rate", "server"):
                    last = error.code
                    continue
                raise error from None
            except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException):
                last = "network"
                continue
            return _claude_answer(raw) if claude else _answer(raw)
        raise AttributionError(last, fatal=True)


# Our code, whether it stops the job, words in the service's own error codes, and phrases
# in its message. Services report the same thing with different HTTP statuses: an empty
# balance is 402 at DeepSeek and Gemini but 429 at OpenAI, and Gemini may answer a wrong
# key with 400. Messages are matched by whole phrases only: OpenAI's rate-limit message,
# for one, also mentions billing.
_ERRORS = (
    ("region", True, ("unsupported_country",), ("location is not supported",)),
    ("auth", True, ("api_key_invalid", "invalid_api_key"), ("api key not valid",)),
    ("not_found", True, ("model_not_found",), ()),
    ("balance", True, ("insufficient_quota", "insufficient_user_quota", "credit_balance", "spend_limit", "usage_limit",
                       "payment_required", "billing"), ("credits are depleted", "enable billing", "billing to be enabled", "billing is not enabled",
                                              "credit balance is too low", "余额不足", "额度不足")),
    ("content_filter", False, ("content_policy", "content_filter", "content_blocked", "invalid_prompt",
                               "moderation", "prohibited_content", "blocklist", "safety"),
     ("content exists risk",)),
)


def _http_error(exc: urllib.error.HTTPError, provider: Provider) -> AttributionError:
    status = exc.code
    if status >= 400:
        codes, message = _error_detail(exc)
        for code, fatal, words, phrases in _ERRORS:
            if status >= 500 and code not in ("not_found", "balance"):
                continue  # relays report these two as 5xx; it may pass, so it is retried first
            if any(w in codes for w in words) or any(x in message for x in phrases):
                return AttributionError(code, fatal)
    if status in (401, 403):
        return AttributionError("auth", fatal=True)
    if status == 402:
        return AttributionError("balance", fatal=True)
    if status == 429:
        return AttributionError("rate", fatal=True)
    if status == 408 or status >= 500:
        return AttributionError("server", fatal=True)
    if 300 <= status < 400:
        return AttributionError("redirect", fatal=True)
    log.warning("attribution: %s refused the request: HTTP %d", provider.id, status)
    # No such model or address: every chapter would fail the same way.
    return AttributionError("not_found", True) if status == 404 else AttributionError("bad_request", False)


def _error_detail(exc: urllib.error.HTTPError) -> tuple[str, str]:
    """(the error's codes, its message), lowercased, only to classify it; never stored or
    logged, since a message can repeat the request."""
    try:
        data = json.loads(_read_capped(exc, time.monotonic() + ERROR_DEADLINE, 64 * 1024))
        if isinstance(data, list) and data:  # Gemini may wrap the error in a list
            data = data[0]
        error = data["error"]
        if isinstance(error, str):
            return "", error.lower()
        parts = [error.get(k) for k in ("code", "type", "status")]
        details = error.get("details")
        if isinstance(details, dict):  # Claude
            parts.append(details.get("error_code"))
        parts += [d.get("reason") for d in (details if isinstance(details, list) else [])
                  if isinstance(d, dict)]
        return " ".join(str(x) for x in parts if x).lower(), str(error.get("message") or "").lower()
    except Exception:  # noqa: BLE001 - not the usual shape: the status alone decides
        return "", ""


def _unfence(text: str) -> str:
    """The inside of a Markdown code fence around the whole answer."""
    first, _, rest = text.strip().partition("\n")
    if first.startswith("```") and (first[3:].strip().isalpha() or not first[3:].strip()) and rest.endswith("```"):
        return rest[:-3].strip()
    return text


def _answer(raw: bytes) -> Answer:
    try:
        data = json.loads(raw)
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        choice = data["choices"][0]
        message = choice.get("message") or {}
        content, refusal = message.get("content"), message.get("refusal")
        finish = choice.get("finish_reason")
    except (ValueError, RecursionError, KeyError, IndexError, TypeError, AttributeError):
        raise AttributionError("bad_response", fatal=False) from None
    # Gemini's own names for a block are not documented for this endpoint; they are only
    # looked at when there is no answer.
    reason = finish.lower() if isinstance(finish, str) else ""
    blocked = not content and any(w in reason for w in ("safety", "prohibited", "blocklist"))
    if reason.startswith("content_filter") or blocked or (refusal and not content):
        raise AttributionError("content_filter", fatal=False, usage=usage)
    if finish == "length" or not isinstance(content, str):
        raise AttributionError("bad_response", fatal=False, usage=usage)
    return Answer(_unfence(content), usage)


def _claude_answer(raw: bytes) -> Answer:
    try:
        data = json.loads(raw)
        use = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        stop = data.get("stop_reason")
        content = "".join(b["text"] for b in data.get("content") or [] if b.get("type") == "text")
    except (ValueError, RecursionError, KeyError, TypeError, AttributeError):
        raise AttributionError("bad_response", fatal=False) from None
    # In the other format's words; there the prompt includes what the cache gave or took.
    hit, write = _count(use, "cache_read_input_tokens"), _count(use, "cache_creation_input_tokens")
    usage = {"prompt_tokens": min(_count(use, "input_tokens") + hit + write, MAX_USAGE_TOKENS),
             "completion_tokens": _count(use, "output_tokens"),
             "prompt_tokens_details": {"cached_tokens": hit, "cache_write_tokens": write}}
    if stop == "refusal":
        raise AttributionError("content_filter", fatal=False, usage=usage)
    if stop in ("max_tokens", "model_context_window_exceeded") or not content:
        raise AttributionError("bad_response", fatal=False, usage=usage)
    return Answer(_unfence(content), usage)


# --- tokens and money -----------------------------------------------------------------


def _count(source, key: str) -> int:
    """Usage records are untrusted: anything that is not a believable count is 0."""
    value = source.get(key) if isinstance(source, dict) else None
    ok = isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= MAX_USAGE_TOKENS
    return value if ok else 0


def count_tokens(usage: dict) -> dict:
    """{"prompt", "hit", "write", "out"} from a service's usage record: cached input,
    input written to the cache, and all output, thinking included."""
    details = usage.get("prompt_tokens_details")
    prompt = _count(usage, "prompt_tokens")
    hit = _count(usage, "prompt_cache_hit_tokens") or _count(details, "cached_tokens")
    hit = min(hit, prompt) if prompt else hit
    # Thinking belongs in completion_tokens; where a service leaves it out, the total
    # still has it.
    out = max(_count(usage, "completion_tokens"), _count(usage, "total_tokens") - prompt if prompt else 0)
    return {"prompt": prompt, "hit": hit,
            "write": min(_count(details, "cache_write_tokens"), max(prompt - hit, 0)), "out": out}


def cost(model: Model, tokens: dict) -> float:
    """In the provider's currency, at peak prices."""
    hit_p, in_p, write_p, out_p = model.price
    fresh = max(tokens["prompt"] - tokens["hit"] - tokens["write"], 0)
    return (tokens["hit"] * hit_p + fresh * in_p + tokens["write"] * write_p
            + tokens["out"] * out_p) / 1e6
