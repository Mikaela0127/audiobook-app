"""Speaker attribution: a language model labels who speaks every quote, chapter by chapter.

The model gets the character list built so far and one chapter (or part of a long
chapter) as numbered paragraphs with a marker before every quote, and returns a short
label per marker plus the people it adds or changes. It returns only labels, never text,
so the book cannot be altered. DeepSeek's thinking is off: on the checked test chapters
it changed no label and was most of the cost (2026-12-22). Quotes are cut by
`quotes.quote_spans` (quote-split/1). The services, their prices and the client are in
`providers.py`.

Results live in `<book>/cast/`:
- `characters.json`: the character list (cast/0.1 `characters`);
- `ch-NNNNN.json`: one per finished chapter, in the shape of a cast/0.1 chapter;
- `status.json`: progress, failed chapters, token usage and line counts.
- `ch-NNNNN.partial.json`: labels of the parts done so far, for a chapter long enough
  to need several requests (a book without headings is one long chapter).
Every file is written after the character list it refers to, so a run stopped at any
point resumes at the first chapter (or part) without a result. A chapter that fails
(the provider refuses it, the answer is unusable) is recorded and skipped; starting
attribution again retries it.

The answer is untrusted: every id, name and label is checked and capped before it is
stored, and speakers missing from the character list go to the narrator.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .chapters import Chapter
from . import providers
from .library import _write_json
from .providers import CHUNK_CHARS, AttributionError, Model
from .quotes import SEGMENTER, quote_spans, text_hash
from .textio import clean_title, paragraphs

log = logging.getLogger(__name__)

# Books attributed before the CNY prices kept a USD total; the two DeepSeek price lists
# differ by this factor on every line, so the old total converts exactly.
USD_TO_CNY_PRICE = 8.0 / 1.2
# Only for clients older than the choice of provider, which show every estimate in CNY.
ROUGH_USD_TO_CNY = 7.0
# DeepSeek's peak hours: Beijing time, Monday to Friday, 09:00-12:00 and 14:00-18:00.
# Chinese public holidays are off-peak but are not known here, so they count as peak:
# an off-peak-only run may wait longer than needed, never pays more.
BEIJING = timezone(timedelta(hours=8))
PEAK_HOURS = ((9, 12), (14, 18))
OFFPEAK_RECHECK = 300  # seconds between checks while waiting for off-peak hours
# A request sent this close to the start of peak hours may arrive in them: wait instead.
PEAK_MARGIN = timedelta(seconds=30)

MAX_PART_CHARS = 4 * CHUNK_CHARS  # a single paragraph longer than this is not sent
MAX_MARKERS_PER_PART = 300  # and at most this many quotes
MAX_MISSING_SHARE = 0.1  # more markers missing than this: ask once more
MAX_CHARACTERS = 2000
MAX_NEW_PER_ANSWER = 200
MAX_LINE_KEYS = 4000  # distinct speakers (joint ids included) counted in status.json
MAX_JOINT_KEYS = 500  # of which joint ids, at most
PROMPT_LIST_CHARS = 40_000  # the character list sent with each request, at most
PROMPT_ALIASES = 8  # aliases per character sent with each request
MAX_CONSECUTIVE_FAILURES = 5  # failed chapters in a row (not refusals): stop the job
MAX_CONSECUTIVE_REFUSALS = 20  # refused chapters in a row: this model will not do this book

GENDERS = ("male", "female", "unknown")
AGE_BANDS = ("child", "teen", "young-adult", "adult", "middle-aged", "elderly", "unknown")
ID_RE = re.compile(r"\A[a-z0-9]+(?:-[a-z0-9]+)*\Z")
MAX_ID_CHARS = 64

_KINDS_TEXT = """- kind: "speech" (spoken aloud), "thought" (inner voice in quotes), "written" (a letter,
  edict or note in quotes), or "other" (a quoted term, title or name; nobody's words)."""
_KIND_PREFIXES = {"t": "thought", "w": "written"}  # in an answer; speech has none
# Shaped like a speaker id, but a slip of the model, not a person.
_NOT_SPEAKERS = frozenset("t w speech thought written other none null unknown nobody".split())

_HINTS = """Chinese dialogue often omits speech tags: use turn-taking, forms of address (a
character is often addressed by an alias), who was just mentioned, and the content.
The last named person before a quote is not always the speaker; it may be the listener."""

SYSTEM_PROMPT = f"""You label speakers in a Chinese novel for a multi-voice audiobook. Every
character gets one voice for the whole book, so each person must keep exactly one id.

You get the character list built so far from earlier chapters (JSON; it may be empty)
and one chapter, or one part of a long chapter, as numbered paragraphs. Every quoted
passage is preceded by a numbered marker like ⟨7⟩. For EVERY marker, decide:

{_KINDS_TEXT}
- speaker: for speech, thought and written, a character id. Use the id from the list
  when the speaker is already there. Otherwise add the person to the list under a new
  id (lowercase pinyin with hyphens, such as "zhang-san"). Omit for "other".

Keep the list clean. One person is often called by a full name, a title (二少爷, 王爷),
a kinship term (父亲, 母亲) or a nickname. Before adding an id, check whether the person
is already in the list under another name; if so, use that id and add the new name to
its aliases. An unnamed minor speaker (a guard, a servant) gets a descriptive id such
as "guard-1"; reuse it only when the text shows it is the same person. Two or more
people speaking together get one speaker id joining theirs with "+", such as
"zhang-san+li-si"; such a joint id is not added to the list.

{_HINTS}

Return only JSON: {{"characters": [...], "labels": {{"1": "zhang-san", "2": "t:li-si", ...}}}}.
"labels" has one entry per marker, in order: the marker number, then the speaker id
alone for speech, "t:" and the id for thought, "w:" and the id for written, or "-" for
other.
"characters" lists only the people who are new in this text, and earlier people whose
entry you change (for example to add an alias), each with every field:
{{"id": "...", "name": "...", "aliases": ["..."], "gender": "male|female|unknown",
"age_band": "child|teen|young-adult|adult|middle-aged|elderly|unknown",
"voice": "one line in English on how they should sound: pitch, pace, temperament",
"minor": true or false}}. "minor" is true for walk-ons such as a servant or a guard."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _utcnow() -> datetime:
    """The clock for peak hours (tests replace it)."""
    return datetime.now(timezone.utc)


def peak_ends(when: datetime) -> datetime | None:
    """When the peak period around `when` ends, or None when `when` is off-peak."""
    t = when.astimezone(BEIJING)
    if t.weekday() >= 5:
        return None
    for start, end in PEAK_HOURS:
        if start <= t.hour < end:
            return t.replace(hour=end, minute=0, second=0, microsecond=0)
    return None


def is_peak(when: datetime) -> bool:
    return peak_ends(when) is not None


# --- the request ----------------------------------------------------------------------


@dataclass
class Part:
    """One request: some paragraphs of a chapter, with the markers inside them."""

    text: str
    markers: list[str]


@dataclass
class ChapterText:
    index: int
    paragraphs: list[str]  # p0 is the heading when has_heading
    has_heading: bool
    spans: list[list[tuple[int, int]]] = field(default_factory=list)  # quotes per paragraph

    @classmethod
    def from_book(cls, paras: list[str], chapter: Chapter) -> "ChapterText":
        body = paras[chapter.start:chapter.end]
        has_heading = chapter.heading is not None
        cparas = ([paras[chapter.heading]] if has_heading else []) + body
        spans = [[] if (has_heading and p == 0) else quote_spans(t)
                 for p, t in enumerate(cparas)]
        return cls(chapter.index, cparas, has_heading, spans)

    def marker(self, p: int, n: int) -> str:
        return f"{self.index}.{p}.{n}"

    def markers(self) -> list[str]:
        return [self.marker(p, n) for p, s in enumerate(self.spans) for n in range(1, len(s) + 1)]

    def line(self, p: int) -> str:
        text = self.paragraphs[p]
        if self.has_heading and p == 0:
            return f"p0 [heading]: {text}"
        out, last = [], 0
        for n, (start, _end) in enumerate(self.spans[p], 1):
            out.append(text[last:start])
            out.append(f"⟨{self.marker(p, n)}⟩")
            last = start
        out.append(text[last:])
        return f"p{p}: " + "".join(out)

    def parts(self, chunk: int | None = None) -> list[Part]:
        groups: list[list[int]] = [[]]
        size = quotes = 0
        for p, text in enumerate(self.paragraphs):
            n = len(self.spans[p])
            if groups[-1] and (size + len(text) > (chunk or CHUNK_CHARS) or quotes + n > MAX_MARKERS_PER_PART):
                groups.append([])
                size = quotes = 0
            groups[-1].append(p)
            size += len(text)
            quotes += n
        parts = []
        for ps in groups:
            if not any(self.spans[p] for p in ps):
                continue  # no quotes here: nothing to ask
            too_many = sum(len(self.spans[p]) for p in ps) > MAX_MARKERS_PER_PART
            if too_many or sum(len(self.paragraphs[p]) for p in ps) > MAX_PART_CHARS:
                raise AttributionError("too_long", fatal=False)
            parts.append(Part(
                "\n".join(self.line(p) for p in ps),
                [self.marker(p, n) for p in ps for n in range(1, len(self.spans[p]) + 1)],
            ))
        return parts


def _total(counts) -> int:
    if not isinstance(counts, dict):
        return 0
    return sum(v for v in counts.values() if isinstance(v, int))


def prompt_list(characters: list[dict], lines: dict, recent: frozenset | set = frozenset()) -> str:
    """The character list as sent with a request, at most PROMPT_LIST_CHARS long. Over
    that, walk-ons with the fewest lines are left out first, and people added earlier in
    the same chapter (`recent`, not counted yet) last; list order is kept."""
    entries = [json.dumps({"id": c["id"], "name": c["name"], "aliases": c["aliases"][:PROMPT_ALIASES],
                           "gender": c["gender"], "minor": c["minor"]}, ensure_ascii=False)
               for c in characters]
    size = sum(len(e) + 1 for e in entries) + 1
    keep = [True] * len(entries)
    order = sorted(range(len(characters)),
                   key=lambda i: (characters[i]["id"] in recent, not characters[i]["minor"],
                                  _total(lines.get(characters[i]["id"])), -i))
    for i in order:
        if size <= PROMPT_LIST_CHARS:
            break
        keep[i] = False
        size -= len(entries[i]) + 1
    return "[" + ",".join(e for e, k in zip(entries, keep) if k) + "]"


def user_message(characters: list[dict], lines: dict, part: Part, number: int, total: int,
                 recent: frozenset | set = frozenset()) -> str:
    """The character list goes here, not in the system prompt, so that the system prompt
    stays the same across requests and can hit the provider's prompt cache. Markers are
    numbered 1..n in the order of `part.markers`, to keep the answer short."""
    text = part.text
    for n, marker in enumerate(part.markers, 1):
        text = text.replace(f"⟨{marker}⟩", f"⟨{n}⟩", 1)
    where = f"Chapter, part {number} of {total}:" if total > 1 else "Chapter:"
    return ("Character list so far:\n" + prompt_list(characters, lines, recent)
            + f"\n\n{where}\n" + text)


# --- the answer -----------------------------------------------------------------------


def _text(value, cap: int) -> str:
    return clean_title(value)[:cap] if isinstance(value, str) else ""


def valid_id(value) -> bool:
    return isinstance(value, str) and len(value) <= MAX_ID_CHARS and bool(ID_RE.match(value))


def valid_speaker(value) -> bool:
    """A character id, or ids joined with + for people speaking together."""
    if not isinstance(value, str) or len(value) > 4 * MAX_ID_CHARS + 3:
        return False
    members = value.split("+")
    return 1 <= len(members) <= 4 and all(valid_id(m) for m in members)


def clean_character(raw) -> dict | None:
    if not isinstance(raw, dict) or not valid_id(raw.get("id")):
        return None
    aliases = raw.get("aliases") if isinstance(raw.get("aliases"), list) else []
    name = _text(raw.get("name"), 40) or raw["id"]
    return {
        "id": raw["id"],
        "name": name,
        "aliases": list(dict.fromkeys(a for a in (_text(x, 40) for x in aliases[:30]) if a and a != name)),
        "gender": raw.get("gender") if raw.get("gender") in GENDERS else "unknown",
        "age_band": raw.get("age_band") if raw.get("age_band") in AGE_BANDS else "unknown",
        "voice": _text(raw.get("voice"), 200),
        "minor": raw.get("minor") is True,
    }


def merge_characters(characters: list[dict], updates: list[dict]) -> list[dict]:
    """Add new people; for known ids, add aliases and fill fields, never rename."""
    by_id = {c["id"]: c for c in characters}
    out = list(characters)
    for upd in updates:
        old = by_id.get(upd["id"])
        if old is None:
            if len(out) >= MAX_CHARACTERS:
                continue
            by_id[upd["id"]] = upd
            out.append(upd)
            continue
        # An update without a name gets the id as its name: not an alias.
        names = [upd["name"]] if upd["name"] not in (old["name"], upd["id"]) else []
        aliases = dict.fromkeys(old["aliases"] + names + upd["aliases"])
        old["aliases"] = [a for a in aliases if a != old["name"]][:60]
        for key in ("gender", "age_band"):
            if old[key] == "unknown":
                old[key] = upd[key]
        if not old["voice"]:
            old["voice"] = upd["voice"]
        old["minor"] = old["minor"] and upd["minor"]
    return out


def parse_answer(content: str, markers: list[str]) -> tuple[list[dict], dict[str, dict]]:
    """(character updates, labels for the expected markers). Labels that are missing or
    malformed are left out; the caller decides what a missing label means."""
    try:
        data = json.loads(content)
    except (ValueError, RecursionError):
        raise AttributionError("bad_response", fatal=False) from None
    if not isinstance(data, dict):
        raise AttributionError("bad_response", fatal=False)
    raw_chars = data.get("characters") if isinstance(data.get("characters"), list) else []
    updates = [c for c in (clean_character(r) for r in raw_chars[:MAX_NEW_PER_ANSWER]) if c]
    raw_labels = data.get("labels") if isinstance(data.get("labels"), dict) else {}
    labels = {}
    for n, marker in enumerate(markers, 1):
        raw = raw_labels.get(str(n))
        if raw == "-":
            labels[marker] = {"kind": "other", "confidence": "high"}
            continue
        if not isinstance(raw, str):
            continue
        prefix, colon, rest = raw.partition(":")
        kind, speaker = (_KIND_PREFIXES.get(prefix), rest) if colon else ("speech", raw)
        if kind and valid_speaker(speaker) and _NOT_SPEAKERS.isdisjoint(speaker.split("+")):
            labels[marker] = {"kind": kind, "confidence": "high", "speaker": speaker}
    return updates, labels


def drop_silent_newcomers(characters: list[dict], updates: list[dict],
                          labels: dict[str, dict]) -> list[dict]:
    """The updates without new people who say nothing in this text: the model also lists
    some who are only mentioned, and they would get a voice and lengthen every request."""
    keep = {c["id"] for c in characters}
    keep.update(m for label in labels.values() for m in label.get("speaker", "").split("+"))
    return [u for u in updates if u["id"] in keep]


def add_unlisted_speakers(characters: list[dict], labels: dict[str, dict]) -> list[dict]:
    """A speaker id the model used but did not list gets a bare minor entry."""
    known = {c["id"] for c in characters}
    extra = []
    for label in labels.values():
        for member in label.get("speaker", "").split("+"):
            if member and member not in known and len(extra) < MAX_NEW_PER_ANSWER:
                known.add(member)
                extra.append(clean_character({"id": member, "minor": True}))
    return merge_characters(characters, extra)


def drop_unknown_speakers(characters: list[dict], labels: dict[str, dict]) -> dict[str, dict]:
    """Labels whose speaker is not (all) in the list go to the narrator, so every speaker
    in a chapter file is a listed character (the list is capped)."""
    known = {c["id"] for c in characters}
    out = {}
    for marker, label in labels.items():
        speaker = label.get("speaker")
        if speaker and not all(m in known for m in speaker.split("+")):
            label = {"kind": "other", "confidence": "missing"}
        out[marker] = label
    return out


# --- the run --------------------------------------------------------------------------


def cast_dir(book: Path) -> Path:
    return book / "cast"


def chapter_file(book: Path, index: int) -> Path:
    return cast_dir(book) / f"ch-{index:05d}.json"


def partial_file(book: Path, index: int) -> Path:
    return cast_dir(book) / f"ch-{index:05d}.partial.json"


_SAME = object()


def _read_json(path: Path, default, damaged=_SAME):
    """A JSON file, or `default` if it is missing (`damaged` if it does not parse; by
    default the same). Retries briefly while Windows reports it in use (it is being
    replaced, or scanned)."""
    delay = 0.05
    for attempt in range(6):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return default
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(delay)
            delay *= 2
        except (ValueError, RecursionError):
            log.warning("attribution: %s is damaged; ignoring it", path.name)
            return default if damaged is _SAME else damaged
    return default


def chapter_record(text: ChapterText, labels: dict[str, dict]) -> dict:
    """The chapter in cast/0.1 shape; a quote with no usable label goes to the narrator."""
    out = []
    for p, para in enumerate(text.paragraphs):
        segments, last = [], 0
        for n, (start, end) in enumerate(text.spans[p], 1):
            if start > last:
                segments.append({"start": last, "end": start, "kind": "narration"})
            label = labels.get(text.marker(p, n))
            if label is None:
                segments.append({"start": start, "end": end, "kind": "other",
                                 "confidence": "missing"})
            else:
                segments.append({"start": start, "end": end, **label})
            last = end
        if last < len(para) or not segments:
            segments.append({"start": last, "end": len(para), "kind": "narration"})
        out.append({"p": p, "hash": text_hash(para), "segments": segments})
    return {
        "chapter": text.index,
        "heading": text.has_heading,
        "hash": text_hash("\n".join(text.paragraphs)),
        "paragraph_count": len(text.paragraphs),
        "segmenter": SEGMENTER,
        "paragraphs": out,
    }


def _counts_full(lines: dict, speaker: str) -> bool:
    """No room for a new speaker in the counts (checked only for a new one)."""
    if len(lines) >= MAX_LINE_KEYS:
        return True
    return "+" in speaker and sum("+" in k for k in lines) >= MAX_JOINT_KEYS


def count_lines(record: dict, lines: dict[str, dict[str, int]]) -> int:
    """Add a chapter's quotes to per-speaker counts; return quotes the narrator reads."""
    narrator = 0
    for para in record["paragraphs"]:
        for seg in para["segments"]:
            kind = seg["kind"]
            if kind == "narration":
                continue
            speaker = seg.get("speaker")
            if not speaker or (speaker not in lines and _counts_full(lines, speaker)):
                narrator += 1
                continue
            entry = lines.setdefault(speaker, {"speech": 0, "thought": 0, "written": 0})
            entry[kind] = entry.get(kind, 0) + 1
    return narrator


def _add_usage(total: dict, usage: dict, when: datetime | None = None,
               model: Model = providers.DEFAULT) -> None:
    """Add a request to a book's totals. Money is kept per currency, never added across."""
    tokens = providers.count_tokens(usage)
    total["prompt_tokens"] = total.get("prompt_tokens", 0) + tokens["prompt"]
    total["completion_tokens"] = total.get("completion_tokens", 0) + tokens["out"]
    total["requests"] = total.get("requests", 0) + 1
    rate = 0.5 if model.provider.offpeak and not is_peak(when or _utcnow()) else 1.0
    spent = rate * providers.cost(model, tokens)
    total["cost_cny"] = cost_cny(total)  # an old USD total is converted on the way
    if model.provider.currency == "CNY":
        total["cost_cny"] = round(total["cost_cny"] + spent, 5)
    else:
        total["cost_usd"] = round(cost_usd(total) + spent, 6)


class _Stopped(Exception):
    pass


class _Unchosen(Exception):
    """The user took the chapter being labelled out of the selection."""


class BookRun:
    """One pass over a book's chapters. Owns the in-memory character list and counts."""

    def __init__(self, book: Path, client, should_stop: Callable[[], bool],
                 wait: Callable[[float], bool], gate: Callable[[], None] = lambda: None,
                 model: Model = providers.DEFAULT):
        self.model = model  # for the price
        self.gate = gate  # called before every request: off-peak wait, chapter still chosen
        self.book = book
        self.folder = cast_dir(book)
        self.client = client
        self.should_stop = should_stop
        self.wait = wait
        self.folder.mkdir(exist_ok=True)
        # The one file that cannot be rebuilt: chapter files refer to its ids.
        stored = _read_json(self.folder / "characters.json", None, damaged=False)
        chars = stored.get("characters") if isinstance(stored, dict) else None
        if stored is False or (stored is not None and not isinstance(chars, list)):
            raise AttributionError("damaged_cast", fatal=True)
        self.characters: list[dict] = chars or []
        self.had_characters = stored is not None  # else partial files are not trusted
        self._written = json.dumps(self.characters, ensure_ascii=False, sort_keys=True)
        status = _read_json(self.folder / "status.json", {})
        usage = status.get("usage") if isinstance(status, dict) else None
        self.usage: dict = usage if isinstance(usage, dict) else {}
        self.lines: dict[str, dict[str, int]] = {}

    def save_characters(self, characters: list[dict]) -> None:
        """Written only when it changed (it can be large, and changes rarely)."""
        self.characters = characters
        text = json.dumps(characters, ensure_ascii=False, sort_keys=True)
        if text != self._written:
            _write_json(self.folder / "characters.json", {"version": 1, "characters": characters})
            self._written = text

    def ask(self, characters: list[dict], part: Part, number: int, total: int,
            recent: set[str]):
        """(character updates, labels) for one part; a second ask when many are missing."""
        message = user_message(characters, self.lines, part, number, total, recent)
        updates: list[dict] = []
        labels: dict[str, dict] = {}
        for attempt in range(2):
            if attempt and self.should_stop():
                raise _Stopped  # do not pay for the second ask
            self.gate()
            sent = [_utcnow()]  # the price is the one when the request is sent

            def retry_wait(seconds: float) -> bool:
                # The client waits before resending after a 429, 5xx or network error:
                # by then peak hours may have begun, or the chapter been unchosen.
                if self.wait(seconds):
                    return True
                self.gate()
                sent[0] = _utcnow()
                return False

            try:
                answer = self.client.complete(SYSTEM_PROMPT, message, retry_wait)
            except AttributionError as exc:
                if exc.usage:
                    _add_usage(self.usage, exc.usage, sent[0], self.model)
                raise
            _add_usage(self.usage, answer.usage, sent[0], self.model)
            new_updates, got = parse_answer(answer.content, part.markers)
            updates += new_updates
            labels.update(got)  # a later answer wins where both have a label
            missing = len(part.markers) - len(labels)
            if missing <= MAX_MISSING_SHARE * len(part.markers):
                break
        return updates, labels

    def label_chapter(self, text: ChapterText, on_part: Callable[[], None] = lambda: None
                      ) -> dict[str, dict]:
        """Labels for every marker of a chapter. Saves progress after each part of a
        chapter that needs several requests (then calls on_part); raises _Stopped when
        asked to stop."""
        chunk = self.model.chunk_chars or CHUNK_CHARS
        parts = text.parts(chunk)
        chash = text_hash("\n".join(text.paragraphs))
        ppath = partial_file(self.book, text.index)
        start, labels = 0, {}
        partial = _read_json(ppath, None) if len(parts) > 1 else None
        if (self.had_characters and isinstance(partial, dict) and partial.get("hash") == chash
                and partial.get("parts") == len(parts)
                and partial.get("chunk", CHUNK_CHARS) == chunk and isinstance(partial.get("labels"), dict)
                and all(isinstance(v, dict) for v in partial["labels"].values())
                and type(partial.get("done")) is int and 0 < partial["done"] < len(parts)):
            start = partial["done"]
            labels = drop_unknown_speakers(self.characters, partial["labels"])
        # A copy: an unfinished part leaves the shared list untouched (finished parts
        # of a long chapter are saved, with the list, as they complete).
        characters = [dict(c, aliases=list(c["aliases"])) for c in self.characters]
        before = {c["id"] for c in characters}
        for number in range(start, len(parts)):
            if self.should_stop():
                raise _Stopped
            part = parts[number]
            recent = {c["id"] for c in characters} - before
            updates, got = self.ask(characters, part, number + 1, len(parts), recent)
            updates = drop_silent_newcomers(characters, updates, got)
            characters = merge_characters(characters, updates)
            characters = add_unlisted_speakers(characters, got)
            labels.update(drop_unknown_speakers(characters, got))
            if number + 1 < len(parts):
                self.save_characters(characters)
                _write_json(ppath, {"version": 1, "hash": chash, "parts": len(parts), "chunk": chunk,
                                    "done": number + 1, "labels": labels})
                on_part()
        self.characters = characters
        return labels


def run_book(book: Path, client, should_stop: Callable[[], bool],
             wait: Callable[[float], bool], model: Model = providers.DEFAULT) -> str:
    """Label every selected chapter without a result yet (options.json: which chapters,
    off-peak hours only; read again before each chapter, so a change applies to a running
    job). Returns "done" or "stopped"; raises a fatal AttributionError. Writes progress
    to status.json as it goes."""
    if should_stop():
        return "stopped"
    meta = json.loads((book / "chapters.json").read_text(encoding="utf-8"))
    chapters = [Chapter(**c) for c in meta["chapters"]]
    paras = paragraphs((book / "source.txt").read_text(encoding="utf-8"))
    run = BookRun(book, client, should_stop, wait, lambda: gate(), model)
    narrator = 0
    done_set: set[int] = set()
    for chapter in chapters:
        record = _read_json(chapter_file(book, chapter.index), None)
        if isinstance(record, dict) and isinstance(record.get("paragraphs"), list):
            narrator += count_lines(record, run.lines)
            done_set.add(chapter.index)
    failed: list[dict] = []
    failures_in_a_row = refusals_in_a_row = 0
    all_indexes = {c.index for c in chapters}
    tried: set[int] = set()  # failed in this run: retried by the next start, not now
    current = {"index": None}

    def selected(options: dict | None = None) -> set[int]:
        chosen = (options or read_options(book, strict=True))["chapters"]
        return all_indexes if chosen is None else all_indexes & set(chosen)

    def save(state: str) -> None:
        chosen = read_options(book)["chapters"]  # never raises: a stop must still be saved
        sel = all_indexes if chosen is None else all_indexes & set(chosen)
        _write_json(run.folder / "status.json", {
            "version": 1, "state": state, "updated": _now(), "model": model.wire_id,
            "chapters_total": len(sel), "chapters_done": len(done_set & sel), "failed": failed,
            "usage": run.usage, "lines": run.lines, "narrator_quotes": narrator,
        })

    def gate() -> None:
        """Before every request: the chapter must still be chosen, and with the off-peak
        option, wait until a little past the start of peak hours is not ahead."""
        waited = False
        while True:
            options = read_options(book, strict=True)  # one snapshot for both checks
            if current["index"] not in selected(options):
                raise _Unchosen
            if not (options["offpeak"] and model.provider.offpeak):
                break
            now = _utcnow()
            end = peak_ends(now) or peak_ends(now + PEAK_MARGIN)
            if end is None:
                break
            if not waited:
                save("waiting_offpeak")
                waited = True
            if wait(min(max((end - now).total_seconds(), 1.0), OFFPEAK_RECHECK)):
                raise _Stopped
        if waited:
            save("running")

    def next_chapter() -> Chapter | None:
        """The first chosen chapter not done or failed yet, looked up again each time,
        so a chapter added to the selection during the run is not passed over."""
        sel = selected()
        for chapter in chapters:
            if chapter.index in sel and chapter.index not in done_set | tried:
                return chapter
        return None

    save("running")
    while (chapter := next_chapter()) is not None:
        current["index"] = chapter.index
        if should_stop():
            save("stopped")
            return "stopped"
        text = ChapterText.from_book(paras, chapter)
        try:
            labels = run.label_chapter(text, lambda: save("running"))
        except _Stopped:
            save("stopped")
            return "stopped"
        except _Unchosen:
            save("running")  # its finished parts were saved; it is just not done
            continue
        except AttributionError as exc:
            if exc.code == "stopped":
                save("stopped")
                return "stopped"
            if exc.fatal:
                save("failed")
                raise
            log.warning("attribution: chapter %d failed: %s", chapter.index, exc.code)
            failed.append({"index": chapter.index, "code": exc.code})
            tried.add(chapter.index)
            # A refusal is about one chapter's content, until very many come in a row, and
            # too_long costs nothing; other failures in a row mean something is wrong with
            # every request: stop paying.
            if exc.code == "content_filter":
                refusals_in_a_row += 1
            if exc.code not in ("content_filter", "too_long"):
                failures_in_a_row += 1
            if failures_in_a_row >= MAX_CONSECUTIVE_FAILURES or refusals_in_a_row >= MAX_CONSECUTIVE_REFUSALS:
                save("failed")
                raise AttributionError("too_many_failures", fatal=True) from None
            save("running")
            continue
        failures_in_a_row = refusals_in_a_row = 0
        record = chapter_record(text, labels)
        run.save_characters(run.characters)
        _write_json(chapter_file(book, chapter.index), record)
        try:
            partial_file(book, chapter.index).unlink(missing_ok=True)
        except OSError:
            log.warning("attribution: could not remove a partial file; it is ignored later")
        narrator += count_lines(record, run.lines)
        done_set.add(chapter.index)
        save("running")
    save("done")
    return "done"


# --- reading results for the API ------------------------------------------------------


def _status(book: Path) -> dict:
    status = _read_json(cast_dir(book) / "status.json", {})
    return status if isinstance(status, dict) else {}


def _amount(value) -> float | None:
    """A sum from a book's file; None when it is not one (missing, negative, NaN, ...)."""
    if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value < 1e9:
        return float(value)
    return None


def cost_cny(usage: dict) -> float:
    """The CNY spent so far; a total kept in USD before the CNY prices is converted."""
    value = _amount(usage.get("cost_cny"))
    if value is None:
        value = round((_amount(usage.get("cost_usd_peak")) or 0.0) * USD_TO_CNY_PRICE, 5)
    return value


def cost_usd(usage: dict) -> float:
    """The USD spent with the services that charge in USD (the old DeepSeek total in USD
    is `cost_usd_peak`, and counts as CNY)."""
    return _amount(usage.get("cost_usd")) or 0.0


_options_lock = threading.Lock()


def read_options(book: Path, strict: bool = False) -> dict:
    """Which chapters to attribute (None: all), whether to wait for off-peak hours, and
    the model the book was started with (None: not recorded). A damaged file must not
    turn into "all chapters at peak prices" for a run: strict (the run) raises a fatal
    error; the API just shows the defaults."""
    raw = _read_json(cast_dir(book) / "options.json", {}, damaged=None)
    chosen = raw.get("chapters") if isinstance(raw, dict) else None
    ok = (isinstance(raw, dict) and (chosen is None or (
        isinstance(chosen, list) and all(type(i) is int for i in chosen)))
        and type(raw.get("offpeak", False)) is bool)
    model = providers.find(raw.get("provider"), raw.get("model"), book.parent / "_server") if ok else None
    if ok and strict and model is None and raw.get("model") is not None:
        ok = False  # a model this version does not have: never go on with another by itself
    if not ok:
        if strict:
            raise AttributionError("damaged_options", fatal=True)
        return {"chapters": None, "offpeak": False, "model": None}
    return {"chapters": chosen, "offpeak": raw.get("offpeak") is True,
            "model": model}


def lost_model(book: Path) -> bool:
    """The book names a model that cannot be found (its own settings file is damaged):
    starting it again must not go on with another one unasked."""
    raw = _read_json(cast_dir(book) / "options.json", {}, damaged=None)
    return (isinstance(raw, dict) and raw.get("model") is not None
            and providers.find(raw.get("provider"), raw.get("model"), book.parent / "_server") is None)


def write_options(book: Path, chapters: list[int] | None, offpeak: bool, model: Model) -> None:
    with _options_lock:
        cast_dir(book).mkdir(exist_ok=True)
        _write_json(cast_dir(book) / "options.json", {
            "version": 1, "chapters": None if chapters is None else sorted(set(chapters)),
            "offpeak": bool(offpeak), "provider": model.provider.id, "model": model.id})


def book_model(book: Path, chosen: Model, strict: bool = False) -> Model:
    """The model that labels this book. A book keeps the one it was started with, so its
    chapters are labelled alike; `chosen` (the control panel's) is for a new book. Books
    started before there was a choice used DeepSeek. strict: as in read_options."""
    model = read_options(book, strict)["model"]
    if model is not None:
        return model
    return providers.DEFAULT if (cast_dir(book) / "status.json").exists() else chosen


def summary(book: Path, chapters: list[dict], now: datetime | None = None,
            chosen: Model = providers.DEFAULT) -> dict:
    """Progress and money for the API. `chapters` is the book's list (index, chars);
    `chosen` is the control panel's model."""
    status = _status(book)
    usage = status.get("usage") if isinstance(status.get("usage"), dict) else {}
    options = read_options(book)
    done = done_chapters(book)
    indexes = {c["index"] for c in chapters}
    sel = indexes if options["chapters"] is None else indexes & set(options["chapters"])
    left = sum(c["chars"] for c in chapters if c["index"] in sel and c["index"] not in done)
    end = peak_ends(now or _utcnow())
    model = book_model(book, chosen)
    old_rate = model.per_1k_chars * (1 if model.provider.currency == "CNY" else ROUGH_USD_TO_CNY)
    return {
        "chapters_total": len(sel),
        "chapters_done": len(done & sel),
        "failed": status.get("failed", []),
        "selection": options["chapters"],
        "offpeak": options["offpeak"],
        "waiting_offpeak": status.get("state") == "waiting_offpeak",
        "peak_now": end is not None,
        "peak_ends": end.astimezone(timezone.utc).isoformat(timespec="seconds") if end else None,
        "model": model.describe(),
        # Set when the control panel now names another model: the user may switch to it. Also
        # when the book's own cannot be found: a start is refused then unless they switch.
        "other_model": chosen.describe() if chosen.key != model.key or lost_model(book) else None,
        "cost_cny": round(cost_cny(usage), 4),
        "cost_usd": round(cost_usd(usage), 6),
        # Read only by clients older than `model`.
        "estimate_cny_peak": round(left / 1000 * old_rate, 2),
        "estimate_cny_offpeak": round(left / 1000 * old_rate / 2, 2),
        "cny_per_1k_chars_peak": round(old_rate, 5),
    }


def done_chapters(book: Path) -> set[int]:
    folder = cast_dir(book)
    if not folder.is_dir():
        return set()
    out = set()
    for entry in folder.glob("ch-*.json"):
        m = re.fullmatch(r"ch-(\d{5,})\.json", entry.name)
        if m:
            out.add(int(m.group(1)))
    return out


MAX_JOINT_SHOWN = 50


def cast(book: Path) -> dict:
    """Characters with line counts, most lines first; joint speakers listed apart."""
    stored = _read_json(cast_dir(book) / "characters.json", {})
    characters = stored.get("characters") if isinstance(stored, dict) else None
    characters = characters if isinstance(characters, list) else []
    status = _status(book)
    lines = status.get("lines") if isinstance(status.get("lines"), dict) else {}
    listed = []
    for c in characters:
        counts = lines.get(c["id"], {})
        listed.append({**c, "lines": _total(counts), "by_kind": counts})
    listed.sort(key=lambda c: (-c["lines"], c["id"]))
    joint = sorted(({"id": k, "lines": _total(v)} for k, v in lines.items() if "+" in k),
                   key=lambda j: (-j["lines"], j["id"]))[:MAX_JOINT_SHOWN]
    names = {c["id"]: c["name"] for c in characters}
    for j in joint:
        j["names"] = [names.get(m, m) for m in j["id"].split("+")]
    return {
        "characters": listed,
        "joint": joint,
        "narrator_quotes": status.get("narrator_quotes", 0),
        "chapters_done": status.get("chapters_done", 0),
        "chapters_total": status.get("chapters_total", 0),
    }
