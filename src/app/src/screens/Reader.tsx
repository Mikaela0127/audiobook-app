// The reader: a book's text, one chapter at a time (a long one in parts), as pages to turn
// or as one column to scroll. The page holds only text; a tap in the middle brings up the
// menu (contents and bookmarks, search, display settings, a slider through the book,
// "listen from here"). The place shown is the book's one position, shared with the
// player. The rules for that, and all the layout maths, are in reader.ts.
// The book's text is set in the system's text font and in the reader's own theme; the
// controls around it are in the app's font, in the theme's colours.
//
// Layout: the part of the chapter on screen is one <Text> per paragraph with an explicit
// line height, each measured with onLayout, so the position of every line is known.
// Pages mode shows a window onto that column, as tall as the lines that fit; scroll mode
// puts it in a ScrollView. Another part, text size, line spacing, mode or width mounts a
// new column (a new "generation"), and what an older one reports late is dropped.
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { StatusBar } from "expo-status-bar";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
  Keyboard,
  PanResponder,
  PixelRatio,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { api } from "../api";
import { removeBookmark, syncBookmarks, syncBookmarksSoon, toggleBookmarks, useBookmarks } from "../bookmarks";
import { localBook, localIndexes, onLocalChange, type BookSnapshot } from "../downloads";
import { useI18n } from "../i18n";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import type { LocalPosition } from "../offline";
import { getPlayerState, openChapter, savePlace, usePlayer } from "../player";
import { getPosition, setPosition, syncPosition } from "../positions";
import {
  asPosition,
  bookIndex,
  canListen,
  chapterNumber,
  chapterPosition,
  clampPlace,
  excerpt,
  hasBookmarkIn,
  largerSize,
  layoutOf,
  lineHeightFor,
  lineHeightStyle,
  MODE_LABELS,
  movedElsewhere,
  pageOf,
  pagesOf,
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
  SCROLL_REST_MS,
  scrollOffsetFor,
  scrollTopOf,
  SEARCH_LIMIT,
  searchBook,
  shouldStore,
  smallerSize,
  SPACING_LABELS,
  SPACING_NAMES,
  storeBeforeListening,
  SYNC_DELAY_MS,
  tapZone,
  THEME_LABELS,
  THEME_NAMES,
  turnPage,
  visibleBookmarks,
  type BookIndex,
  type Bookmark,
  type Layout,
  type LineSpacing,
  type Measure,
  type Page,
  type ParagraphRef,
  type ReaderPlace,
  type ReaderSettings,
  type ReaderTheme,
  type SearchHit,
  type SearchResult,
} from "../reader";
import { useReaderSettings } from "../readerSettings";
import { localText, syncText } from "../store";
import { color, font, space } from "../theme";
import type { Book, BookText } from "../types";
import { Link, Muted } from "../ui";
import { useRemote } from "../useRemote";
import { useChapterName } from "./Book";

const PAD = 22; // beside the text
const PAGE_TOP = 10; // above it
const INDENT = "　　"; // a paragraph's first line starts two characters in
const DRAG = 12; // a finger that has moved this far is dragging, not tapping
const SWIPE = 32; // a sideways drag this much longer turns the page
const ROW = 48; // a chapter in the contents
const ENTRY = 60; // a bookmark, a search result: at least this tall
const SHOWN_EVERY_MS = 150; // how often the progress line follows a scroll under way
const AWAKE_TAG = "reader";

type Timer = ReturnType<typeof setTimeout>;
type SheetName = "contents" | "display" | "search";
type Found = { query: string; result: SearchResult };
/** A generation's column as measured; `startY`: where scroll mode first shows it. */
type Laid = { gen: string; layout: Layout; startY: number };

// --- the reader's colours and sizes ----------------------------------------------------------

/** Everything on the reader's screen is drawn in its theme's two colours and an accent. */
type Look = {
  dark: boolean;
  paper: string; // the page, and the bars and sheets over it
  ink: string;
  muted: string;
  faint: string;
  rule: string;
  control: string;
  accent: string;
  wash: string; // behind what is chosen, and behind a paragraph that search found
  knob: string; // a switch that is off
  warn: string;
};

function tone(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function lookOf(name: ReaderTheme): Look {
  const { background, text } = READER_THEMES[name];
  const dark = name === "dark";
  const accent = dark ? color.lavender : color.lavenderInk;
  return {
    dark,
    paper: background,
    ink: text,
    muted: tone(text, 0.8), // small text stays readable on sepia too
    faint: tone(text, 0.4),
    rule: tone(text, 0.16),
    control: tone(text, 0.08),
    accent,
    wash: tone(accent, dark ? 0.2 : 0.13),
    knob: dark ? "#8d8d96" : "#fbfbfd",
    warn: dark ? "#e39a9a" : color.warn,
  };
}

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

function typeOf(size: number, spacing: LineSpacing, ratio: number): Type {
  const headSize = Math.round(size * 1.3);
  const line = lineHeightFor(size, spacing, ratio);
  const headLine = lineHeightFor(headSize, spacing, ratio);
  return {
    size,
    line,
    asked: lineHeightStyle(line, ratio),
    gap: Math.round(size * 0.4),
    headSize,
    headLine,
    headAsked: lineHeightStyle(headLine, ratio),
    headGap: Math.round(size * 0.8),
  };
}

// --- small helpers ---------------------------------------------------------------------------

/** A function that stays the same one and calls the one given last. */
function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}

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

/** "‹ Previous chapter" without its arrow, for a screen reader. */
const spoken = (label: string) => label.replace(/[‹›]/g, "").trim();

function playingBook(id: string): boolean {
  const p = getPlayerState();
  return p.playing && p.now?.book.id === id;
}

/**
 * Tells whether the player is playing this book. The player reports twice a second
 * while it plays; only this redraws for that, not the reader.
 */
function PlayerWatch({ id, onChange }: { id: string; onChange: (playing: boolean) => void }) {
  const p = usePlayer();
  const playing = p.playing && p.now?.book.id === id;
  useEffect(() => onChange(playing), [playing, onChange]);
  return null;
}

// --- the screen: finding the text ------------------------------------------------------------

export function ReaderScreen({ id }: { id: string }) {
  const { t } = useI18n();
  const nav = useNav();
  const [settings, , loaded] = useReaderSettings();
  const [opened, setOpened] = useState<{ text: BookText | null; position: LocalPosition | null } | null>(null);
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
    })();
    return () => {
      live = false;
    };
  }, [id, unpaired]);

  if (!opened || !loaded) {
    const paper = loaded ? READER_THEMES[settings.theme].background : color.background;
    return <SafeAreaView style={[styles.root, { backgroundColor: paper }]} />;
  }
  const { text } = opened;
  if (!text || text.chapters.every((c) => c.paragraphs.length === 0)) {
    return (
      <SafeAreaView style={[styles.root, styles.none]} edges={["top", "left", "right", "bottom"]}>
        <Link label={t("backBook")} onPress={nav.pop} />
        <Muted>{t("readNoText")}</Muted>
      </SafeAreaView>
    );
  }
  return <Reading id={id} text={text} start={opened.position} />;
}

// --- the screen: reading ---------------------------------------------------------------------

function Reading({ id, text, start }: { id: string; text: BookText; start: LocalPosition | null }) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const chapterName = useChapterName();
  const [settings, update] = useReaderSettings();
  const index = useMemo(() => bookIndex(text), [text]);
  const look = useMemo(() => lookOf(settings.theme), [settings.theme]);
  const ratio = PixelRatio.get();
  const type = useMemo(
    () => typeOf(settings.size, settings.spacing, ratio),
    [settings.size, settings.spacing, ratio],
  );
  const mode = settings.mode;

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
        setHave(localIndexes(id));
      } catch {
        setHave(new Set());
      }
    };
    refresh();
    return onLocalChange(refresh);
  }, [id]);
  const nameOf = (chapter: number): string => {
    const known = chapters.get(chapter);
    if (known) return chapterName(known);
    const own = text.chapters[chapterPosition(index, chapter)];
    return own?.heading && own.paragraphs[0] ? own.paragraphs[0] : String(chapterNumber(index, chapter).n);
  };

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
  const [playing, setPlaying] = useState(() => playingBook(id));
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
  const headed = part.from === 0 && index.chapters[chapterPosition(index, part.chapter)]?.heading === true;
  // Everything a column's layout depends on. Empty until the room for it is known.
  const layoutKey = box ? [partKey, mode, settings.size, settings.spacing, Math.round(box.width)].join("|") : "";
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
  const listen = playing ? "player" : book && canListen(chapters.get(here.chapter), offline, have) ? "listen" : null;

  // --- the one position ------------------------------------------------------------------

  const moved = useRef(false); // the user has moved since the reader opened
  const pending = useRef(false); // a jump is to be stored once its page is laid out
  // The user's last move was not stored: the player was playing this book then.
  const unstored = useRef(false);
  const gone = useRef(false); // the reader has closed
  const storing = useRef<Promise<void>>(Promise.resolve());
  const syncTimer = useRef<Timer | null>(null);
  // Scroll mode: where the column is scrolled to, whether by the user's finger, and the
  // wait for a scroll to come to rest.
  const scroll = useRef({ y: 0, touched: false, rest: null as Timer | null, shown: 0 }).current;
  const scroller = useRef<ScrollViewInstance | null>(null);

  /** A place the user moved to becomes the book's position, if the rule says so. One at a time. */
  const store = useStable((place: ReaderPlace) => {
    storing.current = storing.current
      .then(async () => {
        const stored = await getPosition(id);
        const playing = playingBook(id);
        if (!shouldStore(stored, place, playing)) {
          // Left to the player; "Listen from here" stores it once the player has stopped.
          unstored.current = playing && shouldStore(stored, place, false);
          return;
        }
        unstored.current = false;
        await setPosition(id, asPosition(place));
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
    moved.current = true;
    pending.current = true;
    setTint(mark);
    show(to);
  });
  /** What is on screen, in scroll mode by the offset itself (`here` follows it a little late). */
  const exactHere = () => (mode === "scroll" && ready ? placeAtScroll(ready.layout, within(scroll.y)) : hereRef.current);
  /** The paragraphs on screen, likewise. */
  const exactView = () =>
    mode === "scroll" && ready ? paragraphsInView(ready.layout, within(scroll.y), box?.height ?? 0) : viewRef.current;
  /** Before the text is laid out anew (settings, a new size): the line at the top stays. */
  const keepPlace = useStable(() => {
    flushRest();
    setAnchor(exactHere());
  });
  /** Moves not stored yet (a scroll not at rest, a jump not laid out) are stored now. */
  const settle = () => {
    flushRest();
    if (!pending.current) return;
    pending.current = false;
    store(hereRef.current); // before its layout: the place jumped to
  };

  // A jump is stored as what it put on screen, which is known once that is laid out.
  useEffect(() => {
    if (!ready || !pending.current) return;
    pending.current = false;
    store(hereRef.current);
  }, [ready, anchor, store]);

  // On opening: the bookmarks and the position are exchanged with the laptop. If it had a
  // newer position (another device, the web UI) and the user has not moved, go there.
  useEffect(() => {
    let live = true;
    syncBookmarks(id).catch(() => {});
    syncPosition(id)
      .then(() => getPosition(id))
      .then((latest) => {
        // While the player plays this book the position is the player's, moving on by itself.
        if (!live || moved.current || playingBook(id)) return;
        if (movedElsewhere(start, latest)) show(placeOf(index, latest));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [id, index, start, show]);

  // Leaving the reader, and the app going to the background: what is not sent yet goes now.
  const leave = useStable(() => {
    settle();
    if (syncTimer.current) clearTimeout(syncTimer.current);
    syncTimer.current = null;
    storing.current.then(() => syncPosition(id)).catch(() => {});
    syncBookmarks(id).catch(() => {});
  });
  useEffect(() => {
    gone.current = false;
    const sub = AppState.addEventListener("change", (s) => {
      if (s !== "active") leave();
    });
    return () => {
      sub.remove();
      gone.current = true;
      leave();
    };
  }, [leave]);

  // The screen stays on only while the reader is shown and the setting asks for it.
  useEffect(() => {
    if (!settings.keepAwake) return;
    activateKeepAwakeAsync(AWAKE_TAG).catch(() => {});
    return () => {
      deactivateKeepAwake(AWAKE_TAG).catch(() => {});
    };
  }, [settings.keepAwake]);

  // Android back closes a sheet, then the menu, and only then leaves the reader (nav.tsx).
  const back = useStable(() => {
    if (sheet) setSheet(null);
    else if (menu) setMenu(false);
    else return false;
    return true;
  });
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", back);
    return () => sub.remove();
  }, [back]);

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), 1800);
    return () => clearTimeout(timer);
  }, [note]);

  // --- the text column -------------------------------------------------------------------

  const onBox = useStable((e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    if (box && box.width === width && box.height === height) return;
    // The search sheet's keyboard makes the window shorter for a while: the page behind it
    // keeps its size, so a hit is gone to, and stored, on the page it is read on.
    if (box && sheet === "search" && width === box.width && height < box.height) return;
    if (box) keepPlace();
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
    moved.current = true;
  });
  const onDrag = useStable((from: string) => {
    if (from !== gen) return;
    scroll.touched = true;
    moved.current = true; // a position from the laptop no longer moves the screen
  });
  const onExtent = useStable((from: string, height: number) => {
    if (from !== gen) return;
    setExtent((e) => (e && e.gen === from && e.height === height ? e : { gen: from, height }));
  });

  const turn = useStable((step: 1 | -1) => {
    if (!ready || !pages) return; // the page is not laid out yet
    const to = turnPage(index, part, pages.length, pageNo, step);
    if (to.to === "page") jump(placeOfPage(ready.layout, pages[to.page]));
    else if (to.to === "part") jump(to.at === "start" ? partStart(to.part) : partEnd(index, to.part));
    else if (step > 0) setNote(t("readEndOfBook"));
  });
  const tapPage = useStable((x: number) => {
    if (menu) return setMenu(false); // with the menu up, a tap on the text only puts it away
    const zone = tapZone(x, box?.width ?? 0);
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
    keepPlace();
    update(patch);
  };
  const goFromSheet = (to: ReaderPlace, mark: ParagraphRef | null = null) => {
    setSheet(null);
    setMenu(false);
    jump(to, mark);
  };

  async function listenFromHere() {
    setError("");
    if (playingBook(id)) return nav.setTab("playing"); // the position is the player's: just show it
    if (!book) return;
    try {
      settle();
      await storing.current; // a move just made is the position before the player reads it
      // A seek the player has not stored yet (its chapter still loading) is stored first,
      // so that it is judged here and not stored over the place by openChapter.
      await savePlace().catch(() => {});
      const place = exactHere();
      if (storeBeforeListening(await getPosition(id), place, exactView(), unstored.current)) {
        await setPosition(id, asPosition(place));
        unstored.current = false;
      }
      // The player starts where the book's position is (see openChapter in player.ts).
      await openChapter(book, place.chapter, { autoplay: true });
      nav.setTab("playing");
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    }
  }

  // --- what is drawn ---------------------------------------------------------------------

  const late = useLate(Boolean(box) && !ready, 350);
  const tinted = tint && tint.chapter === part.chapter ? tint.paragraph : -1;
  const beforeLabel = before ? t(before.chapter === part.chapter ? "readPartPrev" : "playPrev") : "";
  const afterLabel = after ? t(after.chapter === part.chapter ? "readPartNext" : "playNext") : "";
  const column = { gen, paragraphs, from: part.from, headed, type, ink: look.ink, wash: look.wash, tinted, onMeasures };

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: look.paper }]} edges={["top", "left", "right", "bottom"]}>
      <StatusBar style={look.dark ? "light" : "dark"} />
      <PlayerWatch id={id} onChange={setPlaying} />
      <View style={styles.fill}>
        <View style={styles.page} onLayout={onBox}>
          {box && mode === "pages" ? (
            <PagePane
              {...column}
              page={page}
              menuLabel={t("readMenu")}
              prevLabel={t("readPrevPage")}
              nextLabel={t("readNextPage")}
              onTap={tapPage}
              onTurn={turn}
              onGrab={onGrab}
            />
          ) : null}
          {box && mode === "scroll" ? (
            <ScrollPane
              key={gen}
              {...column}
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
        <View style={styles.foot}>
          <Text numberOfLines={1} style={[styles.footText, styles.grow, { color: look.muted }]}>
            {t("readProgress", progress)}
          </Text>
          {pages ? (
            <Text style={[styles.footText, { color: look.muted }]}>
              {pageNo + 1} / {pages.length}
            </Text>
          ) : null}
        </View>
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
        {menu ? (
          <TopBar
            look={look}
            title={nameOf(here.chapter)}
            marked={marked}
            onBack={nav.pop}
            onMark={toggleMark}
            onSearch={() => setSheet("search")}
          />
        ) : null}
        {menu ? (
          <BottomBar
            look={look}
            index={index}
            here={here}
            nameOf={nameOf}
            listen={listen}
            error={error}
            onGo={jump}
            onContents={() => setSheet("contents")}
            onDisplay={() => setSheet("display")}
            onListen={listenFromHere}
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
            hasAudio={(chapter) => (chapters.get(chapter)?.audio_seconds ?? 0) > 0}
            onGo={goFromSheet}
            onRemove={removeMark}
            onClose={() => setSheet(null)}
          />
        ) : null}
        {sheet === "display" ? (
          <DisplaySheet look={look} settings={settings} onChange={change} onClose={() => setSheet(null)} />
        ) : null}
        {sheet === "search" ? (
          <SearchSheet
            look={look}
            found={found}
            nameOf={nameOf}
            onSearch={(query) => setFound(query.trim() ? { query, result: searchBook(text, query) } : null)}
            onGo={(hit) =>
              goFromSheet(
                { chapter: hit.chapter, paragraph: hit.paragraph, offset: hit.offset },
                { chapter: hit.chapter, paragraph: hit.paragraph },
              )
            }
            onClose={() => setSheet(null)}
          />
        ) : null}
      </View>
    </SafeAreaView>
  );
}

// --- the text --------------------------------------------------------------------------------

type ColumnProps = {
  gen: string;
  paragraphs: string[];
  from: number; // the number of the first paragraph
  headed: boolean; // the first paragraph is the chapter's heading
  type: Type;
  ink: string;
  wash: string;
  tinted: number; // the paragraph that search found; -1: none
  onMeasures: (gen: string, measures: Measure[]) => void;
};

/**
 * The paragraphs of a part, each telling where it was laid out. When every one has, the
 * measures go to the reader, and again whenever some of them change. Mounted anew for
 * each generation, so it never holds measures of another layout.
 */
const Column = memo(function Column(props: ColumnProps) {
  const { gen, paragraphs, from, headed, type, ink, wash, tinted, onMeasures } = props;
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
          ink={ink}
          wash={tinted === from + i ? wash : null}
          onPlace={onPlace}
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
  ink: string;
  wash: string | null;
  onPlace: (at: number, y: number, height: number, lineHeight: number) => void;
};

/**
 * One paragraph in the system's text font. Its size does not follow the system's font
 * scale (the reader has its own text size), so that a line is exactly as tall as the
 * style says and the lines of a measured paragraph can be counted.
 */
const Para = memo(function Para({ at, text, heading, type, ink, wash, onPlace }: ParaProps) {
  const lineHeight = heading ? type.headLine : type.line;
  return (
    <Text
      allowFontScaling={false}
      accessibilityRole={heading ? "header" : undefined}
      onLayout={(e) => onPlace(at, e.nativeEvent.layout.y, e.nativeEvent.layout.height, lineHeight)}
      style={[
        heading
          ? { fontSize: type.headSize, lineHeight: type.headAsked, marginBottom: type.headGap, fontWeight: "700" }
          : { fontSize: type.size, lineHeight: type.asked, marginBottom: type.gap },
        { color: ink },
        wash ? { backgroundColor: wash } : null,
      ]}
    >
      {heading ? text : INDENT + text}
    </Text>
  );
});

type PagePaneProps = ColumnProps & {
  page: Page | null; // null: not laid out yet
  menuLabel: string;
  prevLabel: string;
  nextLabel: string;
  onTap: (x: number) => void;
  onTurn: (step: 1 | -1) => void;
  onGrab: () => void;
};

/**
 * Pages mode: a window onto the column, as tall as the lines of the page, with the column
 * moved up by the page's top, so a line is never cut. Taps go to the reader with where
 * they fell; a sideways drag turns the page.
 */
const PagePane = memo(function PagePane(props: PagePaneProps) {
  const { page, menuLabel, prevLabel, nextLabel, onTap, onTurn, onGrab, ...column } = props;
  const pan = useRef(
    PanResponder.create({
      // Taken from the tap area once the finger drags, whichever way: a drag is never a
      // tap. From then on the distances count anew, and only a sideways one does anything.
      onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dx) > DRAG || Math.abs(g.dy) > DRAG,
      onPanResponderGrant: () => onGrab(),
      onPanResponderRelease: (_e, g) => {
        if (Math.abs(g.dx) >= SWIPE && Math.abs(g.dx) > Math.abs(g.dy)) onTurn(g.dx < 0 ? 1 : -1);
      },
    }),
  ).current;
  return (
    <View style={styles.fill} {...pan.panHandlers}>
      {/* Until the pages are known the window is shut, and the column is laid out unseen. */}
      <View style={[styles.window, { height: page ? page.height : 0 }]}>
        <View style={[styles.column, { transform: [{ translateY: page ? -page.top : 0 }] }]}>
          <Column key={column.gen} {...column} />
        </View>
      </View>
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={(e) => onTap(e.nativeEvent.locationX)}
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

type ScrollPaneProps = ColumnProps & {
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
  const { rule, muted, scroller, startY, before, after, ended, ...rest } = props;
  const { onScrollY, onDrag, onExtent, onTap, onBefore, onAfter, ...column } = rest;
  const { gen } = column;
  const shown = startY !== null;
  const offset = useMemo(() => (startY === null ? undefined : { x: 0, y: startY }), [startY]);
  return (
    <ScrollView
      ref={scroller}
      style={[styles.fill, !shown && styles.unseen]}
      contentOffset={offset}
      scrollEnabled={shown}
      scrollEventThrottle={50}
      onScroll={(e) => onScrollY(gen, e.nativeEvent.contentOffset.y, false)}
      onScrollBeginDrag={() => onDrag(gen)}
      onScrollEndDrag={(e) => onScrollY(gen, e.nativeEvent.contentOffset.y, true)}
      onMomentumScrollEnd={(e) => onScrollY(gen, e.nativeEvent.contentOffset.y, true)}
      onContentSizeChange={(_width, height) => onExtent(gen, height)}
      contentContainerStyle={styles.scrollContent}
    >
      {/* A tap anywhere on the text is for the menu; not one element for a screen reader. */}
      <Pressable accessible={false} onPress={onTap} style={styles.scrollText}>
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
  onBack: () => void;
  onMark: () => void;
  onSearch: () => void;
};

function TopBar({ look, title, marked, onBack, onMark, onSearch }: TopBarProps) {
  const { t } = useI18n();
  return (
    <View style={[styles.bar, styles.topBar, { backgroundColor: look.paper, borderBottomColor: look.rule }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={spoken(t("backBook"))}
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
    </View>
  );
}

type BottomBarProps = {
  look: Look;
  index: BookIndex;
  here: ReaderPlace;
  nameOf: (chapter: number) => string;
  listen: "listen" | "player" | null;
  error: string;
  onGo: (place: ReaderPlace) => void;
  onContents: () => void;
  onDisplay: () => void;
  onListen: () => void;
};

function BottomBar(props: BottomBarProps) {
  const { look, index, here, nameOf, listen, error, onGo, onContents, onDisplay, onListen } = props;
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
        {listen ? (
          <Chip look={look} on label={t(listen === "player" ? "readToPlayer" : "readListen")} onPress={onListen} />
        ) : null}
      </View>
      {error ? <Text style={[styles.small, { color: look.warn }]}>{error}</Text> : null}
    </View>
  );
}

type SliderProps = {
  look: Look;
  label: string;
  text: string; // the value in words
  value: number; // 0 to 1
  onDrag: (fraction: number | null) => void; // null: no longer dragged
  onPick: (fraction: number) => void;
};

/** A track with a thumb, through the whole book: dragged or tapped to go somewhere. */
function Slider({ look, label, text, value, onDrag, onPick }: SliderProps) {
  const width = useRef(0);
  const drag = useStable(onDrag);
  const pick = useStable(onPick);
  const frac = (x: number) => Math.max(0, Math.min(1, width.current > 0 ? x / width.current : 0));
  // Where the finger came down, in the slider. Later events give x in whatever view is
  // under the finger then (on Android), so after that only its travel (dx) is used.
  const start = useRef(0);
  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        start.current = e.nativeEvent.locationX;
        drag(frac(start.current));
      },
      onPanResponderMove: (_e, g) => drag(frac(start.current + g.dx)),
      onPanResponderRelease: (_e, g) => {
        const fraction = frac(start.current + g.dx);
        drag(null);
        pick(fraction);
      },
      onPanResponderTerminate: () => drag(null),
    }),
  ).current;
  const shown = Math.max(0, Math.min(1, value));
  return (
    <View
      style={styles.slider}
      onLayout={(e: LayoutChangeEvent) => (width.current = e.nativeEvent.layout.width)}
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(shown * 100), text }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) =>
        pick(Math.max(0, Math.min(1, shown + (e.nativeEvent.actionName === "increment" ? 0.01 : -0.01))))
      }
      {...pan.panHandlers}
    >
      <View pointerEvents="none" style={[styles.track, { backgroundColor: look.control }]}>
        <View style={[styles.trackFill, { backgroundColor: look.accent, width: `${shown * 100}%` }]} />
      </View>
      <View
        pointerEvents="none"
        style={[styles.thumb, { left: `${shown * 100}%`, backgroundColor: look.paper, borderColor: look.accent }]}
      />
    </View>
  );
}

type ChipProps = {
  look: Look;
  label: string; // shown, unless `shown` is given; always what a screen reader says
  shown?: string;
  on?: boolean;
  role?: "button" | "tab";
  disabled?: boolean;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
};

/** A control of the reader, in its theme: a button, or one of a few choices. */
function Chip({ look, label, shown, on, role = "button", disabled, onPress, style }: ChipProps) {
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityState={{ selected: on, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.chip,
        { backgroundColor: on ? look.wash : look.control },
        pressed && styles.pressed,
        disabled && styles.disabled,
        style,
      ]}
    >
      <Text numberOfLines={1} style={[styles.chipText, { color: on ? look.accent : look.ink }]}>
        {shown ?? label}
      </Text>
    </Pressable>
  );
}

// --- sheets ----------------------------------------------------------------------------------

type SheetProps = {
  look: Look;
  title?: string;
  tall?: boolean; // the whole screen (search: its box stays clear of the keyboard)
  onClose: () => void;
  children: ReactNode;
};

/** A panel over the reader, in its theme. A tap beside it closes it; so does Android back. */
function Sheet({ look, title, tall, onClose, children }: SheetProps) {
  const { t } = useI18n();
  return (
    <View style={styles.overlay}>
      <Pressable
        style={[StyleSheet.absoluteFill, styles.scrim]}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel={t("flagClose")}
      />
      <View style={[styles.sheet, tall && styles.sheetTall, { backgroundColor: look.paper, borderColor: look.rule }]}>
        {title ? (
          <View style={styles.sheetHead}>
            <Text accessibilityRole="header" style={[styles.sheetTitle, styles.grow, { color: look.ink }]}>
              {title}
            </Text>
            <Close look={look} onClose={onClose} />
          </View>
        ) : null}
        {children}
      </View>
    </View>
  );
}

function Close({ look, onClose }: { look: Look; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <Pressable accessibilityRole="button" onPress={onClose} hitSlop={10}>
      <Text style={[styles.close, { color: look.muted }]}>{t("flagClose")}</Text>
    </Pressable>
  );
}

type ContentsProps = {
  look: Look;
  text: BookText;
  index: BookIndex;
  current: number; // the chapter on screen
  marks: Bookmark[];
  nameOf: (chapter: number) => string;
  hasAudio: (chapter: number) => boolean;
  onGo: (place: ReaderPlace) => void;
  onRemove: (mark: Bookmark) => void;
  onClose: () => void;
};

/** The chapters, opened at the one on screen, and in a second tab the bookmarks. */
function ContentsSheet(props: ContentsProps) {
  const { look, text, index, current, marks, nameOf, hasAudio, onGo, onRemove, onClose } = props;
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
                {hasAudio(c.index) ? (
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
                  {excerpt(paragraphOf(b))}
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
  onChange: (change: Partial<ReaderSettings>) => void;
  onClose: () => void;
};

/** How the text is shown. Each change applies at once, behind the sheet. */
function DisplaySheet({ look, settings, onChange, onClose }: DisplayProps) {
  const { t } = useI18n();
  return (
    <Sheet look={look} title={t("readSettings")} onClose={onClose}>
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
      <Setting look={look} label={t("readFontSize")}>
        <Chip
          look={look}
          label={t("readSmaller")}
          shown="A−"
          disabled={smallerSize(settings.size) === settings.size}
          onPress={() => onChange({ size: smallerSize(settings.size) })}
          style={styles.step}
        />
        <Text style={[styles.sizeNow, { color: look.ink }]}>{settings.size}</Text>
        <Chip
          look={look}
          label={t("readLarger")}
          shown="A+"
          disabled={largerSize(settings.size) === settings.size}
          onPress={() => onChange({ size: largerSize(settings.size) })}
          style={styles.step}
        />
      </Setting>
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
      <Setting look={look} label={t("readTheme")}>
        {THEME_NAMES.map((name) => {
          const on = settings.theme === name;
          const { background, text } = READER_THEMES[name];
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
      <View style={styles.setting}>
        <Text style={[styles.settingLabel, styles.grow, { color: look.muted }]}>{t("readKeepAwake")}</Text>
        <Switch
          accessibilityLabel={t("readKeepAwake")}
          value={settings.keepAwake}
          onValueChange={(keepAwake) => onChange({ keepAwake })}
          trackColor={{ false: look.rule, true: look.faint }}
          thumbColor={settings.keepAwake ? look.accent : look.knob}
        />
      </View>
    </Sheet>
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
  onSearch: (query: string) => void;
  onGo: (hit: SearchHit) => void;
  onClose: () => void;
};

/** Search through the whole book. It runs when the query is sent, not while it is typed. */
function SearchSheet({ look, found, nameOf, onSearch, onGo, onClose }: SearchProps) {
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
        renderItem={({ item: hit }) => (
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
              {hit.before}
              <Text style={[styles.match, { color: look.accent, backgroundColor: look.wash }]}>{hit.match}</Text>
              {hit.after}
            </Text>
          </Pressable>
        )}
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
  window: { marginHorizontal: PAD, overflow: "hidden" },
  column: { position: "absolute", top: 0, left: 0, right: 0 },
  scrollContent: { flexGrow: 1 }, // a short chapter's tap area still fills the screen
  scrollText: { flexGrow: 1, paddingHorizontal: PAD, paddingBottom: 48 },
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
  foot: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: PAD,
    paddingTop: 6,
    paddingBottom: 8,
  },
  footText: { fontFamily: font.mono, fontSize: 11 },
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
  slider: { height: 34, justifyContent: "center" },
  track: { height: 4, borderRadius: 2, overflow: "hidden" },
  trackFill: { height: 4, opacity: 0.7 },
  thumb: { position: "absolute", width: 18, height: 18, marginLeft: -9, borderRadius: 9, borderWidth: 1.5 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { minHeight: 40, paddingHorizontal: 14, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  chipText: { fontFamily: font.mono, fontSize: 13 },
  small: { fontFamily: font.mono, fontSize: 12 },
  overlay: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, justifyContent: "flex-end" },
  scrim: { backgroundColor: "rgba(0, 0, 0, 0.32)" },
  sheet: {
    maxHeight: "88%",
    padding: 18,
    paddingBottom: 22,
    gap: 12,
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  sheetTall: { flex: 1, maxHeight: "100%", borderTopLeftRadius: 0, borderTopRightRadius: 0, borderTopWidth: 0 },
  sheetHead: { flexDirection: "row", alignItems: "center", gap: 12 },
  sheetTitle: { fontFamily: font.display, fontWeight: font.heading, fontSize: 17 },
  close: { fontFamily: font.mono, fontSize: 13, textDecorationLine: "underline" },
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
  swatch: { borderWidth: 1.5 },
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
