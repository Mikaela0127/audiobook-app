// Pure rules of the reader: its display settings, the place in the text and when that
// becomes the book's position, progress through the book, search, bookmarks and their
// exchange with the laptop, and the maths of the text column (parts of a long chapter,
// lines, pages, scroll offsets). The web UI follows the same rules (see app.js).
// No React, no storage, no network in here. Tested with node --test.
import { isFontSetting } from "./fonts.ts";
import type { Place, Position } from "./offline";
import type { BookmarkChange, BookText, ServerBookmark } from "./types";

// --- display settings ----------------------------------------------------------------------

/** Text sizes the slider reaches. Any size between them is allowed (the slider is continuous). */
export const SIZE_MIN = 14;
export const SIZE_MAX = 40;

/** Line height as a multiple of the text size. */
export const LINE_SPACINGS = { tight: 1.5, normal: 1.8, loose: 2.1 } as const;

/** The space after a paragraph, as a multiple of the text size ("normal" is the reader's old gap). */
export const PARAGRAPH_SPACINGS = { none: 0, tight: 0.2, normal: 0.4, loose: 0.8 } as const;

/** The room beside the text, each side, in layout units ("normal" is the reader's old margin). */
export const MARGINS = { narrow: 12, normal: 22, wide: 36 } as const;

/**
 * The preset backgrounds and their text colours. "light" keeps its old name, so settings
 * stored before there were more themes still name it; it is shown as "White".
 */
export const READER_THEMES = {
  light: { background: "#f7f7fa", text: "#23232b" },
  sepia: { background: "#f4ecd8", text: "#5b4636" },
  green: { background: "#cfe6cf", text: "#253826" },
  grey: { background: "#d8d8dc", text: "#26262b" },
  dark: { background: "#16161a", text: "#c9c9d1" },
  black: { background: "#000000", text: "#a7a7b0" }, // OLED: the screen is off where it is black
} as const;

export const READER_MODES = ["scroll", "pages"] as const;

/** Pages mode: how a page turns. "none": at once (the pages as they always were); "slide":
 *  the two pages move together; "cover": the page on top slides off (or the previous one
 *  slides back over it). The page turned to is drawn before the turn (pageturn.ts). */
export const TURN_MODES = ["none", "slide", "cover"] as const;

/** Pages mode: "thirds" goes back on the left, forward on the right, the middle opens the menu;
 *  "anywhere" goes forward wherever the page is tapped, and the menu has its own handle. */
export const TAP_MODES = ["thirds", "anywhere"] as const;

/** How long the screen stays on: as the system decides, always, or this many minutes after the
 *  last touch (then the system decides again). */
export const AWAKE_CHOICES = ["system", "always", 5, 10, 30] as const;

/** How the book's characters are shown: as they are, or in Traditional characters (script.ts). */
export const SCRIPTS = ["original", "traditional"] as const;

/** The darkest the reader's own brightness goes (0 would turn the screen off on some phones). */
export const BRIGHTNESS_MIN = 0.05;

/** Auto page turn: seconds per page, and the steps of its control. */
export const AUTO_MIN = 5;
export const AUTO_MAX = 120;
export const AUTO_STEP = 5;

export type LineSpacing = keyof typeof LINE_SPACINGS;
export type ParagraphSpacing = keyof typeof PARAGRAPH_SPACINGS;
export type Margin = keyof typeof MARGINS;
export type PresetTheme = keyof typeof READER_THEMES;
/** A preset, or the user's own two colours (customText and customBackground). */
export type ReaderTheme = PresetTheme | "custom";
export type ReaderMode = (typeof READER_MODES)[number];
export type TapMode = (typeof TAP_MODES)[number];
export type TurnMode = (typeof TURN_MODES)[number];
export type Awake = (typeof AWAKE_CHOICES)[number];
export type Script = (typeof SCRIPTS)[number];

export const SPACING_NAMES = Object.keys(LINE_SPACINGS) as LineSpacing[];
export const PARAGRAPH_NAMES = Object.keys(PARAGRAPH_SPACINGS) as ParagraphSpacing[];
export const MARGIN_NAMES = Object.keys(MARGINS) as Margin[];
export const THEME_NAMES = Object.keys(READER_THEMES) as PresetTheme[];
const ALL_THEMES: readonly ReaderTheme[] = [...THEME_NAMES, "custom"];

/** The string keys that name each choice (looked up with t()). */
export const MODE_LABELS: Record<ReaderMode, string> = { scroll: "readModeScroll", pages: "readModePages" };
export const SPACING_LABELS: Record<LineSpacing, string> = {
  tight: "readSpacingTight",
  normal: "readSpacingNormal",
  loose: "readSpacingLoose",
};
export const PARAGRAPH_LABELS: Record<ParagraphSpacing, string> = {
  none: "readParaNone",
  tight: "readSpacingTight",
  normal: "readSpacingNormal",
  loose: "readSpacingLoose",
};
export const MARGIN_LABELS: Record<Margin, string> = {
  narrow: "readMarginNarrow",
  normal: "readMarginNormal",
  wide: "readMarginWide",
};
export const THEME_LABELS: Record<ReaderTheme, string> = {
  light: "readThemeWhite",
  sepia: "readThemeSepia",
  green: "readThemeGreen",
  grey: "readThemeGrey",
  dark: "readThemeDark",
  black: "readThemeBlack",
  custom: "readThemeCustom",
};
export const TAP_LABELS: Record<TapMode, string> = { thirds: "readTapThirds", anywhere: "readTapAnywhere" };
export const TURN_LABELS: Record<TurnMode, string> = {
  none: "readTurnNone",
  slide: "readTurnSlide",
  cover: "readTurnCover",
};

/** How the text is shown. Kept per device, the same for every book, never sent to the laptop. */
export type ReaderSettings = {
  mode: ReaderMode;
  size: number; // SIZE_MIN to SIZE_MAX
  spacing: LineSpacing;
  paragraph: ParagraphSpacing;
  margin: Margin;
  indent: boolean; // a paragraph's first line starts two characters in
  theme: ReaderTheme;
  customText: string; // "#rrggbb", lower case
  customBackground: string;
  night: boolean; // the night colours, whatever the theme (unless following the system)
  followSystem: boolean; // night exactly while the system is in dark mode
  tap: TapMode;
  turn: TurnMode; // pages mode: how a page turns (never changes where lines break)
  awake: Awake;
  autoTurn: boolean;
  autoSeconds: number; // AUTO_MIN to AUTO_MAX
  showTitle: boolean; // the chapter's name above the text
  showProgress: boolean; // progress (and the page number) below it
  showClock: boolean; // the time below it
  statusBar: boolean; // the system's status bar stays shown
  speakerColours: boolean; // while listening, the marked text is washed in its speaker's colour
  font: string; // "sans", "serif", "kai" or an imported font's id (fonts.ts)
  script: Script; // "traditional": shown in Traditional characters, offsets unchanged (script.ts)
  brightness: number | null; // null: the system's; else BRIGHTNESS_MIN to 1, while the reader is open
  showBattery: boolean; // the battery level below the page, beside the time
  volumeKeys: boolean; // the volume keys turn pages while nothing plays and nothing is open
};

export const DEFAULT_SETTINGS: ReaderSettings = {
  mode: "pages",
  size: 20,
  spacing: "normal",
  paragraph: "normal",
  margin: "normal",
  indent: true,
  theme: "light",
  customText: "#2b2b2b",
  customBackground: "#faf6ee",
  night: false,
  followSystem: false,
  tap: "thirds",
  turn: "none",
  awake: "system",
  autoTurn: false,
  autoSeconds: 30,
  showTitle: true,
  showProgress: true,
  showClock: true,
  statusBar: true,
  speakerColours: false,
  font: "sans",
  script: "original",
  brightness: null,
  showBattery: true,
  volumeKeys: false,
};

const SETTING_NAMES = Object.keys(DEFAULT_SETTINGS) as (keyof ReaderSettings)[];

/** The settings that change where lines break or how tall they are: each joins the reader's layout key. */
export const LAYOUT_SETTINGS = ["mode", "size", "spacing", "paragraph", "margin", "indent", "font", "script"] as const;

/** A setting's part of the reader's layout key: a change to any of these lays the text out again. */
export function layoutKeyOf(settings: ReaderSettings): string {
  return LAYOUT_SETTINGS.map((k) => String(settings[k])).join("|");
}

/** True when a change touches the layout (the reader then keeps the line at the top in place). */
export function changesLayout(change: Partial<ReaderSettings>): boolean {
  return LAYOUT_SETTINGS.some((k) => k in change);
}

const HEX = /^#[0-9a-f]{6}$/;

/**
 * A colour as typed by the user, in the form the settings keep ("#rrggbb", lower case):
 * with or without "#", three or six hex digits. Anything else: null.
 */
export function hexColour(input: string): string | null {
  const s = input.trim().toLowerCase().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/.test(s)) return "#" + [...s].map((c) => c + c).join("");
  return /^[0-9a-f]{6}$/.test(s) ? "#" + s : null;
}

const clampTo = (min: number, max: number, value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

/**
 * Settings from whatever was stored: each field that is not an allowed value gets its
 * default; a number out of its range is brought to the nearest end. Settings stored by an
 * older app load too: what they did not have gets its default, and the old screen switch
 * (`keepAwake: true`) becomes "always".
 */
export function validSettings(data: unknown): ReaderSettings {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const pick = <T>(allowed: readonly T[], value: unknown, fallback: T): T =>
    allowed.includes(value as T) ? (value as T) : fallback;
  const bool = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
  const hex = (value: unknown, fallback: string) => (typeof value === "string" && HEX.test(value) ? value : fallback);
  const D = DEFAULT_SETTINGS;
  return {
    mode: pick(READER_MODES, d.mode, D.mode),
    size: clampTo(SIZE_MIN, SIZE_MAX, d.size, D.size),
    spacing: pick(SPACING_NAMES, d.spacing, D.spacing),
    paragraph: pick(PARAGRAPH_NAMES, d.paragraph, D.paragraph),
    margin: pick(MARGIN_NAMES, d.margin, D.margin),
    indent: bool(d.indent, D.indent),
    theme: pick(ALL_THEMES, d.theme, D.theme),
    customText: hex(d.customText, D.customText),
    customBackground: hex(d.customBackground, D.customBackground),
    night: bool(d.night, D.night),
    followSystem: bool(d.followSystem, D.followSystem),
    tap: pick(TAP_MODES, d.tap, D.tap),
    turn: pick(TURN_MODES, d.turn, D.turn),
    awake: pick(AWAKE_CHOICES, d.awake, d.keepAwake === true ? "always" : D.awake),
    autoTurn: bool(d.autoTurn, D.autoTurn),
    autoSeconds: clampTo(AUTO_MIN, AUTO_MAX, d.autoSeconds, D.autoSeconds),
    showTitle: bool(d.showTitle, D.showTitle),
    showProgress: bool(d.showProgress, D.showProgress),
    showClock: bool(d.showClock, D.showClock),
    statusBar: bool(d.statusBar, D.statusBar),
    speakerColours: bool(d.speakerColours, D.speakerColours),
    font: isFontSetting(d.font) ? d.font : D.font,
    script: pick(SCRIPTS, d.script, D.script),
    brightness:
      typeof d.brightness === "number" && Number.isFinite(d.brightness)
        ? Math.min(1, Math.max(BRIGHTNESS_MIN, d.brightness))
        : D.brightness,
    showBattery: bool(d.showBattery, D.showBattery),
    volumeKeys: bool(d.volumeKeys, D.volumeKeys),
  };
}

/**
 * Settings with some of them changed. A value that is not allowed (a size out of range
 * included) leaves its setting as it was; when nothing changes, the same object comes back.
 */
export function settingsWith(settings: ReaderSettings, change: Partial<ReaderSettings>): ReaderSettings {
  const valid = validSettings(change);
  // An allowed value comes through validSettings() as it is; anything else became a default.
  const next = { ...settings } as Record<keyof ReaderSettings, unknown>;
  for (const k of SETTING_NAMES) if (k in change && valid[k] === change[k]) next[k] = valid[k];
  const same = SETTING_NAMES.every((k) => next[k] === settings[k]);
  return same ? settings : (next as ReaderSettings);
}

/** A text size `step` away (the buttons beside the slider), kept in range and whole. */
export function sizeStep(size: number, step: number): number {
  return Math.min(SIZE_MAX, Math.max(SIZE_MIN, Math.round(size) + step));
}

/** Where a size sits on the slider, 0 to 1. */
export function sizeFraction(size: number): number {
  return Math.min(1, Math.max(0, (size - SIZE_MIN) / (SIZE_MAX - SIZE_MIN)));
}

/** The size at a place on the slider: a whole number in range. */
export function sizeAt(fraction: number): number {
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  return Math.round(SIZE_MIN + f * (SIZE_MAX - SIZE_MIN));
}

/** Auto page turn one step slower (`step` 1: more seconds per page) or faster, in range. */
export function autoStep(seconds: number, step: 1 | -1): number {
  const on = Math.round(seconds / AUTO_STEP) * AUTO_STEP + step * AUTO_STEP;
  return Math.min(AUTO_MAX, Math.max(AUTO_MIN, on));
}

// --- colours ---------------------------------------------------------------------------------

/** A colour's relative luminance (WCAG), 0 (black) to 1 (white). */
export function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

/** WCAG contrast ratio of two colours, 1 (the same) to 21 (black on white). */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Below this contrast the settings warn that text and background are hard to tell apart. */
export const LOW_CONTRAST = 3;

/** A background dark enough for light controls, a light status bar and the night accent. */
export function isDark(background: string): boolean {
  return luminance(background) < 0.18;
}

export type Colours = { background: string; text: string; dark: boolean; night: boolean };

/** Night now: by the system's dark mode when following it, else by the night switch. */
export function nightNow(settings: Pick<ReaderSettings, "night" | "followSystem">, systemDark: boolean): boolean {
  return settings.followSystem ? systemDark : settings.night;
}

/**
 * The page's colours. By day, the chosen theme (or the user's own colours). At night, the
 * chosen theme if it is dark already (dark, black, a dark custom background), else "dark".
 */
export function coloursOf(
  settings: Pick<ReaderSettings, "theme" | "customText" | "customBackground" | "night" | "followSystem">,
  systemDark: boolean,
): Colours {
  const night = nightNow(settings, systemDark);
  const chosen =
    settings.theme === "custom"
      ? { background: settings.customBackground, text: settings.customText }
      : READER_THEMES[settings.theme];
  const dark = isDark(chosen.background);
  const { background, text } = night && !dark ? READER_THEMES.dark : chosen;
  return { background, text, dark: night || dark, night };
}

// --- on the page ---------------------------------------------------------------------------

/** The time shown under the page: "21:05", or "9:05" on a phone set to a 12-hour clock. */
export function clockText(hours: number, minutes: number, uses24hour: boolean): string {
  const h = uses24hour ? String(hours).padStart(2, "0") : String(hours % 12 === 0 ? 12 : hours % 12);
  return `${h}:${String(minutes).padStart(2, "0")}`;
}

/** How long the screen stays on after a touch: 0 as the system decides, Infinity always. */
export function awakeMs(awake: Awake): number {
  return awake === "system" ? 0 : awake === "always" ? Infinity : awake * 60_000;
}

/**
 * Whether auto page turn runs now: switched on, and the reader is just being read: the
 * player is not playing this book, no menu or sheet is up, the app is in front and the page
 * is laid out.
 */
export function autoTurning(s: {
  autoTurn: boolean;
  playing: boolean;
  menu: boolean;
  sheet: boolean;
  active: boolean;
  ready: boolean;
}): boolean {
  return s.autoTurn && !s.playing && !s.menu && !s.sheet && s.active && s.ready;
}

/**
 * How long auto page turn keeps the screen on after a page change, whatever the screen
 * setting: the system's timeout counts only touches, so a page turned by itself would not
 * hold it off. A little longer than the wait for the next turn, so the screen stays on
 * from turn to turn; once the turns stop (the end of the book) it lets go.
 */
export function autoAwakeMs(autoSeconds: number): number {
  return autoSeconds * 1000 + 10_000;
}

/**
 * Whether the volume keys turn pages now: the setting is on, the reader is in front, nothing
 * plays (the keys then set the volume of the voice), and no menu or sheet is up (a long
 * press's menu and the listen panel included). Otherwise the keys set the volume. Not while
 * the text is being laid out, though: that happens at every turn into another part, and a
 * press then must not set the volume; it does nothing instead.
 */
export function volumeKeysTurn(s: {
  volumeKeys: boolean;
  playing: boolean;
  open: boolean; // the menu, a sheet, a long press's menu or the listen panel
  active: boolean;
}): boolean {
  return s.volumeKeys && !s.playing && !s.open && s.active;
}

/**
 * Whether the reader still waits for its font and the Traditional characters, showing a
 * blank page of its colour: only before the book is first shown, and only until the wait
 * has lasted too long. A font or the converter chosen once the book is shown is waited for
 * by the text on screen, laid out again when it is ready with the line at the top staying
 * there; the reader is never taken down for it (its place, sheet and menu would be lost).
 */
export function waitsForFace(s: { shown: boolean; preparing: boolean; gaveUp: boolean }): boolean {
  return !s.shown && s.preparing && !s.gaveUp;
}

/** A volume key as a page turn: down is the next page, up the previous one. */
export function volumeStep(key: string): 1 | -1 | null {
  return key === "down" ? 1 : key === "up" ? -1 : null;
}

/** The battery level under the page, "85%"; "" when the level is not known (-1, or not a number). */
export function batteryText(level: number): string {
  if (typeof level !== "number" || !Number.isFinite(level) || level < 0) return "";
  return `${Math.round(Math.min(1, level) * 100)}%`;
}

/** Where a brightness sits on its slider, 0 to 1 (null, the system's: the slider's middle). */
export function brightnessFraction(brightness: number | null): number {
  if (brightness === null || !Number.isFinite(brightness)) return 0.5;
  return Math.min(1, Math.max(0, (brightness - BRIGHTNESS_MIN) / (1 - BRIGHTNESS_MIN)));
}

/** The brightness at a place on its slider, in range, in steps of 0.01. */
export function brightnessAt(fraction: number): number {
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  return Math.round((BRIGHTNESS_MIN + f * (1 - BRIGHTNESS_MIN)) * 100) / 100;
}

/**
 * Whether a new size of the page box is the keyboard of a field in a sheet (search, a typed
 * colour), to be ignored: the window is only shorter for a while, and laying the text out
 * for it would move the place read. Only while a sheet is up, the width the same, and
 * nothing around the page changed (`frame`: title, page row, status bar), since those
 * change the box for good.
 */
export function keyboardShrink(
  box: { width: number; height: number; frame: string } | null,
  next: { width: number; height: number; frame: string },
  sheetUp: boolean,
): boolean {
  return (
    box !== null && sheetUp && next.width === box.width && next.height < box.height && next.frame === box.frame
  );
}

/**
 * The colour to take from the hex field when it goes away with its typing not ended (the
 * sheet closed, another tab): what was typed, if it is a colour and not the one set already.
 */
export function colourLeft(typed: string, current: string): string | null {
  const hex = hexColour(typed);
  return hex && hex !== current ? hex : null;
}


/**
 * The line height for a text size: the spacing's multiple of it, as a whole number of
 * device pixels (`pixelRatio`: pixels per layout unit). A platform that draws lines in
 * whole pixels then has nothing to round, and a paragraph of n lines measures n times this.
 */
export function lineHeightFor(size: number, spacing: LineSpacing, pixelRatio = 1): number {
  const ratio = pixelRatio > 0 ? pixelRatio : 1;
  return Math.round(size * LINE_SPACINGS[spacing] * ratio) / ratio;
}

/**
 * The line height to put in a text's style so that its lines come out `lineHeight` tall
 * (a value from lineHeightFor()). Android turns the style's number into pixels as a
 * 32-bit float and rounds that up: a whole number of pixels can arrive a hair above
 * itself and become one pixel more on every line. Asked for a hundredth of a pixel less,
 * it can only be rounded up to the number meant.
 */
export function lineHeightStyle(lineHeight: number, pixelRatio = 1): number {
  const ratio = pixelRatio > 0 ? pixelRatio : 1;
  return lineHeight - 0.01 / ratio;
}

// --- the book's text as numbers ------------------------------------------------------------

export type ChapterIndex = {
  index: number; // the chapter's `index`, which is what a place names it by
  heading: boolean; // paragraph 0 is the heading line
  start: number; // characters in the chapters before it
  /** Characters before each paragraph, and as one more entry the chapter's length. */
  before: number[];
};

/** Lengths of everything in a book, built once from its text. */
export type BookIndex = {
  chapters: ChapterIndex[]; // in the order of the text
  total: number; // characters in the book
  position: Map<number, number>; // chapter `index` -> where it is in `chapters`
};

export function bookIndex(text: Pick<BookText, "chapters">): BookIndex {
  const chapters: ChapterIndex[] = [];
  const position = new Map<number, number>();
  let total = 0;
  for (const chapter of text.chapters) {
    const before = [0];
    let chars = 0;
    for (const paragraph of chapter.paragraphs) {
      chars += typeof paragraph === "string" ? paragraph.length : 0;
      before.push(chars);
    }
    if (!position.has(chapter.index)) position.set(chapter.index, chapters.length);
    chapters.push({ index: chapter.index, heading: chapter.heading === true, start: total, before });
    total += chars;
  }
  return { chapters, total, position };
}

const paragraphsIn = (c: ChapterIndex) => c.before.length - 1;
const lengthIn = (c: ChapterIndex, paragraph: number) => c.before[paragraph + 1] - c.before[paragraph];

function chapterOf(index: BookIndex, chapter: number): ChapterIndex | null {
  const at = index.position.get(chapter);
  return at === undefined ? null : index.chapters[at];
}

/** Where a chapter is in the text's `chapters` (and in the index's); -1 if the book has none such. */
export function chapterPosition(index: BookIndex, chapter: number): number {
  return index.position.get(chapter) ?? -1;
}

export function paragraphCount(index: BookIndex, chapter: number): number {
  const c = chapterOf(index, chapter);
  return c ? paragraphsIn(c) : 0;
}

/** Characters in a paragraph; 0 if the text has no such paragraph. */
export function paragraphLength(index: BookIndex, chapter: number, paragraph: number): number {
  const c = chapterOf(index, chapter);
  return c && Number.isInteger(paragraph) && paragraph >= 0 && paragraph < paragraphsIn(c) ? lengthIn(c, paragraph) : 0;
}

/** The last i in [0, n) for which `ok` holds, when it holds up to some i and not after; -1 if for none. */
function lastWhere(n: number, ok: (i: number) => boolean): number {
  let lo = 0;
  let hi = n - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ok(mid)) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

// --- the place -------------------------------------------------------------------------------

/**
 * A place in the text: the chapter's `index`, the paragraph's number in that chapter, and
 * about how many characters into the paragraph (a string index; 0 when unknown).
 */
export type ReaderPlace = { chapter: number; paragraph: number; offset: number };

const whole = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

/** The start of the book. */
export function firstPlace(index: BookIndex): ReaderPlace {
  return { chapter: index.chapters[0]?.index ?? 0, paragraph: 0, offset: 0 };
}

/**
 * A place pulled into the text: a chapter the book does not have becomes the first one, a
 * paragraph past the end the last one, an offset past the end the paragraph's end.
 */
export function clampPlace(index: BookIndex, place: ReaderPlace): ReaderPlace {
  const c = chapterOf(index, place.chapter) ?? index.chapters[0];
  if (!c) return firstPlace(index);
  const paragraph = Math.min(whole(place.paragraph), Math.max(0, paragraphsIn(c) - 1));
  const offset = paragraph < paragraphsIn(c) ? Math.min(whole(place.offset), lengthIn(c, paragraph)) : 0;
  return { chapter: c.index, paragraph, offset };
}

/** Where the reader opens: at the book's position, or without one at the start of the book. */
export function placeOf(
  index: BookIndex,
  position: Pick<Position, "chapter" | "paragraph" | "offset"> | null | undefined,
): ReaderPlace {
  if (!position) return firstPlace(index);
  return clampPlace(index, { chapter: position.chapter, paragraph: position.paragraph, offset: position.offset });
}

export function samePlace(a: ReaderPlace, b: ReaderPlace): boolean {
  return a.chapter === b.chapter && a.paragraph === b.paragraph && a.offset === b.offset;
}

/** A place as setPosition() takes it: set by reading, so without a time in the audio. */
export function asPosition(place: ReaderPlace): Place {
  return { chapter: place.chapter, paragraph: place.paragraph, offset: place.offset, seconds: null };
}

/** A scroll counts as a move once it has rested this long. */
export const SCROLL_REST_MS = 400;
/** A move or a bookmark goes to the laptop this long after the last one. */
export const SYNC_DELAY_MS = 2000;

/**
 * Whether a place the user moved to becomes the book's reading place. Ask only after a
 * move by the user (a page turn, a scroll come to rest, a jump), never after laying out
 * the text, opening the reader, a settings change or a resize.
 * A place stored while the reader followed the voice holds the second the audio was at;
 * it stays while the reader stays in its paragraph.
 * `following`: the reader follows the voice now; the player stores the place then (both
 * places, see player.ts).
 */
export function shouldStore(
  stored: Pick<Position, "chapter" | "paragraph" | "offset" | "seconds"> | null | undefined,
  place: ReaderPlace,
  following: boolean,
): boolean {
  if (following) return false;
  if (!stored) return true;
  if (stored.chapter !== place.chapter || stored.paragraph !== place.paragraph) return true;
  return stored.seconds === null && stored.offset !== place.offset;
}

type Held = Pick<Position, "chapter" | "paragraph" | "offset"> | null | undefined;

/**
 * Whether the book's reading place is at another place than when the reader opened with it.
 * Asked once the laptop has answered after opening: it had a newer one (another device,
 * the web UI), and the reader goes there if the user has not moved yet.
 */
export function movedElsewhere(opened: Held, latest: Held): boolean {
  if (!latest) return false;
  if (!opened) return true;
  return latest.chapter !== opened.chapter || latest.paragraph !== opened.paragraph || latest.offset !== opened.offset;
}

/**
 * Whether a move the user made before the laptop answered on opening is stored. It was made
 * from the place this phone had (`opened`); `newer`: the laptop had another, newer place.
 * Stored with a fresh time, a small move (a scroll, a page turn still in the paragraph the
 * reader opened at) would go over that newer place: it is dropped, and the reader goes
 * there. A move out of that paragraph is the user's own and stands.
 */
export function earlyMoveStands(opened: ReaderPlace, early: ReaderPlace, newer: boolean): boolean {
  return !newer || early.chapter !== opened.chapter || early.paragraph !== opened.paragraph;
}

// --- progress through the book -----------------------------------------------------------------

/** Characters of the book before a place. */
export function charsBefore(index: BookIndex, place: ReaderPlace): number {
  const at = clampPlace(index, place);
  const c = chapterOf(index, at.chapter);
  return c ? c.start + c.before[at.paragraph] + at.offset : 0;
}

/** How far through the book a place is, 0 to 1. */
export function fractionAt(index: BookIndex, place: ReaderPlace): number {
  return index.total > 0 ? charsBefore(index, place) / index.total : 0;
}

/**
 * The place a fraction of the way through the book (the slider): the paragraph that
 * holds that character, with what is left over as the offset.
 */
export function placeAtFraction(index: BookIndex, fraction: number): ReaderPlace {
  const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
  // The sum is exact in whole characters; the product may fall a hair short of one.
  const target = Math.min(index.total, Math.floor(f * index.total + 1e-6));
  let at = lastWhere(index.chapters.length, (i) => index.chapters[i].start <= target);
  // Only at the very end can this be a chapter without text: the end of the one before.
  while (at > 0 && paragraphsIn(index.chapters[at]) === 0) at--;
  const c = index.chapters[at];
  if (!c || paragraphsIn(c) === 0) return firstPlace(index);
  const rest = target - c.start;
  const paragraph = lastWhere(paragraphsIn(c), (p) => c.before[p] <= rest);
  return { chapter: c.index, paragraph, offset: Math.min(rest - c.before[paragraph], lengthIn(c, paragraph)) };
}

/** A fraction as the percent shown: one decimal, never above 100. */
export function percentText(fraction: number): string {
  return Math.min(100, Math.max(0, (Number.isFinite(fraction) ? fraction : 0) * 100)).toFixed(1);
}

/** A chapter's number among the book's chapters, from 1, and how many there are. */
export function chapterNumber(index: BookIndex, chapter: number): { n: number; total: number } {
  const total = index.chapters.length;
  return { n: total > 0 ? Math.max(0, chapterPosition(index, chapter)) + 1 : 0, total };
}

/** What the progress line says about a place: the values of the `readProgress` string. */
export function progressOf(
  index: BookIndex,
  place: ReaderPlace,
): { fraction: number; percent: string; n: number; total: number } {
  const at = clampPlace(index, place);
  const fraction = fractionAt(index, at);
  return { fraction, percent: percentText(fraction), ...chapterNumber(index, at.chapter) };
}

// --- search ------------------------------------------------------------------------------------

export const SEARCH_LIMIT = 200;
const SNIPPET_BEFORE = 12;
const SNIPPET_AFTER = 24;

/** One occurrence: where it is (a place), and the text around it to show. */
export type SearchHit = ReaderPlace & { before: string; match: string; after: string };

export type SearchResult = {
  hits: SearchHit[];
  more: boolean; // there are occurrences beyond the ones listed
};

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Every occurrence of the query in the book, in reading order, up to `limit`. Case is
 * ignored where lowering it keeps the paragraph's length (so the places found in the
 * lowered text are places in the text); other paragraphs are compared as they are.
 */
export function searchBook(text: Pick<BookText, "chapters">, query: string, limit = SEARCH_LIMIT): SearchResult {
  const hits: SearchHit[] = [];
  const asTyped = String(query ?? "").trim();
  if (!asTyped) return { hits, more: false };
  const lowered = asTyped.toLowerCase();
  for (const chapter of text.chapters) {
    for (let p = 0; p < chapter.paragraphs.length; p++) {
      const paragraph = chapter.paragraphs[p];
      if (typeof paragraph !== "string") continue;
      const low = paragraph.toLowerCase();
      const folded = low.length === paragraph.length;
      const hay = folded ? low : paragraph;
      const needle = folded ? lowered : asTyped;
      // After an occurrence the search goes on behind its end: they never overlap.
      for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
        if (hits.length >= limit) return { hits, more: true };
        const end = i + needle.length;
        // The snippet never starts or ends inside a character made of two code units.
        let from = Math.max(0, i - SNIPPET_BEFORE);
        if (from > 0 && from < i && isLowSurrogate(paragraph.charCodeAt(from))) from++;
        let to = Math.min(paragraph.length, end + SNIPPET_AFTER);
        if (to < paragraph.length && to > end && isHighSurrogate(paragraph.charCodeAt(to - 1))) to--;
        hits.push({
          chapter: chapter.index,
          paragraph: p,
          offset: i,
          before: paragraph.slice(from, i),
          match: paragraph.slice(i, end),
          after: paragraph.slice(end, to),
        });
      }
    }
  }
  return { hits, more: false };
}

// --- bookmarks ---------------------------------------------------------------------------------

/**
 * A bookmark as the device keeps it: one per paragraph, (chapter, paragraph) names it.
 * A removed one stays, as `deleted`, until the laptop has taken the removal; `synced`
 * is false until the laptop has seen the entry as it is.
 */
export type Bookmark = ServerBookmark & { deleted: boolean; synced: boolean };

/** The paragraphs on screen, first to last, both included. */
export type ParagraphRange = { chapter: number; first: number; last: number };

/** A paragraph of a chapter: what a bookmark marks. A place (ReaderPlace) is one too. */
export type ParagraphRef = { chapter: number; paragraph: number };

export const BOOKMARK_BATCH = 100; // entries per request (MAX_BOOKMARK_CHANGES in app.py)
export const BOOKMARK_EXCERPT = 40; // characters of the paragraph shown in the list

const MAX_TIME = Number.MAX_SAFE_INTEGER;
const count = (v: unknown, max: number): v is number =>
  Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;

const keyOf = (b: ParagraphRef) => `${b.chapter}:${b.paragraph}`;
const sameSpot = (spot: ParagraphRef) => (b: ParagraphRef) =>
  b.chapter === spot.chapter && b.paragraph === spot.paragraph;
const inOrder = <T extends ParagraphRef>(list: T[]): T[] =>
  list.sort((a, b) => a.chapter - b.chapter || a.paragraph - b.paragraph);

// The limits the laptop checks (BookmarkIn in app.py): an entry outside them would be
// refused there, together with every other entry of its request.
function validMark(data: any): ServerBookmark | null {
  if (!data || typeof data !== "object") return null;
  if (!count(data.chapter, 999_999) || !count(data.paragraph, 1e6)) return null;
  if (!count(data.created, MAX_TIME) || !count(data.updated, MAX_TIME)) return null;
  return { chapter: data.chapter, paragraph: data.paragraph, created: data.created, updated: data.updated };
}

/** The newest entry per paragraph, in order. */
function onePerParagraph<T extends ServerBookmark>(entries: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const entry of entries) {
    const held = byKey.get(keyOf(entry));
    if (!held || entry.updated > held.updated) byKey.set(keyOf(entry), entry);
  }
  return inOrder([...byKey.values()]);
}

/** The device's list from what was stored: entries that are not bookmarks are left out. */
export function validBookmarks(data: unknown): Bookmark[] {
  if (!Array.isArray(data)) return [];
  const entries: Bookmark[] = [];
  for (const item of data) {
    const mark = validMark(item);
    if (mark && typeof item.deleted === "boolean")
      entries.push({ ...mark, deleted: item.deleted, synced: item.synced === true });
  }
  return onePerParagraph(entries);
}

/**
 * The laptop's answer `{bookmarks: [...]}` as the list of bookmarks that are set, or null
 * when it is not such an answer. One bad entry makes the whole answer bad: an entry
 * silently left out would count as "the laptop does not have it" and be dropped here.
 */
export function validServerBookmarks(data: unknown): ServerBookmark[] | null {
  const list = data && typeof data === "object" ? (data as { bookmarks?: unknown }).bookmarks : null;
  if (!Array.isArray(list)) return null;
  const entries: ServerBookmark[] = [];
  for (const item of list) {
    const mark = validMark(item);
    if (!mark) return null;
    if (item.deleted !== true) entries.push(mark);
  }
  return onePerParagraph(entries);
}

/** A change made now: always later than the entry it replaces, as moved() is for positions. */
function stamp(now: number, previous: Bookmark | undefined): { time: number; updated: number } {
  const time = Math.min(MAX_TIME, whole(now));
  return { time, updated: Math.min(MAX_TIME, Math.max(time, (previous?.updated ?? -1) + 1)) };
}

/**
 * The list with a bookmark set at a paragraph. One that is set already stays as it is
 * (the same list comes back); one that was removed is set anew, with a new date.
 */
export function bookmarkSet(list: Bookmark[], spot: ParagraphRef, now: number): Bookmark[] {
  if (!count(spot.chapter, 999_999) || !count(spot.paragraph, 1e6)) return list;
  const previous = list.find(sameSpot(spot));
  if (previous && !previous.deleted) return list;
  const { time, updated } = stamp(now, previous);
  const entry: Bookmark = {
    chapter: spot.chapter,
    paragraph: spot.paragraph,
    created: time,
    updated,
    deleted: false,
    synced: false,
  };
  return inOrder([...list.filter((b) => b !== previous), entry]);
}

/** The list with the bookmark at a paragraph removed; the same list if none is set there. */
export function bookmarkRemoved(list: Bookmark[], spot: ParagraphRef, now: number): Bookmark[] {
  const previous = list.find(sameSpot(spot));
  if (!previous || previous.deleted) return list;
  const entry: Bookmark = { ...previous, updated: stamp(now, previous).updated, deleted: true, synced: false };
  return list.map((b) => (b === previous ? entry : b));
}

/** The bookmarks that are set on the paragraphs on screen. */
export function bookmarksIn(list: Bookmark[], view: ParagraphRange | null | undefined): Bookmark[] {
  if (!view) return [];
  return list.filter(
    (b) => !b.deleted && b.chapter === view.chapter && b.paragraph >= view.first && b.paragraph <= view.last,
  );
}

/** Whether the bookmark control shows "set": a paragraph on screen has a bookmark. */
export function hasBookmarkIn(list: Bookmark[], view: ParagraphRange | null | undefined): boolean {
  return bookmarksIn(list, view).length > 0;
}

/**
 * The bookmark control pressed: with bookmarks on screen, every one of them is removed;
 * with none, one is set at the place.
 */
export function bookmarksToggled(
  list: Bookmark[],
  view: ParagraphRange | null | undefined,
  place: ParagraphRef,
  now: number,
): Bookmark[] {
  const shown = bookmarksIn(list, view);
  if (shown.length === 0) return bookmarkSet(list, place, now);
  return shown.reduce((next, b) => bookmarkRemoved(next, b, now), list);
}

/** The bookmarks to list: set ones whose paragraph the text has, in reading order. */
export function visibleBookmarks(list: Bookmark[], index: BookIndex): Bookmark[] {
  return list
    .filter((b) => !b.deleted && b.paragraph < paragraphCount(index, b.chapter))
    .sort(
      (a, b) => chapterPosition(index, a.chapter) - chapterPosition(index, b.chapter) || a.paragraph - b.paragraph,
    );
}

/** The start of a paragraph, as a bookmark shows it. */
export function excerpt(paragraph: string, max = BOOKMARK_EXCERPT): string {
  const text = String(paragraph ?? "");
  const cut = text.slice(0, max);
  // Not half of a character made of two code units.
  return cut.length < text.length && isHighSurrogate(cut.charCodeAt(cut.length - 1)) ? cut.slice(0, -1) : cut;
}

/**
 * What the next request carries: the entries the laptop has not seen, at most
 * BOOKMARK_BATCH (the rest go in the next round). Empty: there is nothing to send, and
 * the exchange is a plain GET.
 */
export function bookmarksToSend(list: Bookmark[]): BookmarkChange[] {
  return list
    .filter((b) => !b.synced)
    .slice(0, BOOKMARK_BATCH)
    .map(({ chapter, paragraph, created, updated, deleted }) => ({ chapter, paragraph, created, updated, deleted }));
}

const sameBookmarks = (a: Bookmark[], b: Bookmark[]) =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i];
    return (
      x.chapter === y.chapter &&
      x.paragraph === y.paragraph &&
      x.created === y.created &&
      x.updated === y.updated &&
      x.deleted === y.deleted &&
      x.synced === y.synced
    );
  });

/**
 * The device's list after an exchange with the laptop. `sent` is what the request carried
 * (nothing for a GET), `current` the list now, `server` the laptop's answer: the
 * bookmarks that are set there, after it took the request in.
 * The answer becomes the list, except for what the laptop has not seen: an entry changed
 * while the request was under way, and an entry that did not fit into this request.
 * A sent entry missing from the answer is gone: a removal has been taken, a bookmark in a
 * chapter the book does not have was ignored. Nothing changed: `current` itself comes back.
 */
export function bookmarksAfterExchange(
  sent: BookmarkChange[],
  current: Bookmark[],
  server: ServerBookmark[],
): Bookmark[] {
  const sentAt = new Map(sent.map((s) => [keyOf(s), s.updated]));
  const next = new Map<string, Bookmark>();
  for (const s of server)
    next.set(keyOf(s), {
      chapter: s.chapter,
      paragraph: s.paragraph,
      created: s.created,
      updated: s.updated,
      deleted: false,
      synced: true,
    });
  for (const entry of current) {
    if (entry.synced) continue; // the laptop gave it, and now says what became of it
    if (sentAt.get(keyOf(entry)) === entry.updated) continue; // the laptop has dealt with it
    next.set(keyOf(entry), entry);
  }
  const list = inOrder([...next.values()]);
  return sameBookmarks(list, current) ? current : list;
}

// --- parts of a chapter ------------------------------------------------------------------------

/** The most paragraphs laid out at once: a longer chapter is shown part by part. */
export const PART_PARAGRAPHS = 400;

/** A stretch of a chapter shown as one column: its paragraphs `from` up to, not including, `to`. */
export type Part = {
  chapter: number; // the chapter's `index`
  part: number; // which part of the chapter, from 0
  parts: number; // how many parts the chapter has
  from: number;
  to: number;
};

// Parts of about equal size, so that the last one is never a stray paragraph or two.
function partsOf(c: ChapterIndex): { parts: number; size: number } {
  const parts = Math.max(1, Math.ceil(paragraphsIn(c) / PART_PARAGRAPHS));
  return { parts, size: Math.ceil(paragraphsIn(c) / parts) };
}

function makePart(c: ChapterIndex, part: number): Part {
  const { parts, size } = partsOf(c);
  const k = Math.min(Math.max(0, part), parts - 1);
  return { chapter: c.index, part: k, parts, from: k * size, to: Math.min(paragraphsIn(c), (k + 1) * size) };
}

/** The part that holds a place (pulled into the text first). */
export function partOf(index: BookIndex, place: ReaderPlace): Part {
  const where = clampPlace(index, place);
  const c = chapterOf(index, where.chapter);
  if (!c) return { chapter: where.chapter, part: 0, parts: 1, from: 0, to: 0 }; // a book without chapters
  const { size } = partsOf(c);
  return makePart(c, size > 0 ? Math.floor(where.paragraph / size) : 0);
}

/** The part that follows: the chapter's next one, then the next chapter's first. Null at the end of the book. */
export function partAfter(index: BookIndex, part: Part): Part | null {
  const pos = chapterPosition(index, part.chapter);
  if (pos < 0) return null;
  if (part.part + 1 < partsOf(index.chapters[pos]).parts) return makePart(index.chapters[pos], part.part + 1);
  const next = index.chapters[pos + 1];
  return next ? makePart(next, 0) : null;
}

/** The part before: the chapter's previous one, then the previous chapter's last. Null at the start of the book. */
export function partBefore(index: BookIndex, part: Part): Part | null {
  const pos = chapterPosition(index, part.chapter);
  if (pos < 0) return null;
  if (part.part > 0) return makePart(index.chapters[pos], part.part - 1);
  const previous = index.chapters[pos - 1];
  return previous ? makePart(previous, Number.MAX_SAFE_INTEGER) : null;
}

export function samePart(a: Part, b: Part): boolean {
  return a.chapter === b.chapter && a.part === b.part && a.from === b.from && a.to === b.to;
}

/** Where a part begins. */
export function partStart(part: Part): ReaderPlace {
  return { chapter: part.chapter, paragraph: part.from, offset: 0 };
}

/** The very end of a part: a place on its last line, and so on its last page. */
export function partEnd(index: BookIndex, part: Part): ReaderPlace {
  const paragraph = Math.max(part.from, part.to - 1);
  return { chapter: part.chapter, paragraph, offset: paragraphLength(index, part.chapter, paragraph) };
}

// --- the text column: lines, pages, scroll offsets -----------------------------------------------

/**
 * A paragraph as laid out: its top and height in the column (from onLayout), and the
 * height one line of it has (its style's lineHeight, when the platform keeps to that).
 */
export type Measure = { y: number; height: number; lineHeight: number };

/** One line of text in the column. */
export type Line = {
  paragraph: number; // the paragraph's number in its chapter
  line: number; // which line of the paragraph, from 0
  of: number; // how many lines the paragraph has
  top: number;
  bottom: number;
};

/** A part of a chapter as laid out. Made by layoutOf(); everything below reads it. */
export type Layout = {
  chapter: number;
  from: number; // the first paragraph laid out
  lengths: number[]; // characters of each paragraph laid out
  lines: Line[]; // top to bottom
  first: number[]; // for each paragraph laid out, where its first line is in `lines`
};

/** A screenful in pages mode: the column is moved up by `top` and shown `height` tall. */
export type Page = {
  top: number;
  height: number; // from the first line's top to the last line's bottom
  paragraph: number; // of the first line
  line: number; // which line of that paragraph the first line is
  firstLine: number; // in the layout's `lines`
  lastLine: number; // the same; firstLine - 1 for the one page of an empty part
};

// Layout numbers arrive with noise (67.99 for two lines of 34) and rounded to device
// pixels; less than this is no difference.
const SLACK = 0.5;

/**
 * Every line of the measured paragraphs: a paragraph has max(1, round(height / lineHeight))
 * lines, line k at y + k * lineHeight. `from`: the number of the first paragraph.
 * When the height is not that many line heights (the platform drew the lines a little
 * taller or shorter than the style asked), the lines share the measured height evenly,
 * so that they stay where the text is.
 */
export function linesOf(measures: Measure[], from = 0): Line[] {
  const lines: Line[] = [];
  measures.forEach((m, i) => {
    const height = Math.max(0, m.height);
    const nominal = m.lineHeight > 0 ? m.lineHeight : 0;
    const of = nominal > 0 ? Math.max(1, Math.round(height / nominal)) : 1;
    const step = nominal > 0 && Math.abs(height - of * nominal) <= SLACK ? nominal : height / of;
    for (let k = 0; k < of; k++)
      lines.push({ paragraph: from + i, line: k, of, top: m.y + k * step, bottom: m.y + (k + 1) * step });
  });
  return lines;
}

const isMeasure = (m: Measure | null | undefined): m is Measure =>
  Boolean(m) && Number.isFinite(m!.y) && Number.isFinite(m!.height) && Number.isFinite(m!.lineHeight);

/**
 * The layout of a part from the measures of its paragraphs (one per paragraph, in
 * order), or null while a measure is still missing.
 */
export function layoutOf(index: BookIndex, part: Part, measures: (Measure | null | undefined)[]): Layout | null {
  const c = chapterOf(index, part.chapter);
  const n = part.to - part.from;
  if (!c || n < 0 || part.to > paragraphsIn(c) || measures.length !== n) return null;
  for (let i = 0; i < n; i++) if (!isMeasure(measures[i])) return null; // a hole is missing too
  const lines = linesOf(measures as Measure[], part.from);
  const first: number[] = [];
  lines.forEach((l, i) => {
    if (l.line === 0) first.push(i);
  });
  const lengths = Array.from({ length: n }, (_, i) => lengthIn(c, part.from + i));
  return { chapter: part.chapter, from: part.from, lengths, lines, first };
}

/**
 * The pages of a layout for a page height. A page starts at a line's top and takes the
 * lines that follow while their bottom stays within the height, so it never cuts through
 * a line; a line taller than the page is a page by itself. There is always one page.
 */
export function pagesOf(layout: Layout, pageHeight: number): Page[] {
  const { lines } = layout;
  if (lines.length === 0)
    return [{ top: 0, height: 0, paragraph: layout.from, line: 0, firstLine: 0, lastLine: -1 }];
  const room = (pageHeight > 0 ? pageHeight : 0) + SLACK;
  const pages: Page[] = [];
  for (let i = 0; i < lines.length; ) {
    const top = lines[i].top;
    let j = i;
    while (j + 1 < lines.length && lines[j + 1].bottom - top <= room) j++;
    pages.push({
      top,
      height: lines[j].bottom - top,
      paragraph: lines[i].paragraph,
      line: lines[i].line,
      firstLine: i,
      lastLine: j,
    });
    i = j + 1;
  }
  return pages;
}

/**
 * The line that holds a place, as its number in the layout's `lines` (-1: no lines). The
 * offset is to the paragraph's length as the height above that line is to the
 * paragraph's height. A paragraph before the layout gives the first line, one after it
 * the last.
 */
export function lineOf(layout: Layout, place: Pick<ReaderPlace, "paragraph" | "offset">): number {
  const n = layout.lengths.length;
  if (layout.lines.length === 0) return -1;
  const p = whole(place.paragraph) - layout.from;
  if (p < 0) return 0;
  if (p >= n) return layout.lines.length - 1;
  const length = layout.lengths[p];
  const of = layout.lines[layout.first[p]].of;
  const offset = Math.min(whole(place.offset), length);
  // Half a character further in, so that the offset placeOfLine() rounded for a line
  // leads back to that line and not to the one before it.
  const k = length > 0 ? Math.min(of - 1, Math.floor(((2 * offset + 1) * of) / (2 * length))) : 0;
  return layout.first[p] + k;
}

/** The place of a line: its paragraph, and as offset the share of the paragraph above it. */
export function placeOfLine(layout: Layout, line: number): ReaderPlace {
  const l = layout.lines[line];
  if (!l) return { chapter: layout.chapter, paragraph: layout.from, offset: 0 };
  const length = layout.lengths[l.paragraph - layout.from];
  return { chapter: layout.chapter, paragraph: l.paragraph, offset: Math.round((length * l.line) / l.of) };
}

/** The number of the page that shows a place. */
export function pageOf(layout: Layout, pages: Page[], place: Pick<ReaderPlace, "paragraph" | "offset">): number {
  const line = lineOf(layout, place);
  return Math.max(0, lastWhere(pages.length, (i) => pages[i].firstLine <= line));
}

/** The place of a page: its first line. */
export function placeOfPage(layout: Layout, page: Page): ReaderPlace {
  return placeOfLine(layout, page.lastLine < page.firstLine ? -1 : page.firstLine);
}

/** The first line that is not above `top`: cut by it, or below it. */
function lineAt(layout: Layout, top: number): number {
  return lastWhere(layout.lines.length, (i) => layout.lines[i].bottom <= top + SLACK) + 1;
}

/**
 * The place at a scroll offset (measured from the top of the column): the first line at
 * the top. For a paragraph that began above the top, the offset is the share of its
 * height that is above.
 */
export function placeAtScroll(layout: Layout, top: number): ReaderPlace {
  const { lines } = layout;
  const i = lineAt(layout, top);
  if (i >= lines.length) {
    // Scrolled past the text: its end.
    const last = layout.lengths.length - 1;
    return last < 0
      ? placeOfLine(layout, -1)
      : { chapter: layout.chapter, paragraph: layout.from + last, offset: layout.lengths[last] };
  }
  const line = lines[i];
  if (line.top >= top - SLACK) return placeOfLine(layout, i); // the line starts at the top
  const p = line.paragraph - layout.from;
  const head = lines[layout.first[p]];
  const height = lines[layout.first[p] + line.of - 1].bottom - head.top;
  const above = Math.min(1, Math.max(0, (top - head.top) / height));
  return { chapter: layout.chapter, paragraph: line.paragraph, offset: Math.round(layout.lengths[p] * above) };
}

/** The scroll offset (from the top of the column) that puts the line of a place at the top. */
export function scrollTopOf(layout: Layout, place: Pick<ReaderPlace, "paragraph" | "offset">): number {
  return layout.lines[lineOf(layout, place)]?.top ?? 0;
}

/**
 * The offset to ask a scroll view for so that it ends up at `top` (a line's top: a whole
 * number of pixels). Android turns the number into pixels as a 32-bit float and, for an
 * offset given as a prop, cuts the fraction off: a whole number can arrive a hair below
 * itself and lose a pixel, which leaves a sliver of the line before at the top. Asked for
 * a quarter of a pixel more, it is cut (or rounded) to the pixel meant.
 */
export function scrollOffsetFor(top: number, pixelRatio = 1): number {
  const ratio = pixelRatio > 0 ? pixelRatio : 1;
  return Math.max(0, top) + 0.25 / ratio;
}

/** The paragraphs a page shows (for the bookmark control); null for an empty page. */
export function paragraphsOnPage(layout: Layout, page: Page): ParagraphRange | null {
  const first = layout.lines[page.firstLine];
  const last = layout.lines[page.lastLine];
  return first && last ? { chapter: layout.chapter, first: first.paragraph, last: last.paragraph } : null;
}

/**
 * The paragraphs in a scrolled view, from the line at the top to the bottom of the
 * viewport; null when no line is in view. `top` is measured from the top of the column.
 */
export function paragraphsInView(layout: Layout, top: number, viewHeight: number): ParagraphRange | null {
  const first = lineAt(layout, top);
  const last = lastWhere(layout.lines.length, (i) => layout.lines[i].top < top + viewHeight - SLACK);
  if (first > last) return null;
  return { chapter: layout.chapter, first: layout.lines[first].paragraph, last: layout.lines[last].paragraph };
}

// --- turning pages -------------------------------------------------------------------------------

/**
 * What a tap does in pages mode. "thirds": the left third goes back, the right third
 * forward, the middle is the menu. "anywhere": every tap goes forward (going back is a
 * swipe; the menu has its own handle under the page).
 */
export function tapZone(x: number, width: number, mode: TapMode = "thirds"): "back" | "menu" | "forward" {
  if (mode === "anywhere") return "forward";
  if (!(width > 0)) return "menu";
  return x < width / 3 ? "back" : x >= (width * 2) / 3 ? "forward" : "menu";
}

export type Turn =
  | { to: "page"; page: number } // another page of the part on screen
  // Another part: forward at its first page, back at its last (see partEnd()).
  | { to: "part"; part: Part; at: "start" | "end" }
  | { to: "edge" }; // the book begins or ends here

/**
 * Where a page turn leads (step 1: forward, -1: back). Past the last page of a part
 * comes the next part's first page, which after the chapter's last part is the next
 * chapter's; before the first page comes the previous part's last page.
 */
export function turnPage(index: BookIndex, part: Part, pageCount: number, page: number, step: 1 | -1): Turn {
  const next = page + step;
  if (next >= 0 && next < pageCount) return { to: "page", page: next };
  const other = step > 0 ? partAfter(index, part) : partBefore(index, part);
  return other ? { to: "part", part: other, at: step > 0 ? "start" : "end" } : { to: "edge" };
}
