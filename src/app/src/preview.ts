// A second, short-lived player for auditioning voice candidates (a few seconds each).
// Starting one pauses the chapter player; leaving the voices screen stops it.
import { createAudioPlayer, type AudioPlayer, type AudioStatus } from "expo-audio";
import { useSyncExternalStore } from "react";

import { authHeaders, url } from "./api";
import { pause as pauseChapter } from "./player";

let player: AudioPlayer | null = null;
let current: string | null = null; // the key of the clip playing
let failed: string | null = null;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((l) => l());
}

function onStatus(s: AudioStatus) {
  if (s.didJustFinish) {
    current = null;
    notify();
  }
}

export function usePreview(): { current: string | null; failed: string | null } {
  const snap = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => `${current}|${failed}`,
  );
  const [c, f] = snap.split("|");
  return { current: c === "null" ? null : c, failed: f === "null" ? null : f };
}

/** Plays the clip at an /api path under `key`; the same key again stops it. */
export function togglePreview(key: string, path: string) {
  if (current === key) return stopPreview();
  pauseChapter();
  try {
    if (!player) {
      player = createAudioPlayer(null, { updateInterval: 250 });
      player.addListener("playbackStatusUpdate", onStatus);
    }
    player.replace({ uri: url(path), headers: authHeaders() });
    player.play();
    current = key;
    failed = null;
  } catch {
    current = null;
    failed = key;
  }
  notify();
}

export function stopPreview() {
  player?.pause();
  current = null;
  notify();
}
