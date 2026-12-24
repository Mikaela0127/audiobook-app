// The swipe back from the left edge on iOS (edgeSwipe.ts): where it starts, when it takes
// the finger from the page under it, when it goes back, and who is asked first.
import assert from "node:assert/strict";
import { test } from "node:test";

import { atEdge, BackSteps, DECIDE, decide, EDGE, FAR, goesBack, type Point } from "./edgeSwipe.ts";

const p = (x: number, y = 400, at = 0): Point => ({ x, y, at });

test("it starts with one finger at the left edge, nowhere else", () => {
  assert.ok(atEdge(p(0), 1));
  assert.ok(atEdge(p(EDGE), 1));
  assert.ok(!atEdge(p(EDGE + 1), 1));
  assert.ok(!atEdge(p(200), 1)); // the middle: the reader's page turn
  assert.ok(!atEdge(p(390), 1)); // the right edge
  assert.ok(!atEdge(p(5), 2));
});

test("it takes the finger only when that moves to the right", () => {
  const from = p(10);
  assert.equal(decide(from, p(10)), "wait"); // a tap at the edge stays a tap
  assert.equal(decide(from, p(10 + DECIDE - 1)), "wait");
  assert.equal(decide(from, p(10 + DECIDE)), "take");
  assert.equal(decide(from, p(60, 410)), "take"); // a little uneven
  assert.equal(decide(from, p(12, 400 + DECIDE)), "leave"); // a scroll
  assert.equal(decide(from, p(30, 420)), "leave"); // at a slant
  assert.equal(decide(from, p(10 - DECIDE)), "leave"); // to the left: the next page
});

test("it is decided before the reader takes a drag for a page turn", async () => {
  const { readFileSync } = await import("node:fs");
  const reader = readFileSync(new URL("./screens/Reader.tsx", import.meta.url), "utf8");
  const drag = Number(/^const DRAG = (\d+);/m.exec(reader)?.[1]);
  assert.ok(DECIDE < drag, `DECIDE ${DECIDE}, DRAG ${drag}`);
});

test("let go far enough, or fast enough, it goes back", () => {
  const from = p(10);
  assert.ok(goesBack(from, p(10 + FAR, 400, 2000)));
  assert.ok(!goesBack(from, p(10 + FAR - 1, 400, 2000))); // slow and short: stays
  assert.ok(goesBack(from, p(45, 400, 50))); // a flick
  assert.ok(!goesBack(from, p(12, 400, 1))); // no travel to speak of
  assert.ok(!goesBack(from, p(10, 400, 300))); // brought back to the edge
  assert.ok(!goesBack(from, p(90, 600, 100))); // ended up as a scroll
});

test("the listener added last is asked first, until one has done something", () => {
  const steps = new BackSteps();
  const log: string[] = [];
  assert.equal(steps.run(), false);
  steps.add(() => (log.push("nav"), true));
  let open = true;
  const reader = () => {
    log.push("reader");
    const was = open;
    open = false;
    return was;
  };
  const remove = steps.add(reader);
  assert.equal(steps.run(), true); // the reader closes its sheet
  assert.deepEqual(log, ["reader"]);
  assert.equal(steps.run(), true); // nothing open: the page goes
  assert.deepEqual(log, ["reader", "reader", "nav"]);
  remove();
  remove(); // twice is harmless
  assert.equal(steps.run(), true);
  assert.deepEqual(log.slice(3), ["nav"]);
  // The same function added twice is two listeners: taking one away leaves the other.
  const first = steps.add(reader);
  steps.add(reader);
  first();
  log.length = 0;
  steps.run();
  assert.deepEqual(log, ["reader", "nav"]);
});
