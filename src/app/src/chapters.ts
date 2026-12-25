// Chapter headings in a list, pure (tested in chapters.test.ts): the number in a column of
// its own and the name without it, as on a table of contents.
import type { Chapter } from "./types";

const DIGITS = "零一二三四五六七八九";
const UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

/** A whole number written in Chinese (up to 九千九百九十九) or in digits; null: neither. */
export function chineseNumber(text: string): number | null {
  const ascii = text.replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10));
  if (/^[0-9]{1,6}$/.test(ascii)) return Number(ascii);
  const plain = text.replace(/〇/g, "零").replace(/两|兩/g, "二");
  if (!/^[零一二三四五六七八九十百千]+$/.test(plain)) return null;
  if (!/[十百千]/.test(plain)) return Number(Array.from(plain, (c) => DIGITS.indexOf(c)).join("")); // 一二〇: 120
  let sum = 0;
  let digit = 0;
  let last = Infinity;
  for (const c of plain) {
    const unit = UNITS[c];
    if (unit === undefined) digit = DIGITS.indexOf(c);
    else {
      if (unit >= last) return null; // 十百: not a number
      sum += (digit || 1) * unit;
      last = unit;
      digit = 0;
    }
  }
  return sum + digit;
}

const HEADING = /^(?:第\s*([^\s第章回节節]{1,9})\s*[章回节節]|chapter\s+(\d{1,6})(?![0-9a-z]|[.–-]\d))[\s:：.．、·—–-]*/i;
// "一·灯塔", "2. 旧信": the number alone, then a mark or a space, and no further digit (1.5, 1-2).
const NUMBERED = /^([0-9０-９]{1,6}|[零〇一二两兩三四五六七八九十百千]{1,9})[\s:：.．、·—–-]+(?![\s:：.．、·—–0-9０-９-])/;

export type ChapterLine = { number: string; name: string };

/**
 * One line for each chapter. `number`: its place among the chapters, not counting the text
 * before the first heading (as "go to chapter" counts). The name loses its own number only
 * when that says the same and a name is left; a book that counts anew in each volume keeps it.
 */
export function chapterLines(chapters: Pick<Chapter, "kind" | "title">[], nameOf: (c: Pick<Chapter, "kind" | "title">) => string): ChapterLine[] {
  let n = 0;
  return chapters.map((c) => {
    const name = nameOf(c);
    if (c.kind !== "chapter") {
      if (c.kind !== "preamble") n++;
      return { number: "", name };
    }
    n++;
    const m = HEADING.exec(name) ?? NUMBERED.exec(name);
    const said = m ? chineseNumber(m[1] ?? m[2]) : null;
    const rest = m ? name.slice(m[0].length).trim() : "";
    return { number: String(n), name: said === n && rest ? rest : name };
  });
}
