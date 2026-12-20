"""IndexTTS-2.5 child: reads a line in the voice of a reference clip.

Runs in the index-tts checkout (its checkpoints/ are relative):
    cd <index-tts> && .venv\\Scripts\\python.exe <this file>
Request:  {"id": 1, "ref": "C:\\\\...\\\\ref.wav", "text": "...", "out": "...\\\\line.wav",
           "emo_alpha": 0.6}
Reply:    {"id": 1, "ok": true, "seconds": 4.8}
Or {"op": "join", "parts": [[wav, gap_ms], ...], "out": "...\\ch.mp3"}: one MP3 of the
clips with silences; the reply has each clip's length in "durations".
Emotion comes from the line's own text (IndexTTS's Qwen emotion model). Asking that model
line by line is slow, so {"op": "emotions", "texts": [...]} asks about the lines to come in
batches (see emotions.py); the reply's "ready" is how many of them it answered.
"""

import os
import sys
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.append(os.getcwd())  # the index-tts checkout, if indextts is not installed
import emotions  # noqa: E402
from childio import serve  # noqa: E402


def load():
    from indextts.infer_v2_5 import IndexTTS2

    model = IndexTTS2(cfg_path="checkpoints/config.yaml", model_dir="checkpoints",
                      use_bf16=True, use_qwen_emo=True)
    model.qwen_emo = emotions.Batched(model.qwen_emo)
    return model


def join(req):
    """Join clips with silences between them into one MP3, streamed (a whole book in one
    chapter stays small in memory); returns each clip's length in seconds.
    parts: [[wav path, gap after it in ms], ...]"""
    import numpy as np
    import soundfile as sf

    parts = req["parts"]
    rates = {sf.info(path).samplerate for path, _ in parts}
    rate = rates.pop() if len(rates) == 1 else None
    if rate is None:  # a silence stand-in at another rate: the spoken clips decide
        spoken = set()
        for path, _ in parts:
            data, r = sf.read(path, dtype="int16", always_2d=True)
            if np.any(data):
                spoken.add(r)
        if len(spoken) > 1:
            raise ValueError(f"clips at several sample rates: {sorted(spoken)}")
        rate = spoken.pop() if spoken else 22050
    durations = []
    tmp = req["out"] + ".part.mp3"
    with sf.SoundFile(tmp, "w", samplerate=rate, channels=1, format="MP3",
                      subtype="MPEG_LAYER_III") as out:
        for path, gap_ms in parts:
            data, r = sf.read(path, dtype="int16", always_2d=True)
            data = data[:, 0]
            if r != rate:
                if np.any(data):
                    raise ValueError(f"sample rate {r} differs from {rate}")
                data = np.zeros(int(round(len(data) * rate / r)), dtype=np.int16)  # silence
            durations.append(len(data) / rate)
            out.write(data)
            out.write(np.zeros(int(rate * int(gap_ms) / 1000), dtype=np.int16))
    os.replace(tmp, req["out"])
    return {"durations": [round(d, 3) for d in durations]}


def handle(model, req):
    if req.get("op") == "join":
        return join(req)
    if req.get("op") == "emotions":
        return {"ready": model.qwen_emo.prepare(req["texts"])}
    tmp = req["out"] + ".part.wav"
    model.infer(spk_audio_prompt=req["ref"], text=req["text"], lang="ZH", output_path=tmp,
                use_emo_text=True, emo_alpha=float(req.get("emo_alpha", 0.6)))
    with wave.open(tmp, "rb") as w:
        seconds = w.getnframes() / w.getframerate()
    os.replace(tmp, req["out"])
    return {"seconds": round(seconds, 2)}


if __name__ == "__main__":
    sys.exit(serve(load, handle))
