// Tests for the web UI's pure rules (the Logic part of app.js, which app.js exports when
// it runs outside a browser). Run from the repository root:
//   node --test src/web/web.test.mjs
// All book text below is invented for the tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const L = require("./app.js");

const place = (chapter, paragraph, offset, updated, extra = {}) => ({ chapter, paragraph, offset, seconds: null, updated, ...extra });

// --- places ------------------------------------------------------------------------------

test("an older single position becomes both places", () => {
  const old = place(3, 4, 5, 100);
  const p = L.storedPlaces(null, old);
  assert.deepEqual(p.reading, { ...old, synced: false });
  assert.deepEqual(p.listening, p.reading);
  assert.deepEqual(L.storedPlaces(null, null), L.NO_PLACES);
});

test("stored places drop junk", () => {
  const p = L.storedPlaces({ reading: { chapter: -1, paragraph: 0, offset: 0, updated: 1 }, listening: place(1, 2, 3, 9) });
  assert.equal(p.reading, null);
  assert.equal(p.listening.chapter, 1);
});

test("a move is always later than the place it replaces", () => {
  const prev = { reading: { ...place(1, 0, 0, 5000), synced: true }, listening: null };
  const next = L.movedPlaces(prev, "reading", { chapter: 2, paragraph: 3, offset: 4, seconds: null }, 1000);
  assert.equal(next.reading.updated, 5001);
  assert.equal(next.reading.synced, false);
  assert.equal(next.listening, null);
});

test("following the voice moves both places together", () => {
  const prev = { reading: place(1, 0, 0, 10), listening: place(1, 0, 0, 20) };
  const next = L.movedPlaces(prev, "both", { chapter: 4, paragraph: 1, offset: 2, seconds: 12.345 }, 15);
  assert.deepEqual(next.reading, next.listening);
  assert.equal(next.reading.updated, 21);
  assert.equal(next.reading.seconds, 12.35);
});

test("only unsent places are sent", () => {
  const places = { reading: { ...place(1, 2, 3, 4), synced: true }, listening: { ...place(5, 6, 7, 8), synced: false } };
  assert.deepEqual(L.placesToSend(places), { listening: place(5, 6, 7, 8) });
  assert.equal(L.placesToSend(places, ["reading"]), null);
});

test("the laptop's answer is kept unless the place moved meanwhile", () => {
  const sent = { reading: { ...place(1, 0, 0, 10), synced: false }, listening: null };
  const server = { reading: place(1, 0, 0, 10), listening: place(7, 1, 0, 30) };
  const after = L.reconcilePlaces(sent, sent, server);
  assert.equal(after.reading.synced, true);
  assert.equal(after.listening.chapter, 7);
  assert.ok(L.allSynced(after));
  const movedMeanwhile = { ...sent, reading: { ...place(2, 0, 0, 11), synced: false } };
  const kept = L.reconcilePlaces(sent, movedMeanwhile, server);
  assert.equal(kept.reading, movedMeanwhile.reading);
});

test("a reader move made before the laptop answered does not beat the laptop's newer place", () => {
  // The reader opened at an older place on this device (stamped 100) because the laptop
  // was slow; the laptop holds a reading place set elsewhere at 500. A page turn at 900
  // before the answer came must not replace it.
  const opened = { reading: { ...place(1, 0, 0, 100), synced: true }, listening: null };
  const early = L.readerMovedPlaces(opened, { chapter: 1, paragraph: 3, offset: 0 }, 900, true);
  assert.equal(early.reading.updated, 101);
  assert.equal(early.reading.seconds, null);
  const laptop = { reading: place(8, 2, 0, 500), listening: null };
  const after = L.reconcilePlaces(early, early, laptop);
  assert.equal(after.reading.chapter, 8);
  assert.equal(after.reading.synced, true);
  // Once the laptop has answered, a move is stamped with the time it was made.
  const later = L.readerMovedPlaces(after, { chapter: 8, paragraph: 3, offset: 0 }, 900, false);
  assert.equal(later.reading.updated, 900);
  // Nothing held anywhere: an early move is still kept (the laptop has nothing newer).
  const none = L.readerMovedPlaces(L.NO_PLACES, { chapter: 1, paragraph: 1, offset: 0 }, 900, true);
  assert.equal(none.reading.updated, 1);
  assert.equal(L.reconcilePlaces(none, none, { reading: null, listening: null }).reading, none.reading);
});

test("an early move stands over a newer laptop place only when it left the paragraph", () => {
  const opened = { chapter: 1, paragraph: 1, offset: 4 };
  assert.equal(L.earlyMoveStands(opened, { chapter: 1, paragraph: 1, offset: 60 }), false);
  assert.equal(L.earlyMoveStands(opened, { chapter: 1, paragraph: 2, offset: 0 }), true);
  assert.equal(L.earlyMoveStands(opened, { chapter: 5, paragraph: 1, offset: 4 }), true);
});

test("an exchange answers for the reading place unless it moved while the request was out", () => {
  // A reader opened early at a place stamped 100; the listening place moves (seconds
  // are saved) while the first request is out, so the run goes on to a second round.
  // The first answer already brings the laptop's newer reading place (500): the reader
  // must hear of it then, so that a page turn during round 2 is not stamped after 500.
  const sent = { reading: { ...place(1, 0, 0, 100), synced: true }, listening: { ...place(1, 0, 0, 90), synced: true } };
  const current = { ...sent, listening: { ...place(1, 2, 0, 200), seconds: 12 } };
  const next = L.reconcilePlaces(sent, current, { reading: place(8, 2, 0, 500), listening: null });
  assert.equal(next.reading.updated, 500);
  assert.equal(L.answeredFor(sent, current, "reading"), true);
  assert.equal(L.answeredFor(sent, current, "listening"), false);
  // An early move made while the request was out: not answered for, still early.
  const moved = { ...current, reading: L.readerMovedPlaces(sent, { chapter: 1, paragraph: 3, offset: 0 }, 900, true).reading };
  assert.equal(L.answeredFor(sent, moved, "reading"), false);
  assert.equal(L.answeredFor(L.NO_PLACES, L.NO_PLACES, "reading"), true);
});

test("refused places stop being sent", () => {
  const r = { ...place(9, 0, 0, 1), synced: false };
  const sent = { reading: r, listening: null };
  const next = L.refusedPlaces(sent, sent, ["reading"]);
  assert.equal(next.reading.synced, true);
});

// --- the shelf ----------------------------------------------------------------------------

const entry = (id, title, extra = {}) => ({
  summary: { id, title, author: extra.author ?? "", pinned: extra.pinned ?? false, order: extra.order, created: extra.created ?? null, production: extra.production ?? null },
  chapters: extra.chapters ?? null,
  position: extra.position ?? null,
  opened: extra.opened ?? null,
});

test("pinned books come first, then the chosen order", () => {
  const books = [
    entry("aaaaaaaaaaaa", "Beta", { opened: 300 }),
    entry("bbbbbbbbbbbb", "Alpha", { opened: 100, pinned: true }),
    entry("cccccccccccc", "Gamma", { opened: 200 }),
  ];
  assert.deepEqual(L.sortEntries(books, "read", "en").map((e) => e.summary.title), ["Alpha", "Beta", "Gamma"]);
  assert.deepEqual(L.sortEntries(books, "title", "en").map((e) => e.summary.title), ["Alpha", "Beta", "Gamma"]);
});

test("manual order: unplaced (new) books first, newest first", () => {
  const books = [
    entry("aaaaaaaaaaaa", "One", { order: 1 }),
    entry("bbbbbbbbbbbb", "Two", { order: 0 }),
    entry("cccccccccccc", "New", { created: "2026-12-01T00:00:00Z" }),
  ];
  assert.deepEqual(L.sortEntries(books, "manual", "en").map((e) => e.summary.title), ["New", "Two", "One"]);
});

test("search matches every word in title or author", () => {
  const books = [entry("aaaaaaaaaaaa", "Moon River", { author: "Ann Lee" }), entry("bbbbbbbbbbbb", "Sun Lake")];
  assert.equal(L.searchEntries(books, "moon ann").length, 1);
  assert.equal(L.searchEntries(books, "  ").length, 2);
  assert.equal(L.searchEntries(books, "river sun").length, 0);
});

test("the continue card shows the book read last", () => {
  const books = [entry("aaaaaaaaaaaa", "A", { opened: 5 }), entry("bbbbbbbbbbbb", "B", { position: { chapter: 0, updated: 9 } }), entry("cccccccccccc", "C")];
  assert.equal(L.continueEntry(books).summary.title, "B");
  assert.equal(L.continueEntry([entry("cccccccccccc", "C")]), null);
});

test("progress by chapter sizes, never 100% before the end", () => {
  const e = entry("aaaaaaaaaaaa", "A", { chapters: [{ index: 0, chars: 50 }, { index: 1, chars: 50 }], position: { chapter: 1, updated: 1 } });
  assert.equal(L.progressOf(e), 0.5);
  assert.equal(L.percent(0.999), "99%");
  assert.equal(L.progressOf(entry("aaaaaaaaaaaa", "A")), null);
});

test("moving a book in the manual order swaps it with its shown neighbour", () => {
  const all = [entry("aaaaaaaaaaaa", "A"), entry("bbbbbbbbbbbb", "B"), entry("cccccccccccc", "C")];
  const shown = [all[0], all[2]]; // B is in another group tab
  assert.deepEqual(L.moveInOrder(shown, all, "cccccccccccc", -1), ["cccccccccccc", "bbbbbbbbbbbb", "aaaaaaaaaaaa"]);
  assert.equal(L.moveInOrder(shown, all, "aaaaaaaaaaaa", -1), null);
  const pinned = [entry("aaaaaaaaaaaa", "A", { pinned: true }), entry("bbbbbbbbbbbb", "B")];
  assert.equal(L.moveInOrder(pinned, pinned, "bbbbbbbbbbbb", -1), null);
});

test("groups: tabs, junk dropped, unknown tab falls back to all", () => {
  const groups = L.validGroups([{ id: "0000000b", name: "Later", order: 1 }, { id: "0000000a", name: "First", order: 0 }, { id: "bad", name: "x" }, { id: "0000000c", name: " " }]);
  assert.deepEqual(groups.map((g) => g.name), ["First", "Later"]);
  assert.deepEqual(L.groupTabs(groups), ["all", "0000000a", "0000000b", "none"]);
  assert.equal(L.validTab("0000000f", groups), "all");
  const e1 = { summary: { group: "0000000a" } };
  const e2 = { summary: { group: "0000000f" } }; // a deleted group counts as none
  assert.deepEqual(L.inTab([e1, e2], "none", groups), [e2]);
  assert.deepEqual(L.inTab([e1, e2], "0000000a", groups), [e1]);
});

test("rename sends only what changed; the uploaded title is asked back with an empty one", () => {
  const book = { title: "Edited", original_title: "Uploaded", author: "" };
  assert.deepEqual(L.titleChanges(book, { title: " Edited ", author: "" }), {});
  assert.deepEqual(L.titleChanges(book, { title: "Uploaded", author: "Someone\nElse" }), { title: "", author: "Someone Else" });
  assert.equal(L.cleanName("x".repeat(50), L.MAX_GROUP_NAME).length, 40);
});

test("covers: only PNG, JPEG and WebP, and only a real version is asked for", () => {
  assert.ok(L.isImage([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  assert.ok(L.isImage([0xff, 0xd8, 0xff, 0xe0]));
  assert.ok(L.isImage([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]));
  assert.ok(!L.isImage([0x47, 0x49, 0x46, 0x38]));
  assert.equal(L.coverVersion({ cover: "0123456789abcdef" }), "0123456789abcdef");
  assert.equal(L.coverVersion({ cover: "../x" }), null);
});

test("trash entries are checked", () => {
  const t = L.validTrash({ books: [{ id: "aaaaaaaaaaaa", title: "T", deleted: "2026-12-01", size: 10 }, { id: "../x" }, null] });
  assert.deepEqual(t, [{ id: "aaaaaaaaaaaa", title: "T", deleted: "2026-12-01", size: 10 }]);
  assert.deepEqual(L.validTrash(null), []);
});

test("shelf prefs fall back to the list, by last read", () => {
  assert.deepEqual(L.validPrefs({ view: "grid", sort: "nope" }), { view: "grid", sort: "read" });
  assert.deepEqual(L.validOpened({ aaaaaaaaaaaa: 5, nope: 6, bbbbbbbbbbbb: -1 }), { aaaaaaaaaaaa: 5 });
});

// --- Studio -------------------------------------------------------------------------------

const prod = (extra) => ({ analysed: 0, audio: 0, attribution: "none", render: { state: "none" }, approved: false, ...extra });

test("a book's stage in Studio", () => {
  assert.equal(L.studioStage(prod({}), 10).key, "idle");
  assert.deepEqual(L.studioStage(prod({ attribution: "running", analysed: 3 }), 10), { key: "analysing", done: 3, total: 10 });
  assert.equal(L.studioStage(prod({ analysed: 10 }), 10).key, "voices");
  assert.equal(L.studioStage(prod({ analysed: 10, audio: 1 }), 10).key, "approval");
  assert.deepEqual(L.studioStage(prod({ analysed: 10, audio: 4, approved: true }), 10), { key: "rendered", done: 4, total: 10 });
  assert.equal(L.studioStage(prod({ analysed: 10, audio: 10, approved: true }), 10).key, "done");
  assert.equal(L.studioStage(prod({ render: { state: "running", done: 1, total: 5 } }), 10).key, "rendering");
  assert.equal(L.studioGroup({ key: "idle" }), "idle");
  assert.equal(L.studioGroup({ key: "approval" }), "active");
  assert.ok(L.studioBusy({ key: "queued" }));
});

test("render this next: only for an approved book's analysed chapter without current audio", () => {
  const render = { approved: true, order: [{ chapter: 2, state: "running" }, { chapter: 3, state: "queued", raised: true }, { chapter: 4, state: "queued" }] };
  const c = (index, extra = {}) => ({ index, attributed: true, audio_seconds: null, ...extra });
  assert.equal(L.renderNext({ approved: false }, c(1)), null);
  assert.equal(L.renderNext(render, c(1, { attributed: false })), null);
  assert.equal(L.renderNext(render, c(1, { audio_seconds: 30 })), null);
  assert.deepEqual(L.renderNext(render, c(1, { audio_seconds: 30, audio_stale: true })), { state: "none", offer: true });
  assert.deepEqual(L.renderNext(render, c(2)), { state: "rendering", offer: false });
  assert.deepEqual(L.renderNext(render, c(3)), { state: "next", offer: false });
  assert.deepEqual(L.renderNext(render, c(4)), { state: "queued", offer: true });
});

// --- listening in the reader --------------------------------------------------------------

// Two paragraphs; the second has narration and a quote with two sentences.
const paragraphs = ["雨停了。", "她说：“请进。坐吧。”然后笑了。"];
const quoteFrom = paragraphs[1].indexOf("“"); // all in the BMP: code points and UTF-16 agree
const quoteTo = quoteFrom + "“请进。坐吧。”".length;
const runs = [
  { key: "0", start: 0, end: 2, units: [{ key: "0.0", start: 0, end: 4, speaker: "narrator" }] },
  { key: "1", start: 2, end: 6, units: [{ key: "1.1", start: quoteFrom, end: quoteTo, speaker: "c1" }] },
  { key: "1.2", start: 6, end: 7, units: [] },
];

test("a line's place in the text and its sentences", () => {
  const model = L.listenModel(runs, paragraphs);
  assert.equal(model.runs[0].exact, true);
  assert.deepEqual(model.runs[1].start, { paragraph: 1, offset: quoteFrom });
  assert.equal(model.runs[1].sentences.length, 2);
  assert.equal(model.runs[2].exact, false); // no spans: the whole paragraph
  const cuts = model.cuts.get(1);
  assert.equal(cuts[0], 0);
  assert.equal(cuts[cuts.length - 1], paragraphs[1].length);
});

test("the mark follows time; the sentence comes from sharing the line's time out", () => {
  const model = L.listenModel(runs, paragraphs);
  assert.equal(L.markAt(model, runs, -1), null);
  const early = L.markAt(model, runs, 2.1);
  const late = L.markAt(model, runs, 5.9);
  assert.equal(early.run, 1);
  assert.equal(early.speaker, "c1");
  assert.notEqual(L.markKey(early), L.markKey(late));
  assert.ok(early.sentence.from < late.sentence.from);
  assert.deepEqual([...L.markedParagraphs(early)], [1]);
  const pieces = L.piecesOf(model.cuts.get(1), paragraphs[1].length, early, 1);
  assert.equal(pieces.filter((p) => p.lit === 2).length, 1);
  assert.equal(pieces.filter((p) => p.lit === 1).length, 1);
  assert.equal(pieces[0].lit, 0); // the narration before the quote
  assert.equal(pieces.reduce((n, p) => n + (p.to - p.from), 0), paragraphs[1].length);
});

test("listening from this page: the listening place if on screen, else the first line starting here", () => {
  const model = L.listenModel(runs, paragraphs);
  const range = { chapter: 4, from: { paragraph: 1, offset: 0 }, to: null };
  assert.deepEqual(L.startFrom(model, runs, range, null), { how: "page", at: 2 + L.LINE_NUDGE });
  const heard = { chapter: 4, paragraph: 1, offset: 20, seconds: 4.5 };
  assert.deepEqual(L.startFrom(model, runs, range, heard), { how: "resume", at: 4.5 });
  assert.deepEqual(L.startFrom(model, runs, { ...range, chapter: 5 }, null).how, "page");
  const past = { chapter: 4, from: { paragraph: 1, offset: 12 }, to: null };
  assert.equal(L.startFrom(model, runs, past, null).how, "next");
  assert.ok(!L.inRange({ chapter: 4, from: { paragraph: 0, offset: 0 }, to: { paragraph: 1, offset: 0 } }, 4, { paragraph: 1, offset: 0 }));
});

test("following: a reading move opens the float, which shrinks to a bubble after 5 s", () => {
  let f = L.followAfter(null, "listen", 0);
  assert.deepEqual(f, { mode: "following" });
  f = L.followAfter(f, "move", 1000);
  assert.deepEqual(f, { mode: "away", float: "open", since: 1000 });
  assert.equal(L.floatLeft(f, 3000), 3000);
  assert.equal(L.followAfter(f, "shrink", 3000), f);
  f = L.followAfter(f, "shrink", 1000 + L.FLOAT_OPEN_MS);
  assert.equal(f.float, "bubble");
  assert.equal(L.followAfter(f, "move", 9000), f); // more reading keeps the bubble
  assert.equal(L.followAfter(f, "bubble", 9000).float, "open");
  assert.deepEqual(L.followAfter(f, "listen", 9000), { mode: "following" });
});

test("scroll mode keeps the marked line in a band in the upper third", () => {
  assert.equal(L.bandScroll(250, 0, 1000), null);
  assert.equal(L.bandScroll(900, 0, 1000), 700);
  assert.equal(L.bandScroll(50, 0, 1000), 0);
});

test("why a chapter cannot play", () => {
  const book = {
    attribution: { state: "none" },
    render: { approved: true, order: [{ chapter: 2, state: "running" }, { chapter: 3, state: "queued" }] },
    chapters: [],
  };
  const c = (index, extra = {}) => ({ index, attributed: true, audio_seconds: null, ...extra });
  assert.equal(L.audioState(book, c(1, { audio_seconds: 10 })).kind, "play");
  assert.equal(L.audioState(book, c(1, { audio_seconds: 0 })).kind, "empty");
  assert.equal(L.audioState(book, c(2)).kind, "rendering");
  assert.equal(L.audioState(book, c(3)).kind, "queued");
  assert.equal(L.audioState(book, c(4, { attributed: false })).kind, "unanalysed");
  assert.deepEqual(L.audioState(book, c(4)), { kind: "unrendered", offer: true });
  assert.equal(L.audioState({ ...book, render: { approved: false } }, c(4)).kind, "approval");
  assert.ok(L.waitsByItself({ kind: "queued" }));
  assert.ok(!L.waitsByItself({ kind: "unrendered" }));
  const chapters = [c(0, { audio_seconds: 5 }), c(1, { audio_seconds: 0 }), c(2)];
  assert.equal(L.chapterBeside(chapters, 0, 1).index, 2); // a chapter with nothing to read is passed over
  assert.equal(L.chapterBeside(chapters, 2, 1), null);
});

test("what the analysis costs, in the model's own currency", () => {
  const left = [{ attributed: false, chars: 1500 }, { attributed: true, chars: 9000 }];
  const deepseek = { currency: "CNY", per_1k_chars: 2, has_offpeak: true };
  assert.deepEqual(L.analysisCost(left, deepseek), { peak: 3, offpeak: 1.5, currency: "CNY" });
  const openai = { currency: "USD", per_1k_chars: 2, has_offpeak: false };
  assert.deepEqual(L.analysisCost(left, openai), { peak: 3, offpeak: null, currency: "USD" });
  assert.deepEqual([["CNY", 1.234], ["USD", 12.34], ["USD", 0.001], ["USD", 0]].map(([c, x]) => L.money(c, x)),
    ["¥1.23", "$12.3", "<$0.01", "$0.00"]);
});

test("speed: 0.75 to 2 in 0.05 steps", () => {
  assert.equal(L.validRate(0.5), 0.75);
  assert.equal(L.validRate(3), 2);
  assert.equal(L.validRate(1.234), 1.25);
  assert.equal(L.validRate("fast"), 1);
  assert.equal(L.rateText(1.5), "1.5×");
});

test("the listening place is restored even when the audio's length is not known", () => {
  assert.equal(L.restoreTarget(30, 100, 0), 30);
  assert.equal(L.restoreTarget(200, 100, 0), 99.5); // past the end: just before it
  assert.equal(L.restoreTarget(30, NaN, 80), 30); // the lines' length instead
  assert.equal(L.restoreTarget(90, NaN, 80), 79.5);
  assert.equal(L.restoreTarget(30, Infinity, 80), 30);
  assert.equal(L.restoreTarget(90, Infinity, 0), 90);
  assert.equal(L.restoreTarget(30, 0, 0), 30); // no length at all: not clamped
  assert.equal(L.restoreTarget(30, NaN, undefined), 30);
  assert.equal(L.restoreTarget(0.2, 0.3, 0), 0);
  for (const d of [NaN, Infinity, 0, -1, 100]) assert.ok(Number.isFinite(L.restoreTarget(30, d, NaN)));
});

test("previous and next line", () => {
  assert.equal(L.lineBefore(runs, 2.5), 0); // just into a line: the one before
  assert.equal(L.lineBefore(runs, 5), 1); // well into it: restart it
  assert.equal(L.lineAfter(runs, 2.5), 2);
  assert.equal(L.lineAfter(runs, 6.5), null);
  assert.equal(L.clock(3725), "1:02:05");
  assert.equal(L.minSec(3600), "60:00");
});

test("a run's place, counted in UTF-16", () => {
  const text = ["𠀀𠀀ab"]; // two astral characters: two code points, four UTF-16 units
  assert.deepEqual(L.runSpot({ key: "0", units: [{ key: "0.0", start: 2, end: 4 }] }, text), { paragraph: 0, offset: 4 });
  assert.equal(L.paragraphOf("12.3"), 12);
  assert.equal(L.paragraphOf("junk"), 0);
});

// --- the reader ---------------------------------------------------------------------------

test("reader settings: junk falls back, an old stored theme stops following the system", () => {
  const s = L.validSettings({ size: 99, mode: "sideways", theme: "sepia" });
  assert.equal(s.size, 40);
  assert.equal(s.mode, "pages");
  assert.equal(s.followSystem, false);
  assert.deepEqual(L.validSettings(null), L.DEFAULT_SETTINGS);
  assert.ok(L.changesLayout({ size: 20 }));
  assert.ok(!L.changesLayout({ theme: "dark" }));
});

test("colours: night turns a light theme dark, a dark theme stays", () => {
  const base = L.validSettings({});
  assert.equal(L.coloursOf({ ...base, followSystem: false, theme: "sepia", night: true }, false).name, "dark");
  assert.equal(L.coloursOf({ ...base, followSystem: false, theme: "black", night: true }, false).name, "black");
  assert.equal(L.coloursOf({ ...base, followSystem: true, theme: "light" }, true).name, "dark");
  assert.equal(L.coloursOf({ ...base, followSystem: true, theme: "green" }, false).name, "green");
});

const text = L.bookText({
  version: "0123456789abcdef",
  chapters: [
    { index: 0, heading: true, paragraphs: ["Ch one", "aaaa bbbb"] },
    { index: 1, heading: true, paragraphs: ["Ch two", "cccc Bbbb"] },
  ],
});

test("book text: sizes, places pulled in, progress and the slider", () => {
  assert.equal(text.sizes.total, 30);
  assert.deepEqual(L.pullIn(text.chapters, { chapter: 9, paragraph: 99, offset: 99 }), { at: 0, chapter: 0, paragraph: 1, offset: 9 });
  assert.equal(L.bookFraction(text.chapters, text.sizes, { chapter: 1, paragraph: 0, offset: 0 }), 0.5);
  assert.equal(L.percentOf(0.5), "50.0");
  assert.deepEqual(L.placeAtFraction(text.chapters, text.sizes, 0.5), { chapter: 1, paragraph: 0, offset: 0 });
  assert.equal(L.bookText({ version: "x", chapters: [] }), null);
  assert.equal(L.partCount(1000), 3);
});

test("search finds every match, case ignored", () => {
  const { hits, more } = L.searchBook(text.chapters, "bbbb");
  assert.equal(hits.length, 2);
  assert.equal(more, false);
  assert.equal(hits[1].match, "Bbbb");
  assert.equal(L.searchBook(text.chapters, "bbbb", 1).more, true);
});

test("bookmarks: one per paragraph, removal is kept until the laptop hears of it", () => {
  let list = L.setMark([], 0, 1, 100);
  list = L.setMark(list, 0, 1, 200);
  assert.equal(L.shownMarks(list, text.chapters).length, 1);
  list = L.removeMark(list, 0, 1, 300);
  assert.equal(L.shownMarks(list, text.chapters).length, 0);
  assert.equal(L.marksToSend(list).length, 1);
  assert.equal(L.excerpt("x".repeat(100)).length <= 41, true);
});

test("emptying the trash sends every listed book, at most 900 per request", async () => {
  const ids = Array.from({ length: 950 }, (_, n) => n.toString(16).padStart(12, "0"));
  const sent = [];
  await L.inBatches(ids, L.MAX_PER_REQUEST, async (b) => void sent.push(b), () => false);
  assert.deepEqual(sent.map((b) => b.length), [900, 50]);
  assert.deepEqual(sent.flat(), ids);
});

test("emptying in batches: a busy book (409) does not stop the later requests; other errors do", async () => {
  const busy = Object.assign(new Error("book_busy"), { status: 409 });
  const sent = [];
  await assert.rejects(
    L.inBatches(["a", "b", "c"], 2, async (b) => {
      sent.push(b);
      if (b[0] === "a") throw busy;
    }, (err) => err.status === 409),
    (err) => err === busy,
  );
  assert.deepEqual(sent, [["a", "b"], ["c"]]);
  const down = Object.assign(new Error("offline"), { status: 0 });
  const tried = [];
  await assert.rejects(
    L.inBatches(["a", "b", "c"], 2, async (b) => {
      tried.push(b);
      throw down;
    }, (err) => err.status === 409),
    (err) => err === down,
  );
  assert.deepEqual(tried, [["a", "b"]]);
});

test("jumpTarget: the Nth chapter's row, not counting the text before the first heading", () => {
  const thirty = Array(30).fill("chapter");
  assert.equal(L.jumpTarget("1", thirty), 0);
  assert.equal(L.jumpTarget(" 30 ", thirty), 29);
  assert.equal(L.jumpTarget("０１２", thirty), 11); // full-width digits
  assert.equal(L.jumpTarget("007", thirty), 6);
  for (const bad of ["", " ", "0", "31", "-1", "1.5", "1e1", "abc", "第3章", "3 4", "1234567"]) {
    assert.equal(L.jumpTarget(bad, thirty), null, bad);
  }
  const front = ["preamble", ...thirty];
  assert.equal(L.jumpCount(front), 30);
  assert.equal(L.jumpTarget("1", front), 1); // chapter 1 is the second row
  assert.equal(L.jumpTarget("30", front), 30);
  assert.equal(L.jumpTarget("31", front), null);
  assert.equal(L.jumpTarget("1", ["whole"]), 0); // a book without headings is one chapter
  assert.equal(L.jumpTarget("1", []), null);
  assert.equal(L.jumpTarget("1", ["preamble"]), null);
});

// --- importing a file ---------------------------------------------------------------------

test("an imported file's title is its name without the book extension", () => {
  for (const ext of ["txt", "epub", "docx", "html", "htm", "xhtml", "md", "markdown", "EPUB"]) {
    assert.equal(L.importTitle("雾港 1.5." + ext), "雾港 1.5");
  }
  assert.equal(L.importTitle("notes.pdf"), "notes.pdf");
  assert.equal(L.importTitle("a.txt.epub"), "a.txt");
  assert.equal(L.MAX_IMPORT_BYTES, 67108864);
});

test("the file name header is ASCII, at most 255 characters, and keeps the extension", () => {
  assert.equal(L.importFileName("雾 a.epub"), "%E9%9B%BE%20a.epub");
  const long = decodeURIComponent(L.importFileName("𠀀".repeat(300) + ".markdown"));
  assert.equal(Array.from(long).length, 255);
  assert.ok(long.endsWith("𠀀.markdown"));
  assert.equal(L.importFileName("x".repeat(300)).length, 255);
});

test("every import error has a text in all three languages, and none names a size", () => {
  globalThis.window = {};
  try {
    require("./i18n.js");
    for (const [lang, table] of Object.entries(globalThis.window.I18N)) {
      for (const code of ["unsupported", "damaged", "pdf", "mobi", "drm", "no_text", "too_large"]) {
        assert.ok(table["err." + code], lang + " " + code);
        assert.doesNotMatch(table["err." + code], /64/);
      }
    }
    assert.equal(Object.keys(globalThis.window.I18N).length, 3);
  } finally {
    delete globalThis.window;
  }
});

test("the model card's texts exist in all three languages, on the phone's page and in the panel", () => {
  const own = readFileSync(new URL("./models.js", import.meta.url), "utf8");
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const pages = ["./index.html", "./panel/index.html"].map((p) => readFileSync(new URL(p, import.meta.url), "utf8"));
  const used = [...own.matchAll(/data-i18n(?:-label)?="(\w+)"|\bt\("([\w.]+)"|"((?:key|custom)[A-Z]\w+)"/g)].map((m) => m[1] || m[2] || m[3]);
  assert.ok(used.length > 50);
  for (const [i, base] of ["./i18n.js", "./panel/panel-i18n.js"].entries()) {
    globalThis.window = {};
    try {
      for (const file of [base, "./models-i18n.js"]) {
        delete require.cache[require.resolve(file)];
        require(file);
      }
      const tables = globalThis.window.I18N;
      const inPage = [...pages[i].matchAll(/data-i18n(?:-label)?="(\w+)"/g)].map((m) => m[1]);
      const inApp = i === 0 ? [...app.matchAll(/\bt\("([\w.]+)"[,)]/g)].map((m) => m[1]) : [];
      for (const [lang, table] of Object.entries(tables)) {
        for (const key of [...used, ...inPage, ...inApp]) assert.ok(key in table, `${base} ${lang} ${key}`);
        assert.deepEqual(Object.keys(table).sort(), Object.keys(tables.en).sort());
      }
    } finally {
      delete globalThis.window;
    }
  }
});

// --- the look: in step with the app ----------------------------------------------------------

// The app's own modules say what is right; Node reads their types away.
const app = (name) => import(new URL(`../app/src/${name}.ts`, import.meta.url));
const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const [T, look, reading, paths, shelfOfApp, lines, chaptersOfApp] = await Promise.all(
  ["tokens", "look", "reader", "iconPaths", "shelf", "spokenLines", "chapters"].map(app),
);
const kebab = (key) => key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
const TITLES = ["Harbour Letters", "\u96fe\u6e2f\u6765\u4fe1", "\u8336\u8def", "A", "", "\u4e09\u4f53\uff1a\u4e00\u4e2a\u5f88\u957f\u5f88\u957f\u5f88\u957f\u7684\u4e66\u540d\u6545\u4e8b", "Mixed \u4e2d\u6587 2", "\u96fe\u6e2f\u706f\u5854\u6765\u4fe1\u96c6 \u4f5c\u8005\uff1a\u67d0\u67d0", "\u4f5c\u8005\uff1a\u67d0\u67d0", "\u300a1984\u300b", "\u300a\u300b", "\u4e00\u00b7\u4e8c\u00b7\u4e09"];

/** Every block with exactly this selector, as { name: value }. */
function blocks(css, selector) {
  const start = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`(?:^|\\n) *${start} \\{([^}]*)\\}`, "g"))].map((m) =>
    Object.fromEntries([...m[1].matchAll(/([\w-]+): *([^;]+);/g)].map((d) => [d[1], d[2].trim()])),
  );
}

function tokensOf(mode) {
  const out = { "color-scheme": mode };
  for (const [key, value] of Object.entries(mode === "dark" ? T.DARK : T.LIGHT)) out["--" + kebab(key)] = value;
  T.CAST_COLOURS.forEach((c, i) => {
    out[`--cast-${i}`] = c[mode].wash;
    out[`--cast-${i}-ink`] = c[mode].ink;
  });
  out["--narrator"] = T.NARRATOR[mode].wash;
  out["--narrator-ink"] = T.NARRATOR[mode].ink;
  return out;
}

test("the page has the app's tokens, light and dark, and the panel has them too", () => {
  const page = read("./style.css");
  assert.deepEqual(blocks(page, ":root, .light"), [tokensOf("light")]);
  assert.deepEqual(blocks(page, ':root:not([data-theme="light"])'), [tokensOf("dark")]); // the device's
  assert.deepEqual(blocks(page, ':root[data-theme="dark"], .dark'), [tokensOf("dark")]); // the choice
  const panel = blocks(read("./panel/panel.css"), ":root");
  assert.equal(panel.length, 2);
  for (const [i, mode] of ["light", "dark"].entries()) {
    const { "color-scheme": _, ...want } = tokensOf(mode);
    for (const [key, value] of Object.entries(want)) assert.equal(panel[i][key], value, `panel ${mode} ${key}`);
  }
});

test("shape, sizes and the cover's colours are the app's", () => {
  const own = blocks(read("./style.css"), ":root")[0]; // the one after it is a wide screen's
  for (const [key, value] of Object.entries(T.radius)) assert.equal(own["--radius-" + kebab(key)], value + "px", key);
  for (const [key, value] of Object.entries(T.size)) assert.equal(parseFloat(own["--size-" + kebab(key)]) * 16, value, key);
  assert.equal(own["--touch"], T.TOUCH + "px");
  assert.equal(own["--page"], T.space.page + "px"); // the phone's: a wide screen has more
  assert.equal(own["--gap"], T.space.gap + "px");
  assert.equal(own["--cover-ink"], T.COVER_INK);
  assert.equal(own["--cover-line"], T.COVER_LINE);
});

/** The colours of a reader theme on the page: the mode's own, then what the theme changes. */
function readerTokens(name) {
  const dark = name === "dark" || name === "black";
  return { ...tokensOf(dark ? "dark" : "light"), ...blocks(read("./style.css"), "#view-read.theme-" + name)[0] };
}
const ROLES = { background: "paper", surface: "surface", text: "ink", muted: "muted", border: "rule", control: "control", selected: "selected", "accent-ink": "accent", accent: "fill", "on-accent": "onFill", "accent-soft": "wash", "switch-off": "knob", warn: "warn", "sheet-edge": "edge" };

test("the reader's themes are worked out as in the app", () => {
  assert.deepEqual(Object.keys(L.READER_THEMES), Object.keys(reading.READER_THEMES));
  for (const [name, colours] of Object.entries(reading.READER_THEMES)) {
    const want = look.lookOf({ ...colours, dark: name === "dark" || name === "black" });
    const got = readerTokens(name);
    for (const [ours, theirs] of Object.entries(ROLES)) assert.equal(got["--" + ours], want[theirs], `${name} ${ours}`);
  }
});

function contrast(a, b) {
  const light = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [high, low] = [light(a), light(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

test("text reaches 4.5:1 on everything it is set on, light, dark and in every reader theme", () => {
  const grounds = {
    text: ["background", "surface", "control", "selected", "accent-soft"],
    muted: ["background", "surface", "control"],
    "accent-ink": ["background", "surface", "accent-soft"],
    warn: ["background", "surface", "control", "warn-soft"],
    "on-accent": ["accent"],
  };
  const pages = { light: tokensOf("light"), dark: tokensOf("dark") };
  for (const name of Object.keys(L.READER_THEMES)) pages[name] = readerTokens(name);
  const low = [];
  for (const [page, c] of Object.entries(pages)) {
    for (const [ink, on] of Object.entries(grounds))
      for (const ground of on) {
        const got = contrast(c["--" + ink], c["--" + ground]);
        if (got < 4.5) low.push(`${page}: ${ink} on ${ground} ${got.toFixed(2)}`);
      }
    for (const who of ["narrator", ...T.CAST_COLOURS.map((_, i) => "cast-" + i)]) {
      const got = contrast(c[`--${who}-ink`], c["--" + who]);
      if (got < 4.5) low.push(`${page}: the initial of ${who} ${got.toFixed(2)}`);
    }
    // A toast is the page turned over.
    if (contrast(c["--background"], c["--text"]) < 4.5) low.push(`${page}: a toast`);
  }
  assert.deepEqual(low, []);
});

test("what the voice reads is marked in the app's colours", () => {
  assert.deepEqual(L.ACCENT_SOFT, { light: T.LIGHT.accentSoft, dark: T.DARK.accentSoft });
  for (const [name, { background, text }] of Object.entries(L.READER_THEMES)) {
    const dark = name === "dark" || name === "black";
    const page = look.lookOf({ background, text, dark });
    for (const speaker of ["narrator", "lin", "yan", "zhou", "a-long-id-7"])
      for (const colours of [true, false]) {
        const own = colours && speaker !== "narrator";
        const wash = own ? T.castColour(speaker, dark).wash : L.ACCENT_SOFT[dark ? "dark" : "light"];
        const got = L.markColours({ dark, paper: background, ink: text }, wash);
        assert.deepEqual(got, look.markColours(page, speaker, colours), `${name} ${speaker} ${colours}`);
        assert.ok(contrast(text, got.now) >= 4.5, `${name} ${speaker}`);
      }
  }
});

test("a character keeps one colour, on the page and in the app", () => {
  for (const id of ["narrator", "", "lin", "yan", "zhou", "guard-3", "\u6797\u665a"]) {
    const name = L.castName(id);
    const want = T.castColour(id, false).wash;
    assert.equal(tokensOf("light")["--" + name], want, id);
  }
  for (const name of ["Lin", "\u6797\u665a", " x", "", "\ud83d\ude42 smile"]) assert.equal(L.initialOf(name), T.initialOf(name));
  const css = read("./style.css");
  T.CAST_COLOURS.forEach((_, i) => assert.equal(blocks(css, ".avatar.cast-" + i)[0].background, `var(--cast-${i})`));
});

test("a made cover is the app's: its colour, how the title is set, and the lines at its foot", () => {
  for (const title of TITLES) {
    assert.equal(L.coverColour(title), shelfOfApp.coverColour(title), title);
    const set = shelfOfApp.coverTitle(title);
    assert.deepEqual(L.coverTitle(title), set, title);
    for (const width of [48, 68, 110, 140]) {
      const height = Math.round(width * 1.4);
      const { lines: at } = shelfOfApp.coverMeasures(set, width, height);
      const want = at.length ? (at[at.length - 1] + 0.5) / height : 0;
      assert.ok(Math.abs(L.coverField(set, width) - want) < 1e-9, `${title} ${width}`);
    }
  }
});

test("the player cuts a chapter into lines and stretches as the app does", () => {
  const say = (start, end, speaker, text) => ({ key: `${start}`, start, end, voice: speaker, text, units: [{ key: `${start}`, kind: "speech", speaker, fixed: false, start: 0, end: text.length }] });
  const long = say(2.5, 9, "narrator", "\u6d77\u4e0a\u8d77\u96fe\u4e86\u3002".repeat(30));
  const runs = [say(0, 2, "narrator", "The harbour was quiet."), long, say(9.4, 11, "lin", "Who is there?"), say(11.2, 12, "yan", "Me!")];
  assert.deepEqual(L.beatsOf(runs), lines.beatsOf(runs));
  const beats = L.beatsOf(runs);
  assert.ok(beats.length > runs.length); // the long line is shown in pieces
  for (const time of [-1, 0, 2.4, 5, 9.4, 11.5, 60]) assert.equal(L.beatAt(beats, time), lines.beatAt(beats, time));
  assert.deepEqual(L.stretches(runs, 12), lines.stretches(runs, 12));
  assert.deepEqual(L.stretches([], 12), lines.stretches([], 12));
});

test("the chapter list reads as in the app: the number in its own column", () => {
  const chapters = [
    { kind: "preamble", title: "" },
    { kind: "chapter", title: "\u7b2c\u4e00\u7ae0 \u706f\u5854" },
    { kind: "chapter", title: "\u7b2c\u4e8c\u56de" },
    { kind: "chapter", title: "Chapter 3: The door" },
    { kind: "chapter", title: "\u7b2c\u4e00\u7ae0 \u53c8\u4e00\u5377" },
    { kind: "part", title: "Notes" },
    { kind: "chapter", title: "\u516d\u00b7\u4e24\u53ea\u94c1\u76d2" },
    { kind: "chapter", title: "7. \u6f6e\u6c34" },
    { kind: "chapter", title: "8.5 \u500d" },
    { kind: "chapter", title: "9\u2014\u20142" },
    { kind: "chapter", title: "Chapter 10.5" },
    { kind: "chapter", title: "\u7b2c\u5341\u4e00\u7ae0\uff0e\u6f6e\u6c34" },
  ];
  const nameOf = (c) => c.title || "Before";
  assert.deepEqual(L.chapterLines(chapters, nameOf), chaptersOfApp.chapterLines(chapters, nameOf));
  assert.equal(L.chapterLines(chapters, nameOf)[1].name, "\u706f\u5854");
  for (const n of ["\u4e00\u767e\u96f6\u4e09", "\u5341\u4e8c", "\u4e24\u5343", "\u4e00\u4e8c\u3007", "\uff11\uff12", "\u5341\u767e", "x", ""]) assert.equal(L.chineseNumber(n), chaptersOfApp.chineseNumber(n), n);
});

test("the icons are the app's, and each one asked for exists", () => {
  for (const [name, path] of Object.entries(L.ICONS)) assert.equal(path, paths.ICONS[name], name);
  assert.deepEqual([...L.FILLED].sort(), [...paths.FILLED].sort());
  assert.deepEqual([...L.SOLID].sort(), [...paths.SOLID].sort());
  const html = read("./index.html");
  const js = read("./app.js");
  const used = [...html.matchAll(/data-icon="(\w+)"/g), ...js.matchAll(/\bicon\("(\w+)"\)/g), ...js.matchAll(/iconOnly\([^;]*?, "(\w+)",/g)].map((m) => m[1]);
  assert.ok(used.length > 40);
  for (const name of used) assert.ok(name in L.ICONS, name);
});

test("icons are drawn, not typed, and a control with an icon alone has a label", () => {
  const html = read("./index.html");
  const typed = /[\u2190-\u21ff\u25a0-\u25ff\u2600-\u27bf\u2261\u22ef\u266a\u00d7\u2039\u203a]/;
  assert.doesNotMatch(html, typed);
  assert.ok(!typed.test(read("./app.js").replace(/^\s*\/\/.*$/gm, "").replace('+ "\u00d7"', "")), "app.js"); // a speed is "1.5\u00d7"
  // A round button of the page: a label of its own, or one that app.js sets.
  const byScript = ["back", "shelf-view", "bar-toggle", "read-mark", "panel-toggle", "mini-toggle"];
  for (const [tag] of html.matchAll(/<(?:button|a)\b[^>]*class="(?:round|bare|disc)[^>]*>/g)) {
    const id = /\bid="([\w-]+)"/.exec(tag)?.[1];
    assert.ok(/data-i18n-label=/.test(tag) || byScript.includes(id), tag);
  }
  assert.doesNotMatch(html, /\sstyle="|<style|<script(?![^>]*\bsrc=)/); // the server's content policy refuses them
});

test("a row of choices says what it chooses", () => {
  const html = read("./index.html");
  const rows = [...html.matchAll(/<div\b[^>]*class="(?:segs|swatches)"[^>]*>/g)].map(([tag]) => tag);
  assert.ok(rows.length > 10);
  for (const tag of rows) {
    if (tag.includes('role="tablist"')) continue; // its tabs name themselves
    assert.match(tag, /role="group"/);
    const by = /aria-labelledby="([\w-]+)"/.exec(tag)?.[1];
    if (by) assert.equal(html.split(`id="${by}"`).length, 2, tag);
    else assert.match(tag, /data-i18n-label=/);
  }
});

test("the style sheets take their colours from the tokens", () => {
  const css = read("./style.css");
  // Kept: the swatches (each shows its own theme) and the shade under a picture's button.
  const rest = css
    .replace(/\n *(?::root|\.light|\.dark|#view-read\.theme-)[^{]*\{[^}]*\}/g, "")
    .replace(/\n\.swatch\.swatch-[^\n]*/g, "")
    .replace(/background: rgba\(0, 0, 0, \.45\)/, "");
  assert.doesNotMatch(rest, /#[0-9a-fA-F]{3,8}\b(?![^{]*\{)|rgba?\(/);
  for (const [name, { background, text }] of Object.entries(L.READER_THEMES)) {
    const [swatch] = blocks(css, ".swatch.swatch-" + name);
    assert.deepEqual([swatch.background, swatch.color], [background, text], name);
  }
  // What a sheet uses is defined: by a sheet, or by the script.
  const js = read("./app.js");
  for (const [file, ...with_] of [["./style.css"], ["./models.css", "./style.css"], ["./models.css", "./panel/panel.css"], ["./panel/panel.css"]]) {
    const all = [file, ...with_].map(read).join("\n") + js.replace(/"(--[\w-]+)"/g, "$1:");
    for (const [, name] of read(file).matchAll(/var\((--[\w-]+)/g)) assert.ok(new RegExp(name + " *:").test(all), `${file} with ${with_}: ${name}`);
  }
});

test("the choice of light and dark: anything else is automatic", () => {
  assert.deepEqual(L.THEMES, ["auto", "light", "dark"]);
  assert.equal(L.validTheme("dark"), "dark");
  for (const odd of [null, "", "blue", 3]) assert.equal(L.validTheme(odd), "auto");
});
