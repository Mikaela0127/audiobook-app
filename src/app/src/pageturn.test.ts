// The animated page turns (pageturn.ts) and their setting (reader.ts): which way a drag
// turns, how far the page follows the finger, whether a let-go finishes the turn, how
// long the rest takes, how the two pages move, and that settings stored before there were
// page turn effects load with none. Invented values only.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  afterTurn,
  besideStep,
  dragOffset,
  dragStep,
  endOffset,
  FLING,
  layerShift,
  MIN_MS,
  QUICK_MS,
  SWIPE,
  turnCompletes,
  turnDuration,
  turnLayers,
  TURN_MS,
  type Step,
} from "./pageturn.ts";
import {
  changesLayout,
  DEFAULT_SETTINGS,
  layoutKeyOf,
  settingsWith,
  TURN_LABELS,
  TURN_MODES,
  validSettings,
} from "./reader.ts";

const W = 400; // an invented pane width

test("page turn setting: three effects, none by default, old settings load with none", () => {
  assert.deepEqual([...TURN_MODES], ["none", "slide", "cover"]);
  assert.equal(DEFAULT_SETTINGS.turn, "none");
  for (const m of TURN_MODES) assert.ok(TURN_LABELS[m]);
  // Stored before the setting existed (R3a's shape): today's instant pages.
  const r3a = { mode: "pages", tap: "anywhere", autoTurn: true, autoSeconds: 20, awake: 5 };
  const loaded = validSettings(r3a);
  assert.equal(loaded.turn, "none");
  assert.equal(loaded.tap, "anywhere");
  assert.equal(validSettings(null).turn, "none");
  for (const junk of ["curl", "", 1, null, true, "Slide"]) assert.equal(validSettings({ turn: junk }).turn, "none");
  for (const m of TURN_MODES) assert.equal(validSettings({ turn: m }).turn, m);
  // Changed like any other setting; a value not allowed leaves it as it was.
  const slide = settingsWith(DEFAULT_SETTINGS, { turn: "slide" });
  assert.equal(slide.turn, "slide");
  assert.equal(settingsWith(slide, { turn: "curl" as never }), slide);
  // It never moves a line: the pages stay measured as they are.
  assert.equal(layoutKeyOf(slide), layoutKeyOf(DEFAULT_SETTINGS));
  assert.ok(!changesLayout({ turn: "cover" }));
});

test("a drag turns the way it goes sideways", () => {
  assert.equal(dragStep(-20, 3), 1); // right to left: forward
  assert.equal(dragStep(20, -3), -1); // left to right: back
  assert.equal(dragStep(5, 20), null); // up or down: no turn
  assert.equal(dragStep(-13, 13), null); // as much down as sideways: no turn
  assert.equal(dragStep(0, 0), null);
});

test("the page follows the finger, only the turn's way and never past a page", () => {
  assert.equal(dragOffset(-120, 1, W), -120);
  assert.equal(dragOffset(-900, 1, W), -W);
  assert.equal(dragOffset(30, 1, W), 0); // went back past the start: at rest
  assert.equal(dragOffset(120, -1, W), 120);
  assert.equal(dragOffset(900, -1, W), W);
  assert.equal(dragOffset(-30, -1, W), 0);
  assert.equal(dragOffset(Number.NaN, 1, W), 0);
  assert.equal(dragOffset(-50, 1, 0), 0); // no width yet: nothing moves
});

test("a let-go finishes the turn or puts the page back", () => {
  for (const step of [1, -1] as Step[]) {
    const on = (d: number) => -step * d; // a distance (or speed) the turn's way
    assert.ok(turnCompletes(on(SWIPE), 0, step), "a swipe's length finishes it");
    assert.ok(turnCompletes(on(W * 0.8), 0, step));
    assert.ok(!turnCompletes(on(SWIPE - 1), 0, step), "less, let go slowly: back");
    assert.ok(turnCompletes(on(10), on(FLING), step), "a short fling on finishes it");
    assert.ok(!turnCompletes(on(W * 0.8), on(-FLING), step), "a fling back puts it back, however far");
    assert.ok(!turnCompletes(on(-40), on(FLING), step), "past the start the other way: back");
    assert.ok(!turnCompletes(0, 0, step));
    assert.ok(turnCompletes(on(SWIPE), on(-FLING / 2), step), "drifting back a little still finishes");
  }
  assert.ok(!turnCompletes(Number.NaN, Number.NaN, 1));
});

test("a turn ends fully turned or at rest, and takes the share of the time left", () => {
  assert.equal(endOffset(1, W, true), -W);
  assert.equal(endOffset(-1, W, true), W);
  assert.equal(endOffset(1, W, false), 0);
  assert.equal(endOffset(-1, W, false), 0);
  assert.equal(turnDuration(0, -W, W, TURN_MS), TURN_MS); // a whole turn from a tap
  assert.equal(turnDuration(0, W, W, QUICK_MS), QUICK_MS); // following the voice
  assert.equal(turnDuration(-W / 2, -W, W, TURN_MS), Math.round(TURN_MS / 2));
  assert.equal(turnDuration(-W + 2, -W, W, TURN_MS), MIN_MS); // nearly there: still moves
  assert.equal(turnDuration(-W, -W, W, TURN_MS), 0); // nothing left
  assert.equal(turnDuration(0, -W, 0, TURN_MS), 0); // no width
  assert.ok(QUICK_MS < TURN_MS && TURN_MS <= 300, "following never waits on a long animation");
});

test("the two pages of a turn: drawn beside or beneath, and the page turned to ends where a page rests", () => {
  for (const mode of ["slide", "cover"] as const)
    for (const step of [1, -1] as Step[]) {
      const { current, other, top } = turnLayers(mode, step);
      const name = `${mode} ${step}`;
      // At rest the shown page is where it always is.
      assert.equal(layerShift(current, 0, W), 0, name);
      // The page turned to, fully turned, is exactly where the shown page rests: it stays
      // on screen as the page with nothing moved, so the end of a turn never jumps.
      assert.equal(layerShift(other, endOffset(step, W, true), W), 0, name);
      // Put back, the shown page is at rest again.
      assert.equal(layerShift(current, endOffset(step, W, false), W), 0, name);
      // Before the turn the page turned to is hidden: off the pane, or under the shown page.
      const hidden = layerShift(other, 0, W);
      if (top === "current") assert.ok(hidden === 0 || Math.abs(hidden) === W, name);
      else assert.equal(Math.abs(hidden), W, name);
    }
  // Slide: both move together, the next page on the right, the previous on the left.
  const slideOn = turnLayers("slide", 1);
  assert.equal(layerShift(slideOn.current, -100, W), -100);
  assert.equal(layerShift(slideOn.other, -100, W), W - 100);
  const slideBack = turnLayers("slide", -1);
  assert.equal(layerShift(slideBack.other, 100, W), 100 - W);
  // Cover forward: the shown page slides off on top, the next waits beneath.
  const coverOn = turnLayers("cover", 1);
  assert.equal(coverOn.top, "current");
  assert.equal(layerShift(coverOn.current, -100, W), -100);
  assert.equal(layerShift(coverOn.other, -100, W), 0);
  // Cover back: the previous page slides in on top, the shown one stays beneath.
  const coverBack = turnLayers("cover", -1);
  assert.equal(coverBack.top, "other");
  assert.equal(layerShift(coverBack.current, 100, W), 0);
  assert.equal(layerShift(coverBack.other, 100, W), 100 - W);
});

test("following the voice animates only a turn to the page beside", () => {
  assert.equal(besideStep(3, 4), 1);
  assert.equal(besideStep(3, 2), -1);
  assert.equal(besideStep(3, 5), null);
  assert.equal(besideStep(3, 0), null);
  assert.equal(besideStep(3, 3), null);
});

test("a turn kept during a turn waits for a completed one and plays after one put back", () => {
  // Completed: kept until the page turned to is shown.
  assert.deepEqual(afterTurn(true, 1), { now: null, queued: 1 });
  assert.deepEqual(afterTurn(true, -1), { now: null, queued: -1 });
  // Put back (a drag let go short): the page shown has not changed, so it plays now and
  // nothing is left to fire on a later jump or turn.
  assert.deepEqual(afterTurn(false, 1), { now: 1, queued: null });
  assert.deepEqual(afterTurn(false, -1), { now: -1, queued: null });
  // Nothing kept: nothing to do either way.
  assert.deepEqual(afterTurn(true, null), { now: null, queued: null });
  assert.deepEqual(afterTurn(false, null), { now: null, queued: null });
});
