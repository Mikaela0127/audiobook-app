// Pure rules of the animated page turns in pages mode ("slide" and "cover"; see TurnMode
// in reader.ts): which way a drag turns, how far the page has gone, whether a let-go
// finishes the turn or puts the page back, how long the rest of the turn takes, and how
// the two pages on screen move during it. The reader draws them (Reader.tsx, PagePane).
// No React in here. Tested with node --test (pageturn.test.ts).
import type { TurnMode } from "./reader";

/** A whole turn from a tap or auto page turn, in ms. */
export const TURN_MS = 260;
/** A turn while the reader follows the voice: a quick slide, never a long animation. */
export const QUICK_MS = 140;
/** The shortest rest of a turn after a drag, in ms (a page let go near its end still moves). */
export const MIN_MS = 80;
/** A sideways drag at least this long (layout units) turns the page when let go. */
export const SWIPE = 32;
/** A let-go this fast (layout units per ms) counts as a fling: it decides the way. */
export const FLING = 0.3;

export type Step = 1 | -1; // 1: forward (the next page), -1: back

/**
 * The way a drag turns, once the finger has moved: sideways more than up or down; right
 * to left goes forward. null: not a sideways drag.
 */
export function dragStep(dx: number, dy: number): Step | null {
  if (!(Math.abs(dx) > Math.abs(dy))) return null;
  return dx < 0 ? 1 : -1;
}

/**
 * How far the turn has gone for a drag of `dx`: the finger's travel, kept between the page
 * at rest (0) and the page fully turned (-width forward, +width back). A finger that goes
 * back past where it started leaves the page at rest.
 */
export function dragOffset(dx: number, step: Step, width: number): number {
  const w = width > 0 ? width : 0;
  const x = Number.isFinite(dx) ? dx : 0;
  const at = step > 0 ? Math.min(0, Math.max(-w, x)) : Math.max(0, Math.min(w, x));
  return at || 0; // never -0
}

/**
 * Whether a drag let go with travel `dx` and speed `vx` finishes the turn. A fling back
 * puts the page back; a fling on finishes it; otherwise it finishes when the finger went
 * at least SWIPE the turn's way (the same distance a swipe needs with no animation).
 */
export function turnCompletes(dx: number, vx: number, step: Step): boolean {
  const travel = -step * (Number.isFinite(dx) ? dx : 0);
  const speed = -step * (Number.isFinite(vx) ? vx : 0);
  if (speed <= -FLING) return false;
  if (travel <= 0) return false;
  return travel >= SWIPE || speed >= FLING;
}

/** Where a turn ends: the page fully turned (`complete`), or back at rest. */
export function endOffset(step: Step, width: number, complete: boolean): number {
  return complete ? -step * (width > 0 ? width : 0) || 0 : 0;
}

/**
 * How long the rest of a turn takes, from offset `from` to `to`: the share of a whole
 * turn (`whole` ms for the page's width) that is left, at least MIN_MS; 0 when nothing
 * is left to move.
 */
export function turnDuration(from: number, to: number, width: number, whole: number): number {
  const distance = Math.abs(to - from);
  if (!(width > 0) || !(distance > 0)) return 0;
  return Math.max(MIN_MS, Math.round((whole * Math.min(distance, width)) / width));
}

/**
 * How one of the two pages moves during a turn: not at all (`moves` false: it stays at
 * 0), or with the turn's offset plus `base` page widths.
 */
export type LayerMove = { moves: boolean; base: number };

/** The two pages of a turn and which is drawn on top (see turnLayers()). */
export type TurnLayers = { current: LayerMove; other: LayerMove; top: "current" | "other" };

/**
 * The two pages of a turn: the one shown (`current`), the one turned to (`other`), and
 * which of them is drawn over the other. Slide: both move together, the other page
 * beside the shown one. Cover: forward, the shown page slides off over the next one,
 * which waits beneath; back, the previous page slides in over the shown one.
 * Whatever the mode, the page turned to is at 0 when the turn is complete, and the page
 * shown is at 0 at rest: the page that stays on screen after a turn is where it would be
 * drawn without one.
 */
export function turnLayers(mode: Exclude<TurnMode, "none">, step: Step): TurnLayers {
  if (mode === "slide")
    return { current: { moves: true, base: 0 }, other: { moves: true, base: step }, top: "current" };
  return step > 0
    ? { current: { moves: true, base: 0 }, other: { moves: false, base: 0 }, top: "current" }
    : { current: { moves: false, base: 0 }, other: { moves: true, base: -1 }, top: "other" };
}

/** Where a page of a turn is drawn (layout units, sideways) at an offset of the turn. */
export function layerShift(layer: LayerMove, offset: number, width: number): number {
  return layer.moves ? offset + layer.base * width : 0;
}

/**
 * The turn to animate when the reader moves itself from page `from` to page `to` of the
 * same part (following the voice): only to the page beside it; any other move is instant.
 */
export function besideStep(from: number, to: number): Step | null {
  const d = to - from;
  return d === 1 || d === -1 ? d : null;
}

/**
 * What becomes of a turn asked for (a tap, a swipe) while another turn was under way, once
 * that one ends. A completed turn keeps it (`queued`) until the page turned to is shown,
 * since the page beside that one is known only then. A turn put back leaves the page shown
 * as it was, so nothing else would bring the kept turn on: it is played at once (`now`)
 * rather than left to fire on some later, unrelated change of page.
 */
export function afterTurn(complete: boolean, queued: Step | null): { now: Step | null; queued: Step | null } {
  return complete ? { now: null, queued } : { now: queued, queued: null };
}
