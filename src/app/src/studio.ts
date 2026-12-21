// Where a book stands in making its audiobook, for Studio, the shelf and a book's pages.
// Pure: tested in pure.test.ts. The book list carries a Production summary; a book's full
// details give the same shape through productionOf.
import type { Book, Production } from "./types";

export type StudioStage =
  | { key: "idle" } // nothing analysed or rendered yet
  | { key: "analysing"; done: number; total: number } // chapters with a cast / all chapters
  | { key: "failed" } // the last cast detection or render stopped with an error
  | { key: "voices" } // analysed, nothing rendered: voices next, then the trial chapter
  | { key: "approval" } // the trial chapter is rendered and waits for the user
  | { key: "queued" }
  | { key: "rendering"; done: number; total: number } // steps of the running job
  | { key: "rendered"; done: number; total: number } // chapters with audio / all chapters
  | { key: "done" };

export type StudioGroup = "active" | "done" | "idle";

const active = (state: string) => state === "queued" || state === "running";
/** Audio that matches the chapter's current cast and voices. */
const currentAudio = (c: Book["chapters"][number]) =>
  c.audio_seconds !== null && c.audio_seconds !== undefined && !c.audio_stale;

/**
 * The summary of a book's full details, in the book list's shape. Out-of-date audio is not
 * counted here; the list counts every rendered chapter (it does not read the indexes), so a
 * book with out-of-date chapters may show "done" in Studio's list and "n / N" on its page.
 */
export function productionOf(book: Book): Production {
  return {
    analysed: book.chapters.filter((c) => c.attributed).length,
    audio: book.chapters.filter(currentAudio).length,
    audio_updated: null,
    attribution: book.attribution.state,
    render: book.render.job,
    approved: book.render.approved,
  };
}

/**
 * `chapters`: how many the book has. Before approval only the trial chapter renders, so
 * any audio then is the trial chapter. A chapter the model refused leaves the analysis
 * done, not failed: the book's page shows it.
 */
export function studioStage(p: Production, chapters: number): StudioStage {
  const job = p.render;
  if (active(p.attribution)) return { key: "analysing", done: p.analysed, total: chapters };
  if (job.state === "running" && job.total) return { key: "rendering", done: job.done ?? 0, total: job.total };
  if (active(job.state)) return { key: "queued" };
  if (p.attribution === "failed" || job.state === "failed") return { key: "failed" };
  if (p.analysed === 0 && p.audio === 0) return { key: "idle" };
  if (!p.approved) return p.audio > 0 ? { key: "approval" } : { key: "voices" };
  return p.audio >= chapters ? { key: "done" } : { key: "rendered", done: p.audio, total: chapters };
}

export const bookStage = (book: Book) => studioStage(productionOf(book), book.chapters.length);

export function studioGroup(stage: StudioStage): StudioGroup {
  return stage.key === "idle" ? "idle" : stage.key === "done" ? "done" : "active";
}

/** Whether the laptop is working on the book: worth asking again soon. */
export const studioBusy = (stage: StudioStage) =>
  stage.key === "analysing" || stage.key === "queued" || stage.key === "rendering";

/** How many chapters "go to chapter" numbers: all but the text before the first heading. */
export const jumpCount = (kinds: readonly string[]) => kinds.filter((k) => k !== "preamble").length;

/**
 * The row a "go to chapter" entry points at, given the chapters' kinds in order: the
 * 0-based position of the Nth chapter, not counting the text before the first heading
 * (so "10" finds the tenth chapter even with that text listed first), or null for
 * anything but a whole number from 1 to jumpCount. Full-width digits (from a Chinese
 * keyboard) count as digits; spaces around the number are ignored.
 */
export function jumpTarget(text: string, kinds: readonly string[]): number | null {
  const ascii = text.trim().replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10));
  if (!/^[0-9]{1,6}$/.test(ascii)) return null;
  const n = Number(ascii);
  let seen = 0;
  for (let pos = 0; pos < kinds.length; pos++) {
    if (kinds[pos] !== "preamble" && ++seen === n) return pos;
  }
  return null;
}
