// Pure helpers shared by the screens and the player (tested with node --test).
import type { Chapter, Lines, Run } from "./types";

export function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (h ? h + ":" + pad(m) : String(m)) + ":" + pad(s % 60);
}

/** The run being read at `time` (the last one that started), or null before the first. */
export function runAt(lines: Pick<Lines, "runs">, time: number): Run | null {
  let lo = 0;
  let hi = lines.runs.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines.runs[mid].start <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 ? lines.runs[found] : null;
}

/** The speaker id of what is read at `time`; the narrator before the first line. */
export function speakerAt(lines: Pick<Lines, "runs">, time: number): string {
  const run = runAt(lines, time);
  return run?.units?.[0]?.speaker || run?.voice || "narrator";
}

/** A speaker id ("a", "a+b", "narrator") as names; narrator gets the given label. */
export function speakerName(lines: Pick<Lines, "names">, id: string | null | undefined, narrator: string): string {
  if (!id || id === "narrator") return narrator;
  return id
    .split("+")
    .map((x) => lines.names[x] || x)
    .join("+");
}

export const playable = (c: Pick<Chapter, "audio_seconds">) => (c.audio_seconds ?? 0) > 0;

/** The nearest chapter with audio before and after `index` (empty chapters skipped). */
export function neighbours<C extends Pick<Chapter, "index" | "audio_seconds">>(
  chapters: C[],
  index: number,
  usable: (c: C) => boolean = playable,
): { prev: C | null; next: C | null } {
  const pos = chapters.findIndex((c) => c.index === index);
  if (pos < 0) return { prev: null, next: null };
  return {
    prev: chapters.slice(0, pos).reverse().find(usable) ?? null,
    next: chapters.slice(pos + 1).find(usable) ?? null,
  };
}

/** The chapter right before (-1) or after (1) `index` in the book, with or without audio. */
export function beside<C extends Pick<Chapter, "index">>(chapters: C[], index: number, step: 1 | -1): C | null {
  const pos = chapters.findIndex((c) => c.index === index);
  return pos < 0 ? null : (chapters[pos + step] ?? null);
}

export function bytes(n: number, lang: string): string {
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return v.toLocaleString(lang, { maximumFractionDigits: u >= 2 ? 1 : 0 }) + " " + units[u];
}

export const BOOK_ID_RE = /^[0-9a-f]{12}$/;
export const SIGNATURE_RE = /^[0-9a-f]{16}$/;
