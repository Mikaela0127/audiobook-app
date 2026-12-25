import assert from "node:assert/strict";
import { test } from "node:test";

import * as N from "./navstate.ts";
import { beatAt, beatsOf, endOf, filled, room, stretches } from "./spokenLines.ts";
import type { Run } from "./types";

const run = (text: string, start: number, end: number, speaker = "narrator"): Run => ({
  key: "0.0",
  voice: speaker,
  text,
  start,
  end,
  units: [{ key: "0.0", kind: "quote", speaker, fixed: false }],
});

test("a short line is shown whole, a long one a few sentences at a time", () => {
  const long = "她把灯点亮了。".repeat(20); // 140 characters
  const beats = beatsOf([run("「谁寄来的？」", 0, 2, "lin"), run(long, 2, 30), run("完。", 30, 31)]);
  assert.equal(beats[0].text, "「谁寄来的？」");
  assert.equal(beats[0].speaker, "lin");
  const cut = beats.filter((b) => b.run === 1);
  assert.equal(cut.map((b) => b.text).join(""), long);
  assert.ok(cut.length === 3 && cut.every((b) => room(b.text) <= 56 && b.text.endsWith("。")));
  assert.equal(cut[0].from, 2);
  assert.ok(cut[1].from > 2 && cut[2].from > cut[1].from && cut[2].from < 30);
  assert.equal(beats.at(-1)!.from, 30);
});

test("one very long sentence stays one piece, and nothing said is still a line", () => {
  assert.equal(beatsOf([run("长".repeat(300), 0, 60)]).length, 1);
  assert.deepEqual(beatsOf([run("", 0, 1)]).map((b) => b.text), [""]);
  assert.deepEqual(beatsOf([]), []);
  // Latin letters take half the room: this one fits whole.
  assert.equal(beatsOf([run("The mail boat came in. Uncle Zhou sent me with this letter. Who sent it?", 0, 6)]).length, 1);
});

test("a line before the one spoken keeps its end", () => {
  assert.equal(endOf("信找不到了。", 6), "信找不到了。");
  assert.equal(endOf("可后来邮局搬家，信找不到了。", 7), "…信找不到了。");
  assert.ok(room(endOf("长".repeat(80), 38)) <= 38);
  // Not from the middle of a word, unless there is no other place.
  assert.equal(endOf("The mail boat came in this morning.", 10), "…in this morning.");
  assert.equal(endOf("a".repeat(50), 5), "…" + "a".repeat(8));
  assert.equal(endOf("字", 0), "…");
});

test("which one is heard", () => {
  const beats = beatsOf([run("一。", 1, 2), run("二。", 2, 3), run("三。", 3, 4)]);
  assert.deepEqual([0, 1, 1.9, 2, 3.5, 99].map((t) => beatAt(beats, t)), [-1, 0, 0, 1, 2, 2]);
  assert.equal(beatAt([], 3), -1);
});

test("the progress bar is cut where the speaker changes", () => {
  const close = (got: number[], want: number[]) => {
    assert.equal(got.length, want.length, String(got));
    got.forEach((g, i) => assert.ok(Math.abs(g - want[i]) < 1e-9, String(got)));
  };
  close(stretches([run("a", 0.4, 3), run("b", 3, 5), run("c", 5, 8, "lin"), run("d", 8, 10)], 10), [0.5, 0.3, 0.2]);
  close(stretches([], 10), [1]);
  close(stretches([run("a", 0, 3)], 0), [1]);
  // A whole chapter of dialogue: still a bar, not dust.
  const many = Array.from({ length: 300 }, (_, i) => run("x", i, i + 1, i % 2 ? "lin" : "yan"));
  const parts = stretches(many, 300);
  assert.ok(parts.length <= 12 && parts.length >= 6, String(parts.length));
  assert.ok(Math.abs(parts.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(Math.min(...parts) >= 0.5 / 12);
  close(filled([0.5, 0.3, 0.2], 0.65), [1, 0.5, 0]);
  close(filled([0.5, 0.5], 1), [1, 1]);
});

test("the player closes when it leads to the reader or to Studio", () => {
  const book = "0123456789ab";
  let s = N.push(N.selectTab(N.initialNav(), "studio"), { name: "player" });
  assert.equal(N.top(s).name, "player");
  assert.equal(N.push(s, { name: "player" }), s); // tapped twice: opened once
  s = N.openReader(s, book);
  assert.deepEqual([s.tab, N.top(s).name], ["shelf", "reader"]);
  assert.equal(N.top(N.selectTab(s, "studio")).name, "studio"); // not the player again
  // From the shelf's own stack too, with the book's page kept under the reader.
  let shelf = N.push(N.initialNav(), { name: "book", id: book });
  shelf = N.openReader(N.push(shelf, { name: "player" }), book);
  assert.deepEqual(shelf.stacks.shelf.map((r) => r.name), ["shelf", "book", "reader"]);
  const made = N.openStudio(N.push(N.initialNav(), { name: "player" }), book);
  assert.deepEqual([made.tab, made.stacks.shelf.length], ["studio", 1]);
  assert.equal(N.back(N.push(N.initialNav(), { name: "player" }))?.stacks.shelf.length, 1);
});
