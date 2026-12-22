// Pure rules of listening inside the reader (R2a): where in the text each line of the
// audio lies, what is marked at a time (the line, and in a long line the sentence), where
// playing starts from a page, real line breaks for following the voice page by page, the
// follow / stop-follow states and the floating window, what a chapter without audio says,
// and the speed slider. No React, no storage, no network. Tested in listen.test.ts.
//
// Character spans in the lines count Unicode code points; the reader's offsets are UTF-16
// indexes (JavaScript string positions). Everything here that leaves this module is UTF-16.
import { lineOf, type Layout, type Page } from "./reader.ts";
import { renderNext } from "./renderorder.ts";
import type { AttributionModel, Book, Chapter, Run, Unit } from "./types";

// --- code points and UTF-16 --------------------------------------------------------------------

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The UTF-16 index of the `cp`-th code point of `text` (its length past the end). */
export function utf16At(text: string, cp: number): number {
  let u = 0;
  for (let c = 0; c < cp && u < text.length; c++) {
    u += isHigh(text.charCodeAt(u)) && u + 1 < text.length && isLow(text.charCodeAt(u + 1)) ? 2 : 1;
  }
  return u;
}

/** How many code points come before UTF-16 index `u` (half a pair counts as one). */
export function codePointAt(text: string, u: number): number {
  let c = 0;
  const end = Math.min(Math.max(0, u), text.length);
  for (let i = 0; i < end; c++) {
    i += isHigh(text.charCodeAt(i)) && i + 1 < text.length && isLow(text.charCodeAt(i + 1)) ? 2 : 1;
  }
  return c;
}

// --- sentences -----------------------------------------------------------------------------------

const END = /[。！？!?；;…]/;
const CLOSE = /[”’」』）)】》〉"'』]/;

/**
 * Where the sentences of text[from, to) start (UTF-16), the first at `from`. A sentence
 * ends after its end mark and the closing quotes or brackets that follow it.
 */
export function sentenceStarts(text: string, from: number, to: number): number[] {
  const out = [from];
  let i = from;
  while (i < to) {
    if (!END.test(text[i])) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < to && (END.test(text[j]) || CLOSE.test(text[j]))) j++;
    if (j < to) out.push(j);
    i = j;
  }
  return out;
}

// --- where the lines lie in the text ---------------------------------------------------------

/** A stretch of one paragraph, in UTF-16. */
export type Span = { paragraph: number; from: number; to: number };
/** A place in a chapter: paragraph and UTF-16 offset. */
export type Spot = { paragraph: number; offset: number };

/** One line of the audio (a run) as it lies in the chapter's text. */
export type RunPlace = {
  start: Spot; // where it begins
  /** What it reads: its units' spans, or, when a span is missing, its whole paragraphs. */
  segments: Span[];
  exact: boolean; // the segments are the units' own spans
  speakers: string[]; // per segment
  sentences: Span[]; // exact only: the sentences of the segments, in reading order
};

export type ListenModel = {
  runs: RunPlace[];
  /** Per paragraph: where its text is cut for marking (UTF-16, sorted, 0 and its length included). */
  cuts: Map<number, number[]>;
};

const unitsOf = (run: Run): Unit[] => (Array.isArray(run.units) ? run.units.filter(Boolean) : []);

/** The paragraph a key ("p.s") points into; 0 if the key is not one. */
function paragraphOfKey(key: string | null | undefined): number {
  const p = Number.parseInt(String(key ?? "").split(".")[0], 10);
  return Number.isInteger(p) && p >= 0 ? p : 0;
}

const comparable = (a: Spot, b: Spot) => a.paragraph - b.paragraph || a.offset - b.offset;
export const compareSpots = comparable;

/**
 * Where every run of a chapter lies in its text (`paragraphs`: the reader's text of the
 * chapter). A run whose units all carry spans within their paragraphs is exact; any other
 * run (the text changed after the analysis, lines from an older version) reads its whole
 * paragraphs. Built once per chapter's lines; the cuts never move while they last.
 */
export function listenModel(runs: Run[], paragraphs: string[]): ListenModel {
  const cuts = new Map<number, Set<number>>();
  const cut = (p: number, at: number) => {
    const set = cuts.get(p) ?? new Set<number>();
    set.add(at);
    cuts.set(p, set);
  };
  const out: RunPlace[] = runs.map((run) => {
    const units = unitsOf(run);
    const spans: (Span & { speaker: string })[] = [];
    let exact = units.length > 0;
    for (const u of units) {
      const p = paragraphOfKey(u.key);
      const text = paragraphs[p];
      const ok =
        typeof text === "string" &&
        Number.isInteger(u.start) &&
        Number.isInteger(u.end) &&
        (u.start as number) >= 0 &&
        (u.start as number) <= (u.end as number) &&
        (u.end as number) <= codePointAt(text, text.length);
      if (!ok) {
        exact = false;
        break;
      }
      const from = utf16At(text, u.start as number);
      const to = utf16At(text, u.end as number);
      if (to > from) spans.push({ paragraph: p, from, to, speaker: String(u.speaker ?? run.voice ?? "") });
    }
    if (exact && spans.length > 0) {
      const sentences: Span[] = [];
      for (const s of spans) {
        const starts = sentenceStarts(paragraphs[s.paragraph], s.from, s.to);
        starts.forEach((at, k) => {
          sentences.push({ paragraph: s.paragraph, from: at, to: starts[k + 1] ?? s.to });
          cut(s.paragraph, at);
        });
        cut(s.paragraph, s.to);
      }
      return {
        start: { paragraph: spans[0].paragraph, offset: spans[0].from },
        segments: spans.map(({ paragraph, from, to }) => ({ paragraph, from, to })),
        exact: true,
        speakers: spans.map((s) => s.speaker),
        sentences,
      };
    }
    // Whole paragraphs: those of its units, else the one of its key.
    const numbers = [...new Set(units.length > 0 ? units.map((u) => paragraphOfKey(u.key)) : [paragraphOfKey(run.key)])];
    const segments = numbers.map((p) => ({ paragraph: p, from: 0, to: String(paragraphs[p] ?? "").length }));
    const speaker = String(units[0]?.speaker ?? run.voice ?? "");
    return {
      start: { paragraph: numbers[0], offset: 0 },
      segments,
      exact: false,
      speakers: segments.map(() => speaker),
      sentences: [],
    };
  });
  const sorted = new Map<number, number[]>();
  for (const [p, set] of cuts) {
    const len = String(paragraphs[p] ?? "").length;
    set.add(0);
    set.add(len);
    sorted.set(p, [...set].filter((x) => x >= 0 && x <= len).sort((a, b) => a - b));
  }
  return { runs: out, cuts: sorted };
}

// --- what is marked at a time ------------------------------------------------------------------

export type Mark = {
  run: number;
  line: Span[]; // the whole line being read
  sentence: Span | null; // in a line of more than one sentence: the one being read
  point: Spot; // the place the voice is at, shared out by length (for turning pages)
  speaker: string; // the speaker id of what is read now
};

/** The run being read at `time`: the last one that has started; -1 before the first. */
export function runAt(runs: { start: number }[], time: number): number {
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

const lengthOf = (s: Span) => Math.max(0, s.to - s.from);

/**
 * What is marked at `time`: the line being read and, in a line of several sentences, the
 * sentence found by sharing the line's time out over its sentences by their length
 * (decision 2: approximate inside a line, exact at its start and end). Null before the
 * first line.
 */
export function markAt(model: ListenModel, runs: Pick<Run, "start" | "end">[], time: number): Mark | null {
  const i = runAt(runs, time);
  const place = model.runs[i];
  if (i < 0 || !place) return null;
  const run = runs[i];
  const length = run.end - run.start;
  const share = length > 0 ? Math.min(1, Math.max(0, (time - run.start) / length)) : 0;
  const parts = place.exact ? place.sentences : place.segments;
  const total = parts.reduce((n, s) => n + lengthOf(s), 0);
  let at = share * total;
  let k = 0;
  while (k < parts.length - 1 && at >= lengthOf(parts[k])) {
    at -= lengthOf(parts[k]);
    k++;
  }
  const part = parts[k] ?? place.segments[0];
  const point = part
    ? { paragraph: part.paragraph, offset: Math.min(part.to, part.from + Math.floor(at)) }
    : place.start;
  const sentence = place.exact && place.sentences.length > 1 ? place.sentences[k] : null;
  const seg = Math.max(
    0,
    place.segments.findIndex((s) => s.paragraph === point.paragraph && point.offset >= s.from && point.offset <= s.to),
  );
  return { run: i, line: place.segments, sentence, point, speaker: place.speakers[seg] ?? "" };
}

/** Changes only when what is marked changes (not with every report of the time). */
export function markKey(mark: Mark | null): string {
  if (!mark) return "";
  const s = mark.sentence;
  return `${mark.run}|${s ? `${s.paragraph}:${s.from}` : ""}`;
}

/** How a paragraph's piece is marked: 0 not, 1 the line being read, 2 its sentence now. */
export type Lit = 0 | 1 | 2;

export type Piece = { from: number; to: number; lit: Lit };

/**
 * A paragraph's pieces between its fixed cuts, each with how it is marked. Because the
 * cuts stay where they are while the mark moves, only the pieces' backgrounds change
 * and the text measure cache keeps the paragraph's layout.
 */
export function piecesOf(cuts: number[], length: number, mark: Mark | null, paragraph: number): Piece[] {
  const points = cuts.length >= 2 ? cuts : [0, length];
  const inside = (span: Span, from: number, to: number) =>
    span.paragraph === paragraph && from >= span.from && to <= span.to;
  const out: Piece[] = [];
  for (let k = 0; k + 1 < points.length; k++) {
    const from = points[k];
    const to = points[k + 1];
    if (to <= from) continue;
    let lit: Lit = 0;
    if (mark) {
      if (mark.sentence && inside(mark.sentence, from, to)) lit = 2;
      else if (mark.line.some((s) => inside(s, from, to))) lit = mark.sentence ? 1 : 2;
    }
    out.push({ from, to, lit });
  }
  return out;
}

/** The paragraphs a mark touches. */
export function markedParagraphs(mark: Mark | null): Set<number> {
  return new Set(mark ? mark.line.map((s) => s.paragraph) : []);
}

/**
 * Where a run starts in its chapter's text (what the player stores as the place):
 * its first unit's span, else the start of its paragraph. Without the text, offset 0.
 */
export function runSpot(run: Pick<Run, "key" | "units">, paragraphs?: string[] | null): Spot {
  const u = unitsOf(run as Run)[0];
  const paragraph = paragraphOfKey(u?.key ?? run.key);
  const text = paragraphs?.[paragraph];
  const ok = typeof text === "string" && u && Number.isInteger(u.start) && (u.start as number) >= 0;
  return { paragraph, offset: ok ? utf16At(text, u.start as number) : 0 };
}

// --- where playing starts --------------------------------------------------------------------

/** A seek lands a hair early; going this far into a line starts that line. */
export const LINE_NUDGE = 0.01;

/** The first run that starts at or after `from` (a run begun before it is skipped); -1: none. */
export function firstRunFrom(model: ListenModel, from: Spot): number {
  return model.runs.findIndex((r) => comparable(r.start, from) >= 0);
}

/** The run read at a place of the text (a long-press): the one whose text holds it. */
export function runAtSpot(model: ListenModel, spot: Spot): number {
  const holds = (s: Span) => s.paragraph === spot.paragraph && spot.offset >= s.from && spot.offset < s.to;
  const exact = model.runs.findIndex((r) => r.exact && r.segments.some(holds));
  if (exact >= 0) return exact;
  const loose = model.runs.findIndex((r) => !r.exact && r.segments.some((s) => s.paragraph === spot.paragraph));
  if (loose >= 0) return loose;
  // Text no line reads (a gap between quotes): the line that starts next.
  return firstRunFrom(model, spot);
}

/** The text on screen: from its first place, up to (not including) `to`; null `to`: to the end. */
export type Range = { chapter: number; from: Spot; to: Spot | null };

export function inRange(range: Range, chapter: number, spot: Spot): boolean {
  if (chapter !== range.chapter) return false;
  return comparable(spot, range.from) >= 0 && (range.to === null || comparable(spot, range.to) < 0);
}

/** The listening place: chapter, where in the text, and the second in the audio. */
export type Heard = { chapter: number; paragraph: number; offset: number; seconds: number | null };

/**
 * Where the headphone button plays from (decision: the reading place is what is shown).
 * "resume": the listening place is on screen: on at its exact second. "page": from the
 * first line that starts on this page. "next": no line starts here or after it in this
 * chapter: the next chapter from its start.
 */
export function startFrom(
  model: ListenModel,
  runs: Pick<Run, "start">[],
  range: Range,
  heard: Heard | null,
): { how: "resume" | "page"; at: number } | { how: "next" } {
  if (heard && heard.seconds !== null && inRange(range, heard.chapter, heard)) return { how: "resume", at: heard.seconds };
  const i = firstRunFrom(model, range.from);
  return i >= 0 && runs[i] ? { how: "page", at: runs[i].start + LINE_NUDGE } : { how: "next" };
}

// --- real line breaks ---------------------------------------------------------------------

/**
 * Where each line of a paragraph starts (UTF-16, in the paragraph's own text), from the
 * lines its onTextLayout reported. `indent`: characters put before the paragraph's text.
 */
export function lineStarts(lineTexts: string[], indent: number): number[] {
  const out: number[] = [];
  let at = -indent;
  for (const text of lineTexts) {
    out.push(Math.max(0, at));
    at += text.length;
  }
  return out.length > 0 ? out : [0];
}

/** Which line of a paragraph holds an offset, by its line starts. */
export function lineIndexAt(starts: number[], offset: number): number {
  let k = 0;
  while (k + 1 < starts.length && starts[k + 1] <= offset) k++;
  return k;
}

/**
 * The line of the layout (its index in `layout.lines`) that holds a spot: by the
 * paragraph's real line breaks when they are known (`starts`), else by its share of the
 * paragraph (lineOf in reader.ts, a few percent of line starts one line off).
 */
export function layoutLineOf(layout: Layout, spot: Spot, starts: number[] | undefined): number {
  const p = spot.paragraph - layout.from;
  if (!starts || p < 0 || p >= layout.first.length) return lineOf(layout, spot);
  const first = layout.first[p];
  const of = layout.lines[first]?.of ?? 1;
  return first + Math.min(of - 1, lineIndexAt(starts, spot.offset));
}

/** The page that shows a line of the layout. */
export function pageOfLine(pages: Page[], line: number): number {
  let found = 0;
  for (let i = 0; i < pages.length; i++) if (pages[i].firstLine <= line) found = i;
  return found;
}

/** Where a line of the layout starts in the text: by real breaks when known, else by share. */
export function spotOfLine(layout: Layout, line: number, starts: (paragraph: number) => number[] | undefined): Spot {
  const l = layout.lines[line];
  if (!l) return { paragraph: layout.from, offset: 0 };
  const real = starts(l.paragraph);
  const length = layout.lengths[l.paragraph - layout.from] ?? 0;
  const offset = real ? (real[l.line] ?? length) : Math.round((length * l.line) / l.of);
  return { paragraph: l.paragraph, offset };
}

/** The text a run of lines of the layout shows, first to last (both included). */
export function rangeOfLines(
  layout: Layout,
  first: number,
  last: number,
  starts: (paragraph: number) => number[] | undefined,
): Range {
  const from = spotOfLine(layout, first, starts);
  const to = last + 1 < layout.lines.length ? spotOfLine(layout, last + 1, starts) : null;
  return { chapter: layout.chapter, from, to };
}

/**
 * The character under a finger at `x` on a line (a long-press), approximately: the line's
 * text shared out evenly over its width.
 */
export function offsetAtX(starts: number[], line: number, paragraphLength: number, x: number, width: number): number {
  const from = starts[line] ?? 0;
  const to = starts[line + 1] ?? paragraphLength;
  if (!(width > 0) || to <= from) return from;
  const share = Math.min(1, Math.max(0, x / width));
  return Math.min(to - 1, from + Math.floor(share * (to - from)));
}

/**
 * Scroll mode: where to scroll so the marked line stays in a fixed band in the upper third
 * of the view (null: it is in the band already). A steady band, not a jump to the top.
 */
export const BAND_TOP = 0.12;
export const BAND_BOTTOM = 0.36;
export const BAND_AT = 0.2;

export function bandScroll(lineTop: number, scrollY: number, viewHeight: number): number | null {
  if (!(viewHeight > 0)) return null;
  const top = lineTop - scrollY;
  if (top >= viewHeight * BAND_TOP && top <= viewHeight * BAND_BOTTOM) return null;
  return Math.max(0, lineTop - viewHeight * BAND_AT);
}

// --- following the voice, and the floating window --------------------------------------------

/**
 * Whether the reader follows the voice, per book. "away": the user made a reading move;
 * the audio goes on and a window floats over the page ("open": its two choices; "bubble":
 * shrunk to a headphone at the edge).
 */
export type Follow = { mode: "following" } | { mode: "away"; float: "open" | "bubble"; since: number };

export type FollowEvent =
  | "listen" // the voice starts or is gone back to: the reader follows it
  | "move" // a reading move: a page turned, contents, slider, search, bookmark, a scroll
  | "shrink" // a few seconds have passed
  | "bubble" // the bubble was tapped
  | "menu"; // a middle tap: the menu opens, nothing else changes

/** How long the floating window stays open without use before it shrinks to a bubble. */
export const FLOAT_OPEN_MS = 5000;

export function followAfter(state: Follow | null, event: FollowEvent, now: number): Follow | null {
  switch (event) {
    case "listen":
      return { mode: "following" };
    case "move":
      if (!state || state.mode === "following") return { mode: "away", float: "open", since: now };
      // Paging on while away: the window stays as it is (an open one counts from now).
      return state.float === "open" ? { ...state, since: now } : state;
    case "shrink":
      return state?.mode === "away" && state.float === "open" && now - state.since >= FLOAT_OPEN_MS
        ? { ...state, float: "bubble" }
        : state;
    case "bubble":
      return state?.mode === "away" ? { mode: "away", float: "open", since: now } : state;
    case "menu":
      return state;
  }
}

/** How long an open floating window has left before it shrinks (0: it shrinks now). */
export function floatLeft(state: Follow, now: number): number {
  return state.mode === "away" && state.float === "open" ? Math.max(0, state.since + FLOAT_OPEN_MS - now) : 0;
}

/** Moves the bubble along its edge: from `y` by `dy`, kept between `min` and `max`. */
export function alongEdge(y: number, dy: number, min: number, max: number): number {
  return Math.min(Math.max(min, y + dy), Math.max(min, max));
}

/** The edge a bubble let go at `x` goes to. */
export function edgeOf(x: number, width: number): "left" | "right" {
  return x < width / 2 ? "left" : "right";
}

// --- a chapter without audio ------------------------------------------------------------------

export type AudioState =
  | { kind: "play" }
  | { kind: "empty" } // rendered, nothing to read: passed over
  | { kind: "offline" } // not on the phone, and the laptop cannot be reached
  | { kind: "cloud"; code: string } // kept only in the cloud (an add-on), and fetching it back failed (why)
  | { kind: "rendering" } // waits, and goes on by itself
  | { kind: "queued" } // the same
  | { kind: "analysing" } // its cast is being worked out
  | { kind: "unanalysed" } // offers the analysis, with its cost
  | { kind: "approval" } // the trial chapter is not approved yet: Studio
  | { kind: "unrendered"; offer: boolean }; // offer: "Render this next"

type Known = Pick<Book, "render" | "attribution">;

/**
 * What playing a chapter can do. `book`: the book's details, when known (they say where
 * its render and analysis stand); `offline`: the laptop cannot be reached; `have`: the
 * chapters on the phone.
 */
export function audioState(
  book: Partial<Known> | null | undefined,
  c: Pick<Chapter, "index" | "attributed" | "audio_seconds" | "audio_stale">,
  offline: boolean,
  have: ReadonlySet<number>,
): AudioState {
  if (have.has(c.index) && c.audio_seconds !== 0) return { kind: "play" };
  if (c.audio_seconds === 0) return { kind: "empty" };
  if (offline) return { kind: "offline" };
  if ((c.audio_seconds ?? 0) > 0) return { kind: "play" };
  const slot = book?.render?.order?.find((s) => s.chapter === c.index);
  if (slot?.state === "running") return { kind: "rendering" };
  if (slot?.state === "queued") return { kind: "queued" };
  if (!c.attributed) {
    const a = book?.attribution?.state;
    return a === "queued" || a === "running" ? { kind: "analysing" } : { kind: "unanalysed" };
  }
  if (book?.render && !book.render.approved) return { kind: "approval" };
  const next = book?.render ? renderNext(book.render, c) : null;
  return { kind: "unrendered", offer: Boolean(next?.offer) };
}

/**
 * Why a chapter that should have played could not be opened, as a hold, from the error's
 * code: an add-on's fetch that failed ("drive_…") says why; an unreachable laptop is
 * "offline". Null: any other failure (not held).
 */
export function openFailure(code: unknown): AudioState | null {
  if (typeof code !== "string") return null;
  if (/^drive_[a-z_]+$/.test(code)) return { kind: "cloud", code };
  if (code === "network") return { kind: "offline" };
  return null;
}

/** States after which playing goes on by itself once the audio is there. */
export const waitsByItself = (s: AudioState) => s.kind === "rendering" || s.kind === "queued";

/**
 * The chapter playing goes on to after `index` (`step` 1) or back to (-1): the one beside
 * it, passing over chapters rendered with nothing to read. It may have no audio: playing
 * then stops there and says why (it no longer skips ahead).
 */
export function chapterBeside<C extends Pick<Chapter, "index" | "audio_seconds">>(
  chapters: C[],
  index: number,
  step: 1 | -1,
): C | null {
  let pos = chapters.findIndex((c) => c.index === index);
  if (pos < 0) return null;
  for (pos += step; pos >= 0 && pos < chapters.length; pos += step) {
    if (chapters[pos].audio_seconds !== 0) return chapters[pos];
  }
  return null;
}

/** The model that labels the book; a laptop older than the choice of model has DeepSeek only. */
export function bookModel(a: Pick<Book["attribution"], "model" | "cny_per_1k_chars_peak">): AttributionModel {
  return (
    a.model ?? {
      key: "deepseek/deepseek-flash",
      provider: "deepseek",
      provider_name: "DeepSeek",
      id: "deepseek-flash",
      name: "DeepSeek Flash",
      currency: "CNY",
      per_1k_chars: a.cny_per_1k_chars_peak,
      has_offpeak: true,
    }
  );
}

export type AnalysisCost = { peak: number; offpeak: number | null; currency: AttributionModel["currency"] };

/** What a model would charge for these chapters; offpeak is null where the hour makes no difference. */
export function analysisCost(
  chapters: Pick<Book["chapters"][number], "attributed" | "chars">[],
  model: AttributionModel,
): AnalysisCost {
  const chars = chapters.filter((c) => !c.attributed).reduce((n, c) => n + c.chars, 0);
  const peak = (chars / 1000) * model.per_1k_chars;
  return { peak, offpeak: model.has_offpeak ? peak / 2 : null, currency: model.currency };
}

/** A sum in its own currency. What costs something never shows as 0.00. */
export function money(currency: AttributionModel["currency"], x: number): string {
  const sign = currency === "CNY" ? "¥" : "$";
  return x > 0 && x < 0.005 ? `<${sign}0.01` : sign + x.toFixed(x >= 10 ? 1 : 2);
}

export function estimateText(
  t: (key: string, vars?: Record<string, string | number>) => string,
  { peak, offpeak, currency }: AnalysisCost,
): string {
  return offpeak === null
    ? t("attribEstimateFlat", { cost: money(currency, peak) })
    : t("attribEstimate", { peak: money(currency, peak), offpeak: money(currency, offpeak) });
}

// --- speed ---------------------------------------------------------------------------------------

export const RATE_MIN = 0.75;
export const RATE_MAX = 2;
export const RATE_STEP = 0.05;

/** A speed in range, on a 0.05 step; anything that is not a number: 1. */
export function validRate(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 1;
  const stepped = Math.round(Math.min(RATE_MAX, Math.max(RATE_MIN, n)) / RATE_STEP) * RATE_STEP;
  return Math.round(stepped * 100) / 100;
}

export function rateFraction(rate: number): number {
  return (validRate(rate) - RATE_MIN) / (RATE_MAX - RATE_MIN);
}

export function rateAt(fraction: number): number {
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  return validRate(RATE_MIN + f * (RATE_MAX - RATE_MIN));
}

/** "1.25×", "1×": the speed as shown. */
export function rateText(rate: number): string {
  return `${Number(validRate(rate).toFixed(2))}×`;
}
