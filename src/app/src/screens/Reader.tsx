// The reader: a book's text, one chapter at a time (a long one in parts), as pages to turn
// or as one column to scroll. The page holds only text; a tap in the middle brings up the
// menu (contents and bookmarks, search, display settings, a slider through the book, and
// the headphone: listen from this page). The place shown is the book's reading place.
// The rules for that, and all the layout maths, are in reader.ts.
//
// Listening happens here too (R2a; the rules are in listen.ts, the controls in
// Listen.tsx): the line being read is marked, and in a long line its sentence; while the
// reader follows the voice it turns the pages (by each paragraph's real line breaks),
// keeps the mark in a band near the top in scroll mode, and moves to the next chapter
// with it. Any reading move stops following while the audio goes on; a floating window
// then offers the way back. To keep the text measure cache, a paragraph is cut once into
// pieces (at its sentence and unit boundaries) and only the pieces' backgrounds change.
// The book's text is set in the system's text font and in the reader's own theme; the
// controls around it are in the app's font, in the theme's colours.
//
// Layout: the part of the chapter on screen is one <Text> per paragraph with an explicit
// line height, each measured with onLayout, so the position of every line is known.
// Pages mode shows a window onto that column, as tall as the lines that fit; scroll mode
// puts it in a ScrollView. Another part, a setting that moves lines (layoutKeyOf() in
// reader.ts) or another width mounts a new column (a new "generation"), and what an older
// one reports late is dropped.
//
// Page turns (R3b): none (the window moves at once), slide or cover. With an effect the
// column is laid out unseen and pages are drawn from its measures (PageImage): the page
// shown, and for a turn the page beside it, drawn before the turn; a drag moves them with
// the finger, a tap plays the turn (the rules are in pageturn.ts). The voice's turns are a
// quick slide. A turn into another part is instant: that part is not laid out yet.
//
// Around the page: the chapter's name above it, progress, the time and the battery below it
// (each can be switched off). Settings apply to every book (readerSettings.ts).
//
// R3b-2: the page's text can be set in another font (the system's serif, the bundled kai, a
// font imported from the phone: fontStore.ts) and shown in Traditional characters
// (scriptConvert.ts). Both only change what is drawn: a converted paragraph keeps the
// original's shape (script.ts), so every offset into the book stays as it is; the book's
// text, its places and everything sent to the laptop stay in the original. A font or the
// converter that loads late lays the text out again with the line at the top kept. The
// reader may set the screen's brightness (restored when it is left or the app goes to the
// background) and take the volume keys as page turns (volumeKeys.ts) while nothing plays
// and nothing is open.
import { getBatteryLevelAsync } from "expo-battery";
import { setStringAsync } from "expo-clipboard";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { getCalendars } from "expo-localization";
import { StatusBar } from "expo-status-bar";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  Appearance,
  AppState,
  Easing,
  FlatList,
  Keyboard,
  PanResponder,
  PixelRatio,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useColorScheme,
  useWindowDimensions,
  View,
  type HostInstance,
  type LayoutChangeEvent,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { api } from "../api";
import { onBack } from "../back";
import { removeBookmark, syncBookmarks, syncBookmarksSoon, toggleBookmarks, useBookmarks } from "../bookmarks";
import { localBook, onLocalChange, playableIndexes, type BookSnapshot } from "../downloads";
import { importFont, removeFont, useFont, useImportedFonts } from "../fontStore";
import { BUILT_IN_FONTS, FONT_LABELS, FONT_LIMIT, type ImportedFont } from "../fonts";
import { useI18n } from "../i18n";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import type { Route } from "../navstate";
import { speakerName } from "../format";
import {
  audioState,
  bandScroll,
  chapterBeside,
  layoutLineOf,
  LINE_NUDGE,
  lineStarts,
  listenModel,
  markAt,
  markedParagraphs,
  markKey,
  offsetAtX,
  pageOfLine,
  piecesOf,
  rangeOfLines,
  runAtSpot,
  startFrom,
  type Mark,
  type Range,
  type Spot,
} from "../listen";
import type { LocalPosition } from "../offline";
import {
  afterTurn,
  besideStep,
  dragOffset,
  dragStep,
  endOffset,
  QUICK_MS,
  SWIPE,
  turnCompletes,
  turnDuration,
  turnLayers,
  TURN_MS,
  type LayerMove,
  type Step,
} from "../pageturn";
import { getBrightnessAsync, giveBrightnessBack, takeBrightness } from "../brightness";
import {
  followEvent,
  following,
  followVoice,
  getPlayerState,
  holdAt,
  listen,
  usePlayerWith,
  type PlayerState,
  type StartAt,
} from "../player";
import { getPosition, setPosition, syncPosition } from "../positions";
import {
  asPosition,
  autoAwakeMs,
  batteryText,
  brightnessAt,
  brightnessFraction,
  autoStep,
  autoTurning,
  AWAKE_CHOICES,
  awakeMs,
  bookIndex,
  changesLayout,
  clockText,
  colourLeft,
  coloursOf,
  contrast,
  chapterNumber,
  chapterPosition,
  clampPlace,
  earlyMoveStands,
  excerpt,
  hasBookmarkIn,
  hexColour,
  keyboardShrink,
  layoutKeyOf,
  layoutOf,
  lineHeightFor,
  lineHeightStyle,
  LOW_CONTRAST,
  MARGIN_LABELS,
  MARGIN_NAMES,
  MARGINS,
  MODE_LABELS,
  movedElsewhere,
  pageOf,
  pagesOf,
  PARAGRAPH_LABELS,
  PARAGRAPH_NAMES,
  PARAGRAPH_SPACINGS,
  paragraphsInView,
  paragraphsOnPage,
  partAfter,
  partBefore,
  partEnd,
  partOf,
  partStart,
  placeAtFraction,
  placeAtScroll,
  placeOf,
  placeOfPage,
  progressOf,
  READER_MODES,
  READER_THEMES,
  samePart,
  SCRIPTS,
  SCROLL_REST_MS,
  scrollOffsetFor,
  scrollTopOf,
  SEARCH_LIMIT,
  searchBook,
  shouldStore,
  SIZE_MAX,
  SIZE_MIN,
  sizeAt,
  sizeFraction,
  sizeStep,
  SPACING_LABELS,
  SPACING_NAMES,
  SYNC_DELAY_MS,
  TAP_LABELS,
  TAP_MODES,
  tapZone,
  THEME_LABELS,
  THEME_NAMES,
  turnPage,
  TURN_LABELS,
  TURN_MODES,
  visibleBookmarks,
  volumeKeysTurn,
  volumeStep,
  waitsForFace,
  type Awake,
  type BookIndex,
  type Bookmark,
  type Layout,
  type LineSpacing,
  type Measure,
  type Page,
  type ParagraphSpacing,
  type ParagraphRef,
  type ReaderPlace,
  type ReaderSettings,
  type SearchHit,
  type SearchResult,
  type TurnMode,
} from "../reader";
import { useReaderSettings } from "../readerSettings";
import { mergeHits, searchQueries, writtenInTraditional } from "../script";
import { useTraditional, type Display } from "../scriptConvert";
import { markOpened } from "../shelfStore";
import { localText, syncText } from "../store";
import { color, font, space } from "../theme";
import type { Book, BookText } from "../types";
import type { Lines, Run } from "../types";
import { Link, Muted } from "../ui";
import { useRemote } from "../useRemote";
import { takeVolumeKeys, volumeKeysAvailable } from "../volumeKeys";
import { useChapterName } from "./Book";
import { AudioCard, FlagSheet, FloatWindow, Headphone, HoldMenu, ListenBar, ListenPanel, markColours } from "./Listen";
import { Chip, Close, lookOf, Sheet, Slider, spoken, useStable, type Look } from "./readerUi";

const PAGE_TOP = 10; // above it
const INDENT = "　　"; // a paragraph's first line starts two characters in
const DRAG = 12; // a finger that has moved this far is dragging, not tapping
const ROW = 48; // a chapter in the contents
const ENTRY = 60; // a bookmark, a search result: at least this tall
const SHOWN_EVERY_MS = 150; // how often the progress line follows a scroll under way
const AWAKE_TAG = "reader";
// The custom colours' quick choices (any other is typed as hex).
const TEXT_SWATCHES = ["#000000", "#2b2b2b", "#5b4636", "#253826", "#c9c9d1", "#ffffff"];
const BACKGROUND_SWATCHES = ["#ffffff", "#faf6ee", "#f4ecd8", "#cfe6cf", "#1e2a36", "#000000"];

const FACE_WAIT_MS = 4000; // the longest the reader waits for its font or the converter before showing the text
const BATTERY_EVERY_MS = 60_000; // the battery's level is asked for once a minute (its listener only tells low and okay)

type Timer = ReturnType<typeof setTimeout>;
type SheetName = "contents" | "display" | "search" | "listen";
type DisplayTab = "text" | "colours" | "page";
type Found = { query: string; result: SearchResult };
/** A generation's column as measured; `startY`: where scroll mode first shows it. */
type Laid = { gen: string; layout: Layout; startY: number };
/** What the voice reads now, and the line of the column it is on (-1: not in this column). */
type Voice = { mark: Mark; key: string; line: number };
/** The backgrounds of the marked text (see markColours in Listen.tsx). */
type Wash = { line: string; now: string };

/** Sizes of the text: `line` is how tall a line is drawn, `asked` what the style says to get that. */
type Type = {
  size: number;
  line: number;
  asked: number;
  gap: number; // after a paragraph
  headSize: number;
  headLine: number;
  headAsked: number;
  headGap: number;
};

function typeOf(size: number, spacing: LineSpacing, paragraph: ParagraphSpacing, ratio: number): Type {
  const headSize = Math.round(size * 1.3);
  const line = lineHeightFor(size, spacing, ratio);
  const headLine = lineHeightFor(headSize, spacing, ratio);
  return {
    size,
    line,
    asked: lineHeightStyle(line, ratio),
    gap: Math.round(size * PARAGRAPH_SPACINGS[paragraph]),
    headSize,
    headLine,
    headAsked: lineHeightStyle(headLine, ratio),
    headGap: Math.round(size * 0.8),
  };
}

// --- small helpers ---------------------------------------------------------------------------

/** True once `on` has lasted `ms`: a wait that short shows nothing. */
function useLate(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) return setLate(false);
    const timer = setTimeout(() => setLate(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on && late;
}

/**
 * Whether the system is in dark mode, asked only while `follow` is on. The app is set to
 * light (app.json "userInterfaceStyle"; iOS: App.tsx), which also hides the system's mode
 * from it. So
 * while the reader follows the system, the app's own mode is set to follow the system too
 * (the reader draws everything in its own colours), and put back to light afterwards for
 * the rest of the app, which has only light colours.
 */
function useSystemDark(follow: boolean): boolean {
  const scheme = useColorScheme();
  useEffect(() => {
    if (!follow) return;
    Appearance.setColorScheme("unspecified");
    return () => Appearance.setColorScheme("light");
  }, [follow]);
  return follow && scheme === "dark";
}

/**
 * Whether the phone shows a 24-hour clock (unknown: yes). Asked at each drawing of the clock
 * (once a minute, and on coming back to the app), so a change in the phone's settings shows
 * without a restart; the call is synchronous and cheap.
 */
function uses24hourClock(): boolean {
  try {
    return getCalendars()[0]?.uses24hourClock !== false;
  } catch {
    return true;
  }
}

/** Only this redraws as the player reports the time, twice a second; it tells the reader. */
function Ticker({ onTick }: { onTick: (time: number) => void }) {
  const time = usePlayerWith(timeOf);
  useEffect(() => onTick(time), [time, onTick]);
  return null;
}
const timeOf = (s: PlayerState) => s.currentTime;

// --- the screen: finding the text ------------------------------------------------------------

/** The back control's words: the page back leads to (the book's page or the shelf). */
const backKey = (below: Route | null) => (below?.name === "book" ? "backBook" : "backShelf");

export function ReaderScreen({ id }: { id: string }) {
  const { t } = useI18n();
  const nav = useNav();
  const backLabel = backKey(nav.below);
  const [settings, , loaded] = useReaderSettings();
  const systemDark = useSystemDark(loaded && settings.followSystem);
  // The font and the Traditional characters are ready before the text is first laid out
  // (or, if they take too long, the text shows without them and is laid out again later).
  // Only then: one chosen in the reader is waited for by Reading itself (waitsForFace).
  const [opened, setOpened] = useState<{ text: BookText | null; position: LocalPosition | null } | null>(null);
  const script = useTraditional(loaded && settings.script === "traditional");
  // iOS's sans and serif have a cut for each script: the one the text on screen is in.
  const written = useMemo(
    () => Platform.OS === "ios" && opened?.text != null && writtenInTraditional(opened.text.chapters),
    [opened],
  );
  // The bundled serif (iOS) waits until the script is known, so that only its one file is loaded.
  const scriptKnown = Platform.OS !== "ios" || settings.font !== "serif" || (opened !== null && (written || !script.waiting));
  const face = useFont(loaded && scriptKnown ? settings.font : "sans", written || script.display !== null); // only whether it is ready
  const preparing = face.waiting || script.waiting;
  const gaveUp = useLate(preparing, FACE_WAIT_MS);
  const [readingShown, setReadingShown] = useState(false); // Reading has been shown: never taken down again
  const unpaired = useStable(nav.unpaired);
  useEffect(() => {
    let live = true;
    (async () => {
      let text = await localText(id).catch(() => null);
      if (!text) {
        // Not on this phone yet: one try at the laptop.
        try {
          await syncText(id);
          text = await localText(id);
        } catch (err) {
          if (isUnauthorised(err)) {
            if (live) unpaired();
            return;
          }
          text = null;
        }
      }
      // The device's position is used at once; the laptop is asked after the reader shows.
      const position = await getPosition(id).catch(() => null);
      if (live) setOpened({ text, position });
      if (live && text) markOpened(id).catch(() => {}); // the shelf's "last read" and "new"
    })();
    return () => {
      live = false;
    };
  }, [id, unpaired]);

  if (!opened || !loaded || waitsForFace({ shown: readingShown, preparing, gaveUp })) {
    const paper = loaded ? coloursOf(settings, systemDark).background : color.background;
    return <SafeAreaView style={[styles.root, { backgroundColor: paper }]} />;
  }
  const { text } = opened;
  if (!text || text.chapters.every((c) => c.paragraphs.length === 0)) {
    return (
      <SafeAreaView style={[styles.root, styles.none]} edges={["top", "left", "right", "bottom"]}>
        <Link label={t(backLabel)} onPress={nav.pop} />
        <Muted>{t("readNoText")}</Muted>
      </SafeAreaView>
    );
  }
  // Latched in this render (React draws it again at once, before anything is shown), so
  // `start` is used only by the one Reading this screen ever mounts.
  if (!readingShown) setReadingShown(true);
  return <Reading id={id} text={text} written={written} start={opened.position} systemDark={systemDark} />;
}

// --- the screen: reading ---------------------------------------------------------------------

type ReadingProps = {
  id: string;
  text: BookText;
  written: boolean; // in Traditional characters (iOS only, else false)
  start: LocalPosition | null;
  systemDark: boolean;
};

function Reading({ id, text, written, start, systemDark }: ReadingProps) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const chapterName = useChapterName();
  const [settings, update] = useReaderSettings();
  const index = useMemo(() => bookIndex(text), [text]);
  const colours = coloursOf(settings, systemDark);
  const look = useMemo(
    () => lookOf({ background: colours.background, text: colours.text, dark: colours.dark }),
    [colours.background, colours.text, colours.dark],
  );
  const ratio = PixelRatio.get();
  const type = useMemo(
    () => typeOf(settings.size, settings.spacing, settings.paragraph, ratio),
    [settings.size, settings.spacing, settings.paragraph, ratio],
  );
  const mode = settings.mode;
  const margin = MARGINS[settings.margin];
  // The font and the characters the text is drawn in now. They follow the settings through
  // `shownFace` and `shown`, which change only together with keeping the line at the top
  // (the effect after keepPlace, below): a font or the converter may be ready only later.
  const scriptNow = useTraditional(settings.script === "traditional");
  const fontNow = useFont(settings.font, written || scriptNow.display !== null);
  const [shownFace, setShownFace] = useState(fontNow.family);
  const [shown, setShown] = useState<{ display: Display | null }>(() => ({ display: scriptNow.display }));
  // iOS: while a font loads, the text stays as it is, characters too. Without this a change
  // of script showed the new characters in the other script's serif, or in the sans, first.
  const holding = Platform.OS === "ios" && fontNow.waiting;
  const display = shown.display;
  /** A piece of the book's text as it is shown (in Traditional characters when that is on). */
  const showText = useCallback((s: string) => (display ? display.text(s) : s), [display]);

  // The book: for the chapters' names and which of them have audio. The reader works
  // without it (the names are then the heading lines).
  const remote = useRemote<BookSnapshot>(() => api<Book>(`/api/books/${id}`), [id], {
    onUnauthorised: nav.unpaired,
    cache: { read: () => localBook(id) },
  });
  const book = remote.data;
  const offline = isNetwork(remote.error);
  const chapters = useMemo(() => new Map((book?.chapters ?? []).map((c) => [c.index, c])), [book]);
  const [have, setHave] = useState<Set<number>>(() => new Set());
  useEffect(() => {
    const refresh = () => {
      try {
        setHave(playableIndexes(id)); // on the phone, or in the cloud
      } catch {
        setHave(new Set());
      }
    };
    refresh();
    return onLocalChange(refresh);
  }, [id]);
  const ownName = (chapter: number): string => {
    const known = chapters.get(chapter);
    if (known) return chapterName(known);
    const own = text.chapters[chapterPosition(index, chapter)];
    return own?.heading && own.paragraphs[0] ? own.paragraphs[0] : String(chapterNumber(index, chapter).n);
  };
  const nameOf = (chapter: number): string => showText(ownName(chapter));

  // `anchor` is the place the reader was last told to show: where it opened, a jump, a
  // page turned to. What is on screen follows from it (and in scroll mode from how far
  // the user has scrolled since); that is `here`, further down.
  const [anchor, setAnchor] = useState<ReaderPlace>(() => placeOf(index, start));
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const [laid, setLaid] = useState<Laid | null>(null);
  const [scrolled, setScrolled] = useState<{ gen: string; y: number } | null>(null);
  const [extent, setExtent] = useState<{ gen: string; height: number } | null>(null);
  const [menu, setMenu] = useState(false);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [tint, setTint] = useState<ParagraphRef | null>(null);
  const [found, setFound] = useState<Found | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [panel, setPanel] = useState(false); // the listen panel
  const [touch, setTouch] = useState<ReaderPlace | null>(null); // a long press: its menu
  const [flagging, setFlagging] = useState<Run | null>(null);
  const [active, setActive] = useState(() => AppState.currentState === "active");
  const marks = useBookmarks(id);

  const located = partOf(index, anchor);
  const partKey = `${located.chapter}:${located.from}:${located.to}`;
  // The same object for as long as the anchor stays in one part.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const part = useMemo(() => located, [index, partKey]);
  const paragraphs = useMemo(() => {
    const own = text.chapters[chapterPosition(index, part.chapter)]?.paragraphs ?? [];
    return own.slice(part.from, part.to).map((p) => (typeof p === "string" ? p : ""));
  }, [text, index, part]);
  // As drawn: each paragraph the same length as the original, so every offset holds (script.ts).
  const shownParagraphs = useMemo(() => (display ? paragraphs.map((p) => display.text(p)) : paragraphs), [paragraphs, display]);
  const headed = part.from === 0 && index.chapters[chapterPosition(index, part.chapter)]?.heading === true;
  // Everything a column's layout depends on. Empty until the room for it is known.
  // The font and the characters as drawn join it too: they are what the settings ask for
  // once loaded, and until then what was drawn before.
  const drawnAs = `${shownFace ?? "-"}|${display ? "tw" : "-"}`;
  const layoutKey = box ? [partKey, layoutKeyOf(settings), drawnAs, Math.round(box.width)].join("|") : "";
  // Each new column has a generation of its own, also when it comes back to a layout seen
  // before (the same part again after another one): what was kept of an earlier column
  // (its layout, its scroll offset, its height) must never be taken for the new one's.
  const generation = useRef({ key: "", n: 0 }).current;
  if (layoutKey !== generation.key) {
    generation.key = layoutKey;
    generation.n += 1;
  }
  const gen = layoutKey ? `${layoutKey}|${generation.n}` : "";
  const ready = laid && laid.gen === gen ? laid : null;

  const pages = useMemo(
    () => (ready && mode === "pages" && box ? pagesOf(ready.layout, box.height) : null),
    [ready, mode, box],
  );
  const pageNo = ready && pages ? pageOf(ready.layout, pages, anchor) : 0;
  const page = pages ? pages[pageNo] : null;
  // Scroll mode cannot put a line at the top that is less than a screenful from the end
  // of what is scrolled: an offset asked for is what the scroll view can give.
  const reach = box && extent && extent.gen === gen ? Math.max(0, extent.height - box.height) : null;
  const within = (top: number) => (reach === null ? top : Math.min(top, reach));
  const y = ready ? within(scrolled && scrolled.gen === gen ? scrolled.y : ready.startY) : 0;

  // What is on screen: the place of the first line at the top, and the paragraphs shown.
  const here: ReaderPlace = !ready
    ? clampPlace(index, anchor)
    : page
      ? placeOfPage(ready.layout, page)
      : placeAtScroll(ready.layout, y);
  const view = !ready
    ? null
    : page
      ? paragraphsOnPage(ready.layout, page)
      : paragraphsInView(ready.layout, y, box?.height ?? 0);
  const hereRef = useRef(here);
  hereRef.current = here;
  const viewRef = useRef(view);
  viewRef.current = view;
  const progress = progressOf(index, here);
  const marked = hasBookmarkIn(marks, view);
  const before = useMemo(() => partBefore(index, part), [index, part]);
  const after = useMemo(() => partAfter(index, part), [index, part]);

  // --- listening -------------------------------------------------------------------------

  // What the reader needs of the player: it changes seldom (not with the time).
  const pickListen = useCallback(
    (p: PlayerState) => ({
      book: p.now?.book.id ?? p.held?.book.id ?? null,
      title: p.now?.book.title ?? p.held?.book.title ?? "",
      index: p.now?.book.id === id ? p.now.index : null,
      lines: p.now?.book.id === id ? p.now.lines : null,
      offline: p.now?.offline ?? false,
      loaded: Boolean(p.now),
      playing: p.playing && p.now?.book.id === id,
      anyPlaying: p.playing, // this book or another: the volume keys set the volume then
      follow: p.follow?.book === id ? p.follow.state : null,
      held: p.held?.book.id === id ? p.held : null,
    }),
    [id],
  );
  const ls = usePlayerWith(pickListen);
  const playing = ls.playing;
  const mine = ls.book === id;
  const other = ls.book !== null && ls.book !== id ? { id: ls.book, title: ls.title } : null;
  const isFollowing = mine && ls.follow?.mode === "following";
  const paragraphsOf = useCallback(
    (chapter: number) =>
      (text.chapters[chapterPosition(index, chapter)]?.paragraphs ?? []).map((p) => (typeof p === "string" ? p : "")),
    [text, index],
  );
  // Where each line of the chapter playing lies in its text; built once per chapter's lines.
  const model = useMemo(
    () => (ls.lines && ls.index !== null ? listenModel(ls.lines.runs, paragraphsOf(ls.index)) : null),
    [ls.lines, ls.index, paragraphsOf],
  );
  const [voice, setVoice] = useState<Voice | null>(null);
  const voiceRef = useRef<Voice | null>(null);
  // Each paragraph's real line breaks, as its onTextLayout reported them, for this column.
  const breaks = useRef({ gen: "", starts: new Map<number, number[]>() }).current;
  if (breaks.gen !== gen) {
    breaks.gen = gen;
    breaks.starts = new Map();
  }
  const startsOf = useCallback((paragraph: number) => breaks.starts.get(paragraph), [breaks]);

  // --- the one position ------------------------------------------------------------------

  const moved = useRef(false); // the user has moved since the reader opened
  const pending = useRef(false); // a jump is to be stored once its page is laid out
  const gone = useRef(false); // the reader has closed
  const storing = useRef<Promise<void>>(Promise.resolve());
  // Until the laptop has answered on opening, moves are held here (the last one), not
  // stored: they were made from the place this phone had, and the laptop may have a newer
  // one (see release). `followed`: the reader has followed the voice since opening, so this
  // phone's own player may have moved the reading place (both places, see player.ts).
  // `decide`: the answer is in, waiting for a scroll under way to rest (`wait`).
  const early = useRef({
    answered: false,
    place: null as ReaderPlace | null,
    followed: following(id),
    decide: null as (() => void) | null,
    wait: null as Timer | null,
  }).current;
  useEffect(() => {
    if (isFollowing) early.followed = true;
  }, [isFollowing, early]);
  const syncTimer = useRef<Timer | null>(null);
  // Scroll mode: where the column is scrolled to, whether by the user's finger, and the
  // wait for a scroll to come to rest.
  const scroll = useRef({ y: 0, touched: false, rest: null as Timer | null, shown: 0 }).current;
  const scroller = useRef<ScrollViewInstance | null>(null);

  /** A place the user moved to becomes the book's reading place, if the rule says so. One at a time. */
  const store = useStable((place: ReaderPlace) => {
    if (!early.answered) {
      early.place = place;
      return;
    }
    storing.current = storing.current
      .then(async () => {
        const stored = await getPosition(id, "reading");
        // While the reader follows the voice, the player keeps both places.
        if (!shouldStore(stored, place, following(id))) return;
        await setPosition(id, "reading", asPosition(place));
        if (syncTimer.current) clearTimeout(syncTimer.current);
        if (gone.current) return; // leaving has sent it already
        syncTimer.current = setTimeout(() => {
          syncTimer.current = null;
          syncPosition(id).catch(() => {}); // unreachable: it stays on the phone and goes later
        }, SYNC_DELAY_MS);
      })
      .catch(() => {});
  });

  const stopRest = () => {
    if (scroll.rest !== null) clearTimeout(scroll.rest);
    scroll.rest = null;
    scroll.touched = false;
  };
  /** The user's scroll has come to rest: that is a move. */
  const rested = useStable(() => {
    scroll.rest = null;
    if (mode !== "scroll" || !ready) return;
    const at = scroll.y;
    setScrolled((s) => (s && s.gen === gen && s.y === at ? s : { gen, y: at }));
    moved.current = true;
    setTint(null);
    store(placeAtScroll(ready.layout, at));
  });
  const awaitRest = () => {
    if (scroll.rest !== null) clearTimeout(scroll.rest);
    scroll.rest = setTimeout(rested, SCROLL_REST_MS);
  };
  /** A scroll that has not rested its 400 ms yet counts now (the reader is being left). */
  const flushRest = () => {
    if (scroll.rest === null) return;
    clearTimeout(scroll.rest);
    rested();
  };

  /** Shows a place. Not by itself a move of the user's: nothing is stored. */
  const show = useStable((to: ReaderPlace) => {
    const target = clampPlace(index, to);
    stopRest(); // what the reader does itself is not the user scrolling
    setAnchor(target);
    if (mode !== "scroll" || !ready || !samePart(partOf(index, target), part)) return;
    // The same part, laid out already: only how far it is scrolled changes.
    const top = within(scrollTopOf(ready.layout, target));
    scroll.y = top;
    scroller.current?.scrollTo({ y: scrollOffsetFor(top, ratio), animated: false });
    setScrolled({ gen, y: top });
  });
  /** The user goes somewhere: contents, a bookmark, a search hit, the slider, a page turn. */
  const jump = useStable((to: ReaderPlace, mark: ParagraphRef | null = null) => {
    followEvent(id, "move"); // a reading move: the reader no longer follows the voice
    moved.current = true;
    pending.current = true;
    setTint(mark);
    show(to);
  });
  /** What is on screen, in scroll mode by the offset itself (`here` follows it a little late). */
  const exactHere = () => (mode === "scroll" && ready ? placeAtScroll(ready.layout, within(scroll.y)) : hereRef.current);
  /** Before the text is laid out anew (settings, a new size): the line at the top stays. */
  const keepPlace = useStable(() => {
    flushRest();
    setAnchor(exactHere());
  });
  // A font or the converter has become ready (or gone): the text is laid out anew in it, the
  // line at the top staying at the top. Each failure is said once, the text staying as it was.
  useEffect(() => {
    const face = fontNow.family !== shownFace;
    const script = scriptNow.display !== display;
    if (holding || (!face && !script)) return;
    keepPlace();
    if (face) setShownFace(fontNow.family);
    if (script) setShown({ display: scriptNow.display });
  }, [holding, fontNow.family, scriptNow.display, shownFace, display, keepPlace]);
  useEffect(() => {
    if (fontNow.failed) setNote(t("readFontFailed"));
  }, [fontNow.failed, t]);
  useEffect(() => {
    if (scriptNow.failed) setNote(t("readScriptFailed"));
  }, [scriptNow.failed, t]);

  /** Moves not stored yet (a scroll not at rest, a jump not laid out) are stored now. */
  const settle = () => {
    flushRest();
    if (!pending.current) return;
    pending.current = false;
    store(hereRef.current); // before its layout: the place jumped to
  };

  /**
   * The laptop has answered on opening (`newer`: with a newer reading place), or cannot, or
   * the reader is being left with a move that stands whatever it answers: the move held
   * meanwhile is stored, unless it was a small one that would go over the newer place.
   * Returns whether it was dropped. Once only.
   */
  const release = useStable((newer: boolean): boolean => {
    if (early.answered) return false;
    settle(); // a scroll not at rest, a jump not laid out: held too
    early.answered = true;
    const at = early.place;
    early.place = null;
    if (!at) return false;
    if (!earlyMoveStands(placeOf(index, start), at, newer)) return true;
    store(at);
    return false;
  });

  // A jump is stored as what it put on screen, which is known once that is laid out.
  useEffect(() => {
    if (!ready || !pending.current) return;
    pending.current = false;
    store(hereRef.current);
  }, [ready, anchor, store]);

  // On opening: the bookmarks and the places are exchanged with the laptop. If it had a
  // newer reading place (another device, the web UI) and the user has not moved (or only
  // a little, see release), go there.
  useEffect(() => {
    let live = true;
    syncBookmarks(id).catch(() => {});
    syncPosition(id)
      .then(() => getPosition(id, "reading"))
      .then((latest) => {
        const newer = movedElsewhere(start, latest);
        // Another device's place, as far as can be told: while the reader followed the
        // voice, this phone's player stored the reading place itself, and a move held
        // meanwhile stands as it always did.
        const theirs = newer && !early.followed && !following(id);
        const decide = () => {
          if (early.wait) clearTimeout(early.wait);
          early.wait = null;
          // A scroll under way (a finger on the column, or its momentum) is decided once it
          // rests: the column is not moved under the finger, and the rest of the drag counts.
          if (!early.answered && scroll.rest !== null) {
            early.wait = setTimeout(decide, SCROLL_REST_MS);
            return;
          }
          early.decide = null;
          const held = early.place !== null || scroll.rest !== null || pending.current;
          if (release(theirs)) moved.current = false;
          // The reader was left meanwhile: what was stored is sent, as leaving would have.
          else if (held && gone.current) storing.current.then(() => syncPosition(id)).catch(() => {});
          // While the reader follows the voice, the voice decides what is shown.
          if (!live || moved.current || following(id) || !newer) return;
          show(placeOf(index, latest));
        };
        early.decide = decide;
        decide();
      })
      .catch(() => {
        release(false); // the laptop cannot be reached: the moves stand
      });
    return () => {
      live = false;
    };
  }, [id, index, start, show, release]);

  // Leaving the reader, and the app going to the background: what is not sent yet goes now.
  const leave = useStable(() => {
    settle();
    early.decide?.(); // the laptop has answered, the scroll waited for has just been settled
    // A move still held for the laptop's answer: one that stands whatever it answers is
    // stored now (the app may not come back to store it). A small one waits for the answer,
    // which may still drop it: stored now with a fresh time, it would be sent over a newer
    // place by the exchange still running. If the app is ended first it is lost, and the
    // reading place stays where the reader opened, in that same paragraph.
    if (!early.answered && early.place && earlyMoveStands(placeOf(index, start), early.place, true)) release(false);
    if (syncTimer.current) clearTimeout(syncTimer.current);
    syncTimer.current = null;
    storing.current.then(() => syncPosition(id)).catch(() => {});
    syncBookmarks(id).catch(() => {});
  });
  useEffect(() => {
    gone.current = false;
    const sub = AppState.addEventListener("change", (s) => {
      setActive(s === "active");
      if (s !== "active") leave();
    });
    return () => {
      sub.remove();
      gone.current = true;
      leave();
    };
  }, [leave]);

  // The screen stays on only while the reader is shown and the setting asks for it: always,
  // or for some minutes after the last touch (any touch in the reader, a page turned by
  // auto page turn, coming back to the app), after which the system's own timeout applies.
  // Auto page turn also keeps it on by itself, whatever the setting (`autoAwake`, below).
  const awakeFor = awakeMs(settings.awake);
  const [awake, setAwake] = useState(awakeFor > 0);
  const awakeNow = useRef(awake);
  const awakeTimer = useRef<Timer | null>(null);
  const poke = useStable(() => {
    if (!(awakeFor > 0) || awakeFor === Infinity) return;
    if (awakeTimer.current) clearTimeout(awakeTimer.current);
    awakeTimer.current = setTimeout(() => {
      awakeTimer.current = null;
      awakeNow.current = false;
      setAwake(false);
    }, awakeFor);
    if (awakeNow.current) return; // a touch while on only moves the end: no new render
    awakeNow.current = true;
    setAwake(true);
  });
  useEffect(() => {
    awakeNow.current = awakeFor > 0;
    setAwake(awakeFor > 0);
    poke(); // a number of minutes counts from now
    return () => {
      if (awakeTimer.current) clearTimeout(awakeTimer.current);
      awakeTimer.current = null;
    };
  }, [awakeFor, poke]);
  useEffect(() => {
    if (active) poke();
  }, [active, poke]);

  // Going back closes a sheet, then the menu, and only then leaves the reader (back.tsx, nav.tsx).
  const back = useStable(() => {
    if (flagging) setFlagging(null);
    else if (touch) setTouch(null);
    else if (panel) setPanel(false);
    else if (sheet) setSheet(null);
    else if (menu) setMenu(false);
    else return false;
    return true;
  });
  useEffect(() => onBack(back), [back]);

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), 1800);
    return () => clearTimeout(timer);
  }, [note]);

  // --- the text column -------------------------------------------------------------------

  // What around the page sets its size: the title, the page row, the status bar.
  const frame = [
    settings.showTitle,
    settings.showProgress || settings.showClock || settings.showBattery || (mode === "pages" && settings.tap === "anywhere"),
    settings.statusBar,
  ].join();
  const boxFrame = useRef(frame);
  const onBox = useStable((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    if (box && box.width === width && box.height === height) return;
    // The keyboard of a field in a sheet (search, a typed colour) makes the window shorter
    // for a while: the page behind it keeps its size, so the place read does not move (and
    // a search hit is gone to, and stored, on the page it is read on).
    if (keyboardShrink(box && { ...box, frame: boxFrame.current }, { width, height, frame }, sheet !== null)) return;
    if (box) keepPlace();
    boxFrame.current = frame;
    setBox({ width, height });
  });

  const onMeasures = useStable((from: string, measures: Measure[]) => {
    if (from !== gen) return; // a column that is gone, heard from late
    const layout = layoutOf(index, part, measures);
    if (!layout) return;
    if (laid && laid.gen === from) {
      setLaid({ ...laid, layout }); // laid out again: how far it is scrolled stays
      return;
    }
    const startY = mode === "scroll" ? scrollTopOf(layout, anchor) : 0;
    stopRest();
    scroll.y = startY;
    setLaid({ gen: from, layout, startY });
  });

  // `ended`: the report at the end of a drag or of its momentum. Those always arrive,
  // with the offset the column stopped at; of the reports while it moves some are left
  // out, the last one too.
  const onScrollY = useStable((from: string, top: number, ended: boolean) => {
    if (from !== gen) return;
    scroll.y = top;
    if (!scroll.touched) {
      // The reader's own scroll (opening, a jump), reported as it really ended up.
      setScrolled((s) => (s && s.gen === from && s.y === top ? s : { gen: from, y: top }));
      return;
    }
    awaitRest();
    if (!ended && Date.now() - scroll.shown < SHOWN_EVERY_MS) return;
    scroll.shown = Date.now();
    setScrolled({ gen: from, y: top });
  });
  // Only a finger starts a drag: from then on, where the column rests is the user's doing.
  // Pages mode: a finger has started a swipe. Like a drag, from then on the user's.
  const onGrab = useStable(() => {
    followEvent(id, "move");
    moved.current = true;
  });
  const onDrag = useStable((from: string) => {
    if (from !== gen) return;
    followEvent(id, "move");
    scroll.touched = true;
    moved.current = true; // a place from the laptop no longer moves the screen
  });
  const onExtent = useStable((from: string, height: number) => {
    if (from !== gen) return;
    setExtent((e) => (e && e.gen === from && e.height === height ? e : { gen: from, height }));
  });

  // Pages mode with a page turn effect (slide, cover): a turn to the page beside this one
  // in the same part is animated by the pane, which then reports it (`turned`); a turn to
  // another part is instant (its pages are not laid out before it is opened).
  const turner = useRef<Turner | null>(null);
  const [turning, setTurning] = useState(false); // a turn is being dragged or animated
  const turn = useStable((step: Step) => {
    if (!ready || !pages) return; // the page is not laid out yet
    const to = turnPage(index, part, pages.length, pageNo, step);
    if (to.to === "page" && turner.current?.(step, false)) {
      followEvent(id, "move"); // a reading move from the start of its animation
      moved.current = true;
      return;
    }
    if (to.to === "page") jump(placeOfPage(ready.layout, pages[to.page]));
    else if (to.to === "part") jump(to.at === "start" ? partStart(to.part) : partEnd(index, to.part));
    else if (step > 0) setNote(t("readEndOfBook"));
  });
  /** The pane has finished an animated turn: the page beside is the one shown now. */
  const turned = useStable((step: Step, follow: boolean) => {
    if (!ready || !pages) return;
    const next = pageNo + step;
    if (next < 0 || next >= pages.length) return;
    const target = placeOfPage(ready.layout, pages[next]);
    if (follow) show(target); // the voice turned it: not a move of the user's
    else jump(target);
  });
  const tapPage = useStable((x: number) => {
    if (menu) return setMenu(false); // with the menu up, a tap on the text only puts it away
    const zone = tapZone(x, box?.width ?? 0, settings.tap);
    if (zone === "menu") setMenu(true);
    else turn(zone === "forward" ? 1 : -1);
  });
  const tapText = useStable(() => setMenu(!menu));
  // Scroll mode's controls around the text. An earlier part of the same chapter opens at
  // its end (the text goes on upwards); a previous chapter opens at its start.
  const toBefore = useStable(() => {
    if (!before) return;
    const same = before.chapter === part.chapter;
    jump(same ? partEnd(index, before) : { chapter: before.chapter, paragraph: 0, offset: 0 });
  });
  const toAfter = useStable(() => {
    if (after) jump(partStart(after));
  });

  // Auto page turn: the next page after the set number of seconds, counted again from every
  // page change (also one the user makes). It waits while the menu or a sheet is up and
  // while the player plays this book (the listening has the place then). Scroll mode moves
  // on by a screen less a line. At the end of the book it says so and stops: nothing
  // changes after that, so the wait does not start again.
  // A turn being dragged or animated holds it too; its wait starts again after the turn.
  const autoOn =
    !turning &&
    autoTurning({
      autoTurn: settings.autoTurn,
      playing,
      menu,
      sheet: sheet !== null,
      active,
      ready: ready !== null,
    });
  const autoNext = useStable(() => {
    poke(); // a timed screen setting counts it as a touch: its minutes start again
    if (mode === "pages") return turn(1);
    if (!ready || !box) return;
    const top = within(scroll.y);
    if (reach !== null && top >= reach - 1) {
      if (after) toAfter();
      else setNote(t("readEndOfBook"));
      return;
    }
    jump(placeAtScroll(ready.layout, top + Math.max(type.line, box.height - type.line)));
  });
  const scrolledY = scrolled && scrolled.gen === gen ? scrolled.y : null;
  // While it runs, the screen stays on from page to page under any screen setting: Android's
  // timeout counts only touches, so under "as the system" the screen would go dark, the app
  // would go to the background and the turning would stop. At the end of the book the pages
  // stop changing, and a little after the last wait the system's timeout applies again.
  const [autoAwake, setAutoAwake] = useState(false);
  useEffect(() => {
    if (!autoOn) return;
    setAutoAwake(true);
    const timer = setTimeout(autoNext, settings.autoSeconds * 1000);
    const awakeTimer = setTimeout(() => setAutoAwake(false), autoAwakeMs(settings.autoSeconds));
    return () => {
      clearTimeout(timer);
      clearTimeout(awakeTimer);
    };
  }, [autoOn, settings.autoSeconds, autoNext, gen, pageNo, scrolledY]);
  const keepOn = awake || (autoOn && autoAwake);
  useEffect(() => {
    if (!keepOn) return;
    activateKeepAwakeAsync(AWAKE_TAG).catch(() => {});
    return () => {
      deactivateKeepAwake(AWAKE_TAG).catch(() => {});
    };
  }, [keepOn]);

  // The reader's own brightness (none: the system's) holds only while the reader is shown and
  // the app is in front; leaving either gives the screen back to the system's brightness, and
  // coming back sets it again. While its slider is dragged, the brightness follows the finger.
  const [brightDrag, setBrightDrag] = useState<number | null>(null);
  const brightness = brightDrag ?? settings.brightness;
  const lit = brightness !== null && active;
  useEffect(() => {
    if (!lit) return;
    return () => {
      giveBrightnessBack();
    };
  }, [lit]);
  useEffect(() => {
    if (lit && brightness !== null) takeBrightness(brightness);
  }, [lit, brightness]);
  /** The brightness slider switched on: it starts at the brightness the screen has now. */
  const ownBrightness = () => {
    getBrightnessAsync()
      .then((now) => brightnessAt(brightnessFraction(now)))
      .catch(() => brightnessAt(0.5))
      .then((b) => update({ brightness: b }));
  };

  // The volume keys turn pages while nothing plays and nothing is open over the page; then
  // the module takes them, otherwise (and always once the reader or the app is left) the
  // keys set the volume. Scroll mode moves by about a screen, like auto page turn. While the
  // text is laid out (a turn into another part) they stay taken and a press does nothing.
  const open = menu || sheet !== null || touch !== null || panel || flagging !== null;
  const keysTurn = volumeKeysTurn({
    volumeKeys: settings.volumeKeys,
    playing: ls.anyPlaying,
    open,
    active,
  });
  const onVolumeKey = useStable((key: string) => {
    const step = volumeStep(key);
    if (step === null) return;
    poke(); // a key counts as a touch for a timed screen setting
    if (mode === "pages") return turn(step);
    if (!ready || !box) return;
    const top = within(scroll.y);
    const by = Math.max(type.line, box.height - type.line);
    if (step > 0) {
      if (reach !== null && top >= reach - 1) {
        if (after) toAfter();
        else setNote(t("readEndOfBook"));
        return;
      }
      jump(placeAtScroll(ready.layout, top + by));
    } else {
      if (top <= 1) return toBefore();
      jump(placeAtScroll(ready.layout, Math.max(0, top - by)));
    }
  });
  useEffect(() => {
    if (!keysTurn) return;
    return takeVolumeKeys(onVolumeKey);
  }, [keysTurn, onVolumeKey]);

  // --- the menu's actions ----------------------------------------------------------------

  const toggleMark = () => {
    toggleBookmarks(id, view, here).then(
      () => syncBookmarksSoon(id),
      () => {},
    );
  };
  const removeMark = (mark: Bookmark) => {
    removeBookmark(id, mark).then(
      () => syncBookmarksSoon(id),
      () => {},
    );
  };
  const change = (patch: Partial<ReaderSettings>) => {
    if (changesLayout(patch)) keepPlace(); // the line at the top stays at the top
    update(patch);
  };
  // Night from the menu: an explicit choice, so it no longer follows the system.
  const toggleNight = () => update({ night: !colours.night, followSystem: false });
  /** Search in the book's own text: for the query as typed and, in Traditional, for its Simplified form too. */
  const search = (query: string): SearchResult => {
    const queries = searchQueries(query, display?.back ?? null);
    if (queries.length <= 1) return searchBook(text, query);
    return mergeHits(
      queries.map((q) => searchBook(text, q)),
      (chapter) => chapterPosition(index, chapter),
      SEARCH_LIMIT,
    );
  };
  const goFromSheet = (to: ReaderPlace, mark: ParagraphRef | null = null) => {
    setSheet(null);
    setMenu(false);
    jump(to, mark);
  };

  // --- listening: the voice in the text ------------------------------------------------

  /** The line of this column a place of the chapter playing is on; -1: not in this column. */
  const lineOfVoice = (point: Spot): number => {
    if (!ready || ls.index !== part.chapter) return -1;
    if (point.paragraph < part.from || point.paragraph >= part.to) return -1;
    return layoutLineOf(ready.layout, point, startsOf(point.paragraph));
  };
  /** The time as the player reports it: the mark changes only when what is marked does. */
  const onTick = useStable((time: number) => {
    const mark = model && ls.lines ? markAt(model, ls.lines.runs, time) : null;
    const was = voiceRef.current;
    if (!mark) {
      if (was) setVoice((voiceRef.current = null));
      return;
    }
    const key = markKey(mark);
    const line = lineOfVoice(mark.point);
    if (was && was.key === key && was.line === line) return;
    setVoice((voiceRef.current = { mark, key, line }));
  });
  // The model or the column changed: what is marked is found again.
  useEffect(() => {
    voiceRef.current = null;
    onTick(getPlayerState().currentTime);
  }, [model, ready, onTick]);
  /** A paragraph's lines, as laid out: where each starts. */
  const onLines = useStable((from: string, paragraph: number, texts: string[], indent: number) => {
    if (from !== gen) return;
    breaks.starts.set(paragraph, lineStarts(texts, indent));
  });

  // Following: the page shows the voice. In pages mode the page turns when the voice
  // reaches a line of the next one; scroll mode keeps it in a band in the upper third;
  // another part or chapter is opened at it. None of this is a move of the user's.
  useEffect(() => {
    if (!isFollowing || !voice || ls.index === null || !box) return;
    const { point } = voice.mark;
    const target: ReaderPlace = { chapter: ls.index, paragraph: point.paragraph, offset: point.offset };
    if (!samePart(partOf(index, target), part)) return show(target);
    if (!ready) return;
    const line = voice.line >= 0 ? voice.line : layoutLineOf(ready.layout, point, startsOf(point.paragraph));
    if (mode === "pages") {
      if (!pages) return;
      const to = pageOfLine(pages, line);
      if (to === pageNo) return;
      // To the page beside: a quick slide when turns are animated (the pane ignores this
      // while it is turning already); any other move is instant.
      const step = besideStep(pageNo, to);
      if (step !== null && turner.current?.(step, true)) return;
      show(placeOfPage(ready.layout, pages[to]));
      return;
    }
    const top = ready.layout.lines[line]?.top;
    if (top === undefined) return;
    const to = bandScroll(top, scroll.y, box.height);
    if (to === null) return;
    stopRest(); // the reader's own scroll, not the user's
    const y = within(to);
    scroll.y = y;
    scroller.current?.scrollTo({ y: scrollOffsetFor(y, ratio), animated: true });
    setScrolled({ gen, y });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isFollowing, voice, ls.index, ready, pages, pageNo, mode, box, part, index]);

  /** What the page (or the screen, in scroll mode) shows, by the real line breaks. */
  const shownRange = (): Range => {
    if (ready && mode === "pages" && page && page.lastLine >= page.firstLine)
      return rangeOfLines(ready.layout, page.firstLine, page.lastLine, startsOf);
    if (ready && mode === "scroll" && box) {
      const top = within(scroll.y);
      return { chapter: part.chapter, from: placeAtScroll(ready.layout, top), to: placeAtScroll(ready.layout, top + box.height) };
    }
    return { chapter: here.chapter, from: here, to: null };
  };

  /**
   * Listening from the text: the headphone (this page: on at the listening place's second
   * when that is on screen, else from the first line that starts on the page), a long press
   * ("listen from here", `spot`), the contents (`whole`: a chapter from its start, even
   * with the listening place in it). A chapter without audio says why. Another book
   * playing is replaced only once the user says so.
   */
  async function listenFrom(range: Range | null, spot: Spot | null = null, whole = false) {
    setError("");
    if (!book) return;
    const known = "attribution" in book ? (book as Book) : null; // render and analysis states
    const go = async () => {
      try {
        settle();
        const where = range ?? shownRange();
        let chapter = chapters.get(where.chapter);
        if (!chapter) return;
        let st = audioState(known, chapter, offline, have);
        let at: StartAt | undefined = whole ? 0 : undefined;
        if (st.kind === "empty") {
          // Rendered with nothing to read: the next chapter, from its start.
          const next = chapterBeside(book.chapters, chapter.index, 1);
          if (!next) return;
          chapter = next;
          st = audioState(known, next, offline, have);
          at = 0;
        }
        setMenu(false);
        setSheet(null);
        if (st.kind !== "play") return holdAt(book, chapter.index, st);
        if (at === undefined) {
          // Where the voice is: live while this book plays, else the stored listening place.
          const now = voiceRef.current;
          const heard =
            mine && ls.index !== null && now
              ? { chapter: ls.index, ...now.mark.point, seconds: getPlayerState().currentTime }
              : await getPosition(id, "listening");
          const paragraphs = paragraphsOf(chapter.index);
          at = (lines: Lines) => {
            const m = listenModel(lines.runs, paragraphs);
            if (spot) {
              const i = runAtSpot(m, spot);
              return i >= 0 ? lines.runs[i].start + LINE_NUDGE : null;
            }
            const from = startFrom(m, lines.runs, where, heard);
            return from.how === "next" ? null : from.at;
          };
        }
        await listen(book, chapter.index, at);
      } catch (err) {
        if (isUnauthorised(err)) nav.unpaired();
        else setError(errorText(lang, err));
      }
    };
    if (!other) return go();
    Alert.alert(t("listenReplaceTitle"), t("listenReplace", { title: other.title }), [
      { text: t("cancel"), style: "cancel" },
      { text: t("listenReplaceOk"), onPress: () => void go() },
    ]);
  }
  const listenHere = () => listenFrom(null);
  const listenAt = (place: ReaderPlace) => listenFrom({ chapter: place.chapter, from: place, to: null }, place);
  const listenChapter = (chapter: number) => listenFrom({ chapter, from: { paragraph: 0, offset: 0 }, to: null }, null, true);
  const backToVoice = () => void followVoice(id).catch(() => {});

  // A long press on the text: the place under the finger, for its menu.
  const pageRef = useRef<HostInstance | null>(null);
  const onHold = useStable((pageX: number, pageY: number) => {
    if (!ready || !box) return;
    pageRef.current?.measure((_x, _y, width, _h, left, top) => {
      const layout = ready.layout;
      const y = pageY - top + (mode === "pages" ? (page?.top ?? 0) : within(scroll.y));
      const i = layout.lines.findIndex((l) => y < l.bottom);
      const line = layout.lines[i < 0 ? layout.lines.length - 1 : i];
      if (!line) return;
      const length = layout.lengths[line.paragraph - layout.from] ?? 0;
      const starts =
        startsOf(line.paragraph) ?? Array.from({ length: line.of }, (_v, k) => Math.round((length * k) / line.of));
      const offset = offsetAtX(starts, line.line, length, pageX - left - margin, width - 2 * margin);
      setMenu(false);
      setTouch({ chapter: layout.chapter, paragraph: line.paragraph, offset });
    });
  });
  const touchRun = (() => {
    if (!touch || !model || !ls.lines || ls.offline || ls.index !== touch.chapter) return null;
    const i = runAtSpot(model, touch);
    return i >= 0 ? (ls.lines.runs[i] ?? null) : null;
  })();
  const touchMarked = touch ? hasBookmarkIn(marks, { chapter: touch.chapter, first: touch.paragraph, last: touch.paragraph }) : false;

  // --- what is drawn ---------------------------------------------------------------------

  const late = useLate(Boolean(box) && !ready, 350);
  const tinted = tint && tint.chapter === part.chapter ? tint.paragraph : -1;
  const beforeLabel = before ? t(before.chapter === part.chapter ? "readPartPrev" : "playPrev") : "";
  const afterLabel = after ? t(after.chapter === part.chapter ? "readPartNext" : "playNext") : "";
  // The voice's mark, in this part only; the cuts of the chapter playing stay while it plays.
  const voiceHere = ls.index === part.chapter;
  const speaker = voice?.mark.speaker ?? "";
  const washOf = useMemo(
    () => markColours(look, speaker, settings.speakerColours),
    [look, speaker, settings.speakerColours],
  );
  const column = {
    gen,
    paragraphs: shownParagraphs,
    face: shownFace,
    from: part.from,
    headed,
    type,
    indent: settings.indent,
    ink: look.ink,
    wash: look.wash,
    tinted,
    cuts: voiceHere && model ? model.cuts : null,
    mark: voiceHere && voice ? voice.mark : null,
    markWash: washOf,
    onMeasures,
    onLines,
  };
  // The pages beside this one in its part, drawn by the pane before a turn to them.
  const animatedTurns = settings.turn !== "none";
  // Pages mode with "tap anywhere": the menu's own handle, under the page.
  const handle = mode === "pages" && settings.tap === "anywhere";
  const listening = ls.book !== null; // a book is loaded in the player: the listen bar shows
  // The row keeps its height whatever it shows (a battery level not known shows nothing).
  const foot = settings.showProgress || settings.showClock || settings.showBattery || handle || listening;
  const voiceRun = voice && ls.lines ? (ls.lines.runs[voice.mark.run] ?? null) : null;
  const speakerShown = voice && ls.lines ? speakerName(ls.lines, voice.mark.speaker, t("narrator")) : "";

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: look.paper }]} edges={["top", "left", "right", "bottom"]}>
      <StatusBar style={look.dark ? "light" : "dark"} hidden={!settings.statusBar} />
      {mine && ls.loaded ? <Ticker onTick={onTick} /> : null}
      {/* Any touch counts for keeping the screen on: it only listens, it takes nothing. */}
      <View style={styles.fill} onTouchStart={poke}>
        {settings.showTitle ? (
          <Text numberOfLines={1} style={[styles.head, { color: look.muted, paddingHorizontal: margin }]}>
            {nameOf(here.chapter)}
          </Text>
        ) : null}
        <View ref={pageRef} style={styles.page} onLayout={onBox}>
          {box && mode === "pages" ? (
            <PagePane
              {...column}
              margin={margin}
              page={page}
              width={box.width}
              layout={ready ? ready.layout : null}
              pageBefore={animatedTurns && pages && pageNo > 0 ? pages[pageNo - 1] : null}
              pageAfter={animatedTurns && pages && pageNo + 1 < pages.length ? pages[pageNo + 1] : null}
              turnMode={settings.turn}
              paper={look.paper}
              turner={turner}
              onTurned={turned}
              onBusy={setTurning}
              menuLabel={t(handle ? "readNextPage" : "readMenu")} // what a tap on the page does
              prevLabel={t("readPrevPage")}
              nextLabel={t("readNextPage")}
              onTap={tapPage}
              onTurn={turn}
              onGrab={onGrab}
              onHold={onHold}
            />
          ) : null}
          {box && mode === "scroll" ? (
            <ScrollPane
              key={gen}
              {...column}
              margin={margin}
              rule={look.rule}
              muted={look.muted}
              scroller={scroller}
              startY={ready ? scrollOffsetFor(ready.startY, ratio) : null}
              before={beforeLabel}
              after={afterLabel}
              ended={t("readEndOfBook")}
              onScrollY={onScrollY}
              onDrag={onDrag}
              onExtent={onExtent}
              onTap={tapText}
              onHold={onHold}
              onBefore={toBefore}
              onAfter={toAfter}
            />
          ) : null}
          {marked ? (
            <View pointerEvents="none" style={styles.pageMark}>
              <Ribbon colour={look.accent} cut={look.paper} />
            </View>
          ) : null}
          {late ? (
            <View pointerEvents="none" style={styles.wait}>
              <ActivityIndicator color={look.faint} />
            </View>
          ) : null}
        </View>
        {foot ? (
          <View style={[styles.foot, { paddingHorizontal: margin }]}>
            {listening ? (
              <ListenBar
                look={look}
                other={other}
                speaker={speakerShown}
                loaded={ls.loaded}
                onOpen={() => setPanel(true)}
                onGoTo={(to) => {
                  followVoice(to).catch(() => {});
                  nav.openReader(to);
                }}
              />
            ) : settings.showProgress ? (
              <Text numberOfLines={1} style={[styles.footText, styles.grow, { color: look.muted }]}>
                {t("readProgress", progress)}
              </Text>
            ) : (
              <View style={styles.grow} />
            )}
            {settings.showProgress && pages && !listening ? (
              <Text style={[styles.footText, { color: look.muted }]}>
                {pageNo + 1} / {pages.length}
              </Text>
            ) : null}
            {settings.showClock ? <Clock colour={look.muted} /> : null}
            {settings.showBattery ? <Battery colour={look.muted} /> : null}
            {handle ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("readMenu")}
                onPress={() => setMenu(!menu)}
                hitSlop={10}
                style={({ pressed }) => [styles.menuHandle, { backgroundColor: look.control }, pressed && styles.pressed]}
              >
                <Text style={[styles.menuHandleText, { color: look.muted }]}>···</Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <View style={styles.footless} />
        )}
        {note ? (
          <View pointerEvents="none" style={styles.noteBox}>
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.note, { color: look.paper, backgroundColor: look.ink }]}
            >
              {note}
            </Text>
          </View>
        ) : null}
        {mine && ls.follow?.mode === "away" && !ls.held && !menu && !sheet ? (
          <FloatWindow look={look} book={id} state={ls.follow} onBack={backToVoice} onHere={listenHere} />
        ) : null}
        {ls.held ? (
          <View style={styles.cardBox} pointerEvents="box-none">
            <AudioCard
              look={look}
              held={ls.held}
              name={nameOf(ls.held.index)}
              book={book && "attribution" in book ? (book as Book) : null}
              onStudio={() => nav.openStudio(id)}
            />
          </View>
        ) : null}
        {menu ? (
          <TopBar
            look={look}
            title={nameOf(here.chapter)}
            marked={marked}
            back={backKey(nav.below)}
            onBack={nav.pop}
            onMark={toggleMark}
            onSearch={() => setSheet("search")}
            onListen={book ? listenHere : null}
          />
        ) : null}
        {menu ? (
          <BottomBar
            look={look}
            index={index}
            here={here}
            nameOf={nameOf}
            night={colours.night}
            error={error}
            onGo={jump}
            onNight={toggleNight}
            onContents={() => setSheet("contents")}
            onDisplay={() => setSheet("display")}
          />
        ) : null}
        {sheet === "contents" ? (
          <ContentsSheet
            look={look}
            text={text}
            index={index}
            current={here.chapter}
            marks={marks}
            nameOf={nameOf}
            showText={showText}
            hasAudio={(chapter) => (chapters.get(chapter)?.audio_seconds ?? 0) > 0 || have.has(chapter)}
            onListen={book ? listenChapter : null}
            onGo={goFromSheet}
            onRemove={removeMark}
            onClose={() => setSheet(null)}
          />
        ) : null}
        {sheet === "display" ? (
          <DisplaySheet
            look={look}
            settings={settings}
            night={colours.night}
            playing={playing}
            onChange={change}
            onBrightnessDrag={setBrightDrag}
            onOwnBrightness={ownBrightness}
            onClose={() => setSheet(null)}
          />
        ) : null}
        {sheet === "search" ? (
          <SearchSheet
            look={look}
            found={found}
            nameOf={nameOf}
            showParts={display ? display.parts : null}
            onSearch={(query) => setFound(query.trim() ? { query, result: search(query) } : null)}
            onGo={(hit) =>
              goFromSheet(
                { chapter: hit.chapter, paragraph: hit.paragraph, offset: hit.offset },
                { chapter: hit.chapter, paragraph: hit.paragraph },
              )
            }
            onClose={() => setSheet(null)}
          />
        ) : null}
        {panel && mine && ls.loaded ? (
          <ListenPanel
            look={look}
            lines={ls.lines}
            run={voiceRun}
            onFlag={(run) => {
              setPanel(false);
              setFlagging(run);
            }}
            onClose={() => setPanel(false)}
          />
        ) : null}
        {touch ? (
          <HoldMenu
            look={look}
            excerpt={excerpt(showText(paragraphsOf(touch.chapter)[touch.paragraph] ?? ""))}
            canListen={Boolean(book)}
            canFlag={touchRun !== null}
            marked={touchMarked}
            onListen={() => {
              const at = touch;
              setTouch(null);
              listenAt(at);
            }}
            onMark={() => {
              const at = touch;
              setTouch(null);
              const range = { chapter: at.chapter, first: at.paragraph, last: at.paragraph };
              toggleBookmarks(id, range, at).then(
                () => syncBookmarksSoon(id),
                () => {},
              );
            }}
            onCopy={() => {
              // The paragraph as it is shown (in Traditional characters when that is on).
              const shownText = showText(paragraphsOf(touch.chapter)[touch.paragraph] ?? "");
              setTouch(null);
              setStringAsync(shownText).then(
                () => setNote(t("readCopied")),
                () => {},
              );
            }}
            onFlag={() => {
              const run = touchRun;
              setTouch(null);
              if (run) setFlagging(run);
            }}
            onClose={() => setTouch(null)}
          />
        ) : null}
        {flagging && ls.lines && ls.index !== null ? (
          <FlagSheet
            look={look}
            book={id}
            chapter={ls.index}
            lines={ls.lines}
            run={flagging}
            onClose={() => setFlagging(null)}
          />
        ) : null}
      </View>
    </SafeAreaView>
  );
}

// --- the text --------------------------------------------------------------------------------

type ColumnProps = {
  gen: string;
  paragraphs: string[]; // as shown: the same lengths as the book's own
  face: string | undefined; // the font family; undefined: the system's sans
  from: number; // the number of the first paragraph
  headed: boolean; // the first paragraph is the chapter's heading
  type: Type;
  indent: boolean; // a paragraph's first line starts two characters in
  ink: string;
  wash: string;
  tinted: number; // the paragraph that search found; -1: none
  cuts: Map<number, number[]> | null; // per paragraph: where it is cut for marking (listen.ts)
  mark: Mark | null; // what the voice reads now
  markWash: Wash;
  onMeasures: (gen: string, measures: Measure[]) => void;
  onLines: (gen: string, paragraph: number, lines: string[], indent: number) => void;
};

/**
 * The paragraphs of a part, each telling where it was laid out. When every one has, the
 * measures go to the reader, and again whenever some of them change. Mounted anew for
 * each generation, so it never holds measures of another layout.
 */
const Column = memo(function Column(props: ColumnProps) {
  const { gen, paragraphs, face, from, headed, type, indent, ink, wash, tinted, cuts, mark, markWash, onMeasures, onLines } =
    props;
  const count = paragraphs.length;
  const held = useRef({ measures: [] as (Measure | undefined)[], got: 0, timer: null as Timer | null }).current;
  const onPlace = useCallback(
    (at: number, y: number, height: number, lineHeight: number) => {
      const had = held.measures[at];
      if (had && had.y === y && had.height === height && had.lineHeight === lineHeight) return;
      if (!had) held.got++;
      held.measures[at] = { y, height, lineHeight };
      // Complete: told once for all that came in together (a new column arrives as one batch).
      if (held.got < count || held.timer !== null) return;
      held.timer = setTimeout(() => {
        held.timer = null;
        onMeasures(gen, held.measures.slice(0, count) as Measure[]);
      }, 0);
    },
    [held, count, gen, onMeasures],
  );
  const onBreaks = useCallback(
    (at: number, lines: string[], indented: number) => onLines(gen, from + at, lines, indented),
    [gen, from, onLines],
  );
  const touched = useMemo(() => markedParagraphs(mark), [mark]);
  useEffect(() => {
    if (count === 0) onMeasures(gen, []); // a chapter without text: nothing to wait for
    return () => {
      if (held.timer !== null) clearTimeout(held.timer);
      held.timer = null;
    };
  }, [held, count, gen, onMeasures]);
  return (
    <>
      {paragraphs.map((text, i) => (
        <Para
          key={i}
          at={i}
          text={text}
          heading={headed && i === 0}
          type={type}
          face={face}
          indent={indent}
          ink={ink}
          wash={tinted === from + i ? wash : null}
          number={from + i}
          cuts={cuts?.get(from + i)}
          mark={touched.has(from + i) ? mark : null}
          markWash={touched.has(from + i) ? markWash : null}
          onPlace={onPlace}
          onLines={onBreaks}
        />
      ))}
    </>
  );
});

type ParaProps = {
  at: number; // in the column
  text: string;
  heading: boolean;
  type: Type;
  face: string | undefined;
  indent: boolean;
  ink: string;
  wash: string | null;
  number: number; // in the chapter
  cuts: number[] | undefined; // where it is cut for marking; undefined: one piece
  mark: Mark | null; // only when it marks this paragraph
  markWash: Wash | null;
  onPlace: (at: number, y: number, height: number, lineHeight: number) => void;
  onLines: (at: number, lines: string[], indent: number) => void;
};

/**
 * One paragraph in the reader's font (the system's text font unless another is chosen). Its size does not follow the system's font
 * scale (the reader has its own text size), so that a line is exactly as tall as the
 * style says and the lines of a measured paragraph can be counted.
 * In a chapter being played it is cut into pieces at its sentence and unit boundaries,
 * the same cuts whatever is marked, so a moving mark changes only backgrounds and the
 * text measure cache keeps the paragraph's layout (no new line breaks, no new measuring).
 */
const Para = memo(function Para(props: ParaProps) {
  const { at, text, heading, type, face, indent, ink, wash, number, cuts, mark, markWash, onPlace, onLines } = props;
  const lineHeight = heading ? type.headLine : type.line;
  const lead = heading || !indent ? "" : INDENT;
  return (
    <Text
      allowFontScaling={false}
      accessibilityRole={heading ? "header" : undefined}
      onLayout={(e) => onPlace(at, e.nativeEvent.layout.y, e.nativeEvent.layout.height, lineHeight)}
      onTextLayout={(e) =>
        onLines(
          at,
          e.nativeEvent.lines.map((l) => l.text),
          lead.length,
        )
      }
      style={[
        heading
          ? { fontSize: type.headSize, lineHeight: type.headAsked, marginBottom: type.headGap, fontWeight: "700" }
          : { fontSize: type.size, lineHeight: type.asked, marginBottom: type.gap },
        { color: ink },
        face ? { fontFamily: face } : null,
        wash ? { backgroundColor: wash } : null,
      ]}
    >
      {cuts ? (
        <>
          {lead}
          {piecesOf(cuts, text.length, mark, number).map((piece) => (
            <Text
              key={piece.from}
              style={
                piece.lit && markWash ? { backgroundColor: piece.lit === 2 ? markWash.now : markWash.line } : undefined
              }
            >
              {text.slice(piece.from, piece.to)}
            </Text>
          ))}
        </>
      ) : (
        lead + text
      )}
    </Text>
  );
});

/**
 * Asks the pane to animate a turn to the page beside (`follow`: the voice turns it, a quick
 * slide). True: the pane turns it, or keeps it for after the turn under way, or (for the
 * voice) lets the turn under way stand for it; false: the reader turns at once.
 */
type Turner = (step: Step, follow: boolean) => boolean;

type PagePaneProps = ColumnProps & {
  margin: number; // beside the text, each side
  page: Page | null; // null: not laid out yet
  width: number; // the pane's
  layout: Layout | null; // the column's, to draw the pages beside this one
  pageBefore: Page | null; // the page before, in this part, when turns are animated
  pageAfter: Page | null; // the page after, the same
  turnMode: TurnMode;
  paper: string;
  turner: RefObject<Turner | null>;
  menuLabel: string;
  prevLabel: string;
  nextLabel: string;
  onTap: (x: number) => void;
  onTurn: (step: Step) => void; // a turn asked for: the reader decides how it goes
  onTurned: (step: Step, follow: boolean) => void; // an animated turn ended on the page beside
  onBusy: (busy: boolean) => void; // a turn is being dragged or animated
  onGrab: () => void;
  onHold: (pageX: number, pageY: number) => void; // a long press: its menu
};

/** A turn under way: held by the finger, or played from start to end (a tap, the voice). */
type Turning = {
  step: Step;
  mode: "slide" | "cover";
  offset: Animated.Value; // 0: at rest; -width (forward) or +width (back): turned
  at: number; // the offset as the finger last set it
  follow: boolean;
  play: boolean; // played from the start, once both pages are drawn
};

/** A page drawn in the pane while turns are animated. */
type Leaf = { key: string; page: Page; x: Animated.Value | Animated.AnimatedAddition | 0; lifted: boolean };

const ignore = () => {};

/**
 * Pages mode: a window onto the column, as tall as the lines of the page, with the column
 * moved up by the page's top, so a line is never cut. Taps go to the reader with where
 * they fell; a sideways drag turns the page.
 *
 * With a turn effect (slide, cover) the column is laid out unseen and the pages are drawn
 * from it (PageImage): the page shown and, for a turn, the page beside it, drawn before
 * the turn starts. A drag moves them with the finger and on let-go finishes the turn or
 * puts the page back; a tap plays the same turn. The page turned to keeps its place in
 * the pane when the turn ends (it is at rest exactly where the shown page is drawn), so
 * nothing jumps; the reader is told only then, and moves its place to it.
 */
const PagePane = memo(function PagePane(props: PagePaneProps) {
  const { margin, page, width, layout, pageBefore, pageAfter, turnMode, paper, turner, ...rest } = props;
  const { menuLabel, prevLabel, nextLabel, onTap, onTurn, onTurned, onBusy, onGrab, onHold, ...column } = rest;
  const animated = turnMode !== "none";
  const [turning, setTurning] = useState<Turning | null>(null);
  const now = useRef<Turning | null>(null); // the same, known at once
  const dragged = useRef<Turning | null>(null); // the turn the finger holds
  const lead = useRef<Step | null>(null); // the way the finger went before the drag was taken
  const queued = useRef<Step | null>(null); // a tap during a turn: the next turn after it
  const live = useRef(props);
  live.current = props;

  const begin = useStable((next: Turning | null) => {
    now.current = next;
    setTurning(next);
  });

  /** Moves a turn to its end, the page turned (and then reported) or back at rest. */
  const finish = useStable((t: Turning, complete: boolean, whole: number) => {
    const w = live.current.width;
    const end = () => {
      if (now.current !== t) return; // dropped meanwhile
      begin(null);
      // A turn asked for meanwhile: after a completed turn it waits for the page turned to
      // (the shownKey effect below); after one put back the page shown is unchanged, so
      // nothing else would play it: it turns now.
      const after = afterTurn(complete, queued.current);
      queued.current = after.queued;
      if (complete) live.current.onTurned(t.step, t.follow);
      else if (after.now !== null) live.current.onTurn(after.now);
    };
    const to = endOffset(t.step, w, complete);
    const ms = turnDuration(t.at, to, w, whole);
    if (ms === 0) return end();
    Animated.timing(t.offset, {
      toValue: to,
      duration: ms,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false, // the pages stay React's own: nothing to put back after a turn
    }).start(({ finished }) => {
      if (finished) end();
    });
  });

  const play = useStable((step: Step, follow: boolean): boolean => {
    const p = live.current;
    if (p.turnMode === "none" || !(p.width > 0) || !p.layout || !p.page) return false;
    if (now.current) {
      if (!follow && !dragged.current && queued.current === null) queued.current = step;
      return true;
    }
    if (!(step > 0 ? p.pageAfter : p.pageBefore)) return false;
    const mode = follow || p.turnMode === "slide" ? "slide" : "cover";
    begin({ step, mode, offset: new Animated.Value(0), at: 0, follow, play: true });
    return true;
  });
  useEffect(() => {
    turner.current = play;
    return () => {
      turner.current = null;
    };
  }, [turner, play]);

  // A played turn starts once the page beside is drawn.
  useEffect(() => {
    if (turning?.play) finish(turning, true, turning.follow ? QUICK_MS : TURN_MS);
  }, [turning, finish]);

  const busy = turning !== null;
  useEffect(() => {
    if (!busy) return;
    onBusy(true);
    return () => onBusy(false);
  }, [busy, onBusy]);

  // Another page shown: after a turn, the tap kept during it turns on. A page that changed
  // under a turn (a jump, the text laid out anew) drops the turn.
  const shownKey = page ? `${column.gen}:${page.firstLine}` : "";
  useEffect(() => {
    const t = now.current;
    if (t) {
      t.offset.stopAnimation();
      dragged.current = null;
      queued.current = null;
      begin(null);
      return;
    }
    const q = queued.current;
    queued.current = null;
    if (q !== null) live.current.onTurn(q);
  }, [shownKey, begin]);
  useEffect(
    () => () => {
      now.current?.offset.stopAnimation();
      now.current = null;
    },
    [],
  );

  const grab = useStable(() => {
    onGrab();
    dragged.current = null;
    const p = live.current;
    const step = lead.current;
    if (p.turnMode === "none" || step === null || now.current || !(p.width > 0)) return;
    if (!(step > 0 ? p.pageAfter : p.pageBefore)) return; // another part, the book's end: at once
    const t: Turning = { step, mode: p.turnMode, offset: new Animated.Value(0), at: 0, follow: false, play: false };
    dragged.current = t;
    begin(t);
  });
  const move = useStable((dx: number) => {
    const t = dragged.current;
    if (!t || now.current !== t) return;
    t.at = dragOffset(dx, t.step, live.current.width);
    t.offset.setValue(t.at);
  });
  const release = useStable((dx: number, dy: number, vx: number) => {
    const t = dragged.current;
    dragged.current = null;
    if (t && now.current === t) return finish(t, turnCompletes(dx, vx, t.step), TURN_MS);
    if (Math.abs(dx) >= SWIPE && Math.abs(dx) > Math.abs(dy)) live.current.onTurn(dx < 0 ? 1 : -1);
  });
  const cancel = useStable(() => {
    const t = dragged.current;
    dragged.current = null;
    if (t && now.current === t) finish(t, false, TURN_MS);
  });
  const pan = useRef(
    PanResponder.create({
      // Taken from the tap area once the finger drags, whichever way: a drag is never a
      // tap. From then on the distances count anew (the way it went is kept), and only a
      // sideways one does anything.
      onMoveShouldSetPanResponder: (_e, g) => {
        const taken = Math.abs(g.dx) > DRAG || Math.abs(g.dy) > DRAG;
        if (taken) lead.current = dragStep(g.dx, g.dy);
        return taken;
      },
      onPanResponderGrant: () => grab(),
      onPanResponderMove: (_e, g) => move(g.dx),
      onPanResponderRelease: (_e, g) => release(g.dx, g.dy, g.vx),
      onPanResponderTerminate: () => cancel(),
    }),
  ).current;

  // The pages drawn: the one shown and, during a turn, the one beside it; the page on top last.
  const moves = useMemo(() => {
    if (!turning) return null;
    const layers = turnLayers(turning.mode, turning.step);
    const x = (m: LayerMove) =>
      !m.moves ? (0 as const) : m.base === 0 ? turning.offset : Animated.add(turning.offset, m.base * width);
    return { current: x(layers.current), other: x(layers.other), top: layers.top, cover: turning.mode === "cover" };
  }, [turning, width]);
  const leaves: Leaf[] = [];
  if (animated && page && layout) {
    const keyOf = (p: Page) => `${column.gen}:${p.firstLine}`;
    const shown: Leaf = { key: keyOf(page), page, x: moves?.current ?? 0, lifted: false };
    const other = turning ? (turning.step > 0 ? pageAfter : pageBefore) : null;
    if (moves && other) {
      const beside: Leaf = { key: keyOf(other), page: other, x: moves.other, lifted: false };
      if (moves.top === "current") {
        shown.lifted = moves.cover;
        leaves.push(beside, shown);
      } else {
        beside.lifted = moves.cover;
        leaves.push(shown, beside);
      }
    } else leaves.push(shown);
  }

  return (
    <View style={[styles.fill, animated && styles.clip]} {...pan.panHandlers}>
      {/* Until the pages are known the window is shut, and the column is laid out unseen;
          with a turn effect it stays so, and the pages are drawn from it below. */}
      <View
        importantForAccessibility={animated ? "no-hide-descendants" : "auto"}
        accessibilityElementsHidden={animated}
        style={[styles.window, { marginHorizontal: margin, height: page && !animated ? page.height : 0 }]}
      >
        <View style={[styles.column, { transform: [{ translateY: page && !animated ? -page.top : 0 }] }]}>
          <Column key={column.gen} {...column} />
        </View>
      </View>
      {layout
        ? leaves.map((leaf) => (
            <Animated.View
              key={leaf.key}
              pointerEvents="none"
              style={[
                styles.leaf,
                { backgroundColor: paper },
                leaf.x !== 0 && { transform: [{ translateX: leaf.x }] },
                leaf.lifted && styles.lifted,
              ]}
            >
              <PageImage layout={layout} page={leaf.page} margin={margin} column={column} />
            </Animated.View>
          ))
        : null}
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={(e) => onTap(e.nativeEvent.locationX)}
        onLongPress={(e) => onHold(e.nativeEvent.pageX, e.nativeEvent.pageY)}
        delayLongPress={450}
        accessibilityRole="button"
        accessibilityLabel={menuLabel}
        accessibilityActions={[
          { name: "decrement", label: prevLabel },
          { name: "increment", label: nextLabel },
        ]}
        onAccessibilityAction={(e) => onTurn(e.nativeEvent.actionName === "increment" ? 1 : -1)}
      />
    </View>
  );
});

type PageImageProps = { layout: Layout; page: Page; margin: number; column: ColumnProps };

/**
 * A page drawn from the measured column: only the paragraphs it shows, as the column
 * draws them (the same Para, the same width and styles, so the same line breaks), placed
 * where the column has them and cut to the page's lines. It measures nothing.
 */
const PageImage = memo(function PageImage({ layout, page, margin, column }: PageImageProps) {
  const { paragraphs, face, from, headed, type, indent, ink, wash, tinted, cuts, mark, markWash } = column;
  const touched = useMemo(() => markedParagraphs(mark), [mark]);
  const first = layout.lines[page.firstLine];
  const last = layout.lines[page.lastLine];
  const head = first ? layout.lines[layout.first[first.paragraph - layout.from]] : undefined;
  if (!first || !last || !head) return null; // an empty page
  const numbers = Array.from({ length: last.paragraph - first.paragraph + 1 }, (_v, k) => first.paragraph + k);
  return (
    <View style={[styles.window, { marginHorizontal: margin, height: page.height }]}>
      <View style={[styles.column, { transform: [{ translateY: head.top - page.top }] }]}>
        {numbers.map((n) => {
          const at = n - from;
          return (
            <Para
              key={n}
              at={at}
              text={paragraphs[at] ?? ""}
              heading={headed && at === 0}
              type={type}
              face={face}
              indent={indent}
              ink={ink}
              wash={tinted === n ? wash : null}
              number={n}
              cuts={cuts?.get(n)}
              mark={touched.has(n) ? mark : null}
              markWash={touched.has(n) ? markWash : null}
              onPlace={ignore}
              onLines={ignore}
            />
          );
        })}
      </View>
    </View>
  );
});

type ScrollPaneProps = ColumnProps & {
  margin: number;
  rule: string;
  muted: string;
  scroller: RefObject<ScrollViewInstance | null>;
  startY: number | null; // where to show the column first; null: not laid out yet
  before: string; // the control above the text; "": none
  after: string; // the one below; "": the book ends here
  ended: string;
  onScrollY: (gen: string, y: number, ended: boolean) => void;
  onDrag: (gen: string) => void;
  onExtent: (gen: string, height: number) => void; // how tall all that is scrolled is
  onTap: () => void;
  onHold: (pageX: number, pageY: number) => void;
  onBefore: () => void;
  onAfter: () => void;
};

/**
 * Scroll mode: the column in a ScrollView, with the controls for the part before and
 * after around it. The paragraphs lie directly in the scrolled content, so their measured
 * positions are scroll offsets. Mounted anew for each generation and unseen until it has
 * been measured; it then appears already at its place: the first offset is set as a prop
 * in the same update, which unlike a scrollTo() command cannot run before the text it
 * scrolls is in place.
 */
const ScrollPane = memo(function ScrollPane(props: ScrollPaneProps) {
  const { margin, rule, muted, scroller, startY, before, after, ended, ...rest } = props;
  const { onScrollY, onDrag, onExtent, onTap, onHold, onBefore, onAfter, ...column } = rest;
  const { gen } = column;
  const shown = startY !== null;
  const offset = useMemo(() => (startY === null ? undefined : { x: 0, y: startY }), [startY]);
  return (
    <ScrollView
      ref={scroller}
      style={[styles.fill, !shown && styles.unseen]}
      contentOffset={offset}
      scrollEnabled={shown}
      scrollsToTop={false} // iOS: a tap on the status bar would lose the place
      scrollEventThrottle={50}
      onScroll={(e) => onScrollY(gen, e.nativeEvent.contentOffset.y, false)}
      onScrollBeginDrag={() => onDrag(gen)}
      onScrollEndDrag={(e) => onScrollY(gen, e.nativeEvent.contentOffset.y, true)}
      onMomentumScrollEnd={(e) => onScrollY(gen, e.nativeEvent.contentOffset.y, true)}
      onContentSizeChange={(_width, height) => onExtent(gen, height)}
      contentContainerStyle={styles.scrollContent}
    >
      {/* A tap anywhere on the text is for the menu; not one element for a screen reader. */}
      <Pressable
        accessible={false}
        onPress={onTap}
        onLongPress={(e) => onHold(e.nativeEvent.pageX, e.nativeEvent.pageY)}
        delayLongPress={450}
        style={[styles.scrollText, { paddingHorizontal: margin }]}
      >
        {before ? (
          <Turner label={before} rule={rule} ink={muted} onPress={onBefore} style={styles.turnerAbove} />
        ) : null}
        <Column {...column} />
        {after ? (
          <Turner label={after} rule={rule} ink={muted} onPress={onAfter} style={styles.turnerBelow} />
        ) : (
          <Text style={[styles.ended, { color: muted }]}>{ended}</Text>
        )}
      </Pressable>
    </ScrollView>
  );
});

function Turner(props: { label: string; rule: string; ink: string; onPress: () => void; style: StyleProp<ViewStyle> }) {
  const { label, rule, ink, onPress, style } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={spoken(label)}
      onPress={onPress}
      style={({ pressed }) => [styles.turner, { borderColor: rule }, style, pressed && styles.pressed]}
    >
      <Text style={[styles.turnerText, { color: ink }]}>{label}</Text>
    </Pressable>
  );
}

// --- the menu --------------------------------------------------------------------------------

/** A bookmark ribbon: a strip with a notch cut out of its foot. */
function Ribbon({ colour, cut }: { colour: string; cut: string }) {
  return (
    <View style={[styles.ribbon, { backgroundColor: colour }]}>
      <View style={[styles.ribbonCut, { backgroundColor: cut }]} />
    </View>
  );
}

/** A magnifying glass, drawn: the system fonts are not sure to have one. */
function Glass({ colour }: { colour: string }) {
  return (
    <View style={styles.glass}>
      <View style={[styles.lens, { borderColor: colour }]} />
      <View style={[styles.handle, { backgroundColor: colour }]} />
    </View>
  );
}

type TopBarProps = {
  look: Look;
  title: string;
  marked: boolean;
  back: string; // the string key of the back control's words
  onBack: () => void;
  onMark: () => void;
  onSearch: () => void;
  onListen: (() => void) | null; // null: the book's details are not known yet
};

function TopBar({ look, title, marked, back, onBack, onMark, onSearch, onListen }: TopBarProps) {
  const { t } = useI18n();
  return (
    <View style={[styles.bar, styles.topBar, { backgroundColor: look.paper, borderBottomColor: look.rule }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={spoken(t(back))}
        onPress={onBack}
        style={styles.icon}
      >
        <Text style={[styles.backArrow, { color: look.ink }]}>‹</Text>
      </Pressable>
      <Text numberOfLines={1} accessibilityRole="header" style={[styles.barTitle, { color: look.ink }]}>
        {title}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={marked ? t("readBookmarkRemove") : t("readBookmarkAdd")}
        accessibilityState={{ selected: marked }}
        onPress={onMark}
        style={styles.icon}
      >
        <Ribbon colour={marked ? look.accent : look.faint} cut={look.paper} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={t("readSearch")} onPress={onSearch} style={styles.icon}>
        <Glass colour={look.ink} />
      </Pressable>
      {onListen ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("listenHere")} onPress={onListen} style={styles.icon}>
          <Headphone colour={look.accent} />
        </Pressable>
      ) : null}
    </View>
  );
}

type BottomBarProps = {
  look: Look;
  index: BookIndex;
  here: ReaderPlace;
  nameOf: (chapter: number) => string;
  night: boolean;
  error: string;
  onGo: (place: ReaderPlace) => void;
  onContents: () => void;
  onDisplay: () => void;
  onNight: () => void;
};

function BottomBar(props: BottomBarProps) {
  const { look, index, here, nameOf, night, error, onGo, onContents, onDisplay, onNight } = props;
  const { t } = useI18n();
  const [drag, setDrag] = useState<number | null>(null);
  // While the slider is dragged, the line above it says where letting go would lead.
  const at = drag === null ? here : placeAtFraction(index, drag);
  const progress = progressOf(index, at);
  const where = t("readProgress", progress);
  return (
    <View style={[styles.bar, styles.bottomBar, { backgroundColor: look.paper, borderTopColor: look.rule }]}>
      <Text numberOfLines={1} style={[styles.where, { color: look.muted }]}>
        {nameOf(at.chapter)} · {where}
      </Text>
      <Slider
        look={look}
        label={t("readSlider")}
        text={where}
        value={drag ?? progress.fraction}
        onDrag={setDrag}
        onPick={(fraction) => onGo(placeAtFraction(index, fraction))}
      />
      <View style={styles.actions}>
        <Chip look={look} label={t("readContents")} onPress={onContents} />
        <Chip look={look} label={t("readSettings")} onPress={onDisplay} />
        <Chip look={look} label={t("readNight")} on={night} onPress={onNight} />
      </View>
      {error ? <Text style={[styles.small, { color: look.warn }]}>{error}</Text> : null}
    </View>
  );
}

/** The time, under the page. Redrawn as each minute starts, and on coming back to the app. */
function Clock({ colour }: { colour: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const left = 60_000 - (now.getSeconds() * 1000 + now.getMilliseconds());
    const timer = setTimeout(() => setNow(new Date()), left + 20);
    return () => clearTimeout(timer);
  }, [now]);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") setNow(new Date());
    });
    return () => sub.remove();
  }, []);
  return (
    <Text style={[styles.footText, { color: colour }]}>
      {clockText(now.getHours(), now.getMinutes(), uses24hourClock())}
    </Text>
  );
}

/**
 * The battery's level, under the page beside the time: asked for once a minute and on coming
 * back to the app (the system tells only low and okay by itself). Nothing while it is not known.
 */
function Battery({ colour }: { colour: string }) {
  const { t } = useI18n();
  const [level, setLevel] = useState(-1);
  useEffect(() => {
    let live = true;
    const read = () => {
      getBatteryLevelAsync().then(
        (l) => {
          if (live) setLevel(l);
        },
        () => {},
      );
    };
    read();
    const timer = setInterval(read, BATTERY_EVERY_MS);
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") read();
    });
    return () => {
      live = false;
      clearInterval(timer);
      sub.remove();
    };
  }, []);
  const text = batteryText(level);
  if (!text) return null;
  return (
    <Text accessibilityLabel={t("readBatteryLevel", { level: text })} style={[styles.footText, { color: colour }]}>
      {text}
    </Text>
  );
}

// --- sheets ----------------------------------------------------------------------------------

type ContentsProps = {
  look: Look;
  text: BookText;
  index: BookIndex;
  current: number; // the chapter on screen
  marks: Bookmark[];
  nameOf: (chapter: number) => string;
  showText: (text: string) => string; // the book's text as shown
  hasAudio: (chapter: number) => boolean;
  onListen: ((chapter: number) => void) | null; // listen from a chapter's start
  onGo: (place: ReaderPlace) => void;
  onRemove: (mark: Bookmark) => void;
  onClose: () => void;
};

/** The chapters, opened at the one on screen, and in a second tab the bookmarks. */
function ContentsSheet(props: ContentsProps) {
  const { look, text, index, current, marks, nameOf, showText, hasAudio, onListen, onGo, onRemove, onClose } = props;
  const { t, lang } = useI18n();
  const { height } = useWindowDimensions();
  const [tab, setTab] = useState<"contents" | "bookmarks">("contents");
  // The same height for both tabs: a whole number of chapter rows.
  const rows = Math.max(3, Math.floor((height * 0.6) / ROW));
  const at = Math.max(0, chapterPosition(index, current));
  const listed = useMemo(() => visibleBookmarks(marks, index), [marks, index]);
  const paragraphOf = (mark: Bookmark) =>
    text.chapters[chapterPosition(index, mark.chapter)]?.paragraphs[mark.paragraph] ?? "";
  return (
    <Sheet look={look} onClose={onClose}>
      <View style={styles.sheetHead}>
        <View style={[styles.tabs, styles.grow]} accessibilityRole="tablist">
          {(["contents", "bookmarks"] as const).map((name) => (
            <Chip
              key={name}
              look={look}
              role="tab"
              label={t(name === "contents" ? "readContents" : "readBookmarks")}
              on={tab === name}
              onPress={() => setTab(name)}
            />
          ))}
        </View>
        <Close look={look} onClose={onClose} />
      </View>
      {tab === "contents" ? (
        <FlatList
          style={{ flexGrow: 0, height: rows * ROW }}
          data={text.chapters}
          keyExtractor={(_c, i) => String(i)}
          getItemLayout={(_data, i) => ({ length: ROW, offset: ROW * i, index: i })}
          // Opens with the chapter on screen two rows down, but never scrolled past the end.
          initialScrollIndex={Math.max(0, Math.min(at - 2, text.chapters.length - rows))}
          renderItem={({ item: c }) => {
            const on = c.index === current;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                onPress={() => onGo({ chapter: c.index, paragraph: 0, offset: 0 })}
                style={({ pressed }) => [
                  styles.row,
                  { borderBottomColor: look.rule },
                  (on || pressed) && { backgroundColor: look.wash },
                ]}
              >
                <Text numberOfLines={1} style={[styles.rowName, styles.grow, { color: on ? look.accent : look.ink }]}>
                  {nameOf(c.index)}
                </Text>
                {hasAudio(c.index) && onListen ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${nameOf(c.index)}: ${t("listenFromChapter")}`}
                    onPress={() => onListen(c.index)}
                    hitSlop={6}
                    style={styles.rowListen}
                  >
                    <Headphone colour={look.accent} size={18} />
                  </Pressable>
                ) : hasAudio(c.index) ? (
                  <Text style={[styles.small, { color: look.muted }]}>{t("readHasAudio")}</Text>
                ) : null}
              </Pressable>
            );
          }}
        />
      ) : (
        <FlatList
          style={{ flexGrow: 0, height: rows * ROW }}
          data={listed}
          keyExtractor={(b) => `${b.chapter}:${b.paragraph}`}
          ListEmptyComponent={<Text style={[styles.empty, { color: look.muted }]}>{t("readNoBookmarks")}</Text>}
          renderItem={({ item: b }) => (
            <View style={[styles.entry, { borderBottomColor: look.rule }]}>
              <Pressable
                accessibilityRole="button"
                onPress={() => onGo({ chapter: b.chapter, paragraph: b.paragraph, offset: 0 })}
                style={({ pressed }) => [styles.entryText, pressed && styles.pressed]}
              >
                <Text numberOfLines={1} style={[styles.small, { color: look.muted }]}>
                  {nameOf(b.chapter)} · {new Date(b.created).toLocaleDateString(lang)}
                </Text>
                <Text numberOfLines={1} style={[styles.quote, { color: look.ink }]}>
                  {excerpt(showText(paragraphOf(b)))}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("readBookmarkRemove")}
                onPress={() => onRemove(b)}
                style={styles.icon}
              >
                <Text style={[styles.remove, { color: look.muted }]}>×</Text>
              </Pressable>
            </View>
          )}
        />
      )}
    </Sheet>
  );
}

type DisplayProps = {
  look: Look;
  settings: ReaderSettings;
  night: boolean; // night now (by the switch, or by the system when following it)
  playing: boolean; // the player plays this book: auto page turn waits
  onChange: (change: Partial<ReaderSettings>) => void;
  onBrightnessDrag: (brightness: number | null) => void; // while its slider is dragged; null: let go
  onOwnBrightness: () => void; // the reader's own brightness switched on
  onClose: () => void;
};

const DISPLAY_TABS: DisplayTab[] = ["text", "colours", "page"];
const TAB_LABELS: Record<DisplayTab, string> = { text: "readTabText", colours: "readTabColours", page: "readTabPage" };

/**
 * How the text is shown, in three tabs (text, colours, the page), so the sheet stays low
 * and the page behind it shows each change at once.
 */
function DisplaySheet(props: DisplayProps) {
  const { look, settings, night, playing, onChange, onBrightnessDrag, onOwnBrightness, onClose } = props;
  const { t } = useI18n();
  const [tab, setTab] = useState<DisplayTab>("text");
  return (
    <Sheet look={look} onClose={onClose}>
      <View style={styles.sheetHead}>
        <View style={[styles.tabs, styles.grow]} accessibilityRole="tablist">
          {DISPLAY_TABS.map((name) => (
            <Chip
              key={name}
              look={look}
              role="tab"
              label={t(TAB_LABELS[name])}
              on={tab === name}
              onPress={() => setTab(name)}
            />
          ))}
        </View>
        <Close look={look} onClose={onClose} />
      </View>
      <ScrollView style={styles.sheetBody} contentContainerStyle={styles.sheetList} keyboardShouldPersistTaps="handled">
        {tab === "text" ? <TextSettings look={look} settings={settings} onChange={onChange} /> : null}
        {tab === "colours" ? (
          <>
            <ColourSettings look={look} settings={settings} night={night} onChange={onChange} />
            <BrightnessSetting
              look={look}
              brightness={settings.brightness}
              onChange={onChange}
              onDrag={onBrightnessDrag}
              onOwn={onOwnBrightness}
            />
          </>
        ) : null}
        {tab === "page" ? (
          <PageSettings look={look} settings={settings} playing={playing} onChange={onChange} />
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

type SettingsProps = { look: Look; settings: ReaderSettings; onChange: (change: Partial<ReaderSettings>) => void };

function TextSettings({ look, settings, onChange }: SettingsProps) {
  const { t } = useI18n();
  return (
    <>
      <SizeSetting look={look} size={settings.size} onChange={onChange} />
      <Setting look={look} label={t("readLineSpacing")}>
        {SPACING_NAMES.map((s) => (
          <Chip
            key={s}
            look={look}
            label={t(SPACING_LABELS[s])}
            on={settings.spacing === s}
            onPress={() => onChange({ spacing: s })}
          />
        ))}
      </Setting>
      <Setting look={look} label={t("readParaSpacing")}>
        {PARAGRAPH_NAMES.map((p) => (
          <Chip
            key={p}
            look={look}
            label={t(PARAGRAPH_LABELS[p])}
            on={settings.paragraph === p}
            onPress={() => onChange({ paragraph: p })}
          />
        ))}
      </Setting>
      <Setting look={look} label={t("readMargins")}>
        {MARGIN_NAMES.map((m) => (
          <Chip
            key={m}
            look={look}
            label={t(MARGIN_LABELS[m])}
            on={settings.margin === m}
            onPress={() => onChange({ margin: m })}
          />
        ))}
      </Setting>
      <SwitchRow look={look} label={t("readIndent")} value={settings.indent} onChange={(indent) => onChange({ indent })} />
      <FontSetting look={look} font={settings.font} onChange={onChange} />
      <Setting look={look} label={t("readScript")}>
        {SCRIPTS.map((s) => (
          <Chip
            key={s}
            look={look}
            label={t(s === "original" ? "readScriptOriginal" : "readScriptTraditional")}
            on={settings.script === s}
            onPress={() => onChange({ script: s })}
          />
        ))}
      </Setting>
      {settings.script === "traditional" ? (
        <Text style={[styles.small, { color: look.muted }]}>{t("readScriptHint")}</Text>
      ) : null}
    </>
  );
}

/**
 * The font of the page's text: the system's sans and serif, the bundled kai, and fonts
 * imported from the phone (each can be removed again; the reader then goes back to sans).
 */
function FontSetting({ look, font, onChange }: { look: Look; font: string; onChange: SettingsProps["onChange"] }) {
  const { t } = useI18n();
  const fonts = useImportedFonts();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const pick = async () => {
    setMessage("");
    setBusy(true);
    try {
      const result = await importFont();
      if (!live.current || !result) return;
      if (result.ok) onChange({ font: result.font.id });
      else setMessage(t(result.error, { n: FONT_LIMIT }));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const remove = (f: ImportedFont) =>
    Alert.alert(t("readFontRemoveTitle"), t("readFontRemoveAsk", { name: f.name }), [
      { text: t("cancel"), style: "cancel" },
      {
        text: t("readFontRemoveOk"),
        style: "destructive",
        onPress: () => {
          if (font === f.id) onChange({ font: "sans" });
          removeFont(f.id).catch(() => {});
        },
      },
    ]);
  return (
    <View style={styles.picker}>
      <Setting look={look} label={t("readFont")}>
        {BUILT_IN_FONTS.map((f) => (
          <Chip key={f} look={look} label={t(FONT_LABELS[f])} on={font === f} onPress={() => onChange({ font: f })} />
        ))}
        {fonts.map((f) => (
          <Chip key={f.id} look={look} label={f.name} on={font === f.id} onPress={() => onChange({ font: f.id })} />
        ))}
      </Setting>
      <Setting look={look} label="">
        <Chip look={look} label={t("readFontImport")} disabled={busy} onPress={pick} />
        {fonts.map((f) => (
          <Chip
            key={f.id}
            look={look}
            label={t("readFontRemove", { name: f.name })}
            shown={`× ${f.name}`}
            onPress={() => remove(f)}
          />
        ))}
      </Setting>
      <Text accessibilityLiveRegion="polite" style={[styles.small, { color: message ? look.warn : look.muted }]}>
        {message || t("readFontImportHint")}
      </Text>
    </View>
  );
}

type BrightnessProps = {
  look: Look;
  brightness: number | null;
  onChange: SettingsProps["onChange"];
  onDrag: (brightness: number | null) => void;
  onOwn: () => void;
};

/** The screen's brightness while reading: the system's, or the reader's own on a slider. */
function BrightnessSetting({ look, brightness, onChange, onDrag, onOwn }: BrightnessProps) {
  const { t } = useI18n();
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? brightnessFraction(brightness);
  // The sheet closed during a drag: the brightness goes back to the setting.
  const dragged = useStable(onDrag);
  useEffect(() => () => dragged(null), [dragged]);
  return (
    <View style={styles.picker}>
      <SwitchRow
        look={look}
        label={`${t("readBrightness")}: ${t("readBrightnessSystem")}`}
        value={brightness === null}
        onChange={(system) => (system ? onChange({ brightness: null }) : onOwn())}
      />
      {brightness !== null ? (
        <Slider
          look={look}
          label={t("readBrightnessSlider")}
          text={`${Math.round(brightnessAt(shown) * 100)}%`}
          value={shown}
          step={0.05}
          onDrag={(fraction) => {
            setDrag(fraction);
            onDrag(fraction === null ? null : brightnessAt(fraction));
          }}
          onPick={(fraction) => onChange({ brightness: brightnessAt(fraction) })}
        />
      ) : null}
    </View>
  );
}

/**
 * The text size: a slider through the whole range, applied when it is let go (each size
 * lays the text out again), and a step either way for a fine change.
 */
function SizeSetting({ look, size, onChange }: { look: Look; size: number; onChange: SettingsProps["onChange"] }) {
  const { t } = useI18n();
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag === null ? Math.round(size) : sizeAt(drag);
  return (
    <View style={styles.picker}>
      <Setting look={look} label={t("readFontSize")}>
        <Chip
          look={look}
          label={t("readSmaller")}
          shown="A−"
          disabled={sizeStep(size, -1) === size}
          onPress={() => onChange({ size: sizeStep(size, -1) })}
          style={styles.step}
        />
        <Text style={[styles.sizeNow, { color: look.ink }]}>{shown}</Text>
        <Chip
          look={look}
          label={t("readLarger")}
          shown="A+"
          disabled={sizeStep(size, 1) === size}
          onPress={() => onChange({ size: sizeStep(size, 1) })}
          style={styles.step}
        />
      </Setting>
      {/* The whole width of the sheet: a size per few pixels of travel. */}
      <Slider
        look={look}
        label={t("readSizeSlider")}
        text={String(shown)}
        value={drag ?? sizeFraction(size)}
        step={1 / (SIZE_MAX - SIZE_MIN)}
        onDrag={setDrag}
        onPick={(fraction) => onChange({ size: sizeAt(fraction) })}
      />
    </View>
  );
}

function ColourSettings({ look, settings, night, onChange }: SettingsProps & { night: boolean }) {
  const { t } = useI18n();
  const custom = settings.theme === "custom";
  const low = contrast(settings.customText, settings.customBackground) < LOW_CONTRAST;
  const themes = [
    ...THEME_NAMES.map((name) => ({ name, ...READER_THEMES[name] })),
    { name: "custom" as const, background: settings.customBackground, text: settings.customText },
  ];
  return (
    <>
      <Setting look={look} label={t("readTheme")}>
        {themes.map(({ name, background, text }) => {
          const on = settings.theme === name;
          // Each choice is a sample of its theme.
          return (
            <Pressable
              key={name}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              onPress={() => onChange({ theme: name })}
              style={[
                styles.chip,
                styles.swatch,
                { backgroundColor: background, borderColor: on ? look.accent : look.rule },
              ]}
            >
              <Text numberOfLines={1} style={[styles.chipText, { color: text }]}>
                {t(THEME_LABELS[name])}
              </Text>
            </Pressable>
          );
        })}
      </Setting>
      {custom ? (
        <>
          <ColourPicker
            look={look}
            label={t("readCustomText")}
            value={settings.customText}
            swatches={TEXT_SWATCHES}
            onPick={(customText) => onChange({ customText })}
          />
          <ColourPicker
            look={look}
            label={t("readCustomBackground")}
            value={settings.customBackground}
            swatches={BACKGROUND_SWATCHES}
            onPick={(customBackground) => onChange({ customBackground })}
          />
          {low ? <Text style={[styles.small, { color: look.warn }]}>{t("readLowContrast")}</Text> : null}
        </>
      ) : null}
      <SwitchRow
        look={look}
        label={t("readNight")}
        value={night}
        disabled={settings.followSystem} // the system decides then
        onChange={(on) => onChange({ night: on })}
      />
      <SwitchRow
        look={look}
        label={t("readFollowSystem")}
        value={settings.followSystem}
        onChange={(followSystem) => onChange({ followSystem })}
      />
    </>
  );
}

type PickerProps = {
  look: Look;
  label: string;
  value: string; // "#rrggbb"
  swatches: string[];
  onPick: (hex: string) => void;
};

/**
 * One of the custom colours: a few to tap, or any typed as hex (taken when typing ends, or
 * when the field goes away first: a tap on Close or another tab does not end the typing).
 */
function ColourPicker({ look, label, value, swatches, onPick }: PickerProps) {
  const { t } = useI18n();
  const [typed, setTyped] = useState(value);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    setTyped(value);
    setBad(false);
  }, [value]);
  const latest = useRef({ typed, value, onPick });
  latest.current = { typed, value, onPick };
  useEffect(
    () => () => {
      const { typed, value, onPick } = latest.current;
      const hex = colourLeft(typed, value);
      if (hex) onPick(hex);
    },
    [],
  );
  const take = () => {
    const hex = hexColour(typed);
    setBad(hex === null);
    if (hex) {
      setTyped(hex);
      onPick(hex);
    }
  };
  return (
    <View style={styles.picker}>
      <Setting look={look} label={label}>
        {swatches.map((c) => (
          <Pressable
            key={c}
            accessibilityRole="button"
            accessibilityLabel={c}
            accessibilityState={{ selected: value === c }}
            onPress={() => onPick(c)}
            hitSlop={4}
            style={[styles.dot, { backgroundColor: c, borderColor: value === c ? look.accent : look.rule }]}
          />
        ))}
        <TextInput
          value={typed}
          onChangeText={setTyped}
          onEndEditing={take}
          accessibilityLabel={`${label}: ${t("readHexLabel")}`}
          placeholder="#rrggbb"
          placeholderTextColor={look.faint}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          maxLength={7}
          selectionColor={look.accent}
          style={[styles.hex, { color: look.ink, borderColor: bad ? look.warn : look.rule, backgroundColor: look.control }]}
        />
      </Setting>
      {bad ? (
        <Text accessibilityLiveRegion="polite" style={[styles.small, { color: look.warn }]}>
          {t("readHexBad")}
        </Text>
      ) : null}
    </View>
  );
}

const awakeLabel = (t: (key: string, vars?: Record<string, string | number>) => string, a: Awake) =>
  a === "system" ? t("readAwakeSystem") : a === "always" ? t("readAwakeAlways") : t("readAwakeMinutes", { n: a });

function PageSettings({ look, settings, playing, onChange }: SettingsProps & { playing: boolean }) {
  const { t } = useI18n();
  const timed = typeof settings.awake === "number";
  return (
    <>
      <Setting look={look} label={t("readMode")}>
        {READER_MODES.map((m) => (
          <Chip
            key={m}
            look={look}
            label={t(MODE_LABELS[m])}
            on={settings.mode === m}
            onPress={() => onChange({ mode: m })}
          />
        ))}
      </Setting>
      <Setting look={look} label={t("readTap")}>
        {TAP_MODES.map((m) => (
          <Chip
            key={m}
            look={look}
            label={t(TAP_LABELS[m])}
            on={settings.tap === m}
            disabled={settings.mode !== "pages"} // scroll mode: a tap is always the menu
            onPress={() => onChange({ tap: m })}
          />
        ))}
      </Setting>
      {settings.tap === "anywhere" && settings.mode === "pages" ? (
        <Text style={[styles.small, { color: look.muted }]}>{t("readTapAnywhereHint")}</Text>
      ) : null}
      <Setting look={look} label={t("readTurn")}>
        {TURN_MODES.map((m) => (
          <Chip
            key={m}
            look={look}
            label={t(TURN_LABELS[m])}
            on={settings.turn === m}
            disabled={settings.mode !== "pages"} // scroll mode: nothing turns
            onPress={() => onChange({ turn: m })}
          />
        ))}
      </Setting>
      {settings.turn !== "none" && settings.mode === "pages" ? (
        <Text style={[styles.small, { color: look.muted }]}>{t("readTurnHint")}</Text>
      ) : null}
      {volumeKeysAvailable() ? ( // not on iOS, which gives an app no way to take them
        <SwitchRow
          look={look}
          label={t("readVolumeKeys")}
          value={settings.volumeKeys}
          onChange={(volumeKeys) => onChange({ volumeKeys })}
        />
      ) : null}
      {settings.volumeKeys && volumeKeysAvailable() ? (
        <Text style={[styles.small, { color: look.muted }]}>{t("readVolumeKeysHint")}</Text>
      ) : null}
      <Setting look={look} label={t("readAwake")}>
        {AWAKE_CHOICES.map((a) => (
          <Chip
            key={String(a)}
            look={look}
            label={awakeLabel(t, a)}
            on={settings.awake === a}
            onPress={() => onChange({ awake: a })}
          />
        ))}
      </Setting>
      {timed ? <Text style={[styles.small, { color: look.muted }]}>{t("readAwakeHint")}</Text> : null}
      <SwitchRow look={look} label={t("readAuto")} value={settings.autoTurn} onChange={(autoTurn) => onChange({ autoTurn })} />
      {settings.autoTurn ? (
        <>
          <Setting look={look} label="">
            <Chip
              look={look}
              label={t("readAutoFaster")}
              shown="−"
              disabled={autoStep(settings.autoSeconds, -1) === settings.autoSeconds}
              onPress={() => onChange({ autoSeconds: autoStep(settings.autoSeconds, -1) })}
              style={styles.step}
            />
            <Text style={[styles.autoNow, { color: look.ink }]}>
              {t("readAutoEvery", { n: Math.round(settings.autoSeconds) })}
            </Text>
            <Chip
              look={look}
              label={t("readAutoSlower")}
              shown="+"
              disabled={autoStep(settings.autoSeconds, 1) === settings.autoSeconds}
              onPress={() => onChange({ autoSeconds: autoStep(settings.autoSeconds, 1) })}
              style={styles.step}
            />
          </Setting>
          {settings.mode === "scroll" ? (
            <Text style={[styles.small, { color: look.muted }]}>{t("readAutoScroll")}</Text>
          ) : null}
          {playing ? <Text style={[styles.small, { color: look.muted }]}>{t("readAutoPaused")}</Text> : null}
        </>
      ) : null}
      <SwitchRow
        look={look}
        label={t("readShowTitle")}
        value={settings.showTitle}
        onChange={(showTitle) => onChange({ showTitle })}
      />
      <SwitchRow
        look={look}
        label={t("readShowProgress")}
        value={settings.showProgress}
        onChange={(showProgress) => onChange({ showProgress })}
      />
      <SwitchRow
        look={look}
        label={t("readShowClock")}
        value={settings.showClock}
        onChange={(showClock) => onChange({ showClock })}
      />
      <SwitchRow
        look={look}
        label={t("readShowBattery")}
        value={settings.showBattery}
        onChange={(showBattery) => onChange({ showBattery })}
      />
      <SwitchRow
        look={look}
        label={t("readStatusBar")}
        value={settings.statusBar}
        onChange={(statusBar) => onChange({ statusBar })}
      />
      <SwitchRow
        look={look}
        label={t("readSpeakerColours")}
        value={settings.speakerColours}
        onChange={(speakerColours) => onChange({ speakerColours })}
      />
    </>
  );
}

type SwitchRowProps = {
  look: Look;
  label: string;
  value: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
};

function SwitchRow({ look, label, value, disabled, onChange }: SwitchRowProps) {
  return (
    <View style={[styles.setting, disabled && styles.disabled]}>
      <Text style={[styles.settingLabel, styles.grow, { color: look.muted }]}>{label}</Text>
      <Switch
        accessibilityLabel={label}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        {...(Platform.OS === "ios"
          ? {
              // iOS colours the track; its knob is white, which the light accent of a dark theme would hide.
              trackColor: { true: look.accent },
              ios_backgroundColor: look.rule,
              thumbColor: look.dark ? (value ? look.paper : look.knob) : undefined,
            }
          : { trackColor: { false: look.rule, true: look.faint }, thumbColor: value ? look.accent : look.knob })}
      />
    </View>
  );
}

function Setting({ look, label, children }: { look: Look; label: string; children: ReactNode }) {
  return (
    <View style={styles.setting}>
      <Text style={[styles.settingLabel, { color: look.muted }]}>{label}</Text>
      <View style={styles.choices}>{children}</View>
    </View>
  );
}

type SearchProps = {
  look: Look;
  found: Found | null; // the last search, kept while the reader is open
  nameOf: (chapter: number) => string;
  showParts: ((parts: string[]) => string[]) | null; // a snippet as shown; null: as it is
  onSearch: (query: string) => void;
  onGo: (hit: SearchHit) => void;
  onClose: () => void;
};

/** Search through the whole book. It runs when the query is sent, not while it is typed. */
function SearchSheet({ look, found, nameOf, showParts, onSearch, onGo, onClose }: SearchProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState(found?.query ?? "");
  const hits = found?.result.hits ?? [];
  const more = found?.result.more ? " " + t("readSearchMore", { n: SEARCH_LIMIT }) : "";
  const summary = !found
    ? ""
    : hits.length === 0
      ? t("readSearchNone")
      : t("readSearchCount", { n: hits.length }) + more;
  return (
    <Sheet look={look} title={t("readSearch")} tall onClose={onClose}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={() => onSearch(query)}
        placeholder={t("readSearchHint")}
        placeholderTextColor={look.faint}
        accessibilityLabel={t("readSearch")}
        autoFocus={!found}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        maxLength={100}
        selectionColor={look.accent}
        style={[styles.query, { color: look.ink, borderColor: look.rule, backgroundColor: look.control }]}
      />
      {summary ? (
        <Text accessibilityLiveRegion="polite" style={[styles.small, { color: look.muted }]}>
          {summary}
        </Text>
      ) : null}
      <FlatList
        style={styles.fill}
        data={hits}
        keyExtractor={(_hit, i) => String(i)}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item: hit }) => {
          // Converted as one piece, so the match is cut out exactly where it was found.
          const [before, match, after] = showParts ? showParts([hit.before, hit.match, hit.after]) : [hit.before, hit.match, hit.after];
          return (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              Keyboard.dismiss();
              onGo(hit);
            }}
            style={({ pressed }) => [
              styles.entry,
              styles.hit,
              { borderBottomColor: look.rule },
              pressed && { backgroundColor: look.wash },
            ]}
          >
            <Text numberOfLines={1} style={[styles.small, { color: look.muted }]}>
              {nameOf(hit.chapter)}
            </Text>
            <Text numberOfLines={1} style={[styles.quote, { color: look.ink }]}>
              {before}
              <Text style={[styles.match, { color: look.accent, backgroundColor: look.wash }]}>{match}</Text>
              {after}
            </Text>
          </Pressable>
          );
        }}
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  none: { padding: space.page, gap: space.gap, backgroundColor: color.background },
  fill: { flex: 1 },
  grow: { flex: 1 },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.4 },
  unseen: { opacity: 0 },
  page: { flex: 1, marginTop: PAGE_TOP },
  window: { overflow: "hidden" },
  clip: { overflow: "hidden" }, // a page moving off the pane is not drawn beside it
  leaf: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 },
  lifted: { boxShadow: "0 0 18px rgba(0, 0, 0, 0.28)" }, // the page on top in a cover turn
  column: { position: "absolute", top: 0, left: 0, right: 0 },
  scrollContent: { flexGrow: 1 }, // a short chapter's tap area still fills the screen
  scrollText: { flexGrow: 1, paddingBottom: 48 },
  turner: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  turnerAbove: { marginTop: 8, marginBottom: 20 },
  turnerBelow: { marginTop: 12 },
  turnerText: { fontFamily: font.mono, fontSize: 13 },
  ended: { fontFamily: font.mono, marginTop: 20, textAlign: "center", fontSize: 13 },
  pageMark: { position: "absolute", top: -PAGE_TOP, right: 5 }, // in the margin beside the text
  wait: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, alignItems: "center", justifyContent: "center" },
  // Fixed line heights: the rows around the page keep their height whatever they show,
  // so a new chapter's name or a new minute never changes the page's room.
  head: { fontFamily: font.mono, fontSize: 11, lineHeight: 16, paddingTop: 8 },
  foot: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 38, // the menu handle (24) and the padding: the same with or without it
    paddingTop: 6,
    paddingBottom: 8,
  },
  footless: { height: 8 },
  footText: { fontFamily: font.mono, fontSize: 11, lineHeight: 16 },
  menuHandle: { minWidth: 44, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  menuHandleText: { fontFamily: font.mono, fontSize: 14, lineHeight: 16 },
  noteBox: { position: "absolute", left: 0, right: 0, bottom: 44, alignItems: "center" },
  note: {
    fontFamily: font.mono,
    fontSize: 13,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 16,
    overflow: "hidden",
  },
  bar: { position: "absolute", left: 0, right: 0 },
  topBar: {
    top: 0,
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bottomBar: {
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    gap: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  icon: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  backArrow: { fontSize: 26, lineHeight: 30 },
  barTitle: { flex: 1, fontFamily: font.display, fontWeight: font.heading, fontSize: 16, paddingHorizontal: 4 },
  ribbon: { width: 12, height: 17, overflow: "hidden", alignItems: "center", justifyContent: "flex-end" },
  ribbonCut: { width: 9, height: 9, marginBottom: -4.5, transform: [{ rotate: "45deg" }] },
  glass: { width: 20, height: 20 },
  lens: { position: "absolute", left: 1, top: 1, width: 13, height: 13, borderRadius: 6.5, borderWidth: 1.6 },
  handle: {
    position: "absolute",
    left: 11,
    top: 14,
    width: 8,
    height: 1.8,
    borderRadius: 1,
    transform: [{ rotate: "45deg" }],
  },
  where: { fontFamily: font.mono, fontSize: 12 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { minHeight: 40, paddingHorizontal: 14, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  chipText: { fontFamily: font.mono, fontSize: 13 },
  small: { fontFamily: font.mono, fontSize: 12 },
  sheetHead: { flexDirection: "row", alignItems: "center", gap: 12 },
  tabs: { flexDirection: "row", gap: 8 },
  row: {
    height: ROW,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowName: { fontFamily: font.mono, fontSize: 14 },
  rowListen: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  cardBox: { position: "absolute", left: 0, right: 0, bottom: 52 },
  quote: { fontSize: 15 }, // a piece of the book's text: in the font it is read in
  entry: { minHeight: ENTRY, flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  entryText: { flex: 1, minHeight: ENTRY, justifyContent: "center", gap: 4, paddingVertical: 8, paddingHorizontal: 8 },
  hit: {
    flexDirection: "column",
    alignItems: "stretch",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 8,
    paddingHorizontal: 8,
  },
  remove: { fontSize: 22, lineHeight: 26 },
  empty: { fontFamily: font.mono, fontSize: 13, lineHeight: 20, paddingVertical: 16, paddingHorizontal: 8 },
  setting: { flexDirection: "row", alignItems: "center", gap: 12 },
  settingLabel: { width: 88, fontFamily: font.mono, fontSize: 12 },
  choices: { flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  step: { minWidth: 52 },
  sizeNow: { minWidth: 28, textAlign: "center", fontFamily: font.mono, fontSize: 14 },
  autoNow: { minWidth: 96, textAlign: "center", fontFamily: font.mono, fontSize: 13 },
  swatch: { borderWidth: 1.5 },
  sheetBody: { flexGrow: 0, flexShrink: 1 },
  sheetList: { gap: 12 },
  picker: { gap: 6 },
  dot: { width: 30, height: 30, borderRadius: 15, borderWidth: 2 },
  hex: {
    minWidth: 96,
    minHeight: 40,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    fontFamily: font.mono,
    fontSize: 14,
  },
  query: {
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 16,
  },
  match: { fontWeight: "700" },
});
