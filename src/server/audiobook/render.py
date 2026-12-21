"""Chapter audio (M4): every chapter read by IndexTTS in the chosen voices, as one MP3.

A chapter's plan comes from its cast file: each segment (narration or quote) is a unit;
quotes of kind speech/thought/written are read in their speaker's voice, everything
else by the narrator. Adjacent units in the same voice are joined into a run, one
IndexTTS call each (a call has a fixed cost of a few seconds). Emotion comes from each
run's own text, weaker for the narrator.

Voices: the narrator and main characters use the candidate the user picked; anyone
else (walk-ons, or a main character not picked yet) gets a voice designed from their
description once (`voices/<slot>/auto/ref.wav`). A joint speaker "a+b" reads as "a".

Clips are content-addressed (`audio/clips/<hash>.wav`, the hash of reference, text,
emotion strength and take), so a job resumes after a pause or restart, and a flagged
line re-renders only its own run. The joined chapter is `audio/ch-NNNNN-<signature>.mp3`
(a new name per version: on Windows a file being streamed to the phone cannot be
replaced) with `audio/ch-NNNNN.json` naming it (runs with start and end times, for the
player and for flagging, and the reference clip each voice used).
Fixes from flagging are in `audio/ch-NNNNN.fix.json`.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from . import attribution, voices
from .library import _write_json, chapter_paragraphs
from .textio import paragraphs

VOICED = {"speech", "thought", "written"}
NARRATOR = voices.NARRATOR
NARRATOR_ALPHA, LINE_ALPHA = 0.35, 0.6
GAP_PARAGRAPH_MS, GAP_RUN_MS = 450, 150
EMOTION_CHUNK = 48  # lines per "emotions" step: a pause waits for at most one of them
STOP_AT = ("作者有话说", "作者有話說")  # author's notes at a chapter end are not read
QUOTE_MARKS = str.maketrans("", "", "“”「」")
MAX_TAKES = 20
UNIT_RE = re.compile(r"\A(\d{1,6})\.(\d{1,4})\Z")


def audio_dir(book: Path) -> Path:
    return book / "audio"


SIGNATURE_RE = re.compile(r"\A[0-9a-f]{16}\Z")


def chapter_mp3(book: Path, index: int, signature: str) -> Path:
    return audio_dir(book) / f"ch-{index:05d}-{signature}.mp3"


def read_index(book: Path, index: int) -> dict | None:
    data = attribution._read_json(chapter_index(book, index), None)
    if not isinstance(data, dict) or not isinstance(data.get("runs"), list):
        return None
    if not SIGNATURE_RE.fullmatch(str(data.get("signature", ""))):
        return None
    return data


def current_mp3(book: Path, index: int) -> Path | None:
    """The chapter's MP3 if it has one (an empty chapter has none)."""
    data = read_index(book, index)
    if data is None or not data["runs"]:
        return None
    path = chapter_mp3(book, index, data["signature"])
    return path if path.is_file() else None


def chapter_index(book: Path, index: int) -> Path:
    return audio_dir(book) / f"ch-{index:05d}.json"


def _fix_path(book: Path, index: int) -> Path:
    return audio_dir(book) / f"ch-{index:05d}.fix.json"


def auto_ref(book: Path, character_id: str) -> Path:
    return voices.voices_dir(book) / voices.slot(character_id) / "auto" / "ref.wav"


# --- book-level state ------------------------------------------------------------------


def read_book_state(book: Path) -> dict:
    state = attribution._read_json(audio_dir(book) / "state.json", None)
    return state if isinstance(state, dict) else {"version": 1, "approved": False}


def approve(book: Path) -> None:
    with voices.STATE_LOCK:
        state = read_book_state(book)
        state["approved"] = True
        audio_dir(book).mkdir(exist_ok=True)
        _write_json(audio_dir(book) / "state.json", state)


def chapters_meta(book: Path) -> list[dict]:
    return json.loads((book / "chapters.json").read_text(encoding="utf-8"))["chapters"]


def first_chapter(chapters: list[dict], done: set[int] | None = None) -> int:
    """The chapter played for approval: the first real chapter (not the front matter)
    whose cast is known, so a book analysed from chapter 50 on starts at chapter 50.
    Without one, the first real chapter."""
    real = [c["index"] for c in chapters if c.get("kind") in ("chapter", "whole")]
    for index in real:
        if done is not None and index in done:
            return index
    if done:
        return min(done)  # only front matter analysed
    return real[0] if real else chapters[0]["index"]


# --- fixes from flagging ---------------------------------------------------------------


def read_fixes(book: Path, index: int) -> dict:
    fixes = attribution._read_json(_fix_path(book, index), None)
    if not isinstance(fixes, dict):
        return {"speakers": {}, "takes": {}}
    for key in ("speakers", "takes"):
        if not isinstance(fixes.get(key), dict):
            fixes[key] = {}
    return fixes


def set_fix(book: Path, index: int, unit: str, speaker: str | None) -> None:
    """speaker None: a new take of the unit's run; else read the unit as that speaker."""
    with voices.STATE_LOCK:
        fixes = read_fixes(book, index)
        if speaker is None:
            fixes["takes"][unit] = min(int(fixes["takes"].get(unit, 0)) + 1, MAX_TAKES)
        else:
            fixes["speakers"][unit] = speaker
        audio_dir(book).mkdir(exist_ok=True)
        _write_json(_fix_path(book, index), fixes)


# --- the plan of a chapter -------------------------------------------------------------


@dataclass
class Unit:
    key: str  # "p.s": paragraph and segment index in the chapter's cast file
    kind: str
    speaker: str  # the speaker read, after fixes
    labelled: str  # the speaker from attribution
    text: str


@dataclass
class Run:
    voice: str
    units: list[Unit] = field(default_factory=list)
    paragraph_end: bool = False
    take: int = 0

    @property
    def text(self) -> str:
        return "".join(u.text for u in self.units)

    @property
    def key(self) -> str:
        return self.units[0].key


def _speakable(text: str) -> bool:
    return sum(ch.isalnum() for ch in text) >= 1


def voice_of(unit_kind: str, speaker: str) -> str:
    if unit_kind not in VOICED or not speaker or speaker == NARRATOR:
        return NARRATOR
    return speaker.split("+")[0]


def plan(book: Path, index: int, known: set[str]) -> list[Run]:
    """The runs of a chapter; [] if the chapter has no cast file or no speakable text.
    known: character ids that exist (anyone else reads as the narrator)."""
    record = attribution._read_json(attribution.cast_dir(book) / f"ch-{index:05d}.json", None)
    if not isinstance(record, dict) or not isinstance(record.get("paragraphs"), list):
        return []
    meta = next((c for c in chapters_meta(book) if c["index"] == index), None)
    if meta is None:
        return []
    cparas = chapter_paragraphs(
        paragraphs((book / "source.txt").read_text(encoding="utf-8")), meta)
    fixes = read_fixes(book, index)
    runs: list[Run] = []
    for entry in record["paragraphs"]:
        p = entry.get("p")
        if not isinstance(p, int) or not 0 <= p < len(cparas):
            continue
        text = cparas[p]
        if attribution.text_hash(text) != entry.get("hash"):
            continue  # the book changed under the cast file
        if text.lstrip().startswith(STOP_AT):
            break
        start_of_paragraph = len(runs)
        for s, seg in enumerate(entry.get("segments", [])):
            a, b = seg.get("start"), seg.get("end")
            if type(a) is not int or type(b) is not int:
                continue
            piece = text[a:b].translate(QUOTE_MARKS)
            if not _speakable(piece):
                continue  # "……" alone: nothing to read, and no run to end the paragraph
            key = f"{p}.{s}"
            kind = seg.get("kind", "narration")
            labelled = seg.get("speaker") or NARRATOR
            speaker = fixes["speakers"].get(key, labelled)
            voice = voice_of(kind if key not in fixes["speakers"] else "speech", speaker)
            if voice != NARRATOR and voice not in known:
                voice = NARRATOR
            unit = Unit(key, kind, speaker, labelled, piece)
            if len(runs) > start_of_paragraph and runs[-1].voice == voice:
                runs[-1].units.append(unit)
            else:
                runs.append(Run(voice, [unit]))
        if len(runs) > start_of_paragraph:
            runs[-1].paragraph_end = True
    for run in runs:
        take = fixes["takes"].get(run.key, 0)
        run.take = take if type(take) is int else 0
    return runs


def chapter_text(book: Path, index: int) -> tuple[list[str], dict[str, tuple[int, int]]]:
    """For following the narration in the text: the chapter's paragraphs (the heading
    first, numbered as in the unit keys) and where each unit "p.s" lies in its paragraph,
    as (start, end) in Unicode code points. A paragraph whose text no longer matches the
    cast file has no spans (the player then marks the whole paragraph)."""
    meta = next((c for c in chapters_meta(book) if c["index"] == index), None)
    if meta is None:
        return [], {}
    cparas = chapter_paragraphs(
        paragraphs((book / "source.txt").read_text(encoding="utf-8")), meta)
    record = attribution._read_json(attribution.cast_dir(book) / f"ch-{index:05d}.json", None)
    spans: dict[str, tuple[int, int]] = {}
    entries = record.get("paragraphs") if isinstance(record, dict) else None
    for entry in entries if isinstance(entries, list) else []:
        p = entry.get("p") if isinstance(entry, dict) else None
        if type(p) is not int or not 0 <= p < len(cparas):
            continue
        if attribution.text_hash(cparas[p]) != entry.get("hash"):
            continue
        segments = entry.get("segments")
        for s, seg in enumerate(segments if isinstance(segments, list) else []):
            a, b = (seg.get("start"), seg.get("end")) if isinstance(seg, dict) else (None, None)
            if type(a) is int and type(b) is int and 0 <= a < b <= len(cparas[p]):
                spans[f"{p}.{s}"] = (a, b)
    return cparas, spans


def add_text(book: Path, index: int, data: dict) -> None:
    """Adds to a chapter's index (read_index) what the player shows of its text: the
    chapter's paragraphs, and on each unit where it lies in its paragraph ("start",
    "end"). A run gets them only if they give the very text it reads: when the cast was
    redone after this audio was made, the same keys may point at other text."""
    data["paragraphs"], spans = chapter_text(book, index)
    for run in data["runs"]:
        units = run.get("units") or []
        found = [spans.get(unit.get("key")) for unit in units]
        if not found or None in found:
            continue
        read = "".join(
            data["paragraphs"][int(unit["key"].split(".")[0])][a:b].translate(QUOTE_MARKS)
            for unit, (a, b) in zip(units, found))
        if read != run.get("text"):
            continue
        for unit, (a, b) in zip(units, found):
            unit["start"], unit["end"] = a, b


def reference(book: Path, voice: str) -> Path:
    """The reference clip a voice reads with: the picked candidate, else its auto voice."""
    state = voices.read_state(book, voice)
    chosen = state.get("chosen")
    if isinstance(chosen, dict):
        ref = voices.candidate_dir(book, voice, chosen.get("round", 0), chosen.get("n", 0)) / "ref.wav"
        if ref.is_file():
            return ref
    return auto_ref(book, voice)


def ref_name(book: Path, ref: Path) -> str:
    return ref.relative_to(book).as_posix()


def clip_path(book: Path, ref: Path, run: Run) -> Path:
    alpha = NARRATOR_ALPHA if run.voice == NARRATOR else LINE_ALPHA
    rel = ref_name(book, ref)
    digest = hashlib.sha256(f"{rel}\0{run.text}\0{alpha}\0{run.take}".encode("utf-8")).hexdigest()
    return audio_dir(book) / "clips" / f"{digest[:24]}.wav"


# --- the GPU work of a render job ------------------------------------------------------


@dataclass
class Step:
    kind: str  # "design", "emotions", "clip", "join" or "empty" (a chapter with nothing to read)
    chapter: int
    request: dict
    out: Path  # the file the step makes ("emotions" makes none: the clips folder)
    runs: list[Run] | None = None  # join: the runs joined, in order
    signature: str = ""  # join: identifies the parts, to tell when it is out of date
    refs: dict | None = None  # join: voice -> reference clip used


def _clip_steps(book: Path, index: int, missing: list[Step]) -> list[Step]:
    """A chapter's missing clips in the order that renders fastest: one voice after
    another (the model keeps one voice's reference at a time; the join puts the clips
    back in reading order), and before every EMOTION_CHUNK of them an "emotions" step,
    so the emotion model is asked about those lines in a batch, not one by one."""
    first: dict[str, int] = {}
    for step in missing:
        first.setdefault(step.request["ref"], len(first))
    missing = sorted(missing, key=lambda step: first[step.request["ref"]])
    out: list[Step] = []
    for i in range(0, len(missing), EMOTION_CHUNK):
        chunk = missing[i:i + EMOTION_CHUNK]
        if len(chunk) > 1:  # one line gains nothing from a batch
            out.append(Step("emotions", index, {
                "op": "emotions", "texts": [step.request["text"] for step in chunk]},
                audio_dir(book) / "clips"))
        out.extend(chunk)
    return out


def steps_for(book: Path, chapters: list[int], characters: dict[str, dict]) -> list[Step]:
    """Every missing auto voice first (one VoiceDesign load), then per chapter its
    missing clips and the join. A chapter whose MP3 is up to date has no steps."""
    known = set(characters)
    designs: dict[str, Step] = {}
    rest: list[Step] = []
    queued: set[Path] = set()  # clips with a step already: the same line twice is one clip
    for index in chapters:
        runs = plan(book, index, known)
        parts = []
        missing = []
        refs: dict[str, str] = {}
        for run in runs:
            ref = reference(book, run.voice)
            refs[run.voice] = ref_name(book, ref)
            if not ref.is_file() and run.voice not in designs:
                character = None if run.voice == NARRATOR else characters.get(run.voice)
                designs[run.voice] = Step("design", index, {
                    "text": voices.REFERENCE_TEXT, "instruct": voices.instruct(character, None),
                    "seed": 1, "out": str(ref)}, ref)
            clip = clip_path(book, ref, run)
            alpha = NARRATOR_ALPHA if run.voice == NARRATOR else LINE_ALPHA
            parts.append([str(clip), GAP_PARAGRAPH_MS if run.paragraph_end else GAP_RUN_MS])
            if not clip.is_file() and clip not in queued:
                queued.add(clip)
                missing.append(Step("clip", index, {
                    "ref": str(ref), "text": run.text, "out": str(clip), "emo_alpha": alpha}, clip))
        speakers = [[u.key, u.speaker] for r in runs for u in r.units]
        signature = hashlib.sha256(json.dumps([parts, speakers]).encode("utf-8")).hexdigest()[:16]
        current = read_index(book, index)
        if (not missing and current is not None and current["signature"] == signature
                and (not runs or chapter_mp3(book, index, signature).is_file())):
            continue
        rest.extend(_clip_steps(book, index, missing))
        out = chapter_mp3(book, index, signature)
        step = Step("join" if parts else "empty", index,
                    {"op": "join", "parts": parts, "out": str(out)}, out, runs)
        step.signature, step.refs = signature, refs
        rest.append(step)
    return list(designs.values()) + rest


def write_index(book: Path, step: Step, durations: list[float]) -> None:
    """Runs with their times in the joined MP3, for the player and for flagging."""
    runs, index = step.runs or [], step.chapter
    if len(runs) != len(durations):
        raise ValueError("the join returned a different number of parts")
    t = 0.0
    out = []
    for run, seconds in zip(runs, durations):
        out.append({
            "key": run.key, "start": round(t, 2), "end": round(t + seconds, 2),
            "voice": run.voice, "text": run.text,
            "units": [{"key": u.key, "kind": u.kind, "speaker": u.speaker,
                       "fixed": u.speaker != u.labelled} for u in run.units],
        })
        t += seconds + (GAP_PARAGRAPH_MS if run.paragraph_end else GAP_RUN_MS) / 1000
    _write_json(chapter_index(book, index), {
        "version": 1, "chapter": index, "signature": step.signature,
        "seconds": round(t, 2), "refs": step.refs or {}, "fixes": fixes_digest(book, index),
        "runs": out})
    for old in audio_dir(book).glob(f"ch-{index:05d}-*.mp3"):
        if old != step.out:
            try:
                old.unlink()  # may be streaming to the phone; a later render retries
            except OSError:
                pass


def fixes_digest(book: Path, index: int) -> str:
    """Identifies the flag fixes a chapter was rendered with ("" for none)."""
    fixes = read_fixes(book, index)
    if not fixes["speakers"] and not fixes["takes"]:
        return ""
    return hashlib.sha256(json.dumps(fixes, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def audio_overview(book: Path) -> dict:
    """For the book list, without reading any index: how many chapters have an audio
    index, and when the newest one was written (ISO 8601, UTC; None without audio). An
    index whose mp3 went missing is counted too, which chapter_audio_info leaves out."""
    folder = audio_dir(book)
    count, newest = 0, None
    if folder.is_dir():
        for path in folder.glob("ch-*.json"):
            if not re.fullmatch(r"ch-(\d{5,})\.json", path.name):
                continue
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue  # removed meanwhile
            count += 1
            newest = mtime if newest is None else max(newest, mtime)
    updated = (datetime.fromtimestamp(newest, timezone.utc).isoformat(timespec="seconds")
               if newest is not None else None)
    return {"chapters": count, "updated": updated}


def chapter_audio_info(book: Path) -> dict[int, dict]:
    """Rendered chapters: index -> {"seconds", "stale"}; seconds 0 for a chapter with
    nothing to read. stale: a voice it uses has another reference clip now (picked anew),
    or a flag fix is not in it yet (its re-render was stopped)."""
    out: dict[int, dict] = {}
    folder = audio_dir(book)
    if not folder.is_dir():
        return out
    refs_now: dict[str, str] = {}
    for path in folder.glob("ch-*.json"):
        m = re.fullmatch(r"ch-(\d{5,})\.json", path.name)
        if not m:
            continue
        index = int(m.group(1))
        data = read_index(book, index)
        if data is None or (data["runs"] and current_mp3(book, index) is None):
            continue
        used = data.get("refs") if isinstance(data.get("refs"), dict) else {}
        stale = data.get("fixes", "") != fixes_digest(book, index)
        for voice, ref in used.items():
            if voice not in refs_now:
                refs_now[voice] = ref_name(book, reference(book, voice))
            stale = stale or refs_now[voice] != ref
        out[index] = {"seconds": data.get("seconds", 0), "stale": stale}
    return out
