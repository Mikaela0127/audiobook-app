import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { lookOf, markColours, mix } from "./look.ts";
import { coloursOf, DEFAULT_SETTINGS, THEME_NAMES } from "./reader.ts";
import { COVER_COLOURS, coverMeasures, coverTitle } from "./shelf.ts";
import { isDark, validChoice, windowMode } from "./themeChoice.ts";
import {
  CAST_COLOURS,
  castColour,
  COVER_INK,
  DARK,
  initialOf,
  LIGHT,
  NARRATOR,
  NARRATOR_ID,
  type Palette,
} from "./tokens.ts";

/** WCAG contrast of two opaque colours. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    assert.match(hex, /^#[0-9a-f]{6}$/);
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const modes: [string, Palette][] = [
  ["light", LIGHT],
  ["dark", DARK],
];

for (const [name, c] of modes)
  test(`text reaches 4.5:1 on everything it is set on (${name})`, () => {
    const page = { background: c.background, surface: c.surface, control: c.control };
    const pairs: [string, string, Record<string, string>][] = [
      ["text", c.text, { ...page, accentSoft: c.accentSoft, selected: c.selected, warnSoft: c.warnSoft }],
      ["muted", c.muted, page],
      ["accentInk", c.accentInk, { ...page, accentSoft: c.accentSoft }],
      ["warn", c.warn, { ...page, warnSoft: c.warnSoft }],
      ["onAccent", c.onAccent, { accent: c.accent }],
    ];
    for (const [role, ink, grounds] of pairs)
      for (const [ground, paper] of Object.entries(grounds)) {
        const got = contrast(ink, paper);
        assert.ok(got >= 4.5, `${role} on ${ground}: ${got.toFixed(2)}`);
      }
    // What is not text but has to be seen: 3:1.
    for (const [role, mark] of [["accent", c.accent], ["switchOff", c.switchOff]] as const)
      for (const [ground, paper] of Object.entries({ background: c.background, surface: c.surface })) {
        const got = contrast(mark, paper);
        assert.ok(got >= 3, `${role} on ${ground}: ${got.toFixed(2)}`);
      }
  });

test("a character's initial is readable on its colour, light and dark", () => {
  for (const tints of [...CAST_COLOURS, NARRATOR])
    for (const { ink, wash } of [tints.light, tints.dark]) {
      const got = contrast(ink, wash);
      assert.ok(got >= 4.5, `${ink} on ${wash}: ${got.toFixed(2)}`);
    }
});

test("the page's own text is readable on every character's wash", () => {
  for (const tints of [...CAST_COLOURS, NARRATOR]) {
    assert.ok(contrast(LIGHT.text, tints.light.wash) >= 4.5);
    assert.ok(contrast(DARK.text, tints.dark.wash) >= 4.5);
  }
});

/** An id for each of the characters' colours, and the narrator's. */
const SPEAKERS = [
  ...CAST_COLOURS.map((c) => {
    for (let i = 0; ; i++) if (castColour(`c${i}`, false) === c.light) return `c${i}`;
  }),
  NARRATOR_ID,
  "",
];

/** What a see-through colour looks like on `ground`. */
function on(ground: string, colour: string): string {
  const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(colour);
  if (!m) return colour;
  const hex = "#" + m.slice(1, 4).map((v) => Number(v).toString(16).padStart(2, "0")).join("");
  return mix(ground, hex, Number(m[4]));
}

for (const name of THEME_NAMES)
  test(`the reader on ${name}: the text on every speaker's colour, and the controls`, () => {
    const colours = coloursOf({ ...DEFAULT_SETTINGS, theme: name }, false);
    const look = lookOf(colours);
    const reaches = (ink: string, paper: string, least: number, what: string) => {
      const got = contrast(ink, paper);
      assert.ok(got >= least, `${what}: ${got.toFixed(2)}`);
    };
    for (const speaker of SPEAKERS)
      for (const colour of [true, false]) {
        const { line, now } = markColours(look, speaker, colour);
        reaches(look.ink, now, 4.5, `text on the sentence of ${speaker}`);
        reaches(look.ink, line, 4.5, `text on the line of ${speaker}`);
        // The mark is seen on the page, and its sentence in the line.
        reaches(now, look.paper, 1.15, `the sentence of ${speaker} on the page`);
        reaches(now, line, 1.08, `the sentence of ${speaker} in its line`);
      }
    for (const [ground, paper] of [["page", look.paper], ["sheet", look.surface]] as const) {
      for (const ink of ["ink", "muted", "accent", "warn"] as const) reaches(look[ink], paper, 4.5, `${ink} on the ${ground}`);
      reaches(look.accent, on(paper, look.wash), 4.5, `what is chosen on the ${ground}`);
      reaches(look.ink, on(paper, look.control), 4.5, `a button on the ${ground}`);
      reaches(look.muted, on(paper, look.control), 4.5, `a choice not made on the ${ground}`);
      reaches(look.fill, paper, 3, `the play button on the ${ground}`);
    }
    reaches(look.ink, look.selected, 4.5, "the choice made");
    reaches(look.onFill, look.fill, 4.5, "on the play button");
  });

test("a character's mark in the reader has the hue of its avatar", () => {
  const day = lookOf({ background: "#ffffff", text: "#000000", dark: false });
  const night = lookOf({ background: "#000000", text: "#ffffff", dark: true });
  for (const id of SPEAKERS.slice(0, 8)) {
    assert.equal(markColours(day, id, true).now, castColour(id, false).wash);
    assert.equal(markColours(night, id, true).now, castColour(id, true).wash);
  }
  // The narrator, and everyone with the setting off, has the accent's.
  assert.equal(markColours(day, NARRATOR_ID, true).now, LIGHT.accentSoft);
  assert.equal(markColours(day, SPEAKERS[0]!, false).now, LIGHT.accentSoft);
});

test("colours of the user's own that are close together: the mark is thinned, not the text lost", () => {
  const { background, text } = { background: "#1e2a36", text: "#8a94a0" };
  const look = lookOf({ background, text, dark: true });
  for (const id of SPEAKERS) {
    const { now } = markColours(look, id, true);
    assert.ok(contrast(text, now) >= Math.min(4.5, contrast(text, background)) * 0.8, id);
  }
});

test("a page of the user's own in a middle tone with light text: sheets and choices stay readable", () => {
  for (const background of ["#7a7a7a", "#4f8a6b", "#8a6a5a"]) {
    const page = contrast("#ffffff", background);
    const look = lookOf({ background, text: "#ffffff", dark: false });
    assert.ok(contrast(look.ink, look.surface) >= Math.min(4.5, page), background);
    assert.ok(contrast(look.ink, look.selected) >= Math.min(4.5, page), background);
  }
});

test("a character keeps one colour, the narrator is neutral", () => {
  assert.equal(castColour("a", false), castColour("a", false));
  assert.equal(castColour(NARRATOR_ID, true), NARRATOR.dark);
  const at = (id: string) => CAST_COLOURS.findIndex((c) => c.light === castColour(id, false));
  const ids = ["a", "b", "c", "d", "e", "a+b", "narrator2", "x9"];
  assert.ok(ids.every((id) => at(id) >= 0 && CAST_COLOURS[at(id)].dark === castColour(id, true)));
  assert.ok(new Set(ids.map(at)).size >= 4);
  // The demo book's three differ, as in the approved picture: green, orange, blue.
  assert.deepEqual(["lin-wan", "yan", "zhou-bo"].map(at), [7, 3, 1]);
});

test("initials", () => {
  assert.deepEqual(["林晚", "阿岩", "周伯", "旁白", "小满", "阿", "alice", " Bob ", ""].map(initialOf), [
    "林", "岩", "周", "旁", "满", "阿", "A", "B", "?",
  ]);
});

test("Auto follows the phone, a choice does not", () => {
  assert.equal(validChoice("dark"), "dark");
  assert.equal(validChoice(null), "auto");
  assert.equal(validChoice("black"), "auto");
  assert.deepEqual([isDark("auto", "dark"), isDark("auto", "light"), isDark("auto", null)], [true, false, false]);
  assert.deepEqual([isDark("dark", "light"), isDark("light", "dark")], [true, false]);
  // A reader that follows the phone needs the window to follow it too.
  assert.equal(windowMode("light", false), "light");
  assert.equal(windowMode("light", true), "unspecified");
  assert.equal(windowMode("auto", false), "unspecified");
});

test("a cover made from the title", () => {
  for (const colour of COVER_COLOURS) assert.ok(contrast(COVER_INK, colour) >= 4.5, colour);
  assert.deepEqual(coverTitle("雾港来信"), { way: "down", columns: ["雾港来信"], size: 0.2 });
  const parts = coverTitle("三体Ⅱ：黑暗森林");
  assert.deepEqual(parts.way === "down" && parts.columns, ["三体Ⅱ", "黑暗森林"]);
  // A long one: three columns at the most, and a mark that it goes on.
  const long = coverTitle("很久很久以前的一个很长很长的书名，还有一个更长的副标题");
  assert.ok(long.way === "down" && long.columns.length === 3 && long.columns[2].endsWith("…"));
  // No column is taller than the cover: 1.4 times its width, less the padding.
  for (const title of ["雾港来信", "一二三四五", "一二三四五六七八九十", "很久很久以前的一个很长很长的书名啊"]) {
    const c = coverTitle(title);
    assert.ok(c.way === "down");
    const tall = Math.max(...c.columns.map((x) => Array.from(x).length));
    assert.ok(c.size * 1.23 * tall + c.size <= 1.4, title);
  }
  assert.equal(coverTitle("The Lighthouse Letters").way, "across");
  assert.equal(coverTitle("").way, "across");
  // A part too long for one column fills its columns evenly: no character left alone.
  const even = coverTitle("雾港灯塔来信集");
  assert.deepEqual(even.way === "down" && even.columns, ["雾港灯塔", "来信集"]);
  // Chinese brackets or marks alone do not stand Latin letters on each other, and nothing is left blank.
  for (const title of ["《1984》", "《The Great Gatsby》", "A、B", "《》"])
    assert.deepEqual(coverTitle(title), { way: "across", text: title, size: 0.14 }, title);
  // A short title in three parts keeps all three.
  const three = coverTitle("一·二·三");
  assert.deepEqual(three.way === "down" && three.columns, ["一", "二", "三"]);
  // The author, when the title names one, is not part of what is set.
  for (const title of ["雾港来信 作者：某某", "雾港来信（作者: 某某）", "《雾港来信》作者：某 某", "雾港来信-作者：某某"])
    assert.deepEqual(coverTitle(title), coverTitle("雾港来信"), title);
  for (const title of ["作者：某某", "作者的来信", "寻找作者"]) {
    const set = coverTitle(title);
    assert.ok(set.way === "down" && set.columns.join("").includes("作者"), title);
  }
});

test("the lines on a made cover keep clear of its title", () => {
  const titles = ["茶路", "港口的", "雾港来信", "一二三四五", "一二三四五六七八九十", "三体Ⅱ：黑暗森林", "很久很久以前的一个很长很长的书名啊", "The Lighthouse Letters", ""];
  for (const width of [58, 92, 99, 112, 155])
    for (const title of titles) {
      const height = Math.round(width * 1.4);
      const m = coverMeasures(coverTitle(title), width, height);
      assert.ok(m.titleEnd <= height, `${title} at ${width}`);
      if (m.lines.length === 0) continue;
      assert.ok(m.lines.length >= 3, `${title} at ${width}`);
      assert.ok(height - Math.max(...m.lines) - 0.5 > m.titleEnd, `${title} at ${width}`);
    }
  // A title of four characters, the most common, keeps its lines at every size the app draws.
  for (const width of [58, 92, 99, 112, 155])
    assert.ok(coverMeasures(coverTitle("雾港来信"), width, Math.round(width * 1.4)).lines.length >= 3, String(width));
});

test("no screen has a colour of its own", () => {
  // The reader's page has its own themes, and colours the reader of a book picks.
  const own = new Set(["Reader.tsx", "readerSheets.tsx"]);
  const dir = new URL("./screens/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".tsx") && !own.has(f));
  for (const [file, text] of [
    ...files.map((f) => [f, readFileSync(new URL(f, dir), "utf8")]),
    ...["ui.tsx", "cover.tsx", "mini.tsx", "icon.tsx", "theme.tsx", "../App.tsx"].map((f) => [
      f,
      readFileSync(new URL("./" + f, import.meta.url), "utf8"),
    ]),
  ])
    assert.deepEqual(text.match(/["'](#[0-9a-fA-F]{3,8}|rgba?\([^"']*)["']/g) ?? [], [], file);
});

test("what Android draws for the app itself has the same colours", () => {
  const plugin = readFileSync(new URL("../plugins/withLook.js", import.meta.url), "utf8");
  for (const [mode, c] of [["light", LIGHT], ["dark", DARK]] as const) {
    const line = new RegExp(`${mode}: \\{ activityBackground: '(\\S+)', colorPrimary: '(\\S+)', colorAccent: '(\\S+)' \\}`).exec(plugin);
    assert.deepEqual(line?.slice(1), [c.background, c.accent, c.accent]);
  }
});
