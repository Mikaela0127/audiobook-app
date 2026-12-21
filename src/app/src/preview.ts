// A second, short-lived player for auditioning: voice candidates (a few seconds each), and
// in Studio the trial chapter before it is approved. Starting one pauses the chapter
// player; leaving the screen stops it. It never stores a place: what is heard here is
// not reading or listening the book, so neither of the book's places moves.
import { createAudioPlayer, type AudioPlayer, type AudioStatus } from "expo-audio";
import { useSyncExternalStore } from "react";

import { api, authHeaders, HttpError, url } from "./api";
import { localChapter } from "./downloads";
import { SIGNATURE_RE } from "./format";
import { pause as pauseChapter } from "./player";
import type { Lines } from "./types";

type Snapshot = {
  current: string | null; // the key of what is playing (or loaded and paused, for a chapter)
  failed: string | null;
  playing: boolean;
  time: number; // seconds into a chapter preview
  duration: number;
};

let player: AudioPlayer | null = null;
let opening = 0; // each chapter preview opened gets a number; an older one still loading is dropped
let snap: Snapshot = { current: null, failed: null, playing: false, time: 0, duration: 0 };
const listeners = new Set<() => void>();

function set(patch: Partial<Snapshot>) {
  snap = { ...snap, ...patch };
  listeners.forEach((l) => l());
}

function onStatus(s: AudioStatus) {
  if (s.didJustFinish) return set({ current: null, playing: false, time: 0 });
  if (!snap.current) return;
  const duration = Number.isFinite(s.duration) && s.duration > 0 ? s.duration : snap.duration;
  // Rounded to a quarter second: a redraw per report, not more.
  const time = Math.round((s.currentTime || 0) * 4) / 4;
  if (time !== snap.time || duration !== snap.duration || s.playing !== snap.playing)
    set({ time, duration, playing: s.playing });
}

function ensure(): AudioPlayer {
  if (!player) {
    player = createAudioPlayer(null, { updateInterval: 250 });
    player.addListener("playbackStatusUpdate", onStatus);
  }
  return player;
}

export function usePreview(): Snapshot {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => snap,
  );
}

/** Plays the clip at an /api path under `key`; the same key again stops it. */
export function togglePreview(key: string, path: string) {
  if (snap.current === key) return stopPreview();
  opening++; // a chapter preview still loading does not start after this
  pauseChapter();
  try {
    const p = ensure();
    p.replace({ uri: url(path), headers: authHeaders() });
    p.play();
    set({ current: key, failed: null, playing: true, time: 0, duration: 0 });
  } catch {
    set({ current: null, failed: key, playing: false });
  }
}

export const chapterKey = (id: string, index: number) => `chapter:${id}:${index}`;

/**
 * The trial chapter in Studio, as the laptop has it now: from the phone when the
 * downloaded copy is that audio (the same signature), else streamed. A copy made before a
 * flagged line was re-recorded is older: approving on it would approve what was not heard.
 * The laptop out of reach: the copy held. The same chapter again pauses or plays on (it
 * stays loaded, with its time, to seek in).
 */
export async function toggleChapterPreview(id: string, index: number): Promise<void> {
  const key = chapterKey(id, index);
  if (snap.current === key && player) {
    if (player.playing) player.pause();
    else {
      pauseChapter();
      player.play();
    }
    return;
  }
  const my = ++opening;
  pauseChapter();
  try {
    const local = await localChapter(id, index).catch(() => null);
    let signature: string | null = null;
    try {
      signature = (await api<Lines>(`/api/books/${id}/chapters/${index}/lines`)).signature;
    } catch (err) {
      if (!(err instanceof HttpError) || err.code !== "network" || !local) throw err;
    }
    if (my !== opening) return; // another preview was asked for meanwhile
    if (signature !== null && !SIGNATURE_RE.test(signature)) throw new Error("bad signature");
    const p = ensure();
    p.replace(
      local && (signature === null || local.lines.signature === signature)
        ? { uri: local.uri }
        : { uri: url(`/api/books/${id}/chapters/${index}/audio?v=${signature}`), headers: authHeaders() },
    );
    p.play();
    set({ current: key, failed: null, playing: true, time: 0, duration: 0 });
  } catch {
    if (my === opening) set({ current: null, failed: key, playing: false });
  }
}

/** Moves within the chapter preview (seconds). */
export function seekPreview(seconds: number) {
  if (!player || !snap.current) return;
  const to = Math.max(0, Math.min(seconds, snap.duration || seconds));
  player.seekTo(to).catch(() => {});
  set({ time: to });
}

export function stopPreview() {
  opening++; // nor after leaving the screen
  player?.pause();
  set({ current: null, playing: false, time: 0, duration: 0 });
}
