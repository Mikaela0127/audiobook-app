"""Qwen3-TTS VoiceDesign child: designs a reference clip from a text description.

Runs in the qwen3-tts environment: <qwen3-tts>\\.venv\\Scripts\\python.exe design_child.py
Request:  {"id": 1, "text": "...", "instruct": "...", "seed": 7, "out": "C:\\\\...\\\\ref.wav"}
Reply:    {"id": 1, "ok": true, "seconds": 14.2}
"""

import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from childio import serve  # noqa: E402

MODEL = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"


def load():
    import torch
    from qwen_tts import Qwen3TTSModel

    options = dict(device_map="cuda:0", dtype=torch.bfloat16, attn_implementation="sdpa")
    try:  # the weights are cached: do not ask the Hub on every load (works offline)
        return Qwen3TTSModel.from_pretrained(MODEL, local_files_only=True, **options)
    except (OSError, TypeError, ValueError):  # not cached, or no such option
        return Qwen3TTSModel.from_pretrained(MODEL, **options)


def handle(model, req):
    import numpy as np
    import soundfile as sf
    import torch

    seed = int(req.get("seed", 0))
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    wavs, rate = model.generate_voice_design(text=req["text"], language="Chinese",
                                             instruct=req["instruct"])
    tmp = req["out"] + ".part.wav"
    sf.write(tmp, wavs[0], rate, subtype="PCM_16")
    os.replace(tmp, req["out"])
    return {"seconds": round(len(wavs[0]) / rate, 2)}


if __name__ == "__main__":
    sys.exit(serve(load, handle))
