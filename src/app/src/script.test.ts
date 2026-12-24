// Showing a book in Traditional characters without moving an offset (script.ts), with
// OpenCC's own cn-to-tw build, the one the reader loads, and its reverse for search.
// Invented sentences only.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as CN2T from "opencc-js/cn2t";
import * as T2CN from "opencc-js/t2cn";

import { searchBook } from "./reader.ts";
import {
  cachedConversion,
  convertKeepingOffsets,
  convertParts,
  mergeHits,
  sameShape,
  searchQueries,
  writtenInTraditional,
  type Convert,
} from "./script.ts";

const toTw: Convert = CN2T.Converter({ from: "cn", to: "tw" });
const toCn: Convert = T2CN.Converter({ from: "tw", to: "cn" });
const show = (text: string) => convertKeepingOffsets(text, toTw);

test("phrase-aware cn to tw, as the reader shows it", () => {
  assert.equal(show("她的头发很长。"), "她的頭髮很長。");
  assert.equal(show("皇后走进来了。"), "皇后走進來了。"); // 后 stays in 皇后
  assert.equal(show("后来他把桌子擦干净了！"), "後來他把桌子擦乾淨了！");
  assert.equal(show("他着急地说"), "他著急地說"); // Taiwan's form of 着
  assert.equal(show("一只乌龟在软件里"), "一隻烏龜在軟件裡"); // no Taiwan vocabulary: 軟件 stays
  assert.equal(show(""), "");
});

test("mixed punctuation, Latin letters and digits keep their places", () => {
  const original = "“干什么？”她问。……OK，第3回：头发——乱了!";
  const shown = show(original);
  assert.ok(sameShape(original, shown));
  assert.equal(shown, "“幹什麼？”她問。……OK，第3回：頭髮——亂了!");
});

test("a character made of two code units stays in place", () => {
  const original = "𠮷野家的面条很好吃";
  const shown = show(original);
  assert.equal(shown, "𠮷野家的麵條很好吃");
  assert.ok(sameShape(original, shown));
  assert.equal(shown.indexOf("麵條"), original.indexOf("面条"));
});

test("a conversion that changes the length: converted piece by piece, the rest kept", () => {
  // 覆𫗧 (𫗧 is two code units) becomes 覆餗 (one): the whole paragraph would get shorter.
  const original = "他说这是覆𫗧之忧，头发都白了。";
  assert.notEqual(toTw(original).length, original.length);
  const shown = show(original);
  assert.equal(shown.length, original.length);
  assert.ok(sameShape(original, shown));
  // The piece after the comma still gets the phrase rules; in the other only 𫗧 stays.
  assert.equal(shown, "他說這是覆𫗧之憂，頭髮都白了。");
});

test("the same length but the two-unit characters moved: kept character by character", () => {
  // 㓆 (one unit) becomes 𠗣 (two), 𫗧 (two) becomes 餗 (one): the length holds, the places do not.
  const original = "㓆覆𫗧";
  const whole = toTw(original);
  assert.equal(whole.length, original.length);
  assert.ok(!sameShape(original, whole));
  assert.equal(show(original), "㓆覆𫗧");
});

test("offsets into the original find the same text in what is shown", () => {
  const paragraph = "她说头发乱了，皇后笑着把门关上。后面的人都走了。";
  const shown = show(paragraph);
  const book = { chapters: [{ index: 0, heading: false, paragraphs: [paragraph] }] } as never;
  for (const [query, expected] of [
    ["头发", "頭髮"],
    ["皇后", "皇后"],
    ["后面", "後面"],
    ["关上", "關上"],
  ]) {
    const hit = searchBook(book, query).hits[0];
    assert.ok(hit, query);
    assert.equal(shown.slice(hit.offset, hit.offset + query.length), expected);
  }
});

test("shape: length and the places of two-unit characters", () => {
  assert.ok(sameShape("ab", "xy"));
  assert.ok(!sameShape("ab", "abc"));
  assert.ok(sameShape("a𠮷", "b𠮷"));
  assert.ok(!sameShape("𠮷a", "a𠮷"));
  assert.ok(!sameShape("aa", "𠮷")); // same length, different shape
});

test("any conversion is held to the shape (an invented converter)", () => {
  const stretch: Convert = (s) => s.replace(/a/g, "aa").replace(/b/g, "B");
  assert.equal(convertKeepingOffsets("abc, b!", stretch), "aBc, B!");
  const swap: Convert = (s) => s.replace(/x/g, "y");
  assert.equal(convertKeepingOffsets("x-x", swap), "y-y");
});

test("a search snippet is converted as one piece and cut where it was", () => {
  assert.deepEqual(convertParts(["她的", "头发", "很长"], toTw), ["她的", "頭髮", "很長"]);
  assert.deepEqual(convertParts(["", "皇后", "走了"], toTw), ["", "皇后", "走了"]);
  assert.deepEqual(convertParts(["覆", "𫗧", "之忧"], toTw), ["覆", "𫗧", "之憂"]);
});

test("conversions are remembered", () => {
  let calls = 0;
  const counted = cachedConversion((s) => {
    calls++;
    return s.toUpperCase();
  }, 2);
  assert.equal(counted("ab"), "AB");
  assert.equal(counted("ab"), "AB");
  assert.equal(calls, 1);
  counted("cd");
  counted("ef"); // over the limit: it starts again
  counted("ab");
  assert.equal(calls, 4);
});

test("a search query typed in Traditional also looks for its Simplified form", () => {
  assert.deepEqual(searchQueries("頭髮", toCn), ["頭髮", "头发"]);
  assert.deepEqual(searchQueries(" 头发 ", toCn), ["头发"]); // already in the book's form
  assert.deepEqual(searchQueries("皇后", toCn), ["皇后"]);
  assert.deepEqual(searchQueries("頭髮", null), ["頭髮"]);
  assert.deepEqual(searchQueries("  ", toCn), []);
  assert.deepEqual(
    searchQueries("x", () => {
      throw new Error("no");
    }),
    ["x"],
  );
});

test("hits of both searches in reading order, each place once", () => {
  const book = {
    chapters: [
      { index: 5, heading: false, paragraphs: ["头发长了。", "他的頭髮白了。"] },
      { index: 2, heading: false, paragraphs: ["剪了头发。"] },
    ],
  } as never;
  const order = (chapter: number) => (chapter === 5 ? 0 : 1);
  const merged = mergeHits(
    searchQueries("頭髮", toCn).map((q) => searchBook(book, q)),
    order,
    10,
  );
  assert.deepEqual(
    merged.hits.map((h) => [h.chapter, h.paragraph, h.offset]),
    [
      [5, 0, 0],
      [5, 1, 2],
      [2, 0, 2],
    ],
  );
  assert.equal(merged.more, false);
  const cut = mergeHits([searchBook(book, "头发"), searchBook(book, "头发")], order, 1);
  assert.equal(cut.hits.length, 1);
  assert.equal(cut.more, true);
});

test("a book written in Traditional characters is told from one in Simplified", () => {
  const book = (...chapters: string[][]) => chapters.map((paragraphs) => ({ paragraphs }));
  const simplified = "他们说：“这个时候还没有来，我们见了再问。”";
  const traditional = "他們說：「這個時候還沒有來，我們見了再問。」";
  assert.equal(writtenInTraditional(book([simplified])), false);
  assert.equal(writtenInTraditional(book([traditional])), true);
  // What the reader converts for display is Traditional by the same check.
  assert.equal(writtenInTraditional(book([show(simplified)])), true);
  // Nothing to tell by: no book, no text, English, characters both scripts share.
  assert.equal(writtenInTraditional([]), false);
  assert.equal(writtenInTraditional(book([], [""])), false);
  assert.equal(writtenInTraditional(book(["Chapter 1", "皇后在屋里坐下。"])), false);
  // A few quoted words, or a notice in front, in the other script do not decide.
  assert.equal(writtenInTraditional(book(["本书由热心读者整理，请支持正版，谢谢。"], Array(50).fill(traditional))), true);
  assert.equal(writtenInTraditional(book(Array(50).fill(simplified), ["匾上寫著「門東風馬」。"])), false);
});

test("the script check samples a long book all over, not only its chapter headings", () => {
  const simplified = "他们说这里没有门。";
  const traditional = "他們說這裡沒有門。";
  // The first tenth is in the other script; chapters of uneven length, one of them empty.
  const uneven = [Array(3000).fill(simplified), [], Array(7).fill(traditional), Array(27000).fill(traditional)];
  assert.equal(writtenInTraditional(uneven.map((paragraphs) => ({ paragraphs }))), true);
  // A bare heading and one paragraph in every chapter, whatever their number.
  for (let count = 1; count <= 1200; count += 7) {
    const even = Array.from({ length: count }, (_, i) => ({ paragraphs: [`第${i + 1}章`, traditional] }));
    assert.equal(writtenInTraditional(even), true, String(count));
  }
});
