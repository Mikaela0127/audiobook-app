// Books kept on the phone for use without the laptop.
//   <documents>/books/library.json              the book list (store.ts)
//   <documents>/books/<book id>/book.json       the book as the laptop last sent it
//   <documents>/books/<book id>/text.json       its whole text; text.meta.json: the version
//   <documents>/books/<book id>/cast.json       its cast (store.ts)
//   <documents>/books/<book id>/ch-<i>.mp3      a chapter's audio
//   <documents>/books/<book id>/ch-<i>.json     its lines (runs, names); written after the
//                                               MP3, so a .json always matches its .mp3
// With an add-on (cloud.tsx), a chapter kept only in the cloud has its .json here alone.
// App-private storage: other apps cannot read it, and Android backup is off (app.json).
// On iOS the folder is left out of iCloud and Finder backups (backup.ts).
import { Directory, File, Paths } from "expo-file-system";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";

import AsyncStorage from "@react-native-async-storage/async-storage";

import { api, rawFetch } from "./api";
import { whileAwake, type Keeper } from "./awake";
import { BOOK_ID_RE, playable, SIGNATURE_RE } from "./format";
import { autoTargets, parseAuto } from "./offline";
import { BOOKS_FOLDER } from "./privateFolders";
import type { Book, Chapter, Lines } from "./types";

/** What every stored book.json has; one written since 0.2 is the whole Book. */
export type BookSnapshot = { id: string; title: string; chapters: Chapter[] };

export function root(): Directory {
  return new Directory(Paths.document, BOOKS_FOLDER);
}

export function bookDir(id: string): Directory {
  if (!BOOK_ID_RE.test(id)) throw new Error("bad book id");
  return new Directory(root(), id);
}

/** Chapter numbers come from the server: only plain non-negative integers make paths. */
function checkIndex(index: number) {
  if (!Number.isInteger(index) || index < 0 || index > 999_999) throw new Error("bad chapter index");
}

const mp3 = (id: string, index: number) => (checkIndex(index), new File(bookDir(id), `ch-${index}.mp3`));
const linesFile = (id: string, index: number) => (checkIndex(index), new File(bookDir(id), `ch-${index}.json`));

/** A chapter's audio and lines files on the phone (they may not exist). */
export function chapterFiles(id: string, index: number): { audio: File; lines: File } {
  return { audio: mp3(id, index), lines: linesFile(id, index) };
}

export async function readJson<T>(file: File): Promise<T | null> {
  try {
    return file.exists ? (JSON.parse(await file.text()) as T) : null;
  } catch {
    return null;
  }
}

const writing = new Map<string, Promise<void>>(); // file uri -> its last write

/** Writes JSON through a .part file. Writes to the same file run one after another, so
 *  two of them never share the .part file. */
export function writeJson(file: File, data: unknown): Promise<void> {
  const key = file.uri;
  const run = (writing.get(key) ?? Promise.resolve())
    .catch(() => {}) // an earlier write's failure belongs to its own caller
    .then(async () => {
      const tmp = new File(file.parentDirectory, file.name + ".part");
      await tmp.write(typeof data === "string" ? data : JSON.stringify(data));
      await tmp.move(file, { overwrite: true });
    });
  writing.set(key, run);
  run
    .finally(() => {
      if (writing.get(key) === run) writing.delete(key);
    })
    .catch(() => {});
  return run;
}

export function validLines(data: Lines | null): data is Lines {
  return Boolean(data && Array.isArray(data.runs) && SIGNATURE_RE.test(String(data.signature)));
}

/** The downloaded audio and lines of a chapter, or null. */
export async function localChapter(id: string, index: number): Promise<{ uri: string; lines: Lines } | null> {
  const audio = mp3(id, index);
  const lines = await readJson<Lines>(linesFile(id, index));
  if (!audio.exists || !validLines(lines)) return null;
  return { uri: audio.uri, lines };
}

export async function localBook(id: string): Promise<BookSnapshot | null> {
  const snap = await readJson<BookSnapshot>(new File(bookDir(id), "book.json"));
  return snap && snap.id === id && Array.isArray(snap.chapters) ? snap : null;
}

/** The stored book when it is a whole Book (with its cast-detection and render state). */
export async function localFullBook(id: string): Promise<Book | null> {
  const book = (await localBook(id)) as Book | null;
  return book && book.attribution && book.render ? book : null;
}

/** Chapter indexes with audio on the phone. */
export function localIndexes(id: string): Set<number> {
  const out = new Set<number>();
  const dir = bookDir(id);
  if (!dir.exists) return out;
  for (const item of dir.list()) {
    const m = /^ch-(\d+)\.json$/.exec(item.name);
    if (m && item instanceof File && mp3(id, Number(m[1])).exists) out.add(Number(m[1]));
  }
  return out;
}

// Chapters that can be played here besides those on the phone: the ones kept
// only in the cloud (an add-on sets this).
let extraPlayable: (id: string) => Set<number> = () => new Set();

export function setExtraPlayable(fn: (id: string) => Set<number>): void {
  extraPlayable = fn;
}

/** Chapters that play without the laptop: on the phone, or fetched back from the cloud. */
export function playableIndexes(id: string): Set<number> {
  const out = localIndexes(id);
  try {
    for (const i of extraPlayable(id)) out.add(i);
  } catch {
    // the add-on's records cannot be read: the phone's chapters only
  }
  return out;
}

/** Every book with data on the phone, with how many chapters have audio here. */
export async function localBooks(): Promise<{ book: BookSnapshot; chapters: number; bytes: number }[]> {
  const dir = root();
  if (!dir.exists) return [];
  const out = [];
  for (const item of dir.list()) {
    if (!(item instanceof Directory) || !BOOK_ID_RE.test(item.name)) continue;
    const book = await localBook(item.name);
    if (!book) continue;
    let size = 0; // of the audio and its lines: what "remove" frees
    for (const f of item.list()) if (f instanceof File && f.name.startsWith("ch-")) size += f.size ?? 0;
    out.push({ book, chapters: localIndexes(item.name).size, bytes: size });
  }
  return out;
}

const lastSaved = new Map<string, string>(); // book id -> the JSON written last

/** Keeps the book as the laptop sent it (skipped when nothing changed since the last save).
 *  `removals`: removalCount(book.id) read before the book was asked for (see keptBookDir). */
export async function saveBook(book: Book, removals = removalCount(book.id)): Promise<void> {
  const json = JSON.stringify(book);
  if (lastSaved.get(book.id) === json) return;
  const dir = keptBookDir(book.id, removals);
  if (!dir) return;
  await writeJson(new File(dir, "book.json"), json);
  lastSaved.set(book.id, json);
}

/** A book.json for a download when the book has none yet (title and chapters only). */
async function ensureSnapshot(book: BookSnapshot): Promise<void> {
  const dir = bookDir(book.id);
  dir.create({ intermediates: true, idempotent: true });
  const file = new File(dir, "book.json");
  if (!file.exists) await writeJson(file, { id: book.id, title: book.title, chapters: book.chapters });
}

/** Removes a book's downloaded audio. Its text, cast and chapter list stay (they are small). */
export function removeAudio(id: string): void {
  if (progress?.running && progress.bookId === id) cancelDownload();
  const dir = bookDir(id);
  if (dir.exists)
    for (const item of dir.list())
      if (item instanceof File && /^ch-\d+\.(mp3|json|mp3\.part|json\.part)$/.test(item.name)) item.delete();
  notify();
}

/**
 * Removes everything the phone keeps of a book: its audio, text, cast, stored copy and
 * cover (the book was deleted on the laptop; restored, it is fetched again). The reading
 * place stays, so a restored book opens where it was left.
 */
export function removeBook(id: string): void {
  if (progress?.running && progress.bookId === id) cancelDownload();
  lastSaved.delete(id); // or a restored book's copy would be taken as saved already
  removals.set(id, removalCount(id) + 1);
  const dir = bookDir(id);
  if (dir.exists) dir.delete();
  notify();
}

const removals = new Map<string, number>(); // book id -> times removeBook ran for it

/** How often the book was removed from the phone: one that writes into a book's folder
 *  after awaiting something (covers.ts, store.ts) compares it, so it never recreates the
 *  folder. */
export function removalCount(id: string): number {
  return removals.get(id) ?? 0;
}

/**
 * The book's folder, created, for a write that awaited the laptop after reading `removals`
 * (removalCount); null, creating nothing, when the book was removed from the phone
 * meanwhile: the folder would come back holding a deleted book's text or cast. No await
 * between the check and the create; a removal later deletes the folder with what is in
 * it, and writeJson never creates it again.
 */
export function keptBookDir(id: string, removals: number): Directory | null {
  if (removalCount(id) !== removals) return null;
  const dir = bookDir(id);
  dir.create({ intermediates: true, idempotent: true });
  return dir;
}

// --- downloading ---------------------------------------------------------------------

export type Progress = { bookId: string; done: number; total: number; error: string | null; running: boolean };

let progress: Progress | null = null;
let cancelled = false;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((l) => l());
}

/** Tells the lists that what is on the phone changed (a chapter freed or fetched back). */
export function notifyLocalChange(): void {
  notify();
}

/** The book whose chapters are being downloaded from the laptop now, or null. */
export function downloadingBook(): string | null {
  return progress?.running ? progress.bookId : null;
}

// Called after each chapter that arrived from the laptop (an add-on copies it).
let afterChapter: () => void = () => {};

export function setAfterDownload(fn: () => void): void {
  afterChapter = fn;
}

function setProgress(p: Progress | null) {
  progress = p;
  notify();
}

export function useDownloads(): Progress | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => progress,
  );
}

/** Subscribe to any change in what is on the phone (for lists that show it). */
export function onLocalChange(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

async function fetchLines(id: string, index: number): Promise<Lines> {
  if (!BOOK_ID_RE.test(id)) throw new Error("bad book id");
  checkIndex(index);
  const lines = await api<Lines>(`/api/books/${id}/chapters/${index}/lines`);
  if (!validLines(lines)) throw new Error("bad lines");
  return lines;
}

/**
 * Downloads one chapter: audio to a temporary name, then into place, then its lines. The
 * old lines go first, so an interrupted update leaves the chapter missing, never an
 * audio file paired with lines for another version.
 */
async function downloadChapter(id: string, index: number): Promise<void> {
  checkIndex(index);
  const tmp = new File(bookDir(id), `ch-${index}.mp3.part`);
  let moved = false; // move() points tmp at the destination: never delete it after that
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const lines = await fetchLines(id, index);
      const { data } = await rawFetch(`/api/books/${id}/chapters/${index}/audio?v=${lines.signature}`, {
        read: "bytes",
      });
      // A re-render may have landed between the two requests: then the audio is newer
      // than the lines we hold, so fetch both again.
      const after = await fetchLines(id, index);
      if (after.signature !== lines.signature) continue;
      if (cancelled) return; // the book may have been removed meanwhile
      if (tmp.exists) tmp.delete();
      await tmp.write(data);
      const old = linesFile(id, index);
      if (old.exists) old.delete();
      await tmp.move(mp3(id, index), { overwrite: true });
      moved = true;
      if (!cancelled) await writeJson(linesFile(id, index), after);
      if (cancelled) {
        // Removed while this chapter was being put in place: leave nothing of it behind.
        for (const file of [mp3(id, index), linesFile(id, index)]) if (file.exists) file.delete();
      }
      return;
    }
    throw new Error("the chapter kept changing; try again later");
  } finally {
    if (!moved && tmp.exists) tmp.delete();
  }
}

/** Chapters with audio on the laptop that are not on the phone. */
export function missing(book: BookSnapshot): Chapter[] {
  const have = localIndexes(book.id);
  return book.chapters.filter((c) => playable(c) && !have.has(c.index));
}

/** Downloaded chapters whose audio changed on the laptop (a flagged line, a new voice). */
export async function changed(book: BookSnapshot): Promise<Chapter[]> {
  const out = [];
  for (const c of book.chapters) {
    if (!playable(c)) continue;
    const local = await readJson<Lines>(linesFile(book.id, c.index));
    if (!validLines(local)) continue;
    // Seconds differ whenever the audio does in practice; a full check would cost one
    // request per chapter.
    if (Math.abs((local.seconds ?? 0) - (c.audio_seconds ?? 0)) > 0.05) out.push(c);
  }
  return out;
}

let holds = 0; // each download keeps the screen on under a name of its own, so one ending never ends another's

/**
 * iOS suspends the app soon after the screen locks, and a download stops with it: the
 * screen stays on while `task`, a download the user asked for, runs. Android as before.
 */
export function downloadAwake<T>(task: () => Promise<T>): Promise<T> {
  const tag = `download-${++holds}`;
  const keeper: Keeper = { on: () => activateKeepAwakeAsync(tag), off: () => deactivateKeepAwake(tag) };
  return whileAwake(Platform.OS === "ios" ? keeper : null, task);
}

/** `quiet`: started by the app, not the user, so a failure is not reported (nor the screen kept on). */
export async function download(book: BookSnapshot, chapters: Chapter[], opts: { quiet?: boolean } = {}): Promise<void> {
  if (progress?.running) return;
  if (opts.quiet) await fetchChapters(book, chapters, true);
  else await downloadAwake(() => fetchChapters(book, chapters, false));
}

async function fetchChapters(book: BookSnapshot, chapters: Chapter[], quiet: boolean): Promise<void> {
  cancelled = false;
  let done = 0;
  setProgress({ bookId: book.id, done, total: chapters.length, error: null, running: true });
  try {
    await ensureSnapshot(book);
    for (const c of chapters) {
      if (cancelled) break;
      await downloadChapter(book.id, c.index);
      done++;
      try {
        afterChapter();
      } catch {
        // the cloud copy is not the download's concern
      }
      setProgress({ bookId: book.id, done, total: chapters.length, error: null, running: true });
    }
    setProgress({ bookId: book.id, done, total: chapters.length, error: null, running: false });
  } catch (err: any) {
    setProgress({
      bookId: book.id,
      done,
      total: chapters.length,
      error: cancelled || quiet ? null : (err?.code ?? err?.message ?? "error"),
      running: false,
    });
  }
}

// --- fetching ahead --------------------------------------------------------------------

const AUTO_KEY = "autoDownload";

/** How many chapters after the current one are fetched while listening (0: none). */
export async function getAutoDownload(): Promise<number> {
  return parseAuto(await AsyncStorage.getItem(AUTO_KEY).catch(() => null));
}

export async function setAutoDownload(n: number): Promise<void> {
  await AsyncStorage.setItem(AUTO_KEY, String(parseAuto(String(n))));
}

/**
 * Fetches the chapter being heard and the next few with audio, if the setting asks for
 * it and no other download is running. Only called when the laptop was just reached.
 */
export async function autoDownload(book: BookSnapshot, current: number): Promise<void> {
  const ahead = await getAutoDownload();
  if (!ahead || progress?.running) return;
  const todo = autoTargets(book.chapters, current, localIndexes(book.id), ahead);
  if (todo.length > 0) await download(book, todo, { quiet: true });
}

export function cancelDownload(): void {
  cancelled = true;
}

/**
 * Cancels the download of a book, if one is running, and waits (up to `timeoutMs`) until
 * the chapter it is fetching has arrived. Before the book is deleted: the laptop keeps a
 * file open while sending it, and Windows refuses to move a folder with a file open.
 */
export function stopDownloading(id: string, timeoutMs = 30_000): Promise<void> {
  if (!(progress?.running && progress.bookId === id)) return Promise.resolve();
  cancelDownload();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      listeners.delete(check);
      resolve();
    };
    const check = () => {
      if (!(progress?.running && progress.bookId === id)) finish();
    };
    listeners.add(check);
    timer = setTimeout(finish, timeoutMs);
  });
}
