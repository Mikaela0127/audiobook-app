// Where the user is in each book: one position per book, kept on the phone (so it works
// without the laptop) and exchanged with the laptop when it can be reached. The laptop
// keeps the newest one it was sent (see set_position in library.py), which is how a
// second device or the web UI picks up where this phone stopped.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";

import { api, HttpError } from "./api";
import { BOOK_ID_RE } from "./format";
import {
  migrateChapterTimes,
  moved,
  reconcile,
  validLocalPosition,
  validPosition,
  type LocalPosition,
  type Place,
} from "./offline";

const key = (id: string) => `bookpos:${id}`;
const MIGRATED_KEY = "bookposMigrated";
const SYNC_TIMEOUT_MS = 8000;

const MIGRATED_AT = 1; // the oldest possible time: a migrated position never beats a real one

const cache = new Map<string, LocalPosition | null>();
const listeners = new Set<() => void>();
const syncing = new Map<string, Promise<void>>();
const writes = new Map<string, Promise<void>>();

function check(id: string) {
  if (!BOOK_ID_RE.test(id)) throw new Error("bad book id");
}

export async function getPosition(id: string): Promise<LocalPosition | null> {
  check(id);
  if (!cache.has(id)) {
    let stored: LocalPosition | null = null;
    try {
      stored = validLocalPosition(JSON.parse((await AsyncStorage.getItem(key(id))) || "null"));
    } catch {
      stored = null;
    }
    if (!cache.has(id)) cache.set(id, stored); // unless a move landed while reading
  }
  return cache.get(id) ?? null;
}

/** The position as this phone holds it now, if it has been read already (else undefined). */
export function heldPosition(id: string): LocalPosition | null | undefined {
  return cache.get(id);
}

function put(id: string, pos: LocalPosition): Promise<void> {
  cache.set(id, pos);
  listeners.forEach((l) => l());
  // One write at a time per book, each storing what is current when it runs: a slow
  // earlier write can never land on top of a later one.
  const write = (writes.get(id) ?? Promise.resolve())
    .catch(() => {})
    .then(() => AsyncStorage.setItem(key(id), JSON.stringify(cache.get(id))));
  writes.set(id, write);
  return write;
}

/**
 * The user is at this place now (listening or reading). Returns the position as kept, or
 * null when `approve` turned it down. `approve` sees the position there now and the one
 * that would replace it, with nothing in between them and the write.
 */
export async function setPosition(
  id: string,
  place: Place,
  at: number = Date.now(),
  approve?: (current: LocalPosition | null, next: LocalPosition) => boolean,
): Promise<LocalPosition | null> {
  await getPosition(id); // loads the stored one; below, nothing can come between
  const current = cache.get(id) ?? null;
  const next = moved(current, place, at);
  if (approve && !approve(current, next)) return null;
  await put(id, next);
  return next;
}

/** One request to the laptop; returns the position the phone held when it went out. */
async function exchange(id: string): Promise<LocalPosition | null> {
  const sent = await getPosition(id);
  const path = `/api/books/${id}/position`;
  let answer: { position?: unknown } | null;
  try {
    answer =
      sent && !sent.synced
        ? await api(path, {
            method: "POST",
            timeoutMs: SYNC_TIMEOUT_MS,
            body: {
              chapter: sent.chapter,
              paragraph: sent.paragraph,
              offset: sent.offset,
              seconds: sent.seconds,
              updated: sent.updated,
            },
          })
        : await api(path, { timeoutMs: SYNC_TIMEOUT_MS });
  } catch (err) {
    // The laptop refuses this position (the book was split anew and has no such chapter):
    // stop sending it, and take the laptop's on the next exchange.
    if (err instanceof HttpError && (err.status === 400 || err.status === 422) && sent && !sent.synced) {
      if (cache.get(id) === sent) await put(id, { ...sent, synced: true });
      return sent;
    }
    throw err;
  }
  const current = cache.get(id) ?? null;
  const next = reconcile(sent, current, validPosition(answer?.position));
  if (next && next !== current) await put(id, next);
  return sent;
}

/** Exchanges until no move made during a request is left unsent. */
async function drain(id: string): Promise<void> {
  for (;;) {
    const sent = await exchange(id);
    const after = cache.get(id);
    // Done when the laptop has it, or when nothing new came in (it could not be settled
    // this time: asking again at once would only repeat the same request).
    if (!after || after.synced || after === sent) return;
  }
}

/**
 * Sends this phone's position if the laptop has not seen it, else asks for the laptop's.
 * Throws when the laptop cannot be reached; the position stays unsynced for next time.
 */
export function syncPosition(id: string): Promise<void> {
  check(id);
  let running = syncing.get(id);
  if (!running) {
    running = drain(id).finally(() => syncing.delete(id));
    syncing.set(id, running);
  }
  return running;
}

/** The book's position, kept current while the screen is shown. */
export function usePosition(id: string): LocalPosition | null {
  const [pos, setPos] = useState<LocalPosition | null>(cache.get(id) ?? null);
  useEffect(() => {
    let live = true;
    setPos(cache.get(id) ?? null); // never another book's while this one loads
    const read = () => getPosition(id).then((p) => live && setPos(p), () => {});
    read();
    listeners.add(read);
    return () => {
      live = false;
      listeners.delete(read);
    };
  }, [id]);
  return pos;
}

/**
 * Once, after updating from a version that kept a time per chapter: turns those into
 * one position per book and removes the old keys.
 */
export async function migratePositions(): Promise<void> {
  if (await AsyncStorage.getItem(MIGRATED_KEY)) return;
  const old = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith("pos:"));
  if (old.length > 0) {
    let last: { id: string; index: number } | null = null;
    try {
      const v = JSON.parse((await AsyncStorage.getItem("last")) || "null");
      if (v && typeof v.id === "string" && Number.isInteger(v.index)) last = v;
    } catch {
      last = null;
    }
    const places = migrateChapterTimes([...(await AsyncStorage.multiGet(old))], last);
    for (const [id, place] of Object.entries(places))
      if (!(await getPosition(id))) await setPosition(id, place, MIGRATED_AT);
  }
  await AsyncStorage.setItem(MIGRATED_KEY, "1");
  if (old.length > 0) await AsyncStorage.multiRemove(old);
}
