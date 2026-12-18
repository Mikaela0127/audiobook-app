// Chapters kept on the phone for listening without the laptop.
//   <documents>/books/<book id>/book.json      a snapshot of the book (title, chapters)
//   <documents>/books/<book id>/ch-<i>.mp3      the chapter audio
//   <documents>/books/<book id>/ch-<i>.json     its lines (runs, names); written after the
//                                               MP3, so a .json always matches its .mp3
// App-private storage: other apps cannot read it, and Android backup is off (app.json).
import { Directory, File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";

import { api, rawFetch } from "./api";
import { BOOK_ID_RE, playable, SIGNATURE_RE } from "./format";
import type { Book, Chapter, Lines } from "./types";

export type BookSnapshot = { id: string; title: string; chapters: Chapter[] };

function root(): Directory {
  return new Directory(Paths.document, "books");
}

function bookDir(id: string): Directory {
  if (!BOOK_ID_RE.test(id)) throw new Error("bad book id");
  return new Directory(root(), id);
}

/** Chapter numbers come from the server: only plain non-negative integers make paths. */
function checkIndex(index: number) {
  if (!Number.isInteger(index) || index < 0 || index > 999_999) throw new Error("bad chapter index");
}

const mp3 = (id: string, index: number) => (checkIndex(index), new File(bookDir(id), `ch-${index}.mp3`));
const linesFile = (id: string, index: number) => (checkIndex(index), new File(bookDir(id), `ch-${index}.json`));

async function readJson<T>(file: File): Promise<T | null> {
  try {
    return file.exists ? (JSON.parse(await file.text()) as T) : null;
  } catch {
    return null;
  }
}

async function writeJson(file: File, data: unknown): Promise<void> {
  const tmp = new File(file.parentDirectory, file.name + ".part");
  await tmp.write(JSON.stringify(data));
  await tmp.move(file, { overwrite: true });
}

function validLines(data: Lines | null): data is Lines {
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

export async function localBooks(): Promise<{ book: BookSnapshot; chapters: number; bytes: number }[]> {
  const dir = root();
  if (!dir.exists) return [];
  const out = [];
  for (const item of dir.list()) {
    if (!(item instanceof Directory) || !BOOK_ID_RE.test(item.name)) continue;
    const book = await localBook(item.name);
    if (!book) continue;
    let size = 0;
    for (const f of item.list()) if (f instanceof File) size += f.size ?? 0;
    out.push({ book, chapters: localIndexes(item.name).size, bytes: size });
  }
  return out;
}

export async function saveSnapshot(book: Book): Promise<void> {
  const dir = bookDir(book.id);
  dir.create({ intermediates: true, idempotent: true });
  await writeJson(new File(dir, "book.json"), { id: book.id, title: book.title, chapters: book.chapters });
}

export function removeBook(id: string): void {
  if (progress?.running && progress.bookId === id) cancelDownload();
  const dir = bookDir(id);
  if (dir.exists) dir.delete();
  notify();
}

// --- downloading ---------------------------------------------------------------------

export type Progress = { bookId: string; done: number; total: number; error: string | null; running: boolean };

let progress: Progress | null = null;
let cancelled = false;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((l) => l());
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
      await writeJson(linesFile(id, index), after);
      return;
    }
    throw new Error("the chapter kept changing; try again later");
  } finally {
    if (!moved && tmp.exists) tmp.delete();
  }
}

/** Chapters with audio on the laptop that are not on the phone. */
export function missing(book: Book): Chapter[] {
  const have = localIndexes(book.id);
  return book.chapters.filter((c) => playable(c) && !have.has(c.index));
}

/** Downloaded chapters whose audio changed on the laptop (a flagged line, a new voice). */
export async function changed(book: Book): Promise<Chapter[]> {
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

export async function download(book: Book, chapters: Chapter[]): Promise<void> {
  if (progress?.running) return;
  cancelled = false;
  let done = 0;
  setProgress({ bookId: book.id, done, total: chapters.length, error: null, running: true });
  try {
    await saveSnapshot(book);
    for (const c of chapters) {
      if (cancelled) break;
      await downloadChapter(book.id, c.index);
      done++;
      setProgress({ bookId: book.id, done, total: chapters.length, error: null, running: true });
    }
    setProgress({ bookId: book.id, done, total: chapters.length, error: null, running: false });
  } catch (err: any) {
    setProgress({
      bookId: book.id,
      done,
      total: chapters.length,
      error: cancelled ? null : (err?.code ?? err?.message ?? "error"),
      running: false,
    });
  }
}

export function cancelDownload(): void {
  cancelled = true;
}
