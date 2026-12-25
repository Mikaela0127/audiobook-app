// Phone-browser UI: bottom tabs Shelf / Studio / Me, the reader with listening inside it,
// and pairing. Plain DOM, no framework, no build step. All server text (titles, chapter
// names, book text) is inserted with textContent, never as HTML.
//
// The file has two parts. `Logic` holds the pure rules (no DOM, no storage, no network):
// the same rules the app follows (src/app/src/offline.ts, shelf.ts, shelfdata.ts,
// studio.ts, renderorder.ts, listen.ts, follow.ts, reader.ts), so a place, a bookmark or
// a shelf order means the same on both clients. In Node (no `document`) the file only
// exports Logic, which src/web/web.test.mjs tests:
//   node --test src/web/web.test.mjs
// In the browser it runs the page (startPage, at the end).
"use strict";

const Logic = (() => {
  const count = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  const lastOf = (list) => list[list.length - 1];

  // --- places: two per book (reading and listening), as offline.ts ---------------------

  function validPosition(data) {
    if (!data || typeof data !== "object") return null;
    const seconds = data.seconds ?? null;
    if (seconds !== null && !(typeof seconds === "number" && seconds >= 0 && seconds < 1e7)) return null;
    if (!count(data.chapter, 999999) || !count(data.paragraph, 1e6) || !count(data.offset, 1e6)) return null;
    if (!count(data.updated, Number.MAX_SAFE_INTEGER)) return null;
    return { chapter: data.chapter, paragraph: data.paragraph, offset: data.offset, seconds, updated: data.updated };
  }

  function validLocalPosition(data) {
    const pos = validPosition(data);
    return pos ? { ...pos, synced: data.synced === true } : null;
  }

  // A new place set here. Its time is always later than the one it replaces, so it also
  // wins over a place taken from the laptop when this clock is behind.
  function moved(prev, place, now) {
    return {
      chapter: place.chapter,
      paragraph: place.paragraph,
      offset: Math.min(Math.max(0, Math.floor(place.offset ?? 0)), 1e6),
      seconds: place.seconds === null || place.seconds === undefined ? null : Math.round(place.seconds * 100) / 100,
      updated: Math.max(Math.floor(now), ((prev && prev.updated) || 0) + 1),
      synced: false,
    };
  }

  // The place after an exchange: `sent` what was held when the request went out,
  // `current` what is held now, `server` the laptop's answer (null: it has none).
  const placeAt = (p) => (p ? p.updated : -1);

  function reconcile(sent, current, server) {
    const at = placeAt;
    if (at(current) !== at(sent)) return current; // moved meanwhile: newer than the answer
    if (!server) return current;
    const same =
      current !== null &&
      current.synced &&
      current.chapter === server.chapter &&
      current.paragraph === server.paragraph &&
      current.offset === server.offset &&
      current.seconds === server.seconds &&
      current.updated === server.updated;
    return same ? current : { ...server, synced: true };
  }

  const PLACE_NAMES = ["reading", "listening"];
  const NO_PLACES = { reading: null, listening: null };

  // The places as stored. `old`: the one position of a page version that kept one place
  // per book ("bookpos:<id>"), which becomes both.
  function storedPlaces(data, old = null) {
    if (data && typeof data === "object")
      return { reading: validLocalPosition(data.reading), listening: validLocalPosition(data.listening) };
    const one = validLocalPosition(old);
    return { reading: one, listening: one };
  }

  // which: "reading", "listening", or "both" while the reader follows the voice.
  function movedPlaces(prev, which, place, now) {
    if (which !== "both") return { ...prev, [which]: moved(prev[which], place, now) };
    const later = Math.max(prev.reading ? prev.reading.updated : 0, prev.listening ? prev.listening.updated : 0);
    const next = moved({ updated: later }, place, now);
    return { reading: next, listening: next };
  }

  // A move in the reader. `early`: made before the laptop's places came (the reader opened
  // at what this device held, or at the first chapter): it is stamped just after the place
  // it replaces, not with the time it was made, so a newer place the laptop holds from
  // another device wins over it instead of being overwritten.
  const readerMovedPlaces = (prev, place, now, early) =>
    movedPlaces(prev, "reading", { ...place, seconds: null }, early ? 0 : now);

  // Whether an early move stands although the laptop has a newer place (as reader.ts): one
  // out of the paragraph the reader opened at (`opened`) is the user's own; a smaller one
  // gives way, and the reader goes to the laptop's place.
  const earlyMoveStands = (opened, early) => early.chapter !== opened.chapter || early.paragraph !== opened.paragraph;

  // What a POST to /places carries: the places the laptop has not seen. null: nothing.
  function placesToSend(places, only = PLACE_NAMES) {
    const out = {};
    for (const name of only) {
      const p = places[name];
      if (p && !p.synced) {
        const { chapter, paragraph, offset, seconds, updated } = p;
        out[name] = { chapter, paragraph, offset, seconds, updated };
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  function reconcilePlaces(sent, current, answer, only = PLACE_NAMES) {
    const data = answer && typeof answer === "object" ? answer : {};
    const next = { ...current };
    let changed = false;
    for (const name of only) {
      const kept = reconcile(sent[name], current[name], validPosition(data[name]));
      if (kept !== current[name]) {
        next[name] = kept;
        changed = true;
      }
    }
    return changed ? next : current;
  }

  // Whether an exchange's answer was weighed for place `name`: it was not moved while the
  // request was out, so what is held now is the laptop's (or newer than it).
  const answeredFor = (sent, current, name) => placeAt(sent[name]) === placeAt(current[name]);

  // The laptop refused the places sent (the book was split anew): they stop being sent.
  function refusedPlaces(sent, current, only = PLACE_NAMES) {
    const next = { ...current };
    let changed = false;
    for (const name of only) {
      const c = current[name];
      if (c && c === sent[name] && !c.synced) {
        next[name] = { ...c, synced: true };
        changed = true;
      }
    }
    return changed ? next : current;
  }

  const allSynced = (p) => PLACE_NAMES.every((n) => !p[n] || p[n].synced);

  function paragraphOf(key) {
    const p = Number.parseInt(String(key ?? "").split(".")[0], 10);
    return Number.isInteger(p) && p >= 0 ? p : 0;
  }

  // --- the shelf, as shelf.ts and shelfdata.ts ---------------------------------------

  const SHELF_SORTS = ["read", "added", "audio", "title", "manual"];
  const SHELF_VIEWS = ["list", "grid"];
  const BOOK_ID_RE = /^[0-9a-f]{12}$/;
  const GROUP_ID_RE = /^[0-9a-f]{8}$/;
  const COVER_VERSION_RE = /^[0-9a-f]{16}$/;
  const MAX_GROUP_NAME = 40;
  const MAX_AUTHOR = 100;
  const MAX_COVER_BYTES = 2 * 1024 * 1024;

  function validPrefs(data) {
    const d = data && typeof data === "object" ? data : {};
    return {
      view: SHELF_VIEWS.includes(d.view) ? d.view : "list",
      sort: SHELF_SORTS.includes(d.sort) ? d.sort : "read",
    };
  }

  // When each book was last opened in this browser (ms); junk is dropped.
  function validOpened(data) {
    const out = {};
    if (!data || typeof data !== "object" || Array.isArray(data)) return out;
    for (const [id, at] of Object.entries(data))
      if (BOOK_ID_RE.test(id) && typeof at === "number" && Number.isFinite(at) && at > 0) out[id] = at;
    return out;
  }

  // An entry: {summary, chapters: [{index, chars}] | null, position: {chapter, updated} |
  // null, opened: ms | null}. The share of the book before the reading place, by chapter
  // sizes; null: never read, or the sizes are not known here.
  function progressOf(e) {
    if (!e.position || !e.chapters || e.chapters.length === 0) return null;
    const total = e.chapters.reduce((n, c) => n + Math.max(0, c.chars), 0);
    const at = e.chapters.findIndex((c) => c.index === e.position.chapter);
    if (total <= 0 || at < 0) return null;
    const before = e.chapters.slice(0, at).reduce((n, c) => n + Math.max(0, c.chars), 0);
    return before / total;
  }

  // A whole percent, never 100 before the end: "0%" means started.
  const percent = (fraction) => Math.min(99, Math.floor(fraction * 100)) + "%";

  const lastRead = (e) => Math.max(e.opened ?? 0, e.position ? e.position.updated : 0);

  const time = (iso) => {
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? t : 0;
  };

  // Chapters rendered since the book was last opened here.
  function newAudio(e) {
    const at = time(e.summary.production && e.summary.production.audio_updated);
    return at > 0 && e.opened !== null && at > e.opened;
  }

  const isNew = (e) => e.opened === null && e.position === null;

  // Pinned first, then the chosen order. Manual: books never placed (new uploads) first,
  // newest first, then by their place.
  function sortEntries(entries, sort, lang) {
    const key = {
      read: lastRead,
      added: (e) => time(e.summary.created),
      audio: (e) => time(e.summary.production && e.summary.production.audio_updated),
      title: () => 0,
    };
    const byTitle = (a, b) => a.summary.title.localeCompare(b.summary.title, lang);
    const place = (e) => (typeof e.summary.order === "number" ? e.summary.order : -1);
    const added = (e) => time(e.summary.created);
    const order = (a, b) =>
      sort === "title"
        ? byTitle(a, b)
        : sort === "manual"
          ? place(a) - place(b) || added(b) - added(a) || byTitle(a, b)
          : key[sort](b) - key[sort](a) || byTitle(a, b);
    const pinned = (e) => (e.summary.pinned ? 0 : 1);
    return [...entries].sort((a, b) => pinned(a) - pinned(b) || order(a, b));
  }

  // Books whose title and author hold every word of the query, case ignored.
  function searchEntries(entries, query) {
    const words = String(query ?? "").toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return entries;
    return entries.filter((e) => {
      const text = (e.summary.title + "\n" + (e.summary.author ?? "")).toLocaleLowerCase();
      return words.every((w) => text.includes(w));
    });
  }

  function continueEntry(entries) {
    let best = null;
    for (const e of entries) if (lastRead(e) > 0 && (!best || lastRead(e) > lastRead(best))) best = e;
    return best;
  }

  // FNV-1a over a text: the same number on every device, and as the app has it.
  function hash(text) {
    let h = 2166136261;
    for (const ch of String(text)) {
      h ^= ch.codePointAt(0);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h;
  }

  // A cover made from the title, as shelf.ts of the app makes it: an old binding, the title
  // in white on a deep colour taken from it, over a field of thin lines.
  const COVER_COLOURS = ["#3f6657", "#5a4a78", "#7a3f4b", "#3a5f6b", "#6b4a35", "#6f5a3a", "#33506b", "#4f5d3a", "#50555f"];
  const coverColour = (title) => COVER_COLOURS[hash(title) % COVER_COLOURS.length];

  const WIDE = /[\u2e80-\u2fdf\u3005-\u3007\u3040-\u9fff\uf900-\ufaff\u{20000}-\u{3ffff}]/u;
  // Brackets around a title, and marks that have a form of their own in upright text.
  const NOT_DOWN = /[\u300a\u300b\u3008\u3009\u300c\u300d\u300e\u300f\u3010\u3011\uff08\uff09()\[\]"\u201c\u201d]/gu;
  const BREAKS = /[\s:\uff1a,\uff0c\u3001\u00b7\u2014\u2013-]+/u;
  // "... author: ..." at the end of a title, as names of text files have it.
  const AUTHOR = /[\s:\uff1a,\uff0c\u3001\u00b7\u2014\u2013_|/\-\u300a\u300b\u3008\u3009\u300c\u300d\u300e\u300f\u3010\u3011\uff08\uff09()[\]"\u201c\u201d]*\u4f5c\u8005\s*[:\uff1a][\s\S]*$/;

  // How it sets its title: a Chinese one in columns of characters from the right, any other
  // in lines. size: the type size as a share of the cover's width.
  function coverTitle(title) {
    const clean = String(title).replace(AUTHOR, "").trim() || String(title).trim();
    if (!WIDE.test(clean)) return { way: "across", text: clean, size: clean.length > 24 ? 0.115 : 0.14 };
    const parts = clean
      .replace(NOT_DOWN, " ")
      .split(BREAKS)
      .map((p) => Array.from(p))
      .filter((p) => p.length > 0);
    const length = parts.reduce((n, p) => n + p.length, 0);
    const [size, tall, most] = length <= 4 && parts.length <= 2 ? [0.2, 4, 2] : length <= 12 ? [0.165, 6, 3] : [0.14, 7, 3];
    const columns = [];
    for (const part of parts) {
      const rows = Math.ceil(part.length / Math.ceil(part.length / tall)); // its columns as even as they go
      for (let i = 0; i < part.length; i += rows) columns.push(part.slice(i, i + rows).join(""));
    }
    if (columns.length > most) {
      columns.length = most;
      columns[most - 1] = Array.from(columns[most - 1]).slice(0, tall - 1).join("") + "\u2026";
    }
    return { way: "down", columns, size };
  }

  // The lines over its foot, as shares of the cover's height: how high the field is (it keeps
  // clear of the title; 0: no room for three lines).
  const COVER_ACROSS = 5; // the most lines a title in lines takes
  function coverField(set, width) {
    const height = Math.round(width * 1.4);
    const size = Math.round(width * set.size);
    const down = set.way === "down";
    const pad = Math.round(down ? size * 0.5 : width * 0.1);
    const rows = down ? Math.max(0, ...set.columns.map((c) => Array.from(c).length)) : COVER_ACROSS;
    const room = Math.min(Math.round(height * 0.32), height - pad - rows * Math.round(size * 1.23) - Math.round(size * 0.25));
    const step = width < 70 ? 5 : 7;
    const lines = Math.max(0, Math.ceil((room - 0.5) / step));
    return lines < 3 ? 0 : ((lines - 1) * step + 1) / height;
  }

  function validGroups(data) {
    if (!Array.isArray(data)) return [];
    const seen = new Set();
    const out = [];
    for (const g of data) {
      if (!g || typeof g !== "object") continue;
      const { id, name, order } = g;
      if (typeof id !== "string" || !GROUP_ID_RE.test(id) || seen.has(id)) continue;
      if (typeof name !== "string" || !name.trim()) continue;
      seen.add(id);
      out.push({ id, name, order: Number.isInteger(order) ? order : out.length });
    }
    return out.sort((a, b) => a.order - b.order);
  }

  function validTrash(data) {
    const books = data && typeof data === "object" ? data.books : null;
    if (!Array.isArray(books)) return [];
    return books.flatMap((b) => {
      if (!b || typeof b !== "object") return [];
      const { id, title, deleted, size } = b;
      if (typeof id !== "string" || !BOOK_ID_RE.test(id)) return [];
      return [
        {
          id,
          title: typeof title === "string" ? title : "",
          deleted: typeof deleted === "string" ? deleted : null,
          size: typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : 0,
        },
      ];
    });
  }

  const groupTabs = (groups) => ["all", ...groups.map((g) => g.id), "none"];
  const validTab = (tab, groups) => (tab === "all" || tab === "none" || groups.some((g) => g.id === tab) ? tab : "all");

  function groupOf(e, groups) {
    const g = e.summary.group;
    return g && groups.some((x) => x.id === g) ? g : null;
  }

  function inTab(entries, tab, groups) {
    if (tab === "all") return entries;
    return entries.filter((e) => (tab === "none" ? groupOf(e, groups) === null : groupOf(e, groups) === tab));
  }

  // The manual order after moving a book up (-1) or down (+1) past its neighbour in the
  // shown list: `all` is every book in manual order. null: no neighbour, or it is across
  // the pinned books.
  function moveInOrder(shown, all, id, delta) {
    const i = shown.findIndex((e) => e.summary.id === id);
    const other = i < 0 ? undefined : shown[i + delta];
    if (!other || Boolean(other.summary.pinned) !== Boolean(shown[i].summary.pinned)) return null;
    const ids = all.map((e) => e.summary.id);
    const a = ids.indexOf(id);
    const b = ids.indexOf(other.summary.id);
    if (a < 0 || b < 0) return null;
    [ids[a], ids[b]] = [ids[b], ids[a]];
    return ids;
  }

  // A name typed into a form: one line, spaces squeezed, capped; "" clears.
  function cleanName(text, cap) {
    return Array.from(String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim())
      .slice(0, cap)
      .join("");
  }

  // --- importing a file ---
  // The laptop decides the format by content; the name only tells HTML and Markdown from text.
  const MAX_IMPORT_BYTES = 64 * 1024 * 1024;
  const MAX_FILE_NAME = 255;
  const BOOK_FILE_RE = /\.(?:txt|epub|docx|html?|xhtml|md|markdown)$/i;

  // Half of a surrogate pair cannot be encoded; the u flag matches only such halves.
  const importTitle = (name) =>
    Array.from(name.replace(/[\ud800-\udfff]/gu, "").replace(BOOK_FILE_RE, "")).slice(0, 200).join("");

  // The name as a header value, capped in whole characters with its extension kept.
  function importFileName(raw) {
    const name = raw.replace(/[\ud800-\udfff]/gu, "");
    const ext = (BOOK_FILE_RE.exec(name) || [""])[0];
    const stem = Array.from(ext ? name.slice(0, -ext.length) : name);
    return encodeURIComponent(stem.slice(0, MAX_FILE_NAME - ext.length).join("") + ext);
  }

  // What a rename form sends: only what differs; "" asks for the uploaded title again.
  function titleChanges(book, form) {
    const out = {};
    const title = cleanName(form.title, 1000);
    const original = book.original_title ?? book.title;
    if (title !== book.title) out.title = title === original ? "" : title;
    const author = cleanName(form.author, MAX_AUTHOR);
    if (author !== (book.author ?? "")) out.author = author;
    return out;
  }

  const coverVersion = (summary) =>
    typeof summary.cover === "string" && COVER_VERSION_RE.test(summary.cover) ? summary.cover : null;

  // A picture's first bytes: PNG, JPEG or WebP, the kinds the laptop keeps.
  function isImage(head) {
    const at = (i, ...bytes) => bytes.every((b, k) => head[i + k] === b);
    if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return true;
    if (at(0, 0xff, 0xd8, 0xff)) return true;
    return head.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50);
  }

  // --- Studio, as studio.ts and renderorder.ts ------------------------------------------

  const activeJob = (state) => state === "queued" || state === "running";
  const hasAudio = (c) => c.audio_seconds !== null && c.audio_seconds !== undefined;
  const currentAudio = (c) => hasAudio(c) && !c.audio_stale;

  function productionOf(book) {
    return {
      analysed: book.chapters.filter((c) => c.attributed).length,
      audio: book.chapters.filter(currentAudio).length,
      audio_updated: null,
      attribution: book.attribution.state,
      render: book.render.job,
      approved: book.render.approved,
    };
  }

  // Where a book stands in making its audiobook: {key, done?, total?}.
  function studioStage(p, chapters) {
    const job = p.render || { state: "none" };
    if (activeJob(p.attribution)) return { key: "analysing", done: p.analysed, total: chapters };
    if (job.state === "running" && job.total) return { key: "rendering", done: job.done ?? 0, total: job.total };
    if (activeJob(job.state)) return { key: "queued" };
    if (p.attribution === "failed" || job.state === "failed") return { key: "failed" };
    if (p.analysed === 0 && p.audio === 0) return { key: "idle" };
    if (!p.approved) return p.audio > 0 ? { key: "approval" } : { key: "voices" };
    return p.audio >= chapters ? { key: "done" } : { key: "rendered", done: p.audio, total: chapters };
  }

  const studioGroup = (stage) => (stage.key === "idle" ? "idle" : stage.key === "done" ? "done" : "active");
  const studioBusy = (stage) => stage.key === "analysing" || stage.key === "queued" || stage.key === "rendering";

  // How many chapters "go to chapter" numbers: all but the text before the first heading.
  const jumpCount = (kinds) => kinds.filter((k) => k !== "preamble").length;

  // The row a "go to chapter" entry points at, given the chapters' kinds in order: the
  // 0-based position of the Nth chapter, not counting the text before the first heading
  // (so "10" finds the tenth chapter even with that text listed first), or null for
  // anything but a whole number from 1 to jumpCount. Full-width digits (from a Chinese
  // keyboard) count as digits; spaces around the number are ignored.
  function jumpTarget(text, kinds) {
    const ascii = String(text).trim().replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10));
    if (!/^[0-9]{1,6}$/.test(ascii)) return null;
    const n = Number(ascii);
    let seen = 0;
    for (let pos = 0; pos < kinds.length; pos++) {
      if (kinds[pos] !== "preamble" && ++seen === n) return pos;
    }
    return null;
  }

  // "Render this next" for a chapter of an approved book with a cast and no current audio:
  // {state: rendering|next|queued|none, offer}. null otherwise.
  function renderNext(render, c) {
    if (!render.approved || !c.attributed) return null;
    if (currentAudio(c)) return null;
    const slot = (render.order ?? []).find((s) => s.chapter === c.index);
    if (slot && slot.state === "running") return { state: "rendering", offer: false };
    if (slot && slot.raised) return { state: "next", offer: false };
    return { state: slot ? "queued" : "none", offer: true };
  }

  // --- listening inside the reader, as listen.ts and follow.ts ---------------------------
  //
  // Character spans in the lines count Unicode code points; the reader's offsets are
  // UTF-16 indexes. Everything that leaves this part is UTF-16.

  const isHigh = (code) => code >= 0xd800 && code <= 0xdbff;
  const isLow = (code) => code >= 0xdc00 && code <= 0xdfff;

  function utf16At(text, cp) {
    let u = 0;
    for (let c = 0; c < cp && u < text.length; c++) {
      u += isHigh(text.charCodeAt(u)) && u + 1 < text.length && isLow(text.charCodeAt(u + 1)) ? 2 : 1;
    }
    return u;
  }

  function codePointAt(text, u) {
    let c = 0;
    const end = Math.min(Math.max(0, u), text.length);
    for (let i = 0; i < end; c++) {
      i += isHigh(text.charCodeAt(i)) && i + 1 < text.length && isLow(text.charCodeAt(i + 1)) ? 2 : 1;
    }
    return c;
  }

  const END = /[。！？!?；;…]/;
  const CLOSE = /[”’」』）)】》〉"'』]/;

  // Where the sentences of text[from, to) start, the first at `from`.
  function sentenceStarts(text, from, to) {
    const out = [from];
    let i = from;
    while (i < to) {
      if (!END.test(text[i])) {
        i++;
        continue;
      }
      let j = i + 1;
      while (j < to && (END.test(text[j]) || CLOSE.test(text[j]))) j++;
      if (j < to) out.push(j);
      i = j;
    }
    return out;
  }

  const unitsOf = (run) => (Array.isArray(run.units) ? run.units.filter(Boolean) : []);
  const compareSpots = (a, b) => a.paragraph - b.paragraph || a.offset - b.offset;

  // Where every run of a chapter lies in its text: {runs: [{start, segments, exact,
  // speakers, sentences}], cuts: Map(paragraph -> sorted UTF-16 cut points)}. A run whose
  // units all carry spans is exact; any other run reads its whole paragraphs.
  function listenModel(runs, paragraphs) {
    const cuts = new Map();
    const cut = (p, at) => {
      if (!cuts.has(p)) cuts.set(p, new Set());
      cuts.get(p).add(at);
    };
    const out = runs.map((run) => {
      const units = unitsOf(run);
      const spans = [];
      let exact = units.length > 0;
      for (const u of units) {
        const p = paragraphOf(u.key);
        const text = paragraphs[p];
        const ok =
          typeof text === "string" &&
          Number.isInteger(u.start) &&
          Number.isInteger(u.end) &&
          u.start >= 0 &&
          u.start <= u.end &&
          u.end <= codePointAt(text, text.length);
        if (!ok) {
          exact = false;
          break;
        }
        const from = utf16At(text, u.start);
        const to = utf16At(text, u.end);
        if (to > from) spans.push({ paragraph: p, from, to, speaker: String(u.speaker ?? run.voice ?? "") });
      }
      if (exact && spans.length > 0) {
        const sentences = [];
        for (const s of spans) {
          const starts = sentenceStarts(paragraphs[s.paragraph], s.from, s.to);
          starts.forEach((at, k) => {
            sentences.push({ paragraph: s.paragraph, from: at, to: starts[k + 1] ?? s.to });
            cut(s.paragraph, at);
          });
          cut(s.paragraph, s.to);
        }
        return {
          start: { paragraph: spans[0].paragraph, offset: spans[0].from },
          segments: spans.map(({ paragraph, from, to }) => ({ paragraph, from, to })),
          exact: true,
          speakers: spans.map((s) => s.speaker),
          sentences,
        };
      }
      const numbers = [...new Set(units.length > 0 ? units.map((u) => paragraphOf(u.key)) : [paragraphOf(run.key)])];
      const segments = numbers.map((p) => ({ paragraph: p, from: 0, to: String(paragraphs[p] ?? "").length }));
      const speaker = String((units[0] && units[0].speaker) ?? run.voice ?? "");
      return { start: { paragraph: numbers[0], offset: 0 }, segments, exact: false, speakers: segments.map(() => speaker), sentences: [] };
    });
    const sorted = new Map();
    for (const [p, set] of cuts) {
      const len = String(paragraphs[p] ?? "").length;
      set.add(0);
      set.add(len);
      sorted.set(p, [...set].filter((x) => x >= 0 && x <= len).sort((a, b) => a - b));
    }
    return { runs: out, cuts: sorted };
  }

  // The run being read at `time`: the last one that has started; -1 before the first.
  function runAt(runs, time) {
    let lo = 0;
    let hi = runs.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (runs[mid].start <= time) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  }

  const spanLength = (s) => Math.max(0, s.to - s.from);

  // What is marked at `time`: {run, line, sentence, point, speaker}. The sentence inside a
  // long line is found by sharing the line's time out over its sentences by length
  // (decision 2). null before the first line.
  function markAt(model, runs, time) {
    const i = runAt(runs, time);
    const place = model.runs[i];
    if (i < 0 || !place) return null;
    const run = runs[i];
    const length = run.end - run.start;
    const share = length > 0 ? Math.min(1, Math.max(0, (time - run.start) / length)) : 0;
    const parts = place.exact ? place.sentences : place.segments;
    const total = parts.reduce((n, s) => n + spanLength(s), 0);
    let at = share * total;
    let k = 0;
    while (k < parts.length - 1 && at >= spanLength(parts[k])) {
      at -= spanLength(parts[k]);
      k++;
    }
    const part = parts[k] ?? place.segments[0];
    const point = part ? { paragraph: part.paragraph, offset: Math.min(part.to, part.from + Math.floor(at)) } : place.start;
    const sentence = place.exact && place.sentences.length > 1 ? place.sentences[k] : null;
    const seg = Math.max(
      0,
      place.segments.findIndex((s) => s.paragraph === point.paragraph && point.offset >= s.from && point.offset <= s.to),
    );
    return { run: i, line: place.segments, sentence, point, speaker: place.speakers[seg] ?? "" };
  }

  // Changes only when what is marked changes.
  function markKey(mark) {
    if (!mark) return "";
    const s = mark.sentence;
    return mark.run + "|" + (s ? s.paragraph + ":" + s.from : "");
  }

  // A paragraph's pieces between its fixed cuts: {from, to, lit} with lit 0 (not marked),
  // 1 (the line being read) or 2 (what is read now: the sentence, or the line).
  function piecesOf(cuts, length, mark, paragraph) {
    const points = cuts && cuts.length >= 2 ? cuts : [0, length];
    const inside = (span, from, to) => span.paragraph === paragraph && from >= span.from && to <= span.to;
    const out = [];
    for (let k = 0; k + 1 < points.length; k++) {
      const from = points[k];
      const to = points[k + 1];
      if (to <= from) continue;
      let lit = 0;
      if (mark) {
        if (mark.sentence && inside(mark.sentence, from, to)) lit = 2;
        else if (mark.line.some((s) => inside(s, from, to))) lit = mark.sentence ? 1 : 2;
      }
      out.push({ from, to, lit });
    }
    return out;
  }

  const markedParagraphs = (mark) => new Set(mark ? mark.line.map((s) => s.paragraph) : []);

  // Where a run starts in its chapter's text (the place stored while listening).
  function runSpot(run, paragraphs) {
    const u = unitsOf(run)[0];
    const paragraph = paragraphOf(u ? u.key : run.key);
    const text = paragraphs ? paragraphs[paragraph] : undefined;
    const ok = typeof text === "string" && u && Number.isInteger(u.start) && u.start >= 0;
    return { paragraph, offset: ok ? utf16At(text, u.start) : 0 };
  }

  const LINE_NUDGE = 0.01; // a seek lands a hair early; this far into a line starts it

  const firstRunFrom = (model, from) => model.runs.findIndex((r) => compareSpots(r.start, from) >= 0);

  // range: {chapter, from: spot, to: spot | null}, the text on screen.
  function inRange(range, chapter, spot) {
    if (chapter !== range.chapter) return false;
    return compareSpots(spot, range.from) >= 0 && (range.to === null || compareSpots(spot, range.to) < 0);
  }

  // Where the headphone button plays from: "resume" the listening place when it is on
  // screen; "page" the first line that starts on this page; "next" none starts here.
  function startFrom(model, runs, range, heard) {
    if (heard && heard.seconds !== null && heard.seconds !== undefined && inRange(range, heard.chapter, heard))
      return { how: "resume", at: heard.seconds };
    const i = firstRunFrom(model, range.from);
    return i >= 0 && runs[i] ? { how: "page", at: runs[i].start + LINE_NUDGE } : { how: "next" };
  }

  // Scroll mode: where to scroll so the marked line stays in a band in the upper third
  // of the view; null: it is in the band already.
  const BAND_TOP = 0.12;
  const BAND_BOTTOM = 0.36;
  const BAND_AT = 0.2;
  function bandScroll(lineTop, scrollY, viewHeight) {
    if (!(viewHeight > 0)) return null;
    const top = lineTop - scrollY;
    if (top >= viewHeight * BAND_TOP && top <= viewHeight * BAND_BOTTOM) return null;
    return Math.max(0, lineTop - viewHeight * BAND_AT);
  }

  // Following the voice: {mode: "following"} or {mode: "away", float: "open"|"bubble",
  // since}. Events: listen, move (a reading move), shrink (time passed), bubble (tapped).
  const FLOAT_OPEN_MS = 5000;
  function followAfter(state, event, now) {
    switch (event) {
      case "listen":
        return { mode: "following" };
      case "move":
        if (!state || state.mode === "following") return { mode: "away", float: "open", since: now };
        return state.float === "open" ? { ...state, since: now } : state;
      case "shrink":
        return state && state.mode === "away" && state.float === "open" && now - state.since >= FLOAT_OPEN_MS
          ? { ...state, float: "bubble" }
          : state;
      case "bubble":
        return state && state.mode === "away" ? { mode: "away", float: "open", since: now } : state;
      default:
        return state;
    }
  }

  const floatLeft = (state, now) =>
    state && state.mode === "away" && state.float === "open" ? Math.max(0, state.since + FLOAT_OPEN_MS - now) : 0;

  // What playing a chapter can do: {kind: play|empty|rendering|queued|analysing|
  // unanalysed|approval|unrendered, offer?}. `book`: its details when known.
  function audioState(book, c) {
    if (c.audio_seconds === 0) return { kind: "empty" };
    if ((c.audio_seconds ?? 0) > 0) return { kind: "play" };
    const order = book && book.render && book.render.order;
    const slot = order ? order.find((s) => s.chapter === c.index) : undefined;
    if (slot && slot.state === "running") return { kind: "rendering" };
    if (slot && slot.state === "queued") return { kind: "queued" };
    if (!c.attributed) {
      const a = book && book.attribution && book.attribution.state;
      return activeJob(a) ? { kind: "analysing" } : { kind: "unanalysed" };
    }
    if (book && book.render && !book.render.approved) return { kind: "approval" };
    const next = book && book.render ? renderNext(book.render, c) : null;
    return { kind: "unrendered", offer: Boolean(next && next.offer) };
  }

  const waitsByItself = (s) => s.kind === "rendering" || s.kind === "queued";

  // The chapter beside `index` (step 1 or -1), passing over chapters rendered with
  // nothing to read. It may have no audio: playing then stops there and says why.
  function chapterBeside(chapters, index, step) {
    let pos = chapters.findIndex((c) => c.index === index);
    if (pos < 0) return null;
    for (pos += step; pos >= 0 && pos < chapters.length; pos += step) {
      if (chapters[pos].audio_seconds !== 0) return chapters[pos];
    }
    return null;
  }

  // What a model would charge for these chapters; offpeak is null where the hour makes no difference.
  function analysisCost(chapters, model) {
    const chars = chapters.filter((c) => !c.attributed).reduce((n, c) => n + c.chars, 0);
    const peak = (chars / 1000) * model.per_1k_chars;
    return { peak, offpeak: model.has_offpeak ? peak / 2 : null, currency: model.currency };
  }

  // A sum in its own currency. What costs something never shows as 0.00.
  function money(currency, x) {
    const sign = currency === "CNY" ? "¥" : "$";
    return x > 0 && x < 0.005 ? "<" + sign + "0.01" : sign + Number(x).toFixed(x >= 10 ? 1 : 2);
  }

  const RATE_MIN = 0.75;
  const RATE_MAX = 2;
  const RATE_STEP = 0.05;

  // A speed in range, on a 0.05 step; anything that is not a number: 1.
  function validRate(value) {
    const n = typeof value === "number" && Number.isFinite(value) ? value : 1;
    const stepped = Math.round(Math.min(RATE_MAX, Math.max(RATE_MIN, n)) / RATE_STEP) * RATE_STEP;
    return Math.round(stepped * 100) / 100;
  }

  // Where a restored listening place starts once the audio's metadata is in: clamped to
  // just before the end, by the audio's length, else the lines' length; not clamped when
  // neither is known. Always a finite number.
  function restoreTarget(at, duration, linesSeconds) {
    const from = Number.isFinite(at) ? Math.max(0, at) : 0;
    const length =
      Number.isFinite(duration) && duration > 0 ? duration : Number.isFinite(linesSeconds) && linesSeconds > 0 ? linesSeconds : 0;
    return length > 0 ? Math.min(from, Math.max(0, length - 0.5)) : from;
  }

  const rateText = (rate) => Number(validRate(rate).toFixed(2)) + "×";

  const RESTART_AFTER = 2; // seconds into a line after which "previous" restarts it

  function lineBefore(runs, time) {
    const i = runAt(runs, time);
    if (i < 0) return null;
    return i === 0 || time - runs[i].start > RESTART_AFTER ? i : i - 1;
  }

  function lineAfter(runs, time) {
    const i = runAt(runs, time) + 1;
    return i < runs.length ? i : null;
  }

  // A character's colour, by the id the cast, the voices and the lines all carry: one of
  // eight tints (style.css has them, as the app's tokens.ts), or the narrator's grey.
  const CAST_TINTS = 8;
  const NARRATOR_ID = "narrator";
  const castName = (id) => (id === NARRATOR_ID ? "narrator" : "cast-" + (hash(id) % CAST_TINTS));

  // What an avatar shows: the name's first character; after 阿, 小, 老 the next one.
  function initialOf(name) {
    const chars = Array.from(String(name).trim());
    if (chars.length === 0) return "?";
    const at = chars.length > 1 && "\u963f\u5c0f\u8001".includes(chars[0]) ? 1 : 0;
    return chars[at].toLocaleUpperCase();
  }

  // --- colours that are worked out, as look.ts of the app ----------------------------------

  const channels = (hex) => {
    const n = Number.parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const join = (a, b, how) => {
    const other = channels(b);
    return "#" + channels(a).map((v, i) => Math.round(how(v, other[i])).toString(16).padStart(2, "0")).join("");
  };
  const mix = (a, b, share) => join(a, b, (x, y) => x + (y - x) * share);
  function contrast(a, b) {
    const [x, y] = [luminance(a), luminance(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }

  // The backgrounds of marked text: the sentence being read, and the rest of its line,
  // lighter. The wash is laid on the page as ink on paper (on a dark page as light), and
  // thinned where the text would fall below 4.5:1.
  function markColours({ dark, paper, ink }, wash) {
    const laid = join(paper, wash, dark ? (p, w) => 255 - ((255 - p) * (255 - w)) / 255 : (p, w) => (p * w) / 255);
    const share = [1, 0.8, 0.6, 0.4, 0.25].find((s) => contrast(ink, mix(paper, laid, s)) >= 4.5) ?? 0.25;
    return { line: mix(paper, laid, share * 0.45), now: mix(paper, laid, share) };
  }

  // What marks a line that has no colour of a character: the light and the dark accentSoft.
  const ACCENT_SOFT = { light: "#ebe3ff", dark: "#352b52" };

  // --- chapter headings in a list, as chapters.ts of the app ---------------------------------

  const DIGITS = "\u96f6\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d";
  const UNITS = { "\u5341": 10, "\u767e": 100, "\u5343": 1000 };

  // A whole number written in Chinese or in digits; null: neither.
  function chineseNumber(text) {
    const ascii = text.replace(/[\uff10-\uff19]/g, (d) => String(d.charCodeAt(0) - 0xff10));
    if (/^[0-9]{1,6}$/.test(ascii)) return Number(ascii);
    const plain = text.replace(/\u3007/g, "\u96f6").replace(/[\u4e24\u5169]/g, "\u4e8c");
    if (!Array.from(plain).every((c) => DIGITS.includes(c) || c in UNITS) || !plain) return null;
    if (!Array.from(plain).some((c) => c in UNITS)) return Number(Array.from(plain, (c) => DIGITS.indexOf(c)).join(""));
    let sum = 0;
    let digit = 0;
    let last = Infinity;
    for (const c of plain) {
      const unit = UNITS[c];
      if (unit === undefined) digit = DIGITS.indexOf(c);
      else {
        if (unit >= last) return null;
        sum += (digit || 1) * unit;
        last = unit;
        digit = 0;
      }
    }
    return sum + digit;
  }

  const HEADING =
    /^(?:\u7b2c\s*([^\s\u7b2c\u7ae0\u56de\u8282\u7bc0]{1,9})\s*[\u7ae0\u56de\u8282\u7bc0]|chapter\s+(\d{1,6})(?![0-9a-z]|[.\u2013-]\d))[\s:\uff1a.\uff0e\u3001\u00b7\u2014\u2013-]*/i;
  // The number alone, then a mark or a space, and no further digit (1.5, 1-2).
  const NUMBERED =
    /^([0-9\uff10-\uff19]{1,6}|[\u96f6\u3007\u4e00\u4e8c\u4e24\u5169\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343]{1,9})[\s:\uff1a.\uff0e\u3001\u00b7\u2014\u2013-]+(?![\s:\uff1a.\uff0e\u3001\u00b7\u2014\u20130-9\uff10-\uff19-])/;

  // One line for each chapter: its place among the chapters (not counting the text before the
  // first heading), and its name, without its own number when that says the same.
  function chapterLines(chapters, nameOf) {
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

  // --- what the player shows of a chapter, as spokenLines.ts of the app ----------------------

  function room(text) {
    let n = 0;
    for (const ch of text) n += ch.codePointAt(0) >= 0x2e80 ? 1 : 0.5;
    return n;
  }

  const BEAT_MOST = 56; // about three rows of the largest type
  const speakerOf = (run) => (run.units && run.units[0] && run.units[0].speaker) || run.voice || NARRATOR_ID;

  // The lines as they are shown: one too long for the page is cut between sentences.
  function beatsOf(runs, most = BEAT_MOST) {
    const out = [];
    runs.forEach((run, i) => {
      const speaker = speakerOf(run);
      const text = run.text ?? "";
      const starts = room(text) > most ? sentenceStarts(text, 0, text.length) : [0];
      let from = 0; // where the piece being gathered starts
      const add = (to) => {
        const piece = text.slice(from, to).trim();
        const share = text.length > 0 ? from / text.length : 0;
        if (piece || from === 0) out.push({ run: i, text: piece, speaker, from: run.start + (run.end - run.start) * share });
        from = to;
      };
      starts.forEach((start, k) => {
        const next = starts[k + 1] ?? text.length;
        if (start > from && room(text.slice(from, next)) > most) add(start);
      });
      add(text.length);
    });
    return out;
  }

  // The beat heard at `time` (the last that has started); -1 before the first.
  function beatAt(beats, time) {
    let lo = 0;
    let hi = beats.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (beats[mid].from <= time) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  }

  // The chapter's length cut where the speaker changes, as shares that add up to 1. At most
  // `most` parts, none narrower than half an even share.
  function stretches(runs, seconds, most = 12) {
    const starts = [];
    let last = "";
    for (const run of runs) {
      const speaker = speakerOf(run);
      if (speaker !== last && run.start < seconds) starts.push(starts.length === 0 ? 0 : run.start);
      last = speaker;
    }
    if (starts.length === 0 || !(seconds > 0)) return [1];
    const parts = starts.map((s, i) => ((starts[i + 1] ?? seconds) - s) / seconds).filter((p) => p > 0);
    while (parts.length > 1) {
      const at = parts.indexOf(Math.min(...parts));
      if (parts.length <= most && parts[at] >= 0.5 / most) break;
      const into = at === 0 ? 1 : at === parts.length - 1 || parts[at - 1] <= parts[at + 1] ? at - 1 : at + 1;
      parts[into] += parts[at];
      parts.splice(at, 1);
    }
    return parts;
  }

  // --- icons ---------------------------------------------------------------------------------

  // The app's icons (iconPaths.ts there; web.test.mjs keeps the two in step): lines on a 24 by
  // 24 grid. The shapes are from Lucide (https://lucide.dev), licence ISC, Copyright (c) Lucide
  // Contributors; parts from Feather, licence MIT, Copyright (c) 2013-present Cole Bemis.
  const ICONS = {
    back: "m15 18-6-6 6-6",
    forward: "m9 18 6-6-6-6",
    down: "m6 9 6 6 6-6",
    up: "m18 15-6-6-6 6",
    arrowUp: "m5 12 7-7 7 7M12 19V5",
    arrowDown: "M12 5v14M19 12l-7 7-7-7",
    close: "M18 6 6 18M6 6l12 12",
    less: "M5 12h14",
    more: "M3 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M10 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M17 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0",
    shelf: "m16 6 4 14M12 6v14M8 8v12M4 4v16",
    studio: "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zM19 10v2a7 7 0 0 1-14 0v-2M12 19v3",
    me: "M7 8a5 5 0 1 0 10 0a5 5 0 1 0 -10 0M20 21a8 8 0 0 0-16 0",
    search: "M3 11a8 8 0 1 0 16 0a8 8 0 1 0 -16 0M21 21l-4.34-4.34",
    add: "M5 12h14M12 5v14",
    sort: "M3 6h18M7 12h10M10 18h4",
    read: "M12 7v14M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
    listen: "M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3",
    check: "M20 6 9 17l-5-5",
    pin: "M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
    folder: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z",
    picture: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2zM7 9a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M21 15l-3.086-3.086a2 2 0 0 0-2.828 0L6 21",
    edit: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497zM15 5l4 4",
    trash: "M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2M10 11v6M14 11v6",
    refresh: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5",
    list: "M3 12h.01M3 18h.01M3 6h.01M8 12h13M8 18h13M8 6h13",
    covers: "M4 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1zM15 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1zM15 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1zM4 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1z",
    cast: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
    off: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0",
    on: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0M8.5 12.2l2.4 2.4 4.8-4.9",
    info: "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0M12 16v-4M12 8h.01",
    play: "M8 4.9v14.2a.8.8 0 0 0 1.22.68l11.4-7.1a.8.8 0 0 0 0-1.36L9.22 4.22A.8.8 0 0 0 8 4.9z",
    pause: "M7 4h2a1 1 0 0 1 1 1v14a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-14a1 1 0 0 1 1 -1zM15 4h2a1 1 0 0 1 1 1v14a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1v-14a1 1 0 0 1 1 -1z",
    stop: "M8 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2v-8a2 2 0 0 1 2 -2z",
    previous: "M19 20 9 12l10-8v16zM5 19V5",
    next: "M5 4l10 8-10 8V4zM19 5v14",
    jumpBack: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5",
    jumpOn: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5",
    timer: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z",
    flag: "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7",
    text: "M21 14h-5M16 16v-3.5a2.5 2.5 0 0 1 5 0V16M4.5 13h6M3 16l4.5-9 4.5 9",
    bookmark: "m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z",
    bookmarked: "m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z",
  };
  const FILLED = ["play", "pause", "stop", "more"]; // drawn as areas
  const SOLID = ["previous", "next", "bookmarked"]; // areas with a line around them

  // The light and dark choice for everything but the reader's page.
  const THEMES = ["auto", "light", "dark"];
  const validTheme = (value) => (THEMES.includes(value) ? value : "auto");

  // A time as h:mm:ss or m:ss.
  function clock(seconds) {
    const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = (n) => String(n).padStart(2, "0");
    return (h ? h + ":" + pad(m) : String(m)) + ":" + pad(s % 60);
  }

  // Seconds as m:ss, the minutes not folded into hours (60:00).
  function minSec(seconds) {
    const s = Math.max(0, Math.round(seconds));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }

  // --- the reader's settings, as reader.ts (what makes sense in a browser) -------------

  const SIZE_MIN = 14;
  const SIZE_MAX = 40;
  const LINE_SPACINGS = { tight: 1.5, normal: 1.8, loose: 2.1 };
  const PARAGRAPH_SPACINGS = { none: 0, tight: 0.2, normal: 0.4, loose: 0.8 };
  const MARGINS = { narrow: 12, normal: 22, wide: 36 }; // px each side
  const READER_THEMES = {
    light: { background: "#f7f7fa", text: "#23232b" },
    sepia: { background: "#f4ecd8", text: "#5b4636" },
    green: { background: "#cfe6cf", text: "#253826" },
    grey: { background: "#d8d8dc", text: "#26262b" },
    dark: { background: "#16161a", text: "#c9c9d1" },
    black: { background: "#000000", text: "#a7a7b0" },
  };
  const FONTS = ["sans", "serif"];
  const DEFAULT_SETTINGS = {
    mode: "pages",
    size: 20,
    spacing: "normal",
    paragraph: "normal",
    margin: "normal",
    indent: true,
    font: "sans",
    theme: "light",
    night: false,
    followSystem: true, // the web UI followed the system's dark mode before it had a switch
    tap: "thirds",
    awake: false, // keep the screen on (the browser's wake lock)
    showTitle: true,
    showClock: true,
    speakerColours: false,
  };

  // Settings from whatever was kept: each field that is not an allowed value gets its
  // default, a size out of range the nearest end. The older page's settings load too.
  function validSettings(data) {
    const d = data && typeof data === "object" ? data : {};
    const D = DEFAULT_SETTINGS;
    const pick = (allowed, value, fallback) => (allowed.includes(value) ? value : fallback);
    const bool = (value, fallback) => (typeof value === "boolean" ? value : fallback);
    const theme = pick(Object.keys(READER_THEMES), d.theme, D.theme);
    return {
      mode: pick(["pages", "scroll"], d.mode, D.mode),
      size: typeof d.size === "number" && Number.isFinite(d.size) ? Math.round(Math.min(SIZE_MAX, Math.max(SIZE_MIN, d.size))) : D.size,
      spacing: pick(Object.keys(LINE_SPACINGS), d.spacing, D.spacing),
      paragraph: pick(Object.keys(PARAGRAPH_SPACINGS), d.paragraph, D.paragraph),
      margin: pick(Object.keys(MARGINS), d.margin, D.margin),
      indent: bool(d.indent, D.indent),
      font: pick(FONTS, d.font, D.font),
      theme,
      night: bool(d.night, D.night),
      // A theme chosen on the older page stopped following the system.
      followSystem: bool(d.followSystem, typeof d.theme === "string" ? false : D.followSystem),
      tap: pick(["thirds", "anywhere"], d.tap, D.tap),
      awake: bool(d.awake, D.awake),
      showTitle: bool(d.showTitle, D.showTitle),
      showClock: bool(d.showClock, D.showClock),
      speakerColours: bool(d.speakerColours, D.speakerColours),
    };
  }

  const LAYOUT_SETTINGS = ["mode", "size", "spacing", "paragraph", "margin", "indent", "font"];
  const changesLayout = (change) => LAYOUT_SETTINGS.some((k) => k in change);

  function luminance(hex) {
    const n = Number.parseInt(hex.slice(1), 16);
    const lin = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  }

  // The page's colours: by day the chosen theme; at night the theme if it is dark
  // already, else "dark". {name, background, text, dark, night}.
  function coloursOf(settings, systemDark) {
    const night = settings.followSystem ? systemDark : settings.night;
    const chosen = READER_THEMES[settings.theme] || READER_THEMES.light;
    const dark = luminance(chosen.background) < 0.18;
    const name = night && !dark ? "dark" : settings.theme;
    const { background, text } = READER_THEMES[name];
    return { name, background, text, dark: night || dark, night };
  }

  // --- the book's text: places, progress, search, bookmarks, as reader.ts --------------

  const PART_PARAGRAPHS = 400; // the most paragraphs laid out at once
  const SEARCH_MAX = 200;
  const SNIPPET_BEFORE = 12;
  const SNIPPET_AFTER = 24;
  const MARK_BATCH = 100;
  const MARK_SAMPLE = 40;

  function textSizes(chapters) {
    const starts = [];
    let total = 0;
    for (const chapter of chapters) {
      starts.push(total);
      for (const paragraph of chapter.paragraphs) total += paragraph.length;
    }
    return { starts, total };
  }

  // The laptop's text answer with its sizes added; null when it is not one.
  function bookText(data) {
    if (!data || !/^[0-9a-f]{16}$/.test(String(data.version)) || !Array.isArray(data.chapters)) return null;
    const chapters = [];
    for (const c of data.chapters) {
      if (!c || !Number.isInteger(c.index) || !Array.isArray(c.paragraphs)) return null;
      chapters.push({ index: c.index, heading: c.heading === true, paragraphs: c.paragraphs.map((p) => String(p ?? "")) });
    }
    return { version: String(data.version), chapters, sizes: textSizes(chapters) };
  }

  // A place {chapter, paragraph, offset} pulled into the text; `at`: the chapter's place
  // in the list.
  function pullIn(chapters, place) {
    const whole = (v) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
    const at = Math.max(0, chapters.findIndex((c) => c.index === place.chapter));
    const chapter = chapters[at];
    if (!chapter) return { at: 0, chapter: 0, paragraph: 0, offset: 0 };
    const paragraph = Math.min(whole(place.paragraph), Math.max(0, chapter.paragraphs.length - 1));
    const length = (chapter.paragraphs[paragraph] || "").length;
    return { at, chapter: chapter.index, paragraph, offset: Math.min(whole(place.offset), length) };
  }

  function charsBefore(chapters, sizes, place) {
    const { at, paragraph, offset } = pullIn(chapters, place);
    if (!chapters[at]) return 0;
    let before = sizes.starts[at];
    for (let p = 0; p < paragraph; p++) before += chapters[at].paragraphs[p].length;
    return before + offset;
  }

  const bookFraction = (chapters, sizes, place) => (sizes.total > 0 ? charsBefore(chapters, sizes, place) / sizes.total : 0);

  const percentOf = (fraction) => Math.min(100, Math.max(0, (Number.isFinite(fraction) ? fraction : 0) * 100)).toFixed(1);

  function placeAtFraction(chapters, sizes, fraction) {
    const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
    const target = Math.min(sizes.total, Math.floor(f * sizes.total + 1e-6));
    let at = -1;
    chapters.forEach((c, n) => {
      if (c.paragraphs.length > 0 && (at < 0 || sizes.starts[n] <= target)) at = n;
    });
    if (at < 0) return { chapter: chapters.length > 0 ? chapters[0].index : 0, paragraph: 0, offset: 0 };
    const paragraphs = chapters[at].paragraphs;
    let rest = target - sizes.starts[at];
    let paragraph = 0;
    while (paragraph < paragraphs.length - 1 && rest >= paragraphs[paragraph].length) {
      rest -= paragraphs[paragraph].length;
      paragraph++;
    }
    return { chapter: chapters[at].index, paragraph, offset: Math.min(rest, paragraphs[paragraph].length) };
  }

  function partSize(n) {
    const parts = Math.max(1, Math.ceil(n / PART_PARAGRAPHS));
    return Math.max(1, Math.ceil(n / parts));
  }
  const partCount = (n) => Math.max(1, Math.ceil(n / partSize(n)));

  function searchBook(chapters, query, max = SEARCH_MAX) {
    const hits = [];
    const asTyped = String(query ?? "").trim();
    if (!asTyped) return { hits, more: false };
    const lowered = asTyped.toLowerCase();
    for (const chapter of chapters) {
      for (let p = 0; p < chapter.paragraphs.length; p++) {
        const paragraph = chapter.paragraphs[p];
        const lower = paragraph.toLowerCase();
        const folded = lower.length === paragraph.length;
        const hay = folded ? lower : paragraph;
        const needle = folded ? lowered : asTyped;
        for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
          if (hits.length >= max) return { hits, more: true };
          const end = i + needle.length;
          let from = Math.max(0, i - SNIPPET_BEFORE);
          if (from > 0 && from < i && isLow(paragraph.charCodeAt(from))) from++;
          let to = Math.min(paragraph.length, end + SNIPPET_AFTER);
          if (to < paragraph.length && to > end && isHigh(paragraph.charCodeAt(to - 1))) to--;
          hits.push({
            chapter: chapter.index,
            paragraph: p,
            offset: i,
            before: paragraph.slice(from, i),
            match: paragraph.slice(i, end),
            after: paragraph.slice(end, to),
          });
        }
      }
    }
    return { hits, more: false };
  }

  const bookmarkKey = (m) => m.chapter + ":" + m.paragraph;

  function validMark(data) {
    if (!data || typeof data !== "object") return null;
    if (!count(data.chapter, 999999) || !count(data.paragraph, 1e6)) return null;
    if (!count(data.created, Number.MAX_SAFE_INTEGER) || !count(data.updated, Number.MAX_SAFE_INTEGER)) return null;
    return { chapter: data.chapter, paragraph: data.paragraph, created: data.created, updated: data.updated };
  }

  function onePerParagraph(entries) {
    const byKey = new Map();
    for (const entry of entries) {
      const held = byKey.get(bookmarkKey(entry));
      if (!held || entry.updated > held.updated) byKey.set(bookmarkKey(entry), entry);
    }
    return [...byKey.values()];
  }

  function deviceMarks(data) {
    if (!Array.isArray(data)) return [];
    const entries = [];
    for (const item of data) {
      const mark = validMark(item);
      if (mark && typeof item.deleted === "boolean") entries.push({ ...mark, deleted: item.deleted, synced: item.synced === true });
    }
    return onePerParagraph(entries);
  }

  function serverMarks(answer) {
    const list = answer && typeof answer === "object" ? answer.bookmarks : null;
    if (!Array.isArray(list)) return null;
    const entries = [];
    for (const item of list) {
      const mark = validMark(item);
      if (!mark) return null;
      if (item.deleted !== true) entries.push(mark);
    }
    return onePerParagraph(entries);
  }

  function setMark(list, chapter, paragraph, now) {
    const old = list.find((m) => m.chapter === chapter && m.paragraph === paragraph);
    if (old && !old.deleted) return list;
    const updated = Math.max(now, old ? old.updated + 1 : 0);
    return [...list.filter((m) => m !== old), { chapter, paragraph, created: now, updated, deleted: false, synced: false }];
  }

  function removeMark(list, chapter, paragraph, now) {
    const old = list.find((m) => m.chapter === chapter && m.paragraph === paragraph);
    if (!old || old.deleted) return list;
    const gone = { ...old, updated: Math.max(now, old.updated + 1), deleted: true, synced: false };
    return list.map((m) => (m === old ? gone : m));
  }

  function marksToSend(list) {
    return list
      .filter((m) => !m.synced)
      .slice(0, MARK_BATCH)
      .map(({ chapter, paragraph, created, updated, deleted }) => ({ chapter, paragraph, created, updated, deleted }));
  }

  function mergeMarks(sent, current, server) {
    const sentAt = new Map(sent.map((m) => [bookmarkKey(m), m.updated]));
    const next = new Map(server.map((m) => [bookmarkKey(m), { ...m, deleted: false, synced: true }]));
    for (const entry of current) {
      if (entry.synced) continue;
      if (sentAt.get(bookmarkKey(entry)) === entry.updated) continue;
      next.set(bookmarkKey(entry), entry);
    }
    return [...next.values()];
  }

  function shownMarks(list, chapters) {
    const at = new Map(chapters.map((c, n) => [c.index, n]));
    const known = (m) => at.has(m.chapter) && m.paragraph < chapters[at.get(m.chapter)].paragraphs.length;
    return list
      .filter((m) => !m.deleted && known(m))
      .sort((x, y) => at.get(x.chapter) - at.get(y.chapter) || x.paragraph - y.paragraph);
  }

  // Books per request, as the laptop takes them (MAX_ORDERED_BOOKS in app.py).
  const MAX_PER_REQUEST = 900;

  // Sends `ids` in requests of at most `size` books each, one after another. A request
  // that fails with an error `keepGoing` accepts (some books still in use: the others of
  // that request went) does not stop the rest; the first such error is thrown once every
  // request was sent. Any other error stops at once.
  async function inBatches(ids, size, send, keepGoing) {
    let kept = null;
    for (let at = 0; at < ids.length; at += size) {
      try {
        await send(ids.slice(at, at + size));
      } catch (err) {
        if (!keepGoing(err)) throw err;
        kept = kept || { err };
      }
    }
    if (kept) throw kept.err;
  }

  function excerpt(paragraph, max = MARK_SAMPLE) {
    const cut = paragraph.slice(0, max);
    const last = cut.charCodeAt(cut.length - 1);
    return cut.length < paragraph.length && isHigh(last) ? cut.slice(0, -1) : cut;
  }

  return {
    lastOf,
    validPosition,
    validLocalPosition,
    moved,
    reconcile,
    PLACE_NAMES,
    NO_PLACES,
    storedPlaces,
    movedPlaces,
    readerMovedPlaces,
    earlyMoveStands,
    placesToSend,
    reconcilePlaces,
    answeredFor,
    refusedPlaces,
    allSynced,
    paragraphOf,
    SHELF_SORTS,
    SHELF_VIEWS,
    BOOK_ID_RE,
    MAX_GROUP_NAME,
    MAX_AUTHOR,
    MAX_COVER_BYTES,
    MAX_IMPORT_BYTES,
    importTitle,
    importFileName,
    validPrefs,
    validOpened,
    progressOf,
    percent,
    lastRead,
    newAudio,
    isNew,
    sortEntries,
    searchEntries,
    continueEntry,
    hash,
    COVER_COLOURS,
    coverColour,
    coverTitle,
    coverField,
    validGroups,
    validTrash,
    groupTabs,
    validTab,
    groupOf,
    inTab,
    moveInOrder,
    cleanName,
    titleChanges,
    coverVersion,
    isImage,
    productionOf,
    studioStage,
    studioGroup,
    studioBusy,
    renderNext,
    jumpTarget,
    jumpCount,
    utf16At,
    codePointAt,
    sentenceStarts,
    listenModel,
    runAt,
    markAt,
    markKey,
    piecesOf,
    markedParagraphs,
    runSpot,
    LINE_NUDGE,
    compareSpots,
    firstRunFrom,
    inRange,
    startFrom,
    bandScroll,
    FLOAT_OPEN_MS,
    followAfter,
    floatLeft,
    audioState,
    waitsByItself,
    chapterBeside,
    analysisCost,
    money,
    RATE_MIN,
    RATE_MAX,
    RATE_STEP,
    validRate,
    restoreTarget,
    rateText,
    lineBefore,
    lineAfter,
    CAST_TINTS,
    castName,
    initialOf,
    markColours,
    ACCENT_SOFT,
    chineseNumber,
    chapterLines,
    beatsOf,
    beatAt,
    stretches,
    ICONS,
    FILLED,
    SOLID,
    THEMES,
    validTheme,
    clock,
    minSec,
    SIZE_MIN,
    SIZE_MAX,
    LINE_SPACINGS,
    PARAGRAPH_SPACINGS,
    MARGINS,
    READER_THEMES,
    DEFAULT_SETTINGS,
    validSettings,
    changesLayout,
    coloursOf,
    SEARCH_MAX,
    bookText,
    pullIn,
    bookFraction,
    percentOf,
    placeAtFraction,
    partSize,
    partCount,
    searchBook,
    deviceMarks,
    serverMarks,
    setMark,
    removeMark,
    marksToSend,
    mergeMarks,
    shownMarks,
    excerpt,
    MAX_PER_REQUEST,
    inBatches,
  };
})();

// ===================================================================================
// The page
// ===================================================================================

function startPage() {
  const {
    lastOf,
    PLACE_NAMES,
    storedPlaces,
    movedPlaces,
    readerMovedPlaces,
    earlyMoveStands,
    placesToSend,
    reconcilePlaces,
    answeredFor,
    refusedPlaces,
    allSynced,
    SHELF_SORTS,
    MAX_GROUP_NAME,
    MAX_COVER_BYTES,
    MAX_IMPORT_BYTES,
    importTitle,
    importFileName,
    validPrefs,
    validOpened,
    progressOf,
    percent,
    newAudio,
    isNew,
    sortEntries,
    searchEntries,
    continueEntry,
    coverColour,
    coverTitle,
    coverField,
    validGroups,
    validTrash,
    groupTabs,
    validTab,
    inTab,
    moveInOrder,
    cleanName,
    titleChanges,
    coverVersion,
    isImage,
    studioStage,
    studioGroup,
    studioBusy,
    renderNext,
    jumpTarget,
    jumpCount,
    listenModel,
    runAt,
    markAt,
    markKey,
    piecesOf,
    markedParagraphs,
    runSpot,
    inRange,
    startFrom,
    bandScroll,
    followAfter,
    floatLeft,
    audioState,
    waitsByItself,
    chapterBeside,
    analysisCost,
    money,
    validRate,
    restoreTarget,
    rateText,
    lineBefore,
    lineAfter,
    castName,
    initialOf,
    markColours,
    ACCENT_SOFT,
    chapterLines,
    beatsOf,
    beatAt,
    stretches,
    ICONS,
    FILLED,
    SOLID,
    validTheme,
    clock,
    minSec,
    LINE_SPACINGS,
    PARAGRAPH_SPACINGS,
    MARGINS,
    validSettings,
    changesLayout,
    coloursOf,
    SEARCH_MAX,
    bookText,
    pullIn,
    bookFraction,
    percentOf,
    placeAtFraction,
    partSize,
    partCount,
    searchBook,
    deviceMarks,
    serverMarks,
    setMark,
    removeMark,
    marksToSend,
    mergeMarks,
    shownMarks,
    excerpt,
    MAX_PER_REQUEST,
    inBatches,
  } = Logic;

  // A pairing link carries the token in the fragment (#pair=...). Take it out of the
  // address bar and history before anything else runs, valid or not.
  let pairToken = null;
  if (location.hash.startsWith("#pair=")) {
    const m = /^#pair=([A-Za-z0-9_-]{32,256})$/.exec(location.hash);
    pairToken = m ? m[1] : ""; // "" = a pairing link that is not valid
    history.replaceState(null, "", "/");
  }

  const $ = (sel) => document.querySelector(sel);
  const VIEWS = ["loading", "pair", "error", "shelf", "studio", "production", "cast", "voices", "me", "models", "read"];
  // The tab each view belongs to; the reader, pairing and loading have none.
  const TAB_OF = { shelf: "shelf", studio: "studio", production: "studio", cast: "studio", voices: "studio", me: "me", models: "me", error: null };
  const TAB_ROOT = { shelf: "#/", studio: "#/studio", me: "#/me" };
  const BOOK_HASH = "([0-9a-f]{12})";
  let lang = pickLanguage();
  let rerender = () => {};
  let shown = "loading"; // the view on screen
  let viewSeq = 0; // each render gets a number; an answer for an older one is dropped
  let pollTimer = null;

  // --- language ---------------------------------------------------------------------

  function pickLanguage() {
    const saved = localStorage.getItem("lang");
    if (saved && window.I18N[saved]) return saved;
    const nav = (navigator.language || "").toLowerCase();
    if (/^zh-(tw|hk|mo|hant)/.test(nav)) return "zh-Hant";
    if (nav.startsWith("zh")) return "zh-Hans";
    return "en";
  }

  function t(key, vars = {}) {
    const table = window.I18N[lang] || window.I18N.en;
    // The app shares these strings; an arrow or a tick at their ends is an icon here.
    const text = (table[key] ?? window.I18N.en[key] ?? key).replace(/^[\u2039\u2191]\s*|\s*[\u203a\u2713]$/g, "");
    return text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : ""));
  }

  const hasKey = (key) => key in window.I18N.en;
  const fmt = (n) => Number(n).toLocaleString(lang);

  function applyStaticText() {
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll("[data-i18n-label]").forEach((el) => {
      el.setAttribute("aria-label", t(el.dataset.i18nLabel));
      if (el.matches(".round, .bare")) el.title = t(el.dataset.i18nLabel); // an icon alone
    });
    setSegs($("#lang"), lang);
  }

  // --- icons and small parts ------------------------------------------------------------

  const SVG = "http://www.w3.org/2000/svg";

  // Says nothing to a screen reader: the control around it does.
  function icon(name) {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "icon" + (FILLED.includes(name) ? " filled" : SOLID.includes(name) ? " solid" : ""));
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", ICONS[name]);
    svg.append(path);
    return svg;
  }

  // The icons of index.html stand before the words of their control.
  for (const node of document.querySelectorAll("[data-icon]")) node.prepend(icon(node.dataset.icon));
  for (const link of document.querySelectorAll("a.link")) link.append(icon("forward"));

  // A control with an icon alone: what it does is its label.
  function iconOnly(node, name, label) {
    if (node.dataset.shows !== name) {
      node.dataset.shows = name;
      node.replaceChildren(icon(name));
    }
    node.setAttribute("aria-label", label);
    node.title = label;
    return node;
  }

  const setPlay = (node, on) => iconOnly(node, on ? "pause" : "play", t(on ? "playPause" : "playPlay"));

  // A segmented control: which option is on, and where the sliding surface sits.
  function setSegs(box, value) {
    const options = [...box.querySelectorAll("button")];
    for (const b of options) b.setAttribute(b.getAttribute("role") === "tab" ? "aria-selected" : "aria-pressed", String(b.dataset.value === String(value)));
    const at = options.findIndex((b) => b.dataset.value === String(value));
    box.style.setProperty("--n", String(options.length));
    box.style.setProperty("--at", String(Math.max(0, at)));
    box.classList.toggle("none", at < 0);
  }

  // How far a slider is filled.
  function paintRange(input) {
    const [min, max] = [Number(input.min) || 0, Number(input.max) || 0];
    const share = max > min ? (Number(input.value) - min) / (max - min) : 0;
    input.style.setProperty("--fill", (share * 100).toFixed(2) + "%");
  }
  document.addEventListener("input", (ev) => ev.target.type === "range" && paintRange(ev.target));

  // Left and Right move along a row of tabs, as a screen reader's user expects.
  document.addEventListener("keydown", (ev) => {
    const tab = (ev.key === "ArrowLeft" || ev.key === "ArrowRight") && ev.target instanceof Element && ev.target.closest('[role="tab"]');
    if (!tab) return;
    const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')];
    const at = tabs.indexOf(tab) + (ev.key === "ArrowRight" ? 1 : -1);
    if (!tabs[at]) return;
    ev.preventDefault();
    const row = tab.closest('[role="tablist"]');
    tabs[at].click();
    row.querySelectorAll('[role="tab"]')[at].focus(); // the click may have drawn the row anew
  });

  // The one accent button of a card, or a quiet one.
  const setAccent = (node, on) => node.classList.toggle("quiet", !on);

  // A character's avatar: the colour comes from its id, the letter from its name.
  function paintAvatar(node, id, name) {
    node.className = "avatar " + castName(id || "narrator");
    node.textContent = initialOf(name);
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  // News that needs no answer.
  let toastTimer = null;
  function toast(text) {
    const box = $("#toast");
    box.textContent = text;
    box.classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove("on"), 4000);
  }

  // A question before something is lost or replaced: true for yes. Escape, a tap beside it
  // and leaving the page are no.
  const askBox = $("#ask-box");
  const ASK_GUARD_MS = 400;
  let askDone = null;
  let askedAt = 0;
  function answer(yes) {
    if (askBox.open) askBox.close();
    const done = askDone;
    askDone = null;
    if (done) done(yes);
  }
  function ask(text, yes, danger = false) {
    answer(false); // a question still open is not answered by the answer to this one
    askedAt = performance.now();
    $("#ask-text").textContent = text;
    $("#ask-yes").textContent = yes;
    $("#ask-yes").classList.toggle("danger", danger);
    // In the reader it has the reader's colours, as the other dialogs there.
    (document.body.classList.contains("in-reader") ? $("#view-read") : document.body).append(askBox);
    askBox.showModal();
    $("#ask-no").focus();
    return new Promise((done) => (askDone = done));
  }
  // On a phone "yes" can come up under the finger that just asked: the second tap of a double
  // tap is not an answer.
  $("#ask-yes").addEventListener("click", () => performance.now() - askedAt > ASK_GUARD_MS && answer(true));
  $("#ask-no").addEventListener("click", () => answer(false));
  askBox.addEventListener("close", () => !askBox.open && answer(false)); // Escape
  askBox.addEventListener("click", (ev) => {
    const edge = askBox.getBoundingClientRect();
    const inside = ev.clientX >= edge.left && ev.clientX < edge.right && ev.clientY >= edge.top && ev.clientY < edge.bottom;
    if (ev.target === askBox && !inside) answer(false);
  });

  // --- light and dark -------------------------------------------------------------------

  // Auto, light or dark, kept in this browser. i18n.js puts it on the page before the first
  // paint. The reader's page has colours of its own.
  const systemDark = matchMedia("(prefers-color-scheme: dark)");

  function showTheme() {
    const theme = validTheme(localStorage.getItem("theme"));
    if (theme === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    setSegs($("#theme"), theme);
    showBarColour();
  }

  // The browser's own bar takes the page's colour.
  function showBarColour() {
    const page = document.body.classList.contains("in-reader") ? $("#view-read") : document.documentElement;
    $('meta[name="theme-color"]').content = getComputedStyle(page).getPropertyValue("--background").trim();
  }
  systemDark.addEventListener("change", showBarColour);

  $("#theme").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-value]");
    if (!b) return;
    keep("theme", b.dataset.value);
    showTheme();
  });

  const smooth = () => (matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");

  // --- storage ----------------------------------------------------------------------

  // localStorage full or turned off: the value is not kept, and nothing throws.
  function keep(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  function readJSON(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || "null");
    } catch {
      return null;
    }
  }

  // --- server -----------------------------------------------------------------------

  class HttpError extends Error {
    constructor(status, code) {
      super(code || String(status));
      this.status = status;
      this.code = code;
    }
  }

  // Every write carries the same-origin client header the server asks for. keepalive:
  // the request outlives the page (a place sent as the page is hidden).
  async function api(path, { method = "GET", body, headers = {}, keepalive = false } = {}) {
    const init = { method, headers: { ...headers }, credentials: "same-origin", cache: "no-store", keepalive };
    if (method !== "GET") init.headers["X-Audiobook-Client"] = "1";
    if (body !== undefined) {
      if (body instanceof Blob) {
        init.body = body;
      } else {
        init.body = JSON.stringify(body);
        init.headers["Content-Type"] = "application/json";
      }
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch {
      throw new HttpError(0, "network");
    }
    if (res.status === 204) return null;
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) throw new HttpError(res.status, data && data.error);
    return data;
  }

  const bookPath = (id) => "/api/books/" + encodeURIComponent(id);

  function errorText(err) {
    if (err.code === "network") return t("err.network");
    if (err.code && hasKey("err." + err.code)) return t("err." + err.code);
    if (err.status === 404) return t("err.notfound");
    return t("err.generic", { status: err.status });
  }

  const wait = (ms) => new Promise((done) => setTimeout(done, ms));

  // --- views and tabs ---------------------------------------------------------------

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  // back: [href, i18n key] for the header's back link, or null on a tab's first view.
  // sub: a line under the heading.
  function show(name, heading = null, back = null, sub = "") {
    // First, while its text is still on screen: the reader measures where the user is.
    if (name !== "read") leaveReader();
    VIEWS.forEach((v) => {
      $("#view-" + v).hidden = v !== name;
    });
    if (shown !== name) window.scrollTo(0, 0); // another view starts at its top
    shown = name;
    $("#heading").textContent = heading ?? t("appTitle");
    const link = $("#back");
    link.hidden = !back;
    if (back) {
      link.href = back[0];
      link.setAttribute("aria-label", t(back[1]));
      link.title = t(back[1]);
    }
    $("#subheading").textContent = sub;
    $("#subheading").hidden = !sub;
    $("#bar-shelf").hidden = name !== "shelf";
    document.title = [heading ?? t("appTitle"), sub].filter(Boolean).join(" \u00b7 ");
    document.body.classList.toggle("in-reader", name === "read");
    document.body.classList.toggle("no-tabs", !(name in TAB_OF));
    const tab = TAB_OF[name];
    for (const button of document.querySelectorAll("#tabs [data-tab]")) {
      if (button.dataset.tab === tab) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    if (name !== "studio" && name !== "production" && name !== "voices") stopPolling();
    if (name !== "voices") stopVoiceAudio();
    if (name !== "production") stopPreview();
    if (name !== "models" && modelCard) modelCard.reset(); // no key stays in a hidden field
    showBarColour();
    showMini();
  }

  function fail(err) {
    if (err.status === 401) {
      showPair();
      return;
    }
    $("#error-msg").textContent = errorText(err);
    show("error", t("appTitle"));
  }

  $("#error-retry").addEventListener("click", () => route());

  // Each tab keeps where it was: tapping it goes back there; tapping the tab already
  // shown goes to its first view.
  const tabAt = { shelf: TAB_ROOT.shelf, studio: TAB_ROOT.studio, me: TAB_ROOT.me };

  function tabOfHash(hash) {
    if (hash.startsWith("#/studio")) return "studio";
    if (hash.startsWith("#/me")) return "me";
    if (hash.startsWith("#/read/")) return null;
    return "shelf";
  }

  function go(hash) {
    if (location.hash === hash || (hash === "#/" && !location.hash)) route();
    else location.hash = hash;
  }

  for (const button of document.querySelectorAll("#tabs [data-tab]")) {
    button.addEventListener("click", () => {
      const tab = button.dataset.tab;
      go(TAB_OF[shown] === tab ? TAB_ROOT[tab] : tabAt[tab]);
    });
  }

  // --- pairing ----------------------------------------------------------------------

  function showPair(message = "") {
    rerender = () => showPair(message);
    $("#pair-msg").textContent = message;
    show("pair", t("appTitle"));
  }

  // Returns "" when paired, else what to say.
  async function pairWith(token) {
    try {
      await api("/api/pair", { method: "POST", body: { token } });
      return "";
    } catch (err) {
      return err.status === 401 ? t("pairWrong") : err.status === 429 ? t("pairWait") : t("pairFailed");
    }
  }

  async function pair(token) {
    const problem = await pairWith(token);
    if (problem) showPair(problem);
    return !problem;
  }

  $("#pair-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const input = $("#pair-token");
    const token = input.value.trim();
    input.value = "";
    if (token && (await pair(token))) route();
  });

  // --- the render queue -------------------------------------------------------------

  let queue = null;

  function renderQueue() {
    document.querySelectorAll("[data-queue]").forEach((box) => {
      box.hidden = !queue;
      if (!queue) return;
      const jobs = t("queueJobs", { queued: queue.jobs.queued, running: queue.jobs.running });
      box.querySelector(".queue-state").textContent = (queue.paused ? t("queuePaused") : t("queueRunning")) + jobs;
      box.classList.toggle("paused", queue.paused);
      box.querySelector(".queue-toggle").replaceChildren(icon(queue.paused ? "play" : "pause"), el("span", "", queue.paused ? t("resume") : t("pause")));
    });
  }

  async function loadQueue() {
    queue = await api("/api/queue");
    renderQueue();
  }

  document.querySelectorAll(".queue-toggle").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!queue) return;
      button.disabled = true;
      try {
        queue = await api("/api/queue", { method: "POST", body: { paused: !queue.paused } });
        renderQueue();
      } catch (err) {
        fail(err);
      } finally {
        button.disabled = false;
      }
    });
  });

  // --- the two places of each book ----------------------------------------------------

  // Where the user reads and where the user listens, kept in localStorage under
  // "bookplaces:<id>" (a page that kept one place had it under "bookpos:<id>"), and
  // exchanged with the laptop's /places, which keeps the newest write of each.
  const placeCache = new Map();
  const placeRuns = new Map(); // book id -> the exchange under way
  const placeTimers = new Map();
  const SEND_AFTER_MS = 2000; // the laptop hears of a move this long after the last one
  const EARLY_MAX_MS = 15000; // a reader opened before the laptop answered waits this long for it

  function getPlaces(id) {
    if (!placeCache.has(id)) placeCache.set(id, storedPlaces(readJSON("bookplaces:" + id), readJSON("bookpos:" + id)));
    return placeCache.get(id);
  }

  function putPlaces(id, places) {
    placeCache.set(id, places);
    keep("bookplaces:" + id, JSON.stringify(places));
  }

  // The user is at this place now: `which` is "reading", "listening" or "both".
  function setPlace(id, which, place) {
    putPlaces(id, movedPlaces(getPlaces(id), which, place, Date.now()));
  }

  // One request: the places the laptop has not seen (of `only`), else a plain GET.
  // Returns the places held when it went out.
  async function exchangePlaces(id, only, keepalive) {
    const sent = getPlaces(id);
    const body = placesToSend(sent, only);
    const path = bookPath(id) + "/places";
    let answer;
    try {
      answer = body ? await api(path, { method: "POST", body, keepalive }) : await api(path);
    } catch (err) {
      // Refused (the book was split anew and has no such chapter): stop sending them.
      // The laptop refuses a whole request for one bad place, so each goes alone first.
      if (body && (err.status === 400 || err.status === 422)) {
        const names = PLACE_NAMES.filter((name) => name in body);
        if (names.length > 1) {
          for (const name of names) await exchangePlaces(id, [name], keepalive);
          return sent;
        }
        const current = getPlaces(id);
        const next = refusedPlaces(sent, current, names);
        if (next !== current) putPlaces(id, next);
        return sent;
      }
      throw err;
    }
    const current = getPlaces(id);
    const next = reconcilePlaces(sent, current, answer, only);
    if (next !== current) putPlaces(id, next);
    // A reader opened early hears of the laptop's reading place now, not when the whole
    // run ends: a later move must not be stamped after a laptop place it never showed.
    if (only.includes("reading") && answeredFor(sent, current, "reading") && reader && reader.id === id && reader.early)
      readingHeard(reader, true);
    return sent;
  }

  // Exchanges until no move made during a request is left unsent. One at a time per
  // book. Rejects when the laptop cannot be reached; what is unsent stays for next time.
  function syncPlaces(id, keepalive = false) {
    let run = placeRuns.get(id);
    if (!run) {
      run = (async () => {
        for (let round = 0; round < 5; round++) {
          const sent = await exchangePlaces(id, PLACE_NAMES, keepalive);
          const after = getPlaces(id);
          if (allSynced(after) || after === sent) return;
        }
      })().finally(() => placeRuns.delete(id));
      placeRuns.set(id, run);
    }
    return run;
  }

  // The laptop hears of a move a moment after the last one.
  function syncSoon(id) {
    clearTimeout(placeTimers.get(id));
    placeTimers.set(
      id,
      setTimeout(() => {
        placeTimers.delete(id);
        syncPlaces(id).catch(() => {});
      }, SEND_AFTER_MS),
    );
  }

  // The laptop's reading place is known to reader `r` (an exchange answered for it while
  // `r` was early, or the run under way when it opened ended; `ok` false: it failed).
  // Once per opening: early moves end, and a newer reading place the laptop gave goes on
  // screen, unless the user has moved since. A move made early has lost to it: a small one
  // stays lost and the reader goes there; one out of the paragraph the reader opened at is
  // stored again, now with the present time, so it stands.
  function readingHeard(r, ok) {
    if (r !== reader || r.heard) return;
    r.heard = true;
    r.early = false;
    if (!ok || (r.moved && !r.earlyMoved) || following()) return;
    const p = getPlaces(r.id).reading;
    const here = r.place;
    if (!p || (p.chapter === here.chapter && p.paragraph === here.paragraph && p.offset === here.offset)) return;
    if (r.earlyMoved && r.start.every((s) => earlyMoveStands(s, here))) {
      setPlace(r.id, "reading", { ...here, seconds: null });
      syncSoon(r.id);
      return;
    }
    openAt(p);
  }

  // When each book was last opened in this browser, for the shelf.
  function markOpened(id) {
    const opened = validOpened(readJSON("shelf:opened"));
    opened[id] = Date.now();
    keep("shelf:opened", JSON.stringify(opened));
  }

  // Each book's chapter sizes, [[index, chars], ...], kept for the shelf's progress.
  function rememberChapters(book) {
    if (!book || !Array.isArray(book.chapters)) return;
    keep("chapters:" + book.id, JSON.stringify(book.chapters.map((c) => [c.index, c.chars])));
  }

  function chapterSizes(id) {
    const data = readJSON("chapters:" + id);
    if (!Array.isArray(data)) return null;
    const out = [];
    for (const item of data) {
      if (!Array.isArray(item) || !Number.isInteger(item[0]) || !Number.isInteger(item[1])) return null;
      out.push({ index: item[0], chars: item[1] });
    }
    return out;
  }

  // --- bookmarks ----------------------------------------------------------------------

  // The device's copy is in localStorage under "bookmarks:<id>", exchanged with the
  // laptop when the reader opens, a moment after a change, and when it is left.
  const MARK_ROUNDS = 25;
  const markRuns = new Set();
  const markAgain = new Set();
  let markTimer = null;

  function readMarks(id) {
    return deviceMarks(readJSON("bookmarks:" + id) || []);
  }

  function writeMarks(id, list) {
    return keep("bookmarks:" + id, JSON.stringify(list));
  }

  async function exchangeMarks(id, keepalive) {
    const path = bookPath(id) + "/bookmarks";
    for (let round = 0; round < MARK_ROUNDS; round++) {
      const sent = marksToSend(readMarks(id));
      let answer;
      try {
        answer = sent.length > 0 ? await api(path, { method: "POST", body: { bookmarks: sent }, keepalive }) : await api(path);
      } catch {
        return;
      }
      const server = serverMarks(answer);
      if (!server) return;
      const next = mergeMarks(sent, readMarks(id), server);
      if (!writeMarks(id, next)) return;
      if (reader && reader.id === id) showMarks();
      if (marksToSend(next).length === 0) return;
    }
  }

  function syncMarks(id, keepalive = false) {
    if (markRuns.has(id)) {
      markAgain.add(id);
      return;
    }
    markRuns.add(id);
    const over = () => {
      markRuns.delete(id);
      if (markAgain.delete(id)) syncMarks(id);
    };
    exchangeMarks(id, keepalive).then(over, over);
  }

  // --- small helpers for building the page -------------------------------------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function button(text, onClick, className = "") {
    const b = el("button", className, text);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  function option(value, text) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = text;
    return o;
  }

  function chapterName(ch) {
    return ch.kind === "preamble" ? t("preamble") : ch.kind === "whole" ? t("wholeBook") : ch.title;
  }

  function byteSize(n) {
    const units = ["B", "KB", "MB", "GB"];
    let v = n;
    let u = 0;
    while (v >= 1024 && u < units.length - 1) {
      v /= 1024;
      u++;
    }
    return (u === 0 ? String(v) : v.toFixed(v >= 10 ? 0 : 1)) + " " + units[u];
  }

  const estimateText = ({ peak, offpeak, currency }) =>
    offpeak === null
      ? t("attribEstimateFlat", { cost: money(currency, peak) })
      : t("attribEstimate", { peak: money(currency, peak), offpeak: money(currency, offpeak) });
  const hhmm = (iso) => new Date(iso).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });

  // A book's stage as a phrase.
  const stageText = (stage) =>
    stage.total !== undefined ? t("studio." + stage.key, { done: fmt(stage.done), total: fmt(stage.total) }) : t("studio." + stage.key);

  // --- the shelf ------------------------------------------------------------------------

  // The start screen: the continue card, search, five orders, a list or a grid of covers,
  // groups as tabs, and a menu per book (its "more" button, a long press, or a right click)
  // with the shelf's actions. The arrangement (title, author, group, pin, manual order,
  // cover) is kept on the laptop, so the phone app shows the same shelf.
  let shelf = null; // {books, groups} as the laptop listed them
  let shelfQuery = "";
  const placesAsked = new Set(); // books whose places were asked of the laptop this visit
  const bookDetails = new Map(); // book id -> its details, for the continue card
  const summaries = new Map(); // book id -> its entry in the book list, which knows its cover
  const LONG_PRESS_MS = 550;

  const shelfPrefs = () => validPrefs(readJSON("shelf:prefs"));
  const setPrefs = (change) => keep("shelf:prefs", JSON.stringify({ ...shelfPrefs(), ...change }));

  function shelfEntries() {
    const opened = validOpened(readJSON("shelf:opened"));
    return shelf.books.map((summary) => {
      const { reading, listening } = getPlaces(summary.id);
      const place = reading || listening;
      const updated = Math.max(reading ? reading.updated : 0, listening ? listening.updated : 0);
      return {
        summary,
        chapters: chapterSizes(summary.id),
        position: place ? { chapter: place.chapter, updated } : null,
        opened: opened[summary.id] ?? null,
      };
    });
  }

  async function loadShelf() {
    const data = await api("/api/books");
    shelf = {
      books: Array.isArray(data && data.books) ? data.books.filter((b) => b && Logic.BOOK_ID_RE.test(b.id)) : [],
      groups: validGroups(data && data.groups),
    };
    shelf.books.forEach((b) => summaries.set(b.id, b));
  }

  async function showShelf() {
    const seq = ++viewSeq;
    await loadShelf();
    if (seq !== viewSeq) return;
    rerender = renderShelf;
    show("shelf", t("tabShelf"));
    renderShelf();
    askPlaces();
  }

  // The laptop holds each book's places as any client left them (the phone, too): asked
  // for once per visit, a few at a time, then the shelf is drawn again.
  async function askPlaces() {
    const ids = shelf.books.map((b) => b.id).filter((id) => !placesAsked.has(id));
    ids.forEach((id) => placesAsked.add(id));
    if (ids.length === 0) return;
    const next = async () => {
      while (ids.length > 0) await syncPlaces(ids.shift()).catch(() => {});
    };
    await Promise.all([next(), next(), next()]);
    if (shown === "shelf") renderShelf();
  }

  // Refreshes after a change: the list again, drawn in place.
  async function refreshShelf(message = "") {
    try {
      await loadShelf();
    } catch (err) {
      if (err.status === 401) return fail(err);
      $("#shelf-msg").textContent = errorText(err);
      return;
    }
    if (shown === "shelf") renderShelf();
    $("#shelf-msg").textContent = "";
    if (message) toast(message);
  }

  // Decoration: the title is written beside every cover. small: a cover in a row.
  function coverOf(summary, small = false) {
    const box = el("div", "cover");
    box.setAttribute("aria-hidden", "true");
    const made = () => {
      const set = coverTitle(summary.title);
      const words = el("span", "cover-title " + set.way, set.way === "across" ? set.text : null);
      if (set.way === "down") words.append(...set.columns.map((column) => el("span", "", column)));
      words.style.setProperty("--type", String(set.size));
      box.replaceChildren(words);
      const field = coverField(set, small ? 68 : 110);
      if (field > 0) {
        const lines = el("span", "cover-field");
        lines.style.setProperty("--field", (field * 100).toFixed(1) + "%");
        lines.style.setProperty("--step", small ? "5px" : "7px");
        box.append(lines);
      }
      box.style.background = coverColour(summary.title);
    };
    const version = coverVersion(summary);
    if (version) {
      const img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.src = bookPath(summary.id) + "/cover?v=" + version;
      img.addEventListener("error", made, { once: true });
      box.append(img);
    } else made();
    return box;
  }

  // What is under way, and how much can be heard: [text, whether there is something to hear].
  function audioTags({ summary }) {
    const production = summary.production;
    if (!production) return [];
    const tags = [];
    if (production.audio > 0) tags.push([t("shelfAudio", { done: fmt(production.audio), total: fmt(summary.chapter_count) }), true]);
    const stage = studioStage(production, summary.chapter_count);
    if (stage.key === "approval" || stage.key === "rendering" || stage.key === "analysing") tags.push([stageText(stage), false]);
    return tags;
  }

  // Its size, and how far into it the reader is; under a cover only the last.
  function entryMeta(e, grid) {
    const p = progressOf(e);
    const size = grid ? [] : [t("chapterCount", { n: fmt(e.summary.chapter_count) }), e.summary.chars ? t("charCount", { n: fmt(e.summary.chars) }) : ""];
    return [...size, p === null ? "" : percent(p)].filter(Boolean).join(" \u00b7 ");
  }

  function shelfItem(e, grid) {
    const { summary } = e;
    const li = el("li", "shelf-book");
    li.dataset.id = summary.id;
    const link = el("a", "shelf-open");
    link.href = "#/read/" + summary.id;
    const text = el("div", "shelf-text");
    const title = el("strong", "", summary.title);
    text.append(title);
    if (summary.author) text.append(el("span", "author", summary.author));
    const meta = entryMeta(e, grid);
    if (meta) text.append(el("span", "meta", meta));
    const badges = el("span", "badges");
    for (const [text, heard] of audioTags(e)) badges.append(el("span", heard ? "badge new" : "badge", text));
    if (isNew(e)) badges.append(el("span", "badge", t("shelfNew")));
    else if (newAudio(e)) badges.append(el("span", "badge new", t("shelfNewAudio")));
    if (summary.pinned) badges.append(el("span", "badge", t("shelfPinned")));
    if (badges.childElementCount > 0) text.append(badges);
    link.append(coverOf(summary, !grid), text);
    const more = iconOnly(button("", () => openBookMenu(summary.id), "bare more"), "more", t("shelfActions") + ": " + summary.title);
    li.append(link, more);
    // A long press (or a right click) opens the book's menu instead of the book.
    let timer = null;
    let pressed = false;
    link.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      pressed = false;
      clearTimeout(timer);
      timer = setTimeout(() => {
        pressed = true;
        openBookMenu(summary.id);
      }, LONG_PRESS_MS);
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave", "pointermove"]) {
      link.addEventListener(type, (ev) => {
        if (type === "pointermove" && Math.abs(ev.movementX) + Math.abs(ev.movementY) < 3) return;
        clearTimeout(timer);
      });
    }
    link.addEventListener("click", (ev) => {
      if (pressed) {
        ev.preventDefault();
        pressed = false;
      }
    });
    link.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      clearTimeout(timer);
      openBookMenu(summary.id);
    });
    return li;
  }

  function renderShelf() {
    if (!shelf) return;
    const { books, groups } = shelf;
    const prefs = shelfPrefs();
    const all = shelfEntries();
    renderContinue(continueEntry(all));
    const sortBox = $("#shelf-sort");
    if (sortBox.dataset.lang !== lang) {
      sortBox.dataset.lang = lang;
      sortBox.replaceChildren(...SHELF_SORTS.map((s) => option(s, t("sort." + s))));
    }
    sortBox.value = prefs.sort;
    const grid = prefs.view !== "list";
    iconOnly($("#shelf-view"), grid ? "list" : "covers", grid ? t("shelfList") : t("shelfGrid"));
    $("#shelf-search").placeholder = t("shelfSearch");
    $("#group-name").placeholder = t("shelfGroupName");
    // The group tabs: All, each group, Ungrouped; none while there are no groups.
    const tab = validTab(localStorage.getItem("shelf:tab") || "all", groups);
    const tabs = $("#shelf-tabs");
    tabs.hidden = groups.length === 0;
    const tabName = (id) => (id === "all" ? t("shelfAll") : id === "none" ? t("shelfUngrouped") : groups.find((g) => g.id === id).name);
    tabs.replaceChildren(
      ...groupTabs(groups).map((id) => {
        const b = button(tabName(id), () => {
          keep("shelf:tab", id);
          renderShelf();
        });
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(id === tab));
        return b;
      }),
    );
    const shownEntries = sortEntries(searchEntries(inTab(all, tab, groups), shelfQuery), prefs.sort, lang);
    const list = $("#shelf-books");
    list.className = "shelf view-" + prefs.view;
    list.replaceChildren(...shownEntries.map((e) => shelfItem(e, grid)));
    $("#shelf-heading").textContent = tabName(tab);
    $("#shelf-count").textContent = fmt(shownEntries.length);
    const empty = $("#shelf-empty");
    empty.hidden = shownEntries.length > 0;
    empty.textContent = books.length === 0 ? t("noBooks") : t("shelfNoMatch");
  }

  // The continue card: the book read or listened to last, with its chapter (from the
  // book's details, asked for once per visit) and progress.
  function renderContinue(e) {
    const card = $("#continue");
    card.hidden = !e;
    if (!e) return;
    const { summary } = e;
    $("#continue-cover").replaceWith(Object.assign(coverOf(summary), { id: "continue-cover" }));
    $("#continue-title").textContent = summary.title;
    $("#continue-read").href = "#/read/" + summary.id;
    $("#continue-listen").onclick = () => {
      pendingListen = summary.id;
      go("#/read/" + summary.id);
    };
    const heard = Boolean(summary.production && summary.production.audio > 0);
    $("#continue-listen").hidden = !heard;
    setAccent($("#continue-read"), !heard); // listening first, where there is something to hear
    const details = bookDetails.get(summary.id);
    const parts = [];
    if (details && e.position) {
      const ch = details.chapters.find((c) => c.index === e.position.chapter);
      if (ch) parts.push(chapterName(ch));
    }
    $("#continue-meta").textContent = parts.join(" \u00b7 ");
    const p = progressOf(e);
    $("#continue-progress").hidden = p === null;
    $("#continue-bar").value = p ?? 0;
    $("#continue-percent").textContent = p === null ? "" : percent(p);
    if (!details) {
      api(bookPath(summary.id)).then(
        (book) => {
          bookDetails.set(summary.id, book);
          rememberChapters(book);
          if (shown === "shelf") renderShelf();
        },
        () => {},
      );
    }
  }

  $("#shelf-sort").addEventListener("change", (ev) => {
    setPrefs({ sort: ev.target.value });
    renderShelf();
  });
  $("#shelf-view").addEventListener("click", () => {
    setPrefs({ view: shelfPrefs().view === "list" ? "grid" : "list" });
    renderShelf();
  });
  // On a phone the field opens from its button; closing it ends the search.
  $("#search-open").addEventListener("click", () => {
    const open = $("#search-box").classList.toggle("open");
    $("#search-open").setAttribute("aria-expanded", String(open));
    if (open) return $("#shelf-search").focus();
    if (!shelfQuery) return;
    shelfQuery = $("#shelf-search").value = "";
    renderShelf();
  });
  $("#shelf-search").addEventListener("input", (ev) => {
    if (ev.isComposing) return; // not while an input method is putting a word together
    shelfQuery = ev.target.value;
    $("#search-box").classList.add("open"); // in case the window gets narrow
    $("#search-open").setAttribute("aria-expanded", "true");
    renderShelf();
  });
  $("#shelf-search").addEventListener("compositionend", (ev) => {
    shelfQuery = ev.target.value;
    renderShelf();
  });

  // Import: a book file goes to the laptop, and the new book opens in the reader.
  $("#upload-input").addEventListener("change", async (ev) => {
    const input = ev.target;
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    // The button stays at the top while the shelf scrolls: what it says is brought into view.
    const say = (text) => {
      $("#shelf-msg").textContent = text;
      if (text) $("#shelf-msg").scrollIntoView({ block: "nearest" });
    };
    if (file.size > MAX_IMPORT_BYTES) {
      say(t("err.too_large"));
      return;
    }
    const label = input.closest("label");
    label.classList.add("busy");
    input.disabled = true;
    say(t("uploading"));
    try {
      const { id } = await api("/api/books", {
        method: "POST",
        body: file,
        headers: {
          "X-Book-Title": encodeURIComponent(importTitle(file.name)),
          "X-Book-File": importFileName(file.name),
          "Content-Type": "application/octet-stream",
        },
      });
      say("");
      go("#/read/" + id);
    } catch (err) {
      if (err.status === 401) return fail(err);
      say(errorText(err));
    } finally {
      label.classList.remove("busy");
      input.disabled = false;
    }
  });

  // --- a book's menu --------------------------------------------------------------------

  const menuBox = $("#book-menu");
  let menuId = null;

  const menuSummary = () => (shelf && shelf.books.find((b) => b.id === menuId)) || null;

  // Moving in the manual order needs every book in view: no search, the manual order.
  function manualMove(id, delta) {
    if (shelfPrefs().sort !== "manual" || shelfQuery.trim()) return null;
    const all = shelfEntries();
    const tab = validTab(localStorage.getItem("shelf:tab") || "all", shelf.groups);
    const shownEntries = sortEntries(inTab(all, tab, shelf.groups), "manual", lang);
    return moveInOrder(shownEntries, sortEntries(all, "manual", lang), id, delta);
  }

  function openBookMenu(id) {
    menuId = id;
    const summary = menuSummary();
    if (!summary) return;
    $("#menu-title").textContent = summary.title;
    const act = (name) => menuBox.querySelector('[data-act="' + name + '"]');
    const started = summary.production && (summary.production.analysed > 0 || summary.production.audio > 0);
    act("studio").lastElementChild.textContent = started ? t("menuStudio") : t("menuMake");
    act("pin").lastElementChild.textContent = summary.pinned ? t("shelfUnpin") : t("shelfPin");
    const groupBox = $("#menu-group");
    groupBox.replaceChildren(option("", t("shelfUngrouped")), ...shelf.groups.map((g) => option(g.id, g.name)));
    groupBox.value = shelf.groups.some((g) => g.id === summary.group) ? summary.group : "";
    groupBox.closest("label").hidden = shelf.groups.length === 0;
    act("uncover").hidden = !coverVersion(summary);
    const manual = shelfPrefs().sort === "manual" && !shelfQuery.trim();
    act("up").hidden = act("down").hidden = !manual;
    act("up").disabled = !manualMove(id, -1);
    act("down").disabled = !manualMove(id, 1);
    $("#menu-msg").textContent = "";
    for (const b of menuBox.querySelectorAll("button, select, input")) if (!b.matches("[data-act=up], [data-act=down]")) b.disabled = false;
    if (!menuBox.open) menuBox.showModal();
  }

  // A change from the menu: busy while it is under way, then the shelf is drawn again.
  async function menuChange(work, close = true) {
    const controls = [...menuBox.querySelectorAll("button, select, input")];
    controls.forEach((c) => (c.disabled = true));
    try {
      await work();
    } catch (err) {
      if (err.status === 401) {
        menuBox.close();
        return fail(err);
      }
      $("#menu-msg").textContent = errorText(err);
      controls.forEach((c) => (c.disabled = false));
      return;
    }
    if (close) menuBox.close();
    await refreshShelf();
    if (!close && menuBox.open) openBookMenu(menuId);
  }

  const shelfPost = (id, changes) => api(bookPath(id) + "/shelf", { method: "POST", body: changes });

  menuBox.addEventListener("click", async (ev) => {
    const b = ev.target.closest("button[data-act]");
    const summary = menuSummary();
    if (!b || !summary) return;
    const id = summary.id;
    switch (b.dataset.act) {
      case "read":
        menuBox.close();
        go("#/read/" + id);
        break;
      case "studio":
        menuBox.close();
        go("#/studio/" + id);
        break;
      case "pin":
        await menuChange(() => shelfPost(id, { pinned: !summary.pinned }));
        break;
      case "names":
        menuBox.close();
        openNames(summary);
        break;
      case "uncover":
        await menuChange(() => api(bookPath(id) + "/cover/remove", { method: "POST" }));
        break;
      case "up":
      case "down": {
        const ids = manualMove(id, b.dataset.act === "up" ? -1 : 1);
        if (ids) await menuChange(() => api("/api/shelf/order", { method: "POST", body: { books: ids.slice(0, 900) } }), false);
        break;
      }
      case "delete": {
        // The laptop stops the book's jobs, waits for its workers to leave the book,
        // and moves it to the trash (Me › Trash restores it).
        if (!(await ask(t("webDeleteConfirm", { title: summary.title }), t("shelfDelete"), true))) return;
        const controls = [...menuBox.querySelectorAll("button, select, input")];
        controls.forEach((c) => (c.disabled = true));
        $("#menu-msg").textContent = t("shelfDeleting");
        try {
          await api(bookPath(id) + "/delete", { method: "POST" });
        } catch (err) {
          if (err.status === 401) {
            menuBox.close();
            return fail(err);
          }
          $("#menu-msg").textContent = t("shelfDeleteFailed", { n: 1, error: errorText(err) });
          controls.forEach((c) => (c.disabled = false));
          return;
        }
        if (L && L.id === id) listenStop();
        menuBox.close();
        await refreshShelf(t("shelfDeleted", { n: 1 }));
        break;
      }
    }
  });

  $("#menu-group").addEventListener("change", async (ev) => {
    const summary = menuSummary();
    if (summary) await menuChange(() => shelfPost(summary.id, { group: ev.target.value || null }));
  });

  // A cover: a PNG, JPEG or WebP picture up to 2 MB, checked here before it goes.
  $("#menu-cover").addEventListener("change", async (ev) => {
    const input = ev.target;
    const file = input.files && input.files[0];
    input.value = "";
    const summary = menuSummary();
    if (!file || !summary) return;
    if (file.size > MAX_COVER_BYTES) {
      $("#menu-msg").textContent = t("shelfCoverTooLarge");
      return;
    }
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    if (!isImage(head)) {
      $("#menu-msg").textContent = t("shelfCoverKind");
      return;
    }
    await menuChange(() =>
      api(bookPath(summary.id) + "/cover", { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } }),
    );
  });

  // --- title and author -----------------------------------------------------------------

  const namesBox = $("#names-box");
  let namesFor = null;

  function openNames(summary) {
    namesFor = summary;
    $("#names-title").value = summary.title;
    $("#names-author").value = summary.author || "";
    $("#names-msg").textContent = "";
    namesBox.showModal();
  }

  $("#names-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!namesFor) return;
    const changes = titleChanges(namesFor, { title: $("#names-title").value, author: $("#names-author").value });
    if (Object.keys(changes).length === 0) {
      namesBox.close();
      return;
    }
    try {
      await shelfPost(namesFor.id, changes);
    } catch (err) {
      if (err.status === 401) {
        namesBox.close();
        return fail(err);
      }
      $("#names-msg").textContent = errorText(err);
      return;
    }
    namesBox.close();
    await refreshShelf();
  });

  // --- groups -----------------------------------------------------------------------------

  const groupsBox = $("#groups-box");

  function renderGroups() {
    const groups = shelf ? shelf.groups : [];
    $("#groups-none").hidden = groups.length > 0;
    $("#groups-list").replaceChildren(
      ...groups.map((g) => {
        const li = el("li", "group-row");
        const name = el("input");
        name.value = g.name;
        name.maxLength = MAX_GROUP_NAME;
        name.setAttribute("aria-label", t("shelfGroupName"));
        const save = button(t("shelfRename"), () => {
          const text = cleanName(name.value, MAX_GROUP_NAME);
          if (text && text !== g.name) groupChange(() => api("/api/shelf/groups/" + g.id, { method: "POST", body: { name: text } }));
        }, "quiet small-key");
        const drop = button("", async () => {
          if (await ask(t("shelfGroupDeleteConfirm", { name: g.name }), t("shelfGroupDelete"), true))
            groupChange(() => api("/api/shelf/groups/" + g.id + "/delete", { method: "POST" }));
        }, "bare danger");
        iconOnly(drop, "trash", t("shelfGroupDelete") + ": " + g.name);
        li.append(name, save, drop);
        return li;
      }),
    );
  }

  async function groupChange(work) {
    $("#groups-msg").textContent = "";
    try {
      const answer = await work();
      if (shelf && answer) shelf.groups = validGroups(answer.groups);
    } catch (err) {
      if (err.status === 401) {
        groupsBox.close();
        return fail(err);
      }
      $("#groups-msg").textContent = errorText(err);
    }
    renderGroups();
    await refreshShelf();
  }

  $("#shelf-groups").addEventListener("click", () => {
    renderGroups();
    $("#groups-msg").textContent = "";
    groupsBox.showModal();
  });

  $("#group-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const input = $("#group-name");
    const name = cleanName(input.value, MAX_GROUP_NAME);
    input.value = "";
    if (name) groupChange(() => api("/api/shelf/groups", { method: "POST", body: { name } }));
  });

  // Sheets outside the reader close by their Close button or a tap beside them.
  for (const box of [menuBox, namesBox, groupsBox]) closeOnTapOutside(box);

  function closeOnTapOutside(box) {
    box.addEventListener("click", (ev) => {
      const edge = box.getBoundingClientRect();
      const inside = ev.clientX >= edge.left && ev.clientX < edge.right && ev.clientY >= edge.top && ev.clientY < edge.bottom;
      if ((ev.target === box && !inside) || ev.target.closest("[data-close]")) box.close();
    });
  }

  // --- Studio -----------------------------------------------------------------------------

  // Making audiobooks: the queue and its pause, then the books by where they stand. The
  // book list carries each book's production summary, so one request covers all,
  // repeated while the laptop works.
  const STUDIO_GROUPS = [
    ["active", "studioActive"],
    ["done", "studioDone"],
    ["idle", "studioIdle"],
  ];

  async function showStudio() {
    stopPolling();
    const seq = ++viewSeq;
    const [data] = await Promise.all([api("/api/books"), loadQueue()]);
    if (seq !== viewSeq || location.hash !== "#/studio") return;
    rerender = showStudio;
    const books = Array.isArray(data && data.books) ? data.books : [];
    books.forEach((b) => summaries.set(b.id, b));
    const placed = books.map((summary) => {
      const stage = summary.production ? studioStage(summary.production, summary.chapter_count) : { key: "idle" };
      return { summary, stage, group: studioGroup(stage) };
    });
    $("#studio-groups").replaceChildren(
      ...STUDIO_GROUPS.flatMap(([group, label]) => {
        const members = placed.filter((p) => p.group === group);
        if (members.length === 0) return [];
        const list = el("ul", "list studio-list");
        list.append(
          ...members.map(({ summary, stage }) => {
            const li = el("li");
            const a = el("a");
            a.href = "#/studio/" + summary.id;
            const words = el("span", "words");
            words.append(el("strong", "", summary.title), el("span", "stage" + (stage.key === "approval" ? " wait" : stage.key === "failed" ? " failed" : ""), stageText(stage)));
            if (studioBusy(stage) && stage.total > 0) {
              const bar = el("progress");
              bar.max = stage.total;
              bar.value = stage.done;
              bar.setAttribute("aria-hidden", "true"); // the words say it
              words.append(bar);
            }
            a.append(coverOf(summary, true), words, icon("forward"));
            li.append(a);
            return li;
          }),
        );
        const head = el("div", "section-head");
        head.append(el("h2", "", t(label)), el("span", "num", fmt(members.length)));
        const box = el("section", "studio-group");
        box.append(head, list);
        return [box];
      }),
    );
    $("#studio-empty").hidden = books.length > 0;
    show("studio", t("tabStudio"));
    const busy = (queue && queue.jobs.running + queue.jobs.queued > 0) || placed.some((p) => studioBusy(p.stage));
    if (busy) {
      pollTimer = setTimeout(() => {
        if (location.hash === "#/studio") showStudio().catch((err) => err.status === 401 && fail(err));
      }, 5000);
    }
  }

  // --- a book's production page -------------------------------------------------------------

  // Attribution and its cost, cast, voices, the trial chapter with a small player of its
  // own (it never moves the book's places), approval, rendering, and "render this next"
  // per chapter. A long chapter list has two floating shortcuts: go to chapter N, and
  // back to the top.
  let coverAsked = null;
  async function showProduction(id) {
    stopPolling();
    const seq = ++viewSeq;
    const hash = "#/studio/" + id;
    // The book list knows the cover; asked for once, when this page is the first one shown.
    const listed = summaries.has(id) || coverAsked === id ? null : loadShelf().catch(() => {});
    const [book] = await Promise.all([api(bookPath(id)), loadQueue(), listed]);
    coverAsked = id; // not before: a page that failed to load asks again
    if (seq !== viewSeq || location.hash !== hash) return;
    rerender = () => showProduction(id);
    const cover = coverOf({ id, title: book.title, cover: summaries.get(id)?.cover });
    if ($("#prod-cover").dataset.of !== cover.outerHTML) {
      cover.dataset.of = cover.outerHTML; // a poll does not draw it again
      cover.id = "prod-cover";
      $("#prod-cover").replaceWith(cover);
    }
    rememberChapters(book);
    $("#prod-stage").textContent = stageText(studioStage(Logic.productionOf(book), book.chapters.length));
    $("#book-count").textContent = fmt(book.chapter_count);
    $("#book-chars").textContent = fmt(book.chars);
    $("#book-split").hidden = book.split !== "none";
    $("#prod-read").href = "#/read/" + id;
    const sel = pickState(id, book);
    const lines = chapterLines(book.chapters, chapterName);
    $("#chapters").replaceChildren(...book.chapters.map((ch, pos) => chapterRow(id, book, ch, pos, sel, lines[pos])));
    $("#chapters-count").textContent = fmt(book.chapters.length);
    jumpKinds = book.chapters.map((ch) => ch.kind);
    $("#prod-jump").hidden = jumpCount(jumpKinds) < JUMP_FROM;
    renderAttribution(id, book);
    renderRender(id, book);
    show("production", book.title, ["#/studio", "backStudio"]);
    const a = book.attribution;
    const r = book.render.job;
    if (a.state === "queued" || a.state === "running" || r.state === "queued" || r.state === "running") schedulePoll(id);
  }

  // The shortcuts: "go to chapter" from this many chapters, "top" once scrolled this far.
  const JUMP_FROM = 8;
  const TOP_AFTER = 600;
  const FLASH_MS = 1600;
  const jumpBox = $("#jump-box");
  let jumpKinds = []; // the shown book's chapter kinds, in the order of the rows
  let flashTimer = 0;
  closeOnTapOutside(jumpBox);

  function showTopShortcut() {
    $("#prod-top").hidden = window.scrollY <= TOP_AFTER;
  }
  window.addEventListener("scroll", showTopShortcut, { passive: true });

  $("#prod-top").addEventListener("click", () => window.scrollTo({ top: 0, behavior: smooth() }));

  $("#prod-jump").addEventListener("click", () => {
    const hint = t("jumpHint", { n: fmt(jumpCount(jumpKinds)) });
    const input = $("#jump-input");
    input.value = "";
    input.placeholder = hint;
    input.setAttribute("aria-label", hint);
    $("#jump-msg").textContent = "";
    jumpBox.showModal();
    input.focus();
  });

  $("#jump-input").addEventListener("input", () => {
    $("#jump-msg").textContent = "";
  });

  $("#jump-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const pos = jumpTarget($("#jump-input").value, jumpKinds);
    const row = pos === null ? null : $("#chapters").children[pos];
    if (!row) {
      $("#jump-msg").textContent = t("jumpBad", { n: fmt(jumpCount(jumpKinds)) });
      return;
    }
    jumpBox.close();
    row.scrollIntoView({ block: "start", behavior: smooth() });
    for (const old of document.querySelectorAll("#chapters li.flash")) old.classList.remove("flash");
    row.classList.add("flash");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => row.classList.remove("flash"), FLASH_MS);
  });

  function chapterRow(id, book, ch, pos, sel, line) {
    const li = el("li");
    const name = el("span", "name");
    // While chapters are chosen, the number is the row's place in the list, because the range
    // counts so; the name then keeps the number it has in the book.
    name.append(el("span", "num place", sel.scope === "pick" ? String(pos + 1) : line.number));
    name.append(el("span", "words", sel.scope === "pick" ? chapterName(ch) : line.name));
    if (ch.attributed) name.append(icon("check"), el("span", "unseen", t("webAnalysed")));
    if (sel.scope === "pick") {
      // Choosing chapters to analyse: the whole row is the switch, coloured when chosen.
      const chosen = sel.chosen.has(ch.index);
      li.classList.add("pickable");
      li.classList.toggle("chosen", chosen);
      li.tabIndex = 0;
      li.setAttribute("role", "checkbox");
      li.setAttribute("aria-checked", String(chosen));
      const toggle = () => {
        if (sel.chosen.has(ch.index)) sel.chosen.delete(ch.index);
        else sel.chosen.add(ch.index);
        const now = sel.chosen.has(ch.index);
        li.classList.toggle("chosen", now);
        li.setAttribute("aria-checked", String(now));
        renderAttribution(id, book);
      };
      li.addEventListener("click", (ev) => {
        if (!ev.target.closest("a, button")) toggle();
      });
      li.addEventListener("keydown", (ev) => {
        if (ev.key === " " || ev.key === "Enter") {
          ev.preventDefault();
          toggle();
        }
      });
    }
    const side = el("span", "side");
    if (ch.audio_seconds > 0) {
      const audio = el("span", "num audio");
      audio.append(icon("listen"), clock(ch.audio_seconds) + (ch.audio_stale ? " *" : ""));
      side.append(audio);
    } else side.append(el("span", "num", t("charCount", { n: fmt(ch.chars) })));
    // "Render this next" (decision 6): only where it would change something.
    const next = renderNext(book.render, ch);
    if (next) {
      if (next.state !== "none")
        side.append(el("span", "next-state", t(next.state === "rendering" ? "renderNextRunning" : next.state === "next" ? "renderNextUp" : "renderNextQueued")));
      if (next.offer) {
        side.append(
          button(t("renderNext"), async (ev) => {
            ev.target.disabled = true;
            try {
              await api(bookPath(id) + "/chapters/" + ch.index + "/render-next", { method: "POST" });
              await showProduction(id);
            } catch (err) {
              if (err.status === 401) return fail(err);
              ev.target.disabled = false;
              ev.target.textContent = errorText(err);
            }
          }, "quiet small-key"),
        );
      }
    }
    li.append(name, side);
    return li;
  }

  // A failed poll (the network went for a moment) tries again later instead of replacing
  // the page with an error.
  function schedulePoll(id) {
    stopPolling();
    const hash = "#/studio/" + id;
    pollTimer = setTimeout(() => {
      if (location.hash !== hash) return;
      showProduction(id).catch((err) => {
        if (err.status === 401) fail(err);
        else if (location.hash === hash) schedulePoll(id);
      });
    }, 4000);
  }

  // Which chapters the user is choosing for analysis, kept across the page's refreshes.
  let pick = null;
  function pickState(id, book) {
    if (!pick || pick.id !== id) {
      const chosen = book.attribution.selection;
      pick = { id, scope: chosen ? "pick" : "all", chosen: new Set(chosen || []), offpeak: book.attribution.offpeak, switchTo: null };
    }
    return pick;
  }

  async function startAttribution(id, sel) {
    await api(bookPath(id) + "/attribution", {
      method: "POST",
      body: {
        action: "start",
        chapters: sel.scope === "pick" ? [...sel.chosen].sort((x, y) => x - y) : null,
        offpeak: sel.offpeak,
        switch_to: sel.switchTo && sel.switchKey,
      },
    });
    await showProduction(id);
  }

  function attribError(code, a) {
    return t(code && hasKey("aerr." + code) ? "aerr." + code : "aerr.internal", { provider: a.model.provider_name });
  }

  function renderAttribution(id, book) {
    const a = book.attribution;
    const sel = pickState(id, book);
    const total = a.chapters_total;
    const vars = { done: fmt(a.chapters_done), total: fmt(total), provider: a.model.provider_name };
    const state = $("#attrib-state");
    state.textContent =
      a.state === "failed"
        ? t("attrib.failed", { error: attribError(a.error, a) })
        : a.state === "running" && a.waiting_offpeak
          ? t("attribWaiting", { time: hhmm(a.peak_ends) })
          : t("attrib." + a.state, vars);
    state.classList.toggle("warn", a.state === "failed");
    const bar = $("#attrib-progress");
    bar.max = Math.max(total, 1);
    bar.value = a.chapters_done;
    bar.hidden = a.state === "none" && a.chapters_done === 0;

    const failed = $("#attrib-failed");
    const active = a.state === "queued" || a.state === "running";
    failed.hidden = active || a.failed.length === 0;
    if (!failed.hidden) {
      const codes = [...new Set(a.failed.map((f) => attribError(f.code, a)))].join(t("listSep"));
      failed.textContent = t("attribFailedChapters", { n: fmt(a.failed.length), codes });
    }

    // The model is the one the book has, unless the user goes on with the newly chosen one.
    const other = !active && book.chapters.some((c) => !c.attributed) ? a.other_model : null;
    // The tick is for one named model: it goes when another is chosen.
    // The user's own model keeps its key when it becomes another one, so its name and price count.
    const otherIs = other && [other.key, other.name, other.currency, other.per_1k_chars].join("|");
    if (!other || sel.switchTo !== otherIs) sel.switchTo = null;
    sel.switchKey = other && other.key;
    const model = sel.switchTo ? other : a.model;
    $("#attrib-model").textContent = modelLine(model);
    $("#attrib-switch-row").hidden = !other;
    if (other) $("#attrib-switch-text").textContent = t("attribSwitch", { name: other.name, old: a.model.name });
    const switcher = $("#attrib-switch");
    switcher.checked = sel.switchTo !== null;
    switcher.onchange = () => {
      sel.switchTo = switcher.checked ? otherIs : null;
      Promise.resolve(rerender()).catch(fail);
    };

    // The estimate covers what the current choice would still analyse.
    const left = book.chapters.filter((c) => !c.attributed && (sel.scope === "all" || sel.chosen.has(c.index)));
    const cost = analysisCost(left, model);
    const spent = [["CNY", a.cost_cny], ["USD", a.cost_usd]].filter(([, x]) => x > 0).map(([c, x]) => money(c, x));
    const parts = [];
    if (spent.length) parts.push(t("attribCost", { cost: spent.join(" + ") }));
    if (cost.peak > 0) parts.push(estimateText(cost));
    $("#attrib-cost").textContent = parts.join(t("listSep"));

    const offpeak = $("#attrib-offpeak");
    offpeak.checked = sel.offpeak;
    offpeak.onchange = async () => {
      sel.offpeak = offpeak.checked;
      if (active) await startAttribution(id, sel).catch(fail); // a running job reads it before each request
    };
    $("#attrib-offpeak-row").hidden = !model.has_offpeak;
    const peakLine = $("#attrib-peak");
    peakLine.hidden = !model.has_offpeak;
    const provider = model.provider_name;
    peakLine.textContent = a.peak_now ? t("peakNow", { time: hhmm(a.peak_ends), provider }) : t("offpeakNow", { provider });
    const scope = $("#attrib-scope");
    setSegs(scope, sel.scope);
    for (const b of scope.querySelectorAll("button")) b.disabled = active;
    scope.onclick = (ev) => {
      const b = ev.target.closest("button[data-value]");
      if (!b || b.dataset.value === sel.scope) return;
      sel.scope = b.dataset.value;
      Promise.resolve(rerender()).catch(fail);
    };
    const range = $("#attrib-range");
    range.hidden = sel.scope !== "pick" || active;
    range.onsubmit = (ev) => {
      ev.preventDefault();
      const n = book.chapters.length;
      const from = Math.max(1, Math.min(n, Number($("#attrib-from").value) || 1));
      const to = Math.max(from, Math.min(n, Number($("#attrib-to").value) || n));
      for (let pos = from - 1; pos < to; pos++) sel.chosen.add(book.chapters[pos].index);
      Promise.resolve(rerender()).catch(fail);
    };
    $("#attrib-clear").onclick = () => {
      sel.chosen.clear();
      Promise.resolve(rerender()).catch(fail);
    };
    const picked = $("#attrib-picked");
    picked.hidden = sel.scope !== "pick";
    picked.textContent = t("attribPicked", { n: fmt(sel.chosen.size) });

    const toggle = $("#attrib-toggle");
    const nothingChosen = sel.scope === "pick" && sel.chosen.size === 0;
    toggle.hidden = !active && left.length === 0 && !nothingChosen;
    toggle.disabled = !active && nothingChosen;
    setAccent(toggle, !active);
    toggle.textContent = active ? t("attribStop") : a.chapters_done > 0 || a.failed.length > 0 ? t("attribContinue") : t("attribStart");
    toggle.onclick = async () => {
      toggle.disabled = true;
      try {
        if (active) {
          await api(bookPath(id) + "/attribution", { method: "POST", body: { action: "stop" } });
          await showProduction(id);
        } else await startAttribution(id, sel);
      } catch (err) {
        fail(err);
      } finally {
        toggle.disabled = false;
      }
    };

    const link = $("#cast-link");
    link.hidden = a.chapters_done === 0;
    link.href = "#/studio/" + id + "/cast";
    const voicesLink = $("#voices-link");
    voicesLink.hidden = a.chapters_done === 0;
    voicesLink.href = "#/studio/" + id + "/voices";
  }

  // The trial chapter's own small player, inside Studio.
  const previewAudio = $("#preview-audio");
  function stopPreview() {
    if (!previewAudio.paused) previewAudio.pause();
  }
  previewAudio.addEventListener("play", () => {
    if (!audio.paused) listenPause(); // one voice at a time
  });

  function renderRender(id, book) {
    const r = book.render;
    const card = $("#render-card");
    card.hidden = book.attribution.chapters_done === 0;
    if (card.hidden) return;
    const job = r.job;
    const active = job.state === "queued" || job.state === "running";
    const first = book.chapters.find((c) => c.index === r.first);
    const has = (c) => c.audio_seconds !== null && c.audio_seconds !== undefined;
    const firstReady = Boolean(first && has(first));
    const ready = book.chapters.filter(has).length;
    const verr = (code) => (code && hasKey("verr." + code) ? t("verr." + code) : t("verr.tts_error"));
    const state = $("#render-state");
    if (job.state === "failed") state.textContent = t("render.failed", { error: verr(job.error) });
    else if (job.state === "queued" && queue && queue.paused) state.textContent = t("voices.paused");
    else if (job.state === "running" && job.total) state.textContent = t("render.running", { done: fmt(job.done || 0), total: fmt(job.total) });
    else if (active) state.textContent = t("render.queued");
    else if (r.approved) state.textContent = t("renderBook", { done: fmt(ready), total: fmt(book.chapters.length) });
    else state.textContent = firstReady ? t("render.first", { name: chapterName(first) }) : t("render.none");
    state.classList.toggle("warn", job.state === "failed");
    const bar = $("#render-progress");
    bar.hidden = !(job.state === "running" && job.total);
    bar.max = Math.max(job.total || 0, 1);
    bar.value = job.done || 0;
    $("#render-help").textContent = r.approved ? t("renderHelpAhead") : t("renderHelp", { name: first ? chapterName(first) : "" });
    // The trial chapter can be heard here before it is approved (and after, too).
    const preview = $("#preview");
    preview.hidden = !(firstReady && first.audio_seconds > 0);
    if (!preview.hidden) {
      $("#preview-name").textContent = chapterName(first);
      const src = bookPath(id) + "/chapters/" + first.index + "/audio?s=" + first.audio_seconds;
      if (previewAudio.getAttribute("src") !== src) previewAudio.src = src; // a poll keeps it playing
    }
    const toggle = $("#render-toggle");
    // Missing: not rendered yet, or rendered before a voice was picked anew.
    const behind = (c) => c.attributed && (!has(c) || c.audio_stale);
    const missing = r.approved ? book.chapters.some(behind) : !firstReady || first.audio_stale;
    toggle.hidden = !active && !missing;
    setAccent(toggle, !active && (r.approved || !firstReady)); // else approving is the main one
    toggle.textContent = active ? t("voicesStop") : r.approved ? t("voicesContinue") : firstReady ? t("renderAgain") : t("renderStart");
    const post = async (control, action) => {
      control.disabled = true;
      try {
        await api(bookPath(id) + "/render", { method: "POST", body: { action } });
        await showProduction(id);
      } catch (err) {
        fail(err);
      } finally {
        control.disabled = false;
      }
    };
    toggle.onclick = () => post(toggle, active ? "stop" : r.approved ? "approve" : "start");
    const approve = $("#render-approve");
    approve.hidden = !firstReady || r.approved;
    approve.textContent = t("renderApprove");
    approve.onclick = () => post(approve, "approve");
  }

  // --- cast -----------------------------------------------------------------------------

  const MAIN_CAST = 15;
  let castShown = null;

  function castItem(c) {
    const li = el("li");
    const about = el("div", "about");
    const who = el("div", "who");
    who.append(el("strong", "", c.name), el("span", "num", t("castLines", { n: fmt(c.lines) })));
    about.append(who);
    if (c.aliases.length) about.append(el("div", "aliases", c.aliases.join(t("listSep"))));
    const traits = [c.gender, c.age_band].filter((x) => x && x !== "unknown").map((x) => t("trait." + x));
    if (traits.length) about.append(el("div", "traits", traits.join(" \u00b7 ")));
    if (c.voice) about.append(el("div", "voice", c.voice));
    li.append(paintAvatar(el("span"), c.id, c.name), about);
    return li;
  }

  async function showCast(id) {
    const seq = ++viewSeq;
    const hash = "#/studio/" + id + "/cast";
    const [book, cast] = await Promise.all([api(bookPath(id)), api(bookPath(id) + "/cast")]);
    if (seq !== viewSeq || location.hash !== hash) return;
    rerender = () => showCast(id);
    if (castShown !== id) $("#cast-minor-box").open = false;
    castShown = id;
    const speaking = cast.characters.filter((c) => c.lines > 0);
    const main = speaking.filter((c) => !c.minor).slice(0, MAIN_CAST);
    const rest = cast.characters.filter((c) => !main.includes(c));
    $("#cast-summary").textContent = t("castSummary", {
      done: fmt(cast.chapters_done),
      total: fmt(book.chapter_count),
      narr: fmt(cast.narrator_quotes),
    });
    $("#cast-empty").hidden = cast.characters.length > 0;
    $("#cast-main").replaceChildren(...main.map(castItem));
    $("#cast-main").hidden = main.length === 0;
    $("#cast-minor-box").hidden = rest.length === 0;
    $("#cast-minor-title").textContent = t("castMinor", { n: fmt(rest.length) });
    $("#cast-minor").replaceChildren(...rest.map(castItem));
    const joint = $("#cast-joint");
    joint.hidden = cast.joint.length === 0;
    joint.textContent = t("castJoint", {
      list: cast.joint.map((j) => j.names.join("+") + " (" + fmt(j.lines) + ")").join(t("listSep")),
    });
    show("cast", t("castTitle"), ["#/studio/" + id, "backBook"], book.title);
  }

  // --- voices ---------------------------------------------------------------------------

  const voicePlayer = new Audio();
  let playingButton = null; // the play button whose clip is playing
  function stopVoiceAudio() {
    voicePlayer.pause();
    if (playingButton) iconOnly(playingButton, "play", playingButton.dataset.label);
    playingButton = null;
  }

  // Said in the clip's own row.
  function voiceFailed(play) {
    iconOnly(play, "play", play.dataset.label);
    play.parentElement.querySelector(".state").textContent = t("voicePlayFailed");
  }
  voicePlayer.addEventListener("ended", () => {
    stopVoiceAudio();
    refreshIfStale();
  });
  voicePlayer.addEventListener("error", () => {
    if (playingButton) voiceFailed(playingButton);
    playingButton = null;
    refreshIfStale();
  });
  voicePlayer.addEventListener("play", () => {
    if (!audio.paused) listenPause();
  });

  function voiceError(code) {
    return code && hasKey("verr." + code) ? t("verr." + code) : t("verr.tts_error");
  }

  function scheduleVoicePoll(id) {
    stopPolling();
    const hash = "#/studio/" + id + "/voices";
    pollTimer = setTimeout(() => {
      if (location.hash !== hash) return;
      showVoices(id).catch((err) => {
        if (err.status === 401) fail(err);
        else if (location.hash === hash) scheduleVoicePoll(id);
      });
    }, 4000);
  }

  const voicePost = (id, path, body) => api(bookPath(id) + "/voices" + path, { method: "POST", body });

  function candidateBox(id, member, round, c) {
    const box = el("li", "cand");
    const chosen = member.chosen && member.chosen.round === round.round && member.chosen.n === c.n;
    box.classList.toggle("chosen", Boolean(chosen));
    const play = el("button", "round");
    play.type = "button";
    play.dataset.label = t("webVoicePlay", { n: c.n });
    iconOnly(play, "play", play.dataset.label);
    const state = el("span", "state muted");
    state.setAttribute("role", "status");
    const choose = el("button", "pick small-key", chosen ? t("voiceChosen") : t("voicePick"));
    choose.type = "button";
    choose.setAttribute("aria-pressed", String(Boolean(chosen)));
    choose.setAttribute("aria-label", choose.textContent + ": " + t("webVoice", { n: c.n }));
    box.append(play, el("span", "words", t("webVoice", { n: c.n })), state);
    if (!c.ready) {
      play.disabled = true;
      state.textContent = c.failed ? voiceError(c.failed) : t("voiceWaiting");
      return box;
    }
    const base = bookPath(id) + "/voices/" + member.slot + "/" + round.round + "/" + c.n;
    play.onclick = () => {
      const again = playingButton === play;
      stopVoiceAudio();
      if (again) {
        refreshIfStale();
        return;
      }
      playingButton = play;
      state.textContent = "";
      iconOnly(play, "stop", t("webVoiceStop", { n: c.n }));
      voicePlayer.src = base + "/line.wav";
      voicePlayer.play().catch(() => {
        if (playingButton === play) {
          voiceFailed(play);
          playingButton = null;
          refreshIfStale();
        }
      });
    };
    choose.onclick = async () => {
      choose.disabled = true;
      try {
        await voicePost(id, "/pick", { character: member.id, round: round.round, n: c.n });
        await showVoices(id, true);
      } catch (err) {
        choose.disabled = false;
        fail(err);
      }
    };
    box.append(choose);
    return box;
  }

  function voiceItem(id, member) {
    const li = el("li", "card voice-card");
    li.dataset.id = member.id;
    li.dataset.picked = member.chosen ? "1" : "";
    const name = member.narrator ? t("narrator") : member.name;
    const who = el("div", "who");
    const words = el("div", "words");
    words.append(el("strong", "", name));
    if (member.voice) words.append(el("div", "desc", member.voice));
    who.append(paintAvatar(el("span"), member.id, name), words);
    li.append(who);
    for (const round of member.rounds) {
      // Its heading says nothing when it is the only one, made from the description above.
      if (round.description || member.rounds.length > 1)
        li.append(el("div", "round-label", round.description ? t("voiceRoundOwn", { round: round.round, text: round.description }) : t("voiceRound", { round: round.round })));
      const cands = el("ul", "cands");
      cands.append(...round.candidates.map((c) => candidateBox(id, member, round, c)));
      li.append(cands);
    }
    if (member.rounds.length) {
      const more = el("details");
      const area = el("textarea");
      area.maxLength = 300;
      area.placeholder = t("voiceDescribeHint");
      area.addEventListener("input", () => {
        if (!area.value.trim()) refreshIfStale();
      });
      const send = button(t("voiceDescribeSend"), async () => {
        const text = area.value.trim();
        if (!text) return;
        send.disabled = true;
        try {
          await voicePost(id, "/describe", { character: member.id, description: text });
          await showVoices(id, true);
        } catch (err) {
          send.disabled = false;
          fail(err);
        }
      }, "quiet");
      more.append(el("summary", "", t("voiceDescribe")), area, send);
      li.append(more);
    }
    return li;
  }

  // All of them, or those still without a voice. Who has just been picked stays in the
  // second list until it is chosen again, or the page is opened again.
  let voicesLeft = false;
  let leftIds = new Set();
  let voicesOf = []; // the characters shown, as the laptop has them

  function filterVoices() {
    const left = voicesOf.filter((m) => !m.chosen).length;
    const box = $("#voices-filter");
    box.hidden = !voicesOf.some((m) => m.rounds.length);
    if (box.hidden) voicesLeft = false;
    const [all, none] = box.querySelectorAll("button");
    all.textContent = t("webVoicesAll", { n: fmt(voicesOf.length) });
    none.textContent = t("webVoicesLeft", { n: fmt(left) });
    setSegs(box, voicesLeft ? "left" : "all");
    const rows = [...$("#voices-list").children];
    for (const m of voicesOf) if (!m.chosen) leftIds.add(m.id); // also one found since
    for (const li of rows) li.hidden = voicesLeft && !leftIds.has(li.dataset.id); // by id: the rows may be older than voicesOf
    $("#voices-none").hidden = !(voicesLeft && rows.every((li) => li.hidden));
    $("#subheading").textContent = [voicesTitle, box.hidden ? "" : t("webVoicesPicked", { n: fmt(voicesOf.length - left), total: fmt(voicesOf.length) })].filter(Boolean).join(" \u00b7 ");
  }
  let voicesTitle = "";

  $("#voices-filter").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-value]");
    if (!b) return;
    voicesLeft = b.dataset.value === "left";
    leftIds = new Set(voicesOf.filter((m) => !m.chosen).map((m) => m.id));
    filterVoices();
    if (!playingButton || playingButton.offsetParent) return;
    stopVoiceAudio(); // its row has just been put away
    refreshIfStale();
  });

  let voicesShown = null;
  let voicesStale = false; // a refresh skipped rebuilding the list (typing or playing)
  let pendingForce = false;

  function refreshIfStale() {
    const m = /^#\/studio\/([0-9a-f]{12})\/voices$/.exec(location.hash);
    if (voicesStale && m) showVoices(m[1]).catch(fail);
  }

  // force: after the user's own action, rebuild the list even while typing or playing.
  async function showVoices(id, force = false) {
    stopPolling();
    if (force) pendingForce = true;
    const seq = ++viewSeq;
    const hash = "#/studio/" + id + "/voices";
    const [book, v] = await Promise.all([api(bookPath(id)), api(bookPath(id) + "/voices"), loadQueue()]);
    if (seq !== viewSeq || location.hash !== hash) return;
    rerender = () => showVoices(id);
    const job = v.job;
    const active = job.state === "queued" || job.state === "running";
    const state = $("#voices-state");
    if (job.state === "failed") state.textContent = t("voices.failed", { error: voiceError(job.error) });
    else if (job.state === "queued" && queue && queue.paused) state.textContent = t("voices.paused");
    else state.textContent = t("voices." + job.state, { done: fmt(job.done || 0), total: fmt(job.total || 0) });
    state.classList.toggle("warn", job.state === "failed");
    const bar = $("#voices-progress");
    bar.hidden = !(job.state === "running" && job.total);
    bar.max = Math.max(job.total || 0, 1);
    bar.value = job.done || 0;
    const missing = v.characters.some((m) => !m.rounds.length || m.rounds.some((r) => r.candidates.some((c) => !c.ready && !c.failed)));
    const toggle = $("#voices-toggle");
    toggle.hidden = !active && !missing;
    setAccent(toggle, !active);
    toggle.textContent = active ? t("voicesStop") : v.characters.some((m) => m.rounds.length) ? t("voicesContinue") : t("voicesStart");
    toggle.onclick = async () => {
      toggle.disabled = true;
      try {
        await voicePost(id, "", { action: active ? "stop" : "start" });
        await showVoices(id, true);
      } catch (err) {
        fail(err);
      } finally {
        toggle.disabled = false;
      }
    };
    // A refresh keeps the list while the user is typing a description or a clip plays.
    const typing = [...document.querySelectorAll("#voices-list textarea")].some((a) => a.value.trim());
    force = force || pendingForce;
    if (force) stopVoiceAudio();
    if (force || $("#view-voices").hidden || voicesShown !== id || (!typing && !playingButton)) {
      $("#voices-list").replaceChildren(...v.characters.map((m) => voiceItem(id, m)));
      voicesStale = false;
      pendingForce = false;
    } else voicesStale = true;
    if (voicesShown !== id) voicesLeft = false;
    if ($("#view-voices").hidden) leftIds = new Set();
    voicesShown = id;
    voicesOf = v.characters;
    voicesTitle = book.title;
    show("voices", t("voicesTitle"), ["#/studio/" + id, "backBook"], book.title);
    filterVoices();
    if (active) scheduleVoicePoll(id);
  }

  // --- Me ---------------------------------------------------------------------------------

  async function showMe() {
    rerender = showMe;
    $("#me-paired").textContent = t("webPaired", { host: location.host });
    setSegs($("#lang"), lang);
    show("me", t("tabMe"));
    loadModelLine();
    loadTrash();
  }

  // The model and its key: a line on the Me page, and a page of their own (models.js).
  let modelCard = null;

  function modelLine(model) {
    const key = model.api_key;
    return t("attribModel", { name: model.name }) + (key === undefined ? "" : " · " + (key
      ? t("attribKey", { name: key.name || t(key.added ? "keyUnnamed" : "keyOld") })
      : t("attribNoKey", { provider: model.provider_name })));
  }

  let modelLineAsked = 0;
  async function loadModelLine() {
    const line = $("#me-model");
    const asked = ++modelLineAsked;
    try {
      const m = await api("/api/models");
      if (asked !== modelLineAsked) return; // a newer one is on its way
      const chosen = m.choices.find((c) => c.provider === m.provider && c.id === m.id);
      line.textContent = modelLine({ ...chosen, api_key: m.keys[m.provider].find((k) => k.active) || null });
    } catch (err) {
      if (err.status === 401) return fail(err);
      line.textContent = errorText(err);
    }
  }

  async function showModels() {
    rerender = async () => modelCard.relabel();
    modelCard ??= window.ModelCard($("#card-model"), {
      t,
      hasText: hasKey,
      lang: () => lang,
      post: (path, body) => api(path, { method: "POST", body }),
      errorText: (err) => {
        if (err.status !== 401) return errorText(err);
        fail(err);
        return "";
      },
      load: () => api("/api/models"),
      changed: () => {},
      ask: (text) => ask(text, t("keyDelete"), true),
    });
    modelCard.relabel();
    const at = modelCard.version();
    const model = await api("/api/models");
    if (location.hash !== "#/me/models") return; // left while it was loading
    if (modelCard.version() === at) modelCard.show(model); // else what it shows is newer
    show("models", t("modelsTitle"), ["#/me", "backMe"]);
  }

  async function loadTrash() {
    const msg = $("#trash-msg");
    let books;
    try {
      books = validTrash(await api("/api/trash"));
    } catch (err) {
      if (err.status === 401) return fail(err);
      msg.textContent = errorText(err);
      return;
    }
    if (shown !== "me") return;
    const size = books.reduce((n, b) => n + b.size, 0);
    $("#trash-help").textContent = books.length > 0 ? t("trashHelp", { size: byteSize(size) }) : t("trashNone");
    $("#trash-empty").hidden = books.length === 0;
    $("#trash-empty").onclick = async () => {
      if (!(await ask(t("trashEmptyConfirm", { n: fmt(books.length) }), t("trashEmpty"), true))) return;
      $("#trash-empty").disabled = true;
      try {
        // The books counted in the question, not whatever the trash holds by now (books
        // deleted meanwhile from another device stay). All of them, at most 900 per
        // request; a book still in use (409) does not keep the later requests from going.
        await inBatches(
          books.map((b) => b.id),
          MAX_PER_REQUEST,
          (ids) => api("/api/trash/empty", { method: "POST", body: { books: ids } }),
          (err) => err.status === 409,
        );
        msg.textContent = "";
        toast(t("trashEmptied"));
      } catch (err) {
        if (err.status === 401) return fail(err);
        msg.textContent = errorText(err);
      } finally {
        $("#trash-empty").disabled = false;
      }
      loadTrash();
    };
    $("#trash-list").hidden = books.length === 0;
    $("#trash-list").replaceChildren(
      ...books.map((b) => {
        const li = el("li", "trash-row");
        const text = el("div", "trash-text");
        const when = b.deleted ? t("trashDeletedOn", { date: new Date(b.deleted).toLocaleDateString(lang) }) : "";
        text.append(el("strong", "", b.title || b.id), el("span", "muted small", [when, byteSize(b.size)].filter(Boolean).join(" · ")));
        const restore = button(t("trashRestore"), async () => {
          restore.disabled = true;
          try {
            await api("/api/trash/" + b.id + "/restore", { method: "POST" });
            msg.textContent = "";
            toast(t("trashRestored", { title: b.title || b.id }));
          } catch (err) {
            if (err.status === 401) return fail(err);
            msg.textContent = errorText(err);
          }
          loadTrash();
        }, "quiet small-key");
        li.append(text, restore);
        return li;
      }),
    );
  }

  $("#lang").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-value]");
    if (!b || b.dataset.value === lang) return;
    lang = b.dataset.value;
    keep("lang", lang);
    applyStaticText();
    renderQueue();
    Promise.resolve(rerender()).catch(fail);
    showMini();
  });

  $("#repair-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const input = $("#repair-token");
    const token = input.value.trim();
    input.value = "";
    if (!token) return;
    const problem = await pairWith(token);
    $("#repair-msg").textContent = problem || t("webPairedAgain");
  });

  // --- the reader ---------------------------------------------------------------------------

  // The book as text: one chapter on screen (a part of it when it is very long), as pages
  // turned by a tap, a swipe or a key, or as one scroll. Listening happens here too: the
  // line being read is marked and the pages follow it (see "listening" below).
  const readView = $("#view-read");
  const stage = $("#read-stage"); // what the text is seen through; taps land on it
  const pageBox = $("#read-text"); // the text
  const slider = $("#read-slider");
  const contentsBox = $("#read-contents");
  const queryBox = $("#read-query");
  const measure = document.createRange();
  const texts = new Map(); // book id -> its text, kept for as long as the page lives
  const REST_MS = 400; // a scroll that has stood still this long has come to rest
  const SEARCH_AFTER_MS = 250;
  const SWIPE_PX = 40;
  const SLIDER_STEPS = 1000;
  const MAX_LINE_EM = 40; // a wide window gets one centred column, at most this wide
  let look = validSettings(readJSON("reader"));
  // The book in the reader, null while that is not shown: {id, book, meta, text, at,
  // part, from, els, lines, page, pages, pitch, place, moved, menu, hit, hits, follow,
  // note}. at, part, from: the chapter laid out, which part of it, that part's first
  // paragraph. els: the paragraphs laid out. lines: pages mode, the page of each line of
  // a paragraph. place: where the user reads. follow: following the voice of this book
  // (see followAfter), null when it is not being heard. note: why a chapter cannot play.
  let reader = null;
  let restTimer = null;
  let searchTimer = null;
  let clockTimer = null;
  let ownTop = 0; // scroll mode: where the reader itself last put the text
  let sliding = false;
  let touch = null;
  let wakeLock = null;
  let wakeAsked = false;
  let painted = new Set(); // paragraphs of the part laid out that are cut into marked pieces
  let pendingListen = null; // a book whose reader should start listening once open
  let voiceWanted = null; // a book whose reader should open at the voice

  const readChapter = () => reader.text.chapters[reader.at];

  // The whole book's text, asked for once in the page's life; after that the laptop is
  // only asked whether it has changed.
  async function loadText(id) {
    const path = bookPath(id) + "/text";
    const held = texts.get(id);
    let data;
    try {
      data = await api(held ? path + "?have=" + held.version : path);
      if (held && data && data.unchanged === true && data.version === held.version) return held;
      if (data && data.unchanged === true) data = await api(path);
    } catch (err) {
      if (held && err.code === "network") return held;
      throw err;
    }
    const text = bookText(data);
    if (!text || text.chapters.length === 0) throw new HttpError(502);
    texts.set(id, text);
    return text;
  }

  function setReaderBook(book) {
    reader.book = book;
    reader.meta = new Map(book.chapters.map((c) => [c.index, c]));
  }

  function readName(index) {
    const chapter = reader.meta.get(index);
    return chapter ? chapterName(chapter) : "";
  }

  // --- the page -------------------------------------------------------------------------

  function partBeside(dir) {
    const { text, at, part } = reader;
    if (part + dir >= 0 && part + dir < partCount(text.chapters[at].paragraphs.length)) return { at, part: part + dir };
    const beside = text.chapters[at + dir];
    if (!beside) return null;
    return { at: at + dir, part: dir > 0 ? 0 : partCount(beside.paragraphs.length) - 1 };
  }

  const dirOf = (b) => (b.id === "read-prev" ? "up" : "down");
  function showTurns() {
    const set = (b, to, part, chapter) => {
      b.hidden = !to;
      if (to) b.replaceChildren(icon(dirOf(b)), el("span", "", t(to.at === reader.at ? part : chapter)));
    };
    set($("#read-prev"), partBeside(-1), "readPartPrev", "playPrev");
    set($("#read-next"), partBeside(1), "readPartNext", "playNext");
  }

  // Lays out a part of a chapter: its paragraphs as plain text, the heading as a heading.
  function buildPart(at, part) {
    const chapter = reader.text.chapters[at];
    const size = partSize(chapter.paragraphs.length);
    const from = part * size;
    Object.assign(reader, { at, part, from, page: 0, hit: null });
    reader.els = chapter.paragraphs.slice(from, from + size).map((words, n) => {
      const node = document.createElement(chapter.heading && from + n === 0 ? "h2" : "p");
      node.textContent = words;
      return node;
    });
    pageBox.replaceChildren(...reader.els);
    if (!partBeside(1)) pageBox.append(el("p", "read-end", t("readEndOfBook")));
    painted = new Set();
    showTurns();
    layout();
    paintMarks();
  }

  // Sizes the text for the settings. Pages are columns as wide as the page (CSS
  // multi-column), side by side in one row; the text is moved so that one is in view.
  function layout() {
    const paged = look.mode === "pages";
    stage.classList.toggle("pages", paged);
    stage.classList.toggle("scroll", !paged);
    stage.style.paddingLeft = stage.style.paddingRight = MARGINS[look.margin] + "px";
    pageBox.style.fontSize = look.size + "px";
    pageBox.style.lineHeight = String(LINE_SPACINGS[look.spacing]);
    pageBox.style.setProperty("--para", PARAGRAPH_SPACINGS[look.paragraph] + "em");
    pageBox.style.setProperty("--indent", look.indent ? "2em" : "0");
    pageBox.classList.toggle("serif", look.font === "serif");
    reader.lines = new Map();
    if (!paged) {
      for (const key of ["width", "height", "columnWidth", "columnGap", "transform"]) pageBox.style[key] = "";
      reader.page = 0;
      reader.pages = 1;
      return;
    }
    stage.scrollTop = 0;
    const box = getComputedStyle(stage);
    const sides = parseFloat(box.paddingLeft) + parseFloat(box.paddingRight);
    const ends = parseFloat(box.paddingTop) + parseFloat(box.paddingBottom);
    const width = Math.max(1, Math.floor(Math.min(stage.clientWidth - sides, MAX_LINE_EM * look.size)));
    const gap = Math.max(0, stage.clientWidth - width);
    pageBox.style.width = width + "px";
    pageBox.style.height = Math.max(1, Math.floor(stage.clientHeight - ends)) + "px";
    pageBox.style.columnWidth = width + "px";
    pageBox.style.columnGap = gap + "px";
    reader.pitch = width + gap;
    const end = pageBox.lastElementChild;
    reader.pages = end ? lastOf(linePages(end)) + 1 : 1;
    reader.page = Math.min(reader.page, reader.pages - 1);
    showPage();
  }

  function showPage() {
    pageBox.style.transform = reader.page > 0 ? "translateX(" + -reader.page * reader.pitch + "px)" : "";
  }

  function pageAt(left) {
    return Math.max(0, Math.floor((left - pageBox.getBoundingClientRect().left + 1) / reader.pitch));
  }

  // Pages mode: the page each line of a paragraph is on, top to bottom.
  function linePages(node) {
    const kept = reader.lines.get(node);
    if (kept) return kept;
    const pages = [];
    let top = 0;
    let bottom = 0;
    measure.selectNodeContents(node);
    for (const box of measure.getClientRects()) {
      if (box.width === 0 || box.height === 0) continue;
      const page = pageAt(box.left);
      const middle = (box.top + box.bottom) / 2;
      if (pages.length > 0 && page === lastOf(pages) && middle > top && middle < bottom) continue;
      pages.push(page);
      top = box.top;
      bottom = box.bottom;
    }
    if (pages.length === 0) pages.push(pageAt(node.getBoundingClientRect().left));
    reader.lines.set(node, pages);
    return pages;
  }

  function firstEl(test) {
    let lo = 0;
    let hi = reader.els.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (test(reader.els[mid])) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  function topLine() {
    return stage.getBoundingClientRect().top + parseFloat(getComputedStyle(stage).paddingTop);
  }

  const lineHeightOf = (node) => parseFloat(getComputedStyle(node).lineHeight) || look.size * LINE_SPACINGS[look.spacing];

  // The text node and offset in it of a paragraph's character (it may be cut into marked
  // pieces); null past its end.
  function textAt(node, offset) {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let left = offset;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (left < n.length) return { node: n, offset: left };
      left -= n.length;
    }
    return null;
  }

  // Where a paragraph's character is drawn; null when the page cannot tell.
  function charBox(node, offset) {
    const at = textAt(node, offset);
    if (!at) return null;
    measure.setStart(at.node, at.offset);
    measure.setEnd(at.node, at.offset + 1);
    const boxes = measure.getClientRects();
    return boxes.length > 0 ? boxes[0] : null;
  }

  // The first character of a paragraph for which `test(box)` holds, when it holds for
  // every one after it too (a binary search over what is drawn); its length if none.
  function firstChar(node, test) {
    let lo = 0;
    let hi = node.textContent.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const box = charBox(node, mid);
      if (box && test(box)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  // Where the text on screen starts: the paragraph with the first line in view, and the
  // first character of that line, measured.
  function screenStart() {
    if (reader.els.length === 0) return { paragraph: reader.from, offset: 0 };
    let n;
    let offset;
    if (look.mode === "pages") {
      n = firstEl((node) => lastOf(linePages(node)) >= reader.page);
      if (n >= reader.els.length) return { paragraph: reader.from + reader.els.length - 1, offset: readChapter().paragraphs[reader.from + reader.els.length - 1].length };
      const node = reader.els[n];
      offset = linePages(node)[0] >= reader.page ? 0 : firstChar(node, (box) => pageAt(box.left) >= reader.page);
    } else {
      const top = topLine();
      n = firstEl((node) => node.getBoundingClientRect().bottom > top + 1);
      if (n >= reader.els.length) return { paragraph: reader.from + reader.els.length - 1, offset: readChapter().paragraphs[reader.from + reader.els.length - 1].length };
      const node = reader.els[n];
      offset = node.getBoundingClientRect().top > top - 1 ? 0 : firstChar(node, (box) => box.bottom > top + 1);
    }
    const length = readChapter().paragraphs[reader.from + n].length;
    return { paragraph: reader.from + n, offset: Math.min(offset, length, 1e6) };
  }

  // Where the text on screen ends: the first character after it; null: the chapter's end.
  function screenEnd() {
    const count = reader.els.length;
    let n;
    let offset;
    if (look.mode === "pages") {
      n = firstEl((node) => lastOf(linePages(node)) > reader.page);
      if (n >= count) return partBeside(1) && partBeside(1).at === reader.at ? { paragraph: reader.from + count, offset: 0 } : null;
      const node = reader.els[n];
      offset = linePages(node)[0] > reader.page ? 0 : firstChar(node, (box) => pageAt(box.left) > reader.page);
    } else {
      const bottom = stage.getBoundingClientRect().bottom - 1;
      n = firstEl((node) => node.getBoundingClientRect().bottom > bottom);
      if (n >= count) return partBeside(1) && partBeside(1).at === reader.at ? { paragraph: reader.from + count, offset: 0 } : null;
      const node = reader.els[n];
      offset = node.getBoundingClientRect().top >= bottom ? 0 : firstChar(node, (box) => box.top >= bottom);
    }
    return { paragraph: reader.from + n, offset };
  }

  // The place of what is on screen: the first character at the top.
  function placeNow() {
    const start = screenStart();
    return { chapter: readChapter().index, paragraph: start.paragraph, offset: start.offset };
  }

  // The text on screen as a range, for listening from this page.
  function pageRange() {
    return { chapter: readChapter().index, from: screenStart(), to: screenEnd() };
  }

  // The paragraphs with a line on screen, as [first, last]; null when there is none.
  function onScreen() {
    let first;
    let after;
    if (look.mode === "pages") {
      first = firstEl((node) => lastOf(linePages(node)) >= reader.page);
      after = firstEl((node) => linePages(node)[0] > reader.page);
    } else {
      const top = topLine();
      const bottom = stage.getBoundingClientRect().bottom;
      first = firstEl((node) => node.getBoundingClientRect().bottom > top + 1);
      after = firstEl((node) => node.getBoundingClientRect().top >= bottom - 1);
    }
    return after > first ? [reader.from + first, reader.from + after - 1] : null;
  }

  // Shows a place: lays out its part unless that is on screen, then brings the line
  // holding its character to the page in view, or to the top of the scroll. Showing is
  // not moving: the caller says when the user has gone there.
  function showPlace(place) {
    const to = pullIn(reader.text.chapters, place);
    const chapter = reader.text.chapters[to.at];
    const part = Math.floor(to.paragraph / partSize(chapter.paragraphs.length));
    if (to.at !== reader.at || part !== reader.part) buildPart(to.at, part);
    const node = reader.els[to.paragraph - reader.from];
    if (!node) return;
    const length = chapter.paragraphs[to.paragraph].length;
    const drawn = length > 0 ? charBox(node, Math.min(to.offset, length - 1)) : null;
    if (look.mode === "pages") {
      reader.page = Math.min(drawn ? pageAt(drawn.left) : linePages(node)[0], reader.pages - 1);
      showPage();
      return;
    }
    const box = node.getBoundingClientRect();
    const down = drawn ? drawn.top - (lineHeightOf(node) - drawn.height) / 2 - box.top : 0;
    stage.scrollTop += box.top + Math.max(0, down) - topLine();
    ownTop = stage.scrollTop;
  }

  // Laid out anew (the window's size or a setting changed): the place stays (or the
  // voice, while it is followed), and none of this is a move by the user.
  function relayout() {
    layout();
    if (following()) followVoice();
    else if (restTimer === null) showPlace(reader.place);
    showChrome();
  }

  // --- moving in the reader ---------------------------------------------------------------

  // The user has moved: a page turn, a scroll come to rest, or a jump. The place on
  // screen becomes the reading place (the laptop hears of it a moment later), and the
  // reader stops following the voice: the audio goes on, and the floating window offers
  // the way back.
  function readerMoved() {
    clearTimeout(restTimer);
    restTimer = null;
    if (reader.hit) reader.hit.classList.remove("hit");
    reader.hit = null;
    reader.moved = true;
    reader.place = placeNow();
    ownTop = stage.scrollTop;
    if (reader.early) reader.earlyMoved = true; // also when it came back to the place held
    const { id, place } = reader;
    const held = getPlaces(id).reading;
    if (!held || held.chapter !== place.chapter || held.paragraph !== place.paragraph || held.offset !== place.offset) {
      // Before the laptop's places came, a move does not outrank a newer one it holds.
      putPlaces(id, readerMovedPlaces(getPlaces(id), place, Date.now(), reader.early));
      syncSoon(id);
    }
    if (L && L.id === id) setFollow("move");
    showChrome();
  }

  function settleReader() {
    if (reader && restTimer !== null) readerMoved();
  }

  // A jump: to a chapter, a bookmark, a search hit, or to where the slider was let go.
  function jumpTo(place, found = false) {
    showPlace(place);
    readerMoved();
    if (!found) return;
    reader.hit = reader.els[pullIn(reader.text.chapters, place).paragraph - reader.from] || null;
    if (reader.hit) reader.hit.classList.add("hit");
  }

  function turnPage(dir) {
    if (reader.page + dir >= 0 && reader.page + dir < reader.pages) reader.page += dir;
    else {
      const to = partBeside(dir);
      if (!to) return;
      buildPart(to.at, to.part);
      reader.page = dir > 0 ? 0 : reader.pages - 1;
    }
    showPage();
    readerMoved();
  }

  function turnPart(dir) {
    const to = partBeside(dir);
    if (!to) return;
    const more = to.at === reader.at;
    buildPart(to.at, more ? to.part : 0);
    if (more && dir < 0) {
      stage.scrollTop = stage.scrollHeight;
      ownTop = stage.scrollTop;
    } else showPlace({ chapter: readChapter().index, paragraph: reader.from, offset: 0 });
    readerMoved();
  }

  stage.addEventListener("click", (ev) => {
    if (!reader || ev.target.closest("button")) return;
    if (!getSelection().isCollapsed) return; // selecting text, not tapping
    if (reader.menu) return setMenu(false);
    if (look.mode !== "pages") return setMenu(true);
    const box = stage.getBoundingClientRect();
    const x = ev.clientX - box.left;
    // Thirds: back, the menu, forward. Anywhere: the next page (the menu has its button).
    if (look.tap === "anywhere") return turnPage(1);
    if (x >= box.width / 3 && x < (box.width * 2) / 3) setMenu(true);
    else turnPage(x < box.width / 3 ? -1 : 1);
  });

  stage.addEventListener(
    "touchstart",
    (ev) => {
      touch = ev.touches.length === 1 ? { x: ev.touches[0].clientX, y: ev.touches[0].clientY } : null;
    },
    { passive: true },
  );
  stage.addEventListener("touchend", (ev) => {
    const from = touch;
    touch = null;
    if (!from || !reader || look.mode !== "pages" || !getSelection().isCollapsed) return;
    const dx = ev.changedTouches[0].clientX - from.x;
    const dy = ev.changedTouches[0].clientY - from.y;
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < 1.5 * Math.abs(dy)) return;
    if (ev.cancelable) ev.preventDefault();
    turnPage(dx < 0 ? 1 : -1);
  });

  document.addEventListener("keydown", (ev) => {
    if (!reader || look.mode !== "pages" || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    if (document.querySelector("dialog[open]")) return;
    if (ev.target instanceof Element && ev.target.closest("input, select, textarea")) return;
    const dir = ev.key === "ArrowLeft" || ev.key === "PageUp" ? -1 : ev.key === "ArrowRight" || ev.key === "PageDown" ? 1 : 0;
    if (dir === 0) return;
    ev.preventDefault();
    turnPage(dir);
  });

  stage.addEventListener(
    "scroll",
    () => {
      if (!reader) return;
      if (look.mode === "pages") {
        if (stage.scrollLeft !== 0) stage.scrollLeft = 0;
        if (stage.scrollTop !== 0) stage.scrollTop = 0;
        return;
      }
      if (Math.abs(stage.scrollTop - ownTop) < 2) return; // the reader's own doing
      reader.moved = true;
      clearTimeout(restTimer);
      restTimer = setTimeout(readerMoved, REST_MS);
    },
    { passive: true },
  );

  new ResizeObserver(() => {
    if (reader && !readView.hidden) relayout();
  }).observe(stage);

  $("#read-prev").addEventListener("click", () => reader && turnPart(-1));
  $("#read-next").addEventListener("click", () => reader && turnPart(1));
  $("#read-page-prev").addEventListener("click", () => reader && turnPage(-1));
  $("#read-page-next").addEventListener("click", () => reader && turnPage(1));

  // --- the menu -----------------------------------------------------------------------------

  function setMenu(on) {
    reader.menu = on;
    $("#read-top").hidden = !on;
    $("#read-bottom").hidden = !on;
    $("#read-menu").setAttribute("aria-expanded", String(on));
    if (on) refreshReaderBook();
  }

  // The laptop renders on while the user reads: when the menu is shown it is asked again,
  // so the contents and the headphone know which chapters have audio by now.
  function refreshReaderBook() {
    const { id } = reader;
    api(bookPath(id)).then(
      (book) => {
        if (!reader || reader.id !== id) return;
        setReaderBook(book);
        showChrome();
      },
      () => {},
    );
  }

  function progressText(fraction, at) {
    return t("readProgress", { percent: percentOf(fraction), n: at + 1, total: reader.text.chapters.length });
  }

  // What is written around the text: the chapter's name, progress, the clock, the
  // bookmark control, and the listen bar.
  function showChrome() {
    const { text, at, place } = reader;
    const chapter = text.chapters[at];
    const paged = look.mode === "pages";
    const fraction = bookFraction(text.chapters, text.sizes, place);
    const progress = progressText(fraction, at);
    $("#read-back").href = readerFrom;
    $("#read-chapter").textContent = readName(chapter.index);
    const title = $("#read-title");
    title.hidden = !look.showTitle;
    title.textContent = readName(chapter.index) || " ";
    // With the listen bar in the row, the progress is the short one.
    const short = percentOf(fraction) + "%";
    $("#read-progress").textContent = L ? short : paged ? progress + " · " + (reader.page + 1) + " / " + reader.pages : progress;
    $("#read-page-prev").hidden = !paged;
    $("#read-page-next").hidden = !paged;
    if (!sliding) {
      slider.value = String(Math.round(fraction * SLIDER_STEPS));
      paintRange(slider);
      slider.setAttribute("aria-valuetext", progress);
      $("#read-slide-label").textContent = progress;
    }
    showClock();
    showMarks();
    showListenBar();
    showNote();
  }

  function showClock() {
    const box = $("#read-clock");
    box.hidden = !look.showClock;
    box.textContent = new Date().toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
  }

  function marksHere() {
    const range = onScreen();
    if (!range) return [];
    const chapter = readChapter().index;
    return shownMarks(readMarks(reader.id), reader.text.chapters).filter(
      (m) => m.chapter === chapter && m.paragraph >= range[0] && m.paragraph <= range[1],
    );
  }

  function showMarks() {
    const set = marksHere().length > 0;
    const toggle = $("#read-mark");
    toggle.classList.toggle("on", set);
    iconOnly(toggle, set ? "bookmarked" : "bookmark", t(set ? "readBookmarkRemove" : "readBookmarkAdd"));
    if (contentsBox.open) renderMarks();
  }

  function changeMarks(change) {
    const { id } = reader;
    writeMarks(id, change(readMarks(id), Date.now()));
    showMarks();
    clearTimeout(markTimer);
    markTimer = setTimeout(() => syncMarks(id), SEND_AFTER_MS);
  }

  $("#read-mark").addEventListener("click", () => {
    if (!reader) return;
    const here = marksHere();
    const place = placeNow();
    changeMarks((list, now) =>
      here.length > 0
        ? here.reduce((next, m) => removeMark(next, m.chapter, m.paragraph, now), list)
        : setMark(list, place.chapter, place.paragraph, now),
    );
  });

  $("#read-menu").addEventListener("click", () => reader && setMenu(!reader.menu));

  for (const box of readView.querySelectorAll("dialog")) closeOnTapOutside(box);

  // --- contents and bookmarks -------------------------------------------------------------

  function showTab(marks) {
    setSegs($("#read-tab-chapters").parentElement, marks ? "marks" : "chapters");
    $("#read-chapters").hidden = marks;
    $("#read-marks-box").hidden = !marks;
  }

  // Every chapter: each can be read; one with audio can also be listened to from its
  // start. Returns the row of the one on screen.
  function renderContents() {
    let current = null;
    $("#read-chapters").replaceChildren(
      ...reader.text.chapters.map((chapter, at) => {
        const li = el("li");
        const row = el("button", "row");
        row.type = "button";
        row.dataset.at = at;
        row.append(el("span", "", readName(chapter.index)));
        const listed = reader.meta.get(chapter.index);
        li.append(row);
        if (listed && listed.audio_seconds > 0) {
          const listen = el("button", "bare");
          listen.type = "button";
          listen.dataset.listen = chapter.index;
          iconOnly(listen, "listen", t("listenFromChapter"));
          li.append(listen);
        }
        if (at === reader.at) {
          li.classList.add("current");
          row.setAttribute("aria-current", "true");
          current = li;
        }
        return li;
      }),
    );
    return current;
  }

  function renderMarks() {
    const { id, text } = reader;
    const marks = shownMarks(readMarks(id), text.chapters);
    const chapters = new Map(text.chapters.map((c) => [c.index, c]));
    $("#read-marks-none").hidden = marks.length > 0;
    $("#read-marks").hidden = marks.length === 0;
    $("#read-marks").replaceChildren(
      ...marks.map((m) => {
        const li = el("li");
        const row = el("button", "row");
        row.type = "button";
        row.append(
          el("strong", "", readName(m.chapter)),
          el("span", "", excerpt(chapters.get(m.chapter).paragraphs[m.paragraph])),
          el("span", "num muted", new Date(m.created).toLocaleDateString(lang)),
        );
        const drop = el("button", "bare drop");
        drop.type = "button";
        iconOnly(drop, "trash", t("readBookmarkRemove"));
        for (const b of [row, drop]) {
          b.dataset.chapter = m.chapter;
          b.dataset.paragraph = m.paragraph;
        }
        li.append(row, drop);
        return li;
      }),
    );
  }

  function openContents() {
    const current = renderContents();
    renderMarks();
    showTab(false);
    contentsBox.showModal();
    if (current) current.scrollIntoView({ block: "center" });
  }

  $("#read-contents-open").addEventListener("click", () => reader && openContents());
  $("#read-tab-chapters").addEventListener("click", () => showTab(false));
  $("#read-tab-marks").addEventListener("click", () => showTab(true));

  $("#read-chapters").addEventListener("click", (ev) => {
    if (!reader) return;
    const listen = ev.target.closest("button[data-listen]");
    if (listen) {
      contentsBox.close();
      setMenu(false);
      listenChapter(Number(listen.dataset.listen));
      return;
    }
    const row = ev.target.closest("button[data-at]");
    const chapter = row && reader.text.chapters[Number(row.dataset.at)];
    if (!chapter) return;
    contentsBox.close();
    setMenu(false);
    jumpTo({ chapter: chapter.index, paragraph: 0, offset: 0 });
  });

  $("#read-marks").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-chapter]");
    if (!b || !reader) return;
    const chapter = Number(b.dataset.chapter);
    const paragraph = Number(b.dataset.paragraph);
    if (b.classList.contains("drop")) {
      changeMarks((list, now) => removeMark(list, chapter, paragraph, now));
      return;
    }
    contentsBox.close();
    setMenu(false);
    jumpTo({ chapter, paragraph, offset: 0 });
  });

  // --- search -------------------------------------------------------------------------------

  function hitRow(hit, n) {
    const li = el("li");
    const row = el("button", "row");
    row.type = "button";
    row.dataset.hit = n;
    const words = el("span");
    words.append(hit.before, el("mark", "", hit.match), hit.after); // strings become text, never HTML
    row.append(el("span", "muted small", readName(hit.chapter)), words);
    li.append(row);
    return li;
  }

  function runSearch() {
    clearTimeout(searchTimer);
    searchTimer = null;
    if (!reader) return;
    const asked = queryBox.value.trim();
    const { hits, more } = searchBook(reader.text.chapters, asked);
    reader.hits = hits;
    $("#read-search-note").textContent = !asked
      ? ""
      : hits.length === 0
        ? t("readSearchNone")
        : more
          ? t("readSearchMore", { n: fmt(SEARCH_MAX) })
          : t("readSearchCount", { n: fmt(hits.length) });
    $("#read-hits").hidden = hits.length === 0;
    $("#read-hits").replaceChildren(...hits.map(hitRow));
  }

  function searchSoon() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, SEARCH_AFTER_MS);
  }

  $("#read-search-open").addEventListener("click", () => {
    if (!reader) return;
    queryBox.placeholder = t("readSearchHint");
    queryBox.setAttribute("aria-label", t("readSearch"));
    $("#read-search").showModal();
    queryBox.select();
  });
  queryBox.addEventListener("input", (ev) => {
    if (!ev.isComposing) searchSoon();
  });
  queryBox.addEventListener("compositionend", searchSoon);
  queryBox.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || ev.isComposing) return;
    runSearch();
    queryBox.blur();
  });

  $("#read-hits").addEventListener("click", (ev) => {
    const row = ev.target.closest("button[data-hit]");
    const hit = row && reader && reader.hits[Number(row.dataset.hit)];
    if (!hit) return;
    $("#read-search").close();
    setMenu(false);
    jumpTo(hit, true);
  });

  // --- settings -----------------------------------------------------------------------------

  // Kept per browser in localStorage ("reader"), the same for every book, never sent.
  function showLook() {
    const colours = coloursOf(look, systemDark.matches);
    for (const name of Object.keys(Logic.READER_THEMES)) readView.classList.toggle("theme-" + name, name === colours.name);
    readView.classList.toggle("dark", colours.dark);
    readView.classList.toggle("light", !colours.dark);
    showBarColour();
    for (const box of $("#read-settings").querySelectorAll(".segs")) setSegs(box, look[box.querySelector("[data-look]").dataset.look]);
    for (const b of readView.querySelectorAll(".swatch")) b.setAttribute("aria-pressed", String(look.theme === b.dataset.value));
    for (const box of readView.querySelectorAll("[data-check]")) box.checked = Boolean(look[box.dataset.check]);
    $("#read-size-slider").value = String(look.size);
    paintRange($("#read-size-slider"));
    $("#read-size").textContent = String(look.size);
    $("#read-tap-hint").hidden = look.tap !== "anywhere";
    $("#read-night").setAttribute("aria-pressed", String(colours.night));
    // Keeping the screen on is the browser's to give. Where it cannot, the setting says so.
    const can = "wakeLock" in navigator;
    $("#read-awake").disabled = !can;
    if (!can) $("#read-awake").checked = false;
    $("#read-awake-none").hidden = can;
  }

  function setLook(change) {
    const kept = readJSON("reader");
    const chosen = { ...(kept && typeof kept === "object" ? kept : {}), ...look, ...change };
    look = validSettings(chosen);
    keep("reader", JSON.stringify(look));
    showLook();
    if (!reader) return;
    if (changesLayout(change) || "showTitle" in change) relayout();
    if (["speakerColours", "theme", "night", "followSystem"].some((key) => key in change)) repaintMarks();
    if ("awake" in change) keepAwake();
    showChrome();
  }

  $("#read-settings-open").addEventListener("click", () => {
    showLook();
    $("#read-settings").showModal();
  });
  $("#read-settings").addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-look]");
    if (!b) return;
    const key = b.dataset.look;
    // A background chosen by hand is what the user wants to see now.
    if (key === "theme") setLook({ theme: b.dataset.value, night: false, followSystem: false });
    else setLook({ [key]: b.dataset.value });
  });
  for (const box of readView.querySelectorAll("[data-check]")) {
    box.addEventListener("change", () => setLook({ [box.dataset.check]: box.checked }));
  }
  // The size: shown while the slider moves, applied when it is let go.
  $("#read-size-slider").addEventListener("input", (ev) => {
    $("#read-size").textContent = ev.target.value;
  });
  $("#read-size-slider").addEventListener("change", (ev) => setLook({ size: Number(ev.target.value) }));
  $("#read-night").addEventListener("click", () => {
    const night = coloursOf(look, systemDark.matches).night;
    setLook({ night: !night, followSystem: false });
  });
  systemDark.addEventListener("change", () => {
    showLook();
    repaintMarks();
  });

  // The marks are colours worked out from the page's: laid again when either changes.
  function repaintMarks() {
    painted.forEach((p) => paintParagraph(p, null));
    painted = new Set();
    paintMarks();
  }

  async function keepAwake() {
    const wanted = () => Boolean(reader) && look.awake && !document.hidden && "wakeLock" in navigator;
    if (!wanted()) {
      if (wakeLock) wakeLock.release().catch(() => {});
      wakeLock = null;
      return;
    }
    if (wakeLock || wakeAsked) return;
    wakeAsked = true;
    try {
      const lock = await navigator.wakeLock.request("screen");
      lock.addEventListener("release", () => {
        if (wakeLock === lock) wakeLock = null;
      });
      wakeLock = lock;
    } catch {
      // Refused (a battery saver, for one): reading goes on without it.
    }
    wakeAsked = false;
    if (wakeLock && !wanted()) keepAwake();
  }

  // --- the progress slider ------------------------------------------------------------------

  const slideTo = () => placeAtFraction(reader.text.chapters, reader.text.sizes, Number(slider.value) / SLIDER_STEPS);

  slider.addEventListener("input", () => {
    if (!reader) return;
    sliding = true;
    const to = pullIn(reader.text.chapters, slideTo());
    const progress = progressText(Number(slider.value) / SLIDER_STEPS, to.at);
    slider.setAttribute("aria-valuetext", progress);
    $("#read-slide-label").textContent = progress + " · " + readName(to.chapter);
  });
  function endSlide(drop) {
    if (!sliding || !reader) return;
    sliding = false;
    if (drop) showChrome();
    else jumpTo(slideTo());
  }
  for (const type of ["change", "pointerup", "touchend"]) slider.addEventListener(type, () => endSlide(false));
  for (const type of ["pointercancel", "touchcancel", "blur"]) slider.addEventListener(type, () => endSlide(true));

  // --- opening and leaving the reader -------------------------------------------------------

  let readerFrom = "#/"; // where the reader's back link goes: the view it was opened from

  // Opens the reader at a place, or brings it to one: not a move by the user.
  function openAt(place) {
    clearTimeout(restTimer);
    restTimer = null;
    const { chapter, paragraph, offset } = pullIn(reader.text.chapters, place);
    showPlace({ chapter, paragraph, offset });
    // The place asked for, not the start of its page: laid out anew (right after the first
    // opening, say), the page with this very character is shown again.
    reader.place = { chapter, paragraph, offset };
    showChrome();
  }

  async function showRead(id) {
    stopPolling();
    const seq = ++viewSeq;
    const hash = "#/read/" + id;
    if (reader && reader.id === id && !readView.hidden) {
      // On screen already (the language was changed): only what is around the text.
      showTurns();
      showChrome();
      return;
    }
    // The laptop's places come with the book, or a moment later: a slow laptop must not
    // hold the page back.
    const synced = syncPlaces(id).then(
      () => true,
      () => false,
    );
    let answered = false;
    synced.then(() => (answered = true)); // before the race below sees it
    const [book, text] = await Promise.all([api(bookPath(id)), loadText(id)]);
    await Promise.race([synced, wait(1500)]);
    if (seq !== viewSeq || location.hash !== hash) return;
    rerender = () => showRead(id);
    leaveReader(); // another book's, if the address was changed by hand
    show("read", book.title);
    reader = { id, text, at: -1, part: -1, from: 0, els: [], lines: new Map(), page: 0, pages: 1, pitch: 1 };
    Object.assign(reader, { place: null, moved: false, menu: false, hit: null, hits: [], follow: null, note: null });
    setReaderBook(book);
    rememberChapters(book);
    markOpened(id);
    showLook();
    setMenu(false);
    const atVoice = voiceWanted === id && L && L.id === id;
    voiceWanted = null;
    // Opened before the laptop answered (not at the voice, which is this device's own
    // live place): moves made until it answers are "early" (see readerMovedPlaces). A
    // laptop that never answers ends that after a while.
    const opened = reader;
    opened.early = !answered && !atVoice;
    opened.earlyMoved = false;
    opened.heard = false;
    if (opened.early) setTimeout(() => (opened.early = false), EARLY_MAX_MS);
    const places = getPlaces(id);
    const first = { chapter: text.chapters[0].index, paragraph: 0, offset: 0 };
    openAt((atVoice ? places.listening : places.reading || places.listening) || first);
    // What an early move is measured from: the place, and the start of the page it is on
    // (moves are stored as page starts, which may lie in the paragraph before).
    opened.start = [opened.place, placeNow()];
    // The book is being heard: follow the voice when it is on screen (or when asked to
    // go to it), else offer the way back to it.
    if (L && L.id === id) {
      adoptText();
      const onPage = L.mark && inRange(pageRange(), L.index, L.mark.point);
      reader.follow = followAfter(null, atVoice || onPage ? "listen" : "move", Date.now());
      paintMarks();
      if (atVoice) followVoice();
      showFloat();
    }
    // A newer reading place that the laptop gives only now: the reader goes there (see
    // readingHeard), unless an exchange of the run already brought it while early.
    synced.then((ok) => {
      opened.early = false;
      readingHeard(opened, ok);
    });
    syncMarks(id);
    keepAwake();
    clearInterval(clockTimer);
    clockTimer = setInterval(() => reader && showClock(), 20000);
    stage.focus({ preventScroll: true });
    if (pendingListen === id) {
      pendingListen = null;
      listenResume();
    }
  }

  // The reader is left for another view. Called while its text is still on screen.
  function leaveReader() {
    if (!reader) return;
    settleReader();
    const { id } = reader;
    for (const timer of [markTimer, searchTimer, floatTimer]) clearTimeout(timer);
    clearInterval(clockTimer);
    for (const box of readView.querySelectorAll("dialog[open]")) box.close();
    $("#read-top").hidden = true;
    $("#read-bottom").hidden = true;
    $("#float").hidden = true;
    $("#listen-note").hidden = true;
    sliding = false;
    reader = null;
    painted = new Set();
    // No book's text stays in a view that is not shown.
    for (const node of [pageBox, $("#read-chapters"), $("#read-marks"), $("#read-hits")]) node.replaceChildren();
    queryBox.value = "";
    $("#read-search-note").textContent = "";
    keepAwake();
    syncPlaces(id).catch(() => {});
    syncMarks(id);
  }

  // The page goes to the background, or away: the same, in requests that outlive it.
  function pageHidden() {
    if (reader) {
      settleReader();
      syncPlaces(reader.id, true).catch(() => {});
      if (marksToSend(readMarks(reader.id)).length > 0) syncMarks(reader.id, true);
    }
    if (L) saveListen("push", true);
  }
  window.addEventListener("pagehide", pageHidden);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pageHidden();
    keepAwake();
  });

  // --- listening ------------------------------------------------------------------------------

  // One voice for the whole page: the chapter being heard plays in #listen-audio, inside
  // the reader or under the other views (the mini bar). While the reader shows the book
  // being heard, the line being read is marked (and in a long line its sentence) and the
  // pages follow it; a reading move stops following, and a window floating over the page
  // offers "Back to the voice" and "Listen from this page" (decisions 2, 3 and 5).
  const audio = $("#listen-audio");
  const panel = $("#listen-panel");
  // The session, null when nothing is heard: {id, title, book, index, lines, paragraphs,
  // model, mark, key, restore, saved, blocked, failed}. restore: {at, play} until the
  // chapter's audio has loaded (the place to start from). blocked: {chapter, state} when
  // playing stopped at a chapter without audio.
  let L = null;
  let listenSeq = 0;
  let lastSave = 0;
  let lastPush = 0;
  let floatTimer = null;
  let waitTimer = null;
  let noteTimer = null;
  let pendingTimer = null;
  let scrubbing = false;
  let rate = validRate(Number(localStorage.getItem("rate")) || 1);
  const SAVE_EVERY_MS = 3000;
  const PUSH_EVERY_MS = 30000;
  const WAIT_MS = 8000; // how often a chapter being rendered is asked after
  const SLEEP_MINUTES = [15, 30, 45, 60];

  const following = () => Boolean(reader && L && L.id === reader.id && reader.follow && reader.follow.mode === "following");
  const playTime = () => (L && L.restore ? L.restore.at : audio.currentTime || 0);
  const playsNow = () => Boolean(L) && (L.restore ? L.restore.play : !audio.paused && !audio.ended);
  const audioLength = () =>
    Number.isFinite(audio.duration) && audio.duration > 0 && !(L && L.restore) ? audio.duration : L && L.lines ? L.lines.seconds || 0 : 0;
  const chapterOf = (book, index) => (book ? book.chapters.find((c) => c.index === index) : undefined);

  function speakerName(id) {
    if (!id || id === "narrator" || !L || !L.lines) return t("narrator");
    const names = L.lines.names || {};
    return id
      .split("+")
      .map((x) => names[x] || x)
      .join("+");
  }

  // A chapter's paragraphs: the reader's text when it is held (the numbering is the same),
  // else the text the lines came with.
  function textOf(id, index, lines) {
    const text = texts.get(id);
    const chapter = text && text.chapters.find((c) => c.index === index);
    if (chapter) return chapter.paragraphs;
    return Array.isArray(lines.paragraphs) ? lines.paragraphs.map((p) => String(p ?? "")) : [];
  }

  // The reader's text came: the marks are cut by it from now on.
  function adoptText() {
    if (!L || !L.lines) return;
    L.paragraphs = textOf(L.id, L.index, L.lines);
    L.model = listenModel(L.lines.runs, L.paragraphs);
    L.key = "";
    L.mark = null;
    listenTick();
  }

  async function fetchLines(id, index) {
    const lines = await api(bookPath(id) + "/chapters/" + index + "/lines");
    if (!lines || !Array.isArray(lines.runs) || typeof lines.signature !== "string") throw new HttpError(502);
    return lines;
  }

  async function freshBook(id) {
    try {
      const book = await api(bookPath(id));
      if (reader && reader.id === id) setReaderBook(book);
      return book;
    } catch (err) {
      if (err.status === 401) fail(err);
      return null;
    }
  }

  // Starts hearing a chapter at a second. follow: the reader (when it shows the book)
  // follows the voice from now on.
  async function startListening(id, index, at, opts = {}) {
    const { play = true, follow = true } = opts;
    const seq = ++listenSeq;
    let book = opts.book || (L && L.id === id ? L.book : null) || (reader && reader.id === id ? reader.book : null);
    let lines = opts.lines || null;
    try {
      if (!book) book = await api(bookPath(id));
      if (!lines) lines = await fetchLines(id, index);
    } catch (err) {
      if (seq !== listenSeq) return;
      if (err.status === 401) return fail(err);
      const c = chapterOf(book, index);
      if (err.status === 404 && c) sayWhy(id, index, audioState(book, { ...c, audio_seconds: null }));
      else sayWhy(id, index, null, errorText(err));
      return;
    }
    if (seq !== listenSeq) return;
    if (L && L.id !== id) listenStop();
    else if (L) saveListen("push");
    clearTimeout(waitTimer);
    clearTimeout(pendingTimer);
    const paragraphs = textOf(id, index, lines);
    L = {
      id,
      title: book.title,
      book,
      index,
      lines,
      paragraphs,
      model: listenModel(lines.runs, paragraphs),
      mark: null,
      key: "",
      restore: { at: Math.max(0, at), play },
      saved: null,
      blocked: null,
      failed: false,
    };
    ++listenSeq; // anything still asking for the old chapter is over
    if (reader && reader.id === id) {
      reader.note = null;
      clearTimeout(noteTimer);
      reader.follow = followAfter(reader.follow, follow ? "listen" : "move", Date.now());
      if (follow && reader.follow.mode === "away") reader.follow = followAfter(null, "listen", Date.now());
    }
    loadAudio();
    mediaMeta();
    paintMarks();
    showFloat();
    if (reader) showChrome();
    showMini();
    if (panel.open) showPanel();
    if (lines.pending) schedulePending();
  }

  // Asks for the chapter's audio; the place is restored once its length is known.
  function loadAudio() {
    const { id, index, lines } = L;
    L.failed = false;
    $("#panel-error").hidden = true;
    audio.onloadedmetadata = () => {
      audio.onloadedmetadata = null;
      if (!L || L.id !== id || L.index !== index || !L.restore) return;
      const start = L.restore;
      L.restore = null;
      // A length not known (NaN, Infinity, 0) must not turn the place into 0:00.
      const to = restoreTarget(start.at, audio.duration, L.lines.seconds);
      if (to > 0) audio.currentTime = to;
      L.saved = Math.round(to * 100) / 100;
      if (start.play) letPlay();
      notePlaying();
      showPlayState();
      listenTick();
    };
    audio.defaultPlaybackRate = rate;
    audio.src = bookPath(id) + "/chapters/" + index + "/audio?v=" + encodeURIComponent(lines.signature);
    audio.playbackRate = rate;
  }

  // Plays. When the browser refuses (a page in the background may not start audio by
  // itself), what is shown follows what the audio really does.
  function letPlay() {
    audio.play().catch(() => {
      notePlaying();
      showPlayState();
    });
  }

  function listenPlay() {
    if (!L) return;
    if (L.blocked) return checkBlocked(true);
    if (!L.restore) letPlay();
    else if (L.failed) {
      L.restore.play = true;
      loadAudio(); // the audio did not come: ask again
    } else L.restore.play = true;
    notePlaying();
    showPlayState();
  }

  function listenPause() {
    if (!L) return;
    if (L.restore) L.restore.play = false;
    audio.pause();
    notePlaying();
    showPlayState();
  }

  const listenToggle = () => (playsNow() ? listenPause() : listenPlay());

  // A seek goes back into the chapter that played out: playing no longer waits at its
  // end for the next chapter (it stops there again, and waits again, if it plays out).
  function seekTo(time) {
    if (!L || !L.lines) return;
    unblock();
    const to = Math.max(0, Math.min(time, audioLength() - 0.1));
    if (L.restore) {
      L.restore.at = to;
      saveListen("now");
    } else audio.currentTime = to;
    listenTick();
  }

  // Ends listening: the place is kept, the lock screen cleared.
  function listenStop() {
    if (!L) return;
    saveListen("push");
    ++listenSeq;
    for (const timer of [waitTimer, pendingTimer]) clearTimeout(timer);
    audio.onloadedmetadata = null;
    L = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    setSleep("off");
    advancing = false;
    playingSince = null;
    if (panel.open) panel.close();
    if (reader) {
      reader.follow = null;
      paintMarks();
      showFloat();
      showChrome();
    }
    showMini();
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = "none";
    }
  }

  // --- what is marked, and following it ---------------------------------------------------

  // Called as the audio moves: marks what is read now and keeps it in view.
  function listenTick() {
    if (!L || !L.lines) return;
    const mark = markAt(L.model, L.lines.runs, playTime());
    const key = markKey(mark);
    if (key !== L.key) {
      L.key = key;
      L.mark = mark;
      paintMarks();
      followVoice();
    }
    if (reader) showListenBar();
    if (panel.open) showPanel();
  }

  // Cuts the paragraphs the mark touches into pieces at fixed points and colours them.
  // Only backgrounds change: the text keeps its layout and its page breaks.
  function paintMarks() {
    if (!reader || reader.at < 0) return;
    const mark = L && L.id === reader.id && readChapter().index === L.index ? L.mark : null;
    const want = markedParagraphs(mark);
    for (const p of new Set([...painted, ...want])) paintParagraph(p, want.has(p) ? mark : null);
    painted = new Set([...want].filter((p) => reader.els[p - reader.from]));
  }

  // With speaker colours on, a character's lines are washed in that character's colour, the
  // one of the avatar; the narrator keeps the accent's.
  function litColours(who) {
    const { dark, background, text } = coloursOf(look, systemDark.matches);
    const own = look.speakerColours && who && who !== "narrator";
    const wash = own ? getComputedStyle(readView).getPropertyValue("--" + castName(who)).trim() : ACCENT_SOFT[dark ? "dark" : "light"];
    return markColours({ dark, paper: background, ink: text }, wash);
  }

  function paintParagraph(p, mark) {
    const node = reader.els[p - reader.from];
    if (!node) return;
    const text = readChapter().paragraphs[p] ?? "";
    if (!mark) {
      if (node.childNodes.length !== 1 || node.firstChild.nodeType !== Node.TEXT_NODE) node.textContent = text;
      return;
    }
    const pieces = piecesOf(L.model.cuts.get(p), text.length, mark, p);
    const lit = litColours(mark.speaker);
    node.replaceChildren(
      ...pieces.map((piece) => {
        const words = text.slice(piece.from, piece.to);
        if (!piece.lit) return document.createTextNode(words);
        const span = el("span", "lit" + piece.lit, words);
        span.style.setProperty("--lit", piece.lit === 2 ? lit.now : lit.line);
        return span;
      }),
    );
  }

  // While following: the chapter being heard is laid out, and the place the voice is at
  // (shared out over the line by time) is kept in view. Pages: the page that holds it,
  // turned when the voice reaches the next one (measured where the text is drawn).
  // Scroll: the marked line in a fixed band in the upper third. Never while a scroll by
  // the user has not come to rest: it would pull the text from under the finger.
  function followVoice() {
    if (!following() || !L.mark || restTimer !== null) return;
    const to = pullIn(reader.text.chapters, { chapter: L.index, paragraph: L.mark.point.paragraph, offset: L.mark.point.offset });
    const chapter = reader.text.chapters[to.at];
    if (chapter.index !== L.index) return; // the text has no such chapter
    const part = Math.floor(to.paragraph / partSize(chapter.paragraphs.length));
    if (to.at !== reader.at || part !== reader.part) buildPart(to.at, part);
    const node = reader.els[to.paragraph - reader.from];
    if (!node) return;
    const length = chapter.paragraphs[to.paragraph].length;
    const box = length > 0 ? charBox(node, Math.min(to.offset, length - 1)) : null;
    if (look.mode === "pages") {
      const page = Math.min(box ? pageAt(box.left) : linePages(node)[0], reader.pages - 1);
      if (page !== reader.page) {
        reader.page = page;
        showPage();
      }
    } else {
      const rect = box || node.getBoundingClientRect();
      const lineTop = stage.scrollTop + rect.top - stage.getBoundingClientRect().top;
      const target = bandScroll(lineTop, stage.scrollTop, stage.clientHeight);
      if (target !== null) {
        stage.scrollTop = target;
        ownTop = stage.scrollTop;
      }
    }
    reader.place = placeNow();
    showChrome();
  }

  function setFollow(event) {
    if (!reader || !L || L.id !== reader.id) return;
    reader.follow = followAfter(reader.follow, event, Date.now());
    showFloat();
  }

  // The floating window: over the page (never part of its layout), open for a few
  // seconds after a reading move, then a headphone bubble at the edge.
  function showFloat() {
    clearTimeout(floatTimer);
    const box = $("#float");
    const f = reader && L && L.id === reader.id ? reader.follow : null;
    const away = Boolean(f && f.mode === "away");
    box.hidden = !away;
    if (!away) return;
    $("#float-open").hidden = f.float !== "open";
    $("#float-bubble").hidden = f.float !== "bubble";
    if (f.float === "open") floatTimer = setTimeout(() => setFollow("shrink"), floatLeft(f, Date.now()) + 20);
  }

  // "Back to the voice": following again, and the reading place joins the voice.
  function backToVoice() {
    if (!reader || !L || L.id !== reader.id) return;
    clearTimeout(restTimer); // a scroll still settling is not a move away from the voice
    restTimer = null;
    reader.follow = followAfter(reader.follow, "listen", Date.now());
    showFloat();
    if (L.mark) followVoice();
    else {
      const heard = getPlaces(L.id).listening;
      if (heard) openAt(heard);
    }
    L.saved = null;
    saveListen("push");
  }

  $("#float-back").addEventListener("click", backToVoice);
  $("#float-here").addEventListener("click", () => listenHere(true));

  // The bubble: a tap opens the choices again; it can be dragged up and down its edge,
  // and to the other edge.
  const bubble = $("#float-bubble");
  let drag = null;
  bubble.addEventListener("pointerdown", (ev) => {
    drag = { y: ev.clientY, x: ev.clientX, top: bubble.offsetTop, moved: false };
    bubble.setPointerCapture(ev.pointerId);
  });
  bubble.addEventListener("pointermove", (ev) => {
    if (!drag) return;
    const dy = ev.clientY - drag.y;
    if (Math.abs(dy) + Math.abs(ev.clientX - drag.x) > 6) drag.moved = true;
    if (!drag.moved) return;
    const max = readView.clientHeight - bubble.offsetHeight - 8;
    bubble.style.top = Math.min(Math.max(8, drag.top + dy), Math.max(8, max)) + "px";
  });
  bubble.addEventListener("pointerup", (ev) => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (moved) {
      bubble.classList.toggle("left", ev.clientX < readView.clientWidth / 2);
      return;
    }
    setFollow("bubble");
  });
  bubble.addEventListener("pointercancel", () => {
    drag = null;
  });

  // --- where listening starts -------------------------------------------------------------

  // The headphone (listenHere): from the first line that starts on this page, or on at the listening
  // place's exact second when that is on screen. fromPage: "Listen from this page" (the
  // listening place is not resumed).
  // Another book is being heard: whether this one takes its place (and is still on screen).
  async function askReplace(id) {
    return (await ask(t("listenReplace", { title: L.title }), t("shelfListen"))) && Boolean(reader) && reader.id === id;
  }

  async function listenHere(fromPage = false) {
    if (!reader) return;
    settleReader();
    const id = reader.id;
    if (L && L.id !== id && !(await askReplace(id))) return;
    const chapter = readChapter();
    const range = pageRange();
    // The voice is on this page already: follow it, and play.
    if (L && L.id === id && L.index === chapter.index && L.mark && !L.blocked && inRange(range, L.index, L.mark.point)) {
      setFollow("listen");
      listenPlay();
      return;
    }
    const meta = reader.meta.get(chapter.index) || { index: chapter.index, audio_seconds: null, attributed: false };
    const state = audioState(reader.book, meta);
    if (state.kind === "empty") {
      const next = chapterBeside(reader.book.chapters, chapter.index, 1);
      return next ? listenChapter(next.index, false) : undefined;
    }
    if (state.kind !== "play") return sayWhy(id, chapter.index, state);
    let lines = L && L.id === id && L.index === chapter.index ? L.lines : null;
    if (!lines) {
      try {
        lines = await fetchLines(id, chapter.index);
      } catch (err) {
        if (err.status === 401) return fail(err);
        return sayWhy(id, chapter.index, err.status === 404 ? audioState(reader.book, { ...meta, audio_seconds: null }) : null, errorText(err));
      }
    }
    if (!reader || reader.id !== id) return;
    const model = L && L.lines === lines ? L.model : listenModel(lines.runs, chapter.paragraphs);
    const s = startFrom(model, lines.runs, range, fromPage ? null : getPlaces(id).listening);
    if (s.how === "next") {
      const next = chapterBeside(reader.book.chapters, chapter.index, 1);
      return next ? listenChapter(next.index, false) : undefined;
    }
    if (L && L.lines === lines) {
      seekTo(s.at);
      setFollow("listen");
      listenPlay();
      return;
    }
    await startListening(id, chapter.index, s.at, { lines, book: reader.book });
  }

  // From a chapter's start (the contents' "Listen from this chapter").
  async function listenChapter(index, question = true) {
    if (!reader) return;
    const id = reader.id;
    if (question && L && L.id !== id && !(await askReplace(id))) return;
    const meta = reader.meta.get(index);
    const state = meta ? audioState(reader.book, meta) : { kind: "unrendered", offer: false };
    if (state.kind !== "play") return sayWhy(id, index, state);
    await startListening(id, index, 0, { book: reader.book });
  }

  // The continue card's Listen: on at the listening place, the reader following.
  async function listenResume() {
    if (!reader) return;
    const id = reader.id;
    if (L && L.id === id) {
      backToVoice();
      listenPlay();
      return;
    }
    const heard = getPlaces(id).listening;
    const meta = heard && reader.meta.get(heard.chapter);
    if (!meta) return listenHere();
    if (L && !(await askReplace(id))) return;
    const state = audioState(reader.book, meta);
    if (state.kind !== "play") return sayWhy(id, heard.chapter, state);
    let lines = null;
    let at = heard.seconds;
    if (at === null) {
      try {
        lines = await fetchLines(id, heard.chapter);
      } catch (err) {
        if (err.status === 401) return fail(err);
        return sayWhy(id, heard.chapter, null, errorText(err));
      }
      const run = lines.runs.find((r) => Logic.paragraphOf(r.key) >= heard.paragraph);
      at = run ? run.start : 0;
    }
    await startListening(id, heard.chapter, at, { lines, book: reader.book });
  }

  $("#read-listen").addEventListener("click", () => {
    setMenu(false);
    listenHere();
  });

  // --- a chapter without audio ------------------------------------------------------------

  // Says why a chapter cannot be played (in the reader of its book), with what can be
  // done: "render this next", Studio, or waiting while it is rendered (then it plays).
  function sayWhy(id, chapter, state, error = "") {
    if (!reader || reader.id !== id) return;
    reader.note = { chapter, state: state || { kind: "error" }, error };
    showNote();
    clearTimeout(noteTimer);
    if (state && waitsByItself(state)) noteTimer = setTimeout(() => checkNote(id, chapter), WAIT_MS);
  }

  async function checkNote(id, chapter) {
    if (!reader || reader.id !== id || !reader.note || reader.note.chapter !== chapter) return;
    const book = await freshBook(id);
    if (!reader || reader.id !== id || !reader.note || reader.note.chapter !== chapter) return;
    const c = chapterOf(book, chapter);
    if (!c) return;
    const state = audioState(book, c);
    if (state.kind === "play") {
      reader.note = null;
      showNote();
      return startListening(id, chapter, 0, { book });
    }
    reader.note.state = state;
    showNote();
    if (waitsByItself(state)) noteTimer = setTimeout(() => checkNote(id, chapter), WAIT_MS);
  }

  // Playing went on to a chapter without audio: it stops there and says why. While that
  // chapter is rendered or queued, it goes on by itself once the audio is there.
  function block(chapter, state) {
    L.blocked = { chapter, state, closed: false };
    showNote();
    showPlayState();
    showMini();
    clearTimeout(waitTimer);
    if (waitsByItself(state)) waitTimer = setTimeout(() => checkBlocked(false), WAIT_MS);
  }

  // Playing no longer waits for the chapter it stopped at.
  function unblock() {
    if (!L || !L.blocked) return;
    L.blocked = null;
    clearTimeout(waitTimer);
    showNote();
    showPlayState();
    showMini();
  }

  async function checkBlocked(asked) {
    if (!L || !L.blocked) return;
    const { id } = L;
    const { chapter } = L.blocked;
    const book = await freshBook(id);
    if (!L || L.id !== id || !L.blocked || L.blocked.chapter !== chapter) return;
    if (book) L.book = book;
    const c = chapterOf(L.book, chapter);
    if (!c) return;
    const state = audioState(L.book, c);
    if (state.kind === "play") return startListening(id, chapter, 0, { book: L.book, follow: following() });
    L.blocked = { chapter, state, closed: L.blocked.closed && !asked };
    showNote();
    clearTimeout(waitTimer);
    if (waitsByItself(state)) waitTimer = setTimeout(() => checkBlocked(false), WAIT_MS);
  }

  const NOTE_KEYS = {
    rendering: "audioRendering",
    queued: "audioQueued",
    unrendered: "audioUnrendered",
    unanalysed: "audioUnanalysed",
    analysing: "audioAnalysing",
    approval: "audioApproval",
    empty: "audioUnrendered",
  };

  function currentNote() {
    if (!reader) return null;
    if (reader.note) return reader.note;
    return L && L.id === reader.id && L.blocked && !L.blocked.closed ? L.blocked : null;
  }

  function showNote() {
    const box = $("#listen-note");
    const note = currentNote();
    box.hidden = !note;
    if (!note) return;
    const meta = reader.meta.get(note.chapter);
    const name = meta ? chapterName(meta) : "";
    const s = note.state;
    let words = note.error || t(NOTE_KEYS[s.kind] || "audioUnrendered", { name });
    if (!note.error && s.kind === "unanalysed" && reader.book.attribution) {
      const cost = analysisCost(reader.book.chapters, reader.book.attribution.model);
      if (cost.peak > 0) words += " " + estimateText(cost);
      // Not the one now chosen: say so.
      if (reader.book.attribution.other_model) words += " " + modelLine(reader.book.attribution.model);
    }
    $("#note-text").textContent = words;
    $("#note-next").hidden = !(s.kind === "unrendered" && s.offer);
    $("#note-next").disabled = false;
    const studio = $("#note-studio");
    studio.hidden = !["unanalysed", "analysing", "approval", "unrendered"].includes(s.kind);
    studio.href = "#/studio/" + reader.id;
  }

  $("#note-close").addEventListener("click", () => {
    if (!reader) return;
    clearTimeout(noteTimer);
    if (reader.note) reader.note = null;
    else if (L && L.blocked) L.blocked.closed = true;
    showNote();
  });

  // "Render this next" for the chapter the note is about; then it waits for the audio.
  $("#note-next").addEventListener("click", async (ev) => {
    const note = currentNote();
    if (!note || !reader) return;
    const id = reader.id;
    ev.target.disabled = true;
    try {
      const render = await api(bookPath(id) + "/chapters/" + note.chapter + "/render-next", { method: "POST" });
      if (render && reader && reader.id === id) reader.book.render = render;
      if (L && L.id === id && render) L.book.render = render;
    } catch (err) {
      if (err.status === 401) return fail(err);
      note.error = errorText(err);
      showNote();
      return;
    }
    if (!reader || reader.id !== id) return;
    const meta = reader.meta.get(note.chapter);
    const state = meta ? audioState(reader.book, meta) : { kind: "queued" };
    if (L && L.blocked === note) {
      L.blocked.state = state;
      showNote();
      clearTimeout(waitTimer);
      waitTimer = setTimeout(() => checkBlocked(false), WAIT_MS);
    } else sayWhy(id, note.chapter, waitsByItself(state) ? state : { kind: "queued" });
  });

  // --- saving the listening place ---------------------------------------------------------

  // how: "tick" while playing (written at most every 3 s, the laptop told at most every
  // 30 s), "now" after a seek, "push" to tell the laptop at once. While the reader
  // follows the voice, both places move together; else only the listening place.
  function saveListen(how, keepalive = false) {
    if (!L || !L.lines) return;
    const loaded = L.restore || (audio.readyState >= 1 && !audio.ended);
    if (loaded && !(how === "tick" && Date.now() - lastSave < SAVE_EVERY_MS)) {
      lastSave = Date.now();
      const time = playTime();
      const seconds = Math.round(time * 100) / 100;
      if (L.saved !== seconds) {
        const runs = L.lines.runs;
        const run = runs[Math.max(0, runAt(runs, time))];
        const spot = run ? runSpot(run, L.paragraphs) : { paragraph: 0, offset: 0 };
        setPlace(L.id, following() ? "both" : "listening", { chapter: L.index, paragraph: spot.paragraph, offset: spot.offset, seconds });
        L.saved = seconds;
      }
    }
    if (how === "push" || Date.now() - lastPush >= PUSH_EVERY_MS) {
      lastPush = Date.now();
      syncPlaces(L.id, keepalive).catch(() => {});
    }
  }

  // --- the sleep timer ----------------------------------------------------------------------

  let sleep = null; // {until, minutes} or {end: true}; not kept when the page reloads
  let sleepTick = null;
  let playingSince = null; // when the playing that goes on now began; null once it stopped
  let advancing = false; // a chapter ended, and the next is being opened to play on

  function notePlaying() {
    if (!advancing && !playsNow()) playingSince = null;
    else if (playingSince === null) playingSince = Date.now();
  }

  function showSleepLeft() {
    const left = $("#panel-sleep-left");
    if (!sleep) left.textContent = "";
    else if (sleep.end) left.textContent = t("sleepAtChapterEnd");
    else left.textContent = t("sleepLeft", { time: minSec(Math.max(0, Math.ceil((sleep.until - Date.now()) / 1000))) });
  }

  function renderSleep() {
    const box = $("#panel-sleep");
    if (box.dataset.lang !== lang) {
      box.dataset.lang = lang;
      box.replaceChildren(
        option("off", t("sleepOff")),
        ...SLEEP_MINUTES.map((n) => option(String(n), t("sleepMinutes", { n }))),
        option("end", t("sleepChapterEnd")),
      );
    }
    box.value = !sleep ? "off" : sleep.end ? "end" : String(sleep.minutes);
    showSleepLeft();
  }

  function setSleep(choice) {
    clearInterval(sleepTick);
    sleepTick = null;
    const minutes = Number(choice);
    if (choice === "end") sleep = { end: true };
    else if (SLEEP_MINUTES.includes(minutes)) sleep = { until: Date.now() + minutes * 60000, minutes };
    else sleep = null;
    // A browser slows timers in a background tab, so the audio's events check too.
    if (sleep && sleep.until) sleepTick = setInterval(checkSleep, 1000);
    renderSleep();
  }

  // Pauses when a timed sleep is up; when nothing played at that time it is over without
  // stopping anything.
  function checkSleep() {
    if (!sleep || !sleep.until) return;
    if (Date.now() < sleep.until) return showSleepLeft();
    const stop = playingSince !== null && playingSince <= sleep.until;
    if (stop && (advancing || audio.ended)) return showSleepLeft();
    setSleep("off");
    if (stop) listenPause();
  }

  $("#panel-sleep").addEventListener("change", (ev) => setSleep(ev.target.value));

  // --- audio events ---------------------------------------------------------------------------

  audio.addEventListener("timeupdate", () => {
    if (!L) return;
    checkSleep();
    listenTick();
    saveListen("tick");
    if (!$("#mini").hidden) showMini();
  });
  audio.addEventListener("seeked", () => {
    listenTick();
    saveListen("now");
  });
  audio.addEventListener("durationchange", () => listenTick());
  audio.addEventListener("play", () => {
    advancing = false;
    notePlaying();
    showPlayState();
    checkSleep();
  });
  audio.addEventListener("pause", () => {
    notePlaying();
    showPlayState();
    saveListen("push");
  });
  // The audio did not come, or broke off: the place is kept, and Play asks again.
  audio.addEventListener("error", () => {
    if (!L || !audio.error || !audio.getAttribute("src")) return;
    const at = playTime();
    L.restore = { at, play: false };
    L.failed = true;
    notePlaying();
    saveListen("push");
    $("#panel-error").hidden = false;
    showPlayState();
  });
  // A chapter played out: the next one plays on, or playing stops at a chapter without
  // audio and says why (it no longer skips ahead).
  audio.addEventListener("ended", async () => {
    if (!L || L.restore) return;
    const { id, index } = L;
    const rest = Boolean(sleep && (sleep.end || Date.now() >= sleep.until));
    if (rest) setSleep("off");
    advancing = !rest;
    notePlaying();
    const book = await freshBook(id);
    if (!L || L.id !== id || L.index !== index || !audio.ended) return;
    if (book) L.book = book;
    const next = chapterBeside(L.book.chapters, index, 1);
    const state = next ? audioState(L.book, next) : null;
    if (next && state.kind === "play") {
      await startListening(id, next.index, 0, { play: !rest, follow: following(), book: L.book });
      advancing = false;
      notePlaying();
      return;
    }
    advancing = false;
    notePlaying();
    showPlayState();
    if (next) block(next.index, state);
  });

  function showPlayState() {
    const on = playsNow();
    for (const id of ["#bar-toggle", "#mini-toggle", "#panel-toggle"]) setPlay($(id), on);
    if ("mediaSession" in navigator && L) navigator.mediaSession.playbackState = on ? "playing" : "paused";
    if (reader) showListenBar();
  }

  // --- the listen bar, the mini bar and the lock screen -----------------------------------

  // In the reader's bottom row (it never moves the page breaks): play/pause, who speaks,
  // how far into the chapter. For another book being heard: its title and "go to it".
  function showListenBar() {
    const bar = $("#listen-bar");
    bar.hidden = !L;
    if (!L || !reader) return;
    const mine = L.id === reader.id;
    $("#bar-goto").hidden = mine;
    const who = L.mark ? L.mark.speaker : "narrator";
    const words = !mine ? t("listenOther", { title: L.title }) : L.blocked ? t("miniWaiting") : speakerName(who);
    $("#bar-text").textContent = words;
    $("#listen-bar").classList.toggle("other", !mine);
    paintAvatar($("#bar-avatar"), who, speakerName(who));
    const length = audioLength();
    $("#bar-time").textContent = clock(playTime()) + " / " + clock(length);
    const share = length > 0 ? Math.min(1, playTime() / length) : 0;
    $("#bar-line").value = share;
    const open = $("#bar-open");
    open.setAttribute("aria-label", (mine ? t("listenControls") : t("miniOpen")) + ": " + words);
    open.title = t("listenRing", { n: Math.round(share * 100) });
  }

  function showMini() {
    const mini = $("#mini");
    const on = Boolean(L) && shown in TAB_OF && shown !== "error";
    mini.hidden = !on;
    document.body.classList.toggle("has-mini", on);
    if (!on) return;
    $("#mini-title").textContent = L.title;
    const c = chapterOf(L.book, L.index);
    const who = L.mark ? L.mark.speaker : "narrator";
    paintAvatar($("#mini-avatar"), who, speakerName(who));
    $("#mini-open").setAttribute("aria-label", t("miniOpen") + ": " + L.title);
    const length = audioLength();
    $("#mini-line").value = length > 0 ? Math.min(1, playTime() / length) : 0;
    $("#mini-meta").textContent = L.blocked ? t("miniWaiting") : (c ? chapterName(c) + " · " : "") + clock(playTime());
    setPlay($("#mini-toggle"), playsNow());
  }

  // Opens the reader of the book being heard, at the voice.
  function goToVoice() {
    if (!L) return;
    voiceWanted = L.id;
    go("#/read/" + L.id);
  }

  $("#mini-open").addEventListener("click", goToVoice);
  $("#mini-toggle").addEventListener("click", listenToggle);
  $("#mini-close").addEventListener("click", listenStop);
  $("#bar-toggle").addEventListener("click", listenToggle);
  $("#bar-goto").addEventListener("click", goToVoice);
  $("#bar-open").addEventListener("click", () => {
    if (!L) return;
    if (reader && L.id !== reader.id) return goToVoice();
    openPanel();
  });

  function mediaMeta() {
    if (!("mediaSession" in navigator) || !L || typeof MediaMetadata !== "function") return;
    const c = chapterOf(L.book, L.index);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: c ? chapterName(c) : L.title, artist: L.title });
    } catch {
      /* not this browser */
    }
  }

  if ("mediaSession" in navigator) {
    const actions = {
      play: listenPlay,
      pause: listenPause,
      stop: listenStop,
      seekbackward: () => seekTo(playTime() - 15),
      seekforward: () => seekTo(playTime() + 15),
    };
    for (const [action, run] of Object.entries(actions)) {
      try {
        navigator.mediaSession.setActionHandler(action, () => run());
      } catch {
        /* an action this browser does not know */
      }
    }
  }

  // --- the listen panel -----------------------------------------------------------------------

  function openPanel() {
    if (!L) return;
    renderSleep();
    closeFlag();
    showPanel();
    panel.showModal();
  }

  function showPanel() {
    if (!L) return;
    const c = chapterOf(L.book, L.index);
    $("#panel-chapter").textContent = c ? chapterName(c) : "";
    $("#panel-book").textContent = L.title;
    $("#panel-pending").hidden = !(L.lines && L.lines.pending);
    $("#panel-error").hidden = !L.failed;
    const length = audioLength();
    const time = playTime();
    const seek = $("#panel-seek");
    seek.max = String(length);
    $("#panel-total").textContent = clock(length);
    if (!scrubbing) {
      seek.value = String(time);
      seek.setAttribute("aria-valuetext", clock(time));
      $("#panel-elapsed").textContent = clock(time);
    }
    showParts(length, scrubbing ? Number(seek.value) : time);
    showSpoken(time);
    const runs = L.lines ? L.lines.runs : [];
    setPlay($("#panel-toggle"), playsNow());
    $("#panel-next-line").disabled = lineAfter(runs, time) === null;
    $("#panel-prev-line").disabled = lineBefore(runs, time) === null;
    $("#panel-flag").disabled = runAt(runs, time) < 0;
    const pos = L.book.chapters.findIndex((x) => x.index === L.index);
    $("#panel-prev-chapter").disabled = !chapterBeside(L.book.chapters, L.index, -1);
    $("#panel-next-chapter").disabled = !chapterBeside(L.book.chapters, L.index, 1);
    $("#panel-progress").textContent = t("playBookProgress", { n: pos + 1, total: L.book.chapters.length });
    $("#panel-rate").value = String(rate);
    paintRange($("#panel-rate"));
    $("#panel-rate-reset").textContent = rateText(rate);
    showSleepLeft();
  }

  // The progress, cut where the speaker changes.
  function showParts(length, time) {
    const box = $("#panel-parts");
    const of = L.id + "|" + L.index + "|" + (L.lines ? L.lines.signature : "") + "|" + Math.round(length);
    if (box.dataset.of !== of) {
      box.dataset.of = of;
      const parts = stretches(L.lines ? L.lines.runs : [], length);
      box.replaceChildren(
        ...["", "done"].map((name) => {
          const row = el("div", name);
          row.append(
            ...parts.map((share) => {
              const piece = el("span");
              piece.style.flexGrow = String(share);
              return piece;
            }),
          );
          return row;
        }),
      );
    }
    box.style.setProperty("--done", (length > 0 ? Math.min(100, (time / length) * 100) : 0).toFixed(2) + "%");
  }

  // The line spoken now, large under its speaker, and the ones around it: a tap goes there.
  let beats = { of: null, list: [], at: -1 };
  function showSpoken(time) {
    const lines = L.lines;
    if (beats.of !== lines) beats = { of: lines, list: lines ? beatsOf(lines.runs) : [], at: -1 };
    const { list } = beats;
    const at = Math.max(0, beatAt(list, time));
    beats.at = at;
    const beat = list[at];
    const who = beat ? beat.speaker : "narrator";
    const name = speakerName(who);
    paintAvatar($("#panel-avatar"), who, name);
    $("#panel-who").textContent = name;
    const say = $("#panel-line");
    const words = beat ? beat.text : "";
    if (say.textContent !== words) {
      say.textContent = words;
      say.scrollTop = 0;
    }
    for (const [id, i] of [["#line-before", at - 1], ["#line-after", at + 1]]) {
      $(id).textContent = list[i] ? list[i].text : "";
      $(id).disabled = !list[i];
    }
  }
  for (const [id, step] of [["#line-before", -1], ["#line-after", 1]]) {
    $(id).addEventListener("click", () => {
      const to = beats.list[beats.at + step];
      if (!L || !to) return;
      seekTo(to.from + Logic.LINE_NUDGE);
      setFollow("listen");
    });
  }

  $("#panel-toggle").addEventListener("click", listenToggle);
  $("#panel-back15").addEventListener("click", () => seekTo(playTime() - 15));
  $("#panel-fwd15").addEventListener("click", () => seekTo(playTime() + 15));
  $("#panel-prev-line").addEventListener("click", () => {
    if (!L || !L.lines) return;
    const r = lineBefore(L.lines.runs, playTime());
    if (r !== null) seekTo(L.lines.runs[r].start + Logic.LINE_NUDGE);
    setFollow("listen");
  });
  $("#panel-next-line").addEventListener("click", () => {
    if (!L || !L.lines) return;
    const r = lineAfter(L.lines.runs, playTime());
    if (r !== null) seekTo(L.lines.runs[r].start + Logic.LINE_NUDGE);
    setFollow("listen");
  });

  // Another chapter from the panel: it plays if it has audio, else says why.
  function panelChapter(step) {
    if (!L) return;
    const c = chapterBeside(L.book.chapters, L.index, step);
    if (!c) return;
    const state = audioState(L.book, c);
    if (state.kind === "play") startListening(L.id, c.index, 0, { play: playsNow(), follow: following(), book: L.book });
    else {
      panel.close();
      sayWhy(L.id, c.index, state);
    }
  }
  $("#panel-prev-chapter").addEventListener("click", () => panelChapter(-1));
  $("#panel-next-chapter").addEventListener("click", () => panelChapter(1));

  const scrub = $("#panel-seek");
  scrub.addEventListener("input", () => {
    scrubbing = true;
    $("#panel-elapsed").textContent = clock(Number(scrub.value));
    if (L) showParts(audioLength(), Number(scrub.value));
  });
  function endScrub(drop) {
    if (!scrubbing) return;
    scrubbing = false;
    if (drop) showPanel();
    else seekTo(Number(scrub.value));
  }
  for (const type of ["change", "pointerup", "touchend"]) scrub.addEventListener(type, () => endScrub(false));
  for (const type of ["pointercancel", "touchcancel", "blur"]) scrub.addEventListener(type, () => endScrub(true));

  // Speed: 0.75× to 2× in 0.05 steps (decision 10); a tap on the value goes back to 1×.
  function setRate(value) {
    rate = validRate(value);
    audio.defaultPlaybackRate = rate;
    audio.playbackRate = rate;
    keep("rate", String(rate));
    $("#panel-rate").value = String(rate);
    paintRange($("#panel-rate"));
    $("#panel-rate-reset").textContent = rateText(rate);
  }
  $("#panel-rate").addEventListener("input", (ev) => setRate(Number(ev.target.value)));
  $("#panel-rate-reset").addEventListener("click", () => setRate(1));
  $("#panel-stop").addEventListener("click", listenStop);

  // --- flagging a line --------------------------------------------------------------------

  let flagRun = null;

  function closeFlag() {
    $("#flag-box").hidden = true;
    flagRun = null;
  }

  // A new take of the line, or another speaker for a quote in it.
  function openFlag() {
    if (!L || !L.lines) return;
    const run = L.lines.runs[runAt(L.lines.runs, playTime())];
    if (!run) return;
    listenPause();
    flagRun = run;
    $("#flag-text").textContent = run.text;
    $("#flag-done").hidden = true;
    $("#flag-retake").disabled = false;
    const units = run.units.filter((u) => u.kind !== "narration" || u.fixed);
    const lines = L.lines;
    const speakers = Array.isArray(lines.speakers) ? lines.speakers : [];
    $("#flag-units").replaceChildren(
      ...units.map((u) => {
        const box = el("label", "flag-unit");
        const select = el("select");
        for (const sid of ["narrator", ...speakers]) {
          const o = option(sid, speakerName(sid));
          o.selected = sid === u.speaker || (sid === "narrator" && !speakers.includes(u.speaker) && !u.speaker.includes("+"));
          select.append(o);
        }
        if (u.speaker.includes("+")) {
          const o = option("", speakerName(u.speaker));
          o.selected = true;
          o.disabled = true;
          select.prepend(o);
        }
        select.onchange = () => sendFlag({ unit: u.key, speaker: select.value }, select);
        box.append(el("span", "", t("flagSpeaker")), select);
        return box;
      }),
    );
    const box = $("#flag-box");
    box.hidden = false;
    box.scrollIntoView({ block: "nearest", behavior: smooth() }); // it opens under the last button
  }

  async function sendFlag(body, control) {
    if (!L) return;
    const { id, index } = L;
    control.disabled = true;
    try {
      await api(bookPath(id) + "/chapters/" + index + "/flag", { method: "POST", body });
    } catch (err) {
      control.disabled = false;
      if (err.status === 401) return fail(err);
      $("#flag-done").hidden = false;
      $("#flag-done").textContent = errorText(err);
      return;
    }
    $("#flag-done").textContent = t("flagDone");
    $("#flag-done").hidden = false;
    if (L && L.id === id && L.index === index) {
      L.lines.pending = true;
      showPanel();
      schedulePending();
    }
  }

  $("#panel-flag").addEventListener("click", openFlag);
  $("#flag-retake").addEventListener("click", (ev) => {
    if (flagRun) sendFlag({ unit: flagRun.key }, ev.currentTarget); // not the icon in it
  });

  // New audio is being made for this chapter (a flag): asked after until it is there, then
  // swapped in at the same second, playing on if it was playing.
  function schedulePending() {
    clearTimeout(pendingTimer);
    if (!L) return;
    const { id, index } = L;
    pendingTimer = setTimeout(async () => {
      if (!L || L.id !== id || L.index !== index) return;
      let lines;
      try {
        lines = await fetchLines(id, index);
      } catch {
        return schedulePending();
      }
      if (!L || L.id !== id || L.index !== index) return;
      if (lines.signature !== L.lines.signature) {
        const at = playTime();
        const play = playsNow();
        L.lines = lines;
        adoptText();
        L.restore = { at, play };
        loadAudio();
      } else L.lines.pending = lines.pending;
      if (panel.open) showPanel();
      if (L.lines.pending) schedulePending();
    }, 5000);
  }

  // --- routing ------------------------------------------------------------------------------

  let currentHash = null;

  async function route() {
    stopPolling();
    answer(false); // the question was about the page that is left
    settleReader(); // where the user got to is the reading place for the next view
    let hash = location.hash || "#/";
    // Addresses of the page before the tabs.
    const old = /^#\/book\/([0-9a-f]{12})(\/read|\/play\/\d{1,6}|\/cast|\/voices)?$/.exec(hash);
    if (old) {
      hash = !old[2] ? "#/studio/" + old[1] : old[2] === "/cast" || old[2] === "/voices" ? "#/studio/" + old[1] + old[2] : "#/read/" + old[1];
      history.replaceState(null, "", hash);
    }
    const tab = tabOfHash(hash);
    if (tab) tabAt[tab] = hash;
    else if (currentHash !== null && tabOfHash(currentHash)) readerFrom = currentHash;
    currentHash = hash;
    try {
      let m;
      if ((m = new RegExp("^#/read/" + BOOK_HASH + "$").exec(hash))) await showRead(m[1]);
      else if ((m = new RegExp("^#/studio/" + BOOK_HASH + "/(cast|voices)$").exec(hash)))
        await (m[2] === "cast" ? showCast(m[1]) : showVoices(m[1]));
      else if ((m = new RegExp("^#/studio/" + BOOK_HASH + "$").exec(hash))) await showProduction(m[1]);
      else if (hash === "#/studio") await showStudio();
      else if (hash === "#/me/models") await showModels();
      else if (hash === "#/me") await showMe();
      else await showShelf();
    } catch (err) {
      fail(err);
    }
  }

  // Pairing link from the QR code: https://<laptop>:8443/#pair=<token>. The fragment never
  // reaches the server. Handled on load (pairToken, taken out above) and on hashchange
  // (the link opened in a tab that already shows the page).
  async function navigate() {
    let token = pairToken;
    pairToken = null;
    if (location.hash.startsWith("#pair=")) {
      const m = /^#pair=([A-Za-z0-9_-]{32,256})$/.exec(location.hash);
      token = m ? m[1] : null;
      history.replaceState(null, "", "/");
      if (!token) return showPair(t("pairWrong"));
    }
    if (token === "") return showPair(t("pairWrong"));
    if (token) {
      show("loading");
      if (!(await pair(token))) return;
    }
    route();
  }

  window.addEventListener("hashchange", navigate);

  applyStaticText();
  showTheme();
  setRate(rate);
  show("loading");
  navigate();
}

if (typeof document === "undefined") module.exports = Logic;
else startPage();
