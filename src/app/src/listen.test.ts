// R2a: listening inside the reader, and the two places per book. Invented text only.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  alongEdge,
  analysisCost,
  bookModel,
  estimateText,
  money,
  audioState,
  bandScroll,
  chapterBeside,
  codePointAt,
  edgeOf,
  firstRunFrom,
  FLOAT_OPEN_MS,
  floatLeft,
  followAfter,
  inRange,
  layoutLineOf,
  LINE_NUDGE,
  lineIndexAt,
  lineStarts,
  listenModel,
  markAt,
  markKey,
  offsetAtX,
  pageOfLine,
  piecesOf,
  rangeOfLines,
  rateAt,
  rateFraction,
  rateText,
  runAtSpot,
  runSpot,
  sentenceStarts,
  startFrom,
  utf16At,
  validRate,
  openFailure,
  waitsByItself,
  type Follow,
} from "./listen.ts";
import {
  allSynced,
  movedPlaces,
  NO_PLACES,
  placesToSend,
  reconcilePlaces,
  refusedPlaces,
  storedPlaces,
  type LocalPosition,
  type Places,
} from "./offline.ts";
import { layoutOf, pagesOf, bookIndex, type Part } from "./reader.ts";
import type { Book, Chapter, Run } from "./types.ts";

// --- code points and UTF-16 ---------------------------------------------------------------------

test("code point spans become UTF-16 offsets and back", () => {
  const text = "a𠀀b𠀁c"; // two characters outside the BMP, two code units each
  assert.equal(text.length, 7);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((cp) => utf16At(text, cp)), [0, 1, 3, 4, 6, 7]);
  assert.equal(utf16At(text, 99), 7); // past the end: its length
  assert.deepEqual([0, 1, 3, 4, 6, 7].map((u) => codePointAt(text, u)), [0, 1, 2, 3, 4, 5]);
  assert.equal(codePointAt(text, 2), 2); // half of a pair counts as the character
  const plain = "他说：“走吧。”";
  for (let i = 0; i <= plain.length; i++) assert.equal(utf16At(plain, i), i); // BMP: the same
});

// --- sentences and the model --------------------------------------------------------------------

test("sentences end after their mark and the closing quotes that follow", () => {
  const text = "天黑了。他问：“走吗？”她笑了……没有回答！";
  assert.deepEqual(sentenceStarts(text, 0, text.length), [0, 4, 12, 17]);
  assert.deepEqual(sentenceStarts(text, 4, 12), [4]); // one sentence inside a stretch
  assert.deepEqual(sentenceStarts("没有标点", 0, 4), [0]);
});

const unit = (key: string, start: number | undefined, end: number | undefined, speaker = "narrator") => ({
  key,
  kind: "narration",
  speaker,
  fixed: false,
  start,
  end,
});

function run(key: string, start: number, end: number, units: ReturnType<typeof unit>[], voice = "narrator"): Run {
  return { key, voice, text: "", start, end, units };
}

// Paragraph 0 is the heading; 1 has narration and a quote; 2 has a character beyond the BMP.
const PARAS = ["第一章 山路", "天黑了。风很大。张三说：“走吧。”", "𠀀山上有灯。灯灭了。"];
const RUNS: Run[] = [
  run("0.0", 0, 2, [unit("0.0", 0, 6)]),
  run("1.0", 2, 8, [unit("1.0", 0, 8)]), // two sentences, 4 and 4 characters
  run("1.1", 8, 10, [unit("1.1", 8, 17, "zhang")], "zhang"),
  run("2.0", 10, 16, [unit("2.0", 0, 10)]),
];

test("each line lies where its units' spans say, in UTF-16", () => {
  const model = listenModel(RUNS, PARAS);
  assert.deepEqual(model.runs[1].segments, [{ paragraph: 1, from: 0, to: 8 }]);
  assert.deepEqual(model.runs[1].sentences, [
    { paragraph: 1, from: 0, to: 4 },
    { paragraph: 1, from: 4, to: 8 },
  ]);
  // The 10 code points of paragraph 2 are 11 UTF-16 units: the first character is a pair.
  assert.deepEqual(model.runs[3].segments, [{ paragraph: 2, from: 0, to: 11 }]);
  assert.deepEqual(model.runs[3].start, { paragraph: 2, offset: 0 });
  assert.deepEqual(model.runs[2].start, { paragraph: 1, offset: 8 });
  // The cuts of a paragraph: its sentence and unit boundaries, 0 and its end.
  assert.deepEqual(model.cuts.get(1), [0, 4, 8, 17]);
  assert.deepEqual(model.cuts.get(2), [0, 7, 11]);
});

test("a line without spans reads its whole paragraphs", () => {
  const runs = [run("1.0", 0, 5, [unit("1.0", undefined, undefined), unit("2.0", undefined, undefined)])];
  const model = listenModel(runs, PARAS);
  assert.equal(model.runs[0].exact, false);
  assert.deepEqual(model.runs[0].segments, [
    { paragraph: 1, from: 0, to: PARAS[1].length },
    { paragraph: 2, from: 0, to: PARAS[2].length },
  ]);
  assert.deepEqual(model.runs[0].sentences, []);
  // Spans that point outside the text count as missing too; lines without units use their key.
  const bad = listenModel(
    [run("2.1", 0, 5, [unit("9.0", 0, 3)]), run("2.0", 5, 6, []), run("2.2", 6, 7, [unit("2.2", 0, 11)])],
    PARAS,
  );
  assert.equal(bad.runs[0].exact, false);
  assert.equal(bad.runs[2].exact, false); // one code point past the paragraph's end
  assert.deepEqual(bad.runs[1].segments, [{ paragraph: 2, from: 0, to: PARAS[2].length }]);
});

test("what is marked: the line, and in a long line its sentence by shared-out time", () => {
  const model = listenModel(RUNS, PARAS);
  assert.equal(markAt(model, RUNS, -1), null);
  const short = markAt(model, RUNS, 1)!;
  assert.equal(short.run, 0);
  assert.equal(short.sentence, null); // one sentence: the line alone is marked
  // Run 1 lasts 6 s over two sentences of four characters: the second from 5 s.
  const early = markAt(model, RUNS, 4.9)!;
  assert.deepEqual(early.sentence, { paragraph: 1, from: 0, to: 4 });
  const late = markAt(model, RUNS, 5)!;
  assert.deepEqual(late.sentence, { paragraph: 1, from: 4, to: 8 });
  assert.notEqual(markKey(early), markKey(late));
  assert.equal(markKey(markAt(model, RUNS, 5.5)), markKey(late)); // the same sentence: no redraw
  // The point the voice is at moves through the line by length (for turning pages).
  assert.deepEqual(markAt(model, RUNS, 6.5)!.point, { paragraph: 1, offset: 6 });
  assert.equal(markAt(model, RUNS, 9)!.speaker, "zhang");
  // Without spans the paragraph is marked, with the point shared out over it.
  const loose = listenModel([run("1.0", 0, 10, [unit("1.0", undefined, undefined)])], PARAS);
  const m = markAt(loose, [{ start: 0, end: 10 }], 5)!;
  assert.deepEqual(m.line, [{ paragraph: 1, from: 0, to: PARAS[1].length }]);
  assert.equal(m.sentence, null);
  assert.equal(m.point.offset, Math.floor(PARAS[1].length / 2));
});

test("the pieces of a paragraph keep their cuts; only how they are lit changes", () => {
  const model = listenModel(RUNS, PARAS);
  const cuts = model.cuts.get(1)!;
  const len = PARAS[1].length;
  const none = piecesOf(cuts, len, null, 1);
  assert.deepEqual(none.map((p) => [p.from, p.to, p.lit]), [[0, 4, 0], [4, 8, 0], [8, 17, 0]]);
  const first = piecesOf(cuts, len, markAt(model, RUNS, 3), 1);
  assert.deepEqual(first.map((p) => p.lit), [2, 1, 0]); // the sentence, the rest of its line
  const second = piecesOf(cuts, len, markAt(model, RUNS, 7), 1);
  assert.deepEqual(second.map((p) => [p.from, p.to]), none.map((p) => [p.from, p.to])); // same cuts
  assert.deepEqual(second.map((p) => p.lit), [1, 2, 0]);
  const quote = piecesOf(cuts, len, markAt(model, RUNS, 9), 1);
  assert.deepEqual(quote.map((p) => p.lit), [0, 0, 2]); // a short line: all of it
  // Another paragraph's mark lights nothing here; a paragraph without cuts is one piece.
  assert.deepEqual(piecesOf(cuts, len, markAt(model, RUNS, 12), 1).map((p) => p.lit), [0, 0, 0]);
  assert.deepEqual(piecesOf([], 5, null, 4), [{ from: 0, to: 5, lit: 0 }]);
});

test("where a run starts, as the player stores it", () => {
  assert.deepEqual(runSpot(RUNS[2], PARAS), { paragraph: 1, offset: 8 });
  const astral = run("2.1", 0, 1, [unit("2.1", 1, 3)]);
  assert.deepEqual(runSpot(astral, PARAS), { paragraph: 2, offset: 2 }); // after the pair
  assert.deepEqual(runSpot(RUNS[2], null), { paragraph: 1, offset: 0 }); // no text: its paragraph
});

// --- where playing starts ---------------------------------------------------------------------------

test("the first line that starts on a page; one begun on the page before is skipped", () => {
  const model = listenModel(RUNS, PARAS);
  assert.equal(firstRunFrom(model, { paragraph: 1, offset: 0 }), 1);
  assert.equal(firstRunFrom(model, { paragraph: 1, offset: 3 }), 2); // run 1 began before
  assert.equal(firstRunFrom(model, { paragraph: 2, offset: 1 }), -1); // none left in the chapter
  const range = { chapter: 1, from: { paragraph: 1, offset: 3 }, to: { paragraph: 2, offset: 5 } };
  assert.deepEqual(startFrom(model, RUNS, range, null), { how: "page", at: 8 + LINE_NUDGE });
  // The listening place on screen: resumed at its exact second.
  const heard = { chapter: 1, paragraph: 1, offset: 8, seconds: 9.25 };
  assert.deepEqual(startFrom(model, RUNS, range, heard), { how: "resume", at: 9.25 });
  // Off screen, or in another chapter: from the page.
  assert.equal(startFrom(model, RUNS, range, { ...heard, paragraph: 2, offset: 7 }).how, "page");
  assert.equal(startFrom(model, RUNS, range, { ...heard, chapter: 2 }).how, "page");
  assert.equal(startFrom(model, RUNS, range, { ...heard, seconds: null }).how, "page");
  const end = { chapter: 1, from: { paragraph: 2, offset: 4 }, to: null };
  assert.deepEqual(startFrom(model, RUNS, end, null), { how: "next" });
  assert.equal(inRange(end, 1, { paragraph: 9, offset: 0 }), true); // to the end of the part
  assert.equal(inRange(range, 1, { paragraph: 2, offset: 5 }), false); // `to` is not included
});

test("the line under a finger", () => {
  const model = listenModel(RUNS, PARAS);
  assert.equal(runAtSpot(model, { paragraph: 1, offset: 5 }), 1);
  assert.equal(runAtSpot(model, { paragraph: 1, offset: 10 }), 2);
  assert.equal(runAtSpot(model, { paragraph: 0, offset: 0 }), 0);
  const loose = listenModel([run("1.0", 0, 1, [unit("1.0", undefined, undefined)])], PARAS);
  assert.equal(runAtSpot(loose, { paragraph: 1, offset: 9 }), 0);
  assert.equal(runAtSpot(loose, { paragraph: 2, offset: 0 }), -1);
});

// --- real line breaks ------------------------------------------------------------------------------

test("line starts from the lines a paragraph reported, without its indent", () => {
  assert.deepEqual(lineStarts(["　　天黑了。风", "很大。张三说：", "“走吧。”"], 2), [0, 5, 12]);
  assert.deepEqual(lineStarts(["天黑了。"], 0), [0]);
  assert.deepEqual(lineStarts([], 2), [0]);
  assert.equal(lineIndexAt([0, 5, 12], 0), 0);
  assert.equal(lineIndexAt([0, 5, 12], 5), 1);
  assert.equal(lineIndexAt([0, 5, 12], 11), 1);
  assert.equal(lineIndexAt([0, 5, 12], 99), 2);
  assert.equal(offsetAtX([0, 5, 12], 1, 16, 0, 300), 5);
  assert.equal(offsetAtX([0, 5, 12], 1, 16, 299, 300), 11);
  assert.equal(offsetAtX([0, 5, 12], 2, 16, 150, 300), 14);
});

// A chapter of three paragraphs, laid out: 2, 3 and 1 lines of 30 points.
const TEXT = { chapters: [{ index: 4, heading: false, paragraphs: ["a".repeat(20), "b".repeat(30), "c".repeat(5)] }] };
const IDX = bookIndex(TEXT);
const PART: Part = { chapter: 4, part: 0, parts: 1, from: 0, to: 3 };
const LAYOUT = layoutOf(IDX, PART, [
  { y: 0, height: 60, lineHeight: 30 },
  { y: 70, height: 90, lineHeight: 30 },
  { y: 170, height: 30, lineHeight: 30 },
])!;

test("following by real line breaks, not by share", () => {
  // Paragraph 1's real lines start at 0, 14 and 22 (the share would say 0, 10, 20).
  const starts = [0, 14, 22];
  assert.equal(layoutLineOf(LAYOUT, { paragraph: 1, offset: 12 }, starts), 2); // its first line
  assert.equal(layoutLineOf(LAYOUT, { paragraph: 1, offset: 12 }, undefined), 3); // by share: one off
  assert.equal(layoutLineOf(LAYOUT, { paragraph: 1, offset: 29 }, starts), 4);
  assert.equal(layoutLineOf(LAYOUT, { paragraph: 1, offset: 29 }, [0, 5, 10, 15, 20]), 4); // more lines than measured
  const pages = pagesOf(LAYOUT, 100); // three lines a page
  assert.deepEqual(pages.map((p) => [p.firstLine, p.lastLine]), [[0, 2], [3, 5]]);
  assert.equal(pageOfLine(pages, 2), 0);
  assert.equal(pageOfLine(pages, 3), 1);
  // What a page shows, by real breaks: from its first line to the next page's.
  const real = (p: number) => (p === 1 ? starts : undefined);
  assert.deepEqual(rangeOfLines(LAYOUT, 0, 2, real), {
    chapter: 4,
    from: { paragraph: 0, offset: 0 },
    to: { paragraph: 1, offset: 14 },
  });
  assert.deepEqual(rangeOfLines(LAYOUT, 3, 5, real), { chapter: 4, from: { paragraph: 1, offset: 14 }, to: null });
});

test("scroll mode keeps the mark in a band in the upper third", () => {
  assert.equal(bandScroll(200, 100, 600), null); // 100 from the top: in the band (72 to 216)
  assert.equal(bandScroll(400, 100, 600), 280); // below it: to a fifth of the way down
  assert.equal(bandScroll(110, 100, 600), 0); // above it, near the start: as far as it goes
  assert.equal(bandScroll(100, 0, 0), null); // not laid out
});

// --- following, the floating window -------------------------------------------------------------------

test("following: a reading move stops it, the audio goes on; back to the voice resumes it", () => {
  let f: Follow | null = followAfter(null, "listen", 0);
  assert.deepEqual(f, { mode: "following" });
  assert.equal(followAfter(f, "menu", 10), f); // a middle tap opens the menu, nothing else
  f = followAfter(f, "move", 100);
  assert.deepEqual(f, { mode: "away", float: "open", since: 100 });
  // Not yet: the window stays open.
  assert.equal(followAfter(f, "shrink", 100 + FLOAT_OPEN_MS - 1), f);
  // Paging on while it is open counts from the last move.
  f = followAfter(f, "move", 3000);
  assert.deepEqual(f, { mode: "away", float: "open", since: 3000 });
  f = followAfter(f, "shrink", 3000 + FLOAT_OPEN_MS);
  assert.deepEqual(f, { mode: "away", float: "bubble", since: 3000 });
  assert.equal(followAfter(f, "move", 9000), f); // paging on: the bubble stays a bubble
  f = followAfter(f, "bubble", 9500);
  assert.deepEqual(f, { mode: "away", float: "open", since: 9500 });
  f = followAfter(f, "listen", 9600);
  assert.deepEqual(f, { mode: "following" }); // the window goes away
  assert.equal(followAfter(null, "bubble", 0), null);
  assert.equal(followAfter(null, "shrink", 0), null);
});

test("the floating window's timer waits what is left; one fired early finds time left", () => {
  const open: Follow = { mode: "away", float: "open", since: 100 };
  assert.equal(floatLeft(open, 100), FLOAT_OPEN_MS);
  // Fired a millisecond early: nothing shrinks, and there is still time to wait.
  const early = 100 + FLOAT_OPEN_MS - 1;
  assert.equal(followAfter(open, "shrink", early), open);
  assert.equal(floatLeft(open, early), 1);
  // When nothing is left, it shrinks.
  assert.equal(floatLeft(open, 100 + FLOAT_OPEN_MS + 7), 0);
  assert.deepEqual(followAfter(open, "shrink", 100 + FLOAT_OPEN_MS), { ...open, float: "bubble" });
  assert.equal(floatLeft({ mode: "following" }, 0), 0);
});

test("the bubble is dragged along its edge", () => {
  assert.equal(alongEdge(100, 50, 20, 400), 150);
  assert.equal(alongEdge(100, -500, 20, 400), 20);
  assert.equal(alongEdge(100, 500, 20, 400), 400);
  assert.equal(alongEdge(100, 0, 20, 10), 20); // no room: at its top
  assert.equal(edgeOf(10, 400), "left");
  assert.equal(edgeOf(300, 400), "right");
});

// --- a chapter without audio ------------------------------------------------------------------------

const chapter = (over: Partial<Chapter> = {}): Chapter => ({
  index: 3,
  kind: "chapter",
  title: "第三章",
  chars: 1000,
  attributed: true,
  audio_seconds: null,
  audio_stale: false,
  ...over,
});

function book(over: { approved?: boolean; order?: Book["render"]["order"]; attribution?: string } = {}) {
  return {
    render: { job: { state: "none", error: null }, approved: over.approved ?? true, first: 0, order: over.order ?? [] },
    attribution: { state: over.attribution ?? "done" },
  } as unknown as Pick<Book, "render" | "attribution">;
}

test("a chapter without audio says why, by its state", () => {
  const none = new Set<number>();
  assert.equal(audioState(book(), chapter({ audio_seconds: 300 }), false, none).kind, "play");
  assert.equal(audioState(book(), chapter({ audio_seconds: 300, audio_stale: true }), false, none).kind, "play");
  assert.equal(audioState(book(), chapter({ audio_seconds: 0 }), false, none).kind, "empty");
  // Offline: only what is on the phone plays; the rest says the phone lacks it.
  assert.equal(audioState(book(), chapter({ audio_seconds: 300 }), true, none).kind, "offline");
  assert.equal(audioState(null, chapter({ audio_seconds: 300 }), true, new Set([3])).kind, "play");
  assert.equal(audioState(book(), chapter(), true, none).kind, "offline");
  // Rendering or queued: it waits and goes on by itself.
  const running = audioState(book({ order: [{ chapter: 3, state: "running" }] }), chapter(), false, none);
  assert.equal(running.kind, "rendering");
  assert.equal(waitsByItself(running), true);
  const queued = audioState(book({ order: [{ chapter: 3, state: "queued" }] }), chapter(), false, none);
  assert.equal(queued.kind, "queued");
  assert.equal(waitsByItself(queued), true);
  // Not analysed: the analysis is offered (or is under way).
  assert.equal(audioState(book(), chapter({ attributed: false }), false, none).kind, "unanalysed");
  assert.equal(audioState(book({ attribution: "running" }), chapter({ attributed: false }), false, none).kind, "analysing");
  // The trial chapter not approved: Studio.
  assert.equal(audioState(book({ approved: false }), chapter(), false, none).kind, "approval");
  // Analysed, approved, no job: "Render this next".
  assert.deepEqual(audioState(book(), chapter(), false, none), { kind: "unrendered", offer: true });
  assert.equal(waitsByItself({ kind: "unrendered", offer: true }), false);
});

test("a chapter that could not be opened is held, saying why", () => {
  // A failed fetch from the cloud keeps its reason, and does not wait by itself.
  assert.deepEqual(openFailure("drive_offline"), { kind: "cloud", code: "drive_offline" });
  assert.deepEqual(openFailure("drive_missing"), { kind: "cloud", code: "drive_missing" });
  assert.equal(waitsByItself({ kind: "cloud", code: "drive_check" }), false);
  // The laptop unreachable and nothing to fetch: as a chapter not on the phone.
  assert.deepEqual(openFailure("network"), { kind: "offline" });
  // Anything else is not held.
  for (const other of [null, undefined, 404, "notfound", "drive_", "drive_X", "xdrive_offline"]) assert.equal(openFailure(other), null, String(other));
});

test("playing goes on to the chapter beside, passing over empty ones only", () => {
  const chapters = [
    chapter({ index: 0, audio_seconds: 10 }),
    chapter({ index: 1, audio_seconds: 0 }),
    chapter({ index: 2, audio_seconds: null }),
    chapter({ index: 3, audio_seconds: 20 }),
  ];
  assert.equal(chapterBeside(chapters, 0, 1)?.index, 2); // stops at the one without audio
  assert.equal(chapterBeside(chapters, 2, -1)?.index, 0);
  assert.equal(chapterBeside(chapters, 3, 1), null);
  assert.equal(chapterBeside(chapters, 9, 1), null);
});

test("the cost of analysing the rest of the book", () => {
  const chapters = [chapter({ attributed: false, chars: 3000 }), chapter({ attributed: true, chars: 9000 })];
  // A laptop older than the choice of model sends only the CNY price.
  const old = bookModel({ cny_per_1k_chars_peak: 2 });
  assert.equal(old.provider_name, "DeepSeek");
  assert.deepEqual(analysisCost(chapters, old), { peak: 6, offpeak: 3, currency: "CNY" });
  const model = { ...old, provider: "openai", currency: "USD" as const, per_1k_chars: 1, has_offpeak: false };
  assert.equal(bookModel({ model, cny_per_1k_chars_peak: 7 }), model);
  assert.deepEqual(analysisCost(chapters, model), { peak: 3, offpeak: null, currency: "USD" });
  const t = (key: string, vars?: object) => key + JSON.stringify(vars);
  assert.equal(estimateText(t, analysisCost(chapters, old)), 'attribEstimate{"peak":"¥6.00","offpeak":"¥3.00"}');
  assert.equal(estimateText(t, analysisCost(chapters, model)), 'attribEstimateFlat{"cost":"$3.00"}');
  assert.deepEqual([money("USD", 12.34), money("USD", 0.001), money("CNY", 0)], ["$12.3", "<$0.01", "¥0.00"]);
});

// --- speed ------------------------------------------------------------------------------------------

test("speed: 0.75x to 2x in steps of 0.05x", () => {
  assert.equal(validRate(1.13), 1.15);
  assert.equal(validRate(0.5), 0.75);
  assert.equal(validRate(3), 2);
  assert.equal(validRate(Number.NaN), 1);
  assert.equal(validRate("1.5"), 1);
  assert.equal(validRate(0.8), 0.8); // speeds kept by the older choices stay
  assert.equal(rateAt(0), 0.75);
  assert.equal(rateAt(1), 2);
  assert.equal(rateAt(0.2), 1);
  assert.equal(rateFraction(1), 0.2);
  for (let k = 0; k <= 25; k++) {
    const r = validRate(0.75 + k * 0.05);
    assert.equal(rateAt(rateFraction(r)), r); // every step can be reached and read back
  }
  assert.equal(rateText(1), "1×");
  assert.equal(rateText(1.25), "1.25×");
});

// --- two places per book ------------------------------------------------------------------------------

const local = (over: Partial<LocalPosition> = {}): LocalPosition => ({
  chapter: 1,
  paragraph: 0,
  offset: 0,
  seconds: null,
  updated: 1000,
  synced: true,
  ...over,
});

test("the places as stored; one place of an older version becomes both", () => {
  const old = local({ paragraph: 4 });
  const places = storedPlaces(null, old);
  assert.deepEqual(places, { reading: old, listening: old });
  assert.deepEqual(storedPlaces(null, null), NO_PLACES);
  const both = storedPlaces({ reading: local({ paragraph: 2 }), listening: { chapter: "x" } }, old);
  assert.equal(both.reading?.paragraph, 2);
  assert.equal(both.listening, null); // a damaged place, the other kept
});

test("a move sets one place, or both with one time, always later than what it replaces", () => {
  const start: Places = { reading: local({ updated: 5000 }), listening: local({ updated: 9000, seconds: 3 }) };
  const read = movedPlaces(start, "reading", { chapter: 2, paragraph: 1, seconds: null }, 1000);
  assert.equal(read.reading!.updated, 5001); // the clock is behind: still later
  assert.equal(read.listening, start.listening); // the other place is not touched
  assert.equal(read.reading!.synced, false);
  const heard = movedPlaces(start, "listening", { chapter: 2, paragraph: 1, seconds: 7.123 }, 20_000);
  assert.equal(heard.listening!.seconds, 7.12);
  assert.equal(heard.reading, start.reading);
  const both = movedPlaces(start, "both", { chapter: 3, paragraph: 2, offset: 6, seconds: 1 }, 2000);
  assert.equal(both.reading, both.listening); // the same while following
  assert.equal(both.reading!.updated, 9001); // later than both
});

test("only the places the laptop has not seen are sent", () => {
  assert.equal(placesToSend({ reading: local(), listening: local() }), null);
  assert.equal(placesToSend(NO_PLACES), null);
  const sent = placesToSend({ reading: local({ synced: false, paragraph: 3 }), listening: local() });
  assert.deepEqual(sent, { reading: { chapter: 1, paragraph: 3, offset: 0, seconds: null, updated: 1000 } });
  assert.equal(allSynced({ reading: local(), listening: null }), true);
  assert.equal(allSynced({ reading: local(), listening: local({ synced: false }) }), false);
});

test("after an exchange each place is reconciled by itself", () => {
  const sent: Places = { reading: local({ synced: false, updated: 2000 }), listening: local({ updated: 1500 }) };
  // Nothing moved meanwhile: the laptop's answer for each place.
  const answer = {
    reading: { chapter: 1, paragraph: 0, offset: 0, seconds: null, updated: 2000 },
    listening: { chapter: 5, paragraph: 2, offset: 0, seconds: 40, updated: 3000 }, // another device
  };
  const after = reconcilePlaces(sent, sent, answer);
  assert.equal(after.reading!.synced, true);
  assert.equal(after.listening!.chapter, 5);
  // The reading place moved while the request was out: it stays, the listening one is taken.
  const moved = { ...sent, reading: local({ synced: false, updated: 2500, paragraph: 9 }) };
  const kept = reconcilePlaces(sent, moved, answer);
  assert.equal(kept.reading, moved.reading);
  assert.equal(kept.listening!.chapter, 5);
  // The same answer as held: the same object, nothing to store.
  const held: Places = { reading: { ...answer.reading, synced: true }, listening: { ...answer.listening, synced: true } };
  assert.equal(reconcilePlaces(held, held, answer), held);
  // An older laptop's answer without places leaves them as they are.
  assert.equal(reconcilePlaces(sent, sent, { position: answer.reading }), sent);
});

test("places sent one at a time: only that one is sent, taken back, or refused", () => {
  // The listening place points at a chapter the laptop no longer has; the reading place is good.
  const held: Places = {
    reading: local({ synced: false, chapter: 3, paragraph: 4, updated: 2000 }),
    listening: local({ synced: false, chapter: 12, seconds: 5, updated: 2100 }),
  };
  assert.deepEqual(Object.keys(placesToSend(held, ["reading"])!), ["reading"]);
  assert.equal(placesToSend({ ...held, reading: local() }, ["reading"]), null);
  // The reading place alone is taken; the laptop's older listening place does not replace
  // the phone's, which was not sent.
  const answer = {
    reading: { chapter: 3, paragraph: 4, offset: 0, seconds: null, updated: 2000 },
    listening: { chapter: 1, paragraph: 0, offset: 0, seconds: 9, updated: 500 },
  };
  const after = reconcilePlaces(held, held, answer, ["reading"]);
  assert.equal(after.reading!.synced, true);
  assert.equal(after.listening, held.listening);
  // Then the listening place alone is refused: it stops being sent; the reading one stays.
  const refused = refusedPlaces(after, after, ["listening"]);
  assert.equal(refused.listening!.synced, true);
  assert.equal(refused.listening!.chapter, 12);
  assert.equal(refused.reading, after.reading);
  // Refusing one never marks the other, though it is unsent too.
  const one = refusedPlaces(held, held, ["listening"]);
  assert.equal(one.reading, held.reading);
  assert.equal(allSynced(one), false);
});

test("places the laptop refused stop being sent; one moved since is still sent", () => {
  const sent: Places = { reading: local({ synced: false }), listening: local({ synced: false, seconds: 1 }) };
  const current: Places = { ...sent, listening: local({ synced: false, seconds: 2, updated: 1001 }) };
  const after = refusedPlaces(sent, current);
  assert.equal(after.reading!.synced, true);
  assert.equal(after.listening, current.listening);
});
