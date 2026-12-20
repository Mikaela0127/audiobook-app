// The one chapter player, shared by every screen. Plays in the background with
// lock-screen controls, keeps the book's position (on the phone, and on the laptop when
// it can be reached), moves on to the next chapter at the end (asking the laptop first
// whether one skipped for having no audio has been rendered since), plays the downloaded
// copy when it is current (or when the laptop cannot be reached), fetches the next
// chapters ahead, swaps in new audio after a flagged line is re-recorded, keeping the
// place, and stops by itself when a sleep timer says so.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer, type AudioStatus } from "expo-audio";
import { AppState } from "react-native";
import { useSyncExternalStore } from "react";

import { api, authHeaders, HttpError, url } from "./api";
import { autoDownload, localChapter, localIndexes } from "./downloads";
import {
  lasting,
  lineAfter,
  lineBefore,
  playingAfter,
  SLEEP_OFF,
  sleepCheck,
  sleepFor,
  type Playing,
  type Sleep,
  type SleepChoice,
} from "./follow";
import { beside, BOOK_ID_RE, neighbours, playable, runAt, SIGNATURE_RE } from "./format";
import { paragraphOf, paragraphStart } from "./offline";
import { getPosition, heldPosition, setPosition, syncPosition } from "./positions";
import type { Book, Chapter, Lines } from "./types";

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
  sleep: Sleep; // not kept across restarts of the app
};

const SAVE_EVERY_MS = 3000;
const PUSH_EVERY_MS = 30_000; // the laptop hears of the position this often while playing
const POLL_MS = 5000;
const BOOK_TIMEOUT_MS = 8000; // the next chapter waits for the chapter list no longer than this
// A seek lands up to a millisecond early (the player counts whole milliseconds), which
// would still be the line before: go this far into the line instead.
const LINE_NUDGE = 0.01;
const JUMP_HOLD_MS = 400;
const SAME_SPOT_S = 0.5; // a silent player this close to the time it stored has not moved
const RATE_KEY = "rate";
const LAST_KEY = "last";
export const RATES = [0.8, 1, 1.15, 1.3, 1.5];

let player: AudioPlayer | null = null;
let state: PlayerState = {
  now: null,
  currentTime: 0,
  duration: 0,
  playing: false,
  loading: false,
  rate: 1,
  sleep: SLEEP_OFF,
};
const listeners = new Set<() => void>();
let seq = 0; // each open/swap gets a number; work for an older one is dropped
// A chapter loading: where it starts, whether it plays, and when the listener last moved
// it meanwhile (a seek then is stored once the audio is there).
// `movedAt`: the listener moved while it loaded, stamped as a move is (see moveTo).
let restore: { seq: number; at: number; play: boolean; movedAt?: number } | null = null;
let lastSave = 0;
let lastPush = 0;
let stretch: Playing | null = null; // the playing a timed sleep is set against (see follow.ts)
let pausing = false; // the listener paused here: the player's next silence is theirs
let advancing = false; // a chapter ended, and the one after it is being opened to play on
let jumpHeldUntil = 0; // a report made just before a jump still carries the old time: not shown
let jumps = 0; // counts them: only the latest one ends the hold
let acts = 0; // counts what the listener did to the playing (played, moved): see finished()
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

// The position this player stored last, by its time. While the book's position is still
// that one, nobody else has moved in the book: not the reader, not another device.
let ownPosition: { id: string; updated: number } | null = null;

/**
 * Records the place in the book; `force` also tells the laptop now (pause, app hidden).
 * `movedAt`: when the listener made the move being stored, if that was a while ago.
 * `standing`: the player is silent, being left or hidden. Pausing and seeking have stored
 * its place already, so it stores only over its own position, and only if it has moved
 * from it. A position set elsewhere meanwhile (the reader, another device) is the newer
 * one; and its own place stamped anew could go over a newer one that another device has
 * sent to the laptop and this phone has not heard of yet.
 */
async function place(now: Now, seconds: number, force: boolean, standing = false, movedAt?: number) {
  const id = now.book.id;
  const paragraph = paragraphOf(runAt(now.lines, seconds)?.key ?? now.lines.runs[0]?.key);
  const kept = await setPosition(id, { chapter: now.index, paragraph, seconds }, Date.now(), (current, next) => {
    const ours = current !== null && ownPosition?.id === id && ownPosition.updated === current.updated;
    // `movedAt`: the move was made then; a position stored since by someone else is newer.
    if (movedAt !== undefined && current && !ours && current.updated > movedAt) return false;
    if (standing && current) {
      const same =
        current.chapter === next.chapter &&
        current.seconds !== null &&
        next.seconds !== null &&
        Math.abs(current.seconds - next.seconds) < SAME_SPOT_S;
      if (!ours || same) return false;
    }
    ownPosition = { id, updated: next.updated }; // at once: a save that follows judges by it
    return true;
  });
  if (!kept) {
    if (force && !now.offline) syncPosition(id).catch(() => {}); // what may not have gone yet
    return;
  }
  if (now.offline || (!force && Date.now() - lastPush < PUSH_EVERY_MS)) return;
  lastPush = Date.now();
  syncPosition(now.book.id).catch(() => {}); // unreachable: it goes with the next one
}

/**
 * `standing`: the player is being left for another chapter, or the app is hidden. If it
 * is silent then, it stores only over its own last position (see place).
 */
async function savePosition(force = false, standing = false) {
  const now = state.now;
  if (!now || !player) return;
  if (restore) {
    // Still loading. A move the listener made meanwhile is stored now: the chapter may
    // never finish loading (another one opened, the app closed).
    const r = restore;
    if (r.movedAt === undefined) return;
    restore = { ...r, movedAt: undefined };
    await place(now, r.at, force, false, r.movedAt);
    return;
  }
  if (!player.isLoaded) return;
  if (!force && Date.now() - lastSave < SAVE_EVERY_MS) return;
  lastSave = Date.now();
  const t = shownTime(); // a jump under way: where it goes, not the time it left
  if (player.duration > 0 && t >= player.duration - 0.5) return; // finished: see finished()
  await place(now, t, force, standing && !player.playing);
}

function onStatus(s: AudioStatus) {
  const wasPlaying = state.playing;
  set({
    // Until a chapter has loaded, the player reports the start of its audio, and around
    // a jump the time it left: the place it is going to stays shown.
    currentTime: restore || Date.now() < jumpHeldUntil ? state.currentTime : s.currentTime,
    duration: s.duration,
    playing: s.playing,
    loading: !s.isLoaded || s.isBuffering,
  });
  if (restore && s.isLoaded && s.duration > 0) {
    advancing = false; // the chapter is here: the wait between two chapters is over
    checkSleep(); // a timed sleep that came due in that wait: this chapter does not start
    const r = restore;
    restore = null;
    if (r.seq === seq && player) {
      const at = Math.min(r.at, Math.max(0, s.duration - 0.5));
      if (r.at > 0) jump(at);
      if (r.play) player.play();
      // A seek while it loaded, unless the book has moved elsewhere since (the reader).
      if (r.movedAt !== undefined && state.now) place(state.now, at, true, false, r.movedAt).catch(() => {});
    }
    return;
  }
  if (s.didJustFinish) {
    finished();
    return;
  }
  stretch = playingAfter(stretch, s.playing, Date.now(), pausing ? "listener" : continuing() ? "chapter" : null);
  if (!s.playing) pausing = false;
  // Checked here because this runs twice a second while playing, also with the screen off.
  checkSleep();
  if (wasPlaying && !s.playing) savePosition(true);
  else if (s.playing) savePosition();
}

async function finished() {
  const ended = state.now;
  if (!ended) return;
  // "End of chapter" sleep: the next chapter is opened, and waits for the listener.
  const rest = state.sleep.kind === "chapter";
  if (rest) {
    set({ sleep: SLEEP_OFF });
    player?.pause(); // a player that reached the end still means to play what it is given next
  }
  // Going on by itself is the same playing: a timed sleep set for it still stops it.
  advancing = !rest;
  const mine = acts;
  try {
    const next = await neighbour(ended, "next"); // may ask the laptop, for some seconds
    const now = state.now;
    if (!now || now.book.id !== ended.book.id || now.index !== ended.index) return; // another was opened meanwhile
    if (acts !== mine) return; // the listener went back into this chapter meanwhile
    if (next) await openChapter(now.book, next.index, { autoplay: !rest });
    // The book's last chapter: next time it starts from its beginning. Short of that
    // (the next one is not rendered yet, or not on the phone) the place is this
    // chapter's last second, to go on from once the next one is there.
    else if (!beside(now.book.chapters, now.index, 1)) await place(now, 0, true);
    else await place(now, Math.max(0, (state.duration || now.lines.seconds || 1) - 1), true);
  } catch {
    // The next chapter cannot be opened: the book stops here.
  } finally {
    advancing = false;
    if (!continuing()) stretch = null; // it stopped here
  }
}

/** Whether the player is silent only until a chapter that will play by itself is there. */
function continuing(): boolean {
  return advancing || Boolean(restore?.play);
}

/** The chapters that can be played: with audio on the laptop, or offline those on the phone. */
function usableFrom(now: Now): (c: Chapter) => boolean {
  if (!now.offline) return playable;
  const have = localIndexes(now.book.id);
  return (c) => have.has(c.index);
}

/**
 * Reads the book's chapters again from the laptop: one without audio when the book was
 * read may have been rendered since. Offline, the list stays as it is.
 */
export async function refreshBook(): Promise<void> {
  const held = state.now;
  if (!held || held.offline) return;
  const book = await api<Book>(`/api/books/${held.book.id}`, { timeoutMs: BOOK_TIMEOUT_MS });
  // Unless another book, or a newer reading of this one, has taken its place meanwhile.
  if (state.now?.book === held.book) set({ now: { ...state.now, book } });
}

/**
 * The nearest chapter that can be played before or after `from`. When the chapter right
 * beside it has no audio in the list held, the laptop is asked for the list again first,
 * so that a chapter rendered meanwhile is not passed over.
 */
async function neighbour(from: Now, side: "prev" | "next"): Promise<Chapter | null> {
  const usable = usableFrom(from);
  const find = (book: BookRef) => neighbours(book.chapters, from.index, usable)[side];
  const near = beside(from.book.chapters, from.index, side === "next" ? 1 : -1);
  if (from.offline || !near || usable(near)) return find(from.book);
  await refreshBook().catch(() => {}); // the laptop cannot be reached: by the list held
  const now = state.now;
  return find(now && now.book.id === from.book.id ? now.book : from.book);
}

/** Opens the nearest chapter with audio before or after the one open, if there is one. */
export async function openNeighbour(side: "prev" | "next", opts: { autoplay?: boolean } = {}): Promise<void> {
  const from = state.now;
  if (!from) return;
  const to = await neighbour(from, side);
  const now = state.now;
  if (!to || !now || now.book.id !== from.book.id || now.index !== from.index) return;
  await openChapter(now.book, to.index, opts);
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
  await savePosition(true, true);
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
  // The book has one position: this chapter resumes there if that is where it is.
  const pos = await getPosition(book.id);
  const at = pos && pos.chapter === index ? (pos.seconds ?? paragraphStart(lines.runs, pos.paragraph)) : 0;
  if (my !== seq) return;
  const title = chapter ? chapterTitle(chapter) : String(index);
  const now: Now = { book, index, title, lines, source: useLocal ? "local" : "stream", offline };
  set({ now, currentTime: at, duration: lines.seconds || 0, loading: true });
  // Opening a chapter moves the book's position to it, before any audio has played.
  if (!pos || pos.chapter !== index) place(now, at, true).catch(() => {});
  if (!offline) autoDownload(book, index).catch(() => {});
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
  // A chapter still loading keeps where and how it was to start, and a seek made meanwhile.
  const r = restore;
  const at = r ? r.at : shownTime();
  const play = r ? r.play : player.playing;
  const mine = ++seq;
  // While the new audio loads nothing is saved: the place it resumes at is stored first
  // (silent: only over the player's own position, see place).
  if (!r) place(now, at, false, !play).catch(() => {});
  restore = { seq: mine, at, play, movedAt: r?.movedAt };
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
  if (player.playing) pause();
  else {
    stretch = null; // whatever silenced it, playing from here is the listener's own start
    pausing = false; // a pause the player had not reported yet is over too
    acts++;
    player.play();
  }
}

export function pause() {
  if (!player?.playing) return;
  pausing = true;
  player.pause();
}

/**
 * Stores where the audio is now, before the reader opens at the book's position: while
 * it plays, the last store can be a few seconds behind. Silent, it stores only over its
 * own position (see place).
 */
export function savePlace(): Promise<void> {
  return savePosition(true, true);
}

export async function seekTo(t: number) {
  await moveTo(t, false);
}

export function seekBy(d: number) {
  if (player) seekTo(shownTime() + d);
}

/** Where the player is, or is on its way to (a chapter still loading, a jump under way). */
function shownTime(): number {
  if (restore) return restore.at;
  return Date.now() < jumpHeldUntil ? state.currentTime : (player?.currentTime ?? 0);
}

/** Goes to `t` in the chapter and, with `play`, plays from there. */
async function moveTo(t: number, play: boolean) {
  if (!player || !state.now) return;
  acts++;
  if (restore) {
    // Still loading: it starts there instead of where it was going to.
    if (play && !restore.play) stretch = null; // the listener's own start
    if (play) pausing = false;
    const length = state.duration || state.now.lines.seconds || 0; // as far as is known yet
    const at = Math.max(0, length > 0 ? Math.min(t, length - 0.5) : t);
    // Stamped by the position it moves from, not by the clock alone: one from a device
    // whose clock runs ahead is not "newer". A move stored after this one is stamped
    // later than that position (positions.ts), so `place` lets it stand.
    const from = heldPosition(state.now.book.id)?.updated ?? 0;
    restore = { ...restore, at, play: restore.play || play, movedAt: Math.max(Date.now(), from) };
    set({ currentTime: restore.at });
    return;
  }
  const my = seq;
  const end = player.duration > 0 ? player.duration - 0.1 : t;
  await jump(Math.max(0, Math.min(t, end)));
  if (my !== seq) return;
  if (play) {
    if (!player.playing) stretch = null; // whatever silenced it, this is the listener's own start
    pausing = false; // a pause the player had not reported yet is over too
    player.play();
  }
  savePosition(true);
}

/** Seeks to `at`, which is shown at once: the player's reports confirm it when it is there. */
async function jump(at: number) {
  if (!player) return;
  set({ currentTime: at });
  const mine = ++jumps;
  jumpHeldUntil = Date.now() + JUMP_HOLD_MS;
  await player.seekTo(at).catch(() => {});
  if (jumps === mine) jumpHeldUntil = 0;
}

/** Plays a line from its start (it was tapped in the text). */
export function playLine(index: number) {
  const run = state.now?.lines.runs[index];
  if (run) moveTo(run.start + LINE_NUDGE, true);
}

function toLine(pick: (runs: { start: number }[], time: number) => number | null) {
  if (!player || !state.now) return;
  const runs = state.now.lines.runs;
  const i = pick(runs, shownTime());
  if (i !== null) moveTo(runs[i].start + LINE_NUDGE, false);
}

/** To the start of the line being read, or of the one before when it has only just begun. */
export function previousLine() {
  toLine(lineBefore);
}

export function nextLine() {
  toLine(lineAfter);
}

/** Sets the sleep timer: off, so many minutes from now, or the end of this chapter. */
export function setSleep(choice: SleepChoice) {
  set({ sleep: sleepFor(choice, Date.now()) });
}

/** Pauses when a timed sleep is up. Also called by the screen that shows the time left. */
export function checkSleep() {
  const now = Date.now();
  const verdict = sleepCheck(state.sleep, now, lasting(stretch, now)?.since ?? null, advancing);
  if (verdict === "wait") return;
  set({ sleep: SLEEP_OFF });
  if (verdict !== "pause") return;
  if (restore) restore = { ...restore, play: false }; // nor does a chapter still loading start
  player?.pause();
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
  set({ now: null, playing: false, currentTime: 0, duration: 0, sleep: SLEEP_OFF });
}

AppState.addEventListener("change", (s) => {
  if (s !== "active") savePosition(true, true);
});
