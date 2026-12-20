// A book's bookmarks: kept on the phone in <book folder>/bookmarks.json (so they work
// without the laptop) and exchanged with the laptop when it can be reached, which is how
// another device or the web UI gets them. The laptop keeps, per paragraph, the change
// made last (see merge_bookmarks in library.py). The rules are in reader.ts.
import { File } from "expo-file-system";
import { useEffect, useState } from "react";

import { api } from "./api";
import { bookDir, readJson, writeJson } from "./downloads";
import {
  bookmarkRemoved,
  bookmarksAfterExchange,
  bookmarkSet,
  bookmarksToggled,
  bookmarksToSend,
  SYNC_DELAY_MS,
  validBookmarks,
  validServerBookmarks,
  type Bookmark,
  type ParagraphRange,
  type ParagraphRef,
} from "./reader";

const SYNC_TIMEOUT_MS = 8000;

const cache = new Map<string, Bookmark[]>(); // the device's lists, removed entries included
const listeners = new Set<() => void>();
const syncing = new Map<string, Promise<void>>();
const writes = new Map<string, Promise<void>>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

const file = (id: string) => new File(bookDir(id), "bookmarks.json"); // bookDir() checks the id

/** The device's whole list, loaded once per run of the app. */
async function load(id: string): Promise<Bookmark[]> {
  if (!cache.has(id)) {
    const stored = await readJson<{ bookmarks?: unknown }>(file(id));
    if (!cache.has(id)) cache.set(id, validBookmarks(stored?.bookmarks));
  }
  return cache.get(id) ?? [];
}

function put(id: string, list: Bookmark[]): Promise<void> {
  cache.set(id, list);
  listeners.forEach((l) => l());
  // One write at a time per book, each storing what is current when it runs: a slow
  // earlier write can never land on top of a later one.
  const write = (writes.get(id) ?? Promise.resolve())
    .catch(() => {})
    .then(() => {
      bookDir(id).create({ intermediates: true, idempotent: true });
      return writeJson(file(id), { version: 1, bookmarks: cache.get(id) ?? [] });
    });
  writes.set(id, write);
  return write;
}

async function change(id: string, edit: (list: Bookmark[]) => Bookmark[]): Promise<void> {
  await load(id); // loads the stored list; below, nothing can come between
  const list = cache.get(id) ?? [];
  const next = edit(list);
  if (next !== list) await put(id, next);
}

// The lists shown, per device list: the same array for as long as nothing changed.
const shown = new WeakMap<Bookmark[], Bookmark[]>();
const NONE: Bookmark[] = [];

function live(id: string): Bookmark[] {
  const list = cache.get(id);
  if (!list) return NONE;
  let set = shown.get(list);
  if (!set) {
    set = list.filter((b) => !b.deleted);
    shown.set(list, set);
  }
  return set;
}

/** The book's bookmarks that are set, in the order of (chapter, paragraph). */
export async function getBookmarks(id: string): Promise<Bookmark[]> {
  await load(id);
  return live(id);
}

/** Sets a bookmark at a paragraph (nothing happens if it has one). */
export function setBookmark(id: string, spot: ParagraphRef, now: number = Date.now()): Promise<void> {
  return change(id, (list) => bookmarkSet(list, spot, now));
}

/** Removes the bookmark at a paragraph (nothing happens if it has none). */
export function removeBookmark(id: string, spot: ParagraphRef, now: number = Date.now()): Promise<void> {
  return change(id, (list) => bookmarkRemoved(list, spot, now));
}

/**
 * The reader's bookmark control: when a paragraph on screen (`view`) has a bookmark, all
 * the bookmarks on screen are removed; otherwise one is set at `place`.
 */
export function toggleBookmarks(
  id: string,
  view: ParagraphRange | null,
  place: ParagraphRef,
  now: number = Date.now(),
): Promise<void> {
  return change(id, (list) => bookmarksToggled(list, view, place, now));
}

/** One request to the laptop: what it has not seen yet (at most 100 entries), or a plain GET. */
async function exchange(id: string): Promise<void> {
  const sent = bookmarksToSend(await load(id));
  const path = `/api/books/${id}/bookmarks`;
  const answer =
    sent.length > 0
      ? await api(path, { method: "POST", timeoutMs: SYNC_TIMEOUT_MS, body: { bookmarks: sent } })
      : await api(path, { timeoutMs: SYNC_TIMEOUT_MS });
  const server = validServerBookmarks(answer);
  if (!server) throw new Error("bad bookmarks"); // as a failed request: nothing changes
  // What was set or removed while the request was under way stays, to go next.
  const current = cache.get(id) ?? [];
  const next = bookmarksAfterExchange(sent, current, server);
  if (next !== current) await put(id, next);
}

/** Exchanges in rounds until the laptop has everything, changes made meanwhile included. */
async function drain(id: string): Promise<void> {
  do await exchange(id);
  while (bookmarksToSend(cache.get(id) ?? []).length > 0);
}

/**
 * Sends the bookmarks set or removed on this phone that the laptop has not seen, and
 * takes the laptop's list. One exchange at a time per book: a call during one waits for
 * it. Throws when the laptop cannot be reached or refuses; nothing changes then, and
 * what was not sent goes next time.
 */
export function syncBookmarks(id: string): Promise<void> {
  let running = syncing.get(id);
  if (!running) {
    running = drain(id).finally(() => syncing.delete(id));
    syncing.set(id, running);
  }
  return running;
}

/**
 * The exchange a change is followed by: about 2 s after the last call, so that several
 * changes go together. Says nothing when the laptop cannot be reached.
 */
export function syncBookmarksSoon(id: string, delayMs: number = SYNC_DELAY_MS): void {
  const waiting = timers.get(id);
  if (waiting) clearTimeout(waiting);
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      syncBookmarks(id).catch(() => {});
    }, delayMs),
  );
}

/**
 * The book's bookmarks that are set, in the order of (chapter, paragraph), kept current
 * while the screen is shown. Empty until the stored list has been read.
 */
export function useBookmarks(id: string): Bookmark[] {
  const [list, setList] = useState<Bookmark[]>(() => live(id));
  useEffect(() => {
    let alive = true;
    setList(live(id)); // never another book's while this one loads
    const read = () => load(id).then(() => alive && setList(live(id)), () => {});
    read();
    listeners.add(read);
    return () => {
      alive = false;
      listeners.delete(read);
    };
  }, [id]);
  return list;
}
