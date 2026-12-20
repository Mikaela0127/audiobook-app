// Shapes of the laptop's JSON answers (see src/server/audiobook/app.py).

export type JobState = "none" | "queued" | "running" | "done" | "cancelled" | "failed";

export type Job = { state: JobState; error: string | null; done?: number; total?: number };

export type Queue = { paused: boolean; jobs: { queued: number; running: number } };

export type BookSummary = { id: string; title: string; chapter_count: number; stage: string };

export type Chapter = {
  index: number;
  kind: "chapter" | "preamble" | "whole" | string;
  title: string;
  chars: number;
  attributed: boolean;
  audio_seconds: number | null; // null: not rendered; 0: rendered, nothing to read
  audio_stale: boolean;
};

export type Book = {
  id: string;
  title: string;
  stage: string;
  chapter_count: number;
  chars: number;
  split: string;
  chapters: Chapter[];
  attribution: {
    state: JobState;
    error: string | null;
    chapters_total: number;
    chapters_done: number;
    failed: { code: string }[];
    selection: number[] | null;
    offpeak: boolean;
    waiting_offpeak: boolean;
    peak_now: boolean;
    peak_ends: string | null;
    cost_cny: number;
    estimate_cny_peak: number;
    estimate_cny_offpeak: number;
    cny_per_1k_chars_peak: number;
  };
  render: { job: Job; approved: boolean; first: number };
};

export type CastMember = {
  name: string;
  lines: number;
  minor: boolean;
  aliases: string[];
  gender: string | null;
  age_band: string | null;
  voice: string | null;
};

export type Cast = {
  characters: CastMember[];
  chapters_done: number;
  narrator_quotes: number;
  joint: { names: string[]; lines: number }[];
};

export type Candidate = { n: number; ready: boolean; failed: string | null };
export type Round = { round: number; description: string | null; candidates: Candidate[] };
export type VoiceMember = {
  id: string;
  slot: string;
  name: string;
  narrator: boolean;
  voice: string | null;
  chosen: { round: number; n: number } | null;
  rounds: Round[];
};
export type Voices = { job: Job; characters: VoiceMember[] };

export type Unit = {
  key: string;
  kind: string;
  speaker: string;
  fixed: boolean;
  // Where it lies in its paragraph, in Unicode code points. Missing when the book's text
  // changed after it was analysed.
  start?: number;
  end?: number;
};
export type Run = { key: string; voice: string; text: string; start: number; end: number; units: Unit[] };
export type Lines = {
  signature: string;
  seconds: number;
  paragraphs?: string[]; // the chapter's text; missing in downloads saved by older versions
  runs: Run[];
  names: Record<string, string>;
  speakers: string[];
  pending: boolean;
};

/** GET /api/books/{id}/text: paragraphs numbered as in the run keys ("p.s"). */
export type ChapterText = { index: number; heading: boolean; paragraphs: string[] };
export type BookText = { version: string; chapters: ChapterText[] };

/**
 * A bookmark as the laptop gives it: one per paragraph, named by (chapter, paragraph).
 * GET and POST /api/books/{id}/bookmarks answer `{bookmarks: [...]}` with the ones that
 * are set, in reading order.
 */
export type ServerBookmark = { chapter: number; paragraph: number; created: number; updated: number };
/** One entry of what a POST carries (at most 100): a bookmark set, or with `deleted` taken away. */
export type BookmarkChange = ServerBookmark & { deleted: boolean };
