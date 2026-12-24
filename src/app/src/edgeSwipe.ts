// A swipe from the left edge that goes back one page, as rules: where it must start, when
// the finger is taken from what is under it, whether letting go goes back, and who is asked.
// iOS only; back.tsx puts it on the screen. No React in here. Tested with node --test.

/** A swipe back starts within this many layout units of the screen's left edge. */
export const EDGE = 24;
/** It is told from a tap or a scroll after this much travel: before the reader takes a drag (DRAG). */
export const DECIDE = 8;
/** Let go after this much travel to the right, it goes back. */
export const FAR = 60;
/** Let go sooner, it goes back when it was at least this fast (layout units per ms). */
export const FAST = 0.5;

/** A finger's place on the screen (layout units) and the time (ms). */
export type Point = { x: number; y: number; at: number };

/** Whether a touch may become a swipe back: one finger, down at the left edge. */
export function atEdge(p: Point, fingers: number): boolean {
  return fingers === 1 && p.x >= 0 && p.x <= EDGE;
}

/**
 * What a finger that came down at the edge does, once it has moved: "take" it (clearly to
 * the right), "leave" it to what is under it for good, or "wait": too little to tell.
 */
export function decide(from: Point, now: Point): "take" | "leave" | "wait" {
  const dx = now.x - from.x;
  const dy = Math.abs(now.y - from.y);
  if (Math.max(Math.abs(dx), dy) < DECIDE) return "wait";
  return dx > 1.5 * dy ? "take" : "leave";
}

/** Whether a swipe back that was taken goes back when the finger is let go of at `to`. */
export function goesBack(from: Point, to: Point): boolean {
  const dx = to.x - from.x;
  if (dx <= Math.abs(to.y - from.y)) return false;
  return dx >= FAR || (dx >= DECIDE && dx / Math.max(1, to.at - from.at) >= FAST);
}

/** Those who may answer a step back, asked last-added first, until one says it did something. */
export class BackSteps {
  private steps: (() => boolean)[] = [];

  /** Adds one; returns how to take it away. */
  add(step: () => boolean): () => void {
    const own = () => step(); // the same function added twice is two steps
    this.steps.push(own);
    return () => {
      this.steps = this.steps.filter((s) => s !== own);
    };
  }

  run(): boolean {
    for (const step of [...this.steps].reverse()) if (step()) return true;
    return false;
  }
}
