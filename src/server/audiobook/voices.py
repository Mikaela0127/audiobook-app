"""Voice candidates: for the narrator and the main characters, 3 designed voices each.

A candidate is made in two GPU steps:
1. Qwen3-TTS VoiceDesign reads a fixed neutral passage (REFERENCE_TEXT) in a voice
   designed from a text description: `ref.wav`, the reference clip.
2. IndexTTS-2.5 reads one of the character's own lines from the book in the voice of
   that clip: `line.wav`, what the user listens to on the phone.

The three candidates of a round differ by wording (VARIANTS) and seed. A round starts
from the character's description by the attribution pass, or from one the user wrote
("describe another voice"). The user picks one candidate per character; M4 renders the
book with the picked reference clips.

Files: `<book>/voices/<slot>/r<round>/<n>/{ref,line}.wav` and `<book>/voices/<slot>/
state.json`; `<slot>` is "v-" + 12 hex digits of SHA-256 of the character id, because
ids come from the model and may be Windows device names (con, nul).
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from dataclasses import dataclass
from pathlib import Path

from . import attribution
from .library import _write_json
from .textio import clean_title, paragraphs

NARRATOR = "narrator"
MAIN_CAST = 15
CANDIDATES = 3
MAX_ROUNDS = 50
MAX_DESCRIPTION = 300
# Every change to a state.json (API threads and the GPU worker) and the API's
# check-then-queue sections hold this lock: one user, so one lock is enough.
STATE_LOCK = threading.RLock()
SLOT_RE = re.compile(r"\Av-[0-9a-f]{12}\Z")

# Read by every designed voice: neutral, about 13 s, written for this app (not book text).
REFERENCE_TEXT = ("清晨的风从窗外吹进来，带着一点雨后的凉意。"
                  "我把桌上的书合上，慢慢地说：今天的事情，我们一件一件来，不用着急。")
NARRATOR_DESCRIPTION = ("A warm, clear adult storyteller voice with a steady pace; "
                        "expressive but not theatrical.")
NARRATOR_LINE_FALLBACK = "夜色慢慢深了，街上的灯一盏一盏亮起来，远处传来几声狗叫。"
LINE_FALLBACK = "你来得正好，我有件事想跟你说，坐下慢慢听。"
VARIANTS = ("", " Slightly lower and calmer.", " Slightly brighter and livelier.")
AGE_WORDS = {"child": "A child's", "teen": "A teenage", "young-adult": "A young adult",
             "adult": "An adult", "middle-aged": "A middle-aged", "elderly": "An elderly"}
QUOTE_MARKS = str.maketrans("", "", "“”「」")
LINE_MIN, LINE_BEST, LINE_MAX = 8, 30, 70  # a line outside MIN..MAX is used only if no other
LINE_HARD_MAX = 200


def slot(character_id: str) -> str:
    return "v-" + hashlib.sha256(character_id.encode("utf-8")).hexdigest()[:12]


def voices_dir(book: Path) -> Path:
    return book / "voices"


def candidate_dir(book: Path, character_id: str, round_: int, n: int) -> Path:
    return voices_dir(book) / slot(character_id) / f"r{round_}" / str(n)


def instruct(character: dict | None, description: str | None) -> str:
    """The base VoiceDesign description for a round (before the variant wording)."""
    if description:
        return description
    if character is None:
        return NARRATOR_DESCRIPTION
    gender = {"male": "male", "female": "female"}.get(character.get("gender"), "")
    age = AGE_WORDS.get(character.get("age_band"), "A")
    head = " ".join(w for w in (age, gender, "voice.") if w)
    voice = character.get("voice") or ""
    return f"{head} {voice}".strip()


# --- choosing who and what -------------------------------------------------------------


def main_cast(book: Path) -> list[dict]:
    """The narrator, then up to MAIN_CAST speaking characters that are not walk-ons."""
    cast = attribution.cast(book)
    main = [c for c in cast["characters"]
            if c["lines"] > 0 and not c["minor"] and c["id"] != NARRATOR][:MAIN_CAST]
    return [{"id": NARRATOR, "name": "", "narrator": True}] + main


def _chapter_records(book: Path):
    folder = attribution.cast_dir(book)
    for path in sorted(folder.glob("ch-*.json")):
        if not re.fullmatch(r"ch-\d{5,}\.json", path.name):
            continue
        record = attribution._read_json(path, None)
        if isinstance(record, dict) and isinstance(record.get("paragraphs"), list):
            yield record


def pick_lines(book: Path, ids: set[str]) -> dict[str, str]:
    """One line per character id: a speech line near LINE_BEST characters long; for the
    narrator, a narration-only paragraph. Text is checked against its paragraph hash.
    A character with no usable line gets LINE_FALLBACK."""
    meta = json.loads((book / "chapters.json").read_text(encoding="utf-8"))
    chapters = {c["index"]: c for c in meta["chapters"]}
    paras = paragraphs((book / "source.txt").read_text(encoding="utf-8"))
    best: dict[str, tuple[int, str]] = {}
    for record in _chapter_records(book):
        ch = chapters.get(record.get("chapter"))
        if ch is None:
            continue
        cparas = ([paras[ch["heading"]]] if ch["heading"] is not None else []) \
            + paras[ch["start"]:ch["end"]]
        for entry in record["paragraphs"]:
            p = entry.get("p")
            if not isinstance(p, int) or not 0 <= p < len(cparas):
                continue
            text = cparas[p]
            if attribution.text_hash(text) != entry.get("hash"):
                continue  # the book changed under the cast file: do not guess
            if record.get("heading") and p == 0:
                continue
            segs = entry.get("segments", [])
            candidates = []
            if NARRATOR in ids and all(s.get("kind") == "narration" for s in segs):
                candidates.append((NARRATOR, text))
            for s in segs:
                start, end = s.get("start"), s.get("end")
                if (s.get("kind") == "speech" and s.get("speaker") in ids
                        and type(start) is int and type(end) is int):
                    candidates.append((s["speaker"], text[start:end].translate(QUOTE_MARKS)))
            for who, line in candidates:
                line = line.strip()
                if not 2 <= len(line) <= LINE_HARD_MAX or _speakable(line) < 2:
                    continue  # "……" or "！？" alone gives IndexTTS nothing to read
                score = abs(len(line) - (LINE_BEST + 20 if who == NARRATOR else LINE_BEST))
                if not LINE_MIN <= len(line) <= LINE_MAX:
                    score += 1000
                if who not in best or score < best[who][0]:
                    best[who] = (score, line)
    lines = {who: line for who, (_, line) in best.items()}
    for who in ids:
        lines.setdefault(who, NARRATOR_LINE_FALLBACK if who == NARRATOR else LINE_FALLBACK)
    return lines


def _speakable(text: str) -> int:
    return sum(ch.isalnum() for ch in text)  # CJK characters count, punctuation does not


# --- state per character ---------------------------------------------------------------


def _state_path(book: Path, character_id: str) -> Path:
    return voices_dir(book) / slot(character_id) / "state.json"


def read_state(book: Path, character_id: str) -> dict:
    with STATE_LOCK:  # Windows: a reader holding the file makes os.replace fail
        state = attribution._read_json(_state_path(book, character_id), None)
    if not isinstance(state, dict) or state.get("id") != character_id:
        return {"version": 1, "id": character_id, "rounds": [], "chosen": None}
    return state


def write_state(book: Path, state: dict) -> None:
    path = _state_path(book, state["id"])
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_json(path, state)


def new_round(book: Path, character_id: str, description: str | None) -> int:
    with STATE_LOCK:
        state = read_state(book, character_id)
        if len(state["rounds"]) >= MAX_ROUNDS:
            raise ValueError("too_many_rounds")
        number = max((r["round"] for r in state["rounds"]), default=0) + 1
        state["rounds"].append({"round": number, "description": description, "failed": {}})
        write_state(book, state)
        return number


def clean_description(text) -> str:
    return clean_title(text)[:MAX_DESCRIPTION] if isinstance(text, str) else ""


# --- the GPU work of a round -----------------------------------------------------------


@dataclass
class Task:
    character: str
    round: int
    n: int
    step: str  # "design" or "line"
    request: dict
    out: Path


def tasks_for(book: Path, rounds: list[tuple[str, int]], characters: dict[str, dict],
              lines: dict[str, str]) -> list[Task]:
    """Design tasks for every round first, then line tasks, so that each model loads
    once per job. Tasks whose output exists are left out (a job resumes)."""
    designs, readings = [], []
    for character_id, round_ in rounds:
        state = read_state(book, character_id)
        info = next((r for r in state["rounds"] if r["round"] == round_), None)
        if info is None:
            continue
        character = None if character_id == NARRATOR else characters.get(character_id)
        base = instruct(character, info.get("description"))
        line = lines.get(character_id)
        failed = info.get("failed") if isinstance(info.get("failed"), dict) else {}
        for n in range(1, CANDIDATES + 1):
            if str(n) in failed:
                continue  # given up: a new round is the way to try again
            folder = candidate_dir(book, character_id, round_, n)
            ref, spoken = folder / "ref.wav", folder / "line.wav"
            if not ref.exists():
                designs.append(Task(character_id, round_, n, "design", {
                    "text": REFERENCE_TEXT, "instruct": base + VARIANTS[n - 1],
                    "seed": round_ * 10 + n, "out": str(ref)}, ref))
            if line and not spoken.exists():
                readings.append(Task(character_id, round_, n, "line", {
                    "ref": str(ref), "text": line, "out": str(spoken), "emo_alpha": 0.6}, spoken))
    return designs + readings


def mark_failed(book: Path, task: Task, code: str) -> None:
    with STATE_LOCK:
        state = read_state(book, task.character)
        for info in state["rounds"]:
            if info["round"] == task.round:
                info.setdefault("failed", {}).setdefault(str(task.n), code)  # first cause wins
        write_state(book, state)


def overview(book: Path) -> list[dict]:
    """The main cast with every round's candidates, for the phone."""
    out = []
    for member in main_cast(book):
        state = read_state(book, member["id"])
        rounds = []
        for info in state["rounds"]:
            candidates = []
            for n in range(1, CANDIDATES + 1):
                folder = candidate_dir(book, member["id"], info["round"], n)
                candidates.append({"n": n, "ready": (folder / "line.wav").exists(),
                                   "failed": info.get("failed", {}).get(str(n))})
            rounds.append({"round": info["round"], "description": info.get("description"),
                           "candidates": candidates})
        out.append({"id": member["id"], "slot": slot(member["id"]),
                    "narrator": member.get("narrator", False), "chosen": state.get("chosen"),
                    "rounds": rounds})
    return out


def choose(book: Path, character_id: str, round_: int, n: int) -> None:
    folder = candidate_dir(book, character_id, round_, n)
    with STATE_LOCK:
        state = read_state(book, character_id)
        if (not any(r["round"] == round_ for r in state["rounds"])
                or not (folder / "ref.wav").is_file() or not (folder / "line.wav").is_file()):
            raise FileNotFoundError("candidate")
        state["chosen"] = {"round": round_, "n": n}
        write_state(book, state)
