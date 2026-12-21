// Pure rules for what the phone keeps for use without the laptop: the two places of each
// book (where the user reads and where the user listens, each shared with the laptop,
// where the newest write of each place wins), and which chapters to fetch ahead of the
// listener. Tested with node --test.
import type { BookText, Chapter } from "./types";

/** Where the user is in a book, as the laptop keeps it (see PositionIn in app.py). */
export type Position = {
  chapter: number;
  paragraph: number; // numbered as in the book's text and the run keys ("p.s")
  offset: number; // characters into the paragraph
  seconds: number | null; // time in the chapter's audio; null when set by reading
  updated: number; // ms since 1970 on the clock of whoever set it
};

/** The phone's copy: `synced` is false until the laptop has seen it. */
export type LocalPosition = Position & { synced: boolean };

export type Place = Pick<Position, "chapter" | "paragraph" | "seconds"> & { offset?: number };

const count = (v: unknown, max: number): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;

export function validPosition(data: any): Position | null {
  if (!data || typeof data !== "object") return null;
  const seconds = data.seconds ?? null;
  if (seconds !== null && !(typeof seconds === "number" && seconds >= 0 && seconds < 1e7)) return null;
  if (!count(data.chapter, 999_999) || !count(data.paragraph, 1e6) || !count(data.offset, 1e6)) return null;
  if (!count(data.updated, Number.MAX_SAFE_INTEGER)) return null;
  return { chapter: data.chapter, paragraph: data.paragraph, offset: data.offset, seconds, updated: data.updated };
}

export function validLocalPosition(data: any): LocalPosition | null {
  const pos = validPosition(data);
  return pos ? { ...pos, synced: data.synced === true } : null;
}

/**
 * A new place set on this phone. Its time is always later than the one it replaces, so
 * it also wins over a position taken from the laptop when this phone's clock is behind.
 */
export function moved(prev: Position | null, place: Place, now: number): LocalPosition {
  return {
    chapter: place.chapter,
    paragraph: place.paragraph,
    offset: place.offset ?? 0,
    seconds: place.seconds === null ? null : Math.round(place.seconds * 100) / 100,
    updated: Math.max(Math.floor(now), (prev?.updated ?? 0) + 1),
    synced: false,
  };
}

/**
 * The phone's position after an exchange with the laptop. `sent` is what the phone held
 * when the request went out (posted if it was not synced), `current` what it holds now,
 * `server` the laptop's answer (the position it keeps; null: it has none).
 */
export function reconcile(
  sent: LocalPosition | null,
  current: LocalPosition | null,
  server: Position | null,
): LocalPosition | null {
  // The user moved while the request was under way: that is newer than the answer.
  if ((current?.updated ?? -1) !== (sent?.updated ?? -1)) return current;
  // The laptop has nothing: ours stays as it is, and goes there with the next move.
  if (!server) return current;
  const same =
    current !== null &&
    current.synced &&
    current.chapter === server.chapter &&
    current.paragraph === server.paragraph &&
    current.offset === server.offset &&
    current.seconds === server.seconds &&
    current.updated === server.updated;
  return same ? current : { ...server, synced: true }; // the same object: nothing to store
}

// --- two places per book (decision 3) ------------------------------------------------------

export type PlaceName = "reading" | "listening";
export const PLACE_NAMES: PlaceName[] = ["reading", "listening"];
/** Which places a move sets: "both" while the reader follows the voice (they are the same). */
export type Which = PlaceName | "both";

export type Places = { reading: LocalPosition | null; listening: LocalPosition | null };
export const NO_PLACES: Places = { reading: null, listening: null };

/**
 * The places as the phone stored them. `old`: the one position of an app version that
 * kept one place per book, which becomes both.
 */
export function storedPlaces(data: any, old: any = null): Places {
  if (data && typeof data === "object")
    return { reading: validLocalPosition(data.reading), listening: validLocalPosition(data.listening) };
  const one = validLocalPosition(old);
  return { reading: one, listening: one };
}

/**
 * The places after a move on this phone. Each place it sets gets a time later than the
 * one it replaces (see moved); with "both" the two get the same position and time.
 */
export function movedPlaces(prev: Places, which: Which, place: Place, now: number): Places {
  if (which !== "both") return { ...prev, [which]: moved(prev[which], place, now) };
  const later = Math.max(prev.reading?.updated ?? 0, prev.listening?.updated ?? 0);
  const next = moved({ updated: later } as Position, place, now);
  return { reading: next, listening: next };
}

/**
 * The places the phone sends: those the laptop has not seen (of `only`, when the places
 * are sent one at a time). Null: none (a plain GET).
 */
export function placesToSend(
  places: Places,
  only: readonly PlaceName[] = PLACE_NAMES,
): Partial<Record<PlaceName, Position>> | null {
  const out: Partial<Record<PlaceName, Position>> = {};
  for (const name of only) {
    const p = places[name];
    if (p && !p.synced) {
      const { chapter, paragraph, offset, seconds, updated } = p;
      out[name] = { chapter, paragraph, offset, seconds, updated };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The places after an exchange with the laptop (`answer`: its {reading, listening}), each
 * by reconcile(): a place moved while the request was under way stays as it is. Only the
 * places of `only` are taken: one not sent in a request that sent the other may be unsent
 * still, and the laptop's copy of it is older. The same object when nothing changed.
 */
export function reconcilePlaces(
  sent: Places,
  current: Places,
  answer: any,
  only: readonly PlaceName[] = PLACE_NAMES,
): Places {
  const data = answer && typeof answer === "object" ? answer : {};
  const next = { ...current };
  let changed = false;
  for (const name of only) {
    const kept = reconcile(sent[name], current[name], validPosition(data[name]));
    if (kept !== current[name]) {
      next[name] = kept;
      changed = true;
    }
  }
  return changed ? next : current;
}

/** The places after the laptop refused the ones sent (`only`): those stop being sent. */
export function refusedPlaces(sent: Places, current: Places, only: readonly PlaceName[] = PLACE_NAMES): Places {
  const next = { ...current };
  let changed = false;
  for (const name of only) {
    const c = current[name];
    if (c && c === sent[name] && !c.synced) {
      next[name] = { ...c, synced: true };
      changed = true;
    }
  }
  return changed ? next : current;
}

export const allSynced = (p: Places) => PLACE_NAMES.every((n) => !p[n] || p[n]!.synced);

/** The paragraph a run or unit key ("p.s") points into; 0 if the key is not one. */
export function paragraphOf(key: string | null | undefined): number {
  const p = Number.parseInt(String(key ?? "").split(".")[0], 10);
  return Number.isInteger(p) && p >= 0 ? p : 0;
}

/** Where in a chapter's audio a paragraph starts: its first run, else the next one read. */
export function paragraphStart(runs: { key: string; start: number }[], paragraph: number): number {
  return runs.find((r) => paragraphOf(r.key) >= paragraph)?.start ?? 0;
}

export const AUTO_CHOICES = [0, 3, 5, 10];
export const AUTO_DEFAULT = 3;

export function parseAuto(raw: string | null | undefined): number {
  const n = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
  return AUTO_CHOICES.includes(n) ? n : AUTO_DEFAULT;
}

/**
 * Chapters to fetch so listening can go on without the laptop: the one being heard and
 * the next `ahead` chapters with audio, leaving out those already on the phone.
 */
export function autoTargets<C extends Pick<Chapter, "index" | "audio_seconds">>(
  chapters: C[],
  current: number,
  have: Set<number>,
  ahead: number,
): C[] {
  const from = chapters.findIndex((c) => c.index === current);
  if (from < 0 || ahead <= 0) return [];
  return chapters
    .slice(from)
    .filter((c) => (c.audio_seconds ?? 0) > 0)
    .slice(0, ahead + 1)
    .filter((c) => !have.has(c.index));
}

/**
 * Positions from app versions that kept one time per chapter (keys "pos:<book>:<chapter>")
 * and the chapter played last: one position per book, at the chapter played last if that
 * is known, else at the furthest chapter with a saved time.
 */
export function migrateChapterTimes(
  entries: [key: string, value: string | null][],
  last: { id: string; index: number } | null,
): Record<string, Place> {
  const out: Record<string, Place> = {};
  for (const [key, value] of entries) {
    const m = /^pos:([0-9a-f]{12}):(\d{1,6})$/.exec(key);
    const seconds = Number(value);
    if (!m || !(seconds >= 0 && seconds < 1e7)) continue;
    const [id, chapter] = [m[1], Number(m[2])];
    const isLast = last?.id === id && last.index === chapter;
    const held = out[id];
    const heldIsLast = held !== undefined && last?.id === id && last.index === held.chapter;
    if (!held || isLast || (!heldIsLast && chapter > held.chapter))
      out[id] = { chapter, paragraph: 0, seconds };
  }
  return out;
}

/** Whether data from the laptop has the shape of a book's text. */
export function validText(data: any): data is BookText {
  return Boolean(
    data &&
      /^[0-9a-f]{16}$/.test(String(data.version)) &&
      Array.isArray(data.chapters) &&
      data.chapters.every((c: any) => c && Number.isInteger(c.index) && Array.isArray(c.paragraphs)),
  );
}
