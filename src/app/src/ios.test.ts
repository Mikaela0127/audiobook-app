// What only the iOS app needs: the screen kept on during a download (awake.ts), folders left
// out of backups (privateFolders.ts), and exact seeking (plugins/withPreciseSeeking.js).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { whileAwake, type Keeper } from "./awake.ts";
import { PRIVATE_FOLDERS } from "./privateFolders.ts";

const require = createRequire(import.meta.url);

/** A keeper that writes down what is asked of it, `on` answering when told to. */
function recorder(on: () => Promise<void> = async () => {}) {
  const log: string[] = [];
  const keeper: Keeper = {
    on: () => (log.push("on"), on()),
    off: async () => void log.push("off"),
  };
  return { log, keeper };
}

const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("the screen is kept on while a task runs, and let go of after it", async () => {
  const { log, keeper } = recorder();
  const out = await whileAwake(keeper, async () => {
    await settled();
    log.push("task");
    return 7;
  });
  await settled();
  assert.equal(out, 7);
  assert.deepEqual(log, ["on", "task", "off"]);
});

test("a task that fails lets go of the screen too, and its error comes through", async () => {
  const { log, keeper } = recorder();
  await assert.rejects(
    whileAwake(keeper, async () => {
      throw new Error("network");
    }),
    /network/,
  );
  await settled();
  assert.deepEqual(log, ["on", "off"]);
});

test("a task over before the screen was taken does not leave it on", async () => {
  let taken = () => {};
  const { log, keeper } = recorder(() => new Promise<void>((resolve) => (taken = resolve)));
  await whileAwake(keeper, async () => void log.push("task"));
  await settled();
  assert.deepEqual(log, ["on", "task"], "let go of only once it is taken");
  taken();
  await settled();
  assert.deepEqual(log, ["on", "task", "off"]);
});

test("a screen that cannot be kept on does not stop the task", async () => {
  const { keeper } = recorder(async () => {
    throw new Error("no activity");
  });
  assert.equal(await whileAwake(keeper, async () => "done"), "done");
  assert.equal(await whileAwake(null, async () => "done"), "done");
});

test("every folder of the app's documents is on the list kept out of backups", () => {
  const here = new URL("./", import.meta.url);
  const names: Record<string, string> = {};
  for (const [, constant, name] of readFileSync(new URL("privateFolders.ts", here), "utf8").matchAll(
    /export const (\w+_FOLDER) = "([^"]+)"/g,
  ))
    names[constant] = name;
  const used: string[] = [];
  for (const file of readdirSync(here, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".test.ts")) continue;
    for (const [, rest] of readFileSync(new URL(file, here), "utf8").matchAll(/Paths\.document\b([^)]*)\)/g)) {
      const constant = /^, (\w+)$/.exec(rest)?.[1] ?? "";
      assert.ok(names[constant], `${file} writes to the documents outside the listed folders: Paths.document${rest}`);
      used.push(names[constant]);
    }
  }
  assert.deepEqual([...new Set(used)].sort(), [...PRIVATE_FOLDERS].sort());
});

// --- exact seeking --------------------------------------------------------------------------

const { withExactTiming } = require("../plugins/withPreciseSeeking.js") as { withExactTiming: (source: string) => string };
const KEY = "AVURLAssetPreferPreciseDurationAndTimingKey";
const SOURCE = `  static func createAVPlayerItem(from source: AudioSource?) -> AVPlayerItem? {
    var options: [String: Any]?
    if let headers = source.headers {
      options = ["AVURLAssetHTTPHeaderFieldsKey": headers]
    }

    let asset = AVURLAsset(url: finalUrl, options: options)
    return AVPlayerItem(asset: asset, automaticallyLoadedAssetKeys: [.tracks, .duration])
  }
`;

test("exact timing is added once, beside the headers", () => {
  const exact = withExactTiming(SOURCE);
  assert.equal(exact.split(KEY).length, 2);
  assert.ok(exact.indexOf(KEY) > exact.indexOf("AVURLAssetHTTPHeaderFieldsKey"));
  assert.ok(exact.indexOf(KEY) < exact.indexOf("AVURLAsset("));
  assert.equal(withExactTiming(exact), exact, "a second prebuild changes nothing");
});

test("an expo-audio that has changed stops the build", () => {
  assert.throws(() => withExactTiming(SOURCE.replace("finalUrl", "address")), /has changed/);
  assert.throws(() => withExactTiming(SOURCE + SOURCE), /has changed/);
  assert.throws(() => withExactTiming(SOURCE.replace("var options: [String: Any]?", "let options = make()")), /has changed/);
  assert.throws(() => withExactTiming(SOURCE.replace("[.tracks", `[${KEY}, .tracks`)), /itself/);
  const older = withExactTiming(SOURCE).replace("{ $1 }", "{ $0 }");
  assert.throws(() => withExactTiming(older), /older change/);
});

test("the installed expo-audio takes the change", () => {
  const file = require.resolve("expo-audio/package.json").replace(/package\.json$/, "ios/AudioUtils.swift");
  assert.ok(withExactTiming(readFileSync(file, "utf8")).includes(KEY));
});
