import assert from "node:assert/strict";
import { test } from "node:test";

import { bytes, clock, neighbours, runAt, speakerName } from "./format.ts";
import { normaliseServer, parsePairLink } from "./pairing.ts";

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
});

test("bytes", () => {
  assert.equal(bytes(512, "en"), "512 B");
  assert.equal(bytes(9542529, "en"), "9.1 MB");
});
