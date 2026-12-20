// Pure rules of the follow-along player: how a chapter's text is cut into the pieces its
// lines read (so the line being read can be highlighted and any line tapped), which line
// is current, where "previous line" and "next line" go, the colour of a speaker's tag,
// and what the sleep timer does. Tested with node --test.
import { paragraphOf } from "./offline.ts";
import type { Run, Unit } from "./types";

// --- the chapter's text as pieces ----------------------------------------------------------

/** A stretch of a paragraph. `run` is the line that reads it; -1: plain text, not read. */
export type Piece = {
  text: string;
  run: number;
  unit: Unit | null;
  tag: string | null; // the speaker whose tag goes before this piece, if one does
};

export type Paragraph = { number: number; pieces: Piece[] }; // numbered as in the run keys

export type Model = {
  paragraphs: Paragraph[];
  /** Per run: the places in `paragraphs` that hold its pieces, in order (none: no text). */
  where: number[][];
  /** Per run: how far into its first paragraph it starts, 0 to 1 (to scroll to it). */
  depth: number[];
};

type Cut = { pieces: Piece[]; starts: number[] }; // starts: each piece's `depth`

const piece = (text: string, run: number, unit: Unit | null): Piece => ({ text, run, unit, tag: null });

const hasSpan = (u: Unit) => Number.isInteger(u.start) && Number.isInteger(u.end);

const unitsOf = (run: Run): Unit[] => (Array.isArray(run.units) ? run.units.filter(Boolean) : []);

function gather<T>(groups: Map<number, T[]>, paragraph: number, item: T) {
  const list = groups.get(paragraph);
  if (list) list.push(item);
  else groups.set(paragraph, [item]);
}

/**
 * One paragraph cut by the spans of the units read from it. Spans count Unicode code
 * points. Whatever they say, every character comes out exactly once: a span is cut back
 * to what the ones before it left, and text that no unit covers stays as plain text.
 */
function cutBySpans(text: string, units: { run: number; unit: Unit }[], runs: Run[]): Cut {
  if (units.length === 0) return { pieces: [piece(text, -1, null)], starts: [0] };
  // A unit without a span (the text changed after it was analysed, or the lines were
  // saved by an older version): where the lines lie in this text is not known, so the
  // paragraph is shown as its lines read it. Only when they say nothing is it one piece.
  if (!units.every((u) => hasSpan(u.unit))) {
    const [first] = units;
    const cut = cutByRuns(runs, [...new Set(units.map((u) => u.run))]);
    return cut.pieces.length > 0 ? cut : { pieces: [piece(text, first.run, first.unit)], starts: [0] };
  }
  const chars = Array.from(text);
  const ordered = units
    .map((u, i) => ({ ...u, i, from: u.unit.start as number, to: u.unit.end as number }))
    .sort((a, b) => a.from - b.from || a.i - b.i);
  const out: Cut = { pieces: [], starts: [] };
  const add = (from: number, to: number, run: number, unit: Unit | null) => {
    out.pieces.push(piece(chars.slice(from, to).join(""), run, unit));
    out.starts.push(from / chars.length);
  };
  let done = 0;
  for (const u of ordered) {
    const from = Math.min(Math.max(u.from, done), chars.length);
    const to = Math.min(Math.max(u.to, from), chars.length);
    if (to <= from) continue; // nothing of it is left to show
    if (from > done) add(done, from, -1, null);
    add(from, to, u.run, u.unit);
    done = to;
  }
  if (done < chars.length) add(done, chars.length, -1, null);
  return out;
}

/** Without the chapter's text: a paragraph is what its runs read, one piece per run. */
function cutByRuns(runs: Run[], members: number[]): Cut {
  const out: Cut = { pieces: [], starts: [] };
  const total = members.reduce((n, r) => n + String(runs[r].text ?? "").length, 0);
  let done = 0;
  for (const r of members) {
    const text = String(runs[r].text ?? "");
    if (!text) continue;
    out.pieces.push(piece(text, r, unitsOf(runs[r])[0] ?? null));
    out.starts.push(done / total);
    done += text.length;
  }
  return out;
}

/**
 * A tag goes before a piece spoken in a character's voice, once for pieces of the same
 * speaker that follow each other (plain text between them does not part them).
 */
function setTags(pieces: Piece[], runs: Run[]) {
  let last: string | null = null;
  for (const p of pieces) {
    if (p.run < 0) continue;
    const who = p.unit?.speaker;
    const voiced = typeof who === "string" && who !== "" && who !== "narrator" && runs[p.run].voice !== "narrator";
    const speaker = voiced ? who : null;
    p.tag = speaker !== null && speaker !== last ? speaker : null;
    last = speaker;
  }
}

/**
 * What the player shows for a chapter. With `paragraphs` (the chapter's text) every
 * paragraph is there in full, cut where the units' spans say. Without it (lines saved by
 * an older version, and no text on the phone) the paragraphs are rebuilt from the runs:
 * grouped by the paragraph number in their key, each one its runs' texts joined.
 */
export function chapterModel(runs: Run[], paragraphs?: string[] | null): Model {
  const model: Model = { paragraphs: [], where: runs.map(() => []), depth: runs.map(() => 0) };
  const push = (number: number, cut: Cut) => {
    const place = model.paragraphs.length;
    setTags(cut.pieces, runs);
    cut.pieces.forEach((p, k) => {
      if (p.run < 0) return;
      const held = model.where[p.run];
      if (held.length === 0) model.depth[p.run] = cut.starts[k];
      if (held[held.length - 1] !== place) held.push(place);
    });
    model.paragraphs.push({ number, pieces: cut.pieces });
  };
  if (Array.isArray(paragraphs)) {
    const units = new Map<number, { run: number; unit: Unit }[]>();
    runs.forEach((run, r) => {
      for (const unit of unitsOf(run)) gather(units, paragraphOf(unit.key), { run: r, unit });
    });
    paragraphs.forEach((raw, p) => {
      const text = String(raw ?? "");
      push(p, text ? cutBySpans(text, units.get(p) ?? [], runs) : { pieces: [], starts: [] });
    });
  } else {
    const members = new Map<number, number[]>();
    runs.forEach((run, r) => gather(members, paragraphOf(run.key), r));
    for (const [p, list] of members) push(p, cutByRuns(runs, list));
  }
  return model;
}

// --- lines ---------------------------------------------------------------------------------

/** The run being read at `time`: the last one that has started; -1 before the first. */
export function runIndexAt(runs: { start: number }[], time: number): number {
  let lo = 0;
  let hi = runs.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid].start <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

export const RESTART_AFTER = 2; // seconds into a line after which "previous" restarts it

/**
 * The run "previous line" goes to the start of: the current one when it is more than 2 s
 * in (or is the first), else the one before. Null when no line has started.
 */
export function lineBefore(runs: { start: number }[], time: number): number | null {
  const i = runIndexAt(runs, time);
  if (i < 0) return null;
  return i === 0 || time - runs[i].start > RESTART_AFTER ? i : i - 1;
}

/** The run "next line" goes to the start of; null at the last one. */
export function lineAfter(runs: { start: number }[], time: number): number | null {
  const i = runIndexAt(runs, time) + 1;
  return i < runs.length ? i : null;
}

// --- speaker tags ----------------------------------------------------------------------------

/** Ink on a wash of the same hue, readable on the page; none is the lavender of the current line. */
export const TAG_COLOURS = [
  { ink: "#8a2f4f", wash: "#fbe4ec" },
  { ink: "#7a4a12", wash: "#fbecd2" },
  { ink: "#3f6212", wash: "#e7f3d4" },
  { ink: "#0f5e57", wash: "#d5f1ec" },
  { ink: "#1f4e8c", wash: "#dfeafb" },
  { ink: "#8a3a1c", wash: "#fde5d8" },
  { ink: "#3d4a5c", wash: "#e3e8ee" },
  { ink: "#7a2d6e", wash: "#f6e1f1" },
];

/** A speaker's colour: always the same for the same id (FNV-1a over the id). */
export function tagColour(id: string): { ink: string; wash: string } {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return TAG_COLOURS[(h >>> 0) % TAG_COLOURS.length];
}

// --- sleep timer -----------------------------------------------------------------------------

export type Sleep =
  | { kind: "off" }
  | { kind: "time"; at: number; minutes: number } // at: ms since 1970, on this phone's clock
  | { kind: "chapter" }; // the chapter plays to its end; the next one does not start

export type SleepChoice = "off" | "chapter" | number; // a number: minutes from now

export const SLEEP_MINUTES = [15, 30, 45, 60];
export const SLEEP_OFF: Sleep = { kind: "off" };

export function sleepFor(choice: SleepChoice, now: number): Sleep {
  if (choice === "chapter") return { kind: "chapter" };
  if (typeof choice === "number" && SLEEP_MINUTES.includes(choice))
    return { kind: "time", at: now + choice * 60_000, minutes: choice };
  return SLEEP_OFF;
}

/**
 * The playing a timed sleep is set against: when it began, and since when the player has
 * been silent in it (null: it is heard). A silence does not end it while the next chapter
 * is on its way, nor, for a while, when nobody asked for it in the app: that may be a
 * call or another app's sound, after which the phone goes on playing by itself.
 */
export type Playing = { since: number; silent: number | null };

// A silence longer than this was the listener's after all (the lock screen, a headset).
export const INTERRUPTION_MS = 60_000;

/** The playing still going on at `now`; null: there is none, or its silence has lasted. */
export function lasting(playing: Playing | null, now: number): Playing | null {
  return playing && playing.silent !== null && now - playing.silent > INTERRUPTION_MS ? null : playing;
}

/**
 * The playing after the player reported that it is heard or silent. `why` is what the app
 * knows of a silence: "listener" (paused in the app: the playing is over), "chapter" (the
 * next one is being opened to play on), or null (nobody asked for it here).
 */
export function playingAfter(
  was: Playing | null,
  heard: boolean,
  now: number,
  why: "listener" | "chapter" | null,
): Playing | null {
  const going = lasting(was, now);
  if (heard) return { since: going ? going.since : now, silent: null };
  if (!going || why === "listener") return null;
  return why === "chapter" ? going : { since: going.since, silent: going.silent ?? now };
}

/**
 * What a timed sleep asks for at `now`. `playingSince` is when the playing that goes on
 * began (null: there is none), and `between` says that it is between two chapters, the
 * next one not opened yet. "pause": time is up; "lapse": it ran out while the listener
 * had paused, so it is over without stopping anything; "wait": nothing yet.
 */
export function sleepCheck(
  sleep: Sleep,
  now: number,
  playingSince: number | null,
  between: boolean,
): "wait" | "pause" | "lapse" {
  if (sleep.kind !== "time" || now < sleep.at) return "wait";
  // The player is only heard from while it plays, so this may be long after the time.
  // Playing that began after it is the listener's, who had paused and has come back.
  if (playingSince === null || playingSince > sleep.at) return "lapse";
  // Between two chapters there is nothing to pause yet: it stays set, and stops the next.
  return between ? "wait" : "pause";
}

/** Seconds a timed sleep still has, rounded up; 0 when it is up or not timed. */
export function sleepLeft(sleep: Sleep, now: number): number {
  return sleep.kind === "time" ? Math.max(0, Math.ceil((sleep.at - now) / 1000)) : 0;
}

/** Seconds as m:ss, the minutes not folded into hours (60:00). */
export function minSec(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
