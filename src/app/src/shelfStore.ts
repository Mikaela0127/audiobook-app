// What the shelf keeps on this phone: the chosen view and order, and when each book was
// last opened (for "new", "new audio", the reading history and the continue card).
// Kept in memory after the first read; writes go out one after another.
import AsyncStorage from "@react-native-async-storage/async-storage";

import { DEFAULT_PREFS, validOpened, validPrefs, type ShelfPrefs } from "./shelf";

const PREFS_KEY = "shelf:prefs";
const OPENED_KEY = "shelf:opened";

let stored: Record<string, number> | null = null; // the stored map, once read
let loading: Promise<Record<string, number> | null> | null = null;
let writing: Promise<void> = Promise.resolve();
// Marks made while the stored map could not be read: kept in memory, never written over
// the stored history; merged into it once a read succeeds.
const pending: Record<string, number> = {};
const listeners = new Set<() => void>();

function parse(raw: string | null): Record<string, number> {
  try {
    return validOpened(raw ? JSON.parse(raw) : null);
  } catch {
    return {}; // unreadable JSON: nothing to keep
  }
}

/** The stored map, or null when storage could not be read (tried again next time). */
function load(): Promise<Record<string, number> | null> {
  if (stored) return Promise.resolve(stored);
  loading ??= AsyncStorage.getItem(OPENED_KEY).then(
    (raw) => {
      stored ??= parse(raw);
      const marks = Object.keys(pending);
      for (const id of marks) stored[id] = Math.max(stored[id] ?? 0, pending[id]);
      for (const id of marks) delete pending[id];
      if (marks.length > 0) persist(stored);
      return stored;
    },
    () => {
      loading = null;
      return null;
    },
  );
  return loading;
}

export const getOpened = (): Promise<Record<string, number>> =>
  load().then((map) => ({ ...(map ?? {}), ...pending }));

/** The book was opened (to read or to listen) now. */
export async function markOpened(id: string): Promise<void> {
  const map = await load();
  if (!map) {
    pending[id] = Date.now();
    listeners.forEach((l) => l());
    return;
  }
  map[id] = Date.now();
  persist(map);
  listeners.forEach((l) => l());
  await writing;
}

/** Writes the map as it is now, after any write already under way. */
function persist(map: Record<string, number>): void {
  const json = JSON.stringify(map);
  writing = writing.then(() => AsyncStorage.setItem(OPENED_KEY, json)).catch(() => {});
}

export function onOpened(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export async function getShelfPrefs(): Promise<ShelfPrefs> {
  const raw = await AsyncStorage.getItem(PREFS_KEY).catch(() => null);
  try {
    return validPrefs(raw ? JSON.parse(raw) : null);
  } catch {
    return DEFAULT_PREFS;
  }
}

export function setShelfPrefs(prefs: ShelfPrefs): Promise<void> {
  return AsyncStorage.setItem(PREFS_KEY, JSON.stringify(prefs)).catch(() => {});
}
