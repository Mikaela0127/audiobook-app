// The reader's fonts (fonts.ts): what an imported font file must start with, the names it is
// kept and loaded under, the stored list, and the family the page's text is set in.
// Invented file names only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  BUILT_IN_FONTS,
  familyFor,
  familyOf,
  fileNameOf,
  FONT_LABELS,
  FONT_LIMIT,
  FONT_MAX_BYTES,
  fontKind,
  fontName,
  isFontId,
  isFontSetting,
  KAI_FAMILY,
  loadedFamily,
  newFontId,
  pingFang,
  SERIF_FAMILIES,
  serifCut,
  strayFontFiles,
  validFontList,
} from "./fonts.ts";

const bytes = (...b: number[]) => new Uint8Array(b);
const ascii = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));

test("a font file by its first bytes", () => {
  assert.equal(fontKind(bytes(0x00, 0x01, 0x00, 0x00, 0x00, 0x10)), "ttf");
  assert.equal(fontKind(ascii("true")), "ttf");
  assert.equal(fontKind(ascii("OTTO")), "otf");
  assert.equal(fontKind(ascii("ttcf")), null); // a collection: not taken
  assert.equal(fontKind(ascii("wOFF")), null); // a web font
  assert.equal(fontKind(ascii("%PDF")), null);
  assert.equal(fontKind(bytes(0x00, 0x01, 0x00)), null); // too short
  assert.equal(fontKind(bytes()), null);
  assert.equal(FONT_MAX_BYTES, 40 * 1024 * 1024);
});

test("an imported font's id is fresh and never its file's name", () => {
  const a = newFontId(1_766_000_000_000, 0.123456);
  const b = newFontId(1_766_000_000_000, 0.654321);
  assert.notEqual(a, b);
  for (const id of [a, b, newFontId(0, 0), newFontId(Date.now(), 0.999999999999), newFontId(-5, 2)])
    assert.ok(isFontId(id), id);
  assert.equal(familyOf("fabc123456"), "reader-font-fabc123456");
  assert.equal(fileNameOf({ id: "fabc123456", kind: "otf" }), "fabc123456.otf");
  for (const bad of ["", "f123", "F0123456789", "f0123456789/..", "../f0123456789", "sans", 7, null])
    assert.ok(!isFontId(bad), String(bad));
});

test("the font setting: a built-in choice or an imported font's id", () => {
  assert.deepEqual([...BUILT_IN_FONTS], ["sans", "serif", "kai"]);
  for (const f of BUILT_IN_FONTS) assert.ok(FONT_LABELS[f]);
  for (const ok of ["sans", "serif", "kai", "f0123456789"]) assert.ok(isFontSetting(ok), ok);
  for (const bad of ["mono", "Kai", "", null, undefined, 1]) assert.ok(!isFontSetting(bad), String(bad));
});

test("the name shown for an imported font, from its file name", () => {
  assert.equal(fontName("Invented_Song-Regular.ttf"), "Invented Song Regular");
  assert.equal(fontName("my font.OTF"), "my font");
  assert.equal(fontName("/storage/emulated/0/Download/Plain.ttf"), "Plain");
  assert.equal(fontName("bad\u0000name\u202e.ttf"), "badname");
  assert.equal(fontName(".ttf"), "Font");
  assert.equal(fontName(""), "Font");
  const long = fontName("A".repeat(80) + ".ttf");
  assert.equal([...long].length, 41); // 40 and an ellipsis
  assert.ok(long.endsWith("…"));
  assert.equal(fontName("测试字体_粗.ttf"), "测试字体 粗");
});

test("the stored list of imported fonts", () => {
  assert.deepEqual(validFontList(null), []);
  assert.deepEqual(validFontList({}), []);
  assert.deepEqual(
    validFontList([
      { id: "f0123456789", name: "One", kind: "ttf" },
      { id: "f0123456789", name: "Again", kind: "ttf" }, // the same id twice: the first stays
      { id: "../evil", name: "x", kind: "ttf" },
      { id: "fabcdefghij", name: "Two\u0007", kind: "otf" },
      { id: "fklmnopqrst", name: "Three", kind: "woff" },
      { id: "fuvwxyz0123", kind: "ttf" },
      "f9999999999",
      null,
    ]),
    [
      { id: "f0123456789", name: "One", kind: "ttf" },
      { id: "fabcdefghij", name: "Two", kind: "otf" },
      { id: "fuvwxyz0123", name: "Font", kind: "ttf" },
    ],
  );
  const many = Array.from({ length: 30 }, (_v, i) => ({ id: `f${String(i).padStart(10, "0")}`, name: `N${i}`, kind: "ttf" }));
  assert.equal(validFontList(many).length, FONT_LIMIT);
});

test("the family the page's text is set in", () => {
  const loaded = new Set([KAI_FAMILY, familyOf("f0123456789")]);
  const has = (f: string) => loaded.has(f);
  assert.equal(familyFor("sans", has), undefined); // the system's text font
  assert.equal(familyFor("serif", has), "serif");
  assert.equal(familyFor("kai", has), KAI_FAMILY);
  assert.equal(familyFor("f0123456789", has), "reader-font-f0123456789");
  // Not loaded (yet, or it failed): the system's sans.
  assert.equal(familyFor("kai", () => false), undefined);
  assert.equal(familyFor("fabcdefghij", has), undefined);
  assert.equal(familyFor("nonsense", has), undefined);
});

test("the serif is the system's own, or the one the app brings (iOS)", () => {
  const none = () => false;
  const has = (f: string) => f === SERIF_FAMILIES.simplified;
  // Android: by the system's name, nothing to load.
  assert.equal(loadedFamily("serif", false), null);
  assert.equal(familyFor("serif", none, false), "serif");
  // iOS: loaded under its own family; until then, or if that fails, the sans.
  assert.equal(loadedFamily("serif", true), SERIF_FAMILIES.simplified);
  assert.equal(familyFor("serif", has, true), SERIF_FAMILIES.simplified);
  assert.equal(familyFor("serif", none, true), undefined);
  // Only when it is chosen: the default and the other fonts never turn into it.
  assert.equal(loadedFamily("sans", true), null);
  assert.equal(familyFor("sans", has, true), undefined);
  assert.equal(loadedFamily("kai", true), KAI_FAMILY);
  assert.equal(loadedFamily("f0123456789", true), familyOf("f0123456789"));
  assert.equal(loadedFamily("nonsense", true), null);
});

test("the bundled serif has a file for each script (iOS)", () => {
  const { simplified, traditional } = SERIF_FAMILIES;
  assert.notEqual(simplified, traditional);
  assert.equal(serifCut(false), "simplified");
  assert.equal(serifCut(true), "traditional");
  assert.equal(loadedFamily("serif", true, false), simplified);
  assert.equal(loadedFamily("serif", true, true), traditional);
  // The other script's file being loaded does not stand in for the one the text needs.
  const only = (family: string) => (f: string) => f === family;
  assert.equal(familyFor("serif", only(simplified), true, true), undefined);
  assert.equal(familyFor("serif", only(traditional), true, true), traditional);
  assert.equal(familyFor("serif", only(traditional), true, false), undefined);
  // Nothing else depends on the script: Android's serif, the kai, imported fonts, the sans.
  assert.equal(loadedFamily("serif", false, true), null);
  assert.equal(familyFor("serif", () => false, false, true), "serif");
  for (const font of ["sans", "kai", "f0123456789"])
    assert.equal(loadedFamily(font, true, true), loadedFamily(font, true, false), font);
});

test("the serif files the iOS app brings: Taiwan's for Traditional, and none on Android", () => {
  const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
  const files = [...source("serifAsset.ios.ts").matchAll(/^\s*(\w+): require\("([^"]+)"\)/gm)].map(([, cut, path]) => [cut, path]);
  assert.deepEqual(files.map(([cut, path]) => [cut, path.split("/").pop()]), [
    ["simplified", "SourceHanSerifCN-Regular.otf"],
    ["traditional", "SourceHanSerifTW-Regular.otf"],
  ]);
  let bytes = 0;
  for (const [, path] of files) {
    const data = readFileSync(new URL(path, import.meta.url));
    assert.equal(fontKind(data), "otf", path);
    bytes += data.length;
  }
  assert.ok(bytes < 25 * 1024 * 1024, `${bytes} bytes`);
  assert.doesNotMatch(source("serifAsset.ts"), /require/);
});

test("iOS's sans by the script on screen", () => {
  assert.equal(pingFang(false), "PingFang SC");
  assert.equal(pingFang(true), "PingFang TC");
});

test("the files left by removed fonts are told from the kept ones and from anything else", () => {
  const list = [
    { id: "f0123456789", name: "A", kind: "ttf" as const },
    { id: "fabcdefghij", name: "B", kind: "otf" as const },
  ];
  const files = ["f0123456789.ttf", "fabcdefghij.otf", "f1111111111.ttf", "fabcdefghij.ttf", "notes.ttf", "f1111111111.ttf.part", ".DS_Store"];
  assert.deepEqual(strayFontFiles(files, list), ["f1111111111.ttf", "fabcdefghij.ttf"]);
  assert.deepEqual(strayFontFiles([], list), []);
  assert.deepEqual(strayFontFiles(["f0123456789.ttf"], []), ["f0123456789.ttf"]);
});
