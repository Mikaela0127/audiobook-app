// Listening inside the reader, its controls (R2a): the listening bar under the page (it opens
// the player, Player.tsx), the floating window shown once the user reads away from the voice
// (shrinking to a headphone bubble at the edge), what a chapter without audio says, the
// long-press menu, "flag this line", and the player's own small sheets (speed, sleep timer).
// All in the colours they are given. The rules are in listen.ts; the one player is player.ts.
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, PanResponder, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";

import { api, HttpError } from "../api";
import { clock, speakerName } from "../format";
import { minSec, SLEEP_MINUTES, sleepLeft, type Sleep, type SleepChoice } from "../follow";
import { useI18n } from "../i18n";
import { Icon } from "../icon";
import {
  alongEdge,
  analysisCost,
  bookModel,
  edgeOf,
  estimateText,
  floatLeft,
  RATE_MAX,
  RATE_MIN,
  RATE_STEP,
  rateAt,
  rateFraction,
  rateText,
  type Follow,
} from "../listen";
import { modelLine } from "../models";
import { errorText, isUnauthorised, useNav } from "../nav";
import {
  checkHeld,
  checkSleep,
  dropHeld,
  followEvent,
  getPlayerState,
  markPending,
  seekBy,
  setRate,
  setSleep,
  toggle,
  usePlayerWith,
  type Held,
  type PlayerState,
} from "../player";
import { font, radius, semibold, size, TOUCH } from "../theme";
import { NARRATOR_ID } from "../tokens";
import type { Book, Lines, Run, Unit } from "../types";
import { Avatar } from "../ui";
import { useLate } from "../useLate";
import { Chip, MenuRow, RoundButton, Sheet, Slider, Small, ui, type Look } from "./readerUi";

/** Small text beside fixed parts grows with the phone's text only this far. */
const CAP = 1.3;

// --- the listening bar -----------------------------------------------------------------------

// Picks for usePlayerWith: module-level, so they stay the same functions.
const percentOf = (s: PlayerState) => {
  const d = s.duration || s.now?.lines.seconds || 0;
  return d > 0 ? Math.round(Math.min(1, s.currentTime / d) * 100) : 0;
};
const placeOf = (s: PlayerState) => `${clock(s.currentTime)} / ${clock(s.duration || s.now?.lines.seconds || 0)}`;
const playingOf = (s: PlayerState) => s.playing;

/** The bar's height with the room around it: the page above is that much shorter while it shows. */
export const LISTEN_BAR = 92;

const loadingOf = (s: PlayerState) => s.loading && s.now !== null;

/** Play or pause on a disc of the accent, with a wait shown while the audio is on its way. */
export function PlayButton(props: {
  look: Look;
  playing: boolean;
  drawn: number;
  disabled?: boolean;
  /** The chapter itself is still being opened: nothing is loaded yet. */
  opening?: boolean;
  onPress: () => void;
}) {
  const { look, playing, drawn, disabled, opening, onPress } = props;
  const { t } = useI18n();
  const waiting = useLate(usePlayerWith(loadingOf) || Boolean(opening), 400); // a short one is not worth a flicker
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={playing ? t("playPause") : t("playPlay")}
      accessibilityState={{ disabled: Boolean(disabled), busy: waiting }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        bar.disc,
        { width: drawn, height: drawn, borderRadius: drawn / 2, backgroundColor: look.fill },
        pressed && ui.pressed,
        disabled && ui.disabled,
      ]}
    >
      {waiting ? (
        <ActivityIndicator color={look.onFill} />
      ) : (
        <Icon name={playing ? "pause" : "play"} colour={look.onFill} size={Math.round(drawn * 0.46)} />
      )}
    </Pressable>
  );
}

type BarProps = {
  look: Look;
  /** Another book is loaded: its title, and going to it. */
  other: { id: string; title: string } | null;
  speaker: { id: string; name: string } | null; // of what is read now
  loaded: boolean; // a chapter is loaded (not only one waited for)
  onOpen: () => void;
  onGoTo: (id: string) => void;
  onDisplay: () => void;
};

/** Under the page: who speaks now, where in the chapter, back 15 seconds, play or pause, and the display settings. */
export function ListenBar({ look, other, speaker, loaded, onOpen, onGoTo, onDisplay }: BarProps) {
  const { t } = useI18n();
  const playing = usePlayerWith(playingOf);
  const box = [bar.box, { backgroundColor: look.surface, borderColor: look.edge, shadowColor: look.shadow }];
  const play = <PlayButton look={look} playing={playing} drawn={46} disabled={!loaded} onPress={toggle} />;
  if (other)
    return (
      <View style={[box, bar.alone]}>
        <View style={bar.row}>
          <Text numberOfLines={2} maxFontSizeMultiplier={CAP} style={[bar.name, ui.grow, { fontFamily: look.face, fontWeight: semibold(look.face), color: look.ink }]}>
            {t("listenOther", { title: other.title })}
          </Text>
          <Chip look={look} label={t("listenGoTo")} onPress={() => onGoTo(other.id)} />
          {play}
        </View>
      </View>
    );
  const name = speaker?.name ?? (loaded ? t("narrator") : t("miniWaiting"));
  return (
    <View style={box}>
      <View style={bar.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${name}. ${t("listenControls")}`}
          onPress={onOpen}
          disabled={!loaded}
          style={({ pressed }) => [bar.open, pressed && ui.pressed]}
        >
          {loaded ? <Avatar id={speaker?.id ?? NARRATOR_ID} name={name} dark={look.dark} /> : null}
          <View style={ui.grow}>
            <Text numberOfLines={1} maxFontSizeMultiplier={CAP} style={[bar.name, { fontFamily: look.face, fontWeight: semibold(look.face), color: look.ink }]}>
              {name}
            </Text>
            {loaded ? <Time look={look} /> : null}
          </View>
        </Pressable>
        {loaded ? <JumpButton look={look} side={-1} /> : null}
        {play}
        <RoundButton look={look} icon="text" label={t("readSettings")} colour={look.muted} onPress={onDisplay} />
      </View>
      {loaded ? <Along look={look} /> : <View style={bar.track} />}
    </View>
  );
}

/** Only these two redraw with the time. */
function Time({ look }: { look: Look }) {
  const text = usePlayerWith(placeOf);
  return (
    <Text numberOfLines={1} maxFontSizeMultiplier={CAP} style={[ui.number, { color: look.muted }]}>
      {text}
    </Text>
  );
}

function Along({ look }: { look: Look }) {
  const { t } = useI18n();
  const percent = usePlayerWith(percentOf);
  return (
    <View accessible accessibilityLabel={t("listenRing", { n: percent })} style={[bar.track, { backgroundColor: look.control }]}>
      <View style={[bar.fill, { width: `${percent}%`, backgroundColor: look.fill }]} />
    </View>
  );
}

/** The round arrow with its 15 in it. The control around it carries the label. */
export function JumpIcon({ side, colour, size: drawn }: { side: -1 | 1; colour: string; size: number }) {
  return (
    <View pointerEvents="none">
      <Icon name={side < 0 ? "jumpBack" : "jumpOn"} colour={colour} size={drawn} weight={1.6} />
      <View style={[StyleSheet.absoluteFill, bar.inArrow]}>
        <Text allowFontScaling={false} style={{ fontFamily: font.mono, fontWeight: semibold(font.mono), fontSize: Math.round(drawn * 0.3), color: colour }}>
          15
        </Text>
      </View>
    </View>
  );
}

/** Fifteen seconds back or on: the round arrow with the number in it. */
export function JumpButton({ look, side, drawn = 30, disabled }: { look: Look; side: -1 | 1; drawn?: number; disabled?: boolean }) {
  const { t } = useI18n();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(side < 0 ? "playBack15" : "playFwd15")}
      disabled={disabled}
      onPress={() => seekBy(15 * side)}
      style={({ pressed }) => [ui.round, pressed && ui.pressed, disabled && ui.disabled]}
    >
      <JumpIcon side={side} colour={look.ink} size={drawn} />
    </Pressable>
  );
}

// --- the player's sheets -----------------------------------------------------------------------

const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];

/** The speed: a slider in steps of 0.05, and the speeds most used. */
export function SpeedSheet({ look, onClose }: { look: Look; onClose: () => void }) {
  const { t } = useI18n();
  const set = usePlayerWith((s: PlayerState) => s.rate);
  const [drag, setDrag] = useState<number | null>(null);
  const rate = drag !== null ? rateAt(drag) : set;
  return (
    <Sheet look={look} title={t("playSpeed")} onClose={onClose}>
      <Text style={[sheet.rate, { color: look.ink }]}>{rateText(rate)}</Text>
      <Slider
        look={look}
        label={t("playSpeed")}
        text={rateText(rate)}
        value={drag ?? rateFraction(rate)}
        step={RATE_STEP / (RATE_MAX - RATE_MIN)}
        onDrag={setDrag}
        onPick={(f) => setRate(rateAt(f))}
      />
      <View style={ui.chips}>
        {RATES.map((r) => (
          <Chip
            key={r}
            look={look}
            label={r === 1 && rate !== 1 ? `${rateText(r)}. ${t("listenRateReset")}` : rateText(r)}
            shown={rateText(r)}
            on={rate === r}
            onPress={() => setRate(r)}
            style={sheet.speed}
          />
        ))}
      </View>
    </Sheet>
  );
}

/** The sleep timer: off, so many minutes, or the end of the chapter. */
export function SleepSheet({ look, onClose }: { look: Look; onClose: () => void }) {
  const { t } = useI18n();
  const sleep = usePlayerWith((s: PlayerState) => s.sleep);
  const choices: { choice: SleepChoice; label: string; on: boolean }[] = [
    { choice: "off", label: t("sleepOff"), on: sleep.kind === "off" },
    ...SLEEP_MINUTES.map((n) => ({
      choice: n as SleepChoice,
      label: t("sleepMinutes", { n }),
      on: sleep.kind === "time" && sleep.minutes === n,
    })),
    { choice: "chapter", label: t("sleepChapterEnd"), on: sleep.kind === "chapter" },
  ];
  const left = useSleepLeft(sleep);
  return (
    <Sheet look={look} title={t("playSleep")} onClose={onClose}>
      {sleep.kind === "off" ? null : (
        <Small look={look}>{sleep.kind === "chapter" ? t("sleepAtChapterEnd") : t("sleepLeft", { time: left })}</Small>
      )}
      <ScrollView style={sheet.body}>
        {choices.map(({ choice, label, on }, i) => (
          <MenuRow
            key={String(choice)}
            look={look}
            label={label}
            on={on}
            last={i === choices.length - 1}
            onPress={() => {
              setSleep(choice);
              onClose();
            }}
          />
        ))}
      </ScrollView>
    </Sheet>
  );
}

/** What a timed sleep has left, counting down; "" when it is not timed. */
export function useSleepLeft(sleep: Sleep): string {
  const [, redraw] = useState(0);
  useEffect(() => {
    if (sleep.kind !== "time") return;
    const timer = setInterval(() => {
      checkSleep(); // a paused player reports nothing: the timer runs out here
      redraw((n) => n + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [sleep]);
  return sleep.kind === "time" ? minSec(sleepLeft(sleep, Date.now())) : "";
}

// --- the floating window ------------------------------------------------------------------------

const BUBBLE = 48;

type FloatProps = {
  look: Look;
  book: string;
  state: Extract<Follow, { mode: "away" }>;
  low: number; // how much of the bottom the rows under the page take
  onBack: () => void; // back to the voice
  onHere: () => void; // listen from this page
};

/**
 * Shown once the user reads away from the voice: the audio goes on, and this offers to
 * go back to it or to listen from the page read now. After a few seconds unused it
 * shrinks to a headphone bubble at the edge, which can be dragged along it and opens it
 * again when tapped. It takes no touches outside itself.
 */
export function FloatWindow({ look, book, state, low, onBack, onHere }: FloatProps) {
  const { t } = useI18n();
  const { height, width } = useWindowDimensions();
  const [spot, setSpot] = useState({ edge: "right" as "left" | "right", y: Math.round(height * 0.55) });
  const [moving, setMoving] = useState<{ x: number; y: number } | null>(null);
  const from = useRef(spot);
  from.current = spot;
  const limits = useRef({ min: 60, max: height - 120 - low, width });
  limits.current = { min: 60, max: height - 120 - low, width };

  // Open: shrinks when its time is up (counted again from each reading move).
  useEffect(() => {
    if (state.float !== "open") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      timer = setTimeout(() => {
        followEvent(book, "shrink");
        // A timer can fire a little before its time by Date.now() (Android runs timers
        // by frame time): then nothing shrank and nothing redraws, so wait the rest.
        const f = getPlayerState().follow;
        if (f?.book === book && f.state === state) arm();
      }, floatLeft(state, Date.now()));
    };
    arm();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [book, state]);

  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderMove: (_e, g) => {
        const { min, max } = limits.current;
        setMoving({ x: g.moveX, y: alongEdge(from.current.y, g.dy, min, max) });
      },
      onPanResponderRelease: (_e, g) => {
        setMoving(null);
        if (Math.abs(g.dx) < 8 && Math.abs(g.dy) < 8) return followEvent(book, "bubble"); // a tap
        const { min, max, width: w } = limits.current;
        setSpot({ edge: edgeOf(g.moveX, w), y: alongEdge(from.current.y, g.dy, min, max) });
      },
      onPanResponderTerminate: () => setMoving(null),
    }),
  ).current;

  if (state.float === "bubble") {
    const place = moving
      ? { top: moving.y, left: Math.min(width - BUBBLE, Math.max(0, moving.x - BUBBLE / 2)) }
      : spot.edge === "left"
        ? { top: spot.y, left: 6 }
        : { top: spot.y, right: 6 };
    return (
      <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
        <View
          accessible
          accessibilityRole="button"
          accessibilityLabel={t("floatBubble")}
          onAccessibilityTap={() => followEvent(book, "bubble")}
          style={[float.bubble, place, { backgroundColor: look.surface, borderColor: look.edge, shadowColor: look.shadow }]}
          {...pan.panHandlers}
        >
          <Icon name="listen" colour={look.accent} size={22} />
        </View>
      </View>
    );
  }
  return (
    <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, float.holder, { paddingBottom: low + 8 }]}>
      <View style={[float.window, { backgroundColor: look.surface, borderColor: look.edge, shadowColor: look.shadow }]}>
        <Icon name="listen" colour={look.accent} size={20} />
        <Chip look={look} main label={t("floatBack")} onPress={onBack} style={ui.grow} />
        <Chip look={look} label={t("listenHere")} onPress={onHere} style={ui.grow} />
      </View>
    </View>
  );
}

// --- a chapter without audio -----------------------------------------------------------------------

type CardProps = {
  look: Look;
  held: Held;
  name: string; // the chapter's name
  book: Book | null; // the laptop's details: the cost of an analysis
  onStudio: () => void;
  /** Part of a page (the player), not floating over one. */
  flat?: boolean;
};

/**
 * Playing stopped before a chapter without audio: why, and what can be done about it,
 * by its state. While it is being rendered it waits, and goes on by itself.
 */
export function AudioCard({ look, held, name, book, onStudio, flat }: CardProps) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const st = held.state;
  const id = held.book.id;
  const post = async (path: string, body?: unknown) => {
    setError("");
    setBusy(true);
    try {
      await api(path, { method: "POST", body });
      await checkHeld(); // the chapter's new state: it waits from now on
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    } finally {
      setBusy(false);
    }
  };
  const message =
    st.kind === "rendering"
      ? t("audioRendering", { name })
      : st.kind === "queued"
        ? t("audioQueued", { name })
        : st.kind === "unanalysed"
          ? t("audioUnanalysed", { name })
          : st.kind === "analysing"
            ? t("audioAnalysing", { name })
            : st.kind === "approval"
              ? t("audioApproval")
              : st.kind === "offline"
                ? t("audioOffline", { name })
                : st.kind === "cloud"
                  ? t("audioCloud", { name, why: errorText(lang, new HttpError(0, st.code)) })
                  : t("audioUnrendered", { name });
  const cost = st.kind === "unanalysed" && book ? analysisCost(book.chapters, bookModel(book.attribution)) : null;
  return (
    <View style={[card.box, !flat && lifted, { backgroundColor: look.surface, borderColor: look.edge, shadowColor: look.shadow }]}>
      <Text accessibilityLiveRegion="polite" style={[card.text, { fontFamily: look.face, color: look.ink }]}>
        {message}
      </Text>
      {cost && cost.peak > 0 ? (
        <Small look={look}>{estimateText(t, cost)}</Small>
      ) : null}
      {cost && book?.attribution.other_model ? (
        // Not the one now chosen: say so.
        <Small look={look}>{modelLine(t, bookModel(book.attribution))}</Small>
      ) : null}
      <View style={card.row}>
        {st.kind === "unrendered" && st.offer ? (
          <Chip
            look={look}
            main
            disabled={busy}
            label={t("renderNext")}
            onPress={() => post(`/api/books/${id}/chapters/${held.index}/render-next`)}
          />
        ) : null}
        {st.kind === "unanalysed" ? (
          <Chip
            look={look}
            main
            disabled={busy}
            label={t("attribStart")}
            onPress={() => post(`/api/books/${id}/attribution`, { action: "start", chapters: null, offpeak: false })}
          />
        ) : null}
        {st.kind === "approval" ? <Chip look={look} main label={t("audioStudio")} onPress={onStudio} /> : null}
        <Chip look={look} label={t("audioClose")} onPress={dropHeld} />
      </View>
      {error ? <Small look={look} warn live>{error}</Small> : null}
    </View>
  );
}

// --- the long-press menu --------------------------------------------------------------------------

type HoldProps = {
  look: Look;
  excerpt: string;
  canListen: boolean;
  canFlag: boolean;
  marked: boolean; // the paragraph has a bookmark
  onListen: () => void;
  onMark: () => void;
  onCopy: () => void; // the paragraph, as shown
  onFlag: () => void;
  onClose: () => void;
};

/** A long press on the text: listen from there, a bookmark, copy, and flagging a line with audio. */
export function HoldMenu(props: HoldProps) {
  const { look, excerpt, canListen, canFlag, marked, onListen, onMark, onCopy, onFlag, onClose } = props;
  const { t } = useI18n();
  return (
    <Sheet look={look} onClose={onClose}>
      <Text numberOfLines={2} style={[sheet.excerpt, { color: look.muted }]}>
        {excerpt}
      </Text>
      <ScrollView style={sheet.body}>
        {canListen ? <MenuRow look={look} icon="listen" label={t("listenFromHere")} onPress={onListen} /> : null}
        <MenuRow
          look={look}
          icon={marked ? "bookmarked" : "bookmark"}
          label={marked ? t("readBookmarkRemove") : t("holdBookmark")}
          onPress={onMark}
        />
        <MenuRow look={look} icon="copy" label={t("holdCopy")} last={!canFlag} onPress={onCopy} />
        {canFlag ? <MenuRow look={look} icon="flag" label={t("playFlag")} last onPress={onFlag} /> : null}
      </ScrollView>
    </Sheet>
  );
}

// --- flagging a line ------------------------------------------------------------------------------

/** The line as it was when it was chosen: the voice may go on into the next chapter meanwhile. */
export type Flagged = { run: Run; chapter: number; lines: Lines };
type FlagProps = { look: Look; book: string; flagged: Flagged; onClose: () => void };

/** Something wrong with a line: record it again, or give a quote to another speaker. */
export function FlagSheet({ look, book, flagged: { run, chapter, lines }, onClose }: FlagProps) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false); // each request makes a new take
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState<Unit | null>(null);
  const units = run.units.filter((u) => u.kind !== "narration" || u.fixed);

  async function send(body: { unit: string; speaker?: string }) {
    setError("");
    setBusy(true);
    try {
      await api(`/api/books/${book}/chapters/${chapter}/flag`, { method: "POST", body });
      setDone(true);
      markPending(book, chapter);
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet look={look} title={t("flagTitle")} onClose={onClose}>
      <ScrollView style={sheet.body} contentContainerStyle={sheet.list}>
        <Text style={[sheet.excerpt, { color: look.ink }]}>{run.text}</Text>
        <View>
          {choosing ? (
            <>
              {[NARRATOR_ID, ...lines.speakers].map((sid) => {
                const name = speakerName(lines, sid, t("narrator"));
                return (
                  <MenuRow
                    key={sid}
                    look={look}
                    before={<Avatar id={sid} name={name} size={30} dark={look.dark} />}
                    label={name}
                    on={sid === choosing.speaker}
                    onPress={async () => {
                      const unit = choosing;
                      setChoosing(null);
                      await send({ unit: unit.key, speaker: sid });
                    }}
                  />
                );
              })}
              <MenuRow look={look} icon="back" label={t("cancel")} last onPress={() => setChoosing(null)} />
            </>
          ) : (
            <>
              <MenuRow
                look={look}
                icon="refresh"
                disabled={done || busy}
                label={t("flagRetake")}
                last={units.length === 0}
                onPress={() => send({ unit: run.key })}
              />
              {units.map((u, i) => {
                const name = speakerName(lines, u.speaker, t("narrator"));
                return (
                  <MenuRow
                    key={u.key}
                    look={look}
                    before={<Avatar id={u.speaker} name={name} size={30} dark={look.dark} />}
                    more
                    disabled={done || busy}
                    label={`${t("flagSpeaker")} ${name}`}
                    last={i === units.length - 1}
                    onPress={() => setChoosing(u)}
                  />
                );
              })}
            </>
          )}
        </View>
        {done ? <Small look={look} live>{t("flagDone")}</Small> : null}
        {error ? <Small look={look} warn live>{error}</Small> : null}
      </ScrollView>
    </Sheet>
  );
}

const lifted = { elevation: 6, shadowOpacity: 0.14, shadowRadius: 16, shadowOffset: { width: 0, height: 4 } };

const bar = StyleSheet.create({
  // Its height is fixed (LISTEN_BAR with the margins): a new speaker or a longer time never
  // changes the page's room.
  box: {
    height: LISTEN_BAR - 10,
    marginHorizontal: 12,
    marginTop: 2,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 11,
    justifyContent: "space-between",
    borderRadius: radius.surface,
    borderWidth: 1,
    ...lifted,
  },
  alone: { justifyContent: "center" }, // no progress under the row
  row: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 46 },
  open: { flex: 1, minHeight: TOUCH, flexDirection: "row", alignItems: "center", gap: 10 },
  name: { fontSize: size.control, lineHeight: 19 },
  track: { height: 3, borderRadius: radius.pill, overflow: "hidden" },
  fill: { height: 3, borderRadius: radius.pill },
  inArrow: { alignItems: "center", justifyContent: "center", paddingTop: 1 },
  disc: { alignItems: "center", justifyContent: "center" },
});

const sheet = StyleSheet.create({
  body: { flexGrow: 0, flexShrink: 1 },
  list: { gap: 10 },
  speed: { flexGrow: 1, flexBasis: "28%" }, // three in a row
  rate: { alignSelf: "center", fontFamily: font.mono, fontVariant: ["tabular-nums"], fontWeight: semibold(font.mono), fontSize: size.h1, lineHeight: 36 },
  excerpt: { fontSize: size.body, lineHeight: 23 },
});

const float = StyleSheet.create({
  holder: { justifyContent: "flex-end", paddingHorizontal: 12 },
  window: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 8,
    paddingLeft: 12,
    borderRadius: radius.panel,
    borderWidth: 1,
    ...lifted,
  },
  bubble: {
    position: "absolute",
    width: BUBBLE,
    height: BUBBLE,
    borderRadius: BUBBLE / 2,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    ...lifted,
  },
});

const card = StyleSheet.create({
  box: { marginHorizontal: 12, padding: 16, gap: 10, borderRadius: radius.surface, borderWidth: 1 },
  text: { fontSize: size.body, lineHeight: 23 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
