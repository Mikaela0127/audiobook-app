"""JSON-lines protocol shared by the GPU child processes (stdlib only).

A child runs in a TTS model's own environment, loads the model once, prints
{"ready": true}, then answers one request per line until stdin closes. Model libraries
print freely, so the protocol keeps a private copy of stdout and points file
descriptor 1 at stderr: anything else printed ends up in the child's log.
"""

import json
import os
import sys
import traceback


def open_protocol():
    proto = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return proto


def send(proto, message):
    proto.write(json.dumps(message, ensure_ascii=False) + "\n")
    proto.flush()


def error_code(exc):
    text = f"{type(exc).__name__}: {exc}".lower()
    if "out of memory" in text or "outofmemory" in text:
        return "gpu_memory"
    return "tts_error"


def serve(load, handle):
    """load() -> model; handle(model, request) -> dict of extra reply fields."""
    proto = open_protocol()
    try:
        model = load()
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        send(proto, {"ready": False, "error": error_code(exc)})
        return 1
    send(proto, {"ready": True})
    for line in sys.stdin:
        if not line.strip():
            continue
        request = None
        try:
            request = json.loads(line)
            reply = {"id": request.get("id"), "ok": True, **handle(model, request)}
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            reply = {"id": request.get("id") if isinstance(request, dict) else None,
                     "ok": False, "error": error_code(exc)}
        try:
            send(proto, reply)
        except OSError:
            return 0  # the server has gone
    return 0
