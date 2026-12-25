// The reader's own colours, pure (tested in tokens.test.ts): everything on its screen is drawn
// from its theme's two colours (reader.ts: a preset or the user's own) and the app's accent,
// and so are the marks of the voice in the text.
import { contrast } from "./reader.ts";
import { castColour, DARK, LIGHT, NARRATOR_ID } from "./tokens.ts";

export type Look = {
  dark: boolean;
  paper: string; // the page, and the bars over it
  surface: string; // sheets, and what floats: the paper, lifted a little
  ink: string;
  muted: string;
  faint: string;
  rule: string;
  control: string; // quiet buttons, tracks
  selected: string; // the selection of a segmented control
  accent: string; // the accent as text and thin lines
  fill: string; // the accent as an area: the play button, progress
  onFill: string;
  wash: string; // behind what is chosen, and behind a paragraph that search found
  knob: string; // a switch that is off
  warn: string;
  edge: string; // around what floats
  scrim: string; // over the page, behind a sheet
  shadow: string;
  face: string | undefined; // the font of the controls' words
};

const channels = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const join = (a: string, b: string, how: (a: number, b: number) => number) => {
  const other = channels(b);
  return "#" + channels(a).map((v, i) => Math.round(how(v, other[i])).toString(16).padStart(2, "0")).join("");
};

export function tone(hex: string, alpha: number): string {
  return `rgba(${channels(hex).join(", ")}, ${alpha})`;
}

/** `share` of colour b laid over colour a (both "#rrggbb"). */
export const mix = (a: string, b: string, share: number) => join(a, b, (x, y) => x + (y - x) * share);

/** The first of `grounds` that `text` is as readable on as on its own page (or 4.5:1); else the last. */
const under = (text: string, page: string, grounds: string[]) =>
  grounds.find((g) => contrast(text, g) >= Math.min(4.5, contrast(text, page))) ?? grounds[grounds.length - 1];

/**
 * A theme's colours. Sheets are lifted a little from the page, and a choice made from its
 * track, but only as far as the text stays readable: a page of the user's own may be a
 * middle tone with light text, which white would swallow.
 */
export function lookOf(
  { background, text, dark }: { background: string; text: string; dark: boolean },
  face?: string,
): Look {
  const tokens = dark ? DARK : LIGHT;
  const accent = tokens.accentInk;
  return {
    dark,
    paper: background,
    surface: under(text, background, (dark ? [0.05, 0] : [0.6, 0.4, 0.2, 0]).map((s) => mix(background, "#ffffff", s))),
    ink: text,
    muted: mix(background, text, 0.88), // small text stays readable on sepia and on black too
    faint: tone(text, 0.4),
    rule: tone(text, 0.16),
    control: tone(text, 0.08),
    selected: dark
      ? under(text, background, [0.26, 0.18, 0.1].map((s) => mix(background, text, s)))
      : under(text, background, ["#ffffff", mix(background, "#000000", 0.25)]),
    accent,
    fill: tokens.accent,
    onFill: tokens.onAccent,
    wash: tone(accent, dark ? 0.2 : 0.13),
    knob: dark ? DARK.muted : LIGHT.surface,
    warn: tokens.warn,
    edge: tone(text, dark ? 0.22 : 0.14),
    scrim: tokens.scrim,
    shadow: tokens.shadow,
    face,
  };
}

/** The app's own colours as a Look: the player over the shelf uses the reader's pieces too. */
export function appLook(dark: boolean, face?: string): Look {
  const color = dark ? DARK : LIGHT;
  return {
    dark,
    paper: color.background,
    surface: color.surface,
    ink: color.text,
    muted: color.muted,
    faint: tone(color.text, 0.4),
    rule: color.border,
    control: color.control,
    selected: color.selected,
    accent: color.accentInk,
    fill: color.accent,
    onFill: color.onAccent,
    wash: color.accentSoft,
    knob: color.switchOff,
    warn: color.warn,
    edge: color.sheetEdge,
    scrim: color.scrim,
    shadow: color.shadow,
    face,
  };
}

/**
 * The backgrounds of marked text: the sentence being read, and the rest of its line, lighter.
 * With speaker colours on, a character's lines are washed in that character's colour, the one
 * of the avatar (the narrator keeps the accent's). Only backgrounds: the layout stays.
 *
 * The wash is laid on the page as ink on paper (multiplied; on a dark page as light: screened),
 * so it shows on a coloured page too. Where it would take the text below 4.5:1 (colours the
 * user chose close together), it is thinned.
 */
export function markColours(
  look: Pick<Look, "dark" | "paper" | "ink">,
  speaker: string,
  speakerColours: boolean,
): { line: string; now: string } {
  const own = speakerColours && speaker !== "" && speaker !== NARRATOR_ID;
  const wash = own ? castColour(speaker, look.dark).wash : (look.dark ? DARK : LIGHT).accentSoft;
  const laid = join(look.paper, wash, look.dark ? (p, w) => 255 - ((255 - p) * (255 - w)) / 255 : (p, w) => (p * w) / 255);
  const share = [1, 0.8, 0.6, 0.4, 0.25].find((s) => contrast(look.ink, mix(look.paper, laid, s)) >= 4.5) ?? 0.25;
  return { line: mix(look.paper, laid, share * 0.45), now: mix(look.paper, laid, share) };
}
