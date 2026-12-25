// What the player's page shows of a chapter, pure (tested in spokenLines.test.ts): the line
// spoken now with the ones around it, and the progress bar cut where the speaker changes.
import { sentenceStarts } from "./listen.ts";
import type { Run } from "./types";

/** What is shown at once: a line of the audio, or a few sentences of a long one. */
export type Beat = {
  run: number; // its line
  text: string;
  speaker: string;
  from: number; // seconds: exact at a line's start, shared out by length inside it
};

/** How much room text takes: a Chinese character counts 1, a Latin letter about half. */
export function room(text: string): number {
  let n = 0;
  for (const ch of text) n += ch.codePointAt(0)! >= 0x2e80 ? 1 : 0.5;
  return n;
}

/** The end of a text, in at most `most` of that room, with "…" where it was cut: before a word, not inside one. */
export function endOf(text: string, most: number): string {
  if (room(text) <= most) return text;
  const chars = Array.from(text);
  let from = chars.length;
  let used = 1; // the "…"
  while (from > 0 && used + room(chars[from - 1]) <= most) used += room(chars[--from]);
  const latin = (c: string | undefined) => c !== undefined && /[\p{Script=Latin}\p{N}'’-]/u.test(c);
  let word = from;
  while (latin(chars[word - 1]) && latin(chars[word])) word++;
  if (word < chars.length) from = word;
  return "…" + chars.slice(from).join("").trimStart();
}

const MOST = 56; // about three rows of the largest type

export const speakerOf = (run: Run) => run.units?.[0]?.speaker || run.voice || "narrator";

/** The lines as they are shown: one too long for the page is cut between sentences. */
export function beatsOf(runs: Run[], most = MOST): Beat[] {
  const out: Beat[] = [];
  runs.forEach((run, i) => {
    const speaker = speakerOf(run);
    const text = run.text ?? "";
    const starts = room(text) > most ? sentenceStarts(text, 0, text.length) : [0];
    let from = 0; // where the piece being gathered starts
    const add = (to: number) => {
      const piece = text.slice(from, to).trim();
      const share = text.length > 0 ? from / text.length : 0;
      if (piece || from === 0) out.push({ run: i, text: piece, speaker, from: run.start + (run.end - run.start) * share });
      from = to;
    };
    starts.forEach((_, k) => {
      const next = starts[k + 1] ?? text.length;
      const start = starts[k];
      if (start > from && room(text.slice(from, next)) > most) add(start);
    });
    add(text.length);
  });
  return out;
}

/** The beat heard at `time` (the last that has started); -1 before the first. */
export function beatAt(beats: Pick<Beat, "from">[], time: number): number {
  let lo = 0;
  let hi = beats.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid].from <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * The chapter's length cut where the speaker changes, as shares that add up to 1. At most
 * `most` parts, none narrower than half an even share: the shortest joins its shorter neighbour.
 */
export function stretches(runs: Run[], seconds: number, most = 12): number[] {
  const starts: number[] = [];
  let last = "";
  for (const run of runs) {
    const speaker = speakerOf(run);
    if (speaker !== last && run.start < seconds) starts.push(starts.length === 0 ? 0 : run.start);
    last = speaker;
  }
  if (starts.length === 0 || !(seconds > 0)) return [1];
  const parts = starts.map((s, i) => ((starts[i + 1] ?? seconds) - s) / seconds).filter((p) => p > 0);
  while (parts.length > 1) {
    const at = parts.indexOf(Math.min(...parts));
    if (parts.length <= most && parts[at] >= 0.5 / most) break;
    const into = at === 0 ? 1 : at === parts.length - 1 || parts[at - 1] <= parts[at + 1] ? at - 1 : at + 1;
    parts[into] += parts[at];
    parts.splice(at, 1);
  }
  return parts;
}

/** How much of each part lies before `fraction` of the whole, 0 to 1 each. */
export function filled(parts: number[], fraction: number): number[] {
  let before = 0;
  return parts.map((p) => {
    const f = Math.min(1, Math.max(0, (fraction - before) / p));
    before += p;
    return f;
  });
}
