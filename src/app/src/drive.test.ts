import assert from "node:assert/strict";
import { test } from "node:test";

import {
  acceptCopy,
  acceptFetched,
  bookFolderQuery,
  chapterFilesQuery,
  chapterProps,
  cleanTitle,
  EMPTY_RECORDS,
  errorReason,
  escapeQuery,
  fileUrl,
  freedIndexes,
  mayFree,
  mediaUrl,
  normEmail,
  parseFile,
  parseFileList,
  parseRecords,
  pickFolder,
  propClause,
  recordsFor,
  replacedIds,
  rootFolderQuery,
  serialUpdates,
  signInErrorCode,
  statusErrorCode,
  toUpload,
  trashUrl,
  validDriveId,
  validSessionUrl,
  withoutRecord,
  withRecord,
  type ChapterRecord,
  type DriveFile,
} from "./drivecore.ts";
import { copyChapterFlow, fileOrGone, freeChapterFlow, withRetry, type CopyIO, type FreeIO, type Sum } from "./drivecore.ts";

const BOOK = "0123456789ab";
const SIG = "aaaaaaaaaaaaaaaa";
const SIG2 = "bbbbbbbbbbbbbbbb";
const MD5 = "0123456789abcdef0123456789abcdef";
const MD5B = "fedcba9876543210fedcba9876543210";
const AUDIO_ID = "audioFile_0001";
const LINES_ID = "linesFile_0001";
const ALICE = "alice@example.com";
const BOB = "bob@example.com";

const record = (over: Partial<ChapterRecord> = {}): ChapterRecord => ({
  audioId: AUDIO_ID,
  linesId: LINES_ID,
  signature: SIG,
  md5: MD5,
  size: 1234,
  ...over,
});

const remoteAudio = (over: Partial<DriveFile> = {}): DriveFile => ({
  id: AUDIO_ID,
  mimeType: "audio/mpeg",
  md5: MD5,
  size: 1234,
  trashed: false,
  props: { bookId: BOOK, chapter: "3", signature: SIG, kind: "audio" },
  ...over,
});

// --- ids and queries -------------------------------------------------------------------

test("drive ids: letters, digits, - and _ only, 10 to 200 long", () => {
  assert.ok(validDriveId("1AbC-_xyz0"));
  assert.ok(validDriveId("a".repeat(200)));
  assert.ok(!validDriveId("short"));
  assert.ok(!validDriveId("a".repeat(201)));
  for (const bad of ["abc/defghijk", "abcdefghij?x=1", "abcdefghij#", "../../etc/x", "abc def ghij", "abcdefghij\n", "%2e%2eabcdefg"])
    assert.ok(!validDriveId(bad), bad);
  assert.ok(!validDriveId(12345678901));
  assert.ok(!validDriveId(null));
});

test("URLs are made only from valid ids", () => {
  assert.equal(mediaUrl(AUDIO_ID), `https://www.googleapis.com/drive/v3/files/${AUDIO_ID}?alt=media`);
  assert.ok(fileUrl(AUDIO_ID).startsWith(`https://www.googleapis.com/drive/v3/files/${AUDIO_ID}?fields=`));
  assert.ok(trashUrl(AUDIO_ID).startsWith(`https://www.googleapis.com/drive/v3/files/${AUDIO_ID}?`));
  for (const make of [mediaUrl, fileUrl, trashUrl]) {
    assert.throws(() => make("../other/abc"));
    assert.throws(() => make("abcdefghij?alt=media"));
    assert.throws(() => make("x"));
  }
});

test("query values escape backslash and single quote", () => {
  assert.equal(escapeQuery("plain"), "plain");
  assert.equal(escapeQuery("it's"), "it\\'s");
  assert.equal(escapeQuery("a\\b"), "a\\\\b");
  // The backslash is escaped first, so an escaped quote cannot be undone by the input.
  assert.equal(escapeQuery("\\'"), "\\\\\\'");
  assert.equal(propClause("k'", "v\\"), "appProperties has { key='k\\'' and value='v\\\\' }");
});

test("queries find things by appProperties, never by name", () => {
  const root = rootFolderQuery();
  assert.match(root, /mimeType = 'application\/vnd\.google-apps\.folder'/);
  assert.match(root, /appProperties has \{ key='kind' and value='root' \}/);
  assert.match(root, /trashed = false/);
  assert.doesNotMatch(root, /name/);
  const book = bookFolderQuery(BOOK);
  assert.match(book, /key='bookId' and value='0123456789ab'/);
  assert.match(book, /key='kind' and value='book'/);
  assert.doesNotMatch(book, /name/);
  const files = chapterFilesQuery(BOOK, 3, "audio");
  assert.match(files, /key='chapter' and value='3'/);
  assert.match(files, /key='kind' and value='audio'/);
  assert.doesNotMatch(files, /name/);
});

test("queries refuse a bad book id or chapter instead of escaping it", () => {
  assert.throws(() => bookFolderQuery("x' or name contains '"));
  assert.throws(() => chapterFilesQuery(BOOK, -1, "audio"));
  assert.throws(() => chapterFilesQuery(BOOK, 1.5, "lines"));
  assert.throws(() => chapterProps(BOOK, 1, "not-a-signature", "audio"));
});

test("session URL: only Google's upload endpoint with an upload id", () => {
  const ok =
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id%2CmimeType&upload_id=ABPtcPq-Xy_z.9";
  assert.ok(validSessionUrl(ok));
  for (const bad of [
    "http://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc",
    "https://www.googleapis.com.evil.test/upload/drive/v3/files?upload_id=abc",
    "https://evil.test/upload/drive/v3/files?upload_id=abc",
    "https://www.googleapis.com@evil.test/upload/drive/v3/files?upload_id=abc",
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable",
    "https://www.googleapis.com/upload/drive/v3/files?upload_id=abc#frag",
    "https://www.googleapis.com/upload/drive/v3/files?upload_id=abc def",
    "https://www.googleapis.com/drive/v3/files?upload_id=abc",
    null,
  ])
    assert.ok(!validSessionUrl(bad), String(bad));
});

// --- names ---------------------------------------------------------------------------

test("folder names: cleaned book titles", () => {
  assert.equal(cleanTitle("A Plain Title"), "A Plain Title");
  assert.equal(cleanTitle("Part 1/2: the \\end"), "Part 1 2 the end");
  assert.equal(cleanTitle("  many\t\nspaces  "), "many spaces");
  assert.equal(cleanTitle("bidi\u202etxt.mp3"), "biditxt.mp3");
  assert.equal(cleanTitle(""), "Book");
  assert.equal(cleanTitle(".."), "Book");
  assert.equal(cleanTitle(null), "Book");
  assert.equal(Array.from(cleanTitle("\u9577".repeat(300))).length, 100);
});

// --- responses -----------------------------------------------------------------------

test("a Drive file is accepted only with valid fields", () => {
  const raw = {
    id: AUDIO_ID,
    mimeType: "audio/mpeg",
    md5Checksum: MD5,
    size: "1234",
    trashed: false,
    appProperties: { bookId: BOOK },
  };
  assert.deepEqual(parseFile(raw), {
    id: AUDIO_ID,
    mimeType: "audio/mpeg",
    md5: MD5,
    size: 1234,
    trashed: false,
    props: { bookId: BOOK },
  });
  assert.equal(parseFile({ ...raw, id: "../../x" }), null);
  assert.equal(parseFile({ ...raw, md5Checksum: "ABC" }), null);
  assert.equal(parseFile({ ...raw, md5Checksum: MD5.toUpperCase() }), null);
  assert.equal(parseFile({ ...raw, size: 1234 }), null);
  assert.equal(parseFile({ ...raw, size: "-1" }), null);
  assert.equal(parseFile({ ...raw, size: "1e3" }), null);
  assert.equal(parseFile({ ...raw, trashed: "no" }), null);
  assert.equal(parseFile({ ...raw, appProperties: { bookId: 1 } }), null);
  assert.equal(parseFile({ ...raw, appProperties: [] }), null);
  assert.equal(parseFile(null), null);
  assert.equal(parseFile("x"), null);
  const folder = parseFile({ id: "folder_00001", mimeType: "application/vnd.google-apps.folder" });
  assert.equal(folder?.md5, null);
  assert.equal(folder?.size, null);
});

test("file lists drop what is not valid", () => {
  const list = parseFileList({ files: [{ id: AUDIO_ID, mimeType: "audio/mpeg" }, { id: "bad/id", mimeType: "x" }, 7] });
  assert.deepEqual(
    list.map((f) => f.id),
    [AUDIO_ID],
  );
  assert.deepEqual(parseFileList({}), []);
  assert.deepEqual(parseFileList(null), []);
});

test("the app's folder: a live folder with its properties, whatever its name", () => {
  const files = [
    { id: "plainfile01", mimeType: "text/plain", md5: null, size: 1, trashed: false, props: { kind: "book", bookId: BOOK } },
    { id: "trashedfold", mimeType: "application/vnd.google-apps.folder", md5: null, size: null, trashed: true, props: { kind: "book", bookId: BOOK } },
    { id: "otherbook01", mimeType: "application/vnd.google-apps.folder", md5: null, size: null, trashed: false, props: { kind: "book", bookId: "ffffffffffff" } },
    { id: "rightfold01", mimeType: "application/vnd.google-apps.folder", md5: null, size: null, trashed: false, props: { kind: "book", bookId: BOOK } },
  ];
  assert.equal(pickFolder(files, { kind: "book", bookId: BOOK })?.id, "rightfold01");
  assert.equal(pickFolder(files.slice(0, 3), { kind: "book", bookId: BOOK }), null);
});

test("error reasons and statuses become short codes", () => {
  assert.equal(errorReason({ error: { errors: [{ reason: "storageQuotaExceeded" }] } }), "storageQuotaExceeded");
  assert.equal(errorReason({ error: { errors: [{ reason: "<b>x</b>" }] } }), null);
  assert.equal(errorReason(null), null);
  assert.equal(statusErrorCode(403, "storageQuotaExceeded"), "drive_full");
  assert.equal(statusErrorCode(403, "userRateLimitExceeded"), "drive_busy");
  assert.equal(statusErrorCode(403, "accessNotConfigured"), "drive_setup");
  assert.equal(statusErrorCode(403, null), "drive_refused");
  assert.equal(statusErrorCode(401), "drive_signed_out");
  assert.equal(statusErrorCode(404), "drive_missing");
  assert.equal(statusErrorCode(429), "drive_busy");
  assert.equal(statusErrorCode(503), "drive_server");
});

test("sign-in failures become short notes", () => {
  assert.equal(signInErrorCode("10"), "drive_setup"); // DEVELOPER_ERROR: no OAuth client
  assert.equal(signInErrorCode("12501"), "drive_cancelled");
  assert.equal(signInErrorCode("PLAY_SERVICES_NOT_AVAILABLE"), "drive_play");
  assert.equal(signInErrorCode("7"), "drive_offline");
  assert.equal(signInErrorCode("ASYNC_OP_IN_PROGRESS"), "drive_busy");
  assert.equal(signInErrorCode("4"), "drive_signed_out");
  assert.equal(signInErrorCode("getTokens"), "drive_signin");
  assert.equal(signInErrorCode(undefined), "drive_signin");
});

// --- accepting -----------------------------------------------------------------------

test("an upload is accepted only with the same md5, size, signature and properties", () => {
  const want = chapterProps(BOOK, 3, SIG, "audio");
  const local = { md5: MD5, size: 1234 };
  assert.ok(acceptCopy(local, remoteAudio(), want));
  assert.ok(acceptCopy({ md5: MD5.toUpperCase(), size: 1234 }, remoteAudio(), want));
  assert.ok(!acceptCopy(local, remoteAudio({ md5: MD5B }), want));
  assert.ok(!acceptCopy(local, remoteAudio({ md5: null }), want));
  assert.ok(!acceptCopy(local, remoteAudio({ size: 1235 }), want));
  assert.ok(!acceptCopy(local, remoteAudio({ size: null }), want));
  assert.ok(!acceptCopy(local, remoteAudio({ trashed: true }), want));
  assert.ok(!acceptCopy(local, remoteAudio({ props: { ...remoteAudio().props, signature: SIG2 } }), want));
  assert.ok(!acceptCopy(local, remoteAudio({ props: { ...remoteAudio().props, kind: "lines" } }), want));
  assert.ok(!acceptCopy(local, remoteAudio({ props: { ...remoteAudio().props, chapter: "4" } }), want));
  assert.ok(!acceptCopy(local, remoteAudio({ props: {} }), want));
  assert.ok(!acceptCopy(local, null, want));
  assert.ok(!acceptCopy(null, remoteAudio(), want));
  assert.ok(!acceptCopy({ md5: "nothex", size: 1234 }, remoteAudio(), want));
});

test("a chapter fetched back counts only if it is the recorded copy of the kept lines", () => {
  const r = record();
  assert.ok(acceptFetched(r, { md5: MD5, size: 1234 }, SIG));
  assert.ok(!acceptFetched(r, { md5: MD5B, size: 1234 }, SIG));
  assert.ok(!acceptFetched(r, { md5: MD5, size: 1000 }, SIG)); // cut short
  assert.ok(!acceptFetched(r, { md5: MD5, size: 1234 }, SIG2)); // the lines changed meanwhile
  assert.ok(!acceptFetched(r, { md5: MD5, size: 1234 }, null));
  assert.ok(!acceptFetched(r, null, SIG));
});

// --- records and accounts -------------------------------------------------------------

test("emails: trimmed, lower case, or null", () => {
  assert.equal(normEmail(" Alice@Example.COM "), ALICE);
  assert.equal(normEmail("no-at-sign"), null);
  assert.equal(normEmail("two words@example.com"), null);
  assert.equal(normEmail(""), null);
  assert.equal(normEmail(undefined), null);
});

test("drive.json: invalid entries are dropped", () => {
  const raw = {
    accounts: {
      [ALICE]: {
        chapters: {
          "3": record(),
          "4": record({ audioId: "../x" }),
          "5": record({ md5: "zz" }),
          "6": record({ signature: "short" }),
          "07": record(),
          x: record(),
        },
      },
      "Upper@Example.com": { chapters: { "1": record() } }, // not stored as written by the app
      nonsense: { chapters: { "1": record() } },
    },
  };
  const all = parseRecords(raw);
  assert.deepEqual(Object.keys(all.accounts), [ALICE]);
  assert.deepEqual(Object.keys(all.accounts[ALICE].chapters), ["3"]);
  assert.deepEqual(parseRecords(null), EMPTY_RECORDS);
  assert.deepEqual(parseRecords({ accounts: "x" }), EMPTY_RECORDS);
});

test("account switch: another account starts fresh and never sees the first one's records", () => {
  const all = withRecord(EMPTY_RECORDS, ALICE, 3, record());
  assert.equal(recordsFor(all, ALICE)["3"].audioId, AUDIO_ID);
  assert.equal(recordsFor(all, "ALICE@example.com")["3"].audioId, AUDIO_ID);
  assert.deepEqual(recordsFor(all, BOB), {});
  assert.deepEqual(recordsFor(all, null), {});
  // So Bob uploads everything again to his own Drive...
  assert.deepEqual(toUpload([{ index: 3, signature: SIG }], recordsFor(all, BOB)), [3]);
  // ...and his records sit beside Alice's, which stay for when she signs in again.
  const both = withRecord(all, BOB, 3, record({ audioId: "bobsAudio01", linesId: "bobsLines01" }));
  assert.equal(recordsFor(both, ALICE)["3"].audioId, AUDIO_ID);
  assert.equal(recordsFor(both, BOB)["3"].audioId, "bobsAudio01");
  assert.throws(() => withRecord(all, "nobody", 1, record()));
  assert.throws(() => withRecord(all, ALICE, 1, record({ linesId: "bad/id" })));
});

test("a copy gone from Drive is forgotten for that account only", () => {
  const all = withRecord(withRecord(EMPTY_RECORDS, ALICE, 3, record()), BOB, 3, record());
  const after = withoutRecord(all, ALICE, 3);
  assert.deepEqual(recordsFor(after, ALICE), {});
  assert.equal(recordsFor(after, BOB)["3"].audioId, AUDIO_ID);
  assert.deepEqual(toUpload([{ index: 3, signature: SIG }], recordsFor(after, ALICE)), [3]); // goes again
  assert.equal(withoutRecord(all, "nobody", 3), all);
});

// --- what to upload --------------------------------------------------------------------

test("what to upload: downloaded chapters not on Drive with the same signature", () => {
  const records = { "1": record({ signature: SIG }), "2": record({ signature: SIG }) };
  const local = [
    { index: 3, signature: SIG }, // not on Drive
    { index: 1, signature: SIG }, // on Drive, same version
    { index: 2, signature: SIG2 }, // re-rendered: goes again
    { index: 9, signature: "bad" }, // unreadable lines: left alone
  ];
  assert.deepEqual(toUpload(local, records), [2, 3]);
  assert.deepEqual(toUpload([], records), []);
});

test("an older copy is replaced only by ids that differ from the new one", () => {
  const next = record({ audioId: "newAudio001", linesId: "newLines001", signature: SIG2 });
  assert.deepEqual(replacedIds(record(), next), [AUDIO_ID, LINES_ID]);
  assert.deepEqual(replacedIds(undefined, next), []);
  assert.deepEqual(replacedIds(record(), record({ signature: SIG2 })), []); // the same copies taken again
});

// --- what may be freed -----------------------------------------------------------------

const freeInput = (over: Partial<Parameters<typeof mayFree>[0]> = {}): Parameters<typeof mayFree>[0] => ({
  all: withRecord(EMPTY_RECORDS, ALICE, 3, record()),
  account: ALICE,
  playing: false,
  bookId: BOOK,
  chapter: 3,
  linesSignature: SIG,
  local: { md5: MD5, size: 1234 },
  remote: remoteAudio(),
  ...over,
});

test("a local MP3 may be deleted when every check holds", () => {
  assert.deepEqual(mayFree(freeInput()), { ok: true });
});

test("a local MP3 stays when anything is off", () => {
  const reason = (over: Partial<Parameters<typeof mayFree>[0]>) => {
    const r = mayFree(freeInput(over));
    return r.ok ? "ok" : r.reason;
  };
  assert.equal(reason({ account: null }), "signed_out");
  assert.equal(reason({ playing: true }), "playing"); // the player reopens it on a seek
  assert.equal(reason({ account: BOB }), "not_on_drive"); // never against another account's records
  assert.equal(reason({ chapter: 4, remote: remoteAudio({ props: { ...remoteAudio().props, chapter: "4" } }) }), "not_on_drive");
  assert.equal(reason({ all: EMPTY_RECORDS }), "not_on_drive");
  assert.equal(reason({ linesSignature: SIG2 }), "changed"); // re-downloaded since the upload
  assert.equal(reason({ linesSignature: null }), "changed");
  assert.equal(reason({ local: { md5: MD5B, size: 1234 } }), "local_differs");
  assert.equal(reason({ local: { md5: MD5, size: 99 } }), "local_differs");
  assert.equal(reason({ local: null }), "local_differs");
  assert.equal(reason({ remote: null }), "drive_differs"); // deleted on Drive
  assert.equal(reason({ remote: remoteAudio({ trashed: true }) }), "drive_differs");
  assert.equal(reason({ remote: remoteAudio({ md5: MD5B }) }), "drive_differs");
  assert.equal(reason({ remote: remoteAudio({ size: 1 }) }), "drive_differs");
  assert.equal(reason({ remote: remoteAudio({ id: "otherFile01" }) }), "drive_differs");
  assert.equal(reason({ remote: remoteAudio({ props: { ...remoteAudio().props, signature: SIG2 } }) }), "drive_differs");
  assert.equal(reason({ remote: remoteAudio({ props: { ...remoteAudio().props, bookId: "ffffffffffff" } }) }), "drive_differs");
});

test("freed chapters: lines here, no MP3, and a record of the account", () => {
  const all = withRecord(withRecord(EMPTY_RECORDS, ALICE, 1, record()), ALICE, 2, record());
  const lines = [1, 2, 3];
  const audio = new Set([2]);
  assert.deepEqual([...freedIndexes(all, ALICE, lines, audio)], [1]); // 2 has its MP3, 3 no record
  assert.deepEqual([...freedIndexes(all, BOB, lines, audio)], []); // another account: none
  assert.deepEqual([...freedIndexes(all, null, lines, audio)], [1]); // any account (for showing)
  assert.deepEqual([...freedIndexes(all, ALICE, [2, 3], new Set())], [2]); // no lines for 1: not freed
});

// --- the records file ------------------------------------------------------------------

function recordsStore(fail: (value: BookRecords) => boolean = () => false) {
  const disk = new Map<string, BookRecords>();
  const cache = new Map<string, BookRecords>();
  const read = (key: string) => cache.get(key) ?? disk.get(key) ?? EMPTY_RECORDS;
  const update = serialUpdates<BookRecords>({
    read,
    write: async (key, value) => {
      await new Promise((r) => setTimeout(r, 1));
      if (fail(value)) throw new Error("no space");
      disk.set(key, value);
    },
    keep: (key, value) => cache.set(key, value),
  });
  return { disk, cache, read, update };
}

test("records: a failed write leaves the cache as the file is", async () => {
  const store = recordsStore((v) => recordsFor(v, ALICE)["5"] !== undefined);
  await store.update(BOOK, (all) => withRecord(all, ALICE, 1, record()));
  await assert.rejects(store.update(BOOK, (all) => withRecord(all, ALICE, 5, record())), /no space/);
  // Chapter 5 is not on the phone's file, so nothing may count it as copied (or free it).
  assert.deepEqual(Object.keys(recordsFor(store.read(BOOK), ALICE)), ["1"]);
  assert.deepEqual(store.read(BOOK), store.disk.get(BOOK));
});

test("records: changes run one after another, each on the one before", async () => {
  const store = recordsStore();
  await store.update(BOOK, (all) => withRecord(all, ALICE, 1, record()));
  // Started together: an upload's new record and a gone copy's forgetting.
  const a = store.update(BOOK, (all) => withRecord(all, ALICE, 5, record()));
  const b = store.update(BOOK, (all) => withoutRecord(all, ALICE, 1));
  // A change that changes nothing writes nothing.
  const c = store.update(BOOK, (all) => all);
  await Promise.all([a, b, c]);
  assert.deepEqual(Object.keys(recordsFor(store.disk.get(BOOK)!, ALICE)), ["5"]);
  assert.deepEqual(store.read(BOOK), store.disk.get(BOOK));
  // A failed change does not stop the next one.
  const failing = recordsStore((v) => recordsFor(v, ALICE)["2"] !== undefined);
  const x = failing.update(BOOK, (all) => withRecord(all, ALICE, 2, record()));
  const y = failing.update(BOOK, (all) => withRecord(all, ALICE, 3, record()));
  await assert.rejects(x);
  await y;
  assert.deepEqual(Object.keys(recordsFor(failing.read(BOOK), ALICE)), ["3"]);
});

// --- the flows: copying, freeing, asking Drive, the token --------------------------------

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const failure = (code: string) => Object.assign(new Error(code), { code });

/**
 * A phone, a Drive and a player for one chapter (3) of BOOK, freed or copied by ALICE.
 * `during(step, n)` runs inside the n-th awaited step (counted from 0), while it waits:
 * what another part of the app may do meanwhile. `log` lists every step in order.
 */
function world(during: (step: string, n: number) => void = () => {}) {
  const log: string[] = [];
  const s = {
    account: ALICE as string | null,
    downloading: false,
    playing: false,
    audio: true,
    signature: SIG as string | null,
    sum: { md5: MD5, size: 1234 } as Sum,
    remote: remoteAudio() as DriveFile | null,
    all: withRecord(EMPTY_RECORDS, ALICE, 3, record()),
    forgotten: [] as string[],
    recorded: [] as ChapterRecord[],
    trashed: [] as string[],
    put: [] as string[],
    failRecord: false,
  };
  let n = 0;
  const wait = async <T>(step: string, value: () => T): Promise<T> => {
    log.push(step);
    await tick();
    during(step, n++);
    return value();
  };
  const sync = <T>(step: string, value: T): T => (log.push(step), value);
  const free: FreeIO = {
    audioExists: () => sync("exists", s.audio),
    linesSignature: () => wait("lines", () => s.signature),
    records: () => sync("records", s.all),
    sum: () => wait("sum", () => s.sum),
    remote: (id) => wait("remote", () => (id === AUDIO_ID ? s.remote : null)),
    forget: (r) => wait("forget", () => void s.forgotten.push(r.audioId)),
    account: () => sync("account", s.account),
    downloading: () => sync("downloading", s.downloading),
    playing: () => sync("playing", s.playing),
    deleteAudio: () => {
      log.push("delete");
      s.audio = false;
    },
  };
  const copy: CopyIO = {
    linesSignature: free.linesSignature,
    audioExists: free.audioExists,
    records: free.records,
    sumAudio: free.sum,
    sumLines: () => wait("sumLines", () => ({ md5: MD5B, size: 99 })),
    folder: () => wait("folder", () => "folder_00001"),
    put: (kind, sum, signature) =>
      wait("put", () => {
        const id = `${kind}_new_${signature}`;
        s.put.push(id);
        return id;
      }),
    account: free.account,
    addRecord: (r) =>
      wait("record", () => {
        if (s.failRecord) throw new Error("no space");
        s.recorded.push(r);
      }),
    trash: (id) =>
      wait("trash", () => {
        s.trashed.push(id);
        if (id === LINES_ID) throw new Error("offline"); // ignored: the copy counts already
      }),
    error: failure,
  };
  return { s, log, free, copy, steps: () => n };
}

test("freeing: the MP3 goes when every check holds, the last ones right before the delete", async () => {
  const w = world();
  assert.equal(await freeChapterFlow(w.free, BOOK, 3, ALICE), true);
  assert.equal(w.s.audio, false);
  // Nothing awaited between the last checks and the delete: the player and the downloads
  // mark themselves synchronously, so none of them can start in between.
  assert.deepEqual(w.log.slice(-4), ["account", "downloading", "playing", "delete"]);
  // Drive is asked before the lines and the MP3 are checked again.
  assert.deepEqual(w.log.filter((x) => x === "lines" || x === "sum" || x === "remote"), ["lines", "sum", "remote", "lines", "sum"]);
});

test("freeing: a play, a download or another account starting during any step keeps the MP3", async () => {
  const clean = world();
  assert.equal(await freeChapterFlow(clean.free, BOOK, 3, ALICE), true);
  const total = clean.steps(); // awaited steps in a run where nothing happens meanwhile
  assert.ok(total >= 5);
  const changes: [string, (s: ReturnType<typeof world>["s"]) => void][] = [
    ["play", (s) => (s.playing = true)],
    ["download", (s) => (s.downloading = true)],
    ["account", (s) => (s.account = BOB)],
    ["signed out", (s) => (s.account = null)],
    // A download rewrites the lines and the MP3; it marks itself running first.
    ["re-download", (s) => ((s.downloading = true), (s.signature = SIG2), (s.sum = { md5: MD5B, size: 99 }))],
  ];
  for (const [name, change] of changes)
    for (let at = 0; at < total; at++) {
      const w = world((_, n) => n === at && change(w.s));
      assert.equal(await freeChapterFlow(w.free, BOOK, 3, ALICE), false, `${name} during step ${at}`);
      assert.equal(w.s.audio, true, `${name} during step ${at}`);
    }
  // Lines or an MP3 changed while Drive was asked are caught by checking them again.
  for (const change of [(s: ReturnType<typeof world>["s"]) => (s.signature = SIG2), (s: ReturnType<typeof world>["s"]) => (s.sum = { md5: MD5B, size: 1234 })]) {
    const w = world((step) => step === "remote" && change(w.s));
    assert.equal(await freeChapterFlow(w.free, BOOK, 3, ALICE), false);
    assert.equal(w.s.audio, true);
  }
});

test("freeing: nothing is asked of Drive for a chapter playing, downloading or not recorded", async () => {
  for (const change of [
    (s: ReturnType<typeof world>["s"]) => (s.playing = true),
    (s: ReturnType<typeof world>["s"]) => (s.downloading = true),
    (s: ReturnType<typeof world>["s"]) => (s.all = EMPTY_RECORDS),
    (s: ReturnType<typeof world>["s"]) => (s.signature = SIG2),
    (s: ReturnType<typeof world>["s"]) => (s.audio = false),
  ]) {
    const w = world();
    change(w.s);
    assert.equal(await freeChapterFlow(w.free, BOOK, 3, ALICE), false);
    assert.ok(!w.log.includes("remote") && !w.log.includes("delete"));
  }
});

test("freeing: a copy gone from Drive is forgotten and the MP3 kept", async () => {
  for (const remote of [null, remoteAudio({ trashed: true })]) {
    const w = world();
    w.s.remote = remote;
    assert.equal(await freeChapterFlow(w.free, BOOK, 3, ALICE), false);
    assert.deepEqual(w.s.forgotten, [AUDIO_ID]);
    assert.equal(w.s.audio, true);
  }
  // A copy that differs from the record is kept on record (and the MP3 kept).
  const w = world();
  w.s.remote = remoteAudio({ md5: MD5B });
  assert.equal(await freeChapterFlow(w.free, BOOK, 3, ALICE), false);
  assert.deepEqual(w.s.forgotten, []);
});

test("copying: the record is written before the older copy goes to Drive's trash", async () => {
  const w = world();
  w.s.signature = SIG2; // re-rendered since chapter 3 was copied
  await copyChapterFlow(w.copy, 3, ALICE);
  assert.deepEqual(w.s.recorded, [
    { audioId: `audio_new_${SIG2}`, linesId: `lines_new_${SIG2}`, signature: SIG2, md5: MD5, size: 1234 },
  ]);
  assert.deepEqual(w.s.trashed, [AUDIO_ID, LINES_ID]); // a failed trash does not stop the next
  const at = (x: string) => w.log.indexOf(x);
  assert.ok(at("record") > at("put") && at("trash") > at("record"));
  assert.deepEqual(w.log.slice(w.log.lastIndexOf("put") + 1, at("record")), ["lines", "exists", "sum", "account"]);
});

test("copying: a record that cannot be written leaves the older copy in place", async () => {
  const w = world();
  w.s.signature = SIG2;
  w.s.failRecord = true;
  await assert.rejects(copyChapterFlow(w.copy, 3, ALICE), /no space/);
  assert.deepEqual(w.s.trashed, []);
});

test("copying: nothing is uploaded for a chapter copied already or gone", async () => {
  for (const change of [
    () => {}, // the record has this signature
    (s: ReturnType<typeof world>["s"]) => ((s.signature = SIG2), (s.audio = false)),
    (s: ReturnType<typeof world>["s"]) => (s.signature = null),
  ]) {
    const w = world();
    change(w.s);
    await copyChapterFlow(w.copy, 3, ALICE);
    assert.deepEqual([w.s.put, w.s.recorded], [[], []]);
  }
});

test("copying: no record when the chapter or the account changed during the upload", async () => {
  const cases: [string, (s: ReturnType<typeof world>["s"]) => void][] = [
    ["drive_changed", (s) => (s.signature = "cccccccccccccccc")],
    ["drive_changed", (s) => (s.audio = false)],
    ["drive_changed", (s) => (s.sum = { md5: MD5B, size: 1234 })],
    ["drive_signed_out", (s) => (s.account = BOB)],
  ];
  for (const [code, change] of cases) {
    const w = world((step, n) => step === "put" && n >= 4 && change(w.s)); // after the uploads
    w.s.all = EMPTY_RECORDS;
    w.s.signature = SIG2;
    await assert.rejects(copyChapterFlow(w.copy, 3, ALICE), (err: any) => err.code === code);
    assert.deepEqual([w.s.recorded, w.s.trashed], [[], []]);
  }
});

test("asking Drive for a file: null only when it answers that the file is gone", async () => {
  const io = { missing: (err: unknown) => (err as any)?.code === "drive_missing", error: failure };
  const raw = { id: AUDIO_ID, mimeType: "audio/mpeg", md5Checksum: MD5, size: "1234", trashed: false, appProperties: {} };
  assert.equal((await fileOrGone(AUDIO_ID, async () => raw, io))?.id, AUDIO_ID);
  assert.equal(await fileOrGone(AUDIO_ID, () => Promise.reject(failure("drive_missing")), io), null);
  // Anything else is an error, so a record (the only way back to a freed chapter) stays.
  for (const code of ["drive_offline", "drive_server", "drive_signed_out", "drive_refused"])
    await assert.rejects(fileOrGone(AUDIO_ID, () => Promise.reject(failure(code)), io), (err: any) => err.code === code);
  await assert.rejects(fileOrGone(AUDIO_ID, async () => null, io), (err: any) => err.code === "drive_refused");
  await assert.rejects(fileOrGone(AUDIO_ID, async () => "<html>", io), (err: any) => err.code === "drive_refused");
  await assert.rejects(fileOrGone(AUDIO_ID, async () => ({ ...raw, id: "otherFile01" }), io), (err: any) => err.code === "drive_refused");
});

test("the token: a 401 drops it and the request runs once more, never twice", async () => {
  const run = async (statuses: number[]) => {
    const tokens = ["t1", "t2", "t3"];
    const used: string[] = [];
    const dropped: string[] = [];
    const res = await withRetry(
      async () => tokens[dropped.length],
      async (t) => void dropped.push(t),
      async (t) => (used.push(t), { status: statuses[used.length - 1] }),
    );
    return { status: res.status, used, dropped };
  };
  assert.deepEqual(await run([200]), { status: 200, used: ["t1"], dropped: [] });
  assert.deepEqual(await run([403]), { status: 403, used: ["t1"], dropped: [] });
  assert.deepEqual(await run([401, 200]), { status: 200, used: ["t1", "t2"], dropped: ["t1"] });
  assert.deepEqual(await run([401, 401]), { status: 401, used: ["t1", "t2"], dropped: ["t1"] });
});
