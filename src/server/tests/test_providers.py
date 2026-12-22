"""The language-model services: requests, answers, errors, tokens, money, and which model a book uses."""

import io
import json
import time
import urllib.error

import pytest

from audiobook import attribution as at
from audiobook import providers as pv
from audiobook.jobqueue import JobQueue
from audiobook.library import Library
from audiobook.textio import normalise

KEY = "key-" + "0" * 30
LUNA = pv.find("openai", "gpt-6-luna")
HELIUM = pv.find("gemini", "gemini-helium")
HAIKU = pv.find("claude", "claude-haiku-5-5")


def ok(content="{}", **more):
    return {"choices": [{"message": {"content": content}, "finish_reason": "stop"}], **more}


def claude(text="{}", stop="end_turn", **usage):
    return {"content": [{"type": "thinking", "thinking": ""}, {"type": "text", "text": text}],
            "stop_reason": stop, "usage": usage}


def custom(**changes):
    return {"format": "chat", "url": "https://relay.example.com/v1", "model": "some-model", **changes}


def ask(model, *replies, waits=None):
    """complete() against canned replies: (its answer, the requests it sent)."""
    replies, sent = list(replies), []

    def open_(request, timeout):
        sent.append(request)
        reply = replies.pop(0)
        if isinstance(reply, tuple):
            raise urllib.error.HTTPError(request.full_url, reply[0], "x", {},
                                         io.BytesIO(json.dumps(reply[1]).encode()))
        return io.BytesIO(json.dumps(reply).encode())

    client = pv.ChatClient(KEY, open_, model)
    wait = (lambda s: False) if waits is None else (lambda s: waits.append(s) or False)
    return client.complete("system", "user", wait), sent


@pytest.mark.parametrize("model", [m for m in pv.MODELS if m.provider.format == "chat"], ids=lambda m: m.id)
def test_requests_go_to_the_models_own_service(model):
    _, (request,) = ask(model, ok())
    body = json.loads(request.data)
    assert request.full_url == model.provider.url and request.full_url.startswith("https://")
    assert request.get_header("Authorization") == "Bearer " + KEY
    assert body["model"] == model.id and [m["role"] for m in body["messages"]] == ["system", "user"]


@pytest.mark.parametrize("name", ["claude-sonnet-5-6", "claude-haiku-5-5"])
def test_claude_takes_its_own_format(name):
    answer, (request,) = ask(pv.find("claude", name), claude(
        '```json\n{"a": 1}\n```', input_tokens=100, cache_read_input_tokens=30, cache_creation_input_tokens=20,
        output_tokens=7))
    assert request.full_url == "https://api.anthropic.com/v1/messages"
    assert request.get_header("X-api-key") == KEY and request.get_header("Anthropic-version")
    assert "Authorization" not in request.headers | request.unredirected_hdrs
    assert "X-api-key" not in request.headers  # would follow a redirect
    assert json.loads(request.data) == {
        "model": name, "system": "system", "messages": [{"role": "user", "content": "user"}],
        "max_tokens": 32000, "output_config": {"effort": "low"}}
    assert answer.content == '{"a": 1}'
    assert pv.count_tokens(answer.usage) == {"prompt": 150, "hit": 30, "write": 20, "out": 7}


@pytest.mark.parametrize("reply, code", [
    (claude("", "refusal", input_tokens=5, output_tokens=1), "content_filter"),
    (claude("{", "max_tokens", input_tokens=5, output_tokens=1), "bad_response"),
    (claude("", input_tokens=5, output_tokens=1), "bad_response"),
])
def test_claude_answers_that_cannot_be_used(reply, code):
    with pytest.raises(pv.AttributionError) as err:
        ask(pv.find("claude", "claude-haiku-5-5"), reply)
    assert (err.value.code, err.value.fatal) == (code, False)
    assert pv.count_tokens(err.value.usage)["prompt"] == 5


@pytest.mark.parametrize("reply", [ok(), {"content": "x"}, {"content": [None]}, [], {"content": [{"type": "text"}]}])
def test_an_answer_in_another_format_is_unusable(reply):
    with pytest.raises(pv.AttributionError, match="bad_response"):
        ask(pv.find("claude", "claude-haiku-5-5"), reply)


@pytest.mark.parametrize("url, format, full", [
    ("https://relay.example.com", "chat", "https://relay.example.com/v1/chat/completions"),
    (" https://Relay.example.com:8443/api/v1/ ", "messages", "https://relay.example.com:8443/api/v1/messages"),
    ("https://a.example/openai/chat/completions", "chat", "https://a.example/openai/chat/completions"),
    ("http://localhost:11434/v1", "chat", "http://localhost:11434/v1/chat/completions"),
    ("http://[::1]:80/v1", "chat", "http://[::1]:80/v1/chat/completions"),
])
def test_custom_address(url, format, full):
    assert pv.custom_url(url, format) == full
    assert pv.custom_url(full, format) == full


def test_the_usual_path_follows_the_format():
    assert pv.custom_url("https://a.example/v4/chat/completions", "messages") == "https://a.example/v4/messages"
    chat, claude_ = "https://a.example/v1/chat/completions", "https://a.example/v1/messages"
    assert pv.custom_url(chat, "messages") == claude_ and pv.custom_url(claude_, "chat") == chat


@pytest.mark.parametrize("url", [
    None, 5, "", "relay.example.com", "http://relay.example.com/v1", "http://192.168.1.2/v1", "ftp://a.example",
    "file:///etc/passwd", "https://", "https://user:pw@a.example/v1", "https://@a.example/v1",
    "https://a.example:0/v1", "https://[a.example]/v1", "https://a.example./v1", "https://" + "a" * 285,
    "https://a.example/v1?key=1", "https://a.example/#x", "https://a.example:99999/v1", "https://a.example:x/v1",
    "https://a.example\\@b.example/v1", "https://a.example/v1\r\nX: y", "https://a b.example", "https://例.example",
    "http://localhost.evil.example/v1", "https://a.example/" + "x" * 300, "https://[::1/v1",
])
def test_custom_addresses_that_are_refused(url):
    with pytest.raises(pv.BadCustom, match="custom_url"):
        pv.custom_url(url, "chat")


def test_custom_model_request():
    model = pv.custom_model(custom(temperature=0, max_tokens=5000, fields={"thinking": {"type": "disabled"}},
                                   timeout=60, price_in=2, price_out=8, currency="CNY"))
    _, (request,) = ask(model, ok())
    body = json.loads(request.data)
    assert request.full_url == "https://relay.example.com/v1/chat/completions"
    assert request.get_header("Authorization") == "Bearer " + KEY and not request.get_header("X-api-key")
    assert {k: v for k, v in body.items() if k != "messages"} == {
        "model": "some-model", "temperature": 0, "max_tokens": 5000, "thinking": {"type": "disabled"}}
    assert model.per_1k_chars == 0.005 and model.provider.currency == "CNY"  # as DeepSeek at its prices
    assert model.describe()["name"] == "some-model (relay.example.com)" and model.describe()["accuracy"] is None
    assert pv.ChatClient(KEY, None, model)._timeout == 60


def test_custom_model_in_claudes_format():
    _, (request,) = ask(pv.custom_model(custom(format="messages", name="My relay")), claude())
    assert request.full_url == "https://relay.example.com/v1/messages"
    assert request.get_header("X-api-key") == KEY and request.get_header("Authorization") == "Bearer " + KEY
    assert json.loads(request.data)["max_tokens"] == 32000
    _, (request,) = ask(pv.custom_model(custom(format="messages", url="https://api.anthropic.com")), claude())
    assert request.get_header("X-api-key") == KEY and not request.get_header("Authorization")


@pytest.mark.parametrize("changes, code", [
    ({"format": "x"}, "format"), ({"format": []}, "format"), ({"model": " "}, "model"), ({"model": 5}, "model"),
    ({"model": "a\nb"}, "model"), ({"name": "x" * 41}, "name"), ({"temperature": 3}, "temperature"),
    ({"temperature": float("nan")}, "temperature"), ({"temperature": True}, "temperature"),
    ({"max_tokens": 1.5}, "max_tokens"), ({"max_tokens": 10**9}, "max_tokens"), ({"fields": []}, "fields"),
    ({"fields": {"messages": []}}, "fields"), ({"fields": {"stream": True}}, "fields"),
    ({"fields": {"a": float("nan")}}, "fields"), ({"fields": {"a": "x" * 4000}}, "fields"),
    ({"fields": {"a": "\ud800"}}, "fields"), ({"model": "\ud800"}, "model"), ({"name": False}, "name"),
    ({"chunk_chars": 9000}, "chunk_chars"), ({"timeout": 1}, "timeout"), ({"currency": []}, "price"),
    ({"price_in": 1}, "price"), ({"price_in": -1, "price_out": 1}, "price_in"),
])
def test_custom_settings_that_are_refused(changes, code):
    with pytest.raises(pv.BadCustom) as err:
        pv.custom_model(custom(**changes))
    assert str(err.value) == "custom_" + code


def test_the_custom_key_belongs_to_the_address():
    def user(url):
        return pv.custom_model(custom(url=url)).provider.key_user

    assert user("https://a.example/v1") == user("https://a.example/other/v1") == "custom-api-key@https://a.example"
    assert len({user(u) for u in ("https://a.example", "https://b.example", "https://a.example:8443",
                                  "http://localhost", "https://localhost")}) == 5


def test_request_fields_per_service():
    def body(model):
        _, (request,) = ask(model, ok())
        return {k: v for k, v in json.loads(request.data).items() if k not in ("model", "messages")}

    assert body(pv.DEFAULT) == {"response_format": {"type": "json_object"}, "temperature": 0,
                                "thinking": {"type": "disabled"}}
    assert body(LUNA) == {"response_format": {"type": "json_object"}, "reasoning_effort": "none",
                          "store": False}
    assert body(HELIUM) == {"reasoning_effort": "low"}


def test_presets_are_consistent():
    assert len({(m.provider.id, m.id) for m in pv.MODELS}) == len(pv.MODELS)
    for m in pv.MODELS:
        assert pv.find(m.provider.id, m.id) is m
        assert m.price[0] < m.price[1] <= m.price[2] < m.price[3] and m.per_1k_chars > 0
        assert all(0 < x <= 100 for x in m.accuracy) and m.describe()["accuracy"] == list(m.accuracy)
        assert m.provider.currency in ("CNY", "USD")
    assert pv.find("openai", "deepseek-flash") is None and pv.find(None, []) is None


@pytest.mark.parametrize("content, inside", [
    ('{"a": 1}', '{"a": 1}'),
    ('```json\n{"a": 1}\n```', '{"a": 1}'),
    ('```\n{"a": 1}\n```\n', '{"a": 1}'),
    ('```json\n{"a": "```"}\n```', '{"a": "```"}'),
    ('```json\n{}', '```json\n{}'),
    ('Here: ```json\n{}\n```', 'Here: ```json\n{}\n```'),  # not the whole answer: left alone
])
def test_a_code_fence_around_the_answer_is_dropped(content, inside):
    answer, _ = ask(HELIUM, ok(content))
    assert answer.content == inside


@pytest.mark.parametrize("model, status, body, code, fatal", [
    # OpenAI
    (LUNA, 401, {"error": {"code": "invalid_api_key", "message": "Incorrect API key provided"}}, "auth", True),
    (LUNA, 429, {"error": {"type": "insufficient_quota", "code": "credit_balance_exhausted"}}, "balance", True),
    (LUNA, 403, {"error": {"code": "unsupported_country_region_territory"}}, "region", True),
    (LUNA, 400, {"error": {"code": "content_policy_violation"}}, "content_filter", False),
    (LUNA, 400, {"error": {"code": "unsupported_value", "message": "bad"}}, "bad_request", False),
    # Gemini
    (HELIUM, 400, [{"error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "API key not valid. Please",
                            "details": [{"reason": "API_KEY_INVALID"}]}}], "auth", True),
    (HELIUM, 400, {"error": {"code": 400, "status": "FAILED_PRECONDITION",
                           "message": "User location is not supported for the API use."}}, "region", True),
    (HELIUM, 402, {"error": {"code": 402, "status": "PAYMENT_REQUIRED"}}, "balance", True),
    (HELIUM, 403, {"error": {"code": 403, "status": "PERMISSION_DENIED"}}, "auth", True),
    (HELIUM, 400, {"error": {"code": 400, "status": "FAILED_PRECONDITION",
                           "message": "This model requires billing to be enabled."}}, "balance", True),
    (HELIUM, 404, {"error": {"code": 404, "status": "NOT_FOUND", "message": "models/x is not found"}},
     "not_found", True),
    # Claude
    (HAIKU, 401, {"type": "error", "error": {"type": "authentication_error", "message": "x"}}, "auth", True),
    (HAIKU, 402, {"error": {"type": "billing_error", "message": "x"}}, "balance", True),
    (HAIKU, 400, {"error": {"type": "invalid_request_error",
                            "message": "Your credit balance is too low to access the API."}}, "balance", True),
    (HAIKU, 429, {"error": {"type": "rate_limit_error", "message": "x",
                            "details": {"error_code": "enforced_spend_limit_reached"}}}, "balance", True),
    (HAIKU, 404, {"error": {"type": "not_found_error", "message": "model: x"}}, "not_found", True),
    # Relays
    (LUNA, 403, {"error": {"code": "insufficient_user_quota", "message": "x"}}, "balance", True),
    (LUNA, 403, {"error": {"code": "", "message": "用户余额不足"}}, "balance", True),
    # DeepSeek
    (pv.DEFAULT, 402, {"error": {"message": "Insufficient Balance"}}, "balance", True),
    (pv.DEFAULT, 400, {"error": {"message": "Content Exists Risk"}}, "content_filter", False),
    (pv.DEFAULT, 400, "not the usual shape", "bad_request", False),
])
def test_error_codes(model, status, body, code, fatal):
    with pytest.raises(pv.AttributionError) as exc:
        ask(model, (status, body))
    assert (exc.value.code, exc.value.fatal) == (code, fatal)
    assert KEY not in str(exc.value) and exc.value.__cause__ is None


def test_a_relays_5xx_is_retried_before_its_reason_counts():
    gone = (503, {"error": {"code": "model_not_found", "message": "No available channel"}})
    waits = []
    assert ask(LUNA, gone, ok('{"a": 1}'), waits=waits)[0].content == '{"a": 1}' and waits == [10]
    for reply, code in ((gone, "not_found"), ((500, {"error": {"code": "insufficient_user_quota"}}), "balance"),
                        ((503, {"error": {"code": "moderation_timeout"}}), "server")):
        with pytest.raises(pv.AttributionError) as err:
            ask(LUNA, *[reply] * 4)
        assert (err.value.code, err.value.fatal) == (code, True)


def test_unbelievable_claude_counts():
    answer, _ = ask(HAIKU, claude(input_tokens=6 * 10**7, cache_read_input_tokens=6 * 10**7, output_tokens=1))
    tokens = pv.count_tokens(answer.usage)
    assert tokens["prompt"] >= tokens["hit"] > 0


def test_a_rate_limit_message_about_billing_is_still_a_rate_limit():
    waits = []
    busy = (429, {"error": {"type": "requests", "code": "rate_limit_exceeded",
                            "message": "Rate limit reached. Add a payment method: .../account/billing"}})
    ask(LUNA, busy, busy, ok(), waits=waits)
    assert waits == list(pv.RETRY_WAITS[:2])


def test_an_error_message_repeating_the_book_does_not_decide_the_code():
    with pytest.raises(pv.AttributionError) as exc:
        ask(LUNA, (400, {"error": {"code": "x", "message": "bad input: safety moderation billing"}}))
    assert exc.value.code == "bad_request"


@pytest.mark.parametrize("reply", [
    {"choices": [{"message": {"content": None, "refusal": "I can't help"}, "finish_reason": "stop"}]},
    {"choices": [{"message": {"content": ""}, "finish_reason": "content_filter"}]},
    {"choices": [{"finish_reason": "content_filter: PROHIBITED_CONTENT"}]},
    {"choices": [{"message": {"content": None}, "finish_reason": "SAFETY"}]},
])
def test_a_refusal_fails_one_chapter_and_counts_its_tokens(reply):
    with pytest.raises(pv.AttributionError) as exc:
        ask(LUNA, {**reply, "usage": {"prompt_tokens": 7}})
    assert (exc.value.code, exc.value.fatal, exc.value.usage) == ("content_filter", False, {"prompt_tokens": 7})


def test_counting_tokens():
    openai = {"prompt_tokens": 1000, "completion_tokens": 300, "total_tokens": 1300,
              "prompt_tokens_details": {"cached_tokens": 600, "cache_write_tokens": 100},
              "completion_tokens_details": {"reasoning_tokens": 200}}
    assert pv.count_tokens(openai) == {"prompt": 1000, "hit": 600, "write": 100, "out": 300}
    # Thinking left out of completion_tokens is still paid for: the total has it.
    assert pv.count_tokens({"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 40})["out"] == 30
    assert pv.count_tokens({"prompt_tokens": 10, "prompt_tokens_details": "x", "total_tokens": True,
                            "completion_tokens": -1}) == {"prompt": 10, "hit": 0, "write": 0, "out": 0}
    assert pv.count_tokens({"prompt_tokens": 10, "prompt_tokens_details": {
        "cached_tokens": 50, "cache_write_tokens": 50}}) == {"prompt": 10, "hit": 10, "write": 0, "out": 0}


def test_money_is_kept_per_currency():
    total = {}
    usage = {"prompt_tokens": 1000, "completion_tokens": 1000,
             "prompt_tokens_details": {"cached_tokens": 200, "cache_write_tokens": 300}}
    at._add_usage(total, usage, at._utcnow(), LUNA)
    assert at.cost_usd(total) == round((200 * 0.01 + 500 * 0.1 + 300 * 0.125 + 1000 * 0.5) / 1e6, 6)
    assert at.cost_cny(total) == 0
    before = at.cost_usd(total)
    at._add_usage(total, {"completion_tokens": 1000}, model=pv.DEFAULT)
    assert at.cost_cny(total) > 0 and at.cost_usd(total) == before and total["requests"] == 2


def test_an_unclosed_code_fence_is_cheap():
    text = "```\n" + "\n" * 100_000
    start = time.monotonic()
    assert pv._unfence(text) == text and time.monotonic() - start < 1


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -5.0, 10**400, "1", True, None])
def test_a_damaged_sum_counts_as_nothing(bad):
    assert at.cost_usd({"cost_usd": bad}) == 0 and at.cost_cny({"cost_cny": bad}) == 0


def test_an_old_usd_total_of_deepseek_stays_in_cny():
    total = {"cost_usd_peak": 0.012}
    at._add_usage(total, {"completion_tokens": 1000}, model=LUNA)
    assert at.cost_cny(total) == round(0.012 * 8 / 1.2, 5) and at.cost_usd(total) == 0.0005


# --- the choice, and the model a book keeps ---------------------------------------------


@pytest.fixture
def book(tmp_path):
    lib = Library(tmp_path)
    return lib.folder(lib.create(normalise("第一章\n“走吧。”他说。\n"), "书"))


def test_the_choice_is_kept(tmp_path):
    state = tmp_path / "_server"
    assert pv.read_choice(state) is pv.DEFAULT
    pv.write_choice(state, HELIUM)
    assert pv.read_choice(state) is HELIUM
    for damaged in ("", "[]", '{"provider": "openai", "model": "gone"}', '{"provider": [], "model": {}}'):
        (state / pv.CHOICE_FILE).write_text(damaged, encoding="utf-8")
        assert pv.read_choice(state) is pv.DEFAULT


def test_a_custom_model_is_kept_and_followed(tmp_path, book):
    state = book.parent / "_server"
    assert pv.read_custom(state) is None and pv.find("custom", "custom", state) is None
    model = pv.write_custom(state, custom(chunk_chars=2000))
    pv.write_choice(state, model)
    assert pv.read_choice(state) == model and model.key == "custom/custom"
    at.write_options(book, None, False, model)
    assert at.book_model(book, pv.DEFAULT, strict=True) == model and not at.lost_model(book)
    info = at.summary(book, [{"index": 1, "chars": 1000}], chosen=pv.read_choice(state))
    assert info["other_model"] is None and info["model"]["per_1k_chars"] == 0
    # Its settings changed: the book follows. Gone or damaged: the run stops, no other model steps in.
    pv.write_custom(state, custom(model="newer"))
    assert at.book_model(book, pv.DEFAULT, strict=True).wire_id == "newer"
    (state / pv.CUSTOM_FILE).write_text('{"format": "chat", "url": "http://a.example"}')
    assert pv.read_choice(state) is pv.DEFAULT
    assert at.lost_model(book)
    with pytest.raises(pv.AttributionError, match="damaged_options"):
        at.book_model(book, pv.DEFAULT, strict=True)


def test_smaller_requests_for_a_custom_model():
    text = at.ChapterText(1, ["“" + "字" * 900 + "”"] * 4, False, [[(0, 902)]] * 4)
    assert len(text.parts()) == 1 and len(text.parts(1000)) == 4


def test_a_new_book_takes_the_chosen_model_and_keeps_it(book):
    assert at.book_model(book, LUNA) is LUNA
    at.write_options(book, None, False, LUNA)
    assert at.book_model(book, HELIUM) is LUNA
    info = at.summary(book, [{"index": 0, "chars": 1000}], chosen=HELIUM)
    assert info["model"]["id"] == "gpt-6-luna" and info["other_model"]["id"] == "gemini-helium"
    assert at.summary(book, [], chosen=LUNA)["other_model"] is None


def test_a_book_from_before_the_choice_stays_with_deepseek(book):
    at.cast_dir(book).mkdir(exist_ok=True)
    (at.cast_dir(book) / "status.json").write_text("{}", encoding="utf-8")
    (at.cast_dir(book) / "options.json").write_text('{"version": 1, "chapters": null, "offpeak": true}',
                                                    encoding="utf-8")
    assert at.book_model(book, LUNA) is pv.DEFAULT
    assert at.read_options(book, strict=True) == {"chapters": None, "offpeak": True, "model": None}


def test_a_model_this_version_does_not_have_stops_the_run(book):
    at.write_options(book, None, False, LUNA)
    path = at.cast_dir(book) / "options.json"
    path.write_text(path.read_text("utf-8").replace("gpt-6-luna", "gpt-9"), encoding="utf-8")
    with pytest.raises(pv.AttributionError) as exc:
        at.book_model(book, HELIUM, strict=True)
    assert (exc.value.code, exc.value.fatal) == ("damaged_options", True)
    assert at.summary(book, [])["model"]["id"]  # the page still opens


def test_the_worker_uses_the_books_model_and_its_price(tmp_path, monkeypatch):
    from audiobook.worker import KIND, AttributionWorker

    # Peak hours and "only off-peak": a service without off-peak prices does not wait.
    monkeypatch.setattr(at, "is_peak", lambda when: True)
    monkeypatch.setattr(at, "peak_ends", lambda when: pytest.fail("off-peak is DeepSeek's only"))
    lib, queue = Library(tmp_path / "b"), JobQueue(tmp_path / "s/queue.sqlite3")
    book_id = lib.create(normalise("第一章\n“走吧。”他说。\n"), "书")
    pv.write_choice(tmp_path / "s", HELIUM)
    at.write_options(lib.folder(book_id), None, True, LUNA)
    asked = []

    class Fake:
        def complete(self, system, user, wait):
            return pv.Answer('{"characters": [], "labels": {"1": "a"}}', {"completion_tokens": 1000})

    worker = AttributionWorker(lib, queue, lambda model: asked.append(model) or Fake())
    queue.enqueue(KIND, book_id)
    worker._run(*queue.claim(KIND))
    assert asked == [LUNA] and queue.latest(KIND, book_id)["state"] == "done"
    status = json.loads((lib.folder(book_id) / "cast/status.json").read_text("utf-8"))
    assert status["model"] == "gpt-6-luna" and status["usage"]["cost_usd"] == 0.0005
