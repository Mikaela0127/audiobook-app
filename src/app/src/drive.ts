// Copies of downloaded chapters on the user's Google Drive (Android; scope drive.file).
//
// Layout on Drive: a visible folder "Audiobooks" in My Drive (appProperties kind=root),
// one folder per book named with its cleaned title (kind=book, bookId), and per chapter
// one MP3 and one lines JSON (bookId, chapter, signature, kind=audio|lines). Everything
// is found by those properties, never by name; every id and value Drive sends is checked
// (drivecore.ts) before it goes into a URL or a path.
//
// Uploading: while "Copy downloads to Drive" is on, each chapter on the phone that this
// account's Drive does not hold with the same signature is uploaded, one at a time, in
// the background while the app runs (after each download, at start, and on "Copy now").
// Each file goes up as a resumable upload streamed from disk by the native side (legacy
// uploadAsync, BINARY_CONTENT, into the session URL): no MP3 is ever read into JS memory.
// A copy counts (a record in drive.json) only once Drive reports the phone's MD5 and
// size for it; an older version's copy is moved to Drive's trash only after that.
//
// Freeing space deletes a chapter's MP3 (never its lines) only when mayFree() holds:
// signed in, this account's record has the lines' signature, the MP3 has the record's
// MD5 and size, and Drive, asked just then, still holds that copy. Nothing else here
// deletes a local MP3.
//
// Playing a freed chapter without the laptop fetches its MP3 back from Drive into the
// cache, checks size and MD5 against the record, then moves it into place.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Directory, File, Paths } from "expo-file-system";
import * as Legacy from "expo-file-system/legacy";
import { fetch } from "expo/fetch";
import { useSyncExternalStore } from "react";

import { HttpError } from "./api";
import {
  acceptCopy,
  acceptFetched,
  bookFolderQuery,
  chapterFileName,
  chapterFilesQuery,
  chapterProps,
  cleanTitle,
  copyChapterFlow,
  EMPTY_RECORDS,
  errorReason,
  fileOrGone,
  fileUrl,
  FOLDER_MIME,
  folderCreateUrl,
  freeChapterFlow,
  freedIndexes,
  hasProps,
  listUrl,
  mediaUrl,
  parseFile,
  parseFileList,
  parseRecords,
  pickFolder,
  recordsFor,
  resumableUrl,
  ROOT_FOLDER_NAME,
  rootFolderQuery,
  serialUpdates,
  statusErrorCode,
  toUpload,
  trashUrl,
  validSessionUrl,
  withoutRecord,
  withRecord,
  type BookRecords,
  type ChapterRecord,
  type DriveFile,
  type Kind,
  type LocalChapter,
  type Props,
  type Sum,
} from "./drivecore.ts";
import { driveAccount, driveError, onAuthChange, startDriveAuth, withToken } from "./driveAuth";
import {
  bookDir,
  chapterFiles,
  downloadingBook,
  getAutoDownload,
  localBook,
  localChapter,
  localIndexes,
  notifyLocalChange,
  readJson,
  root,
  setAfterDownload,
  setExtraPlayable,
  validLines,
  writeJson,
} from "./downloads";
import { BOOK_ID_RE } from "./format";
import { autoTargets } from "./offline";
import type { Chapter, Lines } from "./types";

const TIMEOUT_MS = 30_000;
const COPY_KEY = "driveCopy";
// Failures after which the rest of a pass would fail the same way.
const STOPS_PASS = new Set(["drive_offline", "drive_signed_out", "drive_setup", "drive_signin", "drive_full", "drive_busy", "drive_server", "drive_play"]);

const codeOf = (err: unknown) => (err instanceof HttpError && err.code ? err.code : "drive_refused");

// --- the state shown in the card ----------------------------------------------------

/** `finished`: a pass has ended since the app started (or the account changed). */
export type DriveStatus = { running: boolean; done: number; total: number; error: string | null; finished: boolean };

let status: DriveStatus = { running: false, done: 0, total: 0, error: null, finished: false };
const listeners = new Set<() => void>();

function setStatus(next: DriveStatus) {
  status = next;
  listeners.forEach((l) => l());
}

export function useDriveStatus(): DriveStatus {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => status,
  );
}

/** "Copy downloads to Drive": on unless the user turned it off (so on after sign-in). */
export async function getCopy(): Promise<boolean> {
  return (await AsyncStorage.getItem(COPY_KEY).catch(() => null)) !== "0";
}

export async function setCopy(on: boolean): Promise<void> {
  await AsyncStorage.setItem(COPY_KEY, on ? "1" : "0");
  if (on) kick(0);
}

// --- requests -----------------------------------------------------------------------

type Answer = { status: number; data: any; location: string | null };

/** One request to Drive's API (fixed googleapis.com URLs only), no cookies, no redirects. */
async function call(url: string, method: "GET" | "POST" | "PATCH", token: string, body?: unknown, extra?: Record<string, string>): Promise<Answer> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...(extra ?? {}) };
  let payload: string | undefined;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["Content-Type"] = "application/json; charset=UTF-8";
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(url, { method, headers, body: payload, credentials: "omit", redirect: "manual", signal: abort.signal });
    } catch {
      throw driveError("drive_offline");
    }
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    return { status: res.status, data, location: res.headers.get("location") };
  } finally {
    clearTimeout(timer);
  }
}

async function request(url: string, method: "GET" | "POST" | "PATCH", body?: unknown, extra?: Record<string, string>): Promise<Answer> {
  const res = await withToken((token) => call(url, method, token, body, extra));
  if (res.status < 200 || res.status >= 300) throw driveError(statusErrorCode(res.status, errorReason(res.data)));
  return res;
}

function parseJson(text: string | undefined): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function listFiles(q: string): Promise<DriveFile[]> {
  return parseFileList((await request(listUrl(q), "GET")).data);
}

/** A file's metadata, or null when Drive does not have it (any more): only a 404 says so. */
function getFile(id: string): Promise<DriveFile | null> {
  return fileOrGone(id, async () => (await request(fileUrl(id), "GET")).data, {
    missing: (err) => err instanceof HttpError && err.code === "drive_missing",
    error: driveError,
  });
}

/** Moves a file the app made to Drive's trash (recoverable there), never deletes it. */
async function trash(id: string): Promise<void> {
  await request(trashUrl(id), "PATCH", { trashed: true });
}

// --- folders ----------------------------------------------------------------------------

const folders = new Map<string, string>(); // "<account>|root" or "<account>|<book id>" -> folder id

async function createFolder(name: string, parent: string | null, props: Record<string, string>): Promise<string> {
  const body: Record<string, unknown> = { name, mimeType: FOLDER_MIME, appProperties: props };
  if (parent) body.parents = [parent];
  const made = parseFile((await request(folderCreateUrl(), "POST", body)).data);
  if (!made || made.mimeType !== FOLDER_MIME || !hasProps(made, props)) throw driveError("drive_refused");
  return made.id;
}

async function rootFolder(email: string): Promise<string> {
  const key = `${email}|root`;
  const known = folders.get(key);
  if (known) return known;
  const want = { kind: "root" };
  const id = pickFolder(await listFiles(rootFolderQuery()), want)?.id ?? (await createFolder(ROOT_FOLDER_NAME, null, want));
  folders.set(key, id);
  return id;
}

async function bookFolder(bookId: string, email: string): Promise<string> {
  const key = `${email}|${bookId}`;
  const known = folders.get(key);
  if (known) return known;
  const want = { kind: "book", bookId };
  let id = pickFolder(await listFiles(bookFolderQuery(bookId)), want)?.id;
  if (!id) {
    const title = (await localBook(bookId).catch(() => null))?.title;
    id = await createFolder(cleanTitle(title), await rootFolder(email), want);
  }
  folders.set(key, id);
  return id;
}

// --- records (drive.json) -----------------------------------------------------------

const records = new Map<string, BookRecords>(); // book id -> drive.json as last read or written

const recordsFile = (id: string) => new File(bookDir(id), "drive.json");

/** A book's records. Read once (small), then kept here: only this module writes them. */
function readRecords(id: string): BookRecords {
  const file = recordsFile(id);
  if (!file.exists) {
    records.delete(id); // the book was removed from the phone
    return EMPTY_RECORDS;
  }
  const known = records.get(id);
  if (known) return known;
  let all = EMPTY_RECORDS;
  try {
    all = parseRecords(JSON.parse(file.textSync()));
  } catch {
    /* unreadable: as if empty */
  }
  records.set(id, all);
  return all;
}

/**
 * Changes a book's records: one change at a time, each on the records as written by the
 * one before; the cache above holds a change only once drive.json has it.
 */
const updateRecords = serialUpdates<BookRecords>({
  read: readRecords,
  write: async (id, all) => {
    if (!bookDir(id).exists) throw driveError("drive_changed"); // the book was removed meanwhile
    await writeJson(recordsFile(id), all);
  },
  keep: (id, all) => {
    records.set(id, all);
  },
});

// --- the phone's files --------------------------------------------------------------

async function sumOf(file: File): Promise<Sum> {
  const md5 = (await file.digest("MD5")).toLowerCase();
  return { md5, size: file.size };
}

const signatures = new Map<string, { stamp: string; signature: string | null }>(); // "<id>/<i>"

/** The signature of a downloaded chapter's lines (read again only when its files changed). */
async function localSignature(id: string, index: number): Promise<string | null> {
  const { audio, lines } = chapterFiles(id, index);
  const stamp = `${audio.lastModified}|${audio.size}|${lines.lastModified}|${lines.size}`;
  const key = `${id}/${index}`;
  const known = signatures.get(key);
  if (known && known.stamp === stamp) return known.signature;
  const data = await readJson<Lines>(lines);
  const signature = validLines(data) ? data.signature : null;
  signatures.set(key, { stamp, signature });
  return signature;
}

/**
 * Chapters freed to Drive: their lines are here, their MP3 is not, and a record says
 * where the copy is. Of the signed-in account (playable), or of any account (`any`, for
 * showing them).
 */
export function driveIndexes(id: string, any = false): Set<number> {
  const email = driveAccount();
  if (!email && !any) return new Set();
  const dir = bookDir(id);
  if (!dir.exists) return new Set();
  const all = readRecords(id);
  if (Object.keys(all.accounts).length === 0) return new Set();
  const lines: number[] = [];
  for (const item of dir.list()) {
    const m = /^ch-(\d+)\.json$/.exec(item.name);
    if (m && item instanceof File) lines.push(Number(m[1]));
  }
  return freedIndexes(all, any ? null : email, lines, localIndexes(id));
}

// One Drive job on the phone's MP3s at a time: a chapter's upload or its freeing.
let lock: Promise<unknown> = Promise.resolve();

function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const run = lock.catch(() => {}).then(job);
  lock = run.catch(() => {});
  return run;
}

// --- uploading ----------------------------------------------------------------------

/** Uploads a file as a resumable upload; the native side streams it from disk. */
async function uploadFile(file: File, folder: string, name: string, mime: string, props: Props, size: number): Promise<string> {
  const start = await request(
    resumableUrl(),
    "POST",
    { name, mimeType: mime, parents: [folder], appProperties: props },
    { "X-Upload-Content-Type": mime, "X-Upload-Content-Length": String(size) },
  );
  const session = start.location;
  if (!validSessionUrl(session)) throw driveError("drive_refused");
  const send = (token: string) =>
    Legacy.uploadAsync(session, file.uri, {
      httpMethod: "PUT",
      uploadType: Legacy.FileSystemUploadType.BINARY_CONTENT,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": mime },
    }).catch(() => {
      throw driveError("drive_offline");
    });
  const res = await withToken(send);
  if (res.status !== 200 && res.status !== 201) throw driveError(statusErrorCode(res.status, errorReason(parseJson(res.body))));
  const made = parseFile(parseJson(res.body));
  if (!made) throw driveError("drive_refused");
  return made.id;
}

/**
 * Puts one file of a chapter on Drive and returns its id: a copy already there with the
 * same content and properties is taken (an upload whose record was not written, a book
 * downloaded again), else it is uploaded and checked. A new copy that does not check out
 * is moved to the trash.
 */
async function putCopy(bookId: string, index: number, kind: Kind, file: File, sum: Sum, signature: string, folder: string): Promise<string> {
  const want = chapterProps(bookId, index, signature, kind);
  const found = (await listFiles(chapterFilesQuery(bookId, index, kind))).find((f) => acceptCopy(sum, f, want));
  if (found) return found.id;
  const mime = kind === "audio" ? "audio/mpeg" : "application/json";
  const id = await uploadFile(file, folder, chapterFileName(index, kind), mime, want, sum.size);
  const remote = await getFile(id).catch(async (err) => {
    await trash(id).catch(() => {}); // unchecked: not kept as a copy
    throw err;
  }); // what Drive holds, asked anew
  if (!acceptCopy(sum, remote, want)) {
    await trash(id).catch(() => {});
    throw driveError("drive_check");
  }
  return id;
}

/** The signature of the chapter's lines on the phone, read now, or null. */
async function linesSignature(lines: File): Promise<string | null> {
  const data = await readJson<Lines>(lines);
  return validLines(data) ? data.signature : null;
}

async function uploadChapter(id: string, index: number, email: string): Promise<void> {
  const { audio, lines } = chapterFiles(id, index);
  try {
    await copyChapterFlow(
      {
        linesSignature: () => linesSignature(lines),
        audioExists: () => audio.exists,
        records: () => readRecords(id),
        sumAudio: () => sumOf(audio),
        sumLines: () => sumOf(lines),
        folder: () => bookFolder(id, email),
        put: (kind, sum, signature, folder) => putCopy(id, index, kind, kind === "audio" ? audio : lines, sum, signature, folder),
        account: driveAccount,
        addRecord: (record) => updateRecords(id, (all) => withRecord(all, email, index, record)),
        trash,
        error: driveError,
      },
      index,
      email,
    );
  } catch (err) {
    folders.clear(); // a folder removed on Drive is looked up again next time
    throw err;
  }
}

/** Everything on the phone this account's Drive lacks, book by book. */
async function plan(email: string): Promise<{ id: string; index: number }[]> {
  const dir = root();
  if (!dir.exists) return [];
  const out: { id: string; index: number }[] = [];
  for (const item of dir.list()) {
    if (!(item instanceof Directory) || !BOOK_ID_RE.test(item.name)) continue;
    const id = item.name;
    const downloaded: LocalChapter[] = [];
    for (const index of localIndexes(id)) {
      const signature = await localSignature(id, index);
      if (signature) downloaded.push({ index, signature });
    }
    for (const index of toUpload(downloaded, recordsFor(readRecords(id), email))) out.push({ id, index });
  }
  return out;
}

async function pass(): Promise<void> {
  const email = driveAccount();
  if (!email || !(await getCopy())) return;
  const todo = await plan(email);
  let done = 0;
  let error: string | null = null;
  setStatus({ running: todo.length > 0, done, total: todo.length, error, finished: status.finished });
  for (const item of todo) {
    if (driveAccount() !== email || !(await getCopy())) break;
    try {
      await exclusive(() => uploadChapter(item.id, item.index, email));
      done++;
    } catch (err) {
      error = codeOf(err);
      if (STOPS_PASS.has(error)) break;
    }
    setStatus({ running: true, done, total: todo.length, error, finished: status.finished });
  }
  setStatus({ running: false, done, total: todo.length, error, finished: true });
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let again = false;

/** Starts a pass soon (passes never overlap; one asked for meanwhile runs after). */
export function kick(delayMs = 2000): void {
  if (!driveAccount()) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void run();
  }, delayMs);
}

async function run() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await pass().catch(() => {
        setStatus({ ...status, running: false, error: "drive_refused" });
      });
    } while (again);
  } finally {
    running = false;
  }
}

/** "Copy now". */
export function uploadNow(): void {
  setStatus({ ...status, error: null });
  kick(0);
}

let startedDrive = false;
let lastAccount: string | null = null;

/** At app start: the account signed in last, then a pass; again after each sign-in. */
export function startDrive(): void {
  if (startedDrive) return;
  startedDrive = true;
  onAuthChange(() => {
    const now = driveAccount();
    if (now === lastAccount) return;
    lastAccount = now;
    folders.clear();
    setStatus({ running: false, done: 0, total: 0, error: null, finished: false });
    notifyLocalChange(); // what plays without the laptop depends on the account
    if (now) kick(1000);
  });
  startDriveAuth().catch(() => {});
}

setExtraPlayable((id) => driveIndexes(id));
setAfterDownload(() => kick());

// Whether the player has a chapter open from its MP3 on the phone (player.ts sets this).
let playingHere: (id: string, index: number) => boolean = () => false;

export function setPlayingHere(fn: (id: string, index: number) => boolean): void {
  playingHere = fn;
}

function playing(id: string, index: number): boolean {
  try {
    return playingHere(id, index);
  } catch {
    return true; // unknown: kept
  }
}

// --- freeing space ------------------------------------------------------------------

export type FreeResult = { freed: number; kept: number; error: string | null };

/** Deletes a chapter's MP3 if (and only if) mayFree() holds; true when it did. */
async function freeChapter(id: string, index: number, email: string): Promise<boolean> {
  const { audio, lines } = chapterFiles(id, index);
  // The player and the downloads mark themselves synchronously; freeChapterFlow checks
  // them, with the account, right before the delete with no await between.
  const freed = await freeChapterFlow(
    {
      audioExists: () => audio.exists,
      linesSignature: () => linesSignature(lines),
      records: () => readRecords(id),
      sum: () => sumOf(audio),
      remote: getFile,
      forget: (record) => forget(id, index, email, record),
      account: driveAccount,
      downloading: () => downloadingBook() === id,
      playing: () => playing(id, index),
      deleteAudio: () => audio.delete(),
    },
    id,
    index,
    email,
  );
  if (freed) signatures.delete(`${id}/${index}`);
  return freed;
}

/**
 * Drive no longer has a recorded copy (deleted or trashed there): the record goes, so the
 * chapter is copied again while its MP3 is here (and, freed, no longer counts as playable).
 * Only while that account is still the one signed in: Drive answers another account's
 * request for the file as missing too.
 */
async function forget(id: string, index: number, email: string, gone: ChapterRecord): Promise<void> {
  if (driveAccount() !== email) return;
  await updateRecords(id, (all) =>
    recordsFor(all, email)[String(index)]?.audioId === gone.audioId ? withoutRecord(all, email, index) : all,
  ).catch(() => {});
  notifyLocalChange();
  kick();
}

/**
 * Frees the space of the books' audio copied to Drive. Chapters not safely there keep
 * their MP3 and are counted in `kept`.
 */
export async function freeUp(ids: string[]): Promise<FreeResult> {
  const email = driveAccount();
  if (!email) return { freed: 0, kept: 0, error: "drive_signed_out" };
  let freed = 0;
  let kept = 0;
  let error: string | null = null;
  books: for (const id of ids) {
    if (!BOOK_ID_RE.test(id)) continue;
    const have = [...localIndexes(id)].sort((a, b) => a - b);
    for (const [n, index] of have.entries()) {
      try {
        if (await exclusive(() => freeChapter(id, index, email))) freed++;
        else kept++;
      } catch (err) {
        kept++;
        error ??= codeOf(err);
        // Offline, signed out and the like fail every chapter alike: stop asking.
        if (STOPS_PASS.has(codeOf(err))) {
          kept += have.length - n - 1;
          for (const rest of ids.slice(ids.indexOf(id) + 1))
            if (BOOK_ID_RE.test(rest)) kept += localIndexes(rest).size;
          break books;
        }
      }
    }
  }
  if (freed > 0) notifyLocalChange();
  return { freed, kept, error };
}

// --- fetching back --------------------------------------------------------------------

const fetching = new Map<string, Promise<{ uri: string; lines: Lines }>>(); // "<id>/<i>"

/**
 * Brings a freed chapter's MP3 back from Drive and returns it as a downloaded chapter.
 * Throws HttpError(0, "drive_…") saying why it could not; never leaves a partial MP3.
 */
export function fetchFromDrive(id: string, index: number): Promise<{ uri: string; lines: Lines }> {
  const key = `${id}/${index}`;
  const known = fetching.get(key);
  if (known) return known;
  // Not behind the upload lock: an upload never touches a chapter without its MP3, and
  // freeing needs the MP3 there. Playing should not wait for a long upload.
  const run = fetchChapter(id, index).finally(() => fetching.delete(key));
  fetching.set(key, run);
  return run;
}

async function fetchChapter(id: string, index: number): Promise<{ uri: string; lines: Lines }> {
  const email = driveAccount();
  if (!email) throw driveError("drive_signed_out");
  const here = await localChapter(id, index);
  if (here) return here;
  const { audio, lines } = chapterFiles(id, index);
  const data = await readJson<Lines>(lines);
  const record = recordsFor(readRecords(id), email)[String(index)];
  if (!validLines(data) || !record || record.signature !== data.signature) throw driveError("drive_missing");
  // Into the cache first: the chapter's place holds a whole, checked MP3 or nothing.
  const part = new File(Paths.cache, `drive-${id}-${index}.mp3.part`);
  let moved = false; // move() points `part` at the destination: never delete it after that
  try {
    if (part.exists) part.delete();
    const url = mediaUrl(record.audioId);
    const get = (token: string) =>
      Legacy.downloadAsync(url, part.uri, { headers: { Authorization: `Bearer ${token}` }, md5: true }).catch(() => {
        throw driveError("drive_offline");
      });
    const res = await withToken(get);
    if (res.status === 404) {
      // The record is the only way back to this audio: it goes only when Drive, asked
      // again for the file itself by the same account, says it is gone.
      if (driveAccount() === email && (await getFile(record.audioId)) === null) await forget(id, index, email, record);
      throw driveError("drive_missing");
    }
    if (res.status !== 200) throw driveError(statusErrorCode(res.status));
    const got: Sum = { md5: (res.md5 ?? (await part.digest("MD5"))).toLowerCase(), size: part.size };
    const now = await readJson<Lines>(lines);
    if (!acceptFetched(record, got, validLines(now) ? now.signature : null)) throw driveError("drive_check");
    if (!audio.exists) {
      await part.move(audio);
      moved = true;
    }
  } finally {
    if (!moved && part.exists) part.delete();
  }
  notifyLocalChange();
  const back = await localChapter(id, index);
  if (!back) throw driveError("drive_check");
  return back;
}

/** Whether a chapter can be fetched back from the signed-in account's Drive. */
export function onDrive(id: string, index: number): boolean {
  try {
    return driveIndexes(id).has(index);
  } catch {
    return false;
  }
}

let ahead = false;

/**
 * Fetching ahead without the laptop: the chapters "Download ahead" asks for that are
 * freed to Drive come back from there, one at a time, quietly.
 */
export async function fetchAheadFromDrive(book: { id: string; chapters: Chapter[] }, current: number): Promise<void> {
  if (ahead || !driveAccount()) return;
  const n = await getAutoDownload();
  if (!n) return;
  const freed = driveIndexes(book.id);
  const todo = autoTargets(book.chapters, current, localIndexes(book.id), n).filter((c) => freed.has(c.index));
  if (todo.length === 0) return;
  ahead = true;
  try {
    for (const c of todo) {
      try {
        await fetchFromDrive(book.id, c.index);
      } catch (err) {
        if (STOPS_PASS.has(codeOf(err))) break; // the next would fail alike
      }
    }
  } finally {
    ahead = false;
  }
}
