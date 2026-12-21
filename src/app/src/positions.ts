// Where the user is in each book: two places per book (decision 3), the reading place
// (what the reader shows; the laptop renders ahead of it) and the listening place (where
// the voice is, to the second). While the reader follows the voice they are the same.
// Both are kept on the phone (so they work without the laptop) and exchanged with the
// laptop when it can be reached. The laptop keeps the newest write of each place (see
// set_places in library.py), which is how a second device picks up where this phone
// stopped. The rules are in offline.ts.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";

import { api, HttpError } from "./api";
import { BOOK_ID_RE } from "./format";
import {
  allSynced,
  migrateChapterTimes,
  movedPlaces,
  NO_PLACES,
  PLACE_NAMES,
  placesToSend,
  reconcilePlaces,
  refusedPlaces,
  storedPlaces,
  type LocalPosition,
  type Place,
  type PlaceName,
  type Places,
  type Which,
} from "./offline";

export type { PlaceName, Places, Which } from "./offline";

const key = (id: string) => `bookplaces:${id}`;
const oldKey = (id: string) => `bookpos:${id}`; // one place per book, before R2a
const MIGRATED_KEY = "bookposMigrated";
const SYNC_TIMEOUT_MS = 8000;

const MIGRATED_AT = 1; // the oldest possible time: a migrated position never beats a real one

const cache = new Map<string, Places>();
const listeners = new Set<() => void>();
const syncing = new Map<string, Promise<void>>();
const writes = new Map<string, Promise<void>>();

function check(id: string) {
  if (!BOOK_ID_RE.test(id)) throw new Error("bad book id");
}

/** Both places of a book, loaded from the phone once per run of the app. */
export async function getPlaces(id: string): Promise<Places> {
  check(id);
  if (!cache.has(id)) {
    let stored: Places = NO_PLACES;
    try {
      const raw = await AsyncStorage.getItem(key(id));
      const old = raw === null ? await AsyncStorage.getItem(oldKey(id)) : null;
      stored = storedPlaces(JSON.parse(raw || "null"), JSON.parse(old || "null"));
    } catch {
      stored = NO_PLACES;
    }
    if (!cache.has(id)) cache.set(id, stored); // unless a move landed while reading
  }
  return cache.get(id) ?? NO_PLACES;
}

/** One place of a book: the reading place unless asked for the listening one. */
export async function getPosition(id: string, which: PlaceName = "reading"): Promise<LocalPosition | null> {
  return (await getPlaces(id))[which];
}

/** A place as this phone holds it now, if it has been read already (else undefined). */
export function heldPosition(id: string, which: PlaceName): LocalPosition | null | undefined {
  const places = cache.get(id);
  return places ? places[which] : undefined;
}

function put(id: string, places: Places): Promise<void> {
  cache.set(id, places);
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
 * The user is at this place now. `which`: the place it sets, or a function that says so
 * at the moment of writing (the player: both places while the reader follows the voice,
 * judged then, so a reading move made just before is never written over). Returns the
 * position as kept (the listening one for "both"), or null when `approve` turned it
 * down. `approve` sees the place there now and the one that would replace it (for "both":
 * the listening place), with nothing in between them and the write.
 */
export async function setPosition(
  id: string,
  which: Which | (() => Which),
  place: Place,
  at: number = Date.now(),
  approve?: (current: LocalPosition | null, next: LocalPosition) => boolean,
): Promise<LocalPosition | null> {
  await getPlaces(id); // loads the stored places; below, nothing can come between
  const current = cache.get(id) ?? NO_PLACES;
  const now = typeof which === "function" ? which() : which;
  const next = movedPlaces(current, now, place, at);
  const judged: PlaceName = now === "both" ? "listening" : now;
  const kept = next[judged]!;
  if (approve && !approve(current[judged], kept)) return null;
  await put(id, next);
  return kept;
}

/**
 * One request to the laptop (about the places of `only`: both, unless they are being sent
 * one at a time); returns the places the phone held when it went out.
 */
async function exchange(id: string, only: readonly PlaceName[] = PLACE_NAMES): Promise<Places> {
  const sent = await getPlaces(id);
  const path = `/api/books/${id}/places`;
  const body = placesToSend(sent, only);
  let answer: unknown;
  try {
    answer = body
      ? await api(path, { method: "POST", timeoutMs: SYNC_TIMEOUT_MS, body })
      : await api(path, { timeoutMs: SYNC_TIMEOUT_MS });
  } catch (err) {
    // The laptop refuses these places (the book was split anew and has no such chapter):
    // stop sending them, and take the laptop's on the next exchange.
    if (err instanceof HttpError && (err.status === 400 || err.status === 422) && body) {
      const names = PLACE_NAMES.filter((name) => name in body);
      // It refuses the whole request when one place is bad: each is sent alone, so a good
      // place is not dropped with the bad one (and then replaced by the laptop's older copy).
      if (names.length > 1) {
        for (const name of names) await exchange(id, [name]);
        return sent;
      }
      const current = cache.get(id) ?? NO_PLACES;
      const next = refusedPlaces(sent, current, names);
      if (next !== current) await put(id, next);
      return sent;
    }
    throw err;
  }
  const current = cache.get(id) ?? NO_PLACES;
  const next = reconcilePlaces(sent, current, answer, only);
  if (next !== current) await put(id, next);
  return sent;
}

/** Exchanges until no move made during a request is left unsent. */
async function drain(id: string): Promise<void> {
  for (;;) {
    const sent = await exchange(id);
    const after = cache.get(id);
    // Done when the laptop has both, or when nothing new came in (it could not be
    // settled this time: asking again at once would only repeat the same request).
    if (!after || allSynced(after) || after === sent) return;
  }
}

/**
 * Sends the places the laptop has not seen, else asks for the laptop's. Throws when the
 * laptop cannot be reached; what is unsynced stays so for next time.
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

/** Whether a place of the book has not reached the laptop yet. */
export async function unsynced(id: string): Promise<boolean> {
  return !allSynced(await getPlaces(id));
}

/** A place of the book, kept current while the screen is shown. */
export function usePosition(id: string, which: PlaceName = "reading"): LocalPosition | null {
  const [pos, setPos] = useState<LocalPosition | null>(cache.get(id)?.[which] ?? null);
  useEffect(() => {
    let live = true;
    setPos(cache.get(id)?.[which] ?? null); // never another book's while this one loads
    const read = () => getPosition(id, which).then((p) => live && setPos(p), () => {});
    read();
    listeners.add(read);
    return () => {
      live = false;
      listeners.delete(read);
    };
  }, [id, which]);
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
    for (const [id, place] of Object.entries(places)) {
      const held = await getPlaces(id);
      if (!held.reading && !held.listening) await setPosition(id, "both", place, MIGRATED_AT);
    }
  }
  await AsyncStorage.setItem(MIGRATED_KEY, "1");
  if (old.length > 0) await AsyncStorage.multiRemove(old);
}
