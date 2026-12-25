import assert from "node:assert/strict";
import { test } from "node:test";

import { searchEntries, sortEntries, validPrefs, type ShelfEntry } from "./shelf.ts";
import {
  allPinned,
  cleanName,
  coverFileName,
  coverVersion,
  groupOf,
  groupTabs,
  inBatches,
  inTab,
  isImage,
  moveInOrder,
  staleCovers,
  titleChanges,
  toggleAll,
  validGroups,
  validTab,
  validTrash,
} from "./shelfdata.ts";
import type { BookSummary } from "./types";

const G1 = { id: "0000000a", name: "Later", order: 0 };
const G2 = { id: "0000000b", name: "Done", order: 1 };

function entry(id: string, more: Partial<BookSummary> = {}): ShelfEntry {
  return {
    summary: { id, title: id, chapter_count: 1, stage: "uploaded", ...more },
    chapters: null,
    position: null,
    opened: null,
  };
}
const ids = (list: ShelfEntry[]) => list.map((e) => e.summary.id);

test("groups and the trash list from the laptop: junk is dropped", () => {
  assert.deepEqual(validGroups(null), []);
  assert.deepEqual(
    validGroups([G2, G1, { id: "0000000a", name: "again" }, { id: "../x", name: "x" }, { id: "0000000c", name: " " }, 7]),
    [G1, G2],
  );
  assert.deepEqual(validTrash({ books: "x" }), []);
  assert.deepEqual(
    validTrash({
      books: [
        { id: "0123456789ab", title: "Book", deleted: "2026-12-20T01:00:00+00:00", size: 42 },
        { id: "../etc", title: "bad" },
        { id: "0123456789ac", title: 5, size: -1 },
      ],
    }),
    [
      { id: "0123456789ab", title: "Book", deleted: "2026-12-20T01:00:00+00:00", size: 42 },
      { id: "0123456789ac", title: "", deleted: null, size: 0 },
    ],
  );
});

test("group tabs: All, each group, Ungrouped; a deleted group's books count as ungrouped", () => {
  const groups = [G1, G2];
  assert.deepEqual(groupTabs(groups), ["all", G1.id, G2.id, "none"]);
  const a = entry("a", { group: G1.id });
  const b = entry("b", { group: "0000000f" }); // a group deleted meanwhile
  const c = entry("c");
  assert.equal(groupOf(b, groups), null);
  assert.deepEqual(ids(inTab([a, b, c], "all", groups)), ["a", "b", "c"]);
  assert.deepEqual(ids(inTab([a, b, c], G1.id, groups)), ["a"]);
  assert.deepEqual(ids(inTab([a, b, c], G2.id, groups)), []);
  assert.deepEqual(ids(inTab([a, b, c], "none", groups)), ["b", "c"]);
  assert.equal(validTab(G2.id, groups), G2.id);
  assert.equal(validTab("0000000f", groups), "all");
  assert.equal(validTab("none", groups), "none");
  assert.equal(validTab("none", []), "all"); // the last group was deleted
});

test("pinned books come first in every order; manual puts unplaced books first, newest first", () => {
  const a = entry("a", { title: "Alpha", order: 1, created: "2026-01-01T00:00:00+00:00" });
  const b = entry("b", { title: "Beta", order: 0, pinned: true, created: "2026-01-02T00:00:00+00:00" });
  const c = entry("c", { title: "Gamma", order: null, created: "2026-01-03T00:00:00+00:00" });
  const d = entry("d", { title: "Delta", created: "2026-01-04T00:00:00+00:00" });
  assert.deepEqual(ids(sortEntries([a, b, c, d], "title", "en")), ["b", "a", "d", "c"]);
  assert.deepEqual(ids(sortEntries([a, b, c, d], "added", "en")), ["b", "d", "c", "a"]);
  assert.deepEqual(ids(sortEntries([a, b, c, d], "manual", "en")), ["b", "d", "c", "a"]);
  assert.deepEqual(validPrefs({ view: "list", sort: "manual" }), { view: "list", sort: "manual" });
});

test("the shelf search looks at the author too", () => {
  const a = entry("a", { title: "Night", author: "Somebody Else" });
  const b = entry("b", { title: "Day" });
  assert.deepEqual(ids(searchEntries([a, b], "somebody night")), ["a"]);
  assert.deepEqual(ids(searchEntries([a, b], "day")), ["b"]);
});

test("moving a book swaps it with its neighbour in the shown list, within the pinned or unpinned part", () => {
  const p = entry("p", { pinned: true, order: 0 });
  const a = entry("a", { order: 1, group: G1.id });
  const x = entry("x", { order: 2 }); // in another tab
  const b = entry("b", { order: 3, group: G1.id });
  const all = sortEntries([p, a, x, b], "manual", "en");
  assert.deepEqual(moveInOrder([p, a, x, b], all, "b", -1), ["p", "a", "b", "x"]);
  // The G1 tab shows a and b next to each other: they swap, x keeps its place.
  assert.deepEqual(moveInOrder([a, b], all, "b", -1), ["p", "b", "x", "a"]);
  assert.equal(moveInOrder([a, b], all, "a", -1), null); // first already
  assert.equal(moveInOrder([a, b], all, "b", 1), null); // last already
  assert.equal(moveInOrder([p, a, x, b], all, "a", -1), null); // would pass a pinned book
  assert.equal(moveInOrder([a, b], all, "zz", 1), null);
});

test("select all in a tab, and again to clear it; batch pin turns to unpin when all are pinned", () => {
  const a = entry("a", { pinned: true });
  const b = entry("b");
  const other = new Set(["x"]);
  const all = toggleAll(other, [a, b]);
  assert.deepEqual([...all].sort(), ["a", "b", "x"]);
  assert.deepEqual([...toggleAll(all, [a, b])], ["x"]);
  assert.deepEqual([...toggleAll(new Set(), [])], []);
  assert.equal(allPinned([a, b], new Set(["a"])), true);
  assert.equal(allPinned([a, b], new Set(["a", "b"])), false);
  assert.equal(allPinned([a, b], new Set()), false);
});

test("names typed into the forms, and what a rename sends", () => {
  assert.equal(cleanName("  Two\n lines\t here ", 100), "Two lines here");
  assert.equal(cleanName("一二三四五", 3), "一二三");
  assert.equal(cleanName("😀😀", 1), "😀"); // capped by characters, never inside one
  const book = { title: "Shown", original_title: "Uploaded", author: "A" };
  assert.deepEqual(titleChanges(book, { title: "Shown ", author: "A" }), {});
  assert.deepEqual(titleChanges(book, { title: "New", author: "" }), { title: "New", author: "" });
  // Back to the uploaded title: the display title is cleared rather than copied.
  assert.deepEqual(titleChanges(book, { title: "Uploaded", author: "A" }), { title: "" });
  assert.deepEqual(titleChanges({ title: "T" }, { title: "T", author: "B" }), { author: "B" });
});

test("cover versions name files only when well formed; older versions are cleared away", () => {
  assert.equal(coverVersion({ cover: "0123456789abcdef" }), "0123456789abcdef");
  for (const bad of [null, undefined, "../../x", "0123", 7]) assert.equal(coverVersion({ cover: bad }), null);
  assert.equal(coverFileName("0123456789abcdef"), "cover-0123456789abcdef.img");
  const names = ["cover-0123456789abcdef.img", "cover-fedcba9876543210.img", "cover-1111111111111111.img.part", "ch-1.mp3", "book.json"];
  assert.deepEqual(staleCovers(names, "0123456789abcdef"), ["cover-fedcba9876543210.img", "cover-1111111111111111.img.part"]);
  assert.deepEqual(staleCovers(names, null), names.slice(0, 3));
});

test("pictures are recognised by their first bytes", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
  const wave = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45]);
  assert.deepEqual([png, jpeg, webp].map(isImage), [true, true, true]);
  assert.deepEqual([wave, new Uint8Array([0x3c, 0x73, 0x76, 0x67]), new Uint8Array()].map(isImage), [false, false, false]);
});

test("emptying the trash sends every listed book, in requests the laptop takes", async () => {
  const ids = Array.from({ length: 950 }, (_, n) => n.toString(16).padStart(12, "0"));
  const sent: string[][] = [];
  await inBatches(ids, 900, async (b) => void sent.push(b), () => false);
  assert.deepEqual(sent.map((b) => b.length), [900, 50]);
  assert.deepEqual(sent.flat(), ids);

  const none: string[][] = [];
  await inBatches([], 900, async (b) => void none.push(b), () => false);
  assert.deepEqual(none, []);
});

test("emptying in batches: a busy book does not stop the later requests; other errors do", async () => {
  const ids = ["a", "b", "c", "d", "e"];
  const busy = new Error("busy");
  const sent: string[][] = [];
  await assert.rejects(
    inBatches(ids, 2, async (b) => {
      sent.push(b);
      if (b[0] === "a") throw busy;
    }, (err) => err === busy),
    (err) => err === busy,
  );
  assert.deepEqual(sent, [["a", "b"], ["c", "d"], ["e"]]);

  const down = new Error("network");
  const tried: string[][] = [];
  await assert.rejects(
    inBatches(ids, 2, async (b) => {
      tried.push(b);
      throw down;
    }, (err) => err === busy),
    (err) => err === down,
  );
  assert.deepEqual(tried, [["a", "b"]]);
});
