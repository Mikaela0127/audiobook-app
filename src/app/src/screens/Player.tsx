// The player: the chapter's text with the line being read highlighted and kept in view
// (tap a line to play from it), the transport, speed, a sleep timer, the chapter list,
// speaker tags, "flag this line" (record it again, or give a quote to another speaker;
// the new audio replaces the old where you are), and the way into the reader.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  AppState,
  FlatList,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";

import { api } from "../api";
import { localBook, localIndexes } from "../downloads";
import {
  chapterModel,
  minSec,
  runIndexAt,
  SLEEP_MINUTES,
  sleepLeft,
  tagColour,
  type Model,
  type Piece,
  type Sleep,
  type SleepChoice,
} from "../follow";
import { clock, neighbours, playable, speakerName } from "../format";
import { useI18n } from "../i18n";
import { errorText, isUnauthorised, useNav } from "../nav";
import { getPosition } from "../positions";
import {
  checkSleep,
  lastPlayed,
  markPending,
  nextLine,
  openChapter,
  openNeighbour,
  pause,
  playLine,
  previousLine,
  RATES,
  refreshBook,
  savePlace,
  seekBy,
  seekTo,
  setRate,
  setSleep,
  toggle,
  usePlayer,
  type BookRef,
  type Now,
  type PlayerState,
} from "../player";
import { localText } from "../store";
import { base, color, font, radius, size, space } from "../theme";
import type { Book, Chapter, Run, Unit } from "../types";
import { Body, Button, Link, Muted, Title, Warn } from "../ui";
import { useChapterName } from "./Book";

export function PlayerScreen() {
  const p = usePlayer();
  if (!p.now) return <NothingPlaying />;
  // A new chapter starts afresh: following the line, no sheet open, nothing laid out.
  return <Playing key={`${p.now.book.id}:${p.now.index}`} p={p} now={p.now} />;
}

type SheetName = "speed" | "sleep" | "chapters";

/** "‹ Previous chapter" without its arrow, for a screen reader. */
const spoken = (label: string) => label.replace(/[‹›]/g, "").trim();

function Playing({ p, now }: { p: PlayerState; now: Now }) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const [following, setFollowing] = useState(true);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [flagging, setFlagging] = useState<Run | null>(null);
  const [error, setError] = useState("");
  const [tags, setTags] = useSpeakerTags();
  useFreshBook();
  const { book, lines } = now;
  const paragraphs = useParagraphs(now);
  const model = useMemo(
    () => (paragraphs === undefined ? null : chapterModel(lines.runs, paragraphs)),
    [lines.runs, paragraphs],
  );
  const active = runIndexAt(lines.runs, p.currentTime);
  const run = active >= 0 ? lines.runs[active] : null;
  const place = book.chapters.findIndex((c) => c.index === now.index);
  const duration = p.duration || lines.seconds;
  const usable = useMemo<(c: Chapter) => boolean>(() => {
    if (!now.offline) return playable;
    const have = localIndexes(book.id);
    return (c) => have.has(c.index);
  }, [now.offline, book.id]);
  const { prev, next } = useMemo(
    () => neighbours(book.chapters, now.index, usable),
    [book.chapters, now.index, usable],
  );
  const go = async (open: (opts: { autoplay: boolean }) => Promise<void>) => {
    setError("");
    try {
      await open({ autoplay: p.playing });
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    }
  };
  const onLine = useCallback((index: number) => {
    playLine(index);
    setFollowing(true);
  }, []);

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Key
          label={spoken(t("playPrev"))}
          text="‹"
          disabled={!prev}
          onPress={() => go((opts) => openNeighbour("prev", opts))}
          style={styles.arrow}
          textStyle={styles.arrowText}
        />
        <Pressable
          style={styles.headText}
          onPress={() => setSheet("chapters")}
          accessibilityRole="button"
          accessibilityLabel={`${now.title}. ${t("playChapters")}`}
        >
          <Text numberOfLines={1} style={base.h3}>
            {now.title}
          </Text>
          <Text numberOfLines={1} style={base.muted}>
            {book.title} · {now.source === "local" ? t("playLocal") : t("playStream")}
          </Text>
        </Pressable>
        <Key
          label={spoken(t("playNext"))}
          text="›"
          disabled={!next}
          onPress={() => go((opts) => openNeighbour("next", opts))}
          style={styles.arrow}
          textStyle={styles.arrowText}
        />
      </View>
      <View style={styles.reader}>
        {model ? (
          <Reading
            model={model}
            names={lines.names}
            active={active}
            following={following}
            tags={tags}
            heading={book.chapters[place]?.kind === "chapter"}
            onLine={onLine}
            onFollow={setFollowing}
          />
        ) : null}
      </View>
      <View style={styles.panel}>
        {lines.pending ? <Muted>{t("playPending")}</Muted> : null}
        <SleepNote sleep={p.sleep} />
        {error ? <Warn>{error}</Warn> : null}
        <Scrubber label={now.title} time={p.currentTime} duration={duration} />
        <View style={styles.times}>
          <Muted>{clock(p.currentTime)}</Muted>
          <Muted>{t("playBookProgress", { n: place + 1, total: book.chapters.length })}</Muted>
          <Muted>{clock(duration)}</Muted>
        </View>
        <View style={styles.transport}>
          <Key
            label={t("playPrevSentence")}
            text="|‹"
            style={styles.flex}
            onPress={() => {
              previousLine();
              setFollowing(true);
            }}
          />
          <Key label={t("playBack15")} style={styles.flex} onPress={() => seekBy(-15)} />
          <Key primary label={p.playing ? t("playPause") : t("playPlay")} style={styles.play} onPress={toggle} />
          <Key label={t("playFwd15")} style={styles.flex} onPress={() => seekBy(15)} />
          <Key
            label={t("playNextSentence")}
            text="›|"
            style={styles.flex}
            onPress={() => {
              nextLine();
              setFollowing(true);
            }}
          />
        </View>
        <View style={styles.options}>
          <Key small label={`${t("playSpeed")} ${p.rate}×`} text={`${p.rate}×`} onPress={() => setSheet("speed")} />
          <Key small label={t("playSleep")} on={p.sleep.kind !== "off"} onPress={() => setSheet("sleep")} />
          <Key small label={t("playChapters")} onPress={() => setSheet("chapters")} />
          {/* The reader opens at the book's position, which is where the audio is. */}
          <Key
            small
            label={t("readFromHere")}
            onPress={() => {
              savePlace()
                .catch(() => {}) // not stored: the reader opens at the last place stored
                .then(() => nav.openReader(book.id));
            }}
          />
          {!now.offline ? (
            <Key
              small
              label={t("playFlag")}
              disabled={!run}
              onPress={() => {
                if (!run) return;
                pause();
                setFlagging(run);
              }}
            />
          ) : null}
          <Key small role="switch" label={t("playSpeakerTags")} on={tags} onPress={() => setTags(!tags)} />
        </View>
      </View>
      {sheet === "speed" ? (
        <Sheet title={t("playSpeed")} onClose={() => setSheet(null)}>
          <View style={styles.choices}>
            {RATES.map((r) => (
              <Key key={r} label={`${r}×`} on={p.rate === r} onPress={() => setRate(r)} style={styles.choice} />
            ))}
          </View>
        </Sheet>
      ) : null}
      {sheet === "sleep" ? <SleepSheet sleep={p.sleep} onClose={() => setSheet(null)} /> : null}
      {sheet === "chapters" ? (
        <ChapterSheet
          now={now}
          usable={usable}
          onClose={() => setSheet(null)}
          onPick={(c) => {
            setSheet(null);
            if (c.index !== now.index) go((opts) => openChapter(book, c.index, opts));
          }}
        />
      ) : null}
      {flagging ? <FlagSheet run={flagging} onClose={() => setFlagging(null)} /> : null}
    </View>
  );
}

/**
 * Asks the laptop for the book's chapters each time the player comes into view: one
 * that had no audio may have been rendered since the list was read.
 */
function useFreshBook() {
  useEffect(() => {
    const read = () => {
      refreshBook().catch(() => {}); // the laptop cannot be reached: the list stays as it is
    };
    read();
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") read();
    });
    return () => sub.remove();
  }, []);
}

/**
 * The chapter's paragraphs: from its lines, else (lines saved by an older version) from
 * the book's text on the phone. Null: neither has them. Undefined: still looking.
 */
function useParagraphs(now: Now): string[] | null | undefined {
  const own = Array.isArray(now.lines.paragraphs) ? now.lines.paragraphs : null;
  const [stored, setStored] = useState<string[] | null | undefined>(undefined);
  const { id } = now.book;
  const { index } = now;
  useEffect(() => {
    if (own) return;
    let live = true;
    localText(id)
      .then(
        (text) => text?.chapters.find((c) => c.index === index)?.paragraphs ?? null,
        () => null,
      )
      .then((found) => {
        if (live) setStored(found);
      });
    return () => {
      live = false;
    };
  }, [own, id, index]);
  return own ?? stored;
}

const TAGS_KEY = "speakerTags";
let tagsChoice: boolean | null = null; // read from storage once per run of the app

/** Whether speaker tags are shown: on unless the user turned them off. */
function useSpeakerTags(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(tagsChoice ?? true);
  useEffect(() => {
    if (tagsChoice !== null) return;
    let live = true;
    AsyncStorage.getItem(TAGS_KEY).then(
      (saved) => {
        if (tagsChoice === null) tagsChoice = saved !== "0"; // unless toggled meanwhile
        if (live) setOn(tagsChoice);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const choose = useCallback((next: boolean) => {
    tagsChoice = next;
    setOn(next);
    AsyncStorage.setItem(TAGS_KEY, next ? "1" : "0");
  }, []);
  return [on, choose];
}

// --- the text --------------------------------------------------------------------------------

type ReadingProps = {
  model: Model;
  names: Record<string, string>;
  active: number; // the run being read; -1 before the first
  following: boolean;
  tags: boolean;
  heading: boolean; // paragraph 0 is the chapter's heading
  onLine: (run: number) => void;
  onFollow: (on: boolean) => void;
};

const NOWHERE: number[] = [];

/**
 * The chapter as text. While following, it scrolls so the line being read starts a third
 * of the way down; scrolling by hand stops that until "back to the line" is pressed.
 * Redrawn only when the line changes, and then only the paragraphs that hold the old and
 * the new line.
 */
const Reading = memo(function Reading(props: ReadingProps) {
  const { model, names, active, following, tags, heading, onLine, onFollow } = props;
  const { t } = useI18n();
  const scroll = useRef<ScrollViewInstance>(null);
  const boxes = useRef<({ y: number; height: number } | undefined)[]>([]);
  const viewport = useRef(0);
  const moved = useRef(false); // the first move to the line is a jump, later ones glide
  // What the layout callbacks need of the latest render (they are made once).
  const latest = useRef({ model, active, following });
  latest.current = { model, active, following };

  const show = useCallback(() => {
    const at = latest.current;
    let y = 0; // before the first line: the top
    if (at.active >= 0) {
      const first = at.model.where[at.active]?.[0];
      const box = first === undefined ? undefined : boxes.current[first];
      if (!box || viewport.current <= 0) return; // not laid out yet: onPlace comes back here
      y = box.y + box.height * at.model.depth[at.active] - viewport.current / 3;
    }
    scroll.current?.scrollTo({ y: Math.max(0, y), animated: moved.current });
    moved.current = true;
  }, []);

  useEffect(() => {
    if (following) show();
  }, [active, following, show]);

  const onPlace = useCallback(
    (place: number, y: number, height: number) => {
      boxes.current[place] = { y, height };
      const at = latest.current;
      if (at.following && at.active >= 0 && at.model.where[at.active]?.[0] === place) show();
    },
    [show],
  );
  const onViewport = useCallback(
    (e: LayoutChangeEvent) => {
      viewport.current = e.nativeEvent.layout.height;
      if (latest.current.following) show();
    },
    [show],
  );
  // Only a finger starts a drag: the player's own scrolling does not come through here.
  const onDrag = useCallback(() => onFollow(false), [onFollow]);

  const here = active >= 0 ? (model.where[active] ?? NOWHERE) : NOWHERE;
  return (
    <>
      <ScrollView ref={scroll} contentContainerStyle={styles.text} onLayout={onViewport} onScrollBeginDrag={onDrag}>
        <Text style={styles.hint}>{t("playTapHint")}</Text>
        {model.paragraphs.map((para, place) =>
          para.pieces.length === 0 ? null : (
            <Paragraph
              key={place}
              place={place}
              pieces={para.pieces}
              active={here.includes(place) ? active : -1}
              heading={heading && para.number === 0}
              tags={tags}
              names={names}
              onLine={onLine}
              onPlace={onPlace}
            />
          ),
        )}
      </ScrollView>
      {following ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("playBackToCurrent")}
          onPress={() => onFollow(true)}
          style={({ pressed }) => [styles.back, pressed && styles.pressed]}
        >
          <Text style={styles.backText}>{t("playBackToCurrent")}</Text>
        </Pressable>
      )}
    </>
  );
});

type ParagraphProps = {
  place: number; // in the model's list
  pieces: Piece[];
  active: number; // the run being read when this paragraph holds some of it, else -1
  heading: boolean;
  tags: boolean;
  names: Record<string, string>;
  onLine: (run: number) => void;
  onPlace: (place: number, y: number, height: number) => void;
};

/** One paragraph: a single Text whose pieces can each be tapped to play from that line. */
const Paragraph = memo(function Paragraph(props: ParagraphProps) {
  const { place, pieces, active, heading, tags, names, onLine, onPlace } = props;
  return (
    <Text
      style={heading ? styles.heading : styles.paragraph}
      accessibilityRole={heading ? "header" : undefined}
      onLayout={(e) => onPlace(place, e.nativeEvent.layout.y, e.nativeEvent.layout.height)}
    >
      {pieces.map((piece, i) =>
        piece.run < 0 ? (
          <Text key={i}>{piece.text}</Text>
        ) : (
          <Fragment key={i}>
            {tags && piece.tag ? <SpeakerTag id={piece.tag} names={names} /> : null}
            <Text
              suppressHighlighting
              onPress={() => onLine(piece.run)}
              style={piece.run === active ? styles.reading : undefined}
            >
              {piece.text}
            </Text>
          </Fragment>
        ),
      )}
    </Text>
  );
});

function SpeakerTag({ id, names }: { id: string; names: Record<string, string> }) {
  const { ink, wash } = tagColour(id);
  // No-break spaces: the tag keeps its padding and stays on the line of what it names.
  return (
    <>
      <Text style={[styles.tag, { color: ink, backgroundColor: wash }]}>
        {`\u00a0${speakerName({ names }, id, "")}\u00a0`}
      </Text>
      <Text>{"\u00a0"}</Text>
    </>
  );
}

// --- controls --------------------------------------------------------------------------------

type KeyProps = {
  label: string; // shown, unless `text` is given; always what a screen reader says
  text?: string;
  onPress: () => void;
  on?: boolean; // chosen, or switched on: said to a screen reader, and shown in lavender
  primary?: boolean; // the main control: lavender too, without being a choice
  small?: boolean;
  disabled?: boolean;
  role?: "button" | "switch";
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
};

/** A control of the player: a compact button, or a switch that shows whether it is on. */
function Key({ label, text, onPress, on, primary, small, disabled, role = "button", style, textStyle }: KeyProps) {
  const lit = on || primary;
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityState={role === "switch" ? { checked: Boolean(on), disabled } : { selected: on, disabled }}
      disabled={disabled}
      hitSlop={small ? 6 : undefined}
      onPress={onPress}
      style={({ pressed }) => [
        styles.key,
        small && styles.keySmall,
        lit && styles.keyOn,
        pressed && styles.pressed,
        disabled && styles.disabled,
        style,
      ]}
    >
      <Text numberOfLines={1} style={[styles.keyText, small && styles.keyTextSmall, lit && styles.keyTextOn, textStyle]}>
        {text ?? label}
      </Text>
    </Pressable>
  );
}

/** What the sleep timer is doing, counting down while it is timed. */
function SleepNote({ sleep }: { sleep: Sleep }) {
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
    <Muted>
      {sleep.kind === "chapter"
        ? t("sleepAtChapterEnd")
        : t("sleepLeft", { time: minSec(sleepLeft(sleep, Date.now())) })}
    </Muted>
  );
}

/** A panel over the bottom of the player; a tap outside it closes it. */
function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.scrim}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t("flagClose")}
        />
        <View style={styles.sheet}>
          <Text style={base.h3} accessibilityRole="header">
            {title}
          </Text>
          {children}
          <Link label={t("flagClose")} onPress={onClose} />
        </View>
      </View>
    </Modal>
  );
}

function SleepSheet({ sleep, onClose }: { sleep: Sleep; onClose: () => void }) {
  const { t } = useI18n();
  const pick = (choice: SleepChoice) => {
    setSleep(choice);
    onClose();
  };
  return (
    <Sheet title={t("playSleep")} onClose={onClose}>
      <SleepNote sleep={sleep} />
      <View style={styles.choices}>
        <Key label={t("sleepOff")} on={sleep.kind === "off"} onPress={() => pick("off")} style={styles.choice} />
        {SLEEP_MINUTES.map((n) => (
          <Key
            key={n}
            label={t("sleepMinutes", { n })}
            on={sleep.kind === "time" && sleep.minutes === n}
            onPress={() => pick(n)}
            style={styles.choice}
          />
        ))}
        <Key
          label={t("sleepChapterEnd")}
          on={sleep.kind === "chapter"}
          onPress={() => pick("chapter")}
          style={styles.choice}
        />
      </View>
    </Sheet>
  );
}

const CHAPTER_ROW = 48;

type ChapterSheetProps = {
  now: Now;
  usable: (c: Chapter) => boolean; // it has audio that can be played from here
  onPick: (c: Chapter) => void;
  onClose: () => void;
};

/** Every chapter of the book, opened at the one playing; those without audio cannot be chosen. */
function ChapterSheet({ now, usable, onPick, onClose }: ChapterSheetProps) {
  const { t } = useI18n();
  const chapterName = useChapterName();
  const { height } = useWindowDimensions();
  const { book } = now;
  const at = book.chapters.findIndex((c) => c.index === now.index);
  const have = useMemo(() => localIndexes(book.id), [book.id]);
  const rows = Math.floor((height * 0.55) / CHAPTER_ROW);
  // Opened to choose from: with the chapters as the laptop has them now.
  useEffect(() => {
    refreshBook().catch(() => {});
  }, []);
  return (
    <Sheet title={t("playChapters")} onClose={onClose}>
      <Muted>{t("playBookProgress", { n: at + 1, total: book.chapters.length })}</Muted>
      <FlatList
        style={{ flexGrow: 0, maxHeight: rows * CHAPTER_ROW }}
        data={book.chapters}
        keyExtractor={(c) => String(c.index)}
        getItemLayout={(_, i) => ({ length: CHAPTER_ROW, offset: CHAPTER_ROW * i, index: i })}
        // Opens with the chapter playing two rows down, but never scrolled past the end.
        initialScrollIndex={Math.max(0, Math.min(at - 2, book.chapters.length - rows))}
        renderItem={({ item: c }) => {
          const current = c.index === now.index;
          const open = usable(c);
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: current, disabled: !open }}
              disabled={!open}
              onPress={() => onPick(c)}
              style={({ pressed }) => [styles.chapter, (current || pressed) && styles.chapterOn]}
            >
              <Text
                numberOfLines={1}
                style={[styles.chapterName, !open && { color: color.muted }, current && { color: color.lavenderInk }]}
              >
                {chapterName(c)}
              </Text>
              <Muted>
                {open
                  ? `${have.has(c.index) ? "↓ " : ""}${clock(c.audio_seconds ?? 0)}`
                  : playable(c)
                    ? t("notOnPhone")
                    : t("playNotRendered")}
              </Muted>
            </Pressable>
          );
        }}
      />
    </Sheet>
  );
}

function NothingPlaying() {
  const { t, lang } = useI18n();
  const nav = useNav();
  const [last, setLast] = useState<{ book: BookRef; index: number } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    (async () => {
      const ref = await lastPlayed();
      if (!ref) return;
      let book: BookRef | null = null;
      try {
        book = await api<Book>(`/api/books/${ref.id}`);
      } catch {
        book = await localBook(ref.id).catch(() => null);
      }
      if (!book) return;
      // Where the book's position is now (it may have moved on another device), if that
      // chapter can be played from here; else the chapter played last on this phone.
      const pos = await getPosition(ref.id).catch(() => null);
      const have = localIndexes(ref.id);
      const at = book.chapters.find((c) => c.index === pos?.chapter && (playable(c) || have.has(c.index)));
      const index = at ? at.index : ref.index;
      if (live && book.chapters.some((c) => c.index === index)) setLast({ book, index });
    })();
    return () => {
      live = false;
    };
  }, []);
  return (
    <View style={styles.page}>
      <Title meta={t("appTitle")}>{t("tabPlaying")}</Title>
      <Muted>{t("nothingPlaying")}</Muted>
      {last ? (
        <Button
          kind="primary"
          style={styles.left}
          label={`${t("playPlay")}: ${last.book.title}`}
          onPress={async () => {
            try {
              await openChapter(last.book, last.index);
            } catch (err) {
              if (isUnauthorised(err)) nav.unpaired();
              else setError(errorText(lang, err));
            }
          }}
        />
      ) : null}
      {error ? <Warn>{error}</Warn> : null}
    </View>
  );
}

/** A progress bar that seeks where it is tapped or dragged to. */
function Scrubber({ label, time, duration }: { label: string; time: number; duration: number }) {
  const width = useRef(0);
  const [drag, setDrag] = useState<number | null>(null);
  const durRef = useRef(duration);
  durRef.current = duration;
  const frac = (x: number) => Math.max(0, Math.min(1, width.current > 0 ? x / width.current : 0));
  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => setDrag(frac(e.nativeEvent.locationX)),
      onPanResponderMove: (e) => setDrag(frac(e.nativeEvent.locationX)),
      onPanResponderRelease: (e) => {
        const f = frac(e.nativeEvent.locationX);
        setDrag(null);
        if (durRef.current > 0) seekTo(f * durRef.current);
      },
      onPanResponderTerminate: () => setDrag(null),
    }),
  ).current;
  const shown = drag ?? (duration > 0 ? Math.min(1, time / duration) : 0);
  return (
    <View
      style={styles.scrubBox}
      onLayout={(e: LayoutChangeEvent) => (width.current = e.nativeEvent.layout.width)}
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ text: `${clock(time)} / ${clock(duration)}` }}
      {...pan.panHandlers}
    >
      <View pointerEvents="none" style={styles.scrubTrack}>
        <View style={[styles.scrubFill, { width: `${shown * 100}%` }]} />
      </View>
      <View pointerEvents="none" style={[styles.knob, { left: `${shown * 100}%` }]} />
    </View>
  );
}

function FlagSheet({ run, onClose }: { run: Run; onClose: () => void }) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const p = usePlayer();
  const now = p.now!;
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState<Unit | null>(null);
  const units = run.units.filter((u) => u.kind !== "narration" || u.fixed);
  const lines = now.lines;

  async function send(body: { unit: string; speaker?: string }) {
    setError("");
    try {
      await api(`/api/books/${now.book.id}/chapters/${now.index}/flag`, { method: "POST", body });
      setDone(true);
      markPending();
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    }
  }

  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.scrim} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={() => {}}>
          <Text style={base.h3}>{t("flagTitle")}</Text>
          <Text style={styles.flagText}>{run.text}</Text>
          {choosing ? (
            <ScrollView style={styles.flagChoices}>
              {["narrator", ...lines.speakers].map((sid) => (
                <Pressable
                  key={sid}
                  onPress={async () => {
                    const unit = choosing;
                    setChoosing(null);
                    await send({ unit: unit.key, speaker: sid });
                  }}
                  style={({ pressed }) => [styles.flagChoice, pressed && { backgroundColor: color.lavender }]}
                >
                  <Body style={sid === choosing.speaker ? { color: color.lavenderInk } : undefined}>
                    {speakerName(lines, sid, t("narrator"))}
                  </Body>
                </Pressable>
              ))}
            </ScrollView>
          ) : (
            <>
              <Button
                kind="primary"
                label={t("flagRetake")}
                disabled={done}
                onPress={() => send({ unit: run.key })}
                style={styles.left}
              />
              {units.map((u) => (
                <Pressable key={u.key} onPress={() => !done && setChoosing(u)} style={styles.unit}>
                  <Muted>{t("flagSpeaker")}</Muted>
                  <Body style={styles.unitName}>{speakerName(lines, u.speaker, t("narrator"))} ›</Body>
                </Pressable>
              ))}
            </>
          )}
          {done ? <Muted>{t("flagDone")}</Muted> : null}
          {error ? <Warn>{error}</Warn> : null}
          <Link label={choosing ? t("cancel") : t("flagClose")} onPress={choosing ? () => setChoosing(null) : onClose} />
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  flex: { flex: 1 },
  screen: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  headText: { flex: 1, minHeight: 40, justifyContent: "center", gap: 2 },
  arrow: { width: 40, minHeight: 40 },
  arrowText: { fontSize: 18 },
  reader: { flex: 1 },
  // The bottom padding keeps the last lines clear of the "back to the line" button.
  text: { paddingHorizontal: space.page, paddingTop: 12, paddingBottom: 72 },
  hint: { ...base.muted, marginBottom: 12 },
  paragraph: { fontFamily: font.mono, fontSize: 17, lineHeight: 28, color: color.text, marginBottom: 12 },
  heading: { ...base.h2, lineHeight: 30, marginBottom: 16 },
  reading: { backgroundColor: color.lavender, color: color.lavenderInk },
  tag: { fontFamily: font.mono, fontSize: size.meta },
  back: {
    position: "absolute",
    bottom: 12,
    alignSelf: "center",
    minHeight: 40,
    paddingHorizontal: 16,
    borderRadius: radius.control,
    backgroundColor: color.lavender,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: color.shadow,
    shadowOpacity: 1,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  backText: { fontFamily: font.mono, fontSize: 13, color: color.lavenderInk },
  panel: {
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 10,
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
    backgroundColor: color.surface,
  },
  times: { flexDirection: "row", justifyContent: "space-between", marginTop: -10 },
  transport: { flexDirection: "row", alignItems: "center", gap: 6 },
  play: { flex: 1.6 },
  options: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 },
  key: {
    minHeight: 44,
    paddingHorizontal: 8,
    borderRadius: radius.inner,
    backgroundColor: color.control,
    alignItems: "center",
    justifyContent: "center",
  },
  keySmall: { minHeight: 34 },
  keyOn: { backgroundColor: color.lavender },
  keyText: { fontFamily: font.mono, fontSize: 13, color: color.text },
  keyTextSmall: { fontSize: size.small },
  keyTextOn: { color: color.lavenderInk },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.45 },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: { minWidth: 64, paddingHorizontal: 14 },
  chapter: {
    height: CHAPTER_ROW,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  chapterOn: { backgroundColor: color.lavender },
  chapterName: { ...base.body, flex: 1 },
  scrubBox: { height: 32, justifyContent: "center" },
  scrubTrack: { height: 4, borderRadius: 2, backgroundColor: color.control, overflow: "hidden" },
  scrubFill: { height: 4, backgroundColor: color.lavenderInk, opacity: 0.6 },
  knob: {
    position: "absolute",
    width: 16,
    height: 16,
    marginLeft: -8,
    borderRadius: 8,
    backgroundColor: color.lavender,
    borderWidth: 1,
    borderColor: color.lavenderInk,
  },
  scrim: { flex: 1, backgroundColor: "rgba(36, 34, 41, 0.3)", justifyContent: "flex-end" },
  sheet: {
    backgroundColor: color.background,
    borderTopLeftRadius: radius.control,
    borderTopRightRadius: radius.control,
    padding: space.page,
    paddingBottom: 32,
    gap: 12,
    maxHeight: "80%",
  },
  flagText: { ...base.body, color: color.muted },
  unit: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
  },
  unitName: { flex: 1 },
  flagChoices: { maxHeight: 320 },
  flagChoice: {
    paddingVertical: 12,
    paddingHorizontal: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
});
