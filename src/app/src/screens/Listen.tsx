// Listening inside the reader, its controls (R2a): the listen bar in the page's bottom
// row, the listen panel it opens, the floating window shown once the user reads away from
// the voice (shrinking to a headphone bubble at the edge), what a chapter without audio
// says, the long-press menu, and "flag this line". All in the reader's theme. The rules
// are in listen.ts; the one player is player.ts.
import { useEffect, useRef, useState } from "react";
import { PanResponder, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";

import { api, HttpError } from "../api";
import { clock, speakerName } from "../format";
import { minSec, SLEEP_MINUTES, sleepLeft, tagColour, type Sleep, type SleepChoice } from "../follow";
import { useI18n } from "../i18n";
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
  nextLine,
  openNeighbour,
  pause,
  previousLine,
  seekBy,
  seekTo,
  setRate,
  setSleep,
  stopHere,
  toggle,
  usePlayer,
  usePlayerWith,
  type Held,
  type PlayerState,
} from "../player";
import { font } from "../theme";
import type { Book, Lines, Run, Unit } from "../types";
import { Chip, Sheet, Slider, tone, ui, type Look } from "./readerUi";

// --- drawn marks -----------------------------------------------------------------------------

/** A headphone, drawn: the system fonts are not sure to have one. */
export function Headphone({ colour, size = 20 }: { colour: string; size?: number }) {
  const band = Math.max(1.5, size * 0.09);
  return (
    <View style={{ width: size, height: size }}>
      <View
        style={{
          position: "absolute",
          left: size * 0.12,
          right: size * 0.12,
          top: size * 0.1,
          height: size * 0.62,
          borderTopLeftRadius: size * 0.4,
          borderTopRightRadius: size * 0.4,
          borderWidth: band,
          borderBottomWidth: 0,
          borderColor: colour,
        }}
      />
      <View style={[draw.cup, { left: size * 0.06, width: size * 0.26, height: size * 0.4, backgroundColor: colour }]} />
      <View style={[draw.cup, { right: size * 0.06, width: size * 0.26, height: size * 0.4, backgroundColor: colour }]} />
    </View>
  );
}

const RING_DOTS = 20;

/** How far through the chapter, as a ring of dots: only this redraws twice a second. */
function Ring({ look, size = 22 }: { look: Look; size?: number }) {
  const { t } = useI18n();
  const p = usePlayerWith(ringOf);
  const done = Math.round(p * RING_DOTS);
  const r = size / 2 - 2;
  return (
    <View
      accessible
      accessibilityLabel={t("listenRing", { n: Math.round(p * 100) })}
      style={{ width: size, height: size }}
    >
      {Array.from({ length: RING_DOTS }, (_, k) => {
        const a = (k / RING_DOTS) * 2 * Math.PI - Math.PI / 2;
        return (
          <View
            key={k}
            style={[
              draw.dot,
              {
                left: size / 2 + r * Math.cos(a) - 1.5,
                top: size / 2 + r * Math.sin(a) - 1.5,
                backgroundColor: k < done ? look.accent : look.rule,
              },
            ]}
          />
        );
      })}
    </View>
  );
}

// Picks for usePlayerWith: module-level, so they stay the same functions.
const ringOf = (s: PlayerState) => {
  const d = s.duration || s.now?.lines.seconds || 0;
  return d > 0 ? Math.round(Math.min(1, s.currentTime / d) * RING_DOTS) / RING_DOTS : 0;
};
const playingOf = (s: PlayerState) => s.playing;

// --- the listen bar ------------------------------------------------------------------------------

type BarProps = {
  look: Look;
  /** This book is loaded: its speaker now. Another book: its title, and going to it. */
  other: { id: string; title: string } | null;
  speaker: string; // the speaker's name of what is read now; "" none
  loaded: boolean; // a chapter is loaded (not only one waited for)
  onOpen: () => void;
  onGoTo: (id: string) => void;
};

/** In the page's bottom row: play or pause, who speaks now, and the chapter's progress. */
export function ListenBar({ look, other, speaker, loaded, onOpen, onGoTo }: BarProps) {
  const { t } = useI18n();
  const playing = usePlayerWith(playingOf);
  const button = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={playing ? t("playPause") : t("playPlay")}
      disabled={!loaded}
      onPress={toggle}
      hitSlop={8}
      style={({ pressed }) => [
        bar.play,
        { backgroundColor: look.wash },
        pressed && ui.pressed,
        !loaded && ui.disabled,
      ]}
    >
      <Text style={[bar.playText, { color: look.accent }]}>{playing ? "❚❚" : "▶"}</Text>
    </Pressable>
  );
  if (other)
    return (
      <View style={bar.row}>
        {button}
        <Text numberOfLines={1} style={[bar.text, ui.grow, { color: look.muted }]}>
          {t("listenOther", { title: other.title })}
        </Text>
        <Pressable accessibilityRole="button" onPress={() => onGoTo(other.id)} hitSlop={8}>
          <Text style={[bar.text, bar.link, { color: look.accent }]}>{t("listenGoTo")} ›</Text>
        </Pressable>
      </View>
    );
  return (
    <View style={bar.row}>
      {button}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("listenControls")}
        onPress={onOpen}
        hitSlop={6}
        style={({ pressed }) => [bar.open, pressed && ui.pressed]}
      >
        <Text numberOfLines={1} style={[bar.text, ui.grow, { color: look.muted }]}>
          {speaker}
        </Text>
        {loaded ? <Ring look={look} /> : null}
      </Pressable>
    </View>
  );
}

// --- the listen panel ---------------------------------------------------------------------------

type PanelProps = {
  look: Look;
  lines: Lines | null;
  run: Run | null; // the line being read
  onFlag: (run: Run) => void;
  onClose: () => void;
};

/**
 * Every control of the player, over the reader: the place in the chapter, a step back or
 * on, the line before or after, the chapter before or after, the speed, the sleep timer,
 * where the audio comes from, flagging the line being read, and stopping.
 */
export function ListenPanel({ look, lines, run, onFlag, onClose }: PanelProps) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const p = usePlayer();
  const [drag, setDrag] = useState<number | null>(null);
  const [speed, setSpeed] = useState<number | null>(null);
  const [error, setError] = useState("");
  const now = p.now;
  if (!now) return null;
  const duration = p.duration || now.lines.seconds || 0;
  const time = drag !== null ? drag * duration : p.currentTime;
  const rate = speed !== null ? rateAt(speed) : p.rate;
  const go = async (side: "prev" | "next") => {
    setError("");
    try {
      await openNeighbour(side, { autoplay: p.playing });
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    }
  };
  const key = (label: string, onPress: () => void, shown?: string, on?: boolean) => (
    <Chip look={look} label={label} shown={shown} on={on} onPress={onPress} style={panel.key} />
  );
  return (
    <Sheet look={look} title={now.title} onClose={onClose}>
      <ScrollView style={panel.body} contentContainerStyle={panel.list}>
        <Text numberOfLines={1} style={[ui.small, { color: look.muted }]}>
          {now.book.title} · {now.source === "local" ? t("playLocal") : t("playStream")}
        </Text>
        {lines?.pending ? <Text style={[ui.small, { color: look.muted }]}>{t("playPending")}</Text> : null}
        <Slider
          look={look}
          label={t("playSeek")}
          text={`${clock(time)} / ${clock(duration)}`}
          value={duration > 0 ? time / duration : 0}
          step={duration > 0 ? 15 / duration : 0.01}
          onDrag={setDrag}
          onPick={(f) => seekTo(f * duration)}
        />
        <View style={panel.times}>
          <Text style={[ui.small, { color: look.muted }]}>{clock(time)}</Text>
          <Text style={[ui.small, { color: look.muted }]}>{clock(duration)}</Text>
        </View>
        <View style={panel.row}>
          {key(t("playPrevSentence"), previousLine, "|‹")}
          {key(t("playBack15"), () => seekBy(-15))}
          {key(p.playing ? t("playPause") : t("playPlay"), toggle, p.playing ? "❚❚" : "▶", true)}
          {key(t("playFwd15"), () => seekBy(15))}
          {key(t("playNextSentence"), nextLine, "›|")}
        </View>
        <View style={panel.row}>
          <Chip look={look} label={t("playPrev")} onPress={() => go("prev")} style={ui.grow} />
          <Chip look={look} label={t("playNext")} onPress={() => go("next")} style={ui.grow} />
        </View>
        <View style={panel.speed}>
          <Text style={[panel.label, { color: look.muted }]}>{t("playSpeed")}</Text>
          <View style={ui.grow}>
            <Slider
              look={look}
              label={t("playSpeed")}
              text={rateText(rate)}
              value={rateFraction(rate)}
              step={RATE_STEP / (RATE_MAX - RATE_MIN)}
              onDrag={setSpeed}
              onPick={(f) => setRate(rateAt(f))}
            />
          </View>
          {/* The value, which is also the way back to normal speed. */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${rateText(rate)}. ${t("listenRateReset")}`}
            onPress={() => setRate(1)}
            hitSlop={8}
            style={panel.rate}
          >
            <Text style={[panel.rateText, { color: rate === 1 ? look.ink : look.accent }]}>{rateText(rate)}</Text>
          </Pressable>
        </View>
        <SleepChoices look={look} sleep={p.sleep} />
        <View style={panel.row}>
          {!now.offline && run ? (
            <Chip
              look={look}
              label={t("playFlag")}
              onPress={() => {
                pause();
                onFlag(run);
              }}
            />
          ) : null}
          <Chip
            look={look}
            label={t("listenStop")}
            onPress={() => {
              stopHere().catch(() => {});
              onClose();
            }}
          />
        </View>
        {error ? <Text style={[ui.small, { color: look.warn }]}>{error}</Text> : null}
      </ScrollView>
    </Sheet>
  );
}

function SleepChoices({ look, sleep }: { look: Look; sleep: Sleep }) {
  const { t } = useI18n();
  const choices: { choice: SleepChoice; label: string; on: boolean }[] = [
    { choice: "off", label: t("sleepOff"), on: sleep.kind === "off" },
    ...SLEEP_MINUTES.map((n) => ({
      choice: n as SleepChoice,
      label: t("sleepMinutes", { n }),
      on: sleep.kind === "time" && sleep.minutes === n,
    })),
    { choice: "chapter", label: t("sleepChapterEnd"), on: sleep.kind === "chapter" },
  ];
  return (
    <View style={panel.sleep}>
      <Text style={[panel.label, { color: look.muted }]}>{t("playSleep")}</Text>
      <View style={panel.choices}>
        {choices.map(({ choice, label, on }) => (
          <Chip key={String(choice)} look={look} label={label} on={on} onPress={() => setSleep(choice)} />
        ))}
      </View>
      <SleepNote look={look} sleep={sleep} />
    </View>
  );
}

/** What the sleep timer is doing, counting down while it is timed. */
function SleepNote({ look, sleep }: { look: Look; sleep: Sleep }) {
  const { t } = useI18n();
  const [, redraw] = useState(0);
  useEffect(() => {
    if (sleep.kind !== "time") return;
    const timer = setInterval(() => {
      checkSleep(); // a paused player reports nothing: the timer runs out here
      redraw((n) => n + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [sleep]);
  if (sleep.kind === "off") return null;
  return (
    <Text style={[ui.small, { color: look.muted }]}>
      {sleep.kind === "chapter"
        ? t("sleepAtChapterEnd")
        : t("sleepLeft", { time: minSec(sleepLeft(sleep, Date.now())) })}
    </Text>
  );
}

// --- the floating window ------------------------------------------------------------------------

const BUBBLE = 48;

type FloatProps = {
  look: Look;
  book: string;
  state: Extract<Follow, { mode: "away" }>;
  onBack: () => void; // back to the voice
  onHere: () => void; // listen from this page
};

/**
 * Shown once the user reads away from the voice: the audio goes on, and this offers to
 * go back to it or to listen from the page read now. After a few seconds unused it
 * shrinks to a headphone bubble at the edge, which can be dragged along it and opens it
 * again when tapped. It takes no touches outside itself.
 */
export function FloatWindow({ look, book, state, onBack, onHere }: FloatProps) {
  const { t } = useI18n();
  const { height, width } = useWindowDimensions();
  const [spot, setSpot] = useState({ edge: "right" as "left" | "right", y: Math.round(height * 0.55) });
  const [moving, setMoving] = useState<{ x: number; y: number } | null>(null);
  const from = useRef(spot);
  from.current = spot;
  const limits = useRef({ min: 60, max: height - 160, width });
  limits.current = { min: 60, max: height - 160, width };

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
          style={[float.bubble, place, { backgroundColor: look.paper, borderColor: look.rule }]}
          {...pan.panHandlers}
        >
          <Headphone colour={look.accent} size={22} />
        </View>
      </View>
    );
  }
  return (
    <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, float.holder]}>
      <View style={[float.window, { backgroundColor: look.paper, borderColor: look.rule, shadowColor: look.ink }]}>
        <Headphone colour={look.accent} size={18} />
        <Chip look={look} on label={t("floatBack")} onPress={onBack} style={ui.grow} />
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
};

/**
 * Playing stopped before a chapter without audio: why, and what can be done about it,
 * by its state. While it is being rendered it waits, and goes on by itself.
 */
export function AudioCard({ look, held, name, book, onStudio }: CardProps) {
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
    <View style={[card.box, { backgroundColor: look.paper, borderColor: look.rule }]}>
      <Text accessibilityLiveRegion="polite" style={[card.text, { color: look.ink }]}>
        {message}
      </Text>
      {cost && cost.peak > 0 ? (
        <Text style={[ui.small, { color: look.muted }]}>
          {estimateText(t, cost)}
        </Text>
      ) : null}
      {cost && book?.attribution.other_model ? (
        // Not the one now chosen: say so.
        <Text style={[ui.small, { color: look.muted }]}>{modelLine(t, bookModel(book.attribution))}</Text>
      ) : null}
      <View style={card.row}>
        {st.kind === "unrendered" && st.offer ? (
          <Chip
            look={look}
            on
            disabled={busy}
            label={t("renderNext")}
            onPress={() => post(`/api/books/${id}/chapters/${held.index}/render-next`)}
          />
        ) : null}
        {st.kind === "unanalysed" ? (
          <Chip
            look={look}
            on
            disabled={busy}
            label={t("attribStart")}
            onPress={() => post(`/api/books/${id}/attribution`, { action: "start", chapters: null, offpeak: false })}
          />
        ) : null}
        {st.kind === "approval" ? <Chip look={look} on label={t("audioStudio")} onPress={onStudio} /> : null}
        <Chip look={look} label={t("audioClose")} onPress={dropHeld} />
      </View>
      {error ? <Text style={[ui.small, { color: look.warn }]}>{error}</Text> : null}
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
      <Text numberOfLines={2} style={[hold.excerpt, { color: look.muted }]}>
        {excerpt}
      </Text>
      <View style={card.row}>
        {canListen ? <Chip look={look} on label={t("listenFromHere")} onPress={onListen} /> : null}
        <Chip
          look={look}
          label={marked ? t("readBookmarkRemove") : t("holdBookmark")}
          on={marked}
          onPress={onMark}
        />
        <Chip look={look} label={t("holdCopy")} onPress={onCopy} />
        {canFlag ? <Chip look={look} label={t("playFlag")} onPress={onFlag} /> : null}
      </View>
    </Sheet>
  );
}

// --- flagging a line ------------------------------------------------------------------------------

type FlagProps = { look: Look; book: string; chapter: number; lines: Lines; run: Run; onClose: () => void };

/** Something wrong with a line: record it again, or give a quote to another speaker. */
export function FlagSheet({ look, book, chapter, lines, run, onClose }: FlagProps) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState<Unit | null>(null);
  const units = run.units.filter((u) => u.kind !== "narration" || u.fixed);

  async function send(body: { unit: string; speaker?: string }) {
    setError("");
    try {
      await api(`/api/books/${book}/chapters/${chapter}/flag`, { method: "POST", body });
      setDone(true);
      markPending();
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    }
  }

  return (
    <Sheet look={look} title={t("flagTitle")} onClose={onClose}>
      <ScrollView style={panel.body} contentContainerStyle={panel.list}>
        <Text style={[hold.excerpt, { color: look.ink }]}>{run.text}</Text>
        {choosing ? (
          <View style={panel.choices}>
            {["narrator", ...lines.speakers].map((sid) => (
              <Chip
                key={sid}
                look={look}
                label={speakerName(lines, sid, t("narrator"))}
                on={sid === choosing.speaker}
                onPress={async () => {
                  const unit = choosing;
                  setChoosing(null);
                  await send({ unit: unit.key, speaker: sid });
                }}
              />
            ))}
            <Chip look={look} label={t("cancel")} onPress={() => setChoosing(null)} />
          </View>
        ) : (
          <View style={panel.choices}>
            <Chip look={look} on disabled={done} label={t("flagRetake")} onPress={() => send({ unit: run.key })} />
            {units.map((u) => (
              <Chip
                key={u.key}
                look={look}
                disabled={done}
                label={`${t("flagSpeaker")} ${speakerName(lines, u.speaker, t("narrator"))} ›`}
                onPress={() => setChoosing(u)}
              />
            ))}
          </View>
        )}
        {done ? <Text style={[ui.small, { color: look.muted }]}>{t("flagDone")}</Text> : null}
        {error ? <Text style={[ui.small, { color: look.warn }]}>{error}</Text> : null}
      </ScrollView>
    </Sheet>
  );
}

// --- colours of the mark ----------------------------------------------------------------------------

/**
 * The backgrounds of marked text: the sentence being read, and the rest of its line,
 * lighter. With speaker colours on, a character's lines are washed in that speaker's
 * colour (the narrator keeps the reader's accent). Only backgrounds: the layout stays.
 */
export function markColours(look: Look, speaker: string, speakerColours: boolean): { line: string; now: string } {
  const hue = speakerColours && speaker && speaker !== "narrator" ? tagColour(speaker).ink : look.accent;
  return { line: tone(hue, look.dark ? 0.12 : 0.07), now: tone(hue, look.dark ? 0.28 : 0.17) };
}

const draw = StyleSheet.create({
  cup: { position: "absolute", bottom: 0, borderRadius: 3 },
  dot: { position: "absolute", width: 3, height: 3, borderRadius: 1.5 },
});

const bar = StyleSheet.create({
  row: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10, minHeight: 24 },
  play: { width: 28, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  playText: { fontFamily: font.mono, fontSize: 11, lineHeight: 14 },
  open: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10, minHeight: 24 },
  text: { fontFamily: font.mono, fontSize: 11, lineHeight: 16 },
  link: { textDecorationLine: "underline" },
});

const panel = StyleSheet.create({
  body: { flexGrow: 0, flexShrink: 1 },
  list: { gap: 10 },
  times: { flexDirection: "row", justifyContent: "space-between", marginTop: -6 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  key: { flexGrow: 1, minWidth: 52, paddingHorizontal: 8 },
  speed: { flexDirection: "row", alignItems: "center", gap: 10 },
  label: { width: 64, fontFamily: font.mono, fontSize: 12 },
  rate: { minWidth: 56, minHeight: 40, alignItems: "center", justifyContent: "center" },
  rateText: { fontFamily: font.mono, fontSize: 14 },
  sleep: { gap: 8 },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});

const float = StyleSheet.create({
  holder: { justifyContent: "flex-end", paddingBottom: 56, paddingHorizontal: 12 },
  window: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 8,
    paddingLeft: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 6,
  },
  bubble: {
    position: "absolute",
    width: BUBBLE,
    height: BUBBLE,
    borderRadius: BUBBLE / 2,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    elevation: 6,
    shadowOpacity: 0.18,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
});

const card = StyleSheet.create({
  box: {
    marginHorizontal: 12,
    padding: 14,
    gap: 8,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    elevation: 6,
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
  },
  text: { fontFamily: font.mono, fontSize: 13, lineHeight: 20 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});

const hold = StyleSheet.create({
  excerpt: { fontSize: 15, lineHeight: 22 },
});
