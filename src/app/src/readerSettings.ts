// How the reader shows text (the layout, colours, tapping, the screen, auto page turn, what
// is shown around the page; see ReaderSettings in reader.ts): the same for every book, kept
// on this phone only, read from storage once per run of the app and held in memory after
// that. Settings stored by an older app load with defaults for what they lack
// (validSettings). Every screen using the hook follows a change at once.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useSyncExternalStore } from "react";

import { DEFAULT_SETTINGS, settingsWith, validSettings, type ReaderSettings } from "./reader";

const KEY = "reader:settings";

type State = { settings: ReaderSettings; loaded: boolean };

let state: State = { settings: DEFAULT_SETTINGS, loaded: false };
let loading: Promise<ReaderSettings> | null = null;
let early: Partial<ReaderSettings> = {}; // changed before the stored settings were read
let write: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

function set(next: State) {
  state = next;
  listeners.forEach((l) => l());
}

function save() {
  // One write at a time, each storing what is current when it runs. A write that fails
  // is not reported: the setting holds until the app is closed.
  write = write.then(() => AsyncStorage.setItem(KEY, JSON.stringify(state.settings))).catch(() => {});
}

/** Reads the stored settings (once; later calls give the same answer). Never fails. */
export function loadReaderSettings(): Promise<ReaderSettings> {
  if (!loading)
    loading = AsyncStorage.getItem(KEY)
      .then((raw) => JSON.parse(raw || "null"))
      .catch(() => null)
      .then((stored) => {
        // A change made while reading holds over what was stored, and is stored now.
        const changed = Object.keys(early).length > 0;
        set({ settings: settingsWith(validSettings(stored), early), loaded: true });
        if (changed) save();
        return state.settings;
      });
  return loading;
}

/** The settings as known now: the defaults until loadReaderSettings() has finished. */
export function getReaderSettings(): ReaderSettings {
  return state.settings;
}

/** Changes some settings. A value that is not allowed leaves its setting as it was. */
export function updateReaderSettings(change: Partial<ReaderSettings>): void {
  // Before the stored settings are read, a change counts even when it asks for what the
  // defaults already say: it has to hold over what is stored.
  if (!state.loaded) early = { ...early, ...change };
  const next = settingsWith(state.settings, change);
  if (next === state.settings) return;
  set({ settings: next, loaded: state.loaded });
  if (state.loaded) save();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => state;

/**
 * The reader's settings and the way to change them. The third value is false until the
 * stored settings have been read (the defaults are given meanwhile), so a screen can
 * wait for it and not show the wrong theme or mode for a moment.
 */
export function useReaderSettings(): [ReaderSettings, (change: Partial<ReaderSettings>) => void, boolean] {
  const now = useSyncExternalStore(subscribe, snapshot);
  useEffect(() => {
    loadReaderSettings();
  }, []);
  return [now.settings, updateReaderSettings, now.loaded];
}
