// The player: what is being said now, large, by whom, with the lines around it; the place in
// the chapter, and every control of the listening. It opens from the mini player over any tab,
// and from the reader's listening bar. It only shows and steers: playing itself is player.ts.
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { onBack } from "../back";
import { Cover, COVER_RATIO, useCover } from "../cover";
import { chapterLines } from "../chapters";
import { playableIndexes } from "../downloads";
import { useFont } from "../fontStore";
import { clock, speakerName } from "../format";
import { useI18n } from "../i18n";
import { Icon, type IconName } from "../icon";
import { audioState, chapterBeside, rateText } from "../listen";
import { appLook } from "../look";
import { errorText, isUnauthorised, useNav } from "../nav";
import {
  checkHeld,
  getPlayerState,
  holdAt,
  isOpening,
  listen,
  nextLine,
  openNeighbour,
  pause,
  playFrom,
  playLine,
  previousLine,
  refreshBook,
  seekTo,
  stopHere,
  toggle,
  usePlayerWith,
  type Now,
  type PlayerState,
} from "../player";
import { stopPreview } from "../preview";
import { useReaderSettings } from "../readerSettings";
import { writtenInTraditional } from "../script";
import { useTraditional } from "../scriptConvert";
import { beatAt, beatsOf, endOf, stretches, type Beat } from "../spokenLines";
import { font, makeStyles, radius, semibold, size, space, ThemeMode, TOUCH, useTheme } from "../theme";
import { NARRATOR_ID } from "../tokens";
import type { Book, Chapter } from "../types";
import { Avatar, IconButton, Segmented } from "../ui";
import { useChapterName } from "./Book";
import { AudioCard, FlagSheet, type Flagged, JumpButton, PlayButton, SleepSheet, SpeedSheet, useSleepLeft } from "./Listen";
import { MenuRow, RoundButton, Sheet, Slider, Small, ui, useStable, type Look } from "./readerUi";

/** Beside fixed parts, text grows with the phone's only this far; the line spoken grows more. */
const CAP = 1.3;
const LINE_CAP = 1.8;
/** The lines around the one spoken. */
const AROUND = { fontSize: 17, lineHeight: 26, padding: 6, gap: 12, avatar: 26 };

type View_ = "lines" | "cover" | "contents";
type Over = "speed" | "sleep" | "more" | null;

type PlayerProps = {
  onClose: () => void;
  /** To the text, at the voice. */
  onRead: () => void;
};

/** `dark`: over a reader whose page is dark or light by its own settings. */
export function Player({ dark, ...props }: PlayerProps & { dark?: boolean }) {
  const theme = useTheme();
  return (
    <ThemeMode dark={dark ?? theme.dark}>
      <PlayerPage {...props} />
    </ThemeMode>
  );
}

// Picks for usePlayerWith: module-level, so they stay the same functions.
const pickPage = (s: PlayerState) => ({ now: s.now, held: s.held, playing: s.playing, rate: s.rate, sleep: s.sleep });
const pickTime = (s: PlayerState) => ({ time: s.currentTime, duration: s.duration || s.now?.lines.seconds || 0 });

function PlayerPage({ onClose, onRead }: PlayerProps) {
  const styles = useStyles();
  const theme = useTheme();
  const look = useMemo(() => appLook(theme.dark, theme.body), [theme]);
  const { t, lang } = useI18n();
  const nav = useNav();
  const nameOf = useChapterName();
  const p = usePlayerWith(pickPage);
  const [view, setView] = useState<View_>("lines");
  const [over, setOver] = useState<Over>(null);
  const [flagging, setFlagging] = useState<Flagged | null>(null);
  const [error, setError] = useState("");
  // The words as the reader shows them: Traditional characters when it is set so.
  const [settings] = useReaderSettings();
  const { display } = useTraditional(settings.script === "traditional");
  const words = useCallback((text: string) => (display ? display.text(text) : text), [display]);

  const now = p.now;
  const held = p.held;
  const live = now?.book ?? held?.book ?? null;
  // Between a chapter held and the next one opened there is nothing for a moment (seconds, with
  // the laptop asleep), and nothing at all if that one cannot be opened: the book stays.
  const last = useRef(live);
  if (live) last.current = live;
  const book = live ?? last.current;

  // A voice or a trial chapter auditioned on the page below has no control here.
  useEffect(() => stopPreview(), []);

  // Going back closes what is open over the page first, then the player.
  const back = useStable(() => {
    if (flagging) setFlagging(null);
    else if (over) setOver(null);
    else onClose();
    return true;
  });
  useEffect(() => onBack(back), [back]);

  // Nothing plays any more (stopped elsewhere, the book deleted): it closes. Not while a
  // chapter is being opened, nor over the message that it could not be.
  const close = useStable(onClose);
  const none = live === null && !error;
  useEffect(() => {
    if (!none) return;
    const timer = setInterval(() => {
      if (!isOpening()) close();
    }, 800);
    return () => clearInterval(timer);
  }, [none, close]);

  const beats = useMemo(() => beatsOf(now?.lines.runs ?? []), [now?.lines]);
  const at = usePlayerWith(useCallback((s: PlayerState) => beatAt(beats, s.currentTime), [beats]));
  const run = at >= 0 && now ? (now.lines.runs[beats[at].run] ?? null) : null;

  const tries = useRef(0);
  if (!book) return <View style={styles.root} />;

  const attempt = async (what: (latest: () => boolean) => Promise<void>) => {
    const my = ++tries.current;
    setError("");
    try {
      await what(() => my === tries.current);
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else if (my === tries.current) setError(errorText(lang, err)); // not over a later choice
    }
  };
  // At the first or the last chapter there is none beside it.
  const alone = (step: 1 | -1) => !now || chapterBeside(book.chapters, now.index, step) === null;
  const beside = (side: "prev" | "next") => {
    setOver(null);
    void attempt(() => openNeighbour(side, { autoplay: p.playing }));
  };
  const openChapter = (c: Chapter) =>
    void attempt(async (latest) => {
      let from = book;
      const state = (chapter: Chapter) => audioState(from, chapter, getPlayerState().now?.offline ?? false, playableIndexes(from.id));
      let st = state(c);
      if (st.kind === "empty") return;
      setView("lines");
      if (st.kind !== "play") {
        // It may have been rendered since the list was read: what plays is not let go for nothing.
        await refreshBook().catch(() => {});
        const s = getPlayerState();
        // Another chapter was chosen meanwhile, or playing stopped or went to another book.
        if (!latest() || (now && (s.now ?? s.held)?.book.id !== book.id)) return;
        const fresh = s.now?.book;
        const chapter = fresh?.id === book.id ? fresh.chapters.find((x) => x.index === c.index) : undefined;
        if (fresh && chapter) {
          from = fresh;
          st = state(chapter);
        }
      }
      if (st.kind === "play") return listen(from, c.index);
      if (st.kind === "empty") return;
      await holdAt(from, c.index, st);
      if (!now) await checkHeld(); // the list of a chapter held was not read again above
    });
  const canFlag = Boolean(now && !now.offline && run);
  const heldChapter = held ? book.chapters.find((c) => c.index === held.index) : undefined;
  const title = now ? now.title : heldChapter ? nameOf(heldChapter) : "";

  return (
    <SafeAreaView style={styles.root} edges={["top", "left", "right", "bottom"]}>
      <StatusBar style={theme.dark ? "light" : "dark"} />
      {/* The sheets lie in this box, which ends above the system's bar (see Sheet). */}
      <View style={styles.fill}>
        <View style={styles.head}>
          <IconButton icon="down" label={t("playerClose")} onPress={onClose} />
          <View style={styles.titles} accessible accessibilityRole="header">
            <Text numberOfLines={1} maxFontSizeMultiplier={CAP} style={styles.chapter}>
              {words(title)}
            </Text>
            <Text numberOfLines={1} maxFontSizeMultiplier={CAP} style={styles.book}>
              {words(book.title)}
            </Text>
          </View>
          <IconButton icon="more" label={t("moreActions")} onPress={() => setOver("more")} />
        </View>
        <View style={styles.tabs}>
          <Segmented<View_>
            value={view}
            onChange={setView}
            items={[
              { key: "lines", label: t("playerLines") },
              { key: "cover", label: t("playerCover") },
              { key: "contents", label: t("playerContents") },
            ]}
          />
        </View>

        <View style={styles.middle}>
          {view === "contents" ? (
            <Contents look={look} book={book} index={now?.index ?? held?.index ?? -1} words={words} onOpen={openChapter} />
          ) : view === "cover" ? (
            <BookCover id={book.id} title={book.title} />
          ) : now ? (
            <Spoken key={`${now.book.id}/${now.index}`} now={now} beats={beats} at={at} words={words} />
          ) : null}
        </View>

        {held ? (
          <ScrollView style={styles.card} contentContainerStyle={styles.cardIn}>
            <AudioCard
              key={`${held.book.id}/${held.index}`}
              flat
              look={look}
              held={held}
              name={heldChapter ? words(nameOf(heldChapter)) : ""}
              book={"attribution" in held.book ? (held.book as Book) : null}
              onStudio={() => nav.openStudio(held.book.id)}
            />
          </ScrollView>
        ) : null}
        {now?.lines.pending ? (
          <Small look={look} cap={LINE_CAP} style={styles.note}>
            {t("playPending")}
          </Small>
        ) : null}
        {error ? (
          <Small look={look} cap={LINE_CAP} warn live style={styles.note}>
            {error}
          </Small>
        ) : null}

        {/* Keyed: a drag held over the end of a chapter does not seek in the next one. */}
        <Progress key={now ? `${now.book.id}/${now.index}` : ""} look={look} now={now} />
        <View style={styles.controls}>
          <RoundButton look={look} icon="previous" drawn={26} label={t("playPrevSentence")} disabled={!now} onPress={previousLine} />
          <JumpButton look={look} side={-1} drawn={34} disabled={!now} />
          <PlayButton look={look} playing={p.playing} drawn={72} disabled={!now} opening={none} onPress={toggle} />
          <JumpButton look={look} side={1} drawn={34} disabled={!now} />
          <RoundButton look={look} icon="next" drawn={26} label={t("playNextSentence")} disabled={!now} onPress={nextLine} />
        </View>
        <View style={styles.tools}>
          <Tool label={t("playSpeed")} value={rateText(p.rate)} on={p.rate !== 1} onPress={() => setOver("speed")} />
          <SleepTool sleep={p.sleep} onPress={() => setOver("sleep")} />
          <Tool
            icon="flag"
            label={t("playerFlag")}
            spoken={t("playFlag")}
            disabled={!canFlag}
            onPress={() => {
              if (!run || !now) return;
              pause();
              setFlagging({ run, chapter: now.index, lines: now.lines });
            }}
          />
          <Tool icon="read" label={t("playerRead")} hint={t("playerReadHint")} onPress={onRead} />
        </View>

        {over === "speed" ? <SpeedSheet look={look} onClose={() => setOver(null)} /> : null}
        {over === "sleep" ? <SleepSheet look={look} onClose={() => setOver(null)} /> : null}
        {over === "more" ? (
          <Sheet look={look} title={words(book.title)} onClose={() => setOver(null)}>
            {now ? <Small look={look}>{now.source === "local" ? t("playLocal") : t("playStream")}</Small> : null}
            <View>
              <MenuRow look={look} icon="back" label={plain(t("playPrev"))} disabled={alone(-1)} onPress={() => beside("prev")} />
              <MenuRow look={look} icon="forward" label={plain(t("playNext"))} disabled={alone(1)} onPress={() => beside("next")} />
              <MenuRow
                look={look}
                icon="stop"
                label={t("listenStop")}
                last
                onPress={() => {
                  stopHere().catch(() => {});
                  onClose();
                }}
              />
            </View>
          </Sheet>
        ) : null}
        {flagging ? (
          <FlagSheet look={look} book={book.id} flagged={flagging} onClose={() => setFlagging(null)} />
        ) : null}
      </View>
    </SafeAreaView>
  );
}

const plain = (label: string) => label.replace(/[‹›]/g, "").trim();

/**
 * The line spoken now with its speaker, in the middle, and as many of the lines around it as
 * there is room for. A tap on one of those plays from it.
 */
function Spoken({ now, beats, at, words }: { now: Now; beats: Beat[]; at: number; words: (text: string) => string }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [tall, setTall] = useState<Record<number, number>>({}); // the height of each line shown so far
  const [room, setRoom] = useState({ before: 0, after: 0, width: 0 });
  const scale = Math.min(LINE_CAP, useWindowDimensions().fontScale);
  const row = AROUND.lineHeight * scale;
  // iOS has a cut for each script, with its own punctuation: the one the text is in (as the reader).
  const said = useMemo(() => [{ paragraphs: beats.slice(0, 60).map((b) => words(b.text)) }], [beats, words]);
  const { family } = useFont("sans", useMemo(() => writtenInTraditional(said), [said]));
  const face = { fontFamily: family };
  const beat = beats[Math.max(0, at)];
  if (!beat)
    return (
      <View style={styles.center}>
        <Text style={styles.around}>{t("playerEmpty")}</Text>
      </View>
    );
  const here = Math.max(0, at);
  const name = speakerName(now.lines, beat.speaker, t("narrator"));
  const go = (i: number) => {
    const to = beats[i];
    if (i === 0 || beats[i - 1].run !== to.run) return playLine(to.run);
    void playFrom(to.from + 0.05); // inside a long line
  };
  // Nearest first. The nearest is always shown, in as many rows as fit; one further away only
  // when it fits whole. Of a line too long for its rows, the part next to the one spoken stays:
  // the end of one before it, the start of one after it. How tall each is, is known from when
  // it was first laid out; one that is not shown is not found by a screen reader either.
  const near = (side: "before" | "after", indexes: number[]) => {
    let used = 0;
    return indexes
      .filter((i) => beats[i]?.text)
      .map((i, order) => {
        used += tall[i] ?? Infinity;
        const seen = order === 0 || used <= room[side] + 0.5;
        const rows = order === 0 ? Math.max(1, Math.min(2, Math.floor((room[side] - 2 * AROUND.padding + 0.5) / row))) : 2;
        const text = words(beats[i].text);
        // Who speaks next, where it is a character: the narrator needs no mark.
        const marked = beats[i].speaker !== NARRATOR_ID && beats[i].run !== beat.run;
        const who = marked ? speakerName(now.lines, beats[i].speaker, t("narrator")) : "";
        const across = (room.width - (marked ? AROUND.avatar + AROUND.gap : 0)) / (AROUND.fontSize * scale);
        return (
          <Pressable
            key={i}
            accessibilityRole="button"
            accessibilityLabel={marked ? `${who}. ${text}` : text}
            accessibilityElementsHidden={!seen}
            importantForAccessibility={seen ? "auto" : "no-hide-descendants"}
            disabled={!seen}
            onLayout={(e) => {
              const { height } = e.nativeEvent.layout;
              setTall((now) => (now[i] === height ? now : { ...now, [i]: height }));
            }}
            onPress={() => go(i)}
            style={({ pressed }) => [styles.aroundRow, pressed && ui.pressed, !seen && styles.unseen]}
          >
            {marked ? <Avatar id={beats[i].speaker} name={who} size={AROUND.avatar} /> : null}
            {side === "before" ? (
              // endOf reckons the rows; should it be one too many, the box still keeps the last ones.
              <View style={[styles.aroundText, styles.ending, { maxHeight: rows * row }]}>
                <Text maxFontSizeMultiplier={LINE_CAP} style={[styles.around, face]}>
                  {room.width > 0 ? endOf(text, Math.floor(across - 1) * rows) : text}
                </Text>
              </View>
            ) : (
              <Text numberOfLines={rows} maxFontSizeMultiplier={LINE_CAP} style={[styles.around, face, styles.aroundText]}>
                {text}
              </Text>
            )}
          </Pressable>
        );
      });
  };
  const measure = (side: "before" | "after") => (e: LayoutChangeEvent) => {
    const { height, width } = e.nativeEvent.layout;
    setRoom((now) => (now[side] === height && now.width === width ? now : { ...now, [side]: height, width }));
  };
  // Room for one row at least, where there is a line: even a very long one spoken leaves it.
  const least = (i: number) => (beats[i] ? { minHeight: Math.max(TOUCH, Math.ceil(row) + 2 * AROUND.padding) } : null);
  return (
    <View style={styles.spoken}>
      <View style={[styles.beside, styles.before, least(here - 1)]} onLayout={measure("before")}>
        {near("before", [here - 1, here - 2, here - 3])}
      </View>
      <View style={styles.now}>
        <View style={styles.who} accessible accessibilityLabel={name}>
          <Avatar id={beat.speaker} name={name} size={40} />
          <Text numberOfLines={1} maxFontSizeMultiplier={CAP} style={styles.name}>
            {name}
          </Text>
        </View>
        <ScrollView key={here} style={styles.sayBox} showsVerticalScrollIndicator={false}>
          <Text maxFontSizeMultiplier={LINE_CAP} style={[styles.say, face]}>
            {words(beat.text)}
          </Text>
        </ScrollView>
      </View>
      <View style={[styles.beside, styles.after, least(here + 1)]} onLayout={measure("after")}>
        {near("after", [here + 1, here + 2, here + 3])}
      </View>
    </View>
  );
}

function BookCover({ id, title }: { id: string; title: string }) {
  const styles = useStyles();
  const uri = useCover(id);
  const [room, setRoom] = useState<{ width: number; height: number } | null>(null);
  const width = room ? Math.floor(Math.min(260, room.width * 0.7, (room.height - 24) / COVER_RATIO)) : 0;
  return (
    <View style={styles.center} onLayout={(e) => setRoom(e.nativeEvent.layout)}>
      {width > 40 ? <Cover title={title} uri={uri} width={width} /> : null}
    </View>
  );
}

type ContentsProps = {
  look: Look;
  book: Now["book"];
  index: number; // the chapter open
  words: (text: string) => string;
  onOpen: (c: Chapter) => void;
};

/** The chapters: a tap plays one, or says why it cannot be played. */
function Contents({ look, book, index, words, onOpen }: ContentsProps) {
  const styles = useStyles();
  const { t } = useI18n();
  const { fontScale } = useWindowDimensions();
  const nameOf = useChapterName();
  const lines = useMemo(() => chapterLines(book.chapters, nameOf), [book.chapters, t]);
  const digits = Math.max(2, ...lines.map((l) => l.number.length));
  const scale = Math.min(LINE_CAP, fontScale);
  const row = Math.round(50 * Math.max(1, scale * 0.85)); // one height for all, so that the list opens at the chapter
  const first = Math.max(0, book.chapters.findIndex((c) => c.index === index) - 2);
  return (
    <FlatList
      data={book.chapters}
      keyExtractor={(c) => String(c.index)}
      extraData={`${index}/${row}`}
      getItemLayout={(_d, i) => ({ length: row, offset: row * i, index: i })}
      initialScrollIndex={first}
      renderItem={({ item: c, index: i }) => {
        const on = c.index === index;
        const none = !c.audio_seconds;
        const time = c.audio_seconds ? clock(c.audio_seconds) : t("playNotRendered");
        const colour = on ? look.accent : none ? look.muted : look.ink;
        return (
          <Pressable
            onPress={() => onOpen(c)}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            accessibilityLabel={`${nameOf(c)}, ${time}`}
            style={({ pressed }) => [styles.row, { height: row, borderBottomColor: look.rule }, pressed && ui.pressed]}
          >
            <Text numberOfLines={1} maxFontSizeMultiplier={LINE_CAP} style={[ui.number, { width: Math.ceil(digits * size.meta * 0.65 * scale) + 4, color: on ? look.accent : look.muted }]}>
              {lines[i].number}
            </Text>
            <Text numberOfLines={1} maxFontSizeMultiplier={LINE_CAP} style={[styles.rowName, { color: colour }, on && ui.strong]}>
              {words(lines[i].name)}
            </Text>
            <Text numberOfLines={1} maxFontSizeMultiplier={CAP} style={[ui.number, { color: on ? look.accent : look.muted }]}>
              {time}
            </Text>
          </Pressable>
        );
      }}
    />
  );
}

/** The place in the chapter, cut where the speaker changes; only this redraws with the time. */
function Progress({ look, now }: { look: Look; now: Now | null }) {
  const styles = useStyles();
  const { t } = useI18n();
  const { time: played, duration } = usePlayerWith(pickTime);
  const [drag, setDrag] = useState<number | null>(null);
  const parts = useMemo(() => stretches(now?.lines.runs ?? [], duration), [now?.lines, duration]);
  const time = !now ? 0 : drag !== null ? drag * duration : Math.min(played, duration || played);
  return (
    <View
      style={[styles.progress, !now && ui.disabled]}
      pointerEvents={now ? "auto" : "none"}
      accessibilityElementsHidden={!now}
      importantForAccessibility={now ? "auto" : "no-hide-descendants"}
    >
      <Slider
        look={look}
        label={t("playSeek")}
        text={`${clock(time)} / ${clock(duration)}`}
        value={duration > 0 ? time / duration : 0}
        step={duration > 0 ? 15 / duration : 0.01}
        parts={parts}
        onDrag={setDrag}
        onPick={(f) => seekTo(f * duration)}
      />
      <View style={styles.times} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Text maxFontSizeMultiplier={CAP} style={[ui.number, { color: look.muted }]}>
          {clock(time)}
        </Text>
        <Text maxFontSizeMultiplier={CAP} style={[ui.number, { color: look.muted }]}>
          −{clock(Math.max(0, duration - time))}
        </Text>
      </View>
    </View>
  );
}

type ToolProps = {
  icon?: IconName;
  value?: string; // in place of an icon
  label: string;
  spoken?: string;
  hint?: string;
  on?: boolean;
  disabled?: boolean;
  onPress: () => void;
};

/** One of the four under the controls: an icon or a value, with its word below. */
function Tool({ icon, value, label, spoken, hint, on, disabled, onPress }: ToolProps) {
  const styles = useStyles();
  const { color } = useTheme();
  const ink = on ? color.accentInk : color.muted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={value ? `${label}, ${value}` : (spoken ?? label)}
      accessibilityHint={hint}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.tool, pressed && ui.pressed, disabled && ui.disabled]}
    >
      <View style={styles.toolTop}>
        {icon ? <Icon name={icon} colour={ink} size={22} /> : null}
        {value ? (
          <Text numberOfLines={1} maxFontSizeMultiplier={CAP} style={[styles.toolValue, { color: on ? color.accentInk : color.text }]}>
            {value}
          </Text>
        ) : null}
      </View>
      <Text numberOfLines={1} maxFontSizeMultiplier={CAP} style={[styles.toolText, { color: ink }]}>
        {label}
      </Text>
    </Pressable>
  );
}

/** The sleep timer, with what is left of it while it runs. */
function SleepTool({ sleep, onPress }: { sleep: PlayerState["sleep"]; onPress: () => void }) {
  const { t } = useI18n();
  const left = useSleepLeft(sleep);
  if (sleep.kind === "off") return <Tool icon="timer" label={t("playerSleep")} spoken={t("playSleep")} onPress={onPress} />;
  return sleep.kind === "chapter" ? (
    <Tool icon="timer" on label={t("sleepChapterEnd")} spoken={t("sleepAtChapterEnd")} onPress={onPress} />
  ) : (
    <Tool on value={left} label={t("playerSleep")} onPress={onPress} />
  );
}

const useStyles = makeStyles(({ color, body }) => ({
  root: { flex: 1, backgroundColor: color.background },
  fill: { flex: 1 },
  head: { flexDirection: "row", alignItems: "center", paddingHorizontal: space.page, minHeight: 56, gap: 10 },
  titles: { flex: 1, alignItems: "center" },
  chapter: { fontFamily: font.sans, fontWeight: "600", fontSize: size.h3, lineHeight: 22, color: color.text },
  book: { fontFamily: body, fontSize: size.meta, lineHeight: 17, color: color.muted },
  tabs: { paddingHorizontal: space.page, paddingTop: 6, paddingBottom: 10 },
  middle: { flex: 1, paddingHorizontal: space.page },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  spoken: { flex: 1 },
  // Room around the line: it stays in the middle, and gives way only to a very long one.
  beside: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minHeight: 0, overflow: "hidden" },
  unseen: { opacity: 0 },
  before: { flexDirection: "column-reverse" },
  after: { flexDirection: "column" },
  aroundRow: { flexShrink: 0, minHeight: TOUCH, flexDirection: "row", alignItems: "center", gap: AROUND.gap, paddingVertical: AROUND.padding },
  aroundText: { flex: 1 },
  ending: { overflow: "hidden", justifyContent: "flex-end" },
  around: { fontFamily: font.sans, fontSize: AROUND.fontSize, lineHeight: AROUND.lineHeight, color: color.muted },
  now: { flexShrink: 1, gap: 12, paddingVertical: 14 },
  who: { flexDirection: "row", alignItems: "center", gap: 10 },
  name: { flexShrink: 1, fontFamily: font.sans, fontWeight: "600", fontSize: size.body, lineHeight: 21, color: color.text },
  sayBox: { flexGrow: 0, flexShrink: 1 },
  say: { fontFamily: font.sans, fontWeight: "600", fontSize: 25, lineHeight: 38, color: color.text },
  row: { flexDirection: "row", alignItems: "center", gap: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  rowName: { flex: 1, fontFamily: font.sans, fontSize: size.body, lineHeight: 22 },
  card: { flexGrow: 0, flexShrink: 1 },
  cardIn: { paddingHorizontal: 8, paddingBottom: 8 },
  note: { textAlign: "center", paddingHorizontal: space.page, paddingBottom: 4 },
  progress: { paddingHorizontal: space.page },
  times: { flexDirection: "row", justifyContent: "space-between", marginTop: -8 },
  controls: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 24, paddingTop: 8, paddingBottom: 12, maxWidth: 460, width: "100%", alignSelf: "center" },
  tools: { flexDirection: "row", paddingHorizontal: 12, paddingBottom: 6 },
  tool: { flex: 1, minHeight: 56, alignItems: "center", justifyContent: "center", gap: 2, borderRadius: radius.inner },
  toolTop: { minHeight: 26, alignItems: "center", justifyContent: "center" },
  toolValue: { fontFamily: font.mono, fontVariant: ["tabular-nums"], fontWeight: semibold(font.mono), fontSize: size.body, lineHeight: 22 },
  toolText: { fontFamily: body, fontSize: size.meta, lineHeight: 17 },
}));
