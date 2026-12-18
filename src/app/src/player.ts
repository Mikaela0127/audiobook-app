// The one chapter player, shared by every screen. Plays in the background with
// lock-screen controls, keeps each chapter's position, moves on to the next chapter at
// the end, plays the downloaded copy when it is current (or when the laptop cannot be
// reached), and swaps in new audio after a flagged line is re-recorded, keeping the
// position.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer, type AudioStatus } from "expo-audio";
import { AppState } from "react-native";
import { useSyncExternalStore } from "react";

import { api, authHeaders, HttpError, url } from "./api";
import { localChapter, localIndexes } from "./downloads";
import { BOOK_ID_RE, neighbours, playable, SIGNATURE_RE } from "./format";
import type { Chapter, Lines } from "./types";

export type BookRef = { id: string; title: string; chapters: Chapter[] };

export type Now = {
  book: BookRef;
  index: number;
  title: string; // chapter title as shown
  lines: Lines;
  source: "local" | "stream";
  offline: boolean; // the laptop could not be reached when the chapter opened
};

export type PlayerState = {
  now: Now | null;
  currentTime: number;
  duration: number;
  playing: boolean;
  loading: boolean;
  rate: number;
};

const SAVE_EVERY_MS = 3000;
const POLL_MS = 5000;
const RATE_KEY = "rate";
const LAST_KEY = "last";
export const RATES = [0.8, 1, 1.15, 1.3, 1.5];

let player: AudioPlayer | null = null;
let state: PlayerState = { now: null, currentTime: 0, duration: 0, playing: false, loading: false, rate: 1 };
const listeners = new Set<() => void>();
let seq = 0; // each open/swap gets a number; work for an older one is dropped
let restore: { seq: number; at: number; play: boolean } | null = null;
let lastSave = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let chapterTitle: (c: Chapter) => string = (c) => c.title;

function set(patch: Partial<PlayerState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function usePlayer(): PlayerState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export function getPlayerState(): PlayerState {
  return state;
}

const posKey = (id: string, index: number) => `pos:${id}:${index}`;

async function savePosition(force = false) {
  const now = state.now;
  if (!now || !player || restore || !player.isLoaded) return;
  if (!force && Date.now() - lastSave < SAVE_EVERY_MS) return;
  lastSave = Date.now();
  const t = player.currentTime;
  if (player.duration > 0 && t >= player.duration - 0.5) return; // finished: removed on finish
  await AsyncStorage.setItem(posKey(now.book.id, now.index), String(t));
}

function onStatus(s: AudioStatus) {
  const wasPlaying = state.playing;
  set({
    currentTime: s.currentTime,
    duration: s.duration,
    playing: s.playing,
    loading: !s.isLoaded || s.isBuffering,
  });
  if (restore && s.isLoaded && s.duration > 0) {
    const r = restore;
    restore = null;
    if (r.seq === seq && player) {
      if (r.at > 0) player.seekTo(Math.min(r.at, Math.max(0, s.duration - 0.5)));
      if (r.play) player.play();
    }
    return;
  }
  if (s.didJustFinish) {
    finished();
    return;
  }
  if (wasPlaying && !s.playing) savePosition(true);
  else if (s.playing) savePosition();
}

async function finished() {
  const now = state.now;
  if (!now) return;
  await AsyncStorage.removeItem(posKey(now.book.id, now.index));
  const usable = now.offline
    ? (c: Chapter) => localIndexes(now.book.id).has(c.index)
    : (c: Chapter) => playable(c);
  const { next } = neighbours(now.book.chapters, now.index, usable);
  if (next) openChapter(now.book, next.index, { autoplay: true }).catch(() => {});
}

async function ensurePlayer(): Promise<AudioPlayer> {
  if (player) return player;
  await setAudioModeAsync({
    playsInSilentMode: true,
    shouldPlayInBackground: true,
    interruptionMode: "doNotMix",
  });
  player = createAudioPlayer(null, { updateInterval: 500, keepAudioSessionActive: true });
  player.addListener("playbackStatusUpdate", onStatus);
  const saved = Number(await AsyncStorage.getItem(RATE_KEY));
  if (RATES.includes(saved)) {
    player.setPlaybackRate(saved);
    set({ rate: saved });
  }
  return player;
}

/** How chapters are named on the lock screen and in the player (set by the UI's language). */
export function setChapterNamer(namer: (c: Chapter) => string) {
  chapterTitle = namer;
}

/**
 * Opens a chapter. Online: the laptop's current lines, played from the phone when the
 * downloaded copy has the same signature, else streamed. Offline: the downloaded copy.
 */
export async function openChapter(book: BookRef, index: number, opts: { autoplay?: boolean } = {}): Promise<void> {
  const my = ++seq;
  await savePosition(true);
  const p = await ensurePlayer();
  const local = await localChapter(book.id, index);
  let lines: Lines;
  let offline = false;
  try {
    lines = await api<Lines>(`/api/books/${book.id}/chapters/${index}/lines`);
  } catch (err) {
    if (!(err instanceof HttpError) || err.code !== "network" || !local) throw err;
    lines = local.lines;
    offline = true;
  }
  if (my !== seq) return;
  const chapter = book.chapters.find((c) => c.index === index);
  const useLocal = Boolean(local && local.lines.signature === lines.signature);
  const at = Number((await AsyncStorage.getItem(posKey(book.id, index))) || 0);
  if (my !== seq) return;
  const title = chapter ? chapterTitle(chapter) : String(index);
  set({
    now: { book, index, title, lines, source: useLocal ? "local" : "stream", offline },
    currentTime: at,
    duration: lines.seconds || 0,
    loading: true,
  });
  restore = { seq: my, at, play: Boolean(opts.autoplay) };
  p.replace(useLocal ? { uri: local!.uri } : streamSource(book.id, index, lines.signature));
  p.setActiveForLockScreen(
    true,
    { title, artist: book.title },
    { showSeekBackward: true, showSeekForward: true, seekBackwardIntervalSeconds: 15, seekForwardIntervalSeconds: 15 },
  );
  AsyncStorage.setItem(LAST_KEY, JSON.stringify({ id: book.id, index }));
  schedulePoll();
}

function streamSource(id: string, index: number, signature: string) {
  // The laptop never redirects /audio; ExoPlayer would follow an https redirect with this
  // header, which only the paired laptop itself could cause.
  if (!BOOK_ID_RE.test(id) || !Number.isInteger(index) || index < 0 || !SIGNATURE_RE.test(signature))
    throw new Error("bad chapter reference");
  return { uri: url(`/api/books/${id}/chapters/${index}/audio?v=${signature}`), headers: authHeaders() };
}

/** Re-reads the lines; new audio (a re-recorded line) replaces the old at the same place. */
export async function refreshLines(): Promise<void> {
  const now = state.now;
  if (!now || now.offline || !player) return;
  const my = seq;
  const lines = await api<Lines>(`/api/books/${now.book.id}/chapters/${now.index}/lines`);
  if (my !== seq || state.now !== now) return;
  if (lines.signature === now.lines.signature) {
    if (lines.pending !== now.lines.pending) set({ now: { ...now, lines } });
    return;
  }
  const at = player.currentTime;
  const play = player.playing;
  const mine = ++seq;
  restore = { seq: mine, at, play };
  set({ now: { ...now, lines, source: "stream" }, loading: true });
  player.replace(streamSource(now.book.id, now.index, lines.signature));
}

/** While a flagged line is being re-recorded, check every few seconds (app in front). */
export function schedulePoll() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  if (!state.now?.lines.pending || state.now.offline) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (AppState.currentState !== "active") return schedulePoll();
    refreshLines()
      .catch(() => {})
      .finally(schedulePoll);
  }, POLL_MS);
}

/** After flagging: the lines are pending now; start checking for the new audio. */
export function markPending() {
  const now = state.now;
  if (!now) return;
  set({ now: { ...now, lines: { ...now.lines, pending: true } } });
  schedulePoll();
}

export function toggle() {
  if (!player || !state.now) return;
  if (player.playing) player.pause();
  else player.play();
}

export function pause() {
  if (player?.playing) player.pause();
}

export async function seekTo(t: number) {
  if (!player || !state.now) return;
  await player.seekTo(Math.max(0, Math.min(t, (player.duration || t) - 0.1)));
  savePosition(true);
}

export function seekBy(d: number) {
  if (player) seekTo(player.currentTime + d);
}

export function setRate(rate: number) {
  if (!RATES.includes(rate)) return;
  player?.setPlaybackRate(rate);
  set({ rate });
  AsyncStorage.setItem(RATE_KEY, String(rate));
}

/** The chapter played last (to offer it again after the app restarts). */
export async function lastPlayed(): Promise<{ id: string; index: number } | null> {
  try {
    const v = JSON.parse((await AsyncStorage.getItem(LAST_KEY)) || "null");
    return v && typeof v.id === "string" && Number.isInteger(v.index) ? v : null;
  } catch {
    return null;
  }
}

/** Stops and forgets the chapter (on unpairing). */
export function stop() {
  seq++;
  restore = null;
  if (player) {
    player.pause();
    player.clearLockScreenControls();
  }
  set({ now: null, playing: false, currentTime: 0, duration: 0 });
}

AppState.addEventListener("change", (s) => {
  if (s !== "active") savePosition(true);
});
