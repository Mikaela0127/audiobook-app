// The shelf's rules, pure (tested in pure.test.ts): how far into a book the reader is,
// what counts as new, the order of the books, the search, which book the continue card
// shows, and the colour of a cover made from the title.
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

// Cover colours: muted, each light enough for dark ink and distinct from the next.
export const COVER_COLOURS = ["#e7dcf7", "#dcebf7", "#dff2e4", "#f7eedc", "#f7dfdc", "#e4e1f0", "#dcf3f1", "#efe6d8"];

/** The same title always gets the same colour. */
export function coverColour(title: string): string {
  let h = 2166136261;
  for (const ch of title) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return COVER_COLOURS[h % COVER_COLOURS.length];
}
