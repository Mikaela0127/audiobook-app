// Showing a book in Traditional characters without moving any offset. Everything the reader
// keeps about a place (the reading place, bookmarks, the voice's mark and its cuts, search
// hits, the line starts from onTextLayout) is a UTF-16 index into the book's own text. So
// a paragraph is shown converted only in a form that has the same shape: the same number
// of code units, with each character made of two code units at the same places. Then
// index i of the shown paragraph is index i of the original, and every offset holds.
//
// The conversion itself (OpenCC, cn to tw, phrase-aware) is passed in as a function; this
// module only keeps the shape. No React, no storage, no network. Tested with node --test.

/** A text conversion, such as OpenCC's cn to tw. */
export type Convert = (text: string) => string;

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;

/**
 * True when `shown` can stand for `original` at every UTF-16 index: the same length, and a
 * high surrogate (the first half of a character made of two code units) at exactly the
 * same places.
 */
export function sameShape(original: string, shown: string): boolean {
  if (original.length !== shown.length) return false;
  for (let i = 0; i < original.length; i++) if (isHigh(original.charCodeAt(i)) !== isHigh(shown.charCodeAt(i))) return false;
  return true;
}

// Common characters that only one of the two scripts writes, pair by pair. Left out are the
// ones that are also a word of their own in the other script (后, 里, 面, 只, 发 as 髮 ...).
const ONLY_SIMPLIFIED = "们这来时会说对过还没为与从开关问间头见话点实两进动听觉认让给谁书长东车门语请风马";
const ONLY_TRADITIONAL = "們這來時會說對過還沒為與從開關問間頭見話點實兩進動聽覺認讓給誰書長東車門語請風馬";
const SPOTS = 200; // places looked at, spread over the whole book
const SAMPLE_CHARS = 200; // of a paragraph

/**
 * Whether a book is written in Traditional characters, from a sample of its own text:
 * places spread evenly over the book, so that a notice at its front in the other script
 * does not decide. Neither script found (or as much of both): false.
 */
export function writtenInTraditional(chapters: readonly { paragraphs: readonly string[] }[]): boolean {
  const total = chapters.reduce((n, c) => n + c.paragraphs.length, 0);
  const step = Math.max(1, Math.floor(total / SPOTS));
  let lead = 0; // Traditional characters seen, less the Simplified ones
  let n = 0; // the paragraph's number in the book
  for (const { paragraphs } of chapters)
    for (const paragraph of paragraphs) {
      // Two in a row at each place: in a book of even chapters one alone could always be the heading.
      if (n++ % step > 1) continue;
      for (const ch of paragraph.slice(0, SAMPLE_CHARS)) {
        if (ONLY_TRADITIONAL.includes(ch)) lead++;
        else if (ONLY_SIMPLIFIED.includes(ch)) lead--;
      }
    }
  return lead > 0;
}

// Where a text may be cut without cutting a phrase: spaces, punctuation and symbols.
const BREAKS = /([\s\p{P}\p{S}]+)/u;

/**
 * `text` converted, in the same shape (sameShape). Tried as a whole first, which keeps
 * the phrase rules across the whole paragraph; when that changes the shape, each piece
 * between punctuation is converted on its own, and a piece that still changes shape goes
 * character by character, a character whose conversion has another shape staying as it is.
 */
export function convertKeepingOffsets(text: string, convert: Convert): string {
  const whole = convert(text);
  if (sameShape(text, whole)) return whole;
  return text
    .split(BREAKS)
    .map((piece) => {
      if (!piece) return piece;
      const converted = convert(piece);
      if (sameShape(piece, converted)) return converted;
      let out = "";
      for (const ch of piece) {
        const one = convert(ch);
        out += sameShape(ch, one) ? one : ch;
      }
      return out;
    })
    .join("");
}

/**
 * Pieces that belong together (a search snippet: before, the match, after) converted as
 * one text, so the phrase rules see them together, then cut again where they were cut.
 */
export function convertParts(parts: string[], convert: Convert): string[] {
  const shown = convertKeepingOffsets(parts.join(""), convert);
  const out: string[] = [];
  let at = 0;
  for (const part of parts) {
    out.push(shown.slice(at, at + part.length));
    at += part.length;
  }
  return out;
}

/**
 * A shape-keeping conversion that remembers what it has converted (paragraphs come back
 * as pages turn and parts reopen). When it holds `max` texts it starts again.
 */
export function cachedConversion(convert: Convert, max = 3000): Convert {
  const seen = new Map<string, string>();
  return (text: string) => {
    const known = seen.get(text);
    if (known !== undefined) return known;
    const shown = convertKeepingOffsets(text, convert);
    if (seen.size >= max) seen.clear();
    seen.set(text, shown);
    return shown;
  };
}

/**
 * What to search the book for: the query as typed, and, when it reads differently in the
 * book's script (a Traditional query in a Simplified book), its conversion back.
 */
export function searchQueries(query: string, back: Convert | null): string[] {
  const typed = String(query ?? "").trim();
  if (!typed) return [];
  if (!back) return [typed];
  let converted = "";
  try {
    converted = back(typed).trim();
  } catch {
    converted = "";
  }
  return converted && converted !== typed ? [typed, converted] : [typed];
}

type Hit = { chapter: number; paragraph: number; offset: number };

/**
 * The hits of several searches as one list in reading order (`order`: a chapter's place in
 * the book), each place once, at most `limit`. `more` when any search had more, or the
 * merged list had to be cut.
 */
export function mergeHits<H extends Hit>(
  results: { hits: H[]; more: boolean }[],
  order: (chapter: number) => number,
  limit: number,
): { hits: H[]; more: boolean } {
  const seen = new Set<string>();
  const all: H[] = [];
  for (const r of results)
    for (const h of r.hits) {
      const key = `${h.chapter}:${h.paragraph}:${h.offset}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(h);
    }
  all.sort((a, b) => order(a.chapter) - order(b.chapter) || a.paragraph - b.paragraph || a.offset - b.offset);
  return { hits: all.slice(0, limit), more: all.length > limit || results.some((r) => r.more) };
}
