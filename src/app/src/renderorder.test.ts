import assert from "node:assert/strict";
import { test } from "node:test";

import { renderNext } from "./renderorder.ts";
import type { Book } from "./types.ts";

const render = (order: Book["render"]["order"], approved = true): Book["render"] => ({
  job: { state: "queued", error: null },
  approved,
  first: 0,
  order,
});
const chapter = (index: number, audio: number | null = null, stale = false, attributed = true) => ({
  index,
  attributed,
  audio_seconds: audio,
  audio_stale: stale,
});

test("render this next is offered for a chapter with a cast and no current audio", () => {
  const r = render([
    { chapter: 4, state: "running" },
    { chapter: 5, state: "queued", raised: true },
    { chapter: 6, state: "queued" },
  ]);
  assert.deepEqual(renderNext(r, chapter(4)), { state: "rendering", offer: false });
  assert.deepEqual(renderNext(r, chapter(5)), { state: "next", offer: false });
  assert.deepEqual(renderNext(r, chapter(6)), { state: "queued", offer: true });
  assert.deepEqual(renderNext(r, chapter(9)), { state: "none", offer: true });
  // Out-of-date audio can be rendered again; current audio, even empty, cannot.
  assert.deepEqual(renderNext(r, chapter(9, 30, true)), { state: "none", offer: true });
  assert.equal(renderNext(r, chapter(9, 30)), null);
  assert.equal(renderNext(r, chapter(9, 0)), null);
});

test("render this next is not offered before approval or without a cast", () => {
  assert.equal(renderNext(render([], false), chapter(3)), null);
  assert.equal(renderNext(render([]), chapter(3, null, false, false)), null);
});

test("a laptop without the order still offers it", () => {
  assert.deepEqual(renderNext(render(undefined), chapter(3)), { state: "none", offer: true });
  // First among this book's waiting chapters but not raised: other books' older jobs may
  // still come first, so the button stays.
  assert.deepEqual(renderNext(render([{ chapter: 3, state: "queued" }]), chapter(3)), { state: "queued", offer: true });
});
