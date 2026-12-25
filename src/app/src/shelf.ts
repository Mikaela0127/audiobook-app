// The shelf's rules, pure (tested in pure.test.ts): how far into a book the reader is,
// what counts as new, the order of the books, the search, which book the continue card
// shows, and the colour of a cover made from the title.
import { hash } from "./tokens.ts";
import type { BookSummary, Chapter } from "./types";

export type ShelfSort = "read" | "added" | "audio" | "title" | "manual";
export type ShelfView = "list" | "grid";
export const SHELF_SORTS: ShelfSort[] = ["read", "added", "audio", "title", "manual"];
export const SHELF_VIEWS: ShelfView[] = ["list", "grid"];

export type ShelfPrefs = { view: ShelfView; sort: ShelfSort };
export const DEFAULT_PREFS: ShelfPrefs = { view: "list", sort: "read" };

export function validPrefs(data: unknown): ShelfPrefs {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return {
    view: SHELF_VIEWS.includes(d.view as ShelfView) ? (d.view as ShelfView) : DEFAULT_PREFS.view,
    sort: SHELF_SORTS.includes(d.sort as ShelfSort) ? (d.sort as ShelfSort) : DEFAULT_PREFS.sort,
  };
}

/** When each book was last opened on this phone (ms), from storage: junk is dropped. */
export function validOpened(data: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;
  for (const [id, at] of Object.entries(data as Record<string, unknown>))
    if (/^[0-9a-f]{12}$/.test(id) && typeof at === "number" && Number.isFinite(at) && at > 0) out[id] = at;
  return out;
}

/** What the shelf knows about one book: the laptop's summary and the phone's own records. */
export type ShelfEntry = {
  summary: BookSummary;
  chapters: Pick<Chapter, "index" | "chars">[] | null; // from the copy on the phone
  position: { chapter: number; updated: number } | null;
  opened: number | null; // ms, last opened on this phone
};

/**
 * The share of the book before the reading place, by chapter sizes (the place inside its
 * chapter is not counted: the phone may not hold the text). null: never read.
 */
export function progressOf(e: Pick<ShelfEntry, "chapters" | "position">): number | null {
  if (!e.position || !e.chapters || e.chapters.length === 0) return null;
  const total = e.chapters.reduce((n, c) => n + Math.max(0, c.chars), 0);
  const at = e.chapters.findIndex((c) => c.index === e.position!.chapter);
  if (total <= 0 || at < 0) return null;
  const before = e.chapters.slice(0, at).reduce((n, c) => n + Math.max(0, c.chars), 0);
  return before / total;
}

/** A whole percent, never 100 before the end: "0%" means started, not finished. */
export const percent = (fraction: number) => `${Math.min(99, Math.floor(fraction * 100))}%`;

/** When the book was last read or listened to here or elsewhere (ms); 0 when never. */
export const lastRead = (e: Pick<ShelfEntry, "position" | "opened">) => Math.max(e.opened ?? 0, e.position?.updated ?? 0);

const time = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
};

/** Chapters rendered since the book was last opened on this phone. */
export function newAudio(e: Pick<ShelfEntry, "summary" | "opened">): boolean {
  const at = time(e.summary.production?.audio_updated);
  return at > 0 && e.opened !== null && at > e.opened;
}

/** Never opened on this phone and never read anywhere. */
export const isNew = (e: Pick<ShelfEntry, "position" | "opened">) => e.opened === null && e.position === null;

/**
 * The books in the chosen order, pinned ones first. Manual: books never placed (new
 * uploads) first, newest first, then by their place.
 */
export function sortEntries<E extends ShelfEntry>(entries: E[], sort: ShelfSort, lang: string): E[] {
  const key: Record<Exclude<ShelfSort, "manual">, (e: E) => number> = {
    read: lastRead,
    added: (e) => time(e.summary.created),
    audio: (e) => time(e.summary.production?.audio_updated),
    title: () => 0,
  };
  const byTitle = (a: E, b: E) => a.summary.title.localeCompare(b.summary.title, lang);
  const place = (e: E) => (typeof e.summary.order === "number" ? e.summary.order : -1);
  const added = (e: E) => time(e.summary.created);
  const order = (a: E, b: E) =>
    sort === "title"
      ? byTitle(a, b)
      : sort === "manual"
        ? place(a) - place(b) || added(b) - added(a) || byTitle(a, b)
        : key[sort](b) - key[sort](a) || byTitle(a, b);
  const pinned = (e: E) => (e.summary.pinned ? 0 : 1);
  return [...entries].sort((a, b) => pinned(a) - pinned(b) || order(a, b));
}

/** Books whose title and author hold every word of the query, case ignored. */
export function searchEntries<E extends ShelfEntry>(entries: E[], query: string): E[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return entries;
  return entries.filter((e) => {
    const title = (e.summary.title + "\n" + (e.summary.author ?? "")).toLocaleLowerCase();
    return words.every((w) => title.includes(w));
  });
}

/** The book the continue card offers: the one read or listened to last. */
export function continueEntry<E extends ShelfEntry>(entries: E[]): E | null {
  let best: E | null = null;
  for (const e of entries) if (lastRead(e) > 0 && (!best || lastRead(e) > lastRead(best))) best = e;
  return best;
}

// --- covers made from the title --------------------------------------------------------------

// Deep and quiet, so that a white title reads on each (tested), and distinct from the next.
export const COVER_COLOURS = [
  "#3f6657", // green
  "#5a4a78", // violet
  "#7a3f4b", // wine
  "#3a5f6b", // petrol
  "#6b4a35", // rust brown
  "#6f5a3a", // ochre
  "#33506b", // blue
  "#4f5d3a", // olive
  "#50555f", // slate
];

/** The same title always gets the same colour. */
export const coverColour = (title: string): string => COVER_COLOURS[hash(title) % COVER_COLOURS.length];

export type CoverTitle =
  | { way: "down"; columns: string[]; size: number } // columns from right to left
  | { way: "across"; text: string; size: number };

const WIDE = /[\u2e80-\u2fdf\u3005-\u3007\u3040-\u9fff\uf900-\ufaff\u{20000}-\u{3ffff}]/u;
// Brackets around a title, and marks that have a form of their own in upright text.
const NOT_DOWN = /[\u300a\u300b\u3008\u3009\u300c\u300d\u300e\u300f\u3010\u3011\uff08\uff09()\[\]"\u201c\u201d]/gu;
const BREAKS = /[\s:\uff1a,\uff0c\u3001\u00b7\u2014\u2013-]+/u;
// "… 作者：…" at the end of a title, as names of text files have it.
const AUTHOR = /[\s:：,，、·—–_|/\-《》〈〉「」『』【】（）()[\]"“”]*作者\s*[:：][\s\S]*$/;

/**
 * How a made cover sets its title: a Chinese one in columns of characters from the right,
 * any other in lines. `size` is the type size as a share of the cover's width. A long title
 * gets smaller type first and is cut at three columns. An author named in it is left out.
 */
export function coverTitle(title: string): CoverTitle {
  const clean = title.replace(AUTHOR, "").trim() || title.trim();
  if (!WIDE.test(clean)) return { way: "across", text: clean, size: clean.length > 24 ? 0.115 : 0.14 };
  const parts = clean
    .replace(NOT_DOWN, " ")
    .split(BREAKS)
    .map((p) => Array.from(p))
    .filter((p) => p.length > 0);
  const length = parts.reduce((n, p) => n + p.length, 0);
  // Characters that fit under each other at each size, and how many columns are allowed.
  const [size, tall, most] = length <= 4 && parts.length <= 2 ? [0.2, 4, 2] : length <= 12 ? [0.165, 6, 3] : [0.14, 7, 3];
  const columns: string[] = [];
  for (const part of parts) {
    const rows = Math.ceil(part.length / Math.ceil(part.length / tall)); // its columns as even as they go
    for (let i = 0; i < part.length; i += rows) columns.push(part.slice(i, i + rows).join(""));
  }
  if (columns.length > most) {
    columns.length = most;
    const last = Array.from(columns[most - 1]);
    columns[most - 1] = last.slice(0, tall - 1).join("") + "\u2026";
  }
  return { way: "down", columns, size };
}

/** The most lines a title in lines takes; the rest is cut. */
export const COVER_ACROSS = 5;

/**
 * The measures of a made cover, in points: its type, and the thin lines over its foot, each as
 * its distance from the lower edge. The lines take the lower third but keep clear of the title;
 * where fewer than three have room there are none.
 */
export function coverMeasures(set: CoverTitle, width: number, height: number) {
  const size = Math.round(width * set.size);
  const lineHeight = Math.round(size * 1.23);
  const down = set.way === "down";
  const pad = Math.round(down ? size * 0.5 : width * 0.1);
  // How a title in lines breaks is not known here: room for as many lines as it may take.
  const rows = down ? Math.max(0, ...set.columns.map((c) => Array.from(c).length)) : COVER_ACROSS;
  const room = Math.min(Math.round(height * 0.32), height - pad - rows * lineHeight - Math.round(size * 0.25));
  // As far apart as on the approved picture, closer on a small cover.
  const step = width < 70 ? 5 : 7;
  const lines: number[] = [];
  for (let y = 0.5; y < room; y += step) lines.push(y);
  return { size, lineHeight, pad, titleEnd: pad + rows * lineHeight, lines: lines.length < 3 ? [] : lines };
}
