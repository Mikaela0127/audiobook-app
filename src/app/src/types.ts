// Shapes of the laptop's JSON answers (see src/server/audiobook/app.py).

export type JobState = "none" | "queued" | "running" | "done" | "cancelled" | "failed";

export type Job = { state: JobState; error: string | null; done?: number; total?: number };

export type Queue = { paused: boolean; jobs: { queued: number; running: number } };

/** Where a book stands in making its audiobook (the book list's summary, see list_books). */
export type Production = {
  analysed: number; // chapters with a cast
  audio: number; // chapters with audio
  audio_updated: string | null; // ISO time the newest chapter audio was written
  attribution: JobState; // the latest cast detection job
  render: Job; // the render job: running, queued, or how the last one ended
  approved: boolean; // the trial chapter was approved: the rest renders
};

export type BookSummary = {
  id: string;
  title: string;
  chapter_count: number;
  stage: string;
  created?: string | null; // ISO time of the upload
  chars?: number;
  production?: Production; // missing from a laptop older than the shelf
  // The shelf as arranged on the laptop (all missing from a laptop older than R1c).
  original_title?: string; // the uploaded title; `title` is the one shown
  author?: string | null;
  group?: string | null; // a ShelfGroup id
  pinned?: boolean;
  order?: number | null; // place in the manual order; null: never placed
  cover?: string | null; // version of the cover picture; null: none (made from the title)
};

/** A shelf group (GET /api/books answers `{books, groups}`, groups in their order). */
export type ShelfGroup = { id: string; name: string; order: number };

/** A deleted book in the laptop's trash (GET /api/trash). */
export type TrashBook = { id: string; title: string; deleted: string | null; size: number };

export type Chapter = {
  index: number;
  kind: "chapter" | "preamble" | "whole" | string;
  title: string;
  chars: number;
  attributed: boolean;
  audio_seconds: number | null; // null: not rendered; 0: rendered, nothing to read
  audio_stale: boolean;
};

// A language model that labels who speaks (providers.py). Money is in its own currency.
export type AttributionModel = {
  key: string; // "provider/id"
  provider: string;
  provider_name: string;
  id: string;
  name: string;
  currency: "CNY" | "USD";
  per_1k_chars: number;
  has_offpeak: boolean; // half price outside peak hours
  // The key that would pay; null: none is in use. Missing from an older laptop.
  api_key?: KeyInUse | null;
};

/** An API key as the laptop lists it: never the key itself, nor a part of it. */
export type ModelKey = {
  id: string;
  name: string; // "" when the user gave none
  added: string | null; // ISO time; null: stored by an older version
  active: boolean;
};
export type KeyInUse = Pick<ModelKey, "name" | "added">;

export type ModelChoice = Omit<AttributionModel, "api_key"> & {
  accuracy: [number, number] | null; // percent right: ordinary story, hard story
};

/** GET /api/models, and the answer to every change there (models.py). */
export type ModelStatus = {
  provider: string;
  id: string; // with `provider`: the model for books started from now on
  choices: ModelChoice[];
  keys: Record<string, ModelKey[]>; // by provider
  custom: ({ url: string } & Record<string, unknown>) | null; // the user's own model's settings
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
    // Missing from a laptop older than the choice of model: DeepSeek, in CNY.
    model?: AttributionModel;
    other_model?: AttributionModel | null; // now chosen, when not the book's
    cost_usd?: number;
    cost_cny: number;
    estimate_cny_peak: number;
    estimate_cny_offpeak: number;
    cny_per_1k_chars_peak: number;
  };
  // order: the book's chapters with a render job, in the order the laptop takes them
  // (missing from a laptop older than "render this next").
  render: { job: Job; approved: boolean; first: number; order?: RenderSlot[] };
};

/** A chapter with a render job: the running one, or one waiting its turn. */
// raised: already ahead of every book's read-ahead (render this next, or a flag).
export type RenderSlot = { chapter: number; state: "queued" | "running"; raised?: boolean };

export type CastMember = {
  id?: string; // as in the lines and the voices; missing in copies saved by older versions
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
