// Pure rules for the Google Drive copies of downloaded chapters (tested with node --test).
// The app sees only files it created (scope drive.file). It finds them by appProperties,
// never by name, and checks every id and value Drive sends before it goes into a URL or a
// path. The records of what is on Drive live per book in <documents>/books/<id>/drive.json,
// one set per Google account:
//   { "accounts": { "<email>": { "chapters": { "<i>": ChapterRecord } } } }
// A record exists only for a copy whose MD5 and size Drive reported equal to the phone's.
import { BOOK_ID_RE, SIGNATURE_RE } from "./format.ts";

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
export const MD5_RE = /^[0-9a-f]{32}$/;
export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const ROOT_FOLDER_NAME = "Audiobooks";
export const API = "https://www.googleapis.com/drive/v3";
export const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
/** What is asked of every file: enough to check it, nothing more. */
export const FILE_FIELDS = "id,mimeType,md5Checksum,size,trashed,appProperties";

export type Kind = "audio" | "lines";

export const validDriveId = (v: unknown): v is string => typeof v === "string" && DRIVE_ID_RE.test(v);

function checkBookId(id: string) {
  if (!BOOK_ID_RE.test(id)) throw new Error("bad book id");
}

function checkChapter(index: number) {
  if (!Number.isInteger(index) || index < 0 || index > 999_999) throw new Error("bad chapter index");
}

function checkDriveId(id: string) {
  if (!validDriveId(id)) throw new Error("bad drive id");
}

// --- queries ------------------------------------------------------------------------

/** A value inside single quotes in a Drive query: backslash and quote are escaped. */
export function escapeQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function propClause(key: string, value: string): string {
  return `appProperties has { key='${escapeQuery(key)}' and value='${escapeQuery(value)}' }`;
}

const live = "trashed = false";

/** The app's top folder ("Audiobooks" in My Drive). */
export function rootFolderQuery(): string {
  return [`mimeType = '${FOLDER_MIME}'`, propClause("kind", "root"), live].join(" and ");
}

/** A book's folder. */
export function bookFolderQuery(bookId: string): string {
  checkBookId(bookId);
  return [`mimeType = '${FOLDER_MIME}'`, propClause("kind", "book"), propClause("bookId", bookId), live].join(" and ");
}

/** The copies of one chapter's audio or lines (any version). */
export function chapterFilesQuery(bookId: string, chapter: number, kind: Kind): string {
  checkBookId(bookId);
  checkChapter(chapter);
  return [
    propClause("bookId", bookId),
    propClause("chapter", String(chapter)),
    propClause("kind", kind),
    live,
  ].join(" and ");
}

export function listUrl(q: string): string {
  return `${API}/files?q=${encodeURIComponent(q)}&spaces=drive&pageSize=100&fields=${encodeURIComponent(
    `files(${FILE_FIELDS})`,
  )}`;
}

export function fileUrl(id: string): string {
  checkDriveId(id);
  return `${API}/files/${id}?fields=${encodeURIComponent(FILE_FIELDS)}`;
}

export function mediaUrl(id: string): string {
  checkDriveId(id);
  return `${API}/files/${id}?alt=media`;
}

/** Where a file is moved to the trash (PATCH {trashed: true}); never a permanent delete. */
export function trashUrl(id: string): string {
  checkDriveId(id);
  return `${API}/files/${id}?fields=id`;
}

export function folderCreateUrl(): string {
  return `${API}/files?fields=${encodeURIComponent(FILE_FIELDS)}`;
}

export function resumableUrl(): string {
  return `${UPLOAD_API}/files?uploadType=resumable&fields=${encodeURIComponent(FILE_FIELDS)}`;
}

/** The session URL Drive answers a resumable upload with: only Google's upload endpoint. */
export function validSessionUrl(url: unknown): url is string {
  return (
    typeof url === "string" &&
    url.length < 2000 &&
    /^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?[A-Za-z0-9_\-.~%&=]*$/.test(url) &&
    /[?&]upload_id=[A-Za-z0-9_\-.~%]+(&|$)/.test(url)
  );
}

// --- names and properties -----------------------------------------------------------

/** A book title as a folder name: no control characters or slashes, at most 100 characters. */
export function cleanTitle(title: unknown): string {
  const text = typeof title === "string" ? title : "";
  const cleaned = Array.from(
    text
      .replace(/\s+/g, " ")
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, "")
      .replace(/[\\/:*?"<>|]/g, " ")
      .replace(/ +/g, " ")
      .trim(),
  )
    .slice(0, 100)
    .join("")
    .trim();
  return cleaned.replace(/^\.+$/, "") || "Book";
}

export type Props = { bookId: string; chapter: string; signature: string; kind: Kind };

export function chapterProps(bookId: string, chapter: number, signature: string, kind: Kind): Props {
  checkBookId(bookId);
  checkChapter(chapter);
  if (!SIGNATURE_RE.test(signature)) throw new Error("bad signature");
  return { bookId, chapter: String(chapter), signature, kind };
}

export function chapterFileName(chapter: number, kind: Kind): string {
  checkChapter(chapter);
  return kind === "audio" ? `ch-${chapter}.mp3` : `ch-${chapter}.json`;
}

// --- responses ----------------------------------------------------------------------

export type DriveFile = {
  id: string;
  mimeType: string;
  md5: string | null; // lower-case hex; folders have none
  size: number | null;
  trashed: boolean;
  props: Record<string, string>;
};

/** A file as Drive described it, or null when anything in it is not as expected. */
export function parseFile(raw: unknown): DriveFile | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!validDriveId(r.id)) return null;
  if (typeof r.mimeType !== "string" || r.mimeType.length > 200) return null;
  let md5: string | null = null;
  if (r.md5Checksum !== undefined) {
    if (typeof r.md5Checksum !== "string" || !MD5_RE.test(r.md5Checksum)) return null;
    md5 = r.md5Checksum;
  }
  let size: number | null = null;
  if (r.size !== undefined) {
    if (typeof r.size !== "string" || !/^\d{1,15}$/.test(r.size)) return null;
    size = Number(r.size);
  }
  if (r.trashed !== undefined && typeof r.trashed !== "boolean") return null;
  const props: Record<string, string> = {};
  if (r.appProperties !== undefined) {
    if (!r.appProperties || typeof r.appProperties !== "object" || Array.isArray(r.appProperties)) return null;
    for (const [k, v] of Object.entries(r.appProperties as Record<string, unknown>)) {
      if (typeof v !== "string") return null;
      props[k] = v;
    }
  }
  return { id: r.id, mimeType: r.mimeType, md5, size, trashed: r.trashed === true, props };
}

/** The valid files of a files.list answer (others are dropped). */
export function parseFileList(raw: unknown): DriveFile[] {
  const files = raw && typeof raw === "object" ? (raw as { files?: unknown }).files : undefined;
  if (!Array.isArray(files)) return [];
  return files.map(parseFile).filter((f): f is DriveFile => f !== null);
}

/** Whether a file carries exactly the properties the app gave it. */
export function hasProps(file: DriveFile, want: Partial<Record<string, string>>): boolean {
  return Object.entries(want).every(([k, v]) => file.props[k] === v);
}

/** The app's folder among the answers: a live folder with the expected properties. */
export function pickFolder(files: DriveFile[], want: Record<string, string>): DriveFile | null {
  return files.find((f) => f.mimeType === FOLDER_MIME && !f.trashed && hasProps(f, want)) ?? null;
}

// --- accepting an upload ------------------------------------------------------------

export type Sum = { md5: string; size: number };

export const validSum = (s: unknown): s is Sum =>
  Boolean(s) &&
  typeof (s as Sum).md5 === "string" &&
  /^[0-9a-f]{32}$/i.test((s as Sum).md5) &&
  Number.isSafeInteger((s as Sum).size) &&
  (s as Sum).size >= 0;

/**
 * Whether the copy on Drive is the phone's file: live, the same MD5 and size, and the
 * properties of this chapter version.
 */
export function acceptCopy(local: Sum | null, remote: DriveFile | null, want: Props): boolean {
  if (!local || !validSum(local) || !remote || remote.trashed) return false;
  if (remote.md5 === null || remote.md5 !== local.md5.toLowerCase()) return false;
  if (remote.size === null || remote.size !== local.size) return false;
  return hasProps(remote, want);
}

// --- records ------------------------------------------------------------------------

export type ChapterRecord = { audioId: string; linesId: string; signature: string; md5: string; size: number };
export type Records = Record<string, ChapterRecord>; // chapter index -> record
export type BookRecords = { accounts: Record<string, { chapters: Records }> };

export const EMPTY_RECORDS: BookRecords = { accounts: {} };

/** The account an email names (lower case), or null. */
export function normEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const e = email.trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(e) ? e : null;
}

export function validRecord(r: unknown): r is ChapterRecord {
  if (!r || typeof r !== "object") return false;
  const x = r as ChapterRecord;
  return (
    validDriveId(x.audioId) &&
    validDriveId(x.linesId) &&
    typeof x.signature === "string" &&
    SIGNATURE_RE.test(x.signature) &&
    typeof x.md5 === "string" &&
    MD5_RE.test(x.md5) && // stored lower case, as compared
    validSum({ md5: x.md5, size: x.size })
  );
}

/** drive.json as read from the phone: what is not valid is dropped. */
export function parseRecords(raw: unknown): BookRecords {
  const out: BookRecords = { accounts: {} };
  const accounts = raw && typeof raw === "object" ? (raw as BookRecords).accounts : undefined;
  if (!accounts || typeof accounts !== "object") return out;
  for (const [email, value] of Object.entries(accounts)) {
    const account = normEmail(email);
    const chapters = value && typeof value === "object" ? (value as { chapters?: unknown }).chapters : undefined;
    if (!account || account !== email || !chapters || typeof chapters !== "object") continue;
    const kept: Records = {};
    for (const [k, r] of Object.entries(chapters as Record<string, unknown>)) {
      if (/^(0|[1-9]\d{0,5})$/.test(k) && validRecord(r)) {
        kept[k] = { audioId: r.audioId, linesId: r.linesId, signature: r.signature, md5: r.md5, size: r.size };
      }
    }
    out.accounts[account] = { chapters: kept };
  }
  return out;
}

/**
 * The records of one account. Another account's are never used: a different account
 * starts fresh (everything is uploaded again to its own Drive) and frees nothing against
 * the first one's copies.
 */
export function recordsFor(all: BookRecords, email: string | null): Records {
  const account = normEmail(email);
  if (!account) return {};
  return all.accounts[account]?.chapters ?? {};
}

export function withRecord(all: BookRecords, email: string, chapter: number, record: ChapterRecord): BookRecords {
  const account = normEmail(email);
  if (!account) throw new Error("bad account");
  checkChapter(chapter);
  if (!validRecord(record)) throw new Error("bad record");
  const chapters = { ...recordsFor(all, account), [String(chapter)]: record };
  return { accounts: { ...all.accounts, [account]: { chapters } } };
}

/**
 * Forgets a chapter's record: its copy is gone from Drive (deleted or trashed there), so
 * the chapter counts as not copied (uploaded again while its MP3 is on the phone).
 */
export function withoutRecord(all: BookRecords, email: string, chapter: number): BookRecords {
  const account = normEmail(email);
  if (!account || !all.accounts[account]) return all;
  const chapters = { ...all.accounts[account].chapters };
  delete chapters[String(chapter)];
  return { accounts: { ...all.accounts, [account]: { chapters } } };
}

/**
 * Changes to a value kept in a file and cached in memory (drive.json), one after another
 * per key. Each change sees the result of those before it (`read`), and the cache takes
 * the new value (`keep`) only once `write` has succeeded: after a failed write the cache
 * still says what the file says. A change that returns its input writes nothing.
 */
export function serialUpdates<T>(io: {
  read: (key: string) => T;
  write: (key: string, value: T) => Promise<void>;
  keep: (key: string, value: T) => void;
}): (key: string, change: (current: T) => T) => Promise<void> {
  const chains = new Map<string, Promise<void>>();
  return (key, change) => {
    const run = (chains.get(key) ?? Promise.resolve())
      .catch(() => {}) // an earlier change's failure belongs to its own caller
      .then(async () => {
        const current = io.read(key);
        const next = change(current);
        if (next === current) return;
        await io.write(key, next);
        io.keep(key, next);
      });
    chains.set(key, run);
    run
      .finally(() => {
        if (chains.get(key) === run) chains.delete(key);
      })
      .catch(() => {});
    return run;
  };
}

// --- what to do -----------------------------------------------------------------------

export type LocalChapter = { index: number; signature: string };

/**
 * The chapters to upload, in order: downloaded (audio and lines on the phone) and not on
 * this account's Drive with the same signature. A re-rendered chapter goes again.
 */
export function toUpload(downloaded: LocalChapter[], records: Records): number[] {
  return downloaded
    .filter((c) => SIGNATURE_RE.test(c.signature) && records[String(c.index)]?.signature !== c.signature)
    .map((c) => c.index)
    .sort((a, b) => a - b);
}

/** The ids of an older copy to move to the trash once the new one is accepted. */
export function replacedIds(old: ChapterRecord | undefined, next: ChapterRecord): string[] {
  if (!old) return [];
  return [old.audioId, old.linesId].filter((id) => id !== next.audioId && id !== next.linesId);
}

export type FreeCheck =
  | { ok: true }
  | { ok: false; reason: "signed_out" | "playing" | "not_on_drive" | "changed" | "local_differs" | "drive_differs" };

/**
 * Whether a chapter's MP3 may be deleted from the phone. Only when all of these hold:
 * signed in; this account has a record of the chapter; the record's signature is the
 * signature of the lines kept on the phone; the phone's MP3 has the record's MD5 and size;
 * and Drive, asked just now, still holds that copy (live, same MD5, size and properties).
 * Never the chapter the player has open from the phone (`playing`): the player reopens
 * the file by its path on a seek, and it would be gone.
 */
export function mayFree(input: {
  all: BookRecords;
  account: string | null;
  playing: boolean;
  bookId: string;
  chapter: number;
  linesSignature: string | null;
  local: Sum | null;
  remote: DriveFile | null;
}): FreeCheck {
  const account = normEmail(input.account);
  if (!account) return { ok: false, reason: "signed_out" };
  if (input.playing) return { ok: false, reason: "playing" };
  const record = recordsFor(input.all, account)[String(input.chapter)];
  if (!record || !validRecord(record)) return { ok: false, reason: "not_on_drive" };
  if (!input.linesSignature || input.linesSignature !== record.signature) return { ok: false, reason: "changed" };
  const local = input.local;
  if (!local || !validSum(local) || local.md5.toLowerCase() !== record.md5 || local.size !== record.size)
    return { ok: false, reason: "local_differs" };
  const remote = input.remote;
  const want = chapterProps(input.bookId, input.chapter, record.signature, "audio");
  if (!remote || remote.id !== record.audioId || !acceptCopy(local, remote, want))
    return { ok: false, reason: "drive_differs" };
  return { ok: true };
}

/**
 * Chapters freed to Drive: their lines are on the phone and their MP3 is not, and the
 * account (any account when null) has a record of them. Their lines were checked against
 * the record when the MP3 was deleted, and nothing rewrites the lines of a chapter
 * without bringing its MP3 back first.
 */
export function freedIndexes(all: BookRecords, account: string | null, lines: number[], audio: Set<number>): Set<number> {
  const sets = account === null ? Object.values(all.accounts).map((a) => a.chapters) : [recordsFor(all, account)];
  const out = new Set<number>();
  for (const i of lines) {
    if (audio.has(i)) continue;
    if (sets.some((r) => r[String(i)] !== undefined)) out.add(i);
  }
  return out;
}

/** Whether a chapter fetched back from Drive is the recorded copy. */
export function acceptFetched(record: ChapterRecord, fetched: Sum | null, linesSignature: string | null): boolean {
  return (
    Boolean(fetched) &&
    validSum(fetched) &&
    fetched!.md5.toLowerCase() === record.md5 &&
    fetched!.size === record.size &&
    linesSignature === record.signature
  );
}

// --- the flows --------------------------------------------------------------------------
// Copying and freeing a chapter, and asking Drive for a file, with the phone, Drive and the
// player passed in (drive.ts gives the real ones), so the order of their checks is tested.

/** What freeing one chapter's MP3 uses. Async steps are where anything else may happen. */
export type FreeIO = {
  audioExists: () => boolean;
  /** The signature of the chapter's lines on the phone, or null (missing or invalid). */
  linesSignature: () => Promise<string | null>;
  records: () => BookRecords;
  /** The MP3's MD5 and size. */
  sum: () => Promise<Sum>;
  /** Drive's copy, asked just now; null when Drive says it is gone. */
  remote: (audioId: string) => Promise<DriveFile | null>;
  /** Drops this record (Drive no longer has the copy). */
  forget: (record: ChapterRecord) => Promise<void>;
  account: () => string | null;
  /** A download of this book is running. Set synchronously when one starts. */
  downloading: () => boolean;
  /** The player has this chapter open from the phone. Set synchronously when it opens it. */
  playing: () => boolean;
  deleteAudio: () => void;
};

/**
 * Deletes a chapter's MP3 if (and only if) mayFree() holds; true when it did. After Drive
 * has been asked, the lines and the MP3 are checked again, and then, with no await between
 * these checks and the delete: still that account, no download of the book, the chapter
 * not opened in the player meanwhile.
 */
export async function freeChapterFlow(io: FreeIO, bookId: string, chapter: number, email: string): Promise<boolean> {
  if (io.downloading() || io.playing()) return false;
  if (!io.audioExists()) return false;
  const signature = await io.linesSignature();
  const all = io.records();
  const record = recordsFor(all, email)[String(chapter)];
  if (!record || record.signature !== signature) return false; // not on Drive: no need to ask it
  const local = await io.sum();
  const remote = await io.remote(record.audioId);
  if (!remote || remote.trashed) {
    await io.forget(record);
    return false;
  }
  const check = { all, account: email, playing: io.playing(), bookId, chapter, linesSignature: signature, local, remote };
  if (!mayFree(check).ok) return false;
  // The lines and the MP3 are still those checked.
  if ((await io.linesSignature()) !== signature) return false;
  const again = await io.sum();
  if (again.md5 !== local.md5 || again.size !== local.size) return false;
  // No await from here to the delete.
  if (io.account() !== email || io.downloading() || io.playing()) return false;
  io.deleteAudio();
  return true;
}

/** What copying one chapter to Drive uses. */
export type CopyIO = {
  linesSignature: () => Promise<string | null>;
  audioExists: () => boolean;
  records: () => BookRecords;
  sumAudio: () => Promise<Sum>;
  sumLines: () => Promise<Sum>;
  /** The book's folder on Drive. */
  folder: () => Promise<string>;
  /** Puts one file of the chapter on Drive (or takes a copy already there); its id. */
  put: (kind: Kind, sum: Sum, signature: string, folder: string) => Promise<string>;
  account: () => string | null;
  /** Writes the record to drive.json (one change at a time). */
  addRecord: (record: ChapterRecord) => Promise<void>;
  /** Moves a file to Drive's trash. */
  trash: (id: string) => Promise<void>;
  error: (code: string) => Error;
};

/**
 * Copies a chapter to Drive unless this account holds it with the same signature. The
 * copy counts (a record) only if the chapter on the phone is still the one copied and the
 * account is still signed in; the older version's copy goes to Drive's trash only after
 * the record is written.
 */
export async function copyChapterFlow(io: CopyIO, chapter: number, email: string): Promise<void> {
  const signature = await io.linesSignature();
  if (!io.audioExists() || !signature) return; // removed or replaced meanwhile
  const old = recordsFor(io.records(), email)[String(chapter)];
  if (old?.signature === signature) return; // copied meanwhile
  const audioSum = await io.sumAudio();
  const linesSum = await io.sumLines();
  const folder = await io.folder();
  const audioId = await io.put("audio", audioSum, signature, folder);
  const linesId = await io.put("lines", linesSum, signature, folder);
  // The chapter on the phone is still the one copied (not downloaded again meanwhile).
  if ((await io.linesSignature()) !== signature || !io.audioExists()) throw io.error("drive_changed");
  const again = await io.sumAudio();
  if (again.md5 !== audioSum.md5 || again.size !== audioSum.size) throw io.error("drive_changed");
  if (io.account() !== email) throw io.error("drive_signed_out");
  const record = { audioId, linesId, signature, md5: audioSum.md5, size: audioSum.size };
  await io.addRecord(record);
  // Only now does the older version's copy go (to Drive's trash).
  for (const replaced of replacedIds(old, record)) await io.trash(replaced).catch(() => {});
}

/**
 * A file's metadata from `get` (Drive's answer), or null only when `missing` says Drive
 * answered that it does not have the file (a 404). Any other failure, and an answer that
 * cannot be read or is about another file, throws: a record (the only way back to a freed
 * chapter) is never forgotten over it.
 */
export async function fileOrGone(
  id: string,
  get: () => Promise<unknown>,
  io: { missing: (err: unknown) => boolean; error: (code: string) => Error },
): Promise<DriveFile | null> {
  let raw: unknown;
  try {
    raw = await get();
  } catch (err) {
    if (io.missing(err)) return null;
    throw err;
  }
  const file = parseFile(raw);
  if (!file || file.id !== id) throw io.error("drive_refused");
  return file;
}

/**
 * Runs `request` with a token; on a 401 the token is dropped and the request runs once
 * more with a fresh one (never a third time). `request` returns the HTTP status.
 */
export async function withRetry<T extends { status: number }>(
  token: () => Promise<string>,
  drop: (used: string) => Promise<void>,
  request: (token: string) => Promise<T>,
): Promise<T> {
  const first = await token();
  const res = await request(first);
  if (res.status !== 401) return res;
  await drop(first);
  return request(await token());
}

// --- errors ----------------------------------------------------------------------------
// Every failure becomes a short code; the user sees the string "err.<code>".

/**
 * A sign-in or token failure. Codes as the Android module reports them: Google status
 * codes as numbers, or its own names. Messages are never shown (they say nothing useful).
 */
export function signInErrorCode(code: unknown): string {
  switch (String(code ?? "")) {
    case "10": // DEVELOPER_ERROR: no OAuth client for this package and certificate
      return "drive_setup";
    case "12501": // SIGN_IN_CANCELLED
    case "16": // CANCELED
      return "drive_cancelled";
    case "PLAY_SERVICES_NOT_AVAILABLE":
      return "drive_play";
    case "7": // NETWORK_ERROR
      return "drive_offline";
    case "ASYNC_OP_IN_PROGRESS":
      return "drive_busy";
    case "4": // SIGN_IN_REQUIRED
      return "drive_signed_out";
    default:
      return "drive_signin";
  }
}

/** A Drive answer that is not a success. `reason`: the first error reason in its body. */
export function statusErrorCode(status: number, reason?: unknown): string {
  if (status === 401) return "drive_signed_out";
  if (status === 403 && (reason === "storageQuotaExceeded" || reason === "quotaExceeded")) return "drive_full";
  if (status === 403 && (reason === "rateLimitExceeded" || reason === "userRateLimitExceeded")) return "drive_busy";
  if (status === 403 && reason === "accessNotConfigured") return "drive_setup";
  if (status === 404) return "drive_missing";
  if (status === 429) return "drive_busy";
  if (status >= 500) return "drive_server";
  return "drive_refused";
}

/** The first error reason of a Drive error body (a known word, else null). */
export function errorReason(body: unknown): string | null {
  const errors = (body as { error?: { errors?: { reason?: unknown }[] } } | null)?.error?.errors;
  const reason = Array.isArray(errors) ? errors[0]?.reason : undefined;
  return typeof reason === "string" && /^[A-Za-z]{1,64}$/.test(reason) ? reason : null;
}
