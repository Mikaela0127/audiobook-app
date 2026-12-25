// The one chapter player, shared by every screen. Plays in the background with
// lock-screen controls, keeps the book's listening place (on the phone, and on the laptop
// when it can be reached; both places while the reader follows the voice), moves on to
// the next chapter at the end, or stops at a chapter without audio and says why (waiting
// there, and going on by itself, while that chapter is being rendered), plays the
// downloaded copy when it is current (or when the laptop cannot be reached), fetches the
// next chapters ahead, swaps in new audio after a flagged line is re-recorded, keeping
// the place, and stops by itself when a sleep timer says so.
// It also holds whether the reader follows the voice (listen.ts), since that decides
// which places it stores.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer, type AudioStatus } from "expo-audio";
import { AppState, Platform } from "react-native";
import { useRef, useSyncExternalStore } from "react";

import { api, authHeaders, HttpError, url } from "./api";
import { fetchAheadFromCloud, fetchFromCloud, onCloud, setPlayingHere } from "./cloud";
import { autoDownload, localChapter, playableIndexes } from "./downloads";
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
import { BOOK_ID_RE, runAt, SIGNATURE_RE } from "./format";
import {
  audioState,
  chapterBeside,
  followAfter,
  LINE_NUDGE,
  openFailure,
  runSpot,
  validRate,
  waitsByItself,
  type AudioState,
  type Follow,
  type FollowEvent,
} from "./listen";
import { paragraphStart } from "./offline";
import { getPosition, heldPosition, setPosition, syncPosition, type Which } from "./positions";
import { markOpened } from "./shelfStore";
import type { Book, Chapter, Lines } from "./types";

/** A book as the player needs it; the full details (render, analysis) when the laptop sent them. */
export type BookRef = {
  id: string;
  title: string;
  chapters: Chapter[];
  render?: Book["render"];
  attribution?: Book["attribution"];
};

/** Playing stopped before a chapter without audio: which, and why (see audioState). */
export type Held = { book: BookRef; index: number; state: AudioState; resume: boolean };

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
  follow: { book: string; state: Follow } | null; // the reader and the voice (listen.ts)
  held: Held | null;
};

const SAVE_EVERY_MS = 3000;
const PUSH_EVERY_MS = 30_000; // the laptop hears of the position this often while playing
const POLL_MS = 5000;
const WAIT_MS = 15_000; // how often a chapter being rendered is asked after, to go on to it
const BOOK_TIMEOUT_MS = 8000; // the next chapter waits for the chapter list no longer than this
const SPARE_WAIT_MS = 4000; // a chapter that plays without the laptop waits this long for it
const JUMP_HOLD_MS = 400;
const SAME_SPOT_S = 0.5; // a silent player this close to the time it stored has not moved
const RATE_KEY = "rate";

let player: AudioPlayer | null = null;
let state: PlayerState = {
  now: null,
  currentTime: 0,
  duration: 0,
  playing: false,
  loading: false,
  rate: 1,
  sleep: SLEEP_OFF,
  follow: null,
  held: null,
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
let waitTimer: ReturnType<typeof setTimeout> | null = null;
let chapterTitle: (c: Chapter) => string = (c) => c.title;
// The chapter openChapter() is opening (its MP3 may be about to go to the player).
// `done`: settles when that open has, opened or not.
let opening: { seq: number; id: string; index: number; done: Promise<void> } | null = null;

/** A chapter is on its way to being the one open: nothing loaded for a moment is not the end. */
export const isOpening = () => opening !== null;

// Freeing space (cloud.tsx) leaves alone the MP3 the player has open, or is opening:
// the player reopens a file by its path on a seek.
setPlayingHere((id, index) => {
  const now = state.now;
  if (now && now.source === "local" && now.book.id === id && now.index === index) return true;
  return Boolean(opening && opening.seq === seq && opening.id === id && opening.index === index);
});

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

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.is((a as any)[k], (b as any)[k]));
}

/**
 * A part of the player's state, redrawing only when that part changes (compared field
 * by field): the reader takes what changes rarely, not the time reported twice a second.
 */
export function usePlayerWith<T>(pick: (s: PlayerState) => T): T {
  const kept = useRef<{ s: PlayerState; pick: (s: PlayerState) => T; v: T } | null>(null);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => {
      const k = kept.current;
      if (k && k.s === state && k.pick === pick) return k.v;
      const v = pick(state);
      const out = k && same(k.v, v) ? k.v : v;
      kept.current = { s: state, pick, v: out };
      return out;
    },
  );
}

// --- the reader and the voice -----------------------------------------------------------------

/** Whether the reader of `book` follows the voice now. */
export function following(book: string): boolean {
  return state.follow?.book === book && state.follow.state.mode === "following";
}

/**
 * Something happened to the following of `book`'s reader (see followAfter in listen.ts):
 * the voice was started or gone back to, a reading move, the floating window's timer, a
 * tap on its bubble. Only one book is followed: the one loaded.
 */
export function followEvent(book: string, event: FollowEvent) {
  const current = state.follow?.book === book ? state.follow.state : null;
  if (!current && event !== "listen") return; // a reader that never followed has nothing to leave
  const next = followAfter(current, event, Date.now());
  if (next === current) return;
  set({ follow: next ? { book, state: next } : null });
}

/** Where in the chapter's text the line at `seconds` starts. */
function spotAt(now: Now, seconds: number): { paragraph: number; offset: number } {
  const run = runAt(now.lines, seconds) ?? now.lines.runs[0];
  return run ? runSpot(run, now.lines.paragraphs) : { paragraph: 0, offset: 0 };
}

/**
 * The reader goes back to the voice (the floating window, the mini bar, another book's
 * listen bar): it follows it, and the reading place is where the voice is, since the two
 * are the same while following. A playing voice stores both with its next save; a silent
 * one stores nothing by itself (its own place has not moved), so the reading place is
 * set here, or it would stay on the page left (and the laptop render ahead from there).
 * Only the reading place: the listening place stamped anew could go over a newer one from
 * another device that this phone has not heard of yet.
 */
export async function followVoice(book: string): Promise<void> {
  followEvent(book, "listen");
  const now = state.now;
  if (!now || now.book.id !== book || !player) return;
  const seconds = shownTime();
  const where = { chapter: now.index, ...spotAt(now, seconds), seconds };
  // Not if the user has read away again meanwhile.
  const kept = await setPosition(book, "reading", where, Date.now(), () => following(book));
  if (kept && !now.offline) syncPosition(book).catch(() => {}); // unreachable: it goes later
}

// The position this player stored last, by its time. While the book's position is still
// that one, nobody else has moved in the book: not the reader, not another device.
let ownPosition: { id: string; updated: number } | null = null;

/**
 * Records the listening place in the book (both places while the reader follows the
 * voice); `force` also tells the laptop now (pause, app hidden).
 * `movedAt`: when the listener made the move being stored, if that was a while ago.
 * `standing`: the player is silent, being left or hidden. Pausing and seeking have stored
 * its place already, so it stores only over its own position, and only if it has moved
 * from it. A position set elsewhere meanwhile (the reader, another device) is the newer
 * one; and its own place stamped anew could go over a newer one that another device has
 * sent to the laptop and this phone has not heard of yet.
 */
async function place(now: Now, seconds: number, force: boolean, standing = false, movedAt?: number) {
  const id = now.book.id;
  const spot = spotAt(now, seconds);
  // Judged when the write happens: a reading move just made has stopped the following,
  // and the reading place it stored is not written over.
  const which = (): Which => (following(id) ? "both" : "listening");
  const where = { chapter: now.index, paragraph: spot.paragraph, offset: spot.offset, seconds };
  const kept = await setPosition(id, which, where, Date.now(), (current, next) => {
    const ours = current !== null && ownPosition?.id === id && ownPosition.updated === current.updated;
    // `movedAt`: the move was made then; a place stored since by someone else is newer.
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
 * `to`: the time just moved to (a seek), stored as it is: the player may still report the
 * time it left for a moment after the seek.
 */
async function savePosition(force = false, standing = false, to?: number) {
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
  const t = to ?? shownTime(); // a jump under way: where it goes, not the time it left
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
  // iOS goes on at 1x after a call or another interruption. Not compared exactly: the
  // player's rate is a 32-bit number.
  if (Platform.OS === "ios" && s.playing && s.playbackRate > 0 && Math.abs(s.playbackRate - state.rate) > 0.01)
    player?.setPlaybackRate(state.rate);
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
    // A chapter without audio when the book was read may have been rendered since.
    await refreshBook().catch(() => {}); // the laptop cannot be reached: by the list held
    // Another chapter is being opened (its lines still on the way): if it opens, that one
    // plays, not the one after the chapter that ended (checked below); if it cannot, this
    // one goes on after all.
    while (opening && opening.seq === seq) await opening.done;
    const now = state.now;
    if (!now || now.book.id !== ended.book.id || now.index !== ended.index) return; // another was opened meanwhile
    if (acts !== mine) return; // the listener went back into this chapter meanwhile
    const next = chapterBeside(now.book.chapters, now.index, 1);
    // The book's last chapter: next time it starts from its beginning.
    if (!next) return void (await place(now, 0, true));
    let st = audioState(now.book, next, now.offline, playableIndexes(now.book.id));
    if (st.kind === "play") {
      try {
        return void (await openChapter(now.book, next.index, { autoplay: !rest }));
      } catch (err) {
        // It could not be opened after all (a chapter kept only in the cloud that could not
        // be fetched back, the laptop gone meanwhile): held below, saying why.
        const why = err instanceof HttpError ? openFailure(err.code) : null;
        if (!why) throw err;
        const still = state.now;
        if (!still || still.book.id !== ended.book.id || still.index !== ended.index || acts !== mine) return;
        st = why;
      }
    }
    // A chapter without audio: playing stops here (it no longer skips ahead) and says
    // why. The place is this chapter's last second, to go on from.
    await place(now, Math.max(0, (state.duration || now.lines.seconds || 1) - 1), true);
    hold(now.book, next.index, st, !rest);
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

/**
 * Playing stops before a chapter without audio and says why. While that chapter is
 * being rendered the laptop is asked every few seconds, and once it is there it plays
 * (`resume`: it was going on by itself).
 */
function hold(book: BookRef, index: number, st: AudioState, resume: boolean) {
  set({ held: { book, index, state: st, resume } });
  scheduleWait();
}

function scheduleWait() {
  if (waitTimer) clearTimeout(waitTimer);
  waitTimer = null;
  const held = state.held;
  if (!held || !waitsByItself(held.state)) return;
  // Also with the screen off: that is how listening goes on by itself. (Not on iOS, which
  // suspends the app soon after the sound stops: there it goes on when the app is opened.)
  waitTimer = setTimeout(() => {
    waitTimer = null;
    checkHeld().finally(scheduleWait);
  }, WAIT_MS);
}

/** Asks the laptop about the chapter playing waits for; plays it once it has audio. */
export async function checkHeld(): Promise<void> {
  const held = state.held;
  if (!held) return;
  let book: Book;
  try {
    book = await api<Book>(`/api/books/${held.book.id}`, { timeoutMs: BOOK_TIMEOUT_MS });
  } catch {
    return; // the laptop cannot be reached: asked again later
  }
  if (state.held !== held) return; // something else was chosen meanwhile
  const c = book.chapters.find((x) => x.index === held.index);
  if (!c) return dropHeld();
  const st = audioState(book, c, false, playableIndexes(book.id));
  if (st.kind === "play") {
    set({ held: null });
    if (held.resume) await openChapter(book, held.index, { autoplay: true });
    else if (state.now?.book.id === book.id) set({ now: { ...state.now, book } });
    return;
  }
  set({ held: { ...held, book, state: st } });
  // Asked after "Render this next" or an analysis too, not only by the wait's own timer:
  // a chapter that waits by itself now (queued) is asked after from here on.
  scheduleWait();
}

/** Lets go of a chapter playing waited for (another one was chosen, or the user closed it). */
export function dropHeld() {
  if (!state.held) return;
  set({ held: null });
  scheduleWait();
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
 * Opens the chapter before or after the one open (passing over those rendered with
 * nothing to read). One without audio is not skipped: playing stops there and says why.
 */
export async function openNeighbour(side: "prev" | "next", opts: { autoplay?: boolean; follow?: boolean } = {}): Promise<void> {
  const from = state.now;
  if (!from) return;
  await refreshBook().catch(() => {}); // one without audio may have been rendered since
  const now = state.now;
  if (!now || now.book.id !== from.book.id || now.index !== from.index) return;
  const to = chapterBeside(now.book.chapters, now.index, side === "next" ? 1 : -1);
  if (!to) return;
  const st = audioState(now.book, to, now.offline, playableIndexes(now.book.id));
  if (st.kind === "play") return openChapter(now.book, to.index, opts);
  if (opts.follow) return holdAt(now.book, to.index, st);
  // Playing stops here: the chapter open does not play on under the card (nor get cut
  // off by the held one once that is rendered).
  silence();
  hold(now.book, to.index, st, Boolean(opts.autoplay));
}

/** Playing stops (before a chapter without audio): one still loading does not start either. */
function silence() {
  if (restore) restore = { ...restore, play: false };
  pause();
}

const setAudioMode = () =>
  setAudioModeAsync({
    playsInSilentMode: true,
    shouldPlayInBackground: true,
    interruptionMode: "doNotMix",
  });

/** At the app's start: iOS otherwise mutes voice samples in silent mode until a chapter has played. */
export function prepareAudio() {
  if (Platform.OS === "ios") setAudioMode().catch(() => {});
}

async function ensurePlayer(): Promise<AudioPlayer> {
  if (player) return player;
  await setAudioMode();
  player = createAudioPlayer(null, { updateInterval: 500, keepAudioSessionActive: true });
  player.addListener("playbackStatusUpdate", onStatus);
  const saved = await AsyncStorage.getItem(RATE_KEY);
  if (saved !== null) {
    const rate = validRate(Number(saved)); // a speed kept by an older version is on the slider too
    player.setPlaybackRate(rate);
    set({ rate });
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
 * It starts at `at` seconds when given, else at the listening place if that is in this
 * chapter, else at its start. `at` can be worked out from the chapter's lines once they
 * are read (where a page's first line starts); null from it: no line starts there, and
 * the next chapter plays from its start.
 * `follow`: the reader follows the voice from this chapter on (see listen).
 */
export type StartAt = number | ((lines: Lines) => number | null);

export async function openChapter(
  book: BookRef,
  index: number,
  opts: { autoplay?: boolean; at?: StartAt; follow?: boolean } = {},
): Promise<void> {
  const my = ++seq;
  let settled = () => {};
  opening = { seq: my, id: book.id, index, done: new Promise<void>((resolve) => (settled = resolve)) };
  try {
    await openIn(my, book, index, opts);
  } finally {
    // Also when it could not be opened: the chapter left plays on, and goes on by itself
    // (a chapter that ended meanwhile waited for this, see finished).
    if (opening?.seq === my) opening = null;
    settled();
  }
}

async function openIn(
  my: number,
  book: BookRef,
  index: number,
  opts: { autoplay?: boolean; at?: StartAt; follow?: boolean },
): Promise<void> {
  dropHeld();
  if (BOOK_ID_RE.test(book.id)) markOpened(book.id).catch(() => {}); // the shelf's "last read"
  await savePosition(true, true);
  const p = await ensurePlayer();
  let local = await localChapter(book.id, index);
  let lines: Lines;
  let offline = false;
  try {
    // A chapter that plays without the laptop does not wait long for it: turned off, it
    // answers nothing at all, and every chapter would start after the full wait.
    const spare = local !== null || onCloud(book.id, index);
    lines = await api<Lines>(`/api/books/${book.id}/chapters/${index}/lines`, spare ? { timeoutMs: SPARE_WAIT_MS } : {});
  } catch (err) {
    if (!(err instanceof HttpError) || err.code !== "network") throw err;
    // The laptop cannot be reached: the copy on the phone, else one kept only in
    // the cloud (fetched back here; a failure says why, as HttpError(0, <why>)).
    if (!local && onCloud(book.id, index)) local = await fetchFromCloud(book.id, index);
    if (!local) throw err;
    lines = local.lines;
    offline = true;
  }
  if (my !== seq) return;
  const chapter = book.chapters.find((c) => c.index === index);
  const useLocal = Boolean(local && local.lines.signature === lines.signature);
  // This chapter resumes at the listening place if that is where it is.
  const pos = await getPosition(book.id, "listening");
  const resumed = pos && pos.chapter === index ? (pos.seconds ?? paragraphStart(lines.runs, pos.paragraph)) : 0;
  const asked = typeof opts.at === "function" ? opts.at(lines) : opts.at;
  const onward = asked === null; // nothing to play here: the next chapter
  const at = typeof asked === "number" && Number.isFinite(asked) ? Math.max(0, asked) : resumed;
  if (my !== seq) return;
  // Following starts here, after the chapter left has stored its place (as the listening
  // place only: the reader is elsewhere) and once this one can open: else the reading
  // place would be set to the voice left, and stay there if this chapter cannot open.
  if (opts.follow) followEvent(book.id, "listen");
  const title = chapter ? chapterTitle(chapter) : String(index);
  const now: Now = { book, index, title, lines, source: useLocal ? "local" : "stream", offline };
  set({ now, currentTime: at, duration: lines.seconds || 0, loading: true });
  if (opening?.seq === my) opening = null; // from here, state.now says it
  // Opening a chapter moves the listening place to it, before any audio has played
  // (unless nothing plays here: the next chapter's opening, or the hold there, says where).
  if (!onward && (opts.at !== undefined || !pos || pos.chapter !== index)) place(now, at, true).catch(() => {});
  if (!offline) autoDownload(book, index).catch(() => {});
  else fetchAheadFromCloud(book, index).catch(() => {}); // chapters kept only in the cloud come back
  restore = { seq: my, at, play: Boolean(opts.autoplay) && !onward };
  p.replace(useLocal ? { uri: local!.uri } : streamSource(book.id, index, lines.signature));
  p.setActiveForLockScreen(
    true,
    { title, artist: book.title },
    { showSeekBackward: true, showSeekForward: true, seekBackwardIntervalSeconds: 15, seekForwardIntervalSeconds: 15 },
  );
  schedulePoll();
  if (onward) await openNeighbour("next", { autoplay: opts.autoplay, follow: opts.follow });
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
export function markPending(book: string, chapter: number) {
  const now = state.now;
  if (!now || now.book.id !== book || now.index !== chapter) return;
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
 * Stores where the audio is now: while it plays, the last store can be a few seconds
 * behind. Silent, it stores only over its own position (see place).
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
    const from = heldPosition(state.now.book.id, "listening")?.updated ?? 0;
    restore = { ...restore, at, play: restore.play || play, movedAt: Math.max(Date.now(), from) };
    set({ currentTime: restore.at });
    return;
  }
  const my = seq;
  const end = player.duration > 0 ? player.duration - 0.1 : t;
  const to = Math.max(0, Math.min(t, end));
  await jump(to);
  if (my !== seq) return;
  if (play) {
    if (!player.playing) stretch = null; // whatever silenced it, this is the listener's own start
    pausing = false; // a pause the player had not reported yet is over too
    player.play();
  }
  savePosition(true, false, to);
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

/**
 * Listening from a place in a chapter (the reader: its headphone button, "listen from
 * here", "listen from this page", the contents; a chapter tapped in a list): plays
 * `book`'s chapter from `at` seconds, and the reader follows the voice. Without `at` it
 * goes on at the listening place if that is in this chapter, else from its start. The
 * chapter must have audio here (see audioState); one that is open already is only moved in.
 */
export async function listen(book: BookRef, index: number, at?: StartAt): Promise<void> {
  await replaceOther(book.id);
  const now = state.now;
  if (now && player && now.book.id === book.id && now.index === index && !state.held) {
    const asked = typeof at === "function" ? at(now.lines) : at;
    if (asked === null) return openNeighbour("next", { autoplay: true, follow: true });
    followEvent(book.id, "listen");
    if (asked !== undefined) await moveTo(asked, true);
    else if (!player.playing) toggle();
    return;
  }
  await openChapter(book, index, { autoplay: true, at, follow: true });
}

/**
 * Listening was asked for a chapter without audio (see audioState): playing stops there
 * and says why, the reader following it; it goes on by itself once the chapter is
 * rendered when that is under way.
 */
export async function holdAt(book: BookRef, index: number, st: AudioState): Promise<void> {
  await replaceOther(book.id);
  const now = state.now;
  if (now && now.book.id === book.id && now.index !== index) {
    // Another chapter of the book is loaded: its place is stored (before the reader
    // follows: as the listening place only), and it is let go. Loaded, the reader would
    // follow its voice instead of the chapter held, and its pause would be stored as the
    // reading place too.
    await savePlace().catch(() => {});
    const still = state.now;
    if (still && still.book.id === now.book.id && still.index === now.index) unload();
  } else silence();
  followEvent(book.id, "listen");
  hold(book, index, st, true);
}

/** One player: another book loaded is stopped first, its listening place kept. */
async function replaceOther(id: string) {
  const other = state.now ?? state.held;
  if (!other || other.book.id === id) return;
  await savePlace().catch(() => {});
  if ((state.now ?? state.held)?.book.id !== id) stop();
}

/**
 * Listening where the book's voice was last (the continue card): its listening place,
 * else its reading place. A chapter without audio there is held with its reason, for
 * the reader to show. `offline`: the laptop cannot be reached.
 */
export async function resume(book: BookRef, offline: boolean): Promise<void> {
  const pos = (await getPosition(book.id, "listening")) ?? (await getPosition(book.id, "reading"));
  const c = book.chapters.find((x) => x.index === pos?.chapter) ?? book.chapters[0];
  if (!c) return;
  const st = audioState(book, c, offline, playableIndexes(book.id));
  if (st.kind !== "play") return holdAt(book, c.index, st);
  await replaceOther(book.id);
  const now = state.now;
  if (now && player && now.book.id === book.id && now.index === c.index && !state.held) {
    followEvent(book.id, "listen");
    if (!player.playing) toggle();
    return;
  }
  // Its second; a place without one (the reading place, a book only read so far) starts
  // at the first line of its paragraph, not at the chapter's start.
  const at: StartAt | undefined =
    pos && pos.chapter === c.index
      ? (pos.seconds ?? ((lines: Lines) => paragraphStart(lines.runs, pos.paragraph)))
      : undefined;
  await openChapter(book, c.index, { autoplay: true, at, follow: true });
}

/** To `t` in the chapter open, and plays from there. */
export function playFrom(t: number): Promise<void> {
  return moveTo(t, true);
}

/** To the start of a line of the chapter open (the long-press menu's line, the panel). */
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

/** Sets the speed (0.75x to 2x in 0.05x steps, decision 10). */
export function setRate(value: number) {
  const rate = validRate(value);
  if (rate === state.rate) return;
  player?.setPlaybackRate(rate);
  set({ rate });
  AsyncStorage.setItem(RATE_KEY, String(rate));
}

/**
 * Stores where the audio is, then stops (the listen panel's Stop, the mini bar's close):
 * stop() alone forgets the chapter at once, and the pause's report then stores nothing,
 * so the place could be a few seconds behind. A chapter opened meanwhile is left playing.
 */
export async function stopHere(): Promise<void> {
  const closing = state.now;
  if (!closing) return stop(); // only a chapter waited for: nothing to store
  await savePlace().catch(() => {});
  // The same chapter, not the same object: lines refreshed meanwhile replace it.
  const now = state.now;
  if (now && now.book.id === closing.book.id && now.index === closing.index) stop();
}

/** Stops and forgets the chapter (unpairing, a book deleted; see also stopHere). */
export function stop() {
  unload();
  if (waitTimer) clearTimeout(waitTimer);
  waitTimer = null;
  set({ sleep: SLEEP_OFF, follow: null, held: null });
}

/** Lets go of the chapter loaded, keeping what playing waits for and the following. */
function unload() {
  seq++;
  restore = null;
  if (player) {
    player.pause();
    player.clearLockScreenControls();
    // Let go of the source too: a paused stream keeps its connection, and with it the
    // chapter file open on the laptop, which then cannot move the book to its trash.
    player.replace(null);
  }
  set({ now: null, playing: false, currentTime: 0, duration: 0 });
}

AppState.addEventListener("change", (s) => {
  if (s !== "active") savePosition(true, true);
});
