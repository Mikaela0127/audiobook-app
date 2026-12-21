// The reader's display settings (reader.ts): what is allowed, how old stored settings load,
// which of them lay the text out again, the page's colours, and the small rules of tapping,
// keeping the screen on, auto page turn, the clock, brightness, the battery and the volume
// keys. Invented values only.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AUTO_MAX,
  AUTO_MIN,
  autoAwakeMs,
  batteryText,
  BRIGHTNESS_MIN,
  brightnessAt,
  brightnessFraction,
  autoStep,
  autoTurning,
  awakeMs,
  changesLayout,
  clockText,
  colourLeft,
  coloursOf,
  contrast,
  DEFAULT_SETTINGS,
  hexColour,
  isDark,
  keyboardShrink,
  LAYOUT_SETTINGS,
  layoutKeyOf,
  LINE_SPACINGS,
  LOW_CONTRAST,
  MARGINS,
  nightNow,
  PARAGRAPH_SPACINGS,
  READER_THEMES,
  settingsWith,
  SIZE_MAX,
  SIZE_MIN,
  sizeAt,
  sizeFraction,
  sizeStep,
  tapZone,
  THEME_LABELS,
  THEME_NAMES,
  validSettings,
  volumeKeysTurn,
  volumeStep,
  waitsForFace,
  type ReaderSettings,
} from "./reader.ts";

test("reader settings: the allowed values and the defaults", () => {
  assert.deepEqual(DEFAULT_SETTINGS, {
    mode: "pages",
    size: 20,
    spacing: "normal",
    paragraph: "normal",
    margin: "normal",
    indent: true,
    theme: "light",
    customText: "#2b2b2b",
    customBackground: "#faf6ee",
    night: false,
    followSystem: false,
    tap: "thirds",
    turn: "none",
    awake: "system",
    autoTurn: false,
    autoSeconds: 30,
    showTitle: true,
    showProgress: true,
    showClock: true,
    statusBar: true,
    speakerColours: false,
    font: "sans",
    script: "original",
    brightness: null,
    showBattery: true,
    volumeKeys: false,
  });
  assert.deepEqual([SIZE_MIN, SIZE_MAX], [14, 40]);
  assert.deepEqual(LINE_SPACINGS, { tight: 1.5, normal: 1.8, loose: 2.1 });
  // The defaults keep the page as it was: the old paragraph gap (0.4 of the size) and margin.
  assert.equal(PARAGRAPH_SPACINGS.normal, 0.4);
  assert.equal(MARGINS.normal, 22);
  assert.deepEqual(THEME_NAMES, ["light", "sepia", "green", "grey", "dark", "black"]);
  // The three old themes keep their colours.
  assert.deepEqual(READER_THEMES.light, { background: "#f7f7fa", text: "#23232b" });
  assert.deepEqual(READER_THEMES.sepia, { background: "#f4ecd8", text: "#5b4636" });
  assert.deepEqual(READER_THEMES.dark, { background: "#16161a", text: "#c9c9d1" });
  assert.equal(READER_THEMES.black.background, "#000000");
  // Every theme has a label, and each preset's text reads well on its background.
  for (const name of [...THEME_NAMES, "custom" as const]) assert.ok(THEME_LABELS[name]);
  for (const name of THEME_NAMES) {
    const { background, text } = READER_THEMES[name];
    assert.ok(contrast(background, text) >= 7, name);
  }
  assert.ok(contrast(DEFAULT_SETTINGS.customBackground, DEFAULT_SETTINGS.customText) >= 7);
});

test("reader settings from whatever was stored", () => {
  for (const junk of [null, undefined, "x", 42, [], {}, { mode: 1, size: "24", spacing: 1.8, theme: "toString" }])
    assert.deepEqual(validSettings(junk), DEFAULT_SETTINGS);
  const mine: ReaderSettings = {
    mode: "scroll",
    size: 27,
    spacing: "loose",
    paragraph: "none",
    margin: "wide",
    indent: false,
    theme: "custom",
    customText: "#112233",
    customBackground: "#ddeeff",
    night: true,
    followSystem: true,
    tap: "anywhere",
    turn: "cover",
    awake: 10,
    autoTurn: true,
    autoSeconds: 45,
    showTitle: false,
    showProgress: false,
    showClock: false,
    statusBar: false,
    speakerColours: true,
    font: "fabcdefgh12345678",
    script: "traditional",
    brightness: 0.35,
    showBattery: false,
    volumeKeys: true,
  };
  assert.deepEqual(validSettings({ ...mine, extra: 1 }), mine);
  // Each field by itself: a bad one gets its default, the others stay.
  const bad = validSettings({
    ...mine,
    mode: "flip",
    paragraph: "huge",
    margin: 3,
    indent: "yes",
    theme: "pink",
    customText: "#12345",
    customBackground: "#DDEEFF", // not the kept form: lower case only
    tap: "double",
    turn: "curl",
    awake: 7,
    autoTurn: 1,
    showClock: null,
    speakerColours: "yes",
    font: "Comic Sans",
    script: "simplified",
    brightness: "0.5",
    showBattery: 0,
    volumeKeys: "on",
  });
  assert.deepEqual(bad, {
    ...mine,
    mode: "pages",
    paragraph: "normal",
    margin: "normal",
    indent: true,
    theme: "light",
    customText: DEFAULT_SETTINGS.customText,
    customBackground: DEFAULT_SETTINGS.customBackground,
    tap: "thirds",
    turn: "none",
    awake: "system",
    autoTurn: false,
    showClock: true,
    speakerColours: false,
    font: "sans",
    script: "original",
    brightness: null,
    showBattery: true,
    volumeKeys: false,
  });
});

test("reader settings: any size in range, others brought to the nearest end", () => {
  assert.equal(validSettings({ size: 21 }).size, 21); // no longer only the old steps
  assert.equal(validSettings({ size: 23.5 }).size, 23.5);
  assert.equal(validSettings({ size: 14 }).size, 14);
  assert.equal(validSettings({ size: 40 }).size, 40);
  assert.equal(validSettings({ size: 8 }).size, SIZE_MIN);
  assert.equal(validSettings({ size: 400 }).size, SIZE_MAX);
  for (const junk of [Number.NaN, Infinity, -Infinity, "20", null]) assert.equal(validSettings({ size: junk }).size, 20);
  assert.equal(validSettings({ autoSeconds: 1 }).autoSeconds, AUTO_MIN);
  assert.equal(validSettings({ autoSeconds: 999 }).autoSeconds, AUTO_MAX);
  assert.equal(validSettings({ autoSeconds: 12 }).autoSeconds, 12);
});

test("reader settings: fonts, characters, brightness, battery and volume keys", () => {
  for (const font of ["sans", "serif", "kai", "f0123456789abcdef"]) assert.equal(validSettings({ font }).font, font);
  for (const font of ["", "Serif", "../fonts/x", "f12", "fABCDEFGHIJ", 3, null]) assert.equal(validSettings({ font }).font, "sans");
  assert.equal(validSettings({ script: "traditional" }).script, "traditional");
  // Brightness: null follows the system; a number is brought into range.
  assert.equal(validSettings({ brightness: null }).brightness, null);
  assert.equal(validSettings({ brightness: 0.6 }).brightness, 0.6);
  assert.equal(validSettings({ brightness: 0 }).brightness, BRIGHTNESS_MIN);
  assert.equal(validSettings({ brightness: 3 }).brightness, 1);
  for (const junk of [Number.NaN, "0.5", {}]) assert.equal(validSettings({ brightness: junk }).brightness, null);
  // A change out of range is refused; null (back to the system) is a change like any other.
  const own = settingsWith(DEFAULT_SETTINGS, { brightness: 0.4 });
  assert.equal(own.brightness, 0.4);
  assert.equal(settingsWith(own, { brightness: 0 }), own);
  assert.equal(settingsWith(own, { brightness: null }).brightness, null);
  assert.equal(settingsWith(DEFAULT_SETTINGS, { font: "nope" }), DEFAULT_SETTINGS);
  assert.equal(settingsWith(DEFAULT_SETTINGS, { font: "kai" }).font, "kai");
});

test("reader settings stored before R3b-2 load with the new fields at their defaults", () => {
  const r3a = { ...DEFAULT_SETTINGS } as Record<string, unknown>;
  for (const k of ["font", "script", "brightness", "showBattery", "volumeKeys"]) delete r3a[k];
  r3a.theme = "sepia";
  r3a.turn = "slide";
  assert.deepEqual(validSettings(r3a), { ...DEFAULT_SETTINGS, theme: "sepia", turn: "slide" });
});

test("the brightness slider", () => {
  assert.equal(brightnessAt(0), BRIGHTNESS_MIN);
  assert.equal(brightnessAt(1), 1);
  assert.equal(brightnessAt(-1), BRIGHTNESS_MIN);
  assert.equal(brightnessAt(Number.NaN), BRIGHTNESS_MIN);
  assert.equal(brightnessFraction(null), 0.5);
  assert.equal(brightnessFraction(BRIGHTNESS_MIN), 0);
  assert.equal(brightnessFraction(1), 1);
  assert.equal(brightnessFraction(-1), 0); // "not overridden" from the system: the dark end, in range
  for (const b of [0.05, 0.2, 0.5, 0.73, 1]) assert.equal(brightnessAt(brightnessFraction(b)), b);
  for (let f = 0; f <= 1; f += 0.1) {
    const b = brightnessAt(f);
    assert.ok(b >= BRIGHTNESS_MIN && b <= 1, String(f));
    assert.equal(validSettings({ brightness: b }).brightness, b);
  }
});

test("the battery under the page", () => {
  assert.equal(batteryText(0.85), "85%");
  assert.equal(batteryText(1), "100%");
  assert.equal(batteryText(0), "0%");
  assert.equal(batteryText(0.004), "0%");
  assert.equal(batteryText(-1), ""); // not known: hidden
  assert.equal(batteryText(Number.NaN), "");
  assert.equal(batteryText(1.2), "100%");
});

test("the volume keys turn pages only while nothing plays and nothing is open", () => {
  const reading = { volumeKeys: true, playing: false, open: false, active: true };
  assert.equal(volumeKeysTurn(reading), true);
  assert.equal(volumeKeysTurn({ ...reading, volumeKeys: false }), false);
  assert.equal(volumeKeysTurn({ ...reading, playing: true }), false); // the keys set the voice's volume
  assert.equal(volumeKeysTurn({ ...reading, open: true }), false);
  assert.equal(volumeKeysTurn({ ...reading, active: false }), false); // the app in the background
  // Laying out (a turn into another part) is not among the conditions: the keys stay taken,
  // so a press meanwhile does nothing rather than set the volume.
  assert.equal(volumeStep("down"), 1);
  assert.equal(volumeStep("up"), -1);
  assert.equal(volumeStep("mute"), null);
  assert.equal(volumeStep(""), null);
});

test("the reader waits for its font and characters only before the book is first shown", () => {
  const opening = { shown: false, preparing: true, gaveUp: false };
  assert.equal(waitsForFace(opening), true); // a blank page while the font or the converter loads
  assert.equal(waitsForFace({ ...opening, preparing: false }), false); // ready: shown
  assert.equal(waitsForFace({ ...opening, gaveUp: true }), false); // too long: shown without them
  // Chosen once the book is shown (kai or Traditional for the first time in a run): the
  // reader stays up and the text on screen waits for them instead.
  assert.equal(waitsForFace({ ...opening, shown: true }), false);
  assert.equal(waitsForFace({ shown: true, preparing: true, gaveUp: true }), false);
});

test("reader settings stored by the older app load into the new shape", () => {
  // The old shape: mode, one of seven sizes, spacing, three themes, a keep-awake switch.
  const old = { mode: "scroll", size: 28, spacing: "loose", theme: "sepia", keepAwake: true };
  assert.deepEqual(validSettings(old), {
    ...DEFAULT_SETTINGS,
    mode: "scroll",
    size: 28,
    spacing: "loose",
    theme: "sepia",
    awake: "always",
  });
  assert.equal(validSettings({ ...old, keepAwake: false }).awake, "system");
  assert.equal(validSettings({ theme: "dark", keepAwake: false }).theme, "dark");
  // Once the new field is there, it wins over the old one.
  assert.equal(validSettings({ keepAwake: true, awake: 5 }).awake, 5);
  assert.ok(!("keepAwake" in validSettings(old)));
});

test("reader settings: a change keeps what it does not name, and what it names wrongly", () => {
  const before = { ...DEFAULT_SETTINGS, theme: "sepia" as const };
  assert.deepEqual(settingsWith(before, { size: 24, awake: "always" }), { ...before, size: 24, awake: "always" });
  assert.deepEqual(settingsWith(before, { theme: "light" }), DEFAULT_SETTINGS); // back to a default value
  assert.equal(settingsWith(before, {}), before);
  assert.equal(settingsWith(before, { theme: "sepia", size: 20 }), before); // nothing changes: the same object
  assert.equal(settingsWith(before, { size: 41, theme: "pink" as never, indent: 1 as never }), before);
  assert.deepEqual(settingsWith(before, { size: 41, mode: "scroll" }), { ...before, mode: "scroll" });
  assert.deepEqual(settingsWith(before, { size: 21.5 }), { ...before, size: 21.5 });
  // A colour only in the kept form; the settings sheet passes input through hexColour().
  assert.equal(settingsWith(before, { customText: "#ABCDEF" }), before);
  assert.deepEqual(settingsWith(before, { customText: "#abcdef" }), { ...before, customText: "#abcdef" });
  assert.deepEqual(settingsWith(before, { theme: "custom", night: true, followSystem: false }), {
    ...before,
    theme: "custom",
    night: true,
  });
  // An old field named in a change does nothing.
  assert.equal(settingsWith(before, { keepAwake: true } as never), before);
});

test("every setting that changes the layout joins the layout key", () => {
  assert.deepEqual([...LAYOUT_SETTINGS], ["mode", "size", "spacing", "paragraph", "margin", "indent", "font", "script"]);
  const base = layoutKeyOf(DEFAULT_SETTINGS);
  const layoutChanges: Partial<ReaderSettings>[] = [
    { mode: "scroll" },
    { size: 21 },
    { size: 20.5 },
    { spacing: "tight" },
    { paragraph: "loose" },
    { margin: "narrow" },
    { indent: false },
    { font: "serif" },
    { font: "kai" },
    { font: "f0123456789abcdef" },
    { script: "traditional" }, // the same lengths, other glyphs: the lines are measured again
  ];
  for (const change of layoutChanges) {
    assert.notEqual(layoutKeyOf(settingsWith(DEFAULT_SETTINGS, change)), base, JSON.stringify(change));
    assert.ok(changesLayout(change));
  }
  // Colours, tapping and the rest do not move a line: the pages stay as measured.
  const others: Partial<ReaderSettings>[] = [
    { theme: "black" },
    { night: true },
    { followSystem: true },
    { customText: "#000000" },
    { tap: "anywhere" },
    { turn: "slide" }, // a page turn effect draws the same pages
    { turn: "cover" },
    { awake: 30 },
    { autoTurn: true },
    { autoSeconds: 10 },
    { showTitle: false },
    { showClock: false },
    { showProgress: false },
    { statusBar: false },
    { speakerColours: true }, // only the backgrounds of the marked text change
    { brightness: 0.3 },
    { showBattery: false }, // the row under the page keeps its height
    { volumeKeys: true },
  ];
  for (const change of others) {
    assert.equal(layoutKeyOf(settingsWith(DEFAULT_SETTINGS, change)), base, JSON.stringify(change));
    assert.ok(!changesLayout(change));
  }
});

test("the text size slider and its buttons", () => {
  assert.equal(sizeAt(0), SIZE_MIN);
  assert.equal(sizeAt(1), SIZE_MAX);
  assert.equal(sizeAt(0.5), 27);
  assert.equal(sizeAt(-3), SIZE_MIN);
  assert.equal(sizeAt(Number.NaN), SIZE_MIN);
  for (let s = SIZE_MIN; s <= SIZE_MAX; s++) assert.equal(sizeAt(sizeFraction(s)), s); // there and back
  assert.equal(sizeFraction(100), 1);
  assert.equal(sizeStep(20, 1), 21);
  assert.equal(sizeStep(20, -1), 19);
  assert.equal(sizeStep(21.6, -1), 21); // whole sizes from the buttons
  assert.equal(sizeStep(SIZE_MAX, 1), SIZE_MAX);
  assert.equal(sizeStep(SIZE_MIN, -1), SIZE_MIN);
});

test("auto page turn: its speed steps and when it runs", () => {
  assert.equal(autoStep(30, 1), 35);
  assert.equal(autoStep(30, -1), 25);
  assert.equal(autoStep(12, 1), 15); // back onto the steps
  assert.equal(autoStep(AUTO_MIN, -1), AUTO_MIN);
  assert.equal(autoStep(AUTO_MAX, 1), AUTO_MAX);
  const reading = { autoTurn: true, playing: false, menu: false, sheet: false, active: true, ready: true };
  assert.equal(autoTurning(reading), true);
  assert.equal(autoTurning({ ...reading, autoTurn: false }), false);
  assert.equal(autoTurning({ ...reading, playing: true }), false); // off while this book plays
  assert.equal(autoTurning({ ...reading, menu: true }), false);
  assert.equal(autoTurning({ ...reading, sheet: true }), false);
  assert.equal(autoTurning({ ...reading, active: false }), false);
  assert.equal(autoTurning({ ...reading, ready: false }), false);
});

test("tapping: thirds, or anywhere for the next page", () => {
  assert.deepEqual([10, 150, 290].map((x) => tapZone(x, 300, "thirds")), ["back", "menu", "forward"]);
  assert.deepEqual([10, 150, 290].map((x) => tapZone(x, 300)), ["back", "menu", "forward"]); // as before
  assert.deepEqual([0, 10, 150, 290].map((x) => tapZone(x, 300, "anywhere")), [
    "forward", "forward", "forward", "forward",
  ]);
});

test("keeping the screen on", () => {
  assert.equal(awakeMs("system"), 0);
  assert.equal(awakeMs("always"), Infinity);
  assert.equal(awakeMs(5), 300_000);
  assert.equal(awakeMs(30), 1_800_000);
});

test("auto page turn keeps the screen on from turn to turn, whatever the screen setting", () => {
  for (const s of [5, 30, 60]) assert.ok(autoAwakeMs(s) > s * 1000, String(s));
  assert.ok(autoAwakeMs(30) < 60_000); // after the last turn it lets go soon
});

test("the keyboard of a field in a sheet does not resize the page; a new frame does", () => {
  const box = { width: 400, height: 700, frame: "a" };
  assert.equal(keyboardShrink(box, { width: 400, height: 420, frame: "a" }, true), true);
  assert.equal(keyboardShrink(box, { width: 400, height: 420, frame: "a" }, false), false); // no sheet up
  assert.equal(keyboardShrink(box, { width: 400, height: 660, frame: "b" }, true), false); // e.g. the title shown
  assert.equal(keyboardShrink(box, { width: 700, height: 400, frame: "a" }, true), false); // turned
  assert.equal(keyboardShrink(box, { width: 400, height: 740, frame: "a" }, true), false); // taller
  assert.equal(keyboardShrink(null, { width: 400, height: 420, frame: "a" }, true), false);
});

test("a typed colour left without pressing done is still taken", () => {
  assert.equal(colourLeft("1E2A36", "#f4ecd8"), "#1e2a36");
  assert.equal(colourLeft("#f4ecd8", "#f4ecd8"), null); // nothing changed
  assert.equal(colourLeft("#1e2", "#f4ecd8"), "#11ee22");
  assert.equal(colourLeft("#1e2a3", "#f4ecd8"), null); // not a colour: the old one stays
});

test("colours: typed hex, contrast, darkness", () => {
  assert.equal(hexColour("#F4ECD8"), "#f4ecd8");
  assert.equal(hexColour(" f4ecd8 "), "#f4ecd8");
  assert.equal(hexColour("#abc"), "#aabbcc");
  for (const bad of ["", "#", "#abcd", "#12345g", "red", "##123456", "#1234567"]) assert.equal(hexColour(bad), null, bad);
  assert.ok(Math.abs(contrast("#000000", "#ffffff") - 21) < 1e-9);
  assert.equal(contrast("#777777", "#777777"), 1);
  assert.equal(contrast("#000000", "#ffffff"), contrast("#ffffff", "#000000"));
  assert.ok(contrast("#808080", "#909090") < LOW_CONTRAST);
  assert.ok(isDark("#000000") && isDark("#16161a") && isDark("#333333"));
  assert.ok(!isDark("#ffffff") && !isDark("#d8d8dc") && !isDark("#cfe6cf") && !isDark("#f4ecd8"));
});

test("the page's colours by day, at night, and following the system", () => {
  const s = (change: Partial<ReaderSettings>) => settingsWith(DEFAULT_SETTINGS, change);
  assert.deepEqual(coloursOf(s({ theme: "sepia" }), false), { ...READER_THEMES.sepia, dark: false, night: false });
  assert.deepEqual(coloursOf(s({ theme: "dark" }), false), { ...READER_THEMES.dark, dark: true, night: false });
  // Night: a light theme gives way to the dark one; a dark theme stays as it is.
  assert.deepEqual(coloursOf(s({ theme: "sepia", night: true }), false), { ...READER_THEMES.dark, dark: true, night: true });
  assert.deepEqual(coloursOf(s({ theme: "black", night: true }), false), { ...READER_THEMES.black, dark: true, night: true });
  // Custom colours, by day and at night.
  const own = s({ theme: "custom", customText: "#eeeeee", customBackground: "#202830" });
  assert.deepEqual(coloursOf(own, false), { background: "#202830", text: "#eeeeee", dark: true, night: false });
  assert.deepEqual(coloursOf({ ...own, night: true }, false).background, "#202830");
  const pale = s({ theme: "custom", customText: "#333333", customBackground: "#fffff0" });
  assert.deepEqual(coloursOf(pale, false), { background: "#fffff0", text: "#333333", dark: false, night: false });
  assert.equal(coloursOf({ ...pale, night: true }, false).background, READER_THEMES.dark.background);
  // Following the system: its dark mode decides, the night switch does not.
  const follow = s({ followSystem: true, night: true });
  assert.equal(nightNow(follow, false), false);
  assert.equal(nightNow(follow, true), true);
  assert.equal(coloursOf(follow, false).background, READER_THEMES.light.background);
  assert.equal(coloursOf(follow, true).background, READER_THEMES.dark.background);
  assert.equal(nightNow(s({ night: true }), false), true);
  assert.equal(nightNow(s({ night: false }), true), false); // not following: the system does not count
});

test("the clock under the page", () => {
  assert.equal(clockText(21, 5, true), "21:05");
  assert.equal(clockText(9, 0, true), "09:00");
  assert.equal(clockText(0, 30, true), "00:30");
  assert.equal(clockText(21, 5, false), "9:05");
  assert.equal(clockText(0, 30, false), "12:30");
  assert.equal(clockText(12, 0, false), "12:00");
});
