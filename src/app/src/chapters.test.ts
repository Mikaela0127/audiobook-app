import assert from "node:assert/strict";
import test from "node:test";

import { chapterLines, chineseNumber } from "./chapters.ts";

test("numbers as chapter headings write them", () => {
  const cases: [string, number | null][] = [
    ["一", 1], ["十", 10], ["十二", 12], ["二十", 20], ["一百零三", 103], ["两百一十", 210],
    ["一千二百三十四", 1234], ["一二〇", 120], ["12", 12], ["１２", 12], ["十百", null], ["终", null], ["", null],
  ];
  for (const [text, n] of cases) assert.equal(chineseNumber(text), n, text);
});

const chapter = (title: string, kind = "chapter") => ({ kind, title });
const lines = (...chapters: { kind: string; title: string }[]) =>
  chapterLines(chapters, (c) => c.title).map((l) => `${l.number}|${l.name}`);

test("a chapter's number stands apart from its name", () => {
  assert.deepEqual(lines(chapter("第一章 灯塔"), chapter("第2章：旧信"), chapter("Chapter 3. The box")), [
    "1|灯塔",
    "2|旧信",
    "3|The box",
  ]);
  // The text before the first heading is not counted.
  assert.deepEqual(lines(chapter("前文", "preamble"), chapter("第一回 起")), ["|前文", "1|起"]);
});

test("a number at the start without the word for chapter goes too", () => {
  const twelve = Array.from({ length: 11 }, (_, i) => chapter(`x${i}`));
  assert.deepEqual(lines(chapter("一·灯塔"), chapter("2. 旧信"), chapter("三、两只铁盒"), chapter("04 潮水")), [
    "1|灯塔",
    "2|旧信",
    "3|两只铁盒",
    "4|潮水",
  ]);
  assert.equal(lines(...twelve, chapter("十二·山路")).at(-1), "12|山路");
  assert.deepEqual(lines(chapter("第一章．灯塔"), chapter("2 – 旧信"), chapter("Chapter 3 1984")), ["1|灯塔", "2|旧信", "3|1984"]);
  // Not a number of its own: part of the name, a decimal, a range, another chapter's.
  const whole = ["一个人", "1.5倍", "1-2 灯塔", "1——2", "1..5", "Chapter 1.5", "Chapter 1-2", "Chapter 1a", "三·旧信", "一·", "1984"];
  for (const title of whole) assert.deepEqual(lines(chapter(title)), [`1|${title}`]);
});

test("a heading that says another number, or nothing else, stays whole", () => {
  assert.deepEqual(lines(chapter("第一章 起"), chapter("第一章 又起"), chapter("第三章"), chapter("尾声")), [
    "1|起",
    "2|第一章 又起",
    "3|第三章",
    "4|尾声",
  ]);
  assert.deepEqual(lines(chapter("整本书", "whole")), ["|整本书"]);
});
