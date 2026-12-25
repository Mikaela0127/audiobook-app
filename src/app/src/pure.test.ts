import assert from "node:assert/strict";
import { test } from "node:test";

import {
  chapterModel,
  INTERRUPTION_MS,
  lasting,
  lineAfter,
  lineBefore,
  minSec,
  playingAfter,
  runIndexAt,
  sleepCheck,
  sleepFor,
  sleepLeft,
} from "./follow.ts";
import { bookTitle, importHeaders } from "./importing.ts";
import { beside, bytes, clock, neighbours, runAt,
  speakerAt, speakerName } from "./format.ts";
import {
  AUTO_DEFAULT,
  autoTargets,
  migrateChapterTimes,
  moved,
  paragraphOf,
  paragraphStart,
  parseAuto,
  reconcile,
  validLocalPosition,
  validPosition,
  validText,
} from "./offline.ts";
import { normaliseServer, parsePairLink } from "./pairing.ts";
import * as N from "./navstate.ts";
import {
  continueEntry,
  COVER_COLOURS,
  coverColour,
  DEFAULT_PREFS,
  isNew,
  lastRead,
  newAudio,
  percent,
  progressOf as shelfProgress,
  searchEntries,
  sortEntries,
  validOpened,
  validPrefs,
  type ShelfEntry,
} from "./shelf.ts";
import { bookStage, jumpCount, jumpTarget, productionOf, studioBusy, studioGroup, studioStage } from "./studio.ts";
import type { Book, Production } from "./types.ts";
import {
  asPosition,
  bookIndex,
  BOOKMARK_BATCH,
  bookmarkRemoved,
  bookmarksAfterExchange,
  bookmarkSet,
  bookmarksIn,
  bookmarksToggled,
  bookmarksToSend,
  chapterNumber,
  chapterPosition,
  charsBefore,
  clampPlace,
  earlyMoveStands,
  excerpt,
  firstPlace,
  fractionAt,
  hasBookmarkIn,
  layoutOf,
  lineHeightFor,
  lineHeightStyle,
  lineOf,
  linesOf,
  movedElsewhere,
  pageOf,
  pagesOf,
  paragraphCount,
  paragraphLength,
  paragraphsInView,
  paragraphsOnPage,
  PART_PARAGRAPHS,
  partAfter,
  partBefore,
  partEnd,
  partOf,
  partStart,
  percentText,
  placeAtFraction,
  placeAtScroll,
  placeOf,
  placeOfPage,
  progressOf,
  samePlace,
  scrollOffsetFor,
  scrollTopOf,
  SEARCH_LIMIT,
  searchBook,
  shouldStore,
  tapZone,
  turnPage,
  validBookmarks,
  validServerBookmarks,
  visibleBookmarks,
  type Bookmark,
  type Part,
} from "./reader.ts";

const TOKEN = "a".repeat(43);

test("pairing link from the QR code", () => {
  assert.deepEqual(parsePairLink(`https://Laptop.example.ts.net:8443/#pair=${TOKEN}`), {
    server: "https://laptop.example.ts.net:8443",
    token: TOKEN,
  });
  assert.equal(parsePairLink(`http://host:8443/#pair=${TOKEN}`), null); // not https
  assert.equal(parsePairLink(`https://host/x#pair=${TOKEN}`), null); // a path
  assert.equal(parsePairLink(`https://user@host/#pair=${TOKEN}`), null); // user info
  assert.equal(parsePairLink(`https://host/#pair=short`), null);
  assert.equal(parsePairLink(`https://host/#pair=${TOKEN}&x=1`), null);
  assert.equal(parsePairLink("hello"), null);
});

test("server address", () => {
  assert.equal(normaliseServer(" https://host.example:443/ "), "https://host.example:443");
  assert.equal(normaliseServer("https://host:0"), null);
  assert.equal(normaliseServer("https://host:70000"), null);
  assert.equal(normaliseServer("https://-bad.example"), null);
  assert.equal(normaliseServer("https://host?x"), null);
});

test("clock", () => {
  assert.equal(clock(0), "0:00");
  assert.equal(clock(61.4), "1:01");
  assert.equal(clock(3725), "1:02:05");
});

const lines = {
  names: { a: "甲", b: "乙" },
  runs: [
    { key: "1.0", start: 0, end: 2, voice: "narrator", text: "x", units: [] },
    { key: "1.1", start: 2.5, end: 4, voice: "a", text: "y", units: [] },
    { key: "2.0", start: 4.2, end: 6, voice: "b", text: "z", units: [] },
  ],
};

test("run at a time, including the gaps", () => {
  assert.equal(runAt(lines, -1), null);
  assert.equal(runAt(lines, 0)?.key, "1.0");
  assert.equal(runAt(lines, 2.2)?.key, "1.0"); // gap: still the last line
  assert.equal(runAt(lines, 2.5)?.key, "1.1");
  assert.equal(runAt(lines, 99)?.key, "2.0");
  assert.equal(runAt({ runs: [] }, 1), null);
});

test("speaker names", () => {
  assert.equal(speakerName(lines, "narrator", "N"), "N");
  assert.equal(speakerName(lines, "a+b", "N"), "甲+乙");
  assert.equal(speakerName(lines, "zz", "N"), "zz");
});

test("neighbours skip chapters without audio", () => {
  const ch = [
    { index: 0, audio_seconds: 10 },
    { index: 1, audio_seconds: 0 },
    { index: 2, audio_seconds: 30 },
    { index: 3, audio_seconds: null },
    { index: 4, audio_seconds: 5 },
  ];
  assert.deepEqual(neighbours(ch, 2), { prev: ch[0], next: ch[4] });
  assert.deepEqual(neighbours(ch, 0), { prev: null, next: ch[2] });
  assert.deepEqual(neighbours(ch, 9), { prev: null, next: null });
  // The chapter right beside one, which is the one passed over when it has no audio.
  assert.equal(beside(ch, 2, 1), ch[3]);
  assert.equal(beside(ch, 2, -1), ch[1]);
  assert.equal(beside(ch, 0, -1), null);
  assert.equal(beside(ch, 4, 1), null);
  assert.equal(beside(ch, 9, 1), null);
});

test("bytes", () => {
  assert.equal(bytes(512, "en"), "512 B");
  assert.equal(bytes(9542529, "en"), "9.1 MB");
});

// --- offline: positions and fetching ahead ---------------------------------------------

const at = (chapter: number, updated: number, synced = false) => ({
  chapter,
  paragraph: 2,
  offset: 0,
  seconds: 1.5,
  updated,
  synced,
});

test("a position needs every field in range", () => {
  assert.deepEqual(validPosition({ ...at(1, 9), extra: 1 }), {
    chapter: 1,
    paragraph: 2,
    offset: 0,
    seconds: 1.5,
    updated: 9,
  });
  assert.equal(validPosition({ ...at(1, 9), seconds: null })?.seconds, null);
  for (const bad of [null, "x", { ...at(1, 9), chapter: -1 }, { ...at(1, 9), paragraph: 1.5 },
                     { ...at(1, 9), seconds: -1 }, { ...at(1, 9), seconds: "3" }, { ...at(1, 9), updated: undefined }])
    assert.equal(validPosition(bad), null);
  assert.equal(validLocalPosition(at(1, 9, true))?.synced, true);
  assert.equal(validLocalPosition({ ...at(1, 9), synced: "yes" })?.synced, false);
});

test("a move on this phone is always later than what it replaces", () => {
  const place = { chapter: 3, paragraph: 4, seconds: 12.3456 };
  assert.deepEqual(moved(null, place, 1000.7), { ...place, offset: 0, seconds: 12.35, updated: 1000, synced: false });
  // The laptop's position came from a clock ahead of this phone's.
  assert.equal(moved(at(1, 5000, true), place, 1000).updated, 5001);
  assert.equal(moved(null, { ...place, seconds: null, offset: 7 }, 1).offset, 7);
});

test("reconcile: the laptop's answer is kept unless the user moved meanwhile", () => {
  const sent = at(1, 100);
  const server = { chapter: 2, paragraph: 0, offset: 0, seconds: null, updated: 200 };
  // The laptop had something newer (another device): take it.
  assert.deepEqual(reconcile(sent, sent, server), { ...server, synced: true });
  // The laptop kept ours (clock cut back or not): synced, with the laptop's time.
  assert.deepEqual(reconcile(sent, sent, { ...sent, updated: 90 }), { ...sent, updated: 90, synced: true });
  // The user moved while the request was under way.
  const later = at(1, 150);
  assert.equal(reconcile(sent, later, server), later);
  assert.equal(reconcile(null, later, server), later);
  // Nothing on the laptop: ours stays as it is (a refused one is not sent over and over).
  const held = at(1, 100, true);
  assert.equal(reconcile(held, held, null), held);
  assert.equal(reconcile(sent, sent, null), sent);
  assert.equal(reconcile(null, null, null), null);
  assert.deepEqual(reconcile(null, null, server), { ...server, synced: true });
  // The laptop has what the phone has: the same object, so nothing is stored or redrawn.
  const { synced: _s, ...wire } = held;
  assert.equal(reconcile(held, held, wire), held);
  assert.notEqual(reconcile(sent, sent, { ...wire }), sent); // not synced before: now it is
});

test("paragraph of a run key", () => {
  assert.equal(paragraphOf("12.3"), 12);
  assert.equal(paragraphOf("0.0"), 0);
  assert.equal(paragraphOf("x"), 0);
  assert.equal(paragraphOf(null), 0);
});

test("where a paragraph starts in the audio", () => {
  const runs = [
    { key: "0.0", start: 0 },
    { key: "2.0", start: 3.5 },
    { key: "2.1", start: 5 },
    { key: "5.0", start: 9 },
  ];
  assert.equal(paragraphStart(runs, 2), 3.5);
  assert.equal(paragraphStart(runs, 3), 9); // a paragraph with nothing read: the next one
  assert.equal(paragraphStart(runs, 9), 0);
  assert.equal(paragraphStart([], 1), 0);
});

test("auto-download setting", () => {
  assert.equal(parseAuto(null), AUTO_DEFAULT);
  assert.equal(parseAuto(""), AUTO_DEFAULT);
  assert.equal(parseAuto("0"), 0);
  assert.equal(parseAuto("10"), 10);
  assert.equal(parseAuto("4"), AUTO_DEFAULT);
});

test("chapters fetched ahead: the current one and the next N with audio", () => {
  const ch = [
    { index: 0, audio_seconds: 10 },
    { index: 1, audio_seconds: 20 },
    { index: 2, audio_seconds: 0 }, // nothing to read
    { index: 3, audio_seconds: 30 },
    { index: 4, audio_seconds: null }, // not rendered yet
    { index: 5, audio_seconds: 40 },
    { index: 6, audio_seconds: 50 },
  ];
  const idx = (list: { index: number }[]) => list.map((c) => c.index);
  assert.deepEqual(idx(autoTargets(ch, 1, new Set(), 2)), [1, 3, 5]);
  assert.deepEqual(idx(autoTargets(ch, 1, new Set([1, 5]), 2)), [3]);
  assert.deepEqual(idx(autoTargets(ch, 5, new Set(), 3)), [5, 6]);
  assert.deepEqual(idx(autoTargets(ch, 4, new Set(), 1)), [5, 6]); // from a chapter without audio
  assert.deepEqual(autoTargets(ch, 1, new Set(), 0), []);
  assert.deepEqual(autoTargets(ch, 99, new Set(), 3), []);
});

test("old per-chapter times become one position per book", () => {
  const a = "a".repeat(12);
  const b = "b".repeat(12);
  const entries: [string, string | null][] = [
    [`pos:${a}:2`, "30.5"],
    [`pos:${a}:7`, "5"],
    [`pos:${b}:4`, "9"],
    [`pos:${b}:1`, "77"],
    ["pos:nope:1", "3"],
    [`pos:${b}:9`, "abc"],
    ["lang", "en"],
  ];
  assert.deepEqual(migrateChapterTimes(entries, { id: a, index: 2 }), {
    [a]: { chapter: 2, paragraph: 0, seconds: 30.5 }, // played last
    [b]: { chapter: 4, paragraph: 0, seconds: 9 }, // furthest
  });
  assert.deepEqual(migrateChapterTimes(entries, null)[a], { chapter: 7, paragraph: 0, seconds: 5 });
  assert.deepEqual(migrateChapterTimes([], null), {});
});

test("book text shape", () => {
  const v = "0123456789abcdef";
  assert.equal(validText({ version: v, chapters: [{ index: 0, heading: true, paragraphs: ["x"] }] }), true);
  assert.equal(validText({ version: v, unchanged: true }), false);
  assert.equal(validText({ version: "x", chapters: [] }), false);
  assert.equal(validText({ version: v, chapters: [{ index: 0 }] }), false);
  assert.equal(validText(null), false);
});

// --- follow-along: text pieces, lines, tags, sleep -------------------------------------

const unit = (key: string, speaker: string, start?: number, end?: number) => ({
  key,
  kind: speaker === "narrator" ? "narration" : "quote",
  speaker,
  fixed: false,
  ...(start === undefined ? {} : { start, end }),
});
const run = (key: string, voice: string, start: number, text: string, units: ReturnType<typeof unit>[]) => ({
  key,
  voice,
  start,
  end: start + 1,
  text,
  units,
});

// Invented text. Paragraph 1 holds two characters outside the BMP (a rare kanji, an emoji).
const story = [
  "第三章 渡口",
  "𠮷野抬頭：「下雨了🌧。」她笑了。",
  "「走吧。」——（完）",
  "風停了，船還沒有來。",
  "",
  "他說：「再等等。」",
];
const told = [
  run("0.0", "narrator", 0, "第三章 渡口", [unit("0.0", "narrator", 0, 6)]),
  run("1.0", "narrator", 2, "𠮷野抬頭：", [unit("1.0", "narrator", 0, 5)]),
  run("1.1", "a", 4, "下雨了🌧。", [unit("1.1", "a", 5, 12)]),
  run("1.2", "narrator", 6, "她笑了。", [unit("1.2", "narrator", 12, 16)]),
  run("2.0", "a", 8, "走吧。", [unit("2.0", "a", 0, 5)]),
  run("3.0", "narrator", 10, "風停了，船還沒有來。", [unit("3.0", "narrator")]), // no span
  // A quote the narrator reads (a minor character without a voice of their own).
  run("5.0", "narrator", 12, "他說：再等等。", [unit("5.0", "narrator", 0, 3), unit("5.1", "b", 3, 9)]),
  run("9.0", "a", 14, "不在這一章。", [unit("9.0", "a", 0, 2)]), // a paragraph the text lacks
];
const shown = (m: ReturnType<typeof chapterModel>) =>
  m.paragraphs.map((p) => p.pieces.map((x) => [x.text, x.run, x.tag]));

test("a chapter's text cut into the pieces its lines read", () => {
  const m = chapterModel(told, story);
  assert.deepEqual(shown(m), [
    [["第三章 渡口", 0, null]],
    [
      ["𠮷野抬頭：", 1, null],
      ["「下雨了🌧。」", 2, "a"], // cut by code points: the surrogate pairs stay whole
      ["她笑了。", 3, null],
    ],
    [
      ["「走吧。」", 4, "a"],
      ["——（完）", -1, null], // read by nobody: plain text
    ],
    [["風停了，船還沒有來。", 5, null]], // no span: the whole paragraph is its line
    [],
    [
      ["他說：", 6, null],
      ["「再等等。」", 6, null], // a character's words in the narrator's voice: no tag
    ],
  ]);
  assert.deepEqual(
    m.paragraphs.map((p) => p.pieces.map((x) => x.text).join("")),
    story,
  );
  assert.deepEqual(m.paragraphs.map((p) => p.number), [0, 1, 2, 3, 4, 5]);
  assert.equal(m.paragraphs[1].pieces[1].unit?.key, "1.1");
  assert.deepEqual(m.where, [[0], [1], [1], [1], [2], [3], [5], []]);
  assert.deepEqual(m.depth, [0, 0, 5 / 16, 12 / 16, 0, 0, 0, 0]);
});

test("spans that overlap, run past the end or are missing never lose or repeat text", () => {
  const text = "一二三四五六七八";
  const cut = (...spans: [number?, number?][]) =>
    chapterModel(
      spans.map(([from, to], i) => run(`0.${i}`, "narrator", i, "", [unit(`0.${i}`, "narrator", from, to)])),
      [text],
    ).paragraphs[0].pieces.map((x) => [x.text, x.run]);
  assert.deepEqual(cut([0, 4], [2, 6], [7, 99], [20, 30], [-3, 1], [6, 5]), [
    ["一", 4], // starts before the paragraph: from its start
    ["二三四", 0], // what the one before left of it
    ["五六", 1],
    ["七", -1],
    ["八", 2], // ends past the paragraph: to its end
  ]);
  assert.deepEqual(cut([4, 8], [0, 4]), [["一二三四", 1], ["五六七八", 0]]); // in text order
  assert.deepEqual(cut([0, 4], [1.5, 3]), [[text, 0]]); // not a span: as if it had none
  assert.deepEqual(cut([0, 4], [undefined, undefined]), [[text, 0]]);
  // Whatever the spans, the paragraph comes out whole.
  let seed = 7;
  const next = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let round = 0; round < 200; round++) {
    const spans = Array.from({ length: next(6) }, (): [number, number] => [next(14) - 3, next(14) - 3]);
    assert.equal(cut(...spans).map(([piece]) => piece).join(""), text);
  }
  assert.deepEqual(chapterModel([{ ...told[0], units: undefined as never }], ["x"]).where, [[]]);
});

test("one tag for pieces of the same speaker that follow each other", () => {
  const tags = (text: string, ...units: [string, number, number][]) =>
    chapterModel(
      units.map(([who, from, to], i) => run(`0.${i}`, who, i, "", [unit(`0.${i}`, who, from, to)])),
      [text],
    ).paragraphs[0].pieces.map((x) => x.tag);
  assert.deepEqual(tags("「好。」，「真的好。」", ["a", 0, 4], ["a", 5, 11]), ["a", null, null]);
  const parted = tags("「好。」她說，「真的好。」", ["a", 0, 4], ["narrator", 4, 7], ["a", 7, 13]);
  assert.deepEqual(parted, ["a", null, "a"]); // the narrator's words come between
  assert.deepEqual(tags("「好。」「不好。」", ["a", 0, 4], ["a+b", 4, 9]), ["a", "a+b"]);
});

test("lines that do not say where they lie in the text are shown as they are read", () => {
  // A chapter downloaded by an older version, the book's text on the phone: no unit has a
  // span. Every line still gets a piece of its own (to mark, to tap), not only the first
  // of each paragraph.
  const bare = told.map((r) => ({ ...r, units: r.units.map((u) => unit(u.key, u.speaker)) }));
  const m = chapterModel(bare, story);
  assert.deepEqual(shown(m)[1], [
    ["𠮷野抬頭：", 1, null],
    ["下雨了🌧。", 2, "a"],
    ["她笑了。", 3, null],
  ]);
  assert.deepEqual(shown(m)[5], [["他說：再等等。", 6, null]]); // one line, two units: one piece
  assert.deepEqual(m.where, [[0], [1], [1], [1], [2], [3], [5], []]);
  assert.deepEqual(m.depth.slice(1, 4), [0, 6 / 16, 12 / 16]);
  // One line of a paragraph without a span is enough for the whole paragraph.
  const mixed = told.map((r) => (r.key === "1.2" ? { ...r, units: [unit("1.2", "narrator")] } : r));
  assert.deepEqual(shown(chapterModel(mixed, story))[1], shown(m)[1]);
  assert.deepEqual(shown(chapterModel(mixed, story))[2], shown(chapterModel(told, story))[2]);
});

test("without the chapter's text, paragraphs are rebuilt from the runs", () => {
  const m = chapterModel(told);
  assert.deepEqual(m.paragraphs.map((p) => p.number), [0, 1, 2, 3, 5, 9]);
  assert.deepEqual(
    m.paragraphs.map((p) => p.pieces.map((x) => x.text).join("")),
    [
      "第三章 渡口",
      "𠮷野抬頭：下雨了🌧。她笑了。",
      "走吧。",
      "風停了，船還沒有來。",
      "他說：再等等。",
      "不在這一章。",
    ],
  );
  assert.deepEqual(m.paragraphs[1].pieces.map((x) => [x.run, x.tag]), [[1, null], [2, "a"], [3, null]]);
  assert.deepEqual(m.where, [[0], [1], [1], [1], [2], [3], [4], [5]]);
  assert.equal(m.depth[2], 6 / 16);
  assert.deepEqual(chapterModel([]), { paragraphs: [], where: [], depth: [] });
});

test("current line, previous line and next line", () => {
  const runs = [{ start: 0.5 }, { start: 10 }, { start: 20 }];
  assert.deepEqual([0, 0.5, 9.99, 10, 99].map((t) => runIndexAt(runs, t)), [-1, 0, 0, 1, 2]);
  assert.equal(runIndexAt([], 3), -1);
  assert.equal(lineBefore(runs, 0), null); // nothing has started
  assert.equal(lineBefore(runs, 1), 0); // the first line can only start again
  assert.equal(lineBefore(runs, 12.5), 1); // well into the line: its start
  assert.equal(lineBefore(runs, 12), 0); // 2 s in is not yet "more than 2 s"
  assert.equal(lineBefore(runs, 10.01), 0); // pressed again right after: the line before
  assert.equal(lineAfter(runs, 0), 0);
  assert.equal(lineAfter(runs, 10.01), 2);
  assert.equal(lineAfter(runs, 25), null);
  assert.equal(lineAfter([], 1), null);
});

test("the speaker read at a time, for the mini player", () => {
  const unit = (speaker: string) => ({ key: "0.0", kind: "speech", speaker, fixed: false });
  const runs = [
    { key: "0.0", voice: "narrator", text: "", start: 1, end: 5, units: [unit("narrator")] },
    { key: "1.0", voice: "yan", text: "", start: 5, end: 9, units: [unit("yan")] },
    { key: "2.0", voice: "lin-wan", text: "", start: 9, end: 12, units: [] },
  ];
  assert.deepEqual([0, 1, 4.9, 5, 9, 99].map((s) => speakerAt({ runs }, s)), [
    "narrator", "narrator", "narrator", "yan", "lin-wan", "lin-wan",
  ]);
  assert.equal(speakerAt({ runs: [] }, 3), "narrator");
});

test("sleep timer", () => {
  assert.deepEqual(sleepFor(30, 1000), { kind: "time", at: 1_801_000, minutes: 30 });
  assert.deepEqual(sleepFor("chapter", 1000), { kind: "chapter" });
  assert.deepEqual(sleepFor("off", 1000), { kind: "off" });
  assert.deepEqual(sleepFor(7, 1000), { kind: "off" }); // not one of the choices
  const timed = sleepFor(15, 0);
  const at = 900_000;
  assert.equal(sleepCheck(timed, at - 1, 0, false), "wait");
  assert.equal(sleepCheck(timed, at, 0, false), "pause"); // playing all along
  assert.equal(sleepCheck(timed, at, at, false), "pause"); // started just in time
  assert.equal(sleepCheck(timed, at + 5 * 3_600_000, 0, false), "pause"); // found out late: still stops
  // Up between two chapters: it stays set until the next one is there to be stopped.
  assert.equal(sleepCheck(timed, at + 2000, 0, true), "wait");
  assert.equal(sleepCheck(timed, at + 3000, 0, false), "pause");
  // Paused by the listener when it ran out: over at once, and nothing is stopped,
  // however soon they play again.
  assert.equal(sleepCheck(timed, at, null, false), "lapse");
  assert.equal(sleepCheck(timed, at + 20_000, at + 19_500, false), "lapse");
  assert.equal(sleepCheck(timed, at + 3_600_000, at + 3_599_000, false), "lapse");
  assert.equal(sleepCheck(timed, at - 1, null, false), "wait"); // paused, but not up yet
  assert.equal(sleepCheck({ kind: "chapter" }, at, 0, false), "wait");
  assert.equal(sleepCheck({ kind: "off" }, at, 0, false), "wait");
  // What it is set against: playing that a short silence nobody asked for does not end.
  const heard = playingAfter(null, true, 1000, null);
  assert.deepEqual(heard, { since: 1000, silent: null });
  assert.deepEqual(playingAfter(heard, true, 5000, null), heard);
  assert.equal(playingAfter(heard, false, 5000, "listener"), null); // paused in the app: over at once
  assert.equal(playingAfter(heard, false, 5000, "chapter"), heard); // the next chapter is on its way
  const silent = playingAfter(heard, false, 5000, null); // a call, perhaps
  assert.deepEqual(silent, { since: 1000, silent: 5000 });
  assert.deepEqual(playingAfter(silent, false, 6000, null), silent);
  assert.deepEqual(playingAfter(silent, true, 5000 + INTERRUPTION_MS, null), heard); // it went on by itself
  assert.deepEqual(playingAfter(silent, true, 5001 + INTERRUPTION_MS, null), { since: 65_001, silent: null });
  assert.equal(lasting(silent, 5000 + INTERRUPTION_MS), silent);
  assert.equal(lasting(silent, 5001 + INTERRUPTION_MS), null); // the listener's after all
  assert.equal(lasting(heard, 9_000_000), heard);
  assert.equal(lasting(null, 0), null);
  assert.equal(playingAfter(null, false, 1000, null), null);
  assert.equal(sleepLeft(timed, 500), 900);
  assert.equal(sleepLeft(timed, at - 999), 1);
  assert.equal(sleepLeft(timed, at + 5), 0);
  assert.equal(sleepLeft({ kind: "chapter" }, 0), 0);
  assert.equal(minSec(sleepLeft(sleepFor(60, 0), 0)), "60:00");
  assert.equal(minSec(61), "1:01");
});

// --- reader: line heights (the settings themselves: readersettings.test.ts) ------------------

test("line heights", () => {
  assert.equal(lineHeightFor(20, "normal"), 36);
  assert.equal(lineHeightFor(16, "tight", 3), 24);
  assert.equal(lineHeightFor(18, "loose"), 38); // 37.8: a whole pixel
  // On a 2.625x screen 36 would be 94.5 pixels: 95 it is, in layout units.
  assert.ok(Math.abs(lineHeightFor(20, "normal", 2.625) * 2.625 - 95) < 1e-9);
  assert.equal(lineHeightFor(20, "normal", 0), 36);
});

test("the line height asked of the platform comes out as the whole pixels meant", () => {
  // Android: the style's number as a 32-bit float, times the screen's density, rounded up.
  const drawn = (asked: number, ratio: number) => Math.ceil(Math.fround(Math.fround(asked) * Math.fround(ratio)));
  let over = 0;
  for (const ratio of [1, 1.5, 2, 2.25, 2.5, 2.625, 2.75, 3, 3.5, 4]) {
    // The text sizes, and larger ones as a heading has.
    for (const size of [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 26, 28, 29, 31, 32, 36, 40, 42, 52]) {
      for (const spacing of ["tight", "normal", "loose"] as const) {
        const height = lineHeightFor(size, spacing, ratio);
        const pixels = Math.round(height * ratio);
        assert.ok(Math.abs(height * ratio - pixels) < 1e-9);
        assert.equal(drawn(lineHeightStyle(height, ratio), ratio), pixels, `${size} ${spacing} at ${ratio}x`);
        assert.ok(height - lineHeightStyle(height, ratio) < 0.011); // nothing a layout would notice
        if (drawn(height, ratio) !== pixels) over++;
      }
    }
  }
  assert.ok(over > 0); // asked for as it is, some of them would be a pixel taller on every line
  assert.equal(lineHeightStyle(36), 35.99);
  assert.equal(lineHeightStyle(36, 0), 35.99);
});

// --- reader: the place, the one position, progress ---------------------------------------------

// Invented text. Chapter numbers (`index`) need not follow each other.
const novel = {
  chapters: [
    { index: 0, heading: false, paragraphs: ["楔子。", "夜裡起了霧。"] }, // 3 + 6 characters
    { index: 1, heading: true, paragraphs: ["第一章 渡口", "船來了，沒有人下船。", "", "Tea, then more TEA."] }, // 6 + 10 + 0 + 19
    { index: 5, heading: true, paragraphs: ["第二章 回程", "「走吧。」她說。"] }, // 6 + 8
  ],
};
const idx = bookIndex(novel);
const noBook = bookIndex({ chapters: [] });
const here = (chapter: number, paragraph: number, offset = 0) => ({ chapter, paragraph, offset });

test("the book as lengths", () => {
  assert.equal(idx.total, 58);
  assert.deepEqual(
    idx.chapters.map((c) => [c.index, c.heading, c.start, c.before]),
    [
      [0, false, 0, [0, 3, 9]],
      [1, true, 9, [0, 6, 16, 16, 35]],
      [5, true, 44, [0, 6, 14]],
    ],
  );
  assert.deepEqual([0, 1, 5, 2].map((c) => chapterPosition(idx, c)), [0, 1, 2, -1]);
  assert.deepEqual([paragraphCount(idx, 1), paragraphCount(idx, 9)], [4, 0]);
  assert.deepEqual([paragraphLength(idx, 1, 3), paragraphLength(idx, 1, 4), paragraphLength(idx, 9, 0)], [19, 0, 0]);
  assert.deepEqual([noBook.total, noBook.chapters.length], [0, 0]);
});

test("a place outside the text is pulled in", () => {
  assert.deepEqual(clampPlace(idx, here(1, 1, 4)), here(1, 1, 4));
  assert.deepEqual(clampPlace(idx, here(3, 1, 2)), here(0, 1, 2)); // no such chapter: the first one
  assert.deepEqual(clampPlace(idx, here(3, 9, 99)), here(0, 1, 6));
  assert.deepEqual(clampPlace(idx, here(5, 7, 3)), here(5, 1, 3)); // past the last paragraph
  assert.deepEqual(clampPlace(idx, here(1, 1, 99)), here(1, 1, 10)); // past the paragraph's end
  assert.deepEqual(clampPlace(idx, here(1, 2, 5)), here(1, 2, 0)); // an empty paragraph
  assert.deepEqual(clampPlace(idx, here(1, -2, 2.7)), here(1, 0, 2));
  assert.deepEqual(clampPlace(idx, { chapter: 1, paragraph: NaN, offset: undefined as never }), here(1, 0, 0));
  assert.deepEqual(clampPlace(noBook, here(3, 2, 1)), here(0, 0, 0));
  const bare = bookIndex({ chapters: [{ index: 4, heading: false, paragraphs: [] }] });
  assert.deepEqual(clampPlace(bare, here(4, 3, 2)), here(4, 0, 0)); // a chapter without text
  assert.deepEqual(firstPlace(idx), here(0, 0, 0));
  assert.deepEqual(firstPlace(bare), here(4, 0, 0));
});

test("the reader opens at the book's position", () => {
  assert.deepEqual(placeOf(idx, null), here(0, 0, 0));
  const heard = { chapter: 5, paragraph: 1, offset: 2, seconds: 31.5, updated: 9 };
  assert.deepEqual(placeOf(idx, heard), here(5, 1, 2));
  assert.deepEqual(placeOf(idx, { chapter: 9, paragraph: 0, offset: 0 }), here(0, 0, 0)); // the book was split anew
  assert.deepEqual(asPosition(here(5, 1, 2)), { chapter: 5, paragraph: 1, offset: 2, seconds: null });
  assert.equal(samePlace(here(1, 2, 3), here(1, 2, 3)), true);
  assert.equal(samePlace(here(1, 2, 3), here(1, 2, 4)), false);
});

test("the reading place: when a move in the reader is stored", () => {
  const heard = { chapter: 1, paragraph: 1, offset: 0, seconds: 12.5 }; // set by the player while followed
  // In the paragraph the audio was at, the place it stored stays.
  assert.equal(shouldStore(heard, here(1, 1, 0), false), false);
  assert.equal(shouldStore(heard, here(1, 1, 4), false), false);
  assert.equal(shouldStore(heard, here(1, 2, 0), false), true); // another paragraph
  assert.equal(shouldStore(heard, here(5, 1, 0), false), true); // another chapter
  const read = { chapter: 1, paragraph: 1, offset: 4, seconds: null }; // set by reading
  assert.equal(shouldStore(read, here(1, 1, 4), false), false);
  assert.equal(shouldStore(read, here(1, 1, 7), false), true); // further into the paragraph
  assert.equal(shouldStore(read, here(1, 3, 4), false), true);
  assert.equal(shouldStore(null, here(0, 0, 0), false), true); // the book had no position
  // While the reader follows the voice, the reading place is the player's.
  for (const stored of [heard, read, null]) assert.equal(shouldStore(stored, here(5, 1, 3), true), false);
});

test("a newer position from the laptop", () => {
  const opened = { chapter: 1, paragraph: 1, offset: 0 };
  assert.equal(movedElsewhere(opened, { chapter: 1, paragraph: 3, offset: 0 }), true);
  assert.equal(movedElsewhere(opened, { ...opened, offset: 5 }), true);
  assert.equal(movedElsewhere(opened, { ...opened }), false); // the laptop kept ours
  assert.equal(movedElsewhere(opened, null), false);
  assert.equal(movedElsewhere(null, opened), true);
  assert.equal(movedElsewhere(null, null), false);
});

test("a move made before the laptop answered on opening", () => {
  const opened = here(1, 1, 0);
  // The laptop had a newer place: a small move in the paragraph opened at is not stored over it.
  assert.equal(earlyMoveStands(opened, here(1, 1, 6), true), false);
  assert.equal(earlyMoveStands(opened, here(1, 1, 0), true), false);
  // A move out of that paragraph is the user's own: it stands, as it would have anyway.
  assert.equal(earlyMoveStands(opened, here(1, 2, 0), true), true);
  assert.equal(earlyMoveStands(opened, here(5, 1, 0), true), true);
  // Nothing newer on the laptop (or it could not be reached): every move stands.
  assert.equal(earlyMoveStands(opened, here(1, 1, 6), false), true);
});

test("progress: characters before a place, as a fraction, a percent and a chapter number", () => {
  assert.equal(charsBefore(idx, here(0, 0, 0)), 0);
  assert.equal(charsBefore(idx, here(1, 1, 4)), 19);
  assert.equal(charsBefore(idx, here(1, 3, 0)), 25);
  assert.equal(charsBefore(idx, here(1, 1, 99)), 25); // min(offset, length)
  assert.equal(charsBefore(idx, here(5, 1, 8)), 58);
  assert.equal(charsBefore(idx, here(3, 0, 0)), 0);
  assert.equal(fractionAt(idx, here(1, 1, 4)), 19 / 58);
  assert.equal(fractionAt(idx, here(5, 1, 8)), 1);
  assert.equal(fractionAt(noBook, here(0, 0, 0)), 0); // a book without text
  assert.equal(percentText(0), "0.0");
  assert.equal(percentText(19 / 58), "32.8");
  assert.equal(percentText(0.12345), "12.3");
  assert.equal(percentText(1), "100.0");
  assert.equal(percentText(1.2), "100.0"); // never above 100
  assert.equal(percentText(-0.5), "0.0");
  assert.equal(percentText(NaN), "0.0");
  assert.deepEqual(chapterNumber(idx, 0), { n: 1, total: 3 });
  assert.deepEqual(chapterNumber(idx, 5), { n: 3, total: 3 }); // its place in the text, not its index
  assert.deepEqual(chapterNumber(idx, 2), { n: 1, total: 3 });
  assert.deepEqual(chapterNumber(noBook, 0), { n: 0, total: 0 });
  assert.deepEqual(progressOf(idx, here(1, 1, 4)), { fraction: 19 / 58, percent: "32.8", n: 2, total: 3 });
  assert.deepEqual(progressOf(idx, here(5, 9, 99)), { fraction: 1, percent: "100.0", n: 3, total: 3 });
});

test("the slider: the place at a fraction of the book", () => {
  assert.deepEqual(placeAtFraction(idx, 0), here(0, 0, 0));
  assert.deepEqual(placeAtFraction(idx, 19 / 58), here(1, 1, 4));
  assert.deepEqual(placeAtFraction(idx, 0.5), here(1, 3, 4)); // 29 characters in
  assert.deepEqual(placeAtFraction(idx, 19.9 / 58), here(1, 1, 4)); // the largest that is not past it
  // Where one paragraph ends and the next begins it is the start of the next one, which
  // for a chapter's end is the next chapter and after an empty paragraph the one with text.
  assert.deepEqual(placeAtFraction(idx, 9 / 58), here(1, 0, 0));
  assert.deepEqual(placeAtFraction(idx, 25 / 58), here(1, 3, 0));
  assert.deepEqual(placeAtFraction(idx, 1), here(5, 1, 8)); // the end of the book
  assert.deepEqual(placeAtFraction(idx, 7), here(5, 1, 8));
  assert.deepEqual(placeAtFraction(idx, -1), here(0, 0, 0));
  assert.deepEqual(placeAtFraction(idx, NaN), here(0, 0, 0));
  // There and back: the slider shows a place's fraction, and letting go there leads to it.
  for (const c of novel.chapters)
    c.paragraphs.forEach((text, p) => {
      for (let offset = 0; offset <= text.length; offset++) {
        const place = here(c.index, p, offset);
        const back = placeAtFraction(idx, fractionAt(idx, place));
        assert.equal(charsBefore(idx, back), charsBefore(idx, place), JSON.stringify(place));
        assert.deepEqual(clampPlace(idx, back), back);
      }
    });
  const ending = bookIndex({
    chapters: [
      { index: 0, heading: false, paragraphs: ["ab"] },
      { index: 1, heading: false, paragraphs: [] },
    ],
  });
  assert.deepEqual(placeAtFraction(ending, 1), here(0, 0, 2)); // not in the chapter without text
  assert.deepEqual(placeAtFraction(noBook, 0.5), here(0, 0, 0));
  const bare = bookIndex({ chapters: [{ index: 4, heading: false, paragraphs: [] }] });
  assert.deepEqual(placeAtFraction(bare, 0.5), here(4, 0, 0));
});

// --- reader: search --------------------------------------------------------------------------

test("search: every occurrence, in the order of the book, with the text around it", () => {
  assert.deepEqual(searchBook(novel, ""), { hits: [], more: false });
  assert.deepEqual(searchBook(novel, " 　 "), { hits: [], more: false }); // only spaces: no search
  assert.deepEqual(searchBook(novel, "沒有這句"), { hits: [], more: false });
  // Latin letters match whatever their case; the snippet shows the text as it is.
  assert.deepEqual(searchBook(novel, "tea"), {
    hits: [
      { chapter: 1, paragraph: 3, offset: 0, before: "", match: "Tea", after: ", then more TEA." },
      { chapter: 1, paragraph: 3, offset: 15, before: ", then more ", match: "TEA", after: "." },
    ],
    more: false,
  });
  assert.deepEqual(searchBook(novel, "TEA").hits.map((h) => h.offset), [0, 15]);
  assert.deepEqual(searchBook(novel, "  渡口 ").hits, [
    { chapter: 1, paragraph: 0, offset: 4, before: "第一章 ", match: "渡口", after: "" },
  ]);
  // In the order of the book: the chapters as the text has them, then paragraphs, then places.
  assert.deepEqual(
    searchBook(novel, "。").hits.map((h) => [h.chapter, h.paragraph, h.offset]),
    [[0, 0, 2], [0, 1, 5], [1, 1, 9], [5, 1, 3], [5, 1, 7]],
  );
  // After an occurrence the search goes on behind its end.
  const laugh = { chapters: [{ index: 2, heading: false, paragraphs: ["哈哈哈哈哈"] }] };
  assert.deepEqual(searchBook(laugh, "哈哈").hits.map((h) => h.offset), [0, 2]);
  // Up to 12 characters before and 24 after.
  const row = "0123456789abcdefghij針klmnopqrstuvwxyz0123456789ABCDEFG";
  const long = { chapters: [{ index: 0, heading: false, paragraphs: [row] }] };
  assert.deepEqual(searchBook(long, "針").hits, [
    { chapter: 0, paragraph: 0, offset: 20, before: "89abcdefghij", match: "針", after: "klmnopqrstuvwxyz01234567" },
  ]);
});

test("search: case is ignored only where lowering it keeps the paragraph's length", () => {
  // The capital dotted I becomes two code units in lower case: this paragraph is compared as it is.
  const text = { chapters: [{ index: 0, heading: false, paragraphs: ["İstanbul TEA tea", "Plain TEA tea"] }] };
  assert.notEqual("İstanbul".toLowerCase().length, "İstanbul".length);
  assert.deepEqual(
    searchBook(text, "tea").hits.map((h) => [h.paragraph, h.offset, h.match]),
    [[0, 13, "tea"], [1, 6, "TEA"], [1, 10, "tea"]],
  );
  assert.deepEqual(
    searchBook(text, "TEA").hits.map((h) => [h.paragraph, h.offset, h.match]),
    [[0, 9, "TEA"], [1, 6, "TEA"], [1, 10, "tea"]],
  );
});

test("search: at most 200 results, and whether there are more", () => {
  const many = (n: number) => ({
    chapters: [
      { index: 0, heading: false, paragraphs: Array.from({ length: n - 3 }, (_, i) => `第${i}句有雨。`) },
      { index: 1, heading: false, paragraphs: ["雨雨雨"] },
    ],
  });
  assert.equal(SEARCH_LIMIT, 200);
  const all = searchBook(many(200), "雨");
  assert.deepEqual([all.hits.length, all.more], [200, false]);
  assert.deepEqual(all.hits[199], { chapter: 1, paragraph: 0, offset: 2, before: "雨雨", match: "雨", after: "" });
  const capped = searchBook(many(201), "雨");
  assert.deepEqual([capped.hits.length, capped.more], [200, true]);
  assert.deepEqual(capped.hits[199], { chapter: 1, paragraph: 0, offset: 1, before: "雨", match: "雨", after: "雨" });
  assert.deepEqual(searchBook(many(250), "雨", 2).hits.map((h) => h.paragraph), [0, 1]);
  assert.equal(searchBook(many(250), "雨", 2).more, true);
});

test("search: a snippet does not start or end inside a character of two code units", () => {
  const face = "\u{1F600}";
  const before = { chapters: [{ index: 0, heading: false, paragraphs: ["a" + face.repeat(7) + "b針"] }] };
  const [hit] = searchBook(before, "針").hits;
  assert.equal(hit.offset, 16);
  assert.equal(hit.before, face.repeat(5) + "b"); // 11 code units: the 12th would be half a face
  const after = { chapters: [{ index: 0, heading: false, paragraphs: ["針a" + face.repeat(12)] }] };
  assert.equal(searchBook(after, "針").hits[0].after, "a" + face.repeat(11)); // 23 code units
  assert.equal(excerpt("abc"), "abc");
  assert.equal(excerpt("一二三四五六七八九十".repeat(5)), "一二三四五六七八九十".repeat(4)); // the first 40
  assert.equal(excerpt("a" + face.repeat(30)), "a" + face.repeat(19));
  assert.equal(excerpt(face.repeat(20)), face.repeat(20));
});

// --- reader: bookmarks -----------------------------------------------------------------------

const bm = (chapter: number, paragraph: number, updated: number, more: Partial<Bookmark> = {}): Bookmark => ({
  chapter,
  paragraph,
  created: updated,
  updated,
  deleted: false,
  synced: false,
  ...more,
});
const onLaptop = ({ chapter, paragraph, created, updated }: Bookmark) => ({ chapter, paragraph, created, updated });

test("a bookmark set and removed on this device", () => {
  const none: Bookmark[] = [];
  const one = bookmarkSet(none, { chapter: 1, paragraph: 3 }, 1000.9);
  assert.deepEqual(one, [{ chapter: 1, paragraph: 3, created: 1000, updated: 1000, deleted: false, synced: false }]);
  assert.deepEqual(none, []); // lists are never changed in place
  assert.equal(bookmarkSet(one, { chapter: 1, paragraph: 3 }, 2000), one); // set already: it keeps its date
  const gone = bookmarkRemoved(one, { chapter: 1, paragraph: 3 }, 1500);
  assert.deepEqual(gone, [{ chapter: 1, paragraph: 3, created: 1000, updated: 1500, deleted: true, synced: false }]);
  assert.equal(bookmarkRemoved(gone, { chapter: 1, paragraph: 3 }, 1600), gone); // removed already
  assert.equal(bookmarkRemoved(one, { chapter: 1, paragraph: 2 }, 1600), one); // none there
  // A change is always later than the entry it replaces, also when this clock is behind.
  assert.equal(bookmarkRemoved(one, { chapter: 1, paragraph: 3 }, 900)[0].updated, 1001);
  // Set again where one was removed: a new bookmark, with a new date.
  assert.deepEqual(bookmarkSet(gone, { chapter: 1, paragraph: 3 }, 1200), [
    { chapter: 1, paragraph: 3, created: 1200, updated: 1501, deleted: false, synced: false },
  ]);
  // What the laptop had seen is unseen again once it changes.
  const seen = [bm(1, 3, 1000, { synced: true }), bm(5, 0, 1000, { synced: true })];
  assert.deepEqual(bookmarkRemoved(seen, { chapter: 5, paragraph: 0 }, 3000), [
    seen[0],
    { ...seen[1], updated: 3000, deleted: true, synced: false },
  ]);
  // Kept in the order of (chapter, paragraph); an offset given along is not part of it.
  const three = [[5, 1], [0, 1], [1, 0]].reduce(
    (list, [chapter, paragraph], i) => bookmarkSet(list, { chapter, paragraph, offset: 7 } as never, 10 + i),
    none,
  );
  assert.deepEqual(three, [bm(0, 1, 11), bm(1, 0, 12), bm(5, 1, 10)]);
  // What the laptop would refuse is never made.
  for (const bad of [{ chapter: -1, paragraph: 0 }, { chapter: 0, paragraph: 1.5 }, { chapter: 1e6, paragraph: 0 }])
    assert.equal(bookmarkSet(one, bad, 5), one);
});

test("bookmarks on screen, and the bookmark control", () => {
  const list = [bm(1, 1, 10), bm(1, 2, 11, { deleted: true }), bm(1, 3, 12, { synced: true }), bm(5, 1, 13)];
  assert.deepEqual(bookmarksIn(list, { chapter: 1, first: 1, last: 2 }), [list[0]]);
  assert.deepEqual(bookmarksIn(list, { chapter: 1, first: 0, last: 9 }), [list[0], list[2]]);
  assert.equal(hasBookmarkIn(list, { chapter: 1, first: 3, last: 3 }), true);
  assert.equal(hasBookmarkIn(list, { chapter: 1, first: 2, last: 2 }), false); // a removed one does not count
  assert.equal(hasBookmarkIn(list, { chapter: 0, first: 0, last: 9 }), false);
  assert.equal(hasBookmarkIn(list, null), false);
  // Set: pressing it removes every bookmark on screen, and only those.
  assert.deepEqual(bookmarksToggled(list, { chapter: 1, first: 1, last: 3 }, here(1, 1, 4), 500), [
    { ...list[0], updated: 500, deleted: true },
    list[1],
    { ...list[2], updated: 500, deleted: true, synced: false },
    list[3],
  ]);
  // Not set: pressing it sets one at the place.
  assert.deepEqual(bookmarksToggled(list, { chapter: 1, first: 2, last: 2 }, here(1, 2, 7), 500), [
    list[0],
    bm(1, 2, 500),
    list[2],
    list[3],
  ]);
  assert.deepEqual(bookmarksToggled([], null, here(0, 1, 3), 500), [bm(0, 1, 500)]);
});

test("the bookmarks listed: set ones the text has, in reading order", () => {
  const list = [
    bm(0, 1, 1),
    bm(0, 2, 2), // the chapter has two paragraphs
    bm(1, 0, 3),
    bm(1, 3, 4, { deleted: true }),
    bm(3, 0, 5), // no such chapter
    bm(5, 1, 6, { synced: true }),
  ];
  assert.deepEqual(visibleBookmarks(list, idx), [list[0], list[2], list[5]]);
  assert.deepEqual(visibleBookmarks(list, noBook), []);
  // Reading order is the order of the text's chapters, whatever their numbers.
  const swapped = bookIndex({ chapters: [novel.chapters[2], novel.chapters[0]] });
  assert.deepEqual(visibleBookmarks(list, swapped), [list[5], list[0]]);
});

test("bookmarks: what the next request carries", () => {
  const seen = [bm(0, 0, 1, { synced: true }), bm(0, 1, 2, { synced: true, created: 1 })];
  assert.deepEqual(bookmarksToSend(seen), []); // nothing unseen: the exchange is a GET
  const list = [seen[0], bm(1, 1, 30, { created: 20 }), seen[1], bm(1, 2, 40, { deleted: true })];
  assert.deepEqual(bookmarksToSend(list), [
    { chapter: 1, paragraph: 1, created: 20, updated: 30, deleted: false }, // as the laptop takes it: no `synced`
    { chapter: 1, paragraph: 2, created: 40, updated: 40, deleted: true },
  ]);
  const many = Array.from({ length: 130 }, (_, p) => bm(2, p, 100 + p));
  assert.equal(BOOKMARK_BATCH, 100);
  assert.deepEqual(bookmarksToSend([...seen, ...many]), bookmarksToSend(many.slice(0, 100)));
  assert.equal(bookmarksToSend([...seen, ...many]).length, 100);
});

test("bookmarks after an exchange: the laptop's list, except what it has not seen", () => {
  const taken = (b: Bookmark): Bookmark => ({ ...b, deleted: false, synced: true });
  // Posted and kept: now seen. The laptop's entry counts, also where it differs
  // (its clock rule cut a time back, another device set the same paragraph later).
  const a = bm(1, 1, 100);
  const b = bm(1, 3, 200);
  let sent = bookmarksToSend([a, b]);
  assert.deepEqual(bookmarksAfterExchange(sent, [a, b], [a, b].map(onLaptop)), [taken(a), taken(b)]);
  assert.deepEqual(
    bookmarksAfterExchange(sent, [a, b], [{ ...onLaptop(a), created: 90, updated: 95 }, onLaptop(b)]),
    [{ ...taken(a), created: 90, updated: 95 }, taken(b)],
  );
  // The laptop also has one from another device: it joins the list.
  const other = bm(0, 1, 50);
  const joined = bookmarksAfterExchange(sent, [a, b], [other, a, b].map(onLaptop));
  assert.deepEqual(joined, [taken(other), taken(a), taken(b)]);

  // Changed during the request: the entry stays as it is, to go with the next request.
  const removedMeanwhile = { ...a, updated: 150, deleted: true };
  const setMeanwhile = bm(5, 0, 160); // was not sent
  const during = [removedMeanwhile, b, setMeanwhile];
  const after = bookmarksAfterExchange(sent, during, [a, b].map(onLaptop));
  assert.deepEqual(after, [removedMeanwhile, taken(b), setMeanwhile]);
  assert.equal(after[0], removedMeanwhile);
  assert.deepEqual(bookmarksToSend(after), [
    { chapter: 1, paragraph: 1, created: 100, updated: 150, deleted: true },
    { chapter: 5, paragraph: 0, created: 160, updated: 160, deleted: false },
  ]);

  // Sent but absent from the answer: a removal the laptop took, and a bookmark in a
  // chapter the book does not have, which it ignored. Both are gone.
  const removal = bm(1, 1, 300, { created: 100, deleted: true });
  const nowhere = bm(77, 0, 310);
  sent = bookmarksToSend([removal, b, nowhere]);
  assert.deepEqual(bookmarksAfterExchange(sent, [removal, b, nowhere], [onLaptop(b)]), [taken(b)]);
  // A removal that lost on the laptop (set again later on another device) comes back set.
  const later = { chapter: 1, paragraph: 1, created: 400, updated: 400 };
  assert.deepEqual(bookmarksAfterExchange(sent, [removal, b, nowhere], [later, onLaptop(b)]), [
    { ...later, deleted: false, synced: true },
    taken(b),
  ]);
});

test("bookmarks after an exchange: entries beyond the 100 of a request stay to be sent", () => {
  const many = Array.from({ length: 130 }, (_, p) => bm(2, p, 100 + p, { deleted: p % 2 === 1 }));
  const sent = bookmarksToSend(many);
  assert.equal(sent.length, 100);
  // The laptop answers with what is set after taking the 100 in; of the 30 it knows nothing.
  const server = many.slice(0, 100).filter((b) => !b.deleted).map(onLaptop);
  const after = bookmarksAfterExchange(sent, many, server);
  assert.deepEqual(
    after,
    [...many.slice(0, 100).filter((b) => !b.deleted).map((b) => ({ ...b, synced: true })), ...many.slice(100)],
  );
  assert.deepEqual(bookmarksToSend(after), bookmarksToSend(many.slice(100)));
  // The next round takes the rest: nothing is left to send.
  const rest = bookmarksToSend(after);
  const done = bookmarksAfterExchange(rest, after, many.filter((b) => !b.deleted).map(onLaptop));
  assert.deepEqual(bookmarksToSend(done), []);
  assert.deepEqual(done, many.filter((b) => !b.deleted).map((b) => ({ ...b, synced: true })));
});

test("bookmarks after a GET: the laptop's list replaces what it had given", () => {
  const x = bm(0, 1, 10, { synced: true });
  const y = bm(1, 1, 20, { synced: true });
  const z = bm(5, 0, 30);
  // With nothing unseen: y was set anew elsewhere, z is new, x was removed on another device.
  const server = [{ ...onLaptop(y), created: 25, updated: 26 }, onLaptop(z)];
  assert.deepEqual(bookmarksAfterExchange([], [x, y], server), [
    { ...y, created: 25, updated: 26 },
    { ...z, synced: true },
  ]);
  assert.deepEqual(bookmarksAfterExchange([], [x, y], []), []);
  assert.deepEqual(bookmarksAfterExchange([], [], server.map((s) => ({ ...s }))).map((b) => b.synced), [true, true]);
  // The laptop has what the device has: the same list object, so nothing is stored or redrawn.
  const held = [x, y];
  assert.equal(bookmarksAfterExchange([], held, held.map(onLaptop)), held);
  // Set while the GET was under way: it stays, unseen, and a removal made meanwhile too.
  const fresh = bm(1, 3, 40);
  const dropped = { ...x, updated: 41, deleted: true, synced: false };
  assert.deepEqual(bookmarksAfterExchange([], [dropped, y, fresh], held.map(onLaptop)), [dropped, y, fresh]);
});

test("bookmarks: stored and received data are checked", () => {
  const good = { chapter: 1, paragraph: 2, created: 5, updated: 6, deleted: false, synced: true };
  assert.deepEqual(validBookmarks([{ ...good, extra: 1 }]), [good]);
  assert.deepEqual(validBookmarks([{ ...good, synced: "yes" }]), [{ ...good, synced: false }]);
  for (const junk of [null, undefined, "x", 7, {}, { bookmarks: [good] }]) assert.deepEqual(validBookmarks(junk), []);
  const bad = [
    null,
    "x",
    [],
    { ...good, chapter: -1 },
    { ...good, chapter: 1_000_000 },
    { ...good, paragraph: 1.5 },
    { ...good, paragraph: "2" },
    { ...good, created: undefined },
    { ...good, updated: -1 },
    { ...good, updated: 2 ** 53 },
    { ...good, deleted: "no" },
    { ...good, deleted: undefined },
  ];
  assert.deepEqual(validBookmarks([...bad, good]), [good]); // the bad ones are left out, the rest stays
  // One per paragraph (the change made last), in order.
  const older = { ...good, updated: 4, deleted: true };
  const first = { ...good, chapter: 0, paragraph: 9 };
  assert.deepEqual(validBookmarks([older, good, first]), [first, good]);
  assert.deepEqual(validBookmarks([good, older]), [good]);

  const wire = { chapter: 1, paragraph: 2, created: 5, updated: 6 };
  assert.deepEqual(validServerBookmarks({ bookmarks: [] }), []);
  assert.deepEqual(validServerBookmarks({ bookmarks: [{ ...wire, extra: 1 }] }), [wire]);
  const unordered = { bookmarks: [{ ...wire, chapter: 3 }, wire] };
  assert.deepEqual(validServerBookmarks(unordered), [wire, { ...wire, chapter: 3 }]);
  assert.deepEqual(validServerBookmarks({ bookmarks: [wire, { ...wire, paragraph: 4, deleted: true }] }), [wire]);
  // Not such an answer: the exchange counts as failed, and nothing changes.
  for (const junk of [null, undefined, "x", [], [wire], {}, { bookmarks: {} }, { bookmarks: "x" }, { error: "nope" }])
    assert.equal(validServerBookmarks(junk), null);
  // One bad entry spoils the answer: left out, it would pass for "the laptop does not have it".
  for (const entry of [null, { ...wire, updated: "6" }, { ...wire, paragraph: -1 }, { chapter: 1, paragraph: 2 }])
    assert.equal(validServerBookmarks({ bookmarks: [wire, entry] }), null);
});

// --- reader: parts of a long chapter ---------------------------------------------------------

const chapterOf = (index: number, paragraphs: number) => ({
  index,
  heading: false,
  paragraphs: Array.from({ length: paragraphs }, (_, p) => "字".repeat((p % 5) + 1)),
});
const tome = bookIndex({
  chapters: [chapterOf(0, 3), chapterOf(1, 401), chapterOf(2, 1000), chapterOf(7, 0), chapterOf(8, 2)],
});

test("a long chapter is shown in parts of at most 400 paragraphs", () => {
  assert.equal(PART_PARAGRAPHS, 400);
  assert.deepEqual(partOf(tome, here(0, 2)), { chapter: 0, part: 0, parts: 1, from: 0, to: 3 });
  // 401 paragraphs: two parts of about the same size, not 400 and a stray one.
  assert.deepEqual(partOf(tome, here(1, 0)), { chapter: 1, part: 0, parts: 2, from: 0, to: 201 });
  assert.deepEqual(partOf(tome, here(1, 200, 3)), { chapter: 1, part: 0, parts: 2, from: 0, to: 201 });
  assert.deepEqual(partOf(tome, here(1, 201)), { chapter: 1, part: 1, parts: 2, from: 201, to: 401 });
  assert.deepEqual(partOf(tome, here(1, 9999)), { chapter: 1, part: 1, parts: 2, from: 201, to: 401 });
  assert.deepEqual(partOf(tome, here(2, 667)), { chapter: 2, part: 1, parts: 3, from: 334, to: 668 });
  assert.deepEqual(partOf(tome, here(2, 668)), { chapter: 2, part: 2, parts: 3, from: 668, to: 1000 });
  assert.deepEqual(partOf(tome, here(7, 0)), { chapter: 7, part: 0, parts: 1, from: 0, to: 0 }); // no text
  assert.deepEqual(partOf(tome, here(99, 0)), { chapter: 0, part: 0, parts: 1, from: 0, to: 3 }); // pulled in
  assert.deepEqual(partOf(noBook, here(0, 0)), { chapter: 0, part: 0, parts: 1, from: 0, to: 0 });
  assert.deepEqual(partOf(bookIndex({ chapters: [chapterOf(0, 400)] }), here(0, 399)).parts, 1);
  assert.deepEqual(partOf(bookIndex({ chapters: [chapterOf(0, 800)] }), here(0, 400)), {
    chapter: 0, part: 1, parts: 2, from: 400, to: 800,
  });
});

test("the part after and before, across chapters", () => {
  const b0 = partOf(tome, here(1, 0));
  const b1 = partOf(tome, here(1, 400));
  assert.deepEqual(partAfter(tome, b0), b1); // the same chapter's next part
  assert.deepEqual(partAfter(tome, b1), partOf(tome, here(2, 0))); // then the next chapter's first
  assert.deepEqual(partBefore(tome, b1), b0);
  assert.deepEqual(partBefore(tome, b0), partOf(tome, here(0, 0)));
  // Before a chapter's first part comes the previous chapter's LAST part.
  assert.deepEqual(partBefore(tome, partOf(tome, here(2, 0))), b1);
  assert.deepEqual(partBefore(tome, partOf(tome, here(7, 0))), { chapter: 2, part: 2, parts: 3, from: 668, to: 1000 });
  // A chapter without text is still a stop on the way.
  assert.deepEqual(partAfter(tome, partOf(tome, here(2, 999))), partOf(tome, here(7, 0)));
  assert.deepEqual(partAfter(tome, partOf(tome, here(7, 0))), partOf(tome, here(8, 0)));
  assert.equal(partBefore(tome, partOf(tome, here(0, 0))), null); // the book starts here
  assert.equal(partAfter(tome, partOf(tome, here(8, 1))), null); // and ends here
  const stale: Part = { chapter: 99, part: 0, parts: 1, from: 0, to: 5 };
  assert.deepEqual([partAfter(tome, stale), partBefore(tome, stale)], [null, null]);
  assert.deepEqual(partStart(b1), here(1, 201, 0));
  assert.deepEqual(partEnd(tome, b0), here(1, 200, 1)); // the end of its last paragraph ("字")
  assert.deepEqual(partEnd(tome, b1), here(1, 400, 1));
  assert.deepEqual(partEnd(tome, partOf(tome, here(7, 0))), here(7, 0, 0));
});

test("parts cover a chapter of any length without a gap, none longer than 400", () => {
  for (const n of [0, 1, 399, 400, 401, 799, 800, 801, 1201, 160_401]) {
    const index = bookIndex({ chapters: [chapterOf(3, n)] });
    const parts: Part[] = [];
    for (let part: Part | null = partOf(index, here(3, 0)); part; part = partAfter(index, part)) parts.push(part);
    assert.equal(parts.length, Math.max(1, Math.ceil(n / 400)), `${n} paragraphs`);
    assert.equal(parts[0].from, 0);
    assert.equal(parts[parts.length - 1].to, n);
    parts.forEach((part, k) => {
      assert.deepEqual([part.part, part.parts], [k, parts.length]);
      assert.ok(part.to - part.from <= 400 && (n === 0 || part.to > part.from), `${n}: part ${k}`);
      if (k > 0) assert.equal(part.from, parts[k - 1].to);
      assert.deepEqual(partOf(index, here(3, part.from)), part);
      assert.deepEqual(partOf(index, here(3, Math.max(part.from, part.to - 1))), part);
    });
    // And back again, from the last one.
    let back = 0;
    for (let part: Part | null = parts[parts.length - 1]; part; part = partBefore(index, part)) back++;
    assert.equal(back, parts.length);
  }
});

// --- reader: lines, pages and scroll offsets of the text column ---------------------------------

// A part that starts at paragraph 10 of chapter 3: a heading of one tall line, then three
// lines, one line and two lines of 34, with a gap of 8 between paragraphs. The heights
// carry the noise layout numbers have.
const column = [
  { y: 0, height: 44, lineHeight: 44 },
  { y: 52, height: 101.99, lineHeight: 34 },
  { y: 162, height: 34.01, lineHeight: 34 },
  { y: 204, height: 67.99, lineHeight: 34 },
];
const hills = bookIndex({
  chapters: [
    {
      index: 3,
      heading: true,
      paragraphs: [
        ...Array.from({ length: 10 }, () => "前文。"),
        "第三章 山路", // 6 characters
        "山".repeat(30),
        "路".repeat(7),
        "雲".repeat(20),
      ],
    },
  ],
});
const stretch: Part = { chapter: 3, part: 0, parts: 1, from: 10, to: 14 };
const layout = layoutOf(hills, stretch, column)!;
const span = (l: { paragraph: number; line: number; of: number; top: number; bottom: number }) =>
  [l.paragraph, l.line, l.of, l.top, l.bottom];
// A chapter without text, laid out: no lines.
const nothing = bookIndex({ chapters: [chapterOf(0, 0)] });
const blank = layoutOf(nothing, { chapter: 0, part: 0, parts: 1, from: 0, to: 0 }, [])!;

test("lines from measured paragraphs", () => {
  assert.deepEqual(linesOf(column, 10).map(span), [
    [10, 0, 1, 0, 44],
    [11, 0, 3, 52, 86], // 101.99 high: three lines of 34, line k at y + k * 34
    [11, 1, 3, 86, 120],
    [11, 2, 3, 120, 154],
    [12, 0, 1, 162, 196],
    [13, 0, 2, 204, 238], // 67.99: two lines
    [13, 1, 2, 238, 272],
  ]);
  assert.deepEqual(linesOf(column).map((l) => l.paragraph), [0, 1, 1, 1, 2, 3, 3]);
  assert.deepEqual(linesOf([]), []);
  // At least one line, which for a paragraph without height is as flat as the paragraph.
  assert.deepEqual(linesOf([{ y: 5, height: 0, lineHeight: 34 }]).map(span), [[0, 0, 1, 5, 5]]);
  assert.deepEqual(linesOf([{ y: 5, height: 12, lineHeight: 34 }]).map(span), [[0, 0, 1, 5, 17]]);
  assert.deepEqual(linesOf([{ y: 5, height: 20, lineHeight: 0 }]).map(span), [[0, 0, 1, 5, 25]]);
  // The platform drew each line half a unit taller than asked: the lines follow the text.
  assert.deepEqual(linesOf([{ y: 0, height: 109.5, lineHeight: 36 }]).map(span), [
    [0, 0, 3, 0, 36.5],
    [0, 1, 3, 36.5, 73],
    [0, 2, 3, 73, 109.5],
  ]);
});

test("the layout of a part needs every paragraph measured", () => {
  assert.deepEqual(layout.lines.map(span), linesOf(column, 10).map(span));
  assert.deepEqual(layout, {
    chapter: 3,
    from: 10,
    lengths: [6, 30, 7, 20],
    lines: linesOf(column, 10),
    first: [0, 1, 4, 5],
  });
  assert.equal(layoutOf(hills, stretch, column.slice(0, 3)), null); // one is still to come
  assert.equal(layoutOf(hills, stretch, [column[0], undefined, column[2], column[3]]), null);
  const holed = [...column];
  delete holed[2];
  assert.equal(layoutOf(hills, stretch, holed), null);
  assert.equal(layoutOf(hills, stretch, [column[0], { ...column[1], height: NaN }, column[2], column[3]]), null);
  assert.equal(layoutOf(hills, { ...stretch, chapter: 4 }, column), null); // not a chapter of this text
  assert.equal(layoutOf(hills, { ...stretch, from: 11, to: 15 }, column), null); // past its end
  assert.deepEqual(blank, { chapter: 0, from: 0, lengths: [], lines: [], first: [] });
});

test("pages from lines: they break between lines, never through one", () => {
  // Room for 120: the heading and two lines fit exactly (float noise and all).
  const expected = [
    { top: 0, height: 120, paragraph: 10, line: 0, firstLine: 0, lastLine: 2 },
    { top: 120, height: 118, paragraph: 11, line: 2, firstLine: 3, lastLine: 5 },
    { top: 238, height: 34, paragraph: 13, line: 1, firstLine: 6, lastLine: 6 },
  ];
  assert.deepEqual(pagesOf(layout, 120), expected);
  assert.deepEqual(pagesOf(layout, 119.99), expected);
  assert.deepEqual(pagesOf(layout, 120.4), expected);
  assert.deepEqual(pagesOf(layout, 151).map((p) => [p.firstLine, p.lastLine]), [[0, 2], [3, 5], [6, 6]]);
  assert.deepEqual(pagesOf(layout, 153).map((p) => [p.firstLine, p.lastLine]), [[0, 2], [3, 6]]);
  assert.deepEqual(pagesOf(layout, 154).map((p) => [p.firstLine, p.lastLine]), [[0, 3], [4, 6]]);
  assert.deepEqual(pagesOf(layout, 1000), [{ top: 0, height: 272, paragraph: 10, line: 0, firstLine: 0, lastLine: 6 }]);
  // A line taller than the page still gets a page of its own.
  for (const tiny of [20, 0, -5, NaN]) {
    const pages = pagesOf(layout, tiny);
    assert.deepEqual(pages.map((p) => [p.firstLine, p.lastLine]), layout.lines.map((_, i) => [i, i]));
    assert.deepEqual(pages.map((p) => p.height), [44, 34, 34, 34, 34, 34, 34]);
  }
  // Every line is on exactly one page, whatever the height.
  for (let height = 30; height < 300; height += 7) {
    const pages = pagesOf(layout, height);
    assert.equal(pages[0].firstLine, 0);
    assert.equal(pages[pages.length - 1].lastLine, layout.lines.length - 1);
    pages.forEach((p, i) => {
      if (i > 0) assert.equal(p.firstLine, pages[i - 1].lastLine + 1);
      assert.equal(p.top, layout.lines[p.firstLine].top);
      assert.equal(p.height, layout.lines[p.lastLine].bottom - p.top);
      assert.ok(p.height <= height + 0.5 || p.firstLine === p.lastLine, `height ${height}, page ${i}`);
    });
  }
  // A part without text has one page, empty.
  assert.deepEqual(pagesOf(blank, 500), [{ top: 0, height: 0, paragraph: 0, line: 0, firstLine: 0, lastLine: -1 }]);
  assert.deepEqual(placeOfPage(blank, pagesOf(blank, 500)[0]), here(0, 0, 0));
  assert.equal(paragraphsOnPage(blank, pagesOf(blank, 500)[0]), null);
  assert.equal(pageOf(blank, pagesOf(blank, 500), here(0, 0, 0)), 0);
});

test("the place of a page and the page of a place", () => {
  const pages = pagesOf(layout, 120);
  assert.deepEqual(pages.map((p) => placeOfPage(layout, p)), [
    here(3, 10, 0),
    here(3, 11, 20), // line 2 of 3 in 30 characters: two thirds of the paragraph are above
    here(3, 13, 10),
  ]);
  const page = (paragraph: number, offset: number) => pageOf(layout, pages, { paragraph, offset });
  assert.equal(page(10, 0), 0);
  assert.equal(page(11, 0), 0);
  assert.equal(page(11, 19), 0); // still on the paragraph's second line
  assert.equal(page(11, 20), 1);
  assert.equal(page(11, 30), 1); // the paragraph's end: its last line
  assert.equal(page(11, 999), 1);
  assert.equal(page(12, 3), 1);
  assert.equal(page(13, 9), 1);
  assert.equal(page(13, 10), 2);
  assert.equal(page(3, 0), 0); // a paragraph before this part
  assert.equal(page(99, 0), 2); // and one after it
  const line = (paragraph: number, offset: number) => lineOf(layout, { paragraph, offset });
  assert.deepEqual([line(11, 0), line(11, 10), line(11, 29), line(13, 20)], [1, 2, 3, 6]);
  assert.deepEqual(pages.map((p) => paragraphsOnPage(layout, p)), [
    { chapter: 3, first: 10, last: 11 },
    { chapter: 3, first: 11, last: 13 },
    { chapter: 3, first: 13, last: 13 },
  ]);
});

test("a page's place leads back to that page, for any length and number of lines", () => {
  // The offset is rounded, so a naive "which line holds this offset" would land on the
  // line before, and the reader would slip back a line with every new layout.
  for (let length = 1; length <= 40; length++) {
    for (let count = 1; count <= Math.min(length, 12); count++) {
      const paragraphs = ["前".repeat(9), "字".repeat(length)];
      const text = bookIndex({ chapters: [{ index: 0, heading: false, paragraphs }] });
      const measures = [
        { y: 0, height: 30, lineHeight: 30 },
        { y: 30, height: 30 * count, lineHeight: 30 },
      ];
      const one = layoutOf(text, { chapter: 0, part: 0, parts: 1, from: 0, to: 2 }, measures)!;
      const pages = pagesOf(one, 30); // a line per page
      assert.equal(pages.length, count + 1);
      pages.forEach((p, i) => {
        const place = placeOfPage(one, p);
        assert.equal(pageOf(one, pages, place), i, `${length} characters, line ${p.line} of ${count}`);
        assert.equal(scrollTopOf(one, place), p.top);
        assert.deepEqual(placeAtScroll(one, p.top), place);
      });
    }
  }
});

test("the place at a scroll offset and the scroll offset of a place", () => {
  const at = (top: number) => placeAtScroll(layout, top);
  assert.deepEqual(at(0), here(3, 10, 0));
  assert.deepEqual(at(-30), here(3, 10, 0)); // what is above the text is in view
  assert.deepEqual(at(52), here(3, 11, 0));
  assert.deepEqual(at(86), here(3, 11, 10)); // the paragraph's second line at the top: a third is above
  assert.deepEqual(at(85.8), here(3, 11, 10)); // offsets come rounded to device pixels
  assert.deepEqual(at(86.3), here(3, 11, 10));
  assert.deepEqual(at(103), here(3, 11, 15)); // half of the paragraph's height is above the top
  assert.deepEqual(at(157), here(3, 12, 0)); // between two paragraphs: the one below
  assert.deepEqual(at(255), here(3, 13, 15));
  assert.deepEqual(at(271.8), here(3, 13, 20)); // nothing of the last line is left: the end
  assert.deepEqual(at(400), here(3, 13, 20));
  const top = (paragraph: number, offset: number) => scrollTopOf(layout, { paragraph, offset });
  assert.equal(top(10, 0), 0);
  assert.equal(top(11, 15), 86); // the line cut by the top is shown whole
  assert.equal(top(12, 3), 162);
  assert.equal(top(13, 10), 238);
  assert.equal(top(13, 20), 238);
  assert.equal(top(2, 0), 0);
  assert.equal(top(50, 0), 238);
  for (const line of layout.lines) assert.equal(scrollTopOf(layout, at(line.top)), line.top);
  assert.deepEqual(placeAtScroll(blank, 40), here(0, 0, 0));
  assert.equal(scrollTopOf(blank, here(0, 0, 0)), 0);
  assert.equal(paragraphsInView(blank, 0, 600), null);
});

test("the offset asked of a scroll view lands on the pixel of the line", () => {
  // Android: the number as a 32-bit float, times the screen's density; an offset given
  // as a prop is then cut to whole pixels, one given to scrollTo() is rounded.
  const pixels = (asked: number, ratio: number) => Math.fround(Math.fround(asked) * Math.fround(ratio));
  let short = 0;
  for (const ratio of [1, 1.5, 2, 2.25, 2.5, 2.625, 2.75, 3, 3.5, 4]) {
    // Line tops as layouts report them: whole pixels, told in points as 32-bit floats.
    for (let pixel = 0; pixel < 300_000; pixel += 997) {
      for (const top of [pixel / ratio, Math.fround(pixel / ratio)]) {
        const asked = scrollOffsetFor(top, ratio);
        assert.equal(Math.trunc(pixels(asked, ratio)), pixel, `${pixel} at ${ratio}x`);
        assert.equal(Math.round(pixels(asked, ratio)), pixel, `${pixel} at ${ratio}x`);
        if (Math.trunc(pixels(top, ratio)) !== pixel) short++;
      }
    }
  }
  assert.ok(short > 0); // asked for as it is, some would stop a pixel short
  assert.equal(scrollOffsetFor(86), 86.25);
  assert.equal(scrollOffsetFor(86, 0), 86.25);
  assert.equal(scrollOffsetFor(-4, 2), 0.125); // never above the column
  // The offset reported back (whole pixels, in points) is the line's place again. At
  // these densities the tops of the lines above are whole pixels, as measured ones are.
  for (const line of layout.lines) {
    for (const ratio of [1, 2, 3]) {
      const reported = Math.trunc(pixels(scrollOffsetFor(line.top, ratio), ratio)) / ratio;
      assert.deepEqual(placeAtScroll(layout, reported), placeAtScroll(layout, line.top));
    }
  }
});

test("the paragraphs in a scrolled view", () => {
  assert.deepEqual(paragraphsInView(layout, 0, 44), { chapter: 3, first: 10, last: 10 });
  assert.deepEqual(paragraphsInView(layout, 0, 60), { chapter: 3, first: 10, last: 11 });
  assert.deepEqual(paragraphsInView(layout, 86, 100), { chapter: 3, first: 11, last: 12 });
  assert.deepEqual(paragraphsInView(layout, 86, 118.3), { chapter: 3, first: 11, last: 12 }); // 204 is not in view yet
  assert.deepEqual(paragraphsInView(layout, 86, 120), { chapter: 3, first: 11, last: 13 });
  assert.deepEqual(paragraphsInView(layout, -100, 5000), { chapter: 3, first: 10, last: 13 });
  assert.equal(paragraphsInView(layout, 155, 5), null); // only the gap between two paragraphs
  assert.equal(paragraphsInView(layout, 500, 100), null);
  assert.equal(paragraphsInView(layout, -100, 50), null);
  // The bookmark control: is one of them bookmarked?
  const marks = [bm(3, 12, 1), bm(3, 13, 2, { deleted: true })];
  assert.equal(hasBookmarkIn(marks, paragraphsInView(layout, 86, 100)), true);
  assert.equal(hasBookmarkIn(marks, paragraphsInView(layout, 200, 100)), false);
  assert.equal(hasBookmarkIn(marks, paragraphsOnPage(layout, pagesOf(layout, 120)[0])), false);
});

test("turning pages: within a part, to the next part, to the previous part's last page", () => {
  const first = partOf(tome, here(0, 0));
  const b0 = partOf(tome, here(1, 0));
  const b1 = partOf(tome, here(1, 400));
  assert.deepEqual(turnPage(tome, b0, 5, 2, 1), { to: "page", page: 3 });
  assert.deepEqual(turnPage(tome, b0, 5, 2, -1), { to: "page", page: 1 });
  assert.deepEqual(turnPage(tome, b0, 5, 4, 1), { to: "part", part: b1, at: "start" });
  assert.deepEqual(turnPage(tome, b1, 5, 4, 1), { to: "part", part: partOf(tome, here(2, 0)), at: "start" });
  assert.deepEqual(turnPage(tome, b1, 5, 0, -1), { to: "part", part: b0, at: "end" });
  assert.deepEqual(turnPage(tome, b0, 5, 0, -1), { to: "part", part: first, at: "end" });
  assert.deepEqual(turnPage(tome, first, 1, 0, -1), { to: "edge" });
  assert.deepEqual(turnPage(tome, partOf(tome, here(8, 0)), 1, 0, 1), { to: "edge" });
  assert.deepEqual([10, 99.9, 100, 199.9, 200, 290].map((x) => tapZone(x, 300)), [
    "back", "back", "menu", "menu", "forward", "forward",
  ]);
  assert.equal(tapZone(10, 0), "menu");
});

// --- navigation: bottom tabs, a stack per tab ------------------------------------------------

const names = (stack: N.Route[]) => stack.map((r) => ("id" in r ? `${r.name}:${r.id}` : r.name));

test("each tab keeps its own stack; tapping the shown tab again goes to its first page", () => {
  let s = N.initialNav();
  assert.equal(s.tab, "shelf");
  assert.deepEqual(N.top(s), { name: "shelf" });
  s = N.push(s, { name: "book", id: "a" });
  s = N.selectTab(s, "studio");
  assert.deepEqual(N.top(s), { name: "studio" });
  s = N.push(s, { name: "production", id: "b" });
  s = N.selectTab(s, "shelf");
  assert.deepEqual(names(s.stacks.shelf), ["shelf", "book:a"]);
  assert.deepEqual(names(s.stacks.studio), ["studio", "production:b"]);
  s = N.selectTab(s, "shelf");
  assert.deepEqual(names(s.stacks.shelf), ["shelf"]);
  assert.deepEqual(names(s.stacks.studio), ["studio", "production:b"]);
});

test("the same page is pushed once; pop stops at the first page", () => {
  let s = N.push(N.initialNav(), { name: "book", id: "a" });
  s = N.push(s, { name: "book", id: "a" });
  assert.deepEqual(names(s.stacks.shelf), ["shelf", "book:a"]);
  s = N.push(s, { name: "cast", id: "a" });
  assert.deepEqual(names(s.stacks.shelf), ["shelf", "book:a", "cast:a"]);
  s = N.pop(N.pop(N.pop(s)));
  assert.deepEqual(names(s.stacks.shelf), ["shelf"]);
});

test("below: where back leads within the tab", () => {
  let s = N.initialNav();
  assert.equal(N.below(s), null);
  s = N.openReader(s, "a");
  assert.deepEqual(N.below(s), { name: "shelf" });
  s = N.push(N.initialNav(), { name: "book", id: "a" });
  s = N.openReader(s, "a");
  assert.deepEqual(N.below(s), { name: "book", id: "a" });
});

test("the reader opens on the shelf, from any tab, above the book's page if shown", () => {
  let s = N.selectTab(N.initialNav(), "studio");
  s = N.openReader(s, "a");
  assert.equal(s.tab, "shelf");
  assert.deepEqual(names(s.stacks.shelf), ["shelf", "reader:a"]);
  assert.deepEqual(names(s.stacks.studio), ["studio"]);
  // Already there: nothing changes.
  assert.deepEqual(names(N.openReader(s, "a").stacks.shelf), ["shelf", "reader:a"]);
  // Above the book's page when the shelf shows it, dropping what was above it.
  let t = N.push(N.push(N.initialNav(), { name: "book", id: "a" }), { name: "cast", id: "a" });
  t = N.openReader(t, "a");
  assert.deepEqual(names(t.stacks.shelf), ["shelf", "book:a", "reader:a"]);
  // Another book: right above the shelf.
  assert.deepEqual(names(N.openReader(t, "b").stacks.shelf), ["shelf", "reader:b"]);
});

test("Make audiobook opens the book's production page in Studio", () => {
  let s = N.push(N.initialNav(), { name: "book", id: "a" });
  s = N.openStudio(s, "a");
  assert.equal(s.tab, "studio");
  assert.deepEqual(names(s.stacks.studio), ["studio", "production:a"]);
  assert.deepEqual(names(s.stacks.shelf), ["shelf", "book:a"]);
  s = N.push(s, { name: "voices", id: "a" });
  assert.deepEqual(names(N.openStudio(s, "a").stacks.studio), ["studio", "production:a"]);
  assert.deepEqual(names(N.openStudio(s, "b").stacks.studio), ["studio", "production:b"]);
});

test("back pops the stack, returns to the shelf, then leaves", () => {
  let s = N.selectTab(N.initialNav(), "studio");
  s = N.push(s, { name: "production", id: "a" });
  assert.deepEqual(N.top(s), { name: "production", id: "a" });
  s = N.back(s)!;
  assert.deepEqual(N.top(s), { name: "studio" });
  s = N.back(s)!;
  assert.equal(s.tab, "shelf");
  assert.equal(N.back(s), null);
});

test("a swipe back on iOS pops a page, and does nothing at a tab's first page", () => {
  let s = N.selectTab(N.initialNav(), "studio");
  assert.equal(N.swipeBack(s), null); // Android's back goes to the shelf here
  s = N.push(s, { name: "production", id: "b" });
  s = N.push(s, { name: "voices", id: "b" });
  s = N.swipeBack(s)!;
  assert.deepEqual(N.top(s), { name: "production", id: "b" });
  s = N.swipeBack(s)!;
  assert.deepEqual([s.tab, N.top(s).name], ["studio", "studio"]);
  assert.equal(N.swipeBack(s), null);
});

// --- Studio: where a book stands -----------------------------------------------------------

const prod = (over: Partial<Production> = {}): Production => ({
  analysed: 0, audio: 0, audio_updated: null, attribution: "none", render: { state: "none", error: null }, approved: false,
  ...over,
});

test("studio stage: not started, analysing, failed", () => {
  assert.deepEqual(studioStage(prod(), 3), { key: "idle" });
  assert.deepEqual(studioStage(prod({ attribution: "running", analysed: 1 }), 3), { key: "analysing", done: 1, total: 3 });
  assert.deepEqual(studioStage(prod({ attribution: "queued" }), 3), { key: "analysing", done: 0, total: 3 });
  assert.deepEqual(studioStage(prod({ attribution: "failed", analysed: 1 }), 3), { key: "failed" });
  assert.deepEqual(studioStage(prod({ attribution: "done", analysed: 3, render: { state: "failed", error: "tts_error" } }), 3), {
    key: "failed",
  });
  // A later run that worked clears an old failure.
  assert.deepEqual(studioStage(prod({ attribution: "done", analysed: 3, render: { state: "done", error: null } }), 3), {
    key: "voices",
  });
});

test("studio stage: voices, the trial chapter, rendering", () => {
  assert.deepEqual(studioStage(prod({ attribution: "done", analysed: 3 }), 3), { key: "voices" });
  // Before approval only the trial chapter renders: any audio is the trial chapter.
  assert.deepEqual(studioStage(prod({ attribution: "done", analysed: 3, audio: 1 }), 3), { key: "approval" });
  assert.deepEqual(studioStage(prod({ analysed: 3, render: { state: "queued", error: null } }), 3), { key: "queued" });
  assert.deepEqual(studioStage(prod({ analysed: 3, render: { state: "running", error: null, done: 4, total: 9 } }), 3), {
    key: "rendering", done: 4, total: 9,
  });
  // Running but its size not known yet: shown as waiting.
  assert.deepEqual(studioStage(prod({ analysed: 3, render: { state: "running", error: null } }), 3), { key: "queued" });
  // A render running while more chapters are analysed: the analysis is shown.
  assert.equal(studioStage(prod({ attribution: "running", render: { state: "running", error: null, done: 1, total: 2 } }), 3).key, "analysing");
});

test("studio stage: a book analysed from a narrowed selection is not 'not started'", () => {
  assert.deepEqual(studioStage(prod({ analysed: 0, audio: 2, approved: true }), 3), { key: "rendered", done: 2, total: 3 });
  assert.deepEqual(studioStage(prod({ analysed: 0, audio: 3, approved: true }), 3), { key: "done" });
});

test("a book's full details give the same summary as the list", () => {
  const chapters = [
    { index: 0, kind: "chapter", title: "One", chars: 10, attributed: true, audio_seconds: 5, audio_stale: true },
    { index: 1, kind: "chapter", title: "Two", chars: 10, attributed: true, audio_seconds: 0, audio_stale: false },
    { index: 2, kind: "chapter", title: "Three", chars: 10, attributed: false, audio_seconds: null, audio_stale: false },
  ];
  const book = {
    id: "0123456789ab", title: "A book", stage: "uploaded", chapter_count: 3, chars: 30, split: "headings", chapters,
    attribution: { state: "done", chapters_done: 0, chapters_total: 0, failed: [{ code: "content_filter" }] },
    render: { job: { state: "done", error: null }, approved: true, first: 0 },
  } as unknown as Book;
  assert.deepEqual(productionOf(book), {
    analysed: 2, audio: 1, audio_updated: null, attribution: "done", render: { state: "done", error: null }, approved: true,
  });
  // Out-of-date audio (chapter 0) is not counted: the book is not done.
  assert.deepEqual(bookStage(book), { key: "rendered", done: 1, total: 3 });
});

test("studio groups and which books are asked for again", () => {
  assert.equal(studioGroup({ key: "idle" }), "idle");
  assert.equal(studioGroup({ key: "done" }), "done");
  for (const key of ["failed", "voices", "approval", "queued"] as const) assert.equal(studioGroup({ key }), "active");
  assert.equal(studioGroup({ key: "rendered", done: 1, total: 2 }), "active");
  assert.equal(studioBusy({ key: "analysing", done: 0, total: 1 }), true);
  assert.equal(studioBusy({ key: "rendering", done: 0, total: 1 }), true);
  assert.equal(studioBusy({ key: "queued" }), true);
  assert.equal(studioBusy({ key: "approval" }), false);
  assert.equal(studioBusy({ key: "done" }), false);
});

// --- the shelf -----------------------------------------------------------------------------

const entry = (over: Partial<ShelfEntry> & { title?: string; created?: string; audio_updated?: string | null } = {}): ShelfEntry => ({
  summary: {
    id: "0123456789ab", title: over.title ?? "Book", chapter_count: 3, stage: "uploaded", created: over.created ?? null,
    production: prod({ audio_updated: over.audio_updated ?? null }),
  },
  chapters: over.chapters !== undefined ? over.chapters : [{ index: 0, chars: 100 }, { index: 1, chars: 300 }, { index: 2, chars: 600 }],
  position: over.position ?? null,
  opened: over.opened ?? null,
});

test("shelf progress counts the chapters before the reading place", () => {
  assert.equal(shelfProgress(entry()), null);
  assert.equal(shelfProgress(entry({ position: { chapter: 0, updated: 1 } })), 0);
  assert.equal(shelfProgress(entry({ position: { chapter: 2, updated: 1 } })), 0.4);
  assert.equal(shelfProgress(entry({ position: { chapter: 9, updated: 1 } })), null);
  assert.equal(shelfProgress(entry({ chapters: null, position: { chapter: 0, updated: 1 } })), null);
  assert.equal(shelfProgress(entry({ chapters: [{ index: 0, chars: 0 }], position: { chapter: 0, updated: 1 } })), null);
  assert.deepEqual([0, 0.004, 0.5, 0.999, 1].map(percent), ["0%", "0%", "50%", "99%", "99%"]);
});

test("shelf: new, new audio, last read", () => {
  assert.equal(isNew(entry()), true);
  assert.equal(isNew(entry({ opened: 5 })), false);
  assert.equal(isNew(entry({ position: { chapter: 0, updated: 5 } })), false);
  const at = Date.parse("2026-12-20T10:00:00Z");
  assert.equal(newAudio(entry({ audio_updated: "2026-12-20T10:00:00+00:00", opened: at - 1 })), true);
  assert.equal(newAudio(entry({ audio_updated: "2026-12-20T10:00:00+00:00", opened: at })), false);
  assert.equal(newAudio(entry({ audio_updated: "2026-12-20T10:00:00+00:00" })), false); // never opened: "new" says it
  assert.equal(newAudio(entry({ audio_updated: "junk", opened: 1 })), false);
  assert.equal(lastRead(entry({ opened: 7, position: { chapter: 0, updated: 9 } })), 9);
  assert.equal(lastRead(entry()), 0);
});

test("shelf order, search and the continue card", () => {
  const a = { ...entry({ title: "Alpha", created: "2026-01-02T00:00:00Z", opened: 30, audio_updated: "2026-03-01T00:00:00Z" }) };
  const b = { ...entry({ title: "beta", created: "2026-01-03T00:00:00Z", position: { chapter: 1, updated: 50 } }) };
  const c = { ...entry({ title: "Gamma ray", created: "2026-01-01T00:00:00Z", audio_updated: "2026-04-01T00:00:00Z" }) };
  const titles = (list: ShelfEntry[]) => list.map((e) => e.summary.title);
  assert.deepEqual(titles(sortEntries([a, b, c], "read", "en")), ["beta", "Alpha", "Gamma ray"]);
  assert.deepEqual(titles(sortEntries([a, b, c], "added", "en")), ["beta", "Alpha", "Gamma ray"]);
  assert.deepEqual(titles(sortEntries([a, b, c], "audio", "en")), ["Gamma ray", "Alpha", "beta"]);
  assert.deepEqual(titles(sortEntries([c, b, a], "title", "en")), ["Alpha", "beta", "Gamma ray"]);
  assert.deepEqual(titles(searchEntries([a, b, c], "  RAY gam ")), ["Gamma ray"]);
  assert.deepEqual(titles(searchEntries([a, b, c], "")), ["Alpha", "beta", "Gamma ray"]);
  assert.equal(continueEntry([a, b, c])?.summary.title, "beta");
  assert.equal(continueEntry([c]), null);
});

test("shelf prefs and opened times from storage, and cover colours", () => {
  assert.deepEqual(validPrefs({ view: "grid", sort: "title" }), { view: "grid", sort: "title" });
  assert.deepEqual(validPrefs({ view: "wall", sort: 3 }), DEFAULT_PREFS);
  assert.deepEqual(validPrefs(null), DEFAULT_PREFS);
  assert.deepEqual(validOpened({ "0123456789ab": 5, "../x": 5, abcdefabcdef: -1, "aaaaaaaaaaaa": "5" }), { "0123456789ab": 5 });
  assert.deepEqual(validOpened([1, 2]), {});
  assert.equal(coverColour("同一本书"), coverColour("同一本书"));
  assert.ok(COVER_COLOURS.includes(coverColour("")));
  assert.ok(new Set(["一", "二", "三", "四", "五", "六", "七", "八"].map(coverColour)).size > 2);
});

test("jumpTarget: the Nth chapter's row, not counting the text before the first heading", () => {
  const thirty = Array(30).fill("chapter");
  assert.equal(jumpTarget("1", thirty), 0);
  assert.equal(jumpTarget(" 30 ", thirty), 29);
  assert.equal(jumpTarget("０１２", thirty), 11); // full-width digits
  assert.equal(jumpTarget("007", thirty), 6);
  for (const bad of ["", " ", "0", "31", "-1", "1.5", "1e1", "abc", "第3章", "3 4", "1234567"]) {
    assert.equal(jumpTarget(bad, thirty), null, bad);
  }
  const front = ["preamble", ...thirty];
  assert.equal(jumpCount(front), 30);
  assert.equal(jumpTarget("1", front), 1); // chapter 1 is the second row
  assert.equal(jumpTarget("30", front), 30);
  assert.equal(jumpTarget("31", front), null);
  assert.equal(jumpTarget("1", ["whole"]), 0); // a book without headings is one chapter
  assert.equal(jumpTarget("1", []), null);
  assert.equal(jumpTarget("1", ["preamble"]), null);
});

test("an imported file's name gives the title and ASCII headers", () => {
  assert.equal(bookTitle("雾港来信.epub"), "雾港来信");
  assert.equal(bookTitle("a.b.TXT"), "a.b");
  assert.equal(bookTitle("page.xhtml"), "page");
  assert.equal(bookTitle("书.pdf"), "书.pdf");
  const long = importHeaders("雾".repeat(400) + "\ud800.md");
  assert.match(long["X-Book-File"], /^[\x21-\x7e]+$/);
  assert.ok(decodeURIComponent(long["X-Book-File"]).endsWith(".md"));
  assert.equal(decodeURIComponent(long["X-Book-Title"]).length, 200);
});
