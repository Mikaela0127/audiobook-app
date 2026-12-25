// The design tokens, pure (tested in tokens.test.ts): colours for light and dark, the shape
// scale, sizes, and the characters' colours. Every colour, radius and shadow in the app comes
// from here; screens use them by role, through theme.tsx.

export type Palette = {
  background: string; // the page
  surface: string; // cards, sheets, the mini player
  text: string;
  muted: string; // secondary text, icons that are not chosen
  border: string; // hairlines
  control: string; // quiet buttons, tracks, tags
  accent: string; // fill of the one main action, and of progress
  onAccent: string; // text and icons on it
  accentInk: string; // the accent as text and thin lines
  accentSoft: string; // behind what is chosen
  selected: string; // the selection in a segmented control
  warn: string; // errors, and what deletes
  warnSoft: string; // behind a warning
  switchOff: string; // track of a switch that is off
  scrim: string; // over the page, behind a sheet
  sheetEdge: string; // edge of menus and sheets: a shadow does not show on a dark page
  shadow: string;
};

// The accent is the purple of the app's icon, tuned for each mode.
export const LIGHT: Palette = {
  background: "#f7f6fa",
  surface: "#ffffff",
  text: "#242229",
  muted: "#66616f",
  border: "#e5e2e9",
  control: "#ecebf0",
  accent: "#6a4cab",
  onAccent: "#ffffff",
  accentInk: "#553a92",
  accentSoft: "#ebe3ff",
  selected: "#ffffff",
  warn: "#9a3b3b",
  warnSoft: "#f8e4e2",
  switchOff: "#8d8896",
  scrim: "rgba(36, 34, 41, 0.32)",
  sheetEdge: "#e5e2e9",
  shadow: "#242229",
};

export const DARK: Palette = {
  background: "#15131c",
  surface: "#1e1b28",
  text: "#ece9f3",
  muted: "#a8a4b6",
  border: "#312d3d",
  control: "#282434",
  accent: "#b9a2ef",
  onAccent: "#1b1430",
  accentInk: "#cbb9f8",
  accentSoft: "#352b52",
  selected: "#443c5a",
  warn: "#f0a3a0",
  warnSoft: "#43262a",
  switchOff: "#7b768a",
  scrim: "rgba(0, 0, 0, 0.55)",
  sheetEdge: "#443f54",
  shadow: "#000000",
};

/** On a cover made from the title, whose colours (shelf.ts) are the same in both modes. */
export const COVER_INK = "#ffffff";
export const COVER_LINE = "rgba(255, 255, 255, 0.17)";
/** Behind the camera's picture, where nothing else shows. */
export const CAMERA_BACK = "#000000";

/** The shape scale of the house style: graded on purpose, never one radius for everything. */
export const radius = {
  surface: 16, // cards, dialogs, sheets
  panel: 14, // the mini player, menus, blocks inside a card
  control: 14, // track of a segmented control
  inner: 11, // its selection, buttons, fields
  inset: 10, // notices, rows that light up
  icon: 8, // covers and small images
  cell: 6, // small marks
  pill: 999, // tags, chips, bars
};

export const space = { page: 20, gap: 16 };

export const size = {
  h1: 28,
  title: 26, // a book's title on its page
  h2: 18,
  h3: 16,
  body: 15,
  control: 14, // buttons
  small: 13,
  meta: 12, // numbers and small labels
  tab: 11,
};

/** A control is at least this wide and high to the finger, whatever is drawn. */
export const TOUCH = 44;

export type Tint = { wash: string; ink: string };

// The characters' colours: ink on a wash of the same hue. None is the app's purple.
const CAST: { light: Tint; dark: Tint }[] = [
  { light: { wash: "#fadfe6", ink: "#8a2f4f" }, dark: { wash: "#552536", ink: "#f6b9ca" } }, // rose
  { light: { wash: "#d8e4f6", ink: "#274c80" }, dark: { wash: "#24406a", ink: "#bcd4f7" } }, // blue
  { light: { wash: "#e5efcd", ink: "#475f16" }, dark: { wash: "#384718", ink: "#cfe39d" } }, // lime
  { light: { wash: "#fbe3cc", ink: "#7f4611" }, dark: { wash: "#573718", ink: "#f6cd9f" } }, // orange
  { light: { wash: "#cfecf2", ink: "#14586a" }, dark: { wash: "#174653", ink: "#a5dfec" } }, // cyan
  { light: { wash: "#f3dcf1", ink: "#782d6e" }, dark: { wash: "#4d2648", ink: "#efb9e6" } }, // plum
  { light: { wash: "#fadad2", ink: "#8c321a" }, dark: { wash: "#5c2a1d", ink: "#f8bba9" } }, // red
  { light: { wash: "#d5ebe4", ink: "#1d5c4b" }, dark: { wash: "#1f4a3f", ink: "#a9e2d1" } }, // green
];
export const CAST_COLOURS = CAST;
export const NARRATOR_ID = "narrator";
export const NARRATOR: { light: Tint; dark: Tint } = {
  light: { wash: "#e8e5ee", ink: "#565062" },
  dark: { wash: "#383345", ink: "#cfc9dc" },
};

/** FNV-1a, the same number for the same text on every phone. */
export function hash(text: string): number {
  let h = 2166136261;
  for (const ch of text) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/**
 * A character's colour, by the id the cast, the voices and the lines all carry: the avatar,
 * the reader's wash and the player take it from here, so it is the same everywhere. The
 * narrator is neutral.
 */
export function castColour(id: string, dark: boolean): Tint {
  const tint = id === NARRATOR_ID ? NARRATOR : CAST[hash(id) % CAST.length];
  return dark ? tint.dark : tint.light;
}

/**
 * What an avatar shows: the first character of the name, capital in Latin; after a
 * familiar prefix (阿, 小, 老) the one that tells the characters apart.
 */
export function initialOf(name: string): string {
  const chars = Array.from(name.trim());
  if (chars.length === 0) return "?";
  const at = chars.length > 1 && "阿小老".includes(chars[0]) ? 1 : 0;
  return chars[at].toLocaleUpperCase();
}
