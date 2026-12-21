// "Render this next" (decision 6): what a chapter row in Studio and on a book's page shows
// about rendering that chapter. Pure: tested in renderorder.test.ts. The laptop renders
// ahead of the reading place on its own; this lets the user put one chapter first.
import type { Book, Chapter } from "./types";

export type RenderNext = {
  state: "rendering" | "next" | "queued" | "none"; // none: no job for it yet
  offer: boolean; // show "Render this next"
};

/**
 * For a chapter with a cast and no current audio in an approved book: where its render
 * stands, and whether "Render this next" would change anything. Null otherwise (the
 * laptop refuses it before approval, without a cast, or when the audio is up to date).
 */
export function renderNext(
  render: Book["render"],
  c: Pick<Chapter, "index" | "attributed" | "audio_seconds" | "audio_stale">,
): RenderNext | null {
  if (!render.approved || !c.attributed) return null;
  if (c.audio_seconds !== null && c.audio_seconds !== undefined && !c.audio_stale) return null;
  const order = render.order ?? [];
  const slot = order.find((s) => s.chapter === c.index);
  if (slot?.state === "running") return { state: "rendering", offer: false };
  // Already raised ahead of every book's read-ahead: asking again moves nothing. Being
  // first among this book's own waiting chapters is not enough: other books' older jobs
  // may still run before it.
  if (slot?.raised) return { state: "next", offer: false };
  return { state: slot ? "queued" : "none", offer: true };
}
