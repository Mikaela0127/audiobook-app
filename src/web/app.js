// Phone UI: pairing, Library, Book, Cast, Voices, Player, Reader. Plain DOM, no framework, no
// build step. All server text (titles, chapter names, book text) is inserted with
// textContent, never as HTML.
"use strict";

(() => {
  // A pairing link carries the token in the fragment (#pair=...). Take it out of the
  // address bar and history before anything else runs, valid or not.
  let pairToken = null;
  if (location.hash.startsWith("#pair=")) {
    const m = /^#pair=([A-Za-z0-9_-]{32,256})$/.exec(location.hash);
    pairToken = m ? m[1] : ""; // "" = a pairing link that is not valid
    history.replaceState(null, "", "/");
  }

  const $ = (sel) => document.querySelector(sel);
  const views = ["loading", "pair", "library", "book", "cast", "voices", "play", "read", "error"];
  let lang = pickLanguage();
  let rerender = () => {};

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
    const text = table[key] ?? window.I18N.en[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : ""));
  }

  function applyStaticText() {
    document.documentElement.lang = lang;
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll("[data-i18n-label]").forEach((el) => {
      el.setAttribute("aria-label", t(el.dataset.i18nLabel));
    });
    $("#lang").value = lang;
  }

  // --- server -----------------------------------------------------------------------

  class HttpError extends Error {
    constructor(status, code) {
      super(code || String(status));
      this.status = status;
      this.code = code;
    }
  }

  // keepalive: the request outlives the page (a position sent as the page is hidden).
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

  function errorText(err) {
    if (err.code === "network") return t("err.network");
    if (err.code && window.I18N.en["err." + err.code]) return t("err." + err.code);
    if (err.status === 404) return t("err.notfound");
    return t("err.generic", { status: err.status });
  }

  // --- views ------------------------------------------------------------------------

  // back: [href, i18n key] for the back link, or null on top-level views.
  function show(name, heading, back = null) {
    // First, while its text is still on screen: the reader measures where the user is.
    if (name !== "read") leaveReader();
    views.forEach((v) => {
      $("#view-" + v).hidden = v !== name;
    });
    $("#heading").textContent = heading ?? t("appTitle");
    const link = $("#back");
    link.hidden = !back;
    if (back) {
      link.href = back[0];
      link.textContent = t(back[1]);
    }
    document.title = heading ?? t("appTitle");
    document.body.classList.toggle("in-player", name === "play");
    document.body.classList.toggle("in-reader", name === "read");
    if (name !== "book" && name !== "voices" && name !== "play") stopPolling();
    if (name !== "voices") stopAudio();
    if (name !== "play") leavePlayer();
  }

  // Each render gets a number; a response for an older render is dropped.
  let viewSeq = 0;

  // While attribution runs, the book view refreshes itself.
  let pollTimer = null;
  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  function fail(err) {
    if (err.status === 401) {
      showPair();
      return;
    }
    $("#error-msg").textContent = errorText(err);
    show("error");
  }

  const fmt = (n) => Number(n).toLocaleString(lang);

  // --- pairing ----------------------------------------------------------------------

  function showPair(message = "") {
    rerender = () => showPair(message);
    $("#pair-msg").textContent = message;
    show("pair");
  }

  async function pair(token) {
    try {
      await api("/api/pair", { method: "POST", body: { token } });
      return true;
    } catch (err) {
      showPair(err.status === 401 ? t("pairWrong") : err.status === 429 ? t("pairWait") : t("pairFailed"));
      return false;
    }
  }

  $("#pair-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const input = $("#pair-token");
    const token = input.value.trim();
    input.value = "";
    if (token && (await pair(token))) route();
  });

  // --- queue ------------------------------------------------------------------------

  let queue = null;

  function renderQueue() {
    document.querySelectorAll("[data-queue]").forEach((box) => {
      box.hidden = !queue;
      if (!queue) return;
      const jobs = t("queueJobs", { queued: queue.jobs.queued, running: queue.jobs.running });
      box.querySelector(".queue-state").textContent =
        (queue.paused ? t("queuePaused") : t("queueRunning")) + jobs;
      box.classList.toggle("paused", queue.paused);
      const button = box.querySelector(".queue-toggle");
      button.textContent = queue.paused ? t("resume") : t("pause");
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

  // --- library ----------------------------------------------------------------------

  async function showLibrary() {
    const [{ books }] = await Promise.all([api("/api/books"), loadQueue()]);
    rerender = showLibrary;
    const list = $("#books");
    list.replaceChildren(
      ...books.map((book) => {
        const li = document.createElement("li");
        const a = document.createElement("a");
        a.href = "#/book/" + encodeURIComponent(book.id);
        const title = document.createElement("strong");
        title.textContent = book.title;
        const meta = document.createElement("span");
        meta.className = "muted";
        meta.textContent =
          t("chapterCount", { n: fmt(book.chapter_count) }) + " · " + t("stage." + book.stage);
        a.append(title, meta);
        li.append(a);
        return li;
      })
    );
    list.hidden = books.length === 0;
    $("#books-empty").hidden = books.length > 0;
    show("library");
  }

  $("#upload-input").addEventListener("change", async (ev) => {
    const input = ev.target;
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    const msg = $("#upload-msg");
    const label = input.closest("label");
    label.classList.add("busy");
    input.disabled = true;
    msg.textContent = t("uploading");
    const title = file.name.replace(/\.txt$/i, "");
    try {
      const { id } = await api("/api/books", {
        method: "POST",
        body: file,
        headers: { "X-Book-Title": encodeURIComponent(title), "Content-Type": "text/plain" },
      });
      msg.textContent = "";
      location.hash = "#/book/" + encodeURIComponent(id);
    } catch (err) {
      if (err.status === 401) return fail(err);
      msg.textContent = errorText(err);
    } finally {
      label.classList.remove("busy");
      input.disabled = false;
    }
  });

  // --- book -------------------------------------------------------------------------

  async function showBook(id) {
    stopPolling();
    const seq = ++viewSeq;
    const [book, , server, late] = await withPosition(id, [
      api("/api/books/" + encodeURIComponent(id)),
      loadQueue(),
    ]);
    if (seq !== viewSeq || location.hash !== "#/book/" + id) return; // the user moved on
    rerender = () => showBook(id);
    renderContinue(id, book, newestPosition(id, server));
    // Not in time, and this browser has no position to send and hear the laptop's by:
    // the link is drawn when the answer does come.
    if (server === undefined && !readMirror(id)) {
      late.then((pos) => {
        if (pos && seq === viewSeq && location.hash === "#/book/" + id) renderContinue(id, book, newestPosition(id, pos));
      });
    }
    // One the laptop has not heard of yet goes to it. The answer may be a newer one set
    // on the phone, when the laptop's own position did not come in time for the link:
    // then it is asked by sending the mirror again, also when it has had it before.
    if (server === undefined) told.delete(id);
    pushPosition(id).then((newer) => {
      if (newer && seq === viewSeq && location.hash === "#/book/" + id) renderContinue(id, book, newer);
    });
    $("#book-stage").textContent = t("stage." + book.stage);
    $("#book-count").textContent = fmt(book.chapter_count);
    $("#book-chars").textContent = fmt(book.chars);
    $("#book-split").hidden = book.split !== "none";
    const sel = pickState(id, book);
    $("#chapters").replaceChildren(
      ...book.chapters.map((ch, pos) => {
        const li = document.createElement("li");
        let name = document.createElement("span");
        name.textContent =
          ch.kind === "preamble" ? t("preamble") : ch.kind === "whole" ? t("wholeBook") : ch.title;
        name.classList.toggle("done", ch.attributed);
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
            if (!ev.target.closest("a")) toggle();
          });
          li.addEventListener("keydown", (ev) => {
            if (ev.key === " " || ev.key === "Enter") {
              ev.preventDefault();
              toggle();
            }
          });
          const wrap = document.createElement("span");
          wrap.className = "pick";
          const num = document.createElement("span");
          num.className = "num";
          num.textContent = String(pos + 1);
          wrap.append(num, name);
          name = wrap;
        }
        const size = document.createElement("span");
        size.className = "muted";
        size.textContent = t("charCount", { n: fmt(ch.chars) });
        if (ch.audio_seconds > 0) {
          const listen = document.createElement("a");
          listen.className = "listen";
          listen.href = "#/book/" + id + "/play/" + ch.index;
          listen.textContent = "▶ " + clock(ch.audio_seconds);
          li.append(name, listen);
        } else {
          li.append(name, size);
        }
        return li;
      })
    );
    renderAttribution(id, book);
    renderRender(id, book);
    show("book", book.title, ["#/", "back"]);
    const a = book.attribution;
    const r = book.render.job;
    if (a.state === "queued" || a.state === "running" || r.state === "queued" || r.state === "running")
      schedulePoll(id);
  }

  // A failed poll (the phone lost the network for a moment) tries again later instead
  // of replacing the page with an error.
  function schedulePoll(id) {
    stopPolling();
    pollTimer = setTimeout(() => {
      if (location.hash !== "#/book/" + id) return;
      showBook(id).catch((err) => {
        if (err.status === 401) fail(err);
        else if (location.hash === "#/book/" + id) schedulePoll(id);
      });
    }, 4000);
  }

  const cny = (x) => Number(x).toFixed(x >= 10 ? 1 : 2);
  const hhmm = (iso) => new Date(iso).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });

  // Which chapters the user is choosing for analysis, kept across the page's refreshes.
  let pick = null;
  function pickState(id, book) {
    if (!pick || pick.id !== id) {
      const chosen = book.attribution.selection;
      pick = {
        id,
        scope: chosen ? "pick" : "all",
        chosen: new Set(chosen || []),
        offpeak: book.attribution.offpeak,
      };
    }
    return pick;
  }

  async function startAttribution(id, sel) {
    await api("/api/books/" + encodeURIComponent(id) + "/attribution", {
      method: "POST",
      body: {
        action: "start",
        chapters: sel.scope === "pick" ? [...sel.chosen].sort((x, y) => x - y) : null,
        offpeak: sel.offpeak,
      },
    });
    await showBook(id);
  }

  function attribError(code) {
    return code && window.I18N.en["aerr." + code] ? t("aerr." + code) : t("aerr.internal");
  }

  function renderAttribution(id, book) {
    const a = book.attribution;
    const sel = pickState(id, book);
    const total = a.chapters_total;
    const vars = { done: fmt(a.chapters_done), total: fmt(total) };
    const state = $("#attrib-state");
    state.textContent =
      a.state === "failed"
        ? t("attrib.failed", { error: attribError(a.error) })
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
      const codes = [...new Set(a.failed.map((f) => attribError(f.code)))].join(t("listSep"));
      failed.textContent = t("attribFailedChapters", { n: fmt(a.failed.length), codes });
    }

    // The estimate covers what the current choice would still analyse.
    const left = book.chapters.filter(
      (c) => !c.attributed && (sel.scope === "all" || sel.chosen.has(c.index))
    );
    const chars = left.reduce((n, c) => n + c.chars, 0);
    const peak = (chars / 1000) * a.cny_per_1k_chars_peak;
    const parts = [];
    if (a.cost_cny > 0) parts.push(t("attribCost", { cny: cny(a.cost_cny) }));
    if (chars > 0) parts.push(t("attribEstimate", { peak: cny(peak), offpeak: cny(peak / 2) }));
    $("#attrib-cost").textContent = parts.join(t("listSep"));

    const offpeak = $("#attrib-offpeak");
    offpeak.checked = sel.offpeak;
    offpeak.onchange = async () => {
      sel.offpeak = offpeak.checked;
      if (active) await startAttribution(id, sel); // a running job reads it before each request
    };
    $("#attrib-peak").textContent = a.peak_now
      ? t("peakNow", { time: hhmm(a.peak_ends) })
      : t("offpeakNow");
    const scope = $("#attrib-scope");
    scope.value = sel.scope;
    scope.disabled = active;
    scope.onchange = () => {
      sel.scope = scope.value;
      rerender();
    };
    const range = $("#attrib-range");
    range.hidden = sel.scope !== "pick" || active;
    range.onsubmit = (ev) => {
      ev.preventDefault();
      const n = book.chapters.length;
      const from = Math.max(1, Math.min(n, Number($("#attrib-from").value) || 1));
      const to = Math.max(from, Math.min(n, Number($("#attrib-to").value) || n));
      for (let pos = from - 1; pos < to; pos++) sel.chosen.add(book.chapters[pos].index);
      rerender();
    };
    $("#attrib-clear").onclick = () => {
      sel.chosen.clear();
      rerender();
    };
    const picked = $("#attrib-picked");
    picked.hidden = sel.scope !== "pick";
    picked.textContent = t("attribPicked", { n: fmt(sel.chosen.size) });

    const button = $("#attrib-toggle");
    const nothingChosen = sel.scope === "pick" && sel.chosen.size === 0;
    button.hidden = !active && left.length === 0 && !nothingChosen;
    button.disabled = !active && sel.scope === "pick" && sel.chosen.size === 0;
    button.textContent = active
      ? t("attribStop")
      : a.chapters_done > 0 || a.failed.length > 0
        ? t("attribContinue")
        : t("attribStart");
    button.onclick = async () => {
      button.disabled = true;
      try {
        if (active) {
          await api("/api/books/" + encodeURIComponent(id) + "/attribution", {
            method: "POST",
            body: { action: "stop" },
          });
          await showBook(id);
        } else {
          await startAttribution(id, sel);
        }
      } catch (err) {
        fail(err);
      } finally {
        button.disabled = false;
      }
    };

    const link = $("#cast-link");
    link.hidden = a.chapters_done === 0;
    link.href = "#/book/" + id + "/cast";
    link.textContent = t("castLink");
    const voicesLink = $("#voices-link");
    voicesLink.hidden = a.chapters_done === 0;
    voicesLink.href = "#/book/" + id + "/voices";
    voicesLink.textContent = t("voicesLink");
  }

  // --- cast -------------------------------------------------------------------------

  function castItem(c) {
    const li = document.createElement("li");
    const who = document.createElement("div");
    who.className = "who";
    const name = document.createElement("strong");
    name.textContent = c.name;
    const lines = document.createElement("span");
    lines.className = "muted";
    lines.textContent = t("castLines", { n: fmt(c.lines) });
    who.append(name, lines);
    li.append(who);
    if (c.aliases.length) {
      const aliases = document.createElement("div");
      aliases.className = "aliases";
      aliases.textContent = c.aliases.join(t("listSep"));
      li.append(aliases);
    }
    const traits = [c.gender, c.age_band]
      .filter((x) => x && x !== "unknown")
      .map((x) => t("trait." + x));
    if (traits.length) {
      const el = document.createElement("div");
      el.className = "traits";
      el.textContent = traits.join(" · ");
      li.append(el);
    }
    if (c.voice) {
      const voice = document.createElement("div");
      voice.className = "voice";
      voice.textContent = c.voice;
      li.append(voice);
    }
    return li;
  }

  const MAIN_CAST = 15;

  let castShown = null;

  async function showCast(id) {
    const seq = ++viewSeq;
    const [book, cast] = await Promise.all([
      api("/api/books/" + encodeURIComponent(id)),
      api("/api/books/" + encodeURIComponent(id) + "/cast"),
    ]);
    if (seq !== viewSeq || location.hash !== "#/book/" + id + "/cast") return;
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
    show("cast", t("castTitle") + " · " + book.title, ["#/book/" + id, "backBook"]);
  }

  // --- voices -----------------------------------------------------------------------

  const player = new Audio();
  let playing = null; // the play button whose clip is playing
  function stopAudio() {
    player.pause();
    if (playing) playing.textContent = playing.dataset.label;
    playing = null;
  }
  player.addEventListener("ended", () => {
    stopAudio();
    refreshIfStale();
  });
  player.addEventListener("error", () => {
    if (playing) playing.textContent = t("voicePlayFailed");
    playing = null;
    refreshIfStale();
  });

  function voiceError(code) {
    return code && window.I18N.en["verr." + code] ? t("verr." + code) : t("verr.tts_error");
  }

  function scheduleVoicePoll(id) {
    stopPolling();
    pollTimer = setTimeout(() => {
      if (location.hash !== "#/book/" + id + "/voices") return;
      showVoices(id).catch((err) => {
        if (err.status === 401) fail(err);
        else if (location.hash === "#/book/" + id + "/voices") scheduleVoicePoll(id);
      });
    }, 4000);
  }

  async function voicePost(id, path, body) {
    return api("/api/books/" + encodeURIComponent(id) + "/voices" + path, { method: "POST", body });
  }

  function candidateBox(id, member, round, c) {
    const box = document.createElement("div");
    box.className = "cand";
    const chosen = member.chosen && member.chosen.round === round.round && member.chosen.n === c.n;
    box.classList.toggle("chosen", Boolean(chosen));
    const play = document.createElement("button");
    play.type = "button";
    play.dataset.label = "▶ " + c.n;
    play.textContent = play.dataset.label;
    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "pick";
    pick.textContent = chosen ? t("voiceChosen") : t("voicePick");
    if (!c.ready) {
      play.disabled = pick.disabled = true;
      const note = document.createElement("span");
      note.className = "muted";
      note.textContent = c.failed ? voiceError(c.failed) : t("voiceWaiting");
      box.append(play, note);
      return box;
    }
    const base = "/api/books/" + encodeURIComponent(id) + "/voices/" + member.slot + "/" + round.round + "/" + c.n;
    play.onclick = () => {
      const again = playing === play;
      stopAudio();
      if (again) {
        refreshIfStale();
        return;
      }
      playing = play;
      play.textContent = "■ " + c.n;
      player.src = base + "/line.wav";
      player.play().catch(() => {
        if (playing === play) {
          play.textContent = t("voicePlayFailed");
          playing = null;
          refreshIfStale();
        }
      });
    };
    pick.onclick = async () => {
      pick.disabled = true;
      try {
        await voicePost(id, "/pick", { character: member.id, round: round.round, n: c.n });
        await showVoices(id, true);
      } catch (err) {
        pick.disabled = false;
        fail(err);
      }
    };
    box.append(play, pick);
    return box;
  }

  function voiceItem(id, member) {
    const li = document.createElement("li");
    const who = document.createElement("div");
    who.className = "who";
    const name = document.createElement("strong");
    name.textContent = member.narrator ? t("narrator") : member.name;
    who.append(name);
    if (member.chosen) {
      const tag = document.createElement("span");
      tag.className = "chosen-tag";
      tag.textContent = t("voiceChosenTag", { round: member.chosen.round, n: member.chosen.n });
      who.append(tag);
    }
    li.append(who);
    if (member.voice) {
      const desc = document.createElement("div");
      desc.className = "desc";
      desc.textContent = member.voice;
      li.append(desc);
    }
    for (const round of member.rounds) {
      const box = document.createElement("div");
      box.className = "round";
      const label = document.createElement("div");
      label.className = "round-label";
      label.textContent = round.description
        ? t("voiceRoundOwn", { round: round.round, text: round.description })
        : t("voiceRound", { round: round.round });
      const cands = document.createElement("div");
      cands.className = "cands";
      cands.append(...round.candidates.map((c) => candidateBox(id, member, round, c)));
      box.append(label, cands);
      li.append(box);
    }
    if (member.rounds.length) {
      const more = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = t("voiceDescribe");
      const area = document.createElement("textarea");
      area.maxLength = 300;
      area.placeholder = t("voiceDescribeHint");
      area.addEventListener("input", () => {
        if (!area.value.trim()) refreshIfStale();
      });
      const send = document.createElement("button");
      send.type = "button";
      send.textContent = t("voiceDescribeSend");
      send.onclick = async () => {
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
      };
      more.append(summary, area, send);
      li.append(more);
    }
    return li;
  }

  let voicesShown = null;
  let voicesStale = false; // a refresh skipped rebuilding the list (typing or playing)
  let pendingForce = false; // a forced render was overtaken by a newer one

  function refreshIfStale() {
    const m = /^#\/book\/([0-9a-f]{12})\/voices$/.exec(location.hash);
    if (voicesStale && m) showVoices(m[1]).catch(fail);
  }

  // force: after the user's own action, rebuild the list even while typing or playing.
  async function showVoices(id, force = false) {
    stopPolling(); // a pending poll must not overtake this render
    if (force) pendingForce = true;
    const seq = ++viewSeq;
    const [book, v] = await Promise.all([
      api("/api/books/" + encodeURIComponent(id)),
      api("/api/books/" + encodeURIComponent(id) + "/voices"),
      loadQueue(),
    ]);
    if (seq !== viewSeq || location.hash !== "#/book/" + id + "/voices") return;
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
    const missing = v.characters.some(
      (m) => !m.rounds.length || m.rounds.some((r) => r.candidates.some((c) => !c.ready && !c.failed)),
    );
    const button = $("#voices-toggle");
    button.hidden = !active && !missing;
    button.textContent = active ? t("voicesStop") : v.characters.some((m) => m.rounds.length) ? t("voicesContinue") : t("voicesStart");
    button.onclick = async () => {
      button.disabled = true;
      try {
        await voicePost(id, "", { action: active ? "stop" : "start" });
        await showVoices(id, true);
      } catch (err) {
        fail(err);
      } finally {
        button.disabled = false;
      }
    };
    // A refresh keeps the list while the user is typing a description or a clip plays.
    const typing = [...document.querySelectorAll("#voices-list textarea")].some((a) => a.value.trim());
    force = force || pendingForce;
    if (force) stopAudio();
    if (force || $("#view-voices").hidden || voicesShown !== id || (!typing && !playing)) {
      $("#voices-list").replaceChildren(...v.characters.map((m) => voiceItem(id, m)));
      voicesStale = false;
      pendingForce = false;
    } else {
      voicesStale = true;
    }
    voicesShown = id;
    show("voices", t("voicesTitle") + " · " + book.title, ["#/book/" + id, "backBook"]);
    if (active) scheduleVoicePoll(id);
  }

  // --- chapter audio --------------------------------------------------------------

  function clock(seconds) {
    const s = Math.round(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = (n) => String(n).padStart(2, "0");
    return (h ? h + ":" + pad(m) : String(m)) + ":" + pad(s % 60);
  }

  function chapterName(ch) {
    return ch.kind === "preamble" ? t("preamble") : ch.kind === "whole" ? t("wholeBook") : ch.title;
  }

  const chapterTitle = (ch) =>
    ch.kind === "preamble" ? t("preamble") : ch.kind === "whole" ? t("wholeBook") : ch.title;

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
    const state = $("#render-state");
    if (job.state === "failed") state.textContent = t("render.failed", { error: voiceError(job.error) });
    else if (job.state === "queued" && queue && queue.paused) state.textContent = t("voices.paused");
    else if (job.state === "running" && job.total)
      state.textContent = t("render.running", { done: fmt(job.done || 0), total: fmt(job.total) });
    else if (active) state.textContent = t("render.queued");
    else if (r.approved) state.textContent = t("renderBook", { done: fmt(ready), total: fmt(book.chapters.length) });
    else state.textContent = firstReady ? t("render.first", { name: chapterTitle(first) }) : t("render.none");
    state.classList.toggle("warn", job.state === "failed");
    const bar = $("#render-progress");
    bar.hidden = !(job.state === "running" && job.total);
    bar.max = Math.max(job.total || 0, 1);
    bar.value = job.done || 0;
    $("#render-help").textContent = r.approved
      ? t("renderHelpAhead")
      : t("renderHelp", { name: first ? chapterTitle(first) : "" });
    const listen = $("#render-listen");
    listen.hidden = !(firstReady && first.audio_seconds > 0);
    listen.href = "#/book/" + id + "/play/" + r.first;
    listen.textContent = t("renderListen");
    const toggle = $("#render-toggle");
    // Missing: not rendered yet, or rendered before a voice was picked anew.
    const behind = (c) => c.attributed && (!has(c) || c.audio_stale);
    const missing = r.approved ? book.chapters.some(behind) : !firstReady || first.audio_stale;
    toggle.hidden = !active && !missing;
    toggle.textContent = active
      ? t("voicesStop")
      : r.approved
        ? t("voicesContinue")
        : firstReady
          ? t("renderAgain")
          : t("renderStart");
    const post = async (button, action) => {
      button.disabled = true;
      try {
        await api("/api/books/" + encodeURIComponent(id) + "/render", { method: "POST", body: { action } });
        await showBook(id);
      } catch (err) {
        fail(err);
      } finally {
        button.disabled = false;
      }
    };
    toggle.onclick = () => post(toggle, active ? "stop" : r.approved ? "approve" : "start");
    const approveButton = $("#render-approve");
    approveButton.hidden = !firstReady || r.approved;
    approveButton.textContent = t("renderApprove");
    approveButton.onclick = () => post(approveButton, "approve");
  }

  // --- the book's position ----------------------------------------------------------

  // One position per book, shared with the phone: {chapter, paragraph, offset, seconds,
  // updated}. The laptop keeps the one with the newest "updated" (the clock of whoever
  // set it); localStorage holds a mirror under "bookpos:<id>" for when the laptop cannot
  // be reached.
  const told = new Map(); // book id -> "updated" of the position the laptop has or is being sent
  const readingTimes = new Map(); // where a paragraph set by reading is in its chapter's audio
  let lastPush = 0;

  function validPosition(data) {
    if (!data || typeof data !== "object") return null;
    const count = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
    const seconds = data.seconds ?? null;
    if (seconds !== null && !(typeof seconds === "number" && seconds >= 0 && seconds < 1e7)) return null;
    if (!count(data.chapter, 999999) || !count(data.paragraph, 1e6) || !count(data.offset, 1e6)) return null;
    if (!count(data.updated, Number.MAX_SAFE_INTEGER)) return null;
    return {
      chapter: data.chapter,
      paragraph: data.paragraph,
      offset: data.offset,
      seconds,
      updated: data.updated,
    };
  }

  function readMirror(id) {
    try {
      return validPosition(JSON.parse(localStorage.getItem("bookpos:" + id) || "null"));
    } catch {
      return null;
    }
  }

  // localStorage full or turned off: the value is not kept, and nothing throws. Returns
  // whether it was kept.
  function keep(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  function writeMirror(id, pos) {
    keep("bookpos:" + id, JSON.stringify(pos));
  }

  // The user is at this place now. Its time is later than the one it replaces, so it
  // also wins over a position taken from the laptop when this clock is behind.
  // sure false: a place taken without knowing the laptop's (it did not answer in time).
  // It is only just later than the one it replaces, so any position the laptop holds
  // that is newer than this browser's last one still wins over it.
  // offset: how far into the paragraph, in characters. The reader knows; the player,
  // which has the second instead, leaves it at 0.
  function movePosition(id, chapter, paragraph, seconds, sure = true, offset = 0) {
    const prev = readMirror(id);
    const after = (prev ? prev.updated : 0) + 1;
    writeMirror(id, { chapter, paragraph, offset, seconds, updated: sure ? Math.max(Date.now(), after) : after });
  }

  // A view's requests, with the laptop's position for the book asked for alongside them
  // and added to their answers (null: it has none). The position is waited for as long
  // as the others take, or a moment when they are quicker, and is undefined when it has
  // not come by then: a slow laptop must not hold the page or the audio back.
  async function withPosition(id, requests) {
    let server;
    const asked = api("/api/books/" + encodeURIComponent(id) + "/position").then(
      (answer) => {
        server = validPosition(answer && answer.position);
      },
      () => {},
    );
    const moment = new Promise((done) => setTimeout(done, 1500));
    const answers = await Promise.all(requests);
    await Promise.race([asked, moment]);
    // Last: the position once it has come after all (undefined if it never does).
    return [...answers, server, asked.then(() => server)];
  }

  // The newer of the laptop's position and the mirror, which holds it from then on.
  function newestPosition(id, server) {
    const mirror = readMirror(id);
    if (!server || (mirror && mirror.updated > server.updated)) return mirror;
    if (!mirror || server.updated > mirror.updated) writeMirror(id, server);
    told.set(id, server.updated);
    return server;
  }

  // Sends the mirror to the laptop unless it has it already. The laptop answers with the
  // position it keeps. When that is a newer one, set on the phone, the mirror takes it
  // and the caller gets it, to put right what it showed by the older one; else null.
  async function pushPosition(id) {
    const sent = readMirror(id);
    if (!sent || told.get(id) === sent.updated) return null;
    told.set(id, sent.updated);
    lastPush = Date.now();
    let server;
    try {
      const answer = await api("/api/books/" + encodeURIComponent(id) + "/position", {
        method: "POST",
        body: sent,
        keepalive: true,
      });
      server = validPosition(answer && answer.position);
    } catch (err) {
      // Not reached: it goes again with the next one. Refused (the book was split anew
      // and has no such chapter): sending it again would not help.
      if (err.status !== 400 && err.status !== 422 && told.get(id) === sent.updated) told.delete(id);
      return null;
    }
    const current = readMirror(id);
    // The user moved while the request was under way: that is newer than the answer.
    if (!server || !current || current.updated !== sent.updated) return null;
    writeMirror(id, server);
    told.set(id, server.updated);
    return server.updated > sent.updated ? server : null;
  }

  // The paragraph a run or unit key ("p.s") points into; 0 if the key is not one.
  function paragraphOf(key) {
    const p = Number.parseInt(String(key ?? "").split(".")[0], 10);
    return Number.isInteger(p) && p >= 0 ? p : 0;
  }

  // Where in a chapter's audio a paragraph starts: its first run, else the next one read.
  function paragraphStart(runs, paragraph) {
    const run = runs.find((r) => paragraphOf(r.key) >= paragraph);
    return run ? run.start : 0;
  }

  // The book page's way into the reader. It opens at the book's position, so it names
  // the chapter that is in.
  function renderRead(id, ch) {
    const link = $("#book-read");
    link.href = "#/book/" + id + "/read";
    link.textContent = ch ? t("readContinue", { name: chapterName(ch) }) : t("readOpen");
    link.hidden = false;
  }

  // The book page's link back to where the user stopped, on this browser or on the phone.
  function renderContinue(id, book, pos) {
    const link = $("#book-continue");
    const ch = pos && book.chapters.find((c) => c.index === pos.chapter);
    renderRead(id, ch);
    link.hidden = true;
    if (!ch || !(ch.audio_seconds > 0)) return;
    const offer = (seconds) => {
      link.href = "#/book/" + id + "/play/" + ch.index;
      link.textContent = t("continueAt", { name: chapterName(ch), time: clock(Math.floor(seconds)) });
      link.hidden = false;
    };
    if (pos.seconds !== null) return offer(pos.seconds);
    // Set by reading on the phone: the time is where that paragraph is read, looked up
    // once in the chapter's lines.
    const key = [id, ch.index, ch.audio_seconds, pos.paragraph].join(":");
    if (readingTimes.has(key)) return offer(readingTimes.get(key));
    const seq = viewSeq;
    api("/api/books/" + encodeURIComponent(id) + "/chapters/" + ch.index + "/lines").then(
      (lines) => {
        readingTimes.set(key, paragraphStart(lines.runs, pos.paragraph));
        if (seq === viewSeq && location.hash === "#/book/" + id) offer(readingTimes.get(key));
      },
      () => {},
    );
  }

  // --- player -----------------------------------------------------------------------

  // The player: one chapter's audio under its whole text. The line being read is
  // highlighted and kept in view, and tapping a line plays from it. "Flag this line"
  // offers a new take of the line or another speaker for a quote in it.
  const chapterAudio = $("#play-audio");
  const textBox = $("#play-lines");
  const RATES = [0.8, 1, 1.15, 1.3, 1.5];
  const SLEEP_MINUTES = [15, 30, 45, 60];
  const SAVE_EVERY_MS = 3000;
  const PUSH_EVERY_MS = 30000; // the laptop hears of the position this often while playing
  const TAG_COLOURS = 8; // .tag-0 to .tag-7 in style.css
  const SCROLL_KEYS = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "];
  const PLAY_HASH = /^#\/book\/([0-9a-f]{12})\/play\/(\d{1,6})$/; // a chapter in the player
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  // {id, index, book, lines, pieces, run} of the player view. pieces: per run, the spans
  // of text it reads. run: the number of the highlighted run, -1 for none.
  let playing_ = null;
  let flagRun = null;
  let lastSave = 0;
  // {at, play} while the audio is not loaded: from a src change until its position is
  // restored, or with `failed` set after the audio did not come, until it is asked for again.
  let restore = null;
  let saved = null; // {id, index, seconds}: the place this player last recorded or resumed at
  let following = true; // the text scrolls along with the reading
  let ownScroll = null; // where the text is scrolling to by the player's own doing
  let gliding = false; // ... in a smooth scroll, which the browser may take its time over
  let settle = null;
  let scrubbing = false; // the user holds the scrubber: the audio must not move it
  let sleep = null; // {until, minutes} or {end: true}; not kept when the page reloads
  let sleepTick = null;
  let playingSince = null; // when the playing that goes on now began, null once it has stopped
  let advancing = false; // a chapter ended, and the one after it is being opened to play on

  const cents = (seconds) => Math.round(seconds * 100) / 100;

  // The time the player is at; while a chapter is not loaded, the place it will start from.
  const playTime = () => (restore ? restore.at : chapterAudio.currentTime);

  // Whether it plays, or will as soon as the chapter has loaded.
  // Audio that has played out does not play, whether or not this browser calls it paused.
  const playsNow = () => (restore ? restore.play : !chapterAudio.paused && !chapterAudio.ended);

  const onChapter = (id, index) => Boolean(playing_ && playing_.id === id && playing_.index === index);

  function playLength() {
    return Number.isFinite(chapterAudio.duration) ? chapterAudio.duration : playing_.lines.seconds || 0;
  }

  const playable = (chapter) => chapter.audio_seconds > 0;

  // Where a chapter is in its book, and the nearest chapter with audio each way (a
  // chapter with nothing to read is skipped).
  function neighbours(book, index) {
    const pos = book.chapters.findIndex((c) => c.index === index);
    return {
      pos,
      prev: book.chapters.slice(0, pos).reverse().find(playable),
      next: book.chapters.slice(pos + 1).find(playable),
    };
  }

  function posKey(id, index) {
    return "pos:" + id + ":" + index;
  }

  // The run being read at a time: the last one that has started (a gap between two runs
  // belongs to the earlier one). -1 before the first.
  function runIndex(lines, time) {
    let lo = 0;
    let hi = lines.runs.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines.runs[mid].start <= time) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  }

  function runAt(lines, time) {
    return lines.runs[runIndex(lines, time)] || null;
  }

  function speakerName(lines, idOrNarrator) {
    if (!idOrNarrator || idOrNarrator === "narrator") return t("narrator");
    return idOrNarrator
      .split("+")
      .map((x) => lines.names[x] || x)
      .join("+");
  }

  // how: "tick" while playing (written at most every 3 s, the laptop told at most every
  // 30 s), "now" after a seek, "push" to tell the laptop at once.
  function savePosition(how) {
    if (!playing_) return;
    // While the audio is not loaded, the place is the one it will start from.
    if (!restore) {
      if (chapterAudio.readyState < 1 || chapterAudio.ended) return;
      if (chapterAudio.currentTime >= chapterAudio.duration - 0.5) return; // finished: "ended" places the book
    }
    if (how === "tick" && Date.now() - lastSave < SAVE_EVERY_MS) return;
    lastSave = Date.now();
    const { id, index, lines } = playing_;
    const time = playTime();
    const seconds = cents(time);
    // Only a move is written. A chapter left paused must not come back with a later
    // time and replace a position the phone has set since.
    if (!saved || saved.id !== id || saved.index !== index || saved.seconds !== seconds) {
      const run = runAt(lines, time) || lines.runs[0];
      movePosition(id, index, paragraphOf(run && run.key), seconds);
      saved = { id, index, seconds };
    }
    if (how === "push" || Date.now() - lastPush >= PUSH_EVERY_MS) pushPosition(id);
  }

  // Where a chapter being opened starts: at the book's position when that is in this
  // chapter, else at its beginning, which then becomes the book's position.
  function resumeAt(id, index, lines, server) {
    const old = localStorage.getItem(posKey(id, index));
    localStorage.removeItem(posKey(id, index));
    const hadMirror = readMirror(id) !== null;
    const pos = newestPosition(id, server);
    let at;
    if (pos && pos.chapter === index) {
      at = pos.seconds ?? paragraphStart(lines.runs, pos.paragraph);
    } else {
      // A time kept per chapter by an older version of this page is used once, when
      // this browser has no position for the book yet.
      const kept = hadMirror ? 0 : Number(old);
      at = kept > 0 && kept < 1e7 ? kept : 0;
      const run = runAt(lines, at) || lines.runs[0];
      movePosition(id, index, paragraphOf(run && run.key), cents(at), server !== undefined);
    }
    // The laptop's answer may be a newer position set on the phone, when its own did
    // not come in time for the above (then the mirror is sent also when the laptop has
    // had it before, to hear what it holds). The player goes there, unless the listener
    // has started it meanwhile. (Once they have chosen a place themselves, none comes.)
    if (server === undefined) told.delete(id);
    pushPosition(id).then((newer) => {
      if (!newer || newer.chapter !== index || !onChapter(id, index) || playsNow()) return;
      const to = newer.seconds ?? paragraphStart(playing_.lines.runs, newer.paragraph);
      saved = { id, index, seconds: cents(to) };
      seekTo(to);
    });
    return at;
  }

  function closeFlag() {
    $("#flag-box").hidden = true;
    flagRun = null;
  }

  function leavePlayer() {
    chapterAudio.onloadedmetadata = null; // no late seek or autoplay in another view
    savePosition("push");
    if (restore) {
      playing_ = null; // not loaded: reopening asks for the audio again
      restore = null;
    }
    if (!chapterAudio.paused) chapterAudio.pause();
    advancing = false;
    notePlaying();
    closeFlag();
    if (chaptersBox.open) chaptersBox.close();
  }

  // --- the chapter's text -----------------------------------------------------------

  // One colour per speaker, the same every time: picked by hashing the id (FNV-1a, as
  // the phone app does, so a speaker has the same colour there).
  function tagColour(id) {
    let hash = 2166136261;
    for (let i = 0; i < id.length; i++) {
      hash ^= id.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) % TAG_COLOURS;
  }

  // Builds the chapter's text, once per lines object: every paragraph in order, as plain
  // text where nothing is read, and as pieces (spans that know their run) where a run
  // reads it. Returns the pieces of each run.
  function renderText(lines, heading) {
    const pieces = lines.runs.map(() => []);
    const read = new Map(); // paragraph -> the units read from it, in reading order
    lines.runs.forEach((run, r) => {
      for (const unit of run.units) {
        const p = paragraphOf(unit.key);
        if (!read.has(p)) read.set(p, []);
        read.get(p).push({ r, run, unit });
      }
    });
    // Without the chapter's text (an older laptop): the paragraphs the runs read from.
    const paragraphs = Array.isArray(lines.paragraphs)
      ? lines.paragraphs.map((text, p) => [p, String(text ?? "")])
      : [...read.keys()].map((p) => [p, null]);
    $("#play-paras").replaceChildren(
      ...paragraphs.map(([p, text]) => {
        const el = document.createElement(p === 0 && heading ? "h2" : "p");
        const units = read.get(p) || [];
        const chars = Array.from(text ?? ""); // unit offsets count code points, not UTF-16 units
        let last = null; // the speaker tagged last, while their pieces follow one another
        const piece = ({ r, run, unit }, content) => {
          // A character's own voice reads it: say whose, once for pieces in a row.
          const who = run.voice !== "narrator" && unit.speaker !== "narrator" ? unit.speaker : null;
          if (who && who !== last) {
            const tag = document.createElement("span");
            tag.className = "tag tag-" + tagColour(who);
            tag.dataset.run = r;
            // The word joiner keeps the tag on the line of the text it names.
            tag.textContent = speakerName(lines, who) + "\u2060";
            el.append(tag);
          }
          last = who;
          const span = document.createElement("span");
          span.className = "piece";
          span.dataset.run = r;
          span.textContent = content;
          el.append(span);
          return span;
        };
        const spans = units.every(({ unit }) => Number.isInteger(unit.start) && Number.isInteger(unit.end));
        if (units.length > 0 && (text === null || !spans)) {
          // The book's text changed after the analysis (or there is none), so where the
          // units lie is not known: the paragraph is shown as its runs read it, each a
          // piece of its own. (A run never reads from two paragraphs.)
          const firsts = units.filter((u, n) => units.findIndex((v) => v.r === u.r) === n);
          const said = firsts.filter((u) => u.run.text);
          for (const u of said) pieces[u.r].push(piece(u, String(u.run.text)));
          if (said.length === 0 && text) pieces[units[0].r].push(piece(units[0], text));
          return el;
        }
        // Whatever the spans say, every character is shown once: a span is cut back to
        // what the ones before it left, and text no unit covers stays plain.
        let done = 0;
        for (const part of [...units].sort((x, y) => x.unit.start - y.unit.start)) {
          const from = Math.min(Math.max(part.unit.start, done), chars.length);
          const to = Math.min(Math.max(part.unit.end, from), chars.length);
          if (to <= from) continue;
          if (from > done) el.append(chars.slice(done, from).join(""));
          pieces[part.r].push(piece(part, chars.slice(from, to).join("")));
          done = to;
        }
        if (done < chars.length) el.append(chars.slice(done).join(""));
        return el;
      }),
    );
    expectLayoutScroll();
    return pieces;
  }

  // The player scrolls the text itself, to `top`: until it is there, scroll events are
  // not the user's. No clock decides that: in a background tab the events come late,
  // all at once when the page is shown again.
  function expectScroll(top, glide = false) {
    ownScroll = top;
    gliding = glide && top !== null;
    clearTimeout(settle);
    settle = null;
  }

  function endOwnScroll() {
    expectScroll(null);
  }

  // The text was laid out anew (its area changed size, the tags came or went): the
  // browser may move it by itself, right away or not at all.
  function expectLayoutScroll() {
    expectScroll(textBox.scrollTop);
    settle = setTimeout(endOwnScroll, 1000);
  }

  // Puts the start of the run being read a third of the way down the text area (the
  // top of the chapter while nothing is read yet). A run with no text on the page
  // leaves the text where it is.
  function scrollToRun(smooth) {
    if (!playing_) return;
    const first = (playing_.pieces[playing_.run] || [])[0];
    if (playing_.run >= 0 && !first) return;
    const want = first
      ? textBox.scrollTop +
        first.getBoundingClientRect().top -
        textBox.getBoundingClientRect().top -
        textBox.clientHeight / 3
      : 0;
    const top = Math.round(Math.max(0, Math.min(want, textBox.scrollHeight - textBox.clientHeight)));
    if (Math.abs(top - textBox.scrollTop) < 1) return;
    const glide = smooth && !document.hidden && !calm.matches;
    expectScroll(top, glide);
    textBox.scrollTo({ top, behavior: glide ? "smooth" : "auto" });
  }

  // Within two pixels: the text may stop a fraction short of where it was sent.
  const scrolledThere = () => ownScroll !== null && Math.abs(textBox.scrollTop - ownScroll) < 2;

  textBox.addEventListener(
    "scroll",
    () => {
      if (ownScroll !== null) {
        // The player's own. It is over when the browser says the text has come to rest
        // where it was heading ("scrollend"). Failing that, a while after it last
        // moved: soon when it is there and this browser has no such event, else after
        // a second (something cut it short).
        clearTimeout(settle);
        settle = null;
        const there = scrolledThere();
        // A smooth scroll that stands still on its way has not ended: the browser stops
        // moving it while the page is not shown, and goes on afterwards. Where the
        // browser tells when a scroll ends, only that ends it (or the user's hand, or
        // the next line).
        if (gliding && !there && "onscrollend" in window) return;
        const soon = there && !("onscrollend" in window);
        settle = setTimeout(endOwnScroll, soon ? 300 : 1000);
      } else if (following) {
        // The user scrolled away to read elsewhere: stay there.
        following = false;
        $("#play-follow").hidden = false;
      }
    },
    { passive: true },
  );
  // An end somewhere else is not this scroll's: it may be that of the one before, told
  // late, when the next line has already sent the text on. (A scroll that never gets
  // there stays the player's until the next line, or the user's hand, ends it.)
  textBox.addEventListener("scrollend", () => {
    if (scrolledThere()) endOwnScroll();
  });
  // The user's hand is on the text: whatever scrolls from here on is their doing, also
  // in the middle of one of the player's own scrolls.
  textBox.addEventListener("wheel", endOwnScroll, { passive: true });
  textBox.addEventListener("touchmove", endOwnScroll, { passive: true });
  textBox.addEventListener("keydown", (ev) => {
    if (SCROLL_KEYS.includes(ev.key)) endOwnScroll();
  });
  textBox.addEventListener("pointerdown", (ev) => {
    if (ev.target === textBox && ev.offsetX >= textBox.clientWidth) endOwnScroll(); // the scrollbar
  });
  // A note or the flag box came or went, or the phone was turned.
  new ResizeObserver(() => {
    expectLayoutScroll();
    if (following) showNow(true, false);
  }).observe(textBox);

  // Highlights the run being read and shows the time. scroll: also bring the run into
  // view when it is still the same one.
  function showNow(scroll = false, smooth = true) {
    if (!playing_) return;
    const time = playTime();
    const run = runIndex(playing_.lines, time);
    if (run !== playing_.run) {
      for (const el of playing_.pieces[playing_.run] || []) el.classList.remove("now");
      for (const el of playing_.pieces[run] || []) el.classList.add("now");
      playing_.run = run;
      scroll = true;
    }
    if (scroll && following) scrollToRun(smooth);
    $("#play-flag").disabled = run < 0;
    $("#play-next-line").disabled = run >= playing_.lines.runs.length - 1;
    const seek = $("#play-seek");
    seek.max = String(playLength());
    $("#play-total").textContent = clock(playLength());
    if (scrubbing) return;
    seek.value = String(time);
    seek.setAttribute("aria-valuetext", clock(Math.floor(time)));
    $("#play-elapsed").textContent = clock(Math.floor(time));
  }

  // The user asked for the line being read: show it, and keep it in view from now on.
  function follow(smooth = true) {
    following = true;
    $("#play-follow").hidden = true;
    showNow(true, smooth);
  }

  // --- controls ---------------------------------------------------------------------

  function showPlayState() {
    $("#play-toggle").textContent = playsNow() ? t("playPause") : t("playPlay");
  }

  // Keeps `playingSince`. The silence before a chapter that follows another by itself,
  // or while one that will play loads, is not a stop: the same playing goes on.
  function notePlaying() {
    if (!advancing && !playsNow()) playingSince = null;
    else if (playingSince === null) playingSince = Date.now();
  }

  // Asks for the chapter's audio, to start at `at` and, with `play`, to play from there.
  // The place is restored once the audio's length is known.
  function loadAudio(at, play) {
    const { id, index, lines } = playing_;
    restore = { at, play };
    $("#play-error").hidden = true;
    chapterAudio.onloadedmetadata = () => {
      chapterAudio.onloadedmetadata = null;
      const start = restore;
      restore = null;
      if (location.hash !== "#/book/" + id + "/play/" + index) {
        playing_ = null; // left meanwhile: reopening loads it again
        return;
      }
      const to = Math.min(start.at, Math.max(0, chapterAudio.duration - 0.5));
      if (to > 0) chapterAudio.currentTime = to;
      saved = { id, index, seconds: cents(to) };
      if (start.play) letPlay();
      notePlaying(); // it may not have been let to play
      showPlayState();
      showNow();
    };
    chapterAudio.src =
      "/api/books/" + encodeURIComponent(id) + "/chapters/" + index + "/audio?v=" + lines.signature;
  }

  // Plays. When the browser refuses (a page in the background may not start audio by
  // itself), what is shown and counted follows what the audio really does.
  function letPlay() {
    chapterAudio.play().catch(() => {
      notePlaying();
      showPlayState();
    });
  }

  function startPlaying() {
    if (!restore) letPlay();
    else if (restore.failed) loadAudio(restore.at, true); // the audio did not come: ask again
    else restore.play = true;
    notePlaying();
    showPlayState();
  }

  function stopPlaying() {
    if (restore) restore.play = false; // nor does a chapter still loading start
    chapterAudio.pause();
    notePlaying();
    showPlayState();
  }

  function seekTo(time) {
    if (!playing_) return;
    const to = Math.max(0, Math.min(time, playLength() - 0.1));
    if (restore) {
      // Not loaded: it starts there. No "seeked" will come to record the place by.
      restore.at = to;
      savePosition("now");
    } else chapterAudio.currentTime = to;
    showNow();
  }

  function playFrom(time) {
    seekTo(time);
    startPlaying();
    follow();
  }

  // One listener for the whole text: a tap on a piece, or on its speaker's tag, plays
  // from the start of its run.
  $("#play-paras").addEventListener("click", (ev) => {
    const el = ev.target.closest("[data-run]");
    const run = el && playing_ && playing_.lines.runs[Number(el.dataset.run)];
    if (!run || !getSelection().isCollapsed) return; // the user is selecting text, not tapping
    playFrom(run.start);
  });

  $("#play-follow").addEventListener("click", () => follow());

  // "Read from here": the reader opens at the book's position, which the player records
  // as it is left. It takes the player's place in the history: Back from the reader goes
  // where the player was entered from, never to this chapter's player again, which would
  // open it anew and move the book's position to its start if the reader has gone on.
  $("#play-read").addEventListener("click", () => {
    if (playing_) location.replace("#/book/" + playing_.id + "/read");
  });

  $("#play-toggle").addEventListener("click", () => {
    if (!playing_) return;
    if (playsNow()) stopPlaying();
    else startPlaying();
  });

  $("#play-back15").addEventListener("click", () => seekTo(playTime() - 15));
  $("#play-fwd15").addEventListener("click", () => seekTo(playTime() + 15));

  $("#play-prev-line").addEventListener("click", () => {
    if (!playing_) return;
    const { runs } = playing_.lines;
    const time = playTime();
    const r = runIndex(playing_.lines, time);
    // Well into the line: back to its start. At its start: the line before it.
    if (r >= 0) seekTo(runs[time - runs[r].start > 2 || r === 0 ? r : r - 1].start);
    follow();
  });

  $("#play-next-line").addEventListener("click", () => {
    if (!playing_) return;
    const next = playing_.lines.runs[runIndex(playing_.lines, playTime()) + 1];
    if (next) seekTo(next.start);
    follow();
  });

  const scrub = $("#play-seek");
  scrub.addEventListener("input", () => {
    scrubbing = true;
    $("#play-elapsed").textContent = clock(Math.floor(Number(scrub.value)));
  });
  // The hold on the scrubber is over: the audio goes where the thumb was left, or with
  // `drop` the thumb goes back to the audio. Whichever event says so first counts, as
  // "change" alone cannot be waited for: none comes when the thumb is let go on the
  // value it was picked up at.
  function endScrub(drop) {
    if (!scrubbing) return;
    scrubbing = false;
    if (drop) showNow();
    else seekTo(Number(scrub.value));
  }
  for (const type of ["change", "pointerup", "touchend"]) scrub.addEventListener(type, () => endScrub(false));
  for (const type of ["pointercancel", "touchcancel", "blur"]) scrub.addEventListener(type, () => endScrub(true));

  function option(value, text) {
    const el = document.createElement("option");
    el.value = value;
    el.textContent = text;
    return el;
  }

  const rateBox = $("#play-rate");
  rateBox.replaceChildren(...RATES.map((r) => option(String(r), r + "×")));
  function setRate(rate) {
    // The default too: loading the next chapter resets the rate to it.
    chapterAudio.defaultPlaybackRate = rate;
    chapterAudio.playbackRate = rate;
    rateBox.value = String(rate);
  }
  const keptRate = Number(localStorage.getItem("rate"));
  setRate(RATES.includes(keptRate) ? keptRate : 1);
  rateBox.addEventListener("change", () => {
    const rate = Number(rateBox.value);
    if (!RATES.includes(rate)) return;
    setRate(rate);
    keep("rate", String(rate));
  });

  const tagsBox = $("#play-tags");
  tagsBox.checked = localStorage.getItem("speakerTags") !== "0";
  function showTags() {
    textBox.classList.toggle("no-tags", !tagsBox.checked);
    expectLayoutScroll();
    if (following) showNow(true, false);
  }
  showTags();
  tagsBox.addEventListener("change", () => {
    keep("speakerTags", tagsBox.checked ? "1" : "0");
    showTags();
  });

  // --- sleep timer ------------------------------------------------------------------

  const sleepBox = $("#play-sleep");

  function showSleepLeft() {
    const left = $("#play-sleep-left");
    left.hidden = !sleep;
    if (!sleep) return;
    if (sleep.end) {
      left.textContent = t("sleepAtChapterEnd");
      return;
    }
    // As m:ss, the minutes not folded into hours (60:00).
    const seconds = Math.max(0, Math.ceil((sleep.until - Date.now()) / 1000));
    const time = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
    left.textContent = t("sleepLeft", { time });
  }

  function showSleep() {
    sleepBox.value = !sleep ? "off" : sleep.end ? "end" : String(sleep.minutes);
    showSleepLeft();
  }

  // The choices are named in the page's language: built with the view, and again only
  // when the language changes (a refresh must not close the list under the user's finger).
  function renderSleep() {
    if (sleepBox.dataset.lang === lang) return;
    sleepBox.dataset.lang = lang;
    sleepBox.replaceChildren(
      option("off", t("sleepOff")),
      ...SLEEP_MINUTES.map((n) => option(String(n), t("sleepMinutes", { n }))),
      option("end", t("sleepChapterEnd")),
    );
    showSleep();
  }

  function setSleep(choice) {
    clearInterval(sleepTick);
    sleepTick = null;
    const minutes = Number(choice);
    if (choice === "end") sleep = { end: true };
    else if (SLEEP_MINUTES.includes(minutes)) sleep = { until: Date.now() + minutes * 60000, minutes };
    else sleep = null;
    // This timer only counts down on the page. A browser slows or stops timers in a
    // background tab, so the audio's own events check the clock as well.
    if (sleep && sleep.until) sleepTick = setInterval(checkSleep, 1000);
    showSleep();
  }

  // Pauses when a timed sleep is up. When nothing played at that time it is over without
  // stopping anything, however soon the listener plays again. The page may learn of it
  // long afterwards (a background tab is only heard from while it plays): playing that
  // began after the time is the listener's, who had paused and has come back.
  function checkSleep() {
    if (!sleep || !sleep.until) return;
    if (Date.now() < sleep.until) return showSleepLeft();
    const stop = playingSince !== null && playingSince <= sleep.until;
    // Between two chapters there is nothing to stop yet: it stays set, and stops the
    // next. So it does when a chapter has just played out, for "ended" to see it.
    if (stop && (advancing || chapterAudio.ended)) return showSleepLeft();
    setSleep("off");
    if (stop) stopPlaying();
  }

  sleepBox.addEventListener("change", () => setSleep(sleepBox.value));

  // --- audio events -----------------------------------------------------------------

  chapterAudio.addEventListener("timeupdate", () => {
    checkSleep();
    showNow();
    savePosition("tick");
  });
  chapterAudio.addEventListener("seeked", () => {
    showNow();
    savePosition("now");
  });
  chapterAudio.addEventListener("durationchange", () => showNow());
  chapterAudio.addEventListener("play", () => {
    advancing = false; // whatever plays now, the wait between two chapters is over
    notePlaying();
    showPlayState();
    // A timed sleep that ran out in a silence: over if the listener had paused, and if it
    // was the wait for this chapter, the chapter does not go on.
    checkSleep();
  });
  chapterAudio.addEventListener("pause", () => {
    notePlaying();
    showPlayState();
    savePosition("push");
  });
  // The audio did not come, or broke off. The player's own controls stand in for the
  // browser's, so they say so: the place is kept, and the next Play asks for the audio
  // again.
  chapterAudio.addEventListener("error", () => {
    if (!playing_ || !chapterAudio.error) return;
    if ($("#view-play").hidden) {
      playing_ = null; // not on screen: reopening asks for the audio again
      return;
    }
    restore = { at: playTime(), play: false, failed: true };
    notePlaying();
    savePosition("push");
    $("#play-error").hidden = false;
    showPlayState();
    showNow();
  });
  chapterAudio.addEventListener("ended", async () => {
    if (!playing_) return;
    const { id, index, lines } = playing_;
    const here = () => onChapter(id, index) && chapterAudio.ended; // not left or played again since
    // A sleep timer that ends here: the next chapter is opened, and waits for the listener.
    const rest = Boolean(sleep && (sleep.end || Date.now() >= sleep.until));
    if (rest) setSleep("off");
    // Going on by itself is the same playing: a timed sleep set for it still stops it.
    advancing = !rest;
    notePlaying();
    // The laptop renders ahead of the listener: when the list held has no audio for the
    // chapter right after this one, it may be behind, and the laptop is asked.
    const after = playing_.book.chapters[neighbours(playing_.book, index).pos + 1];
    if (after && !playable(after)) await refreshBook();
    const next = here() && neighbours(playing_.book, index).next;
    if (next) {
      if (!rest) sessionStorage.setItem("autoplay", "1");
      location.replace("#/book/" + id + "/play/" + next.index); // in place: see playerLink
      return;
    }
    advancing = false;
    notePlaying();
    showPlayState();
    if (!here()) return;
    // Chapters follow that cannot be played yet (not rendered): the place is this one's
    // last second, to go on from once the next one is there. The book's last chapter:
    // next time it starts from its beginning.
    const run = lines.runs[after ? lines.runs.length - 1 : 0];
    movePosition(id, index, paragraphOf(run && run.key), after ? cents(Math.max(0, playLength() - 1)) : 0);
    saved = null;
    pushPosition(id);
  });
  window.addEventListener("pagehide", () => savePosition("push"));

  // --- flagging a line --------------------------------------------------------------

  function openFlag() {
    if (!playing_) return;
    const run = runAt(playing_.lines, playTime());
    if (!run) return;
    chapterAudio.pause();
    flagRun = run;
    $("#flag-text").textContent = run.text;
    $("#flag-done").hidden = true;
    $("#flag-retake").disabled = false;
    const units = run.units.filter((u) => u.kind !== "narration" || u.fixed);
    const lines = playing_.lines;
    $("#flag-units").replaceChildren(
      ...units.map((u) => {
        const box = document.createElement("label");
        box.className = "flag-unit";
        const label = document.createElement("span");
        label.textContent = t("flagSpeaker");
        const select = document.createElement("select");
        for (const sid of ["narrator", ...lines.speakers]) {
          const opt = document.createElement("option");
          opt.value = sid;
          opt.textContent = speakerName(lines, sid);
          opt.selected = sid === u.speaker || (sid === "narrator" && !lines.speakers.includes(u.speaker) && !u.speaker.includes("+"));
          select.append(opt);
        }
        if (u.speaker.includes("+")) {
          const opt = document.createElement("option");
          opt.value = "";
          opt.textContent = speakerName(lines, u.speaker);
          opt.selected = true;
          opt.disabled = true;
          select.prepend(opt);
        }
        select.onchange = () => sendFlag({ unit: u.key, speaker: select.value }, select);
        box.append(label, select);
        return box;
      }),
    );
    $("#flag-box").hidden = false;
  }

  async function sendFlag(body, control) {
    const { id, index } = playing_;
    control.disabled = true;
    try {
      await api("/api/books/" + encodeURIComponent(id) + "/chapters/" + index + "/flag", { method: "POST", body });
      ++viewSeq; // an older poll answer (no re-render pending) must not land after this
      $("#flag-done").hidden = false;
      $("#play-pending").hidden = false;
      schedulePlayPoll(id, index);
    } catch (err) {
      control.disabled = false;
      fail(err);
    }
  }

  $("#play-flag").addEventListener("click", openFlag);
  $("#flag-retake").addEventListener("click", (ev) => {
    if (flagRun) sendFlag({ unit: flagRun.key }, ev.target);
  });
  $("#flag-close").addEventListener("click", closeFlag);

  // The player is one entry in the browser's history whatever chapter it is on, and the
  // reader takes that same entry (see #play-read). Back from either goes where the player
  // was entered from. An entry for another chapter left behind would, on Back, open that
  // chapter anew, and opening a chapter the book's position is not in moves the position
  // to its start (see resumeAt): what was read or heard since would be lost.
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!link || !PLAY_HASH.test(location.hash)) return;
    const to = link.getAttribute("href");
    if (!PLAY_HASH.test(to)) return;
    e.preventDefault();
    location.replace(to);
  });

  // --- the chapter list -------------------------------------------------------------

  const chaptersBox = $("#chapters-box");

  // The links to the chapters before and after, and where this one is in the book.
  function showChapterNav() {
    const { id, index, book } = playing_;
    const { pos, prev, next } = neighbours(book, index);
    const nav = (el, ch, key) => {
      el.hidden = !ch;
      if (ch) {
        el.href = "#/book/" + id + "/play/" + ch.index;
        el.textContent = t(key);
      }
    };
    nav($("#play-prev"), prev, "playPrev");
    nav($("#play-next"), next, "playNext");
    $("#play-progress").textContent = t("playBookProgress", { n: pos + 1, total: book.chapters.length });
  }

  // Asks the laptop for the book again. It renders ahead of the listener, so chapters
  // get their audio while the one on screen plays, and the list held from when that one
  // was opened falls behind. False when the laptop does not answer, or the player has
  // gone to another chapter meanwhile.
  async function refreshBook() {
    const { id, index } = playing_;
    let book;
    try {
      book = await api("/api/books/" + encodeURIComponent(id));
    } catch {
      return false;
    }
    if (!onChapter(id, index) || !book.chapters.some((c) => c.index === index)) return false;
    playing_.book = book;
    showChapterNav();
    return true;
  }

  // What the chapter list shows of a book.
  const listed = (book) => JSON.stringify(book.chapters.map((c) => [c.index, c.kind, c.title, c.audio_seconds]));

  // Every chapter of the book: one with audio opens when chosen, the others only show
  // that they cannot be played yet. Returns the row of the chapter on screen.
  function renderChapters() {
    const { id, index, book } = playing_;
    let current = null;
    $("#chapters-list").replaceChildren(
      ...book.chapters.map((ch) => {
        const li = document.createElement("li");
        const ready = playable(ch);
        const row = document.createElement(ready ? "a" : "div");
        if (ready) row.href = "#/book/" + id + "/play/" + ch.index;
        const name = document.createElement("span");
        name.textContent = chapterName(ch);
        const state = document.createElement("span");
        state.className = "muted";
        state.textContent = ready ? clock(ch.audio_seconds) : t("playNotRendered");
        row.append(name, state);
        li.classList.toggle("off", !ready);
        if (ch.index === index) {
          li.classList.add("current");
          row.setAttribute("aria-current", "true");
          current = li;
        }
        li.append(row);
        return li;
      }),
    );
    return current;
  }

  // Opens at once with the list held, and is drawn anew if the laptop's differs: only
  // then, so that the rows do not change under a finger for nothing.
  function openChapters() {
    if (!playing_) return;
    const current = renderChapters();
    chaptersBox.showModal();
    if (current) current.scrollIntoView({ block: "center" });
    const held = playing_.book;
    refreshBook().then((fresh) => {
      if (fresh && chaptersBox.open && listed(playing_.book) !== listed(held)) renderChapters();
    });
  }

  $("#play-chapters").addEventListener("click", openChapters);
  $("#chapters-close").addEventListener("click", () => chaptersBox.close());
  chaptersBox.addEventListener("click", (ev) => {
    // A chapter was chosen (the one being played included), or the tap fell beside the list.
    if (ev.target === chaptersBox || ev.target.closest("a")) chaptersBox.close();
  });

  function schedulePlayPoll(id, index) {
    stopPolling();
    pollTimer = setTimeout(() => {
      if (location.hash !== "#/book/" + id + "/play/" + index) return;
      showPlay(id, index).catch((err) => {
        if (err.status === 401) fail(err);
        else schedulePlayPoll(id, index);
      });
    }, 5000);
  }

  async function showPlay(id, index) {
    stopPolling();
    const seq = ++viewSeq;
    const autoplay = sessionStorage.getItem("autoplay") === "1";
    sessionStorage.removeItem("autoplay");
    const base = "/api/books/" + encodeURIComponent(id);
    // Opening the chapter, as against refreshing the view that already shows it: the
    // book's position says where it starts, so the laptop is asked for it as well.
    const opening = $("#view-play").hidden || !onChapter(id, index);
    const requests = [api(base), api(base + "/chapters/" + index + "/lines")];
    const [book, lines, server] = await (opening ? withPosition(id, requests) : Promise.all(requests));
    if (seq !== viewSeq || location.hash !== "#/book/" + id + "/play/" + index) {
      if (autoplay) {
        advancing = false; // the chapter that was to follow is not opened after all
        notePlaying();
      }
      return;
    }
    rerender = () => showPlay(id, index);
    const same = onChapter(id, index);
    const changed = !same || playing_.lines.signature !== lines.signature;
    const chapter = book.chapters.find((c) => c.index === index);
    if (changed) {
      if (!same) savePosition("push"); // the chapter being left (prev/next link)
      // New audio for the chapter on screen (a flagged line was re-recorded) keeps its
      // place and goes on playing. Anything else starts where the book's position says.
      const swap = same && !opening && (restore !== null || chapterAudio.readyState >= 1);
      const play = autoplay || (swap && playsNow());
      const at = swap ? playTime() : resumeAt(id, index, lines, server);
      const pieces = renderText(lines, chapter.kind === "chapter");
      playing_ = { id, index, book, lines, pieces, run: -1 };
      saved = { id, index, seconds: cents(at) };
      loadAudio(at, play);
      // Playing goes on with a chapter that follows by itself, and with new audio for
      // the one being played. Any other new src stops it, without a "pause" event.
      advancing = false;
      notePlaying();
      closeFlag();
      if (chaptersBox.open) chaptersBox.close();
    } else {
      playing_.book = book;
      if (opening) {
        // Shown again with its audio still loaded: the phone may have moved the book since.
        const at = resumeAt(id, index, playing_.lines, server);
        saved = { id, index, seconds: cents(at) };
        if (saved.seconds !== cents(chapterAudio.currentTime)) seekTo(at);
      }
      if (autoplay) startPlaying(); // "Listen from here" in the reader, on this chapter
    }
    $("#play-pending").hidden = !lines.pending;
    showChapterNav();
    renderSleep();
    showPlayState();
    show("play", chapterName(chapter) + " · " + book.title, ["#/book/" + id, "backBook"]);
    // Only now is the text laid out, so only now can it scroll to the line.
    if (opening) follow(false);
    else showNow();
    if (lines.pending) schedulePlayPoll(id, index);
  }

  // --- the reader's rules -----------------------------------------------------------

  // Plain functions that know nothing of the page: the display settings, places in a
  // book's text, progress through it, search, and the list of bookmarks. The phone app
  // follows the same rules (src/app/src/reader.ts), so that a position or a bookmark set
  // on one device means the same on the other.
  const READ_SIZES = [16, 18, 20, 22, 24, 28, 32]; // px
  const READ_SPACINGS = { tight: 1.5, normal: 1.8, loose: 2.1 }; // times the text size
  const READ_THEMES = ["light", "sepia", "dark"];
  const PART_PARAGRAPHS = 400; // the most paragraphs laid out at once
  const SEARCH_MAX = 200;
  const SNIPPET_BEFORE = 12;
  const SNIPPET_AFTER = 24;
  const MARK_BATCH = 100; // bookmark changes the laptop takes in one request
  const MARK_SAMPLE = 40; // characters of its paragraph a bookmark is listed with

  // The display settings from whatever was kept: a value that is not one of the choices
  // gives the default. dark: the system asks for dark pages, which decides the theme
  // until the user picks one.
  function readerLook(kept, dark) {
    const k = kept && typeof kept === "object" ? kept : {};
    return {
      mode: k.mode === "scroll" ? "scroll" : "pages",
      size: READ_SIZES.includes(k.size) ? k.size : 20,
      spacing: Object.keys(READ_SPACINGS).includes(k.spacing) ? k.spacing : "normal",
      theme: READ_THEMES.includes(k.theme) ? k.theme : dark ? "dark" : "light",
      awake: k.awake === true,
    };
  }

  // How many characters come before each chapter, and how many the book has.
  function textSizes(chapters) {
    const starts = [];
    let total = 0;
    for (const chapter of chapters) {
      starts.push(total);
      for (const paragraph of chapter.paragraphs) total += paragraph.length;
    }
    return { starts, total };
  }

  // A book's text as the laptop gives it, {version, chapters: [{index, heading,
  // paragraphs}]}, with its sizes added; null when the answer is not one.
  function bookText(data) {
    if (!data || !/^[0-9a-f]{16}$/.test(String(data.version)) || !Array.isArray(data.chapters)) return null;
    const chapters = [];
    for (const c of data.chapters) {
      if (!c || !Number.isInteger(c.index) || !Array.isArray(c.paragraphs)) return null;
      const paragraphs = c.paragraphs.map((p) => String(p ?? ""));
      chapters.push({ index: c.index, heading: c.heading === true, paragraphs });
    }
    return { version: String(data.version), chapters, sizes: textSizes(chapters) };
  }

  // A place is {chapter, paragraph, offset}: a chapter's index, a paragraph's number in
  // that chapter, and about how many characters into the paragraph. One outside the text
  // is pulled in: a chapter the book does not have becomes the first one, a paragraph
  // past the end the last one, an offset past the end the paragraph's end. `at` says
  // where the chapter is in the list.
  function pullIn(chapters, place) {
    const whole = (v) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
    const at = Math.max(0, chapters.findIndex((c) => c.index === place.chapter));
    const chapter = chapters[at];
    if (!chapter) return { at: 0, chapter: 0, paragraph: 0, offset: 0 }; // a book without chapters
    const paragraph = Math.min(whole(place.paragraph), Math.max(0, chapter.paragraphs.length - 1));
    const length = (chapter.paragraphs[paragraph] || "").length;
    return { at, chapter: chapter.index, paragraph, offset: Math.min(whole(place.offset), length) };
  }

  // The characters of the book before a place.
  function charsBefore(chapters, sizes, place) {
    const { at, paragraph, offset } = pullIn(chapters, place);
    if (!chapters[at]) return 0;
    let before = sizes.starts[at];
    for (let p = 0; p < paragraph; p++) before += chapters[at].paragraphs[p].length;
    return before + offset;
  }

  // How far through the book a place is, 0 to 1.
  function bookFraction(chapters, sizes, place) {
    return sizes.total > 0 ? charsBefore(chapters, sizes, place) / sizes.total : 0;
  }

  // A fraction as the percent shown: one decimal, never above 100.
  function percentOf(fraction) {
    return Math.min(100, Math.max(0, (Number.isFinite(fraction) ? fraction : 0) * 100)).toFixed(1);
  }

  // The place a fraction of the way through the book (the slider): the paragraph that
  // holds that character, with what is left over as the offset.
  function placeAtFraction(chapters, sizes, fraction) {
    const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
    // Counted in whole characters; the product may fall a hair short of one.
    const target = Math.min(sizes.total, Math.floor(f * sizes.total + 1e-6));
    // The last chapter that starts at or before it. One without text holds no place.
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

  // How many characters of a paragraph are above a line: they are to its length as the
  // height above the line is to the paragraph's height.
  function offsetAbove(length, above, height) {
    if (!(height > 0) || !(above > 0)) return 0;
    return Math.min(length, Math.round((length * above) / height));
  }

  // The line of a paragraph (0: its first) that holds an offset, by the same proportion.
  // Half a character further in, so that the offset offsetAbove() rounded for a line
  // leads back to that line and not to the one before it.
  function lineOf(lines, length, offset) {
    if (!(lines > 0) || !(length > 0)) return 0;
    const o = Math.min(Math.max(0, offset), length);
    return Math.min(lines - 1, Math.floor(((2 * o + 1) * lines) / (2 * length)));
  }

  // A chapter of more than PART_PARAGRAPHS paragraphs is laid out part by part, which
  // keeps the layout bounded. The parts are about equal, so that the last one is never a
  // stray paragraph or two: how many paragraphs each has, in a chapter of `count`.
  function partSize(count) {
    const parts = Math.max(1, Math.ceil(count / PART_PARAGRAPHS));
    return Math.max(1, Math.ceil(count / parts));
  }

  const partCount = (count) => Math.max(1, Math.ceil(count / partSize(count)));

  // Every occurrence of the query in the book, in reading order, up to `max`; `more`
  // when there are others. Case is ignored where lowering it keeps the paragraph's
  // length (so a place found in the lowered text is a place in the text); other
  // paragraphs are compared as they are. A hit is a place, with the text around it.
  function searchBook(chapters, query, max = SEARCH_MAX) {
    const hits = [];
    const asTyped = String(query ?? "").trim();
    if (!asTyped) return { hits, more: false };
    const lowered = asTyped.toLowerCase();
    const high = (code) => code >= 0xd800 && code <= 0xdbff;
    const low = (code) => code >= 0xdc00 && code <= 0xdfff;
    for (const chapter of chapters) {
      for (let p = 0; p < chapter.paragraphs.length; p++) {
        const paragraph = chapter.paragraphs[p];
        const lower = paragraph.toLowerCase();
        const folded = lower.length === paragraph.length;
        const hay = folded ? lower : paragraph;
        const needle = folded ? lowered : asTyped;
        // After an occurrence the search goes on behind its end: they never overlap.
        for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
          if (hits.length >= max) return { hits, more: true };
          const end = i + needle.length;
          // The snippet never starts or ends inside a character made of two code units.
          let from = Math.max(0, i - SNIPPET_BEFORE);
          if (from > 0 && from < i && low(paragraph.charCodeAt(from))) from++;
          let to = Math.min(paragraph.length, end + SNIPPET_AFTER);
          if (to < paragraph.length && to > end && high(paragraph.charCodeAt(to - 1))) to--;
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

  const markKey = (m) => m.chapter + ":" + m.paragraph;

  // A bookmark's own four values, within what the laptop takes; null when it is not one.
  function validMark(data) {
    if (!data || typeof data !== "object") return null;
    const count = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
    if (!count(data.chapter, 999999) || !count(data.paragraph, 1e6)) return null;
    if (!count(data.created, Number.MAX_SAFE_INTEGER) || !count(data.updated, Number.MAX_SAFE_INTEGER)) return null;
    return { chapter: data.chapter, paragraph: data.paragraph, created: data.created, updated: data.updated };
  }

  // One entry per paragraph: the one changed last.
  function onePerParagraph(entries) {
    const byKey = new Map();
    for (const entry of entries) {
      const held = byKey.get(markKey(entry));
      if (!held || entry.updated > held.updated) byKey.set(markKey(entry), entry);
    }
    return [...byKey.values()];
  }

  // The device's list from what was stored: {chapter, paragraph, created, updated,
  // deleted, synced}, one per paragraph. A removed one is kept, as `deleted`, until the
  // laptop has taken the removal; `synced` is false until the laptop has seen the entry
  // as it is.
  function deviceMarks(data) {
    if (!Array.isArray(data)) return [];
    const entries = [];
    for (const item of data) {
      const mark = validMark(item);
      if (mark && typeof item.deleted === "boolean")
        entries.push({ ...mark, deleted: item.deleted, synced: item.synced === true });
    }
    return onePerParagraph(entries);
  }

  // The laptop's answer {bookmarks: [...]} as the bookmarks that are set there; null when
  // it is not such an answer. One bad entry makes the whole answer bad: an entry left out
  // would pass for "the laptop does not have it" and be dropped here.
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

  // The list with a bookmark set on a paragraph. One that is set stays as it is (the same
  // list comes back). The change is later than the entry it replaces (a removed one, kept
  // for the laptop), so there it wins over that one.
  function setMark(list, chapter, paragraph, now) {
    const old = list.find((m) => m.chapter === chapter && m.paragraph === paragraph);
    if (old && !old.deleted) return list;
    const updated = Math.max(now, old ? old.updated + 1 : 0);
    return [...list.filter((m) => m !== old), { chapter, paragraph, created: now, updated, deleted: false, synced: false }];
  }

  // The list with the bookmark on a paragraph removed; the same list if none is set there.
  function removeMark(list, chapter, paragraph, now) {
    const old = list.find((m) => m.chapter === chapter && m.paragraph === paragraph);
    if (!old || old.deleted) return list;
    const gone = { ...old, updated: Math.max(now, old.updated + 1), deleted: true, synced: false };
    return list.map((m) => (m === old ? gone : m));
  }

  // What the next request carries: the entries the laptop has not seen, at most
  // MARK_BATCH (the rest go in the next round). None: the exchange only asks.
  function marksToSend(list) {
    return list
      .filter((m) => !m.synced)
      .slice(0, MARK_BATCH)
      .map(({ chapter, paragraph, created, updated, deleted }) => ({ chapter, paragraph, created, updated, deleted }));
  }

  // The device's list after an exchange. sent: what the request carried (nothing when it
  // only asked); current: the list now; server: the laptop's answer, the bookmarks set
  // there once it had taken the request in. The answer becomes the list, except for what
  // the laptop has not seen: an entry changed while the request was under way, and one
  // that did not fit into it. A sent entry missing from the answer is gone: a removal has
  // been taken, a bookmark in a chapter the book does not have was ignored.
  function mergeMarks(sent, current, server) {
    const sentAt = new Map(sent.map((m) => [markKey(m), m.updated]));
    const next = new Map(server.map((m) => [markKey(m), { ...m, deleted: false, synced: true }]));
    for (const entry of current) {
      if (entry.synced) continue; // the laptop gave it, and now says what became of it
      if (sentAt.get(markKey(entry)) === entry.updated) continue; // the laptop has dealt with it
      next.set(markKey(entry), entry);
    }
    return [...next.values()];
  }

  // The bookmarks to show: the ones set on a paragraph the text has, in reading order.
  function shownMarks(list, chapters) {
    const at = new Map(chapters.map((c, n) => [c.index, n]));
    const known = (m) => at.has(m.chapter) && m.paragraph < chapters[at.get(m.chapter)].paragraphs.length;
    return list
      .filter((m) => !m.deleted && known(m))
      .sort((x, y) => at.get(x.chapter) - at.get(y.chapter) || x.paragraph - y.paragraph);
  }

  // The start of a paragraph, as a bookmark is listed with it.
  function excerpt(paragraph, max = MARK_SAMPLE) {
    const cut = paragraph.slice(0, max);
    const last = cut.charCodeAt(cut.length - 1);
    // Not half of a character made of two code units.
    return cut.length < paragraph.length && last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
  }

  // --- bookmarks --------------------------------------------------------------------

  // The device's copy of a book's bookmarks is in localStorage under "bookmarks:<id>".
  // It is exchanged with the laptop when the reader opens, a moment after a change, and
  // when the reader is left, which is how the phone comes to have the same ones.
  const MARK_ROUNDS = 25; // requests in one exchange, when much was changed without the laptop
  const markRuns = new Set(); // books whose exchange is under way
  const markAgain = new Set(); // ... and those asked for again meanwhile
  let markTimer = null;

  function readMarks(id) {
    try {
      return deviceMarks(JSON.parse(localStorage.getItem("bookmarks:" + id) || "[]"));
    } catch {
      return [];
    }
  }

  // Storage full or turned off: the change is not kept (and so not sent); nothing throws.
  function writeMarks(id, list) {
    return keep("bookmarks:" + id, JSON.stringify(list));
  }

  // Sends what the laptop has not seen (or only asks), and takes its answer; in rounds,
  // until nothing is left to send. A request that fails changes nothing: what was not
  // taken goes with the next exchange.
  async function exchangeMarks(id, keepalive) {
    const path = "/api/books/" + encodeURIComponent(id) + "/bookmarks";
    for (let round = 0; round < MARK_ROUNDS; round++) {
      const sent = marksToSend(readMarks(id));
      let answer;
      try {
        answer =
          sent.length > 0
            ? await api(path, { method: "POST", body: { bookmarks: sent }, keepalive })
            : await api(path);
      } catch {
        return;
      }
      const server = serverMarks(answer);
      if (!server) return; // not an answer: as a request that failed
      // What was set or removed while the request was under way stays, to go next.
      const next = mergeMarks(sent, readMarks(id), server);
      if (!writeMarks(id, next)) return; // the next round would send the same again
      if (reader && reader.id === id) showMarks();
      if (marksToSend(next).length === 0) return;
    }
  }

  // One exchange at a time per book. Asked for during one, another follows it: the list
  // may have changed since that one read it.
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

  // --- the reader -------------------------------------------------------------------

  // The book as text: one chapter on screen (a part of it when it is very long), as pages
  // turned by a tap, a swipe or a key, or as one scroll. It shares the book's position
  // with the player: "Read from here" and "Listen from here" lead to the same place.
  const readView = $("#view-read");
  const stage = $("#read-stage"); // what the text is seen through; taps land on it
  const pageBox = $("#read-text"); // the text
  const slider = $("#read-slider");
  const contentsBox = $("#read-contents");
  const queryBox = $("#read-query");
  const measure = document.createRange();
  const texts = new Map(); // book id -> its text, kept for as long as the page lives
  const SEND_AFTER_MS = 2000; // the laptop hears of a move or a bookmark this long after the last one
  const REST_MS = 400; // a scroll that has stood still this long has come to rest
  const SEARCH_AFTER_MS = 250; // the search runs this long after the last key
  const SWIPE_PX = 40;
  const SLIDER_STEPS = 1000;
  const MAX_LINE_EM = 40; // a wide window gets one centred column, at most this wide
  let look = readLook();
  // The book in the reader view, null while that is not shown: {id, book, meta, text, at,
  // part, from, els, lines, page, pages, pitch, place, moved, menu, hit, hits}.
  // at, part, from: the chapter laid out (where it is in the text's list), which part of
  // it, and that part's first paragraph. els: the paragraphs laid out. lines: pages mode,
  // the page of each line of a paragraph, kept from one layout to the next. page, pages,
  // pitch: pages mode, the page in view, how many there are, how far apart they lie.
  // place: where the user is. moved: whether they have gone anywhere since it opened.
  // hit: the paragraph tinted after a search. hits: what the search found.
  let reader = null;
  let restTimer = null; // set while a scroll has not come to rest
  let sendTimer = null;
  let searchTimer = null;
  let ownTop = 0; // scroll mode: where the reader itself last put the text
  let sliding = false; // the user holds the progress slider
  let touch = null; // where a finger went down on the text
  let wakeLock = null;
  let wakeAsked = false; // the browser is being asked for it

  const lastOf = (list) => list[list.length - 1];
  const readChapter = () => reader.text.chapters[reader.at];

  function readLook() {
    let kept = null;
    try {
      kept = JSON.parse(localStorage.getItem("reader") || "null");
    } catch {
      kept = null;
    }
    return readerLook(kept, matchMedia("(prefers-color-scheme: dark)").matches);
  }

  // The whole book's text. All of it is asked for once in the page's life; after that
  // the laptop is only asked whether it has changed. Text held also serves when the
  // laptop cannot be reached.
  async function loadText(id) {
    const path = "/api/books/" + encodeURIComponent(id) + "/text";
    const held = texts.get(id);
    let data;
    try {
      data = await api(held ? path + "?have=" + held.version : path);
      if (held && data && data.unchanged === true && data.version === held.version) return held;
      // "Unchanged" from a version this page does not hold: all of it, then.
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

  // The book as the laptop lists it: the chapters' names, and which of them have audio.
  function setReaderBook(book) {
    reader.book = book;
    reader.meta = new Map(book.chapters.map((c) => [c.index, c]));
  }

  function readName(index) {
    const chapter = reader.meta.get(index);
    return chapter ? chapterName(chapter) : "";
  }

  // --- the reader's page ------------------------------------------------------------

  // The part before (-1) or after (1) the one laid out: of the same chapter, else the
  // nearest part of the chapter beside it. null where the book begins or ends.
  function partBeside(dir) {
    const { text, at, part } = reader;
    if (part + dir >= 0 && part + dir < partCount(text.chapters[at].paragraphs.length)) return { at, part: part + dir };
    const beside = text.chapters[at + dir];
    if (!beside) return null;
    return { at: at + dir, part: dir > 0 ? 0 : partCount(beside.paragraphs.length) - 1 };
  }

  // Scroll mode's ways on, above and below the text: to the rest of a long chapter, else
  // to the chapter beside it. (Pages turn by themselves from one to the next.)
  function showTurns() {
    const set = (button, to, part, chapter) => {
      button.hidden = !to;
      if (to) button.textContent = t(to.at === reader.at ? part : chapter);
    };
    set($("#read-prev"), partBeside(-1), "readPrevPage", "playPrev");
    set($("#read-next"), partBeside(1), "readNextPage", "playNext");
  }

  // Lays out a part of a chapter: its paragraphs as plain text (textContent, never HTML),
  // the heading line as a heading.
  function buildPart(at, part) {
    const chapter = reader.text.chapters[at];
    const size = partSize(chapter.paragraphs.length);
    const from = part * size;
    Object.assign(reader, { at, part, from, page: 0, hit: null });
    reader.els = chapter.paragraphs.slice(from, from + size).map((words, n) => {
      const el = document.createElement(chapter.heading && from + n === 0 ? "h2" : "p");
      el.textContent = words;
      return el;
    });
    pageBox.replaceChildren(...reader.els);
    if (!partBeside(1)) {
      const end = document.createElement("p");
      end.className = "read-end";
      end.textContent = t("readEndOfBook");
      pageBox.append(end);
    }
    showTurns();
    layout();
  }

  // Sizes the text for the mode. Pages are columns as wide as the page (CSS
  // multi-column), side by side in one row, and the text is moved so that one of them
  // is in view. From one to the next it is the stage's width, which puts the columns
  // beside the one in view outside the stage: never a part of one in sight.
  function layout() {
    const paged = look.mode === "pages";
    stage.classList.toggle("pages", paged);
    stage.classList.toggle("scroll", !paged);
    pageBox.style.fontSize = look.size + "px";
    pageBox.style.lineHeight = String(READ_SPACINGS[look.spacing]);
    reader.lines = new Map();
    if (!paged) {
      for (const key of ["width", "height", "columnWidth", "columnGap", "transform"]) pageBox.style[key] = "";
      reader.page = 0;
      reader.pages = 1;
      return;
    }
    stage.scrollTop = 0; // left over from scroll mode
    const box = getComputedStyle(stage);
    const sides = parseFloat(box.paddingLeft) + parseFloat(box.paddingRight);
    const ends = parseFloat(box.paddingTop) + parseFloat(box.paddingBottom);
    // In whole pixels: a fraction would add up over many pages.
    const width = Math.max(1, Math.floor(Math.min(stage.clientWidth - sides, MAX_LINE_EM * look.size)));
    const gap = Math.max(0, stage.clientWidth - width);
    pageBox.style.width = width + "px";
    pageBox.style.height = Math.max(1, Math.floor(stage.clientHeight - ends)) + "px";
    pageBox.style.columnWidth = width + "px";
    pageBox.style.columnGap = gap + "px";
    reader.pitch = width + gap;
    // The last thing in the text is on the last page.
    const end = pageBox.lastElementChild;
    reader.pages = end ? lastOf(linePages(end)) + 1 : 1;
    reader.page = Math.min(reader.page, reader.pages - 1);
    showPage();
  }

  function showPage() {
    pageBox.style.transform = reader.page > 0 ? "translateX(" + -reader.page * reader.pitch + "px)" : "";
  }

  // Pages mode: the page a box is on, by its left edge. A pixel of slack: a box may sit
  // a fraction left of where its column starts.
  function pageAt(left) {
    return Math.max(0, Math.floor((left - pageBox.getBoundingClientRect().left + 1) / reader.pitch));
  }

  // Pages mode: the page each line of a paragraph is on, top to bottom. A paragraph that
  // goes on in the next column has its further lines there. Kept until the next layout.
  function linePages(el) {
    const kept = reader.lines.get(el);
    if (kept) return kept;
    const pages = [];
    let top = 0;
    let bottom = 0;
    measure.selectNodeContents(el);
    for (const box of measure.getClientRects()) {
      if (box.width === 0 || box.height === 0) continue;
      const page = pageAt(box.left);
      const middle = (box.top + box.bottom) / 2;
      // More of the same line: a run in another script has a box of its own.
      if (pages.length > 0 && page === lastOf(pages) && middle > top && middle < bottom) continue;
      pages.push(page);
      top = box.top;
      bottom = box.bottom;
    }
    // No text, no lines: the page the empty paragraph itself is on.
    if (pages.length === 0) pages.push(pageAt(el.getBoundingClientRect().left));
    reader.lines.set(el, pages);
    return pages;
  }

  // Where in `els` the first paragraph is for which `test` holds, when it holds for
  // every one after it too; their count when it holds for none.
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

  // Scroll mode: where on screen the top line is looked for, and put: under the stage's
  // padding, so that it has the same air above it as a chapter's first line.
  function topLine() {
    return stage.getBoundingClientRect().top + parseFloat(getComputedStyle(stage).paddingTop);
  }

  const lineHeightOf = (el) => parseFloat(getComputedStyle(el).lineHeight) || look.size * READ_SPACINGS[look.spacing];

  // The first paragraph with a line on screen, as {n, above, height}: where it is in
  // `els`, and how much of its height is above the top (in lines for a page, in pixels
  // for a scroll: only the proportion counts). null when nothing is laid out.
  function topParagraph() {
    if (reader.els.length === 0) return null;
    let found;
    if (look.mode === "pages") {
      const n = firstEl((el) => lastOf(linePages(el)) >= reader.page);
      const on = n < reader.els.length ? linePages(reader.els[n]) : [];
      found = { n, above: on.filter((page) => page < reader.page).length, height: on.length };
    } else {
      const top = topLine();
      const n = firstEl((el) => el.getBoundingClientRect().bottom > top + 1);
      const box = n < reader.els.length ? reader.els[n].getBoundingClientRect() : null;
      found = { n, above: box ? top - box.top : 0, height: box ? box.height : 0 };
    }
    // Past the text (only what follows it is on screen): its end.
    return found.n < reader.els.length ? found : { n: reader.els.length - 1, above: 1, height: 1 };
  }

  // The place of what is on screen: the first line at the top.
  function placeNow() {
    const chapter = readChapter();
    const top = topParagraph();
    if (!top) return { chapter: chapter.index, paragraph: reader.from, offset: 0 };
    const paragraph = reader.from + top.n;
    const offset = offsetAbove(chapter.paragraphs[paragraph].length, top.above, top.height);
    return { chapter: chapter.index, paragraph, offset: Math.min(offset, 1e6) }; // the most a position holds
  }

  // The paragraphs with a line on screen, as [first, last] (their numbers in the
  // chapter); null when there is none. Pages: on the page in view. Scroll: from the top
  // line to the bottom of what is seen.
  function onScreen() {
    let first;
    let after;
    if (look.mode === "pages") {
      first = firstEl((el) => lastOf(linePages(el)) >= reader.page);
      after = firstEl((el) => linePages(el)[0] > reader.page);
    } else {
      const top = topLine();
      const bottom = stage.getBoundingClientRect().bottom;
      first = firstEl((el) => el.getBoundingClientRect().bottom > top + 1);
      after = firstEl((el) => el.getBoundingClientRect().top >= bottom - 1);
    }
    return after > first ? [reader.from + first, reader.from + after - 1] : null;
  }

  // Where the character at an offset of a paragraph is drawn; null when the page cannot
  // tell.
  function charBox(el, offset) {
    const words = el.firstChild;
    if (!words || words.nodeType !== Node.TEXT_NODE || offset >= words.length) return null;
    measure.setStart(words, offset);
    measure.setEnd(words, offset + 1);
    const boxes = measure.getClientRects();
    return boxes.length > 0 ? boxes[0] : null;
  }

  // Shows a place: lays out the part of its chapter unless that is on screen, then
  // brings its line to the page in view, or to the top of the scroll. An offset is only
  // about right, so the line is taken by the proportion (see lineOf). found: the place
  // is a search hit, whose offset is the very character: then the line is the one that
  // character is drawn on. Showing is not moving: the caller says when the user has
  // gone there.
  function showPlace(place, found = false) {
    const to = pullIn(reader.text.chapters, place);
    const chapter = reader.text.chapters[to.at];
    const part = Math.floor(to.paragraph / partSize(chapter.paragraphs.length));
    if (to.at !== reader.at || part !== reader.part) buildPart(to.at, part);
    const el = reader.els[to.paragraph - reader.from];
    if (!el) return; // a chapter without text
    const length = chapter.paragraphs[to.paragraph].length;
    const drawn = found ? charBox(el, to.offset) : null;
    if (look.mode === "pages") {
      const on = linePages(el);
      reader.page = drawn ? Math.min(pageAt(drawn.left), reader.pages - 1) : on[lineOf(on.length, length, to.offset)];
      showPage();
      return;
    }
    const box = el.getBoundingClientRect();
    const lineHeight = lineHeightOf(el);
    let down; // from the paragraph's top to the line's
    if (drawn) down = drawn.top - (lineHeight - drawn.height) / 2 - box.top;
    else {
      const lines = Math.max(1, Math.round(box.height / lineHeight));
      down = (lineOf(lines, length, to.offset) * box.height) / lines;
    }
    stage.scrollTop += box.top + down - topLine();
    ownTop = stage.scrollTop;
  }

  // The text is laid out anew (the window's size or a display setting changed): the
  // place stays, and none of this is a move by the user.
  function relayout() {
    layout();
    // A scroll that has not come to rest goes on from where it is.
    if (restTimer === null) showPlace(reader.place);
    showChrome();
  }

  // --- moving in the reader ---------------------------------------------------------

  // The user has moved: a page turn, a scroll come to rest, or a jump. The place on
  // screen becomes the book's position, and the laptop hears of it a moment after the
  // last move. A position set by listening holds the second the audio was at: it stays
  // while the reader is in its paragraph, so that going back to the player resumes right
  // there. (Laying out the text, opening the reader, a display setting and a resize
  // never come here.)
  function readerMoved() {
    clearTimeout(restTimer);
    restTimer = null;
    if (reader.hit) reader.hit.classList.remove("hit");
    reader.hit = null;
    reader.moved = true;
    reader.place = placeNow();
    ownTop = stage.scrollTop;
    const { id, place } = reader;
    const pos = readMirror(id);
    const there = pos && pos.chapter === place.chapter && pos.paragraph === place.paragraph;
    if (!there || (pos.seconds === null && pos.offset !== place.offset))
      movePosition(id, place.chapter, place.paragraph, null, true, place.offset);
    clearTimeout(sendTimer);
    sendTimer = setTimeout(() => pushPosition(id), SEND_AFTER_MS);
    showChrome();
  }

  // A scroll still on its way counts as come to rest. Asked before the book's position
  // is read for another view, or sent.
  function settleReader() {
    if (reader && restTimer !== null) readerMoved();
  }

  // A jump: to a chapter, a bookmark, a search hit, or to where the slider was let go.
  function jumpTo(place, found = false) {
    showPlace(place, found);
    readerMoved();
    if (!found) return;
    // The paragraph the hit is in stays tinted until the user moves on.
    reader.hit = reader.els[pullIn(reader.text.chapters, place).paragraph - reader.from] || null;
    if (reader.hit) reader.hit.classList.add("hit");
  }

  // A page turn. Past the last page comes the first page of what follows (the rest of a
  // long chapter, else the next chapter); before the first page, the LAST page of what
  // comes before. Where the book begins or ends, nothing.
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

  // Scroll mode's controls above and below the text. Another chapter opens at its
  // beginning; the part before, of the same long chapter, where it ends: there the text
  // goes on into what was just read.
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
    if (!getSelection().isCollapsed) return; // the user is selecting text, not tapping
    const box = stage.getBoundingClientRect();
    const x = ev.clientX - box.left;
    // The middle third is for the menu, and so is any tap while it is shown, or where
    // there are no pages to turn. Else the left third goes back, the right third on.
    const middle = x >= box.width / 3 && x < (box.width * 2) / 3;
    if (reader.menu || look.mode !== "pages" || middle) setMenu(!reader.menu);
    else turnPage(x < box.width / 3 ? -1 : 1);
  });

  // A finger drawn sideways over a page turns it, as it would a leaf.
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
    // Far enough, and sideways: not a tap, nor a finger that slid down the page.
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < 1.5 * Math.abs(dy)) return;
    if (ev.cancelable) ev.preventDefault(); // no tap follows it
    turnPage(dx < 0 ? 1 : -1);
  });

  // Pages turn from the keyboard too. (Scroll mode needs nothing: the browser scrolls
  // the stage by itself.)
  document.addEventListener("keydown", (ev) => {
    if (!reader || look.mode !== "pages" || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    if (readView.querySelector("dialog[open]")) return;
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
        // Pages do not scroll. Should the browser move the stage all the same (its own
        // "find in page" may), back it goes.
        if (stage.scrollLeft !== 0) stage.scrollLeft = 0;
        if (stage.scrollTop !== 0) stage.scrollTop = 0;
        return;
      }
      // Where the reader itself put the text: not the user's doing.
      if (Math.abs(stage.scrollTop - ownTop) < 2) return;
      reader.moved = true; // a position the laptop gives now no longer moves the text
      clearTimeout(restTimer);
      restTimer = setTimeout(readerMoved, REST_MS);
    },
    { passive: true },
  );

  // The window changed size, or the phone was turned: the same place in the new layout.
  new ResizeObserver(() => {
    if (reader && !readView.hidden) relayout();
  }).observe(stage);

  $("#read-prev").addEventListener("click", () => {
    if (reader) turnPart(-1);
  });
  $("#read-next").addEventListener("click", () => {
    if (reader) turnPart(1);
  });
  $("#read-page-prev").addEventListener("click", () => {
    if (reader) turnPage(-1);
  });
  $("#read-page-next").addEventListener("click", () => {
    if (reader) turnPage(1);
  });

  // --- the reader's menu ------------------------------------------------------------

  // The menu: a bar over the top of the text and one over its foot. Hidden when the
  // reader opens; a tap in the middle of the text shows or hides it.
  function setMenu(on) {
    reader.menu = on;
    $("#read-top").hidden = !on;
    $("#read-bottom").hidden = !on;
    $("#read-menu").setAttribute("aria-expanded", String(on));
    if (on) refreshReaderBook();
  }

  // The laptop renders on while the user reads. When the menu is shown it is asked
  // again, so that "Listen from here" and the contents know which chapters have audio by
  // now. No answer: what was known stays.
  function refreshReaderBook() {
    const { id } = reader;
    api("/api/books/" + encodeURIComponent(id)).then(
      (book) => {
        if (!reader || reader.id !== id) return;
        setReaderBook(book);
        showChrome();
      },
      () => {},
    );
  }

  // at: where the chapter is in the text's list.
  function progressText(fraction, at) {
    return t("readProgress", { percent: percentOf(fraction), n: at + 1, total: reader.text.chapters.length });
  }

  // What is written around the text: the chapter's name, how far through the book the
  // place is, whether what is on screen has a bookmark, and whether the chapter can be
  // listened to.
  function showChrome() {
    const { id, text, at, place } = reader;
    const chapter = text.chapters[at];
    const paged = look.mode === "pages";
    const fraction = bookFraction(text.chapters, text.sizes, place);
    const progress = progressText(fraction, at);
    $("#read-back").href = "#/book/" + id;
    $("#read-chapter").textContent = readName(chapter.index);
    $("#read-progress").textContent = paged ? progress + " · " + (reader.page + 1) + " / " + reader.pages : progress;
    $("#read-page-prev").hidden = !paged;
    $("#read-page-next").hidden = !paged;
    if (!sliding) {
      slider.value = String(Math.round(fraction * SLIDER_STEPS));
      slider.setAttribute("aria-valuetext", progress);
      $("#read-slide-label").textContent = progress;
    }
    // Only a chapter whose audio can be played now.
    const listed = reader.meta.get(chapter.index);
    $("#read-listen").hidden = !(listed && listed.audio_seconds > 0);
    showMarks();
  }

  // The bookmarks on what is on screen.
  function marksHere() {
    const range = onScreen();
    if (!range) return [];
    const chapter = readChapter().index;
    return shownMarks(readMarks(reader.id), reader.text.chapters).filter(
      (m) => m.chapter === chapter && m.paragraph >= range[0] && m.paragraph <= range[1],
    );
  }

  // The bookmark control is "set" when a paragraph on screen has a bookmark.
  function showMarks() {
    const set = marksHere().length > 0;
    const toggle = $("#read-mark");
    toggle.classList.toggle("on", set);
    toggle.setAttribute("aria-label", t(set ? "readBookmarkRemove" : "readBookmarkAdd"));
    if (contentsBox.open) renderMarks();
  }

  // A change to the list made in the reader: shown at once, and sent to the laptop a
  // moment after the last one (several changes go together).
  function changeMarks(change) {
    const { id } = reader;
    writeMarks(id, change(readMarks(id), Date.now()));
    showMarks();
    clearTimeout(markTimer);
    markTimer = setTimeout(() => syncMarks(id), SEND_AFTER_MS);
  }

  // Pressed when set, it removes every bookmark on screen; else it sets one at the place.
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

  $("#read-menu").addEventListener("click", () => {
    if (reader) setMenu(!reader.menu);
  });

  // A sheet closes by its Close button, or by a tap beside it.
  for (const box of readView.querySelectorAll("dialog")) {
    box.addEventListener("click", (ev) => {
      const edge = box.getBoundingClientRect();
      const inside =
        ev.clientX >= edge.left && ev.clientX < edge.right && ev.clientY >= edge.top && ev.clientY < edge.bottom;
      if ((ev.target === box && !inside) || ev.target.closest("[data-close]")) box.close();
    });
  }

  // --- contents and bookmarks -------------------------------------------------------

  // One sheet, two lists. marks: the bookmarks are shown, else the chapters.
  function showTab(marks) {
    $("#read-tab-chapters").setAttribute("aria-selected", String(!marks));
    $("#read-tab-marks").setAttribute("aria-selected", String(marks));
    $("#read-chapters").hidden = marks;
    $("#read-marks-box").hidden = !marks;
  }

  // Every chapter of the book, rendered or not: each can be read. Returns the row of
  // the one on screen.
  function renderContents() {
    let current = null;
    $("#read-chapters").replaceChildren(
      ...reader.text.chapters.map((chapter, at) => {
        const li = document.createElement("li");
        const row = document.createElement("button");
        row.type = "button";
        row.className = "row";
        row.dataset.at = at;
        const name = document.createElement("span");
        name.textContent = readName(chapter.index);
        row.append(name);
        const listed = reader.meta.get(chapter.index);
        if (listed && listed.audio_seconds > 0) {
          const audio = document.createElement("span");
          audio.className = "muted";
          audio.textContent = t("readHasAudio");
          row.append(audio);
        }
        if (at === reader.at) {
          li.classList.add("current");
          row.setAttribute("aria-current", "true");
          current = li;
        }
        li.append(row);
        return li;
      }),
    );
    return current;
  }

  // The bookmarks: the chapter's name, how the paragraph begins, and the day it was set.
  // A tap on one goes there; each can be removed.
  function renderMarks() {
    const { id, text } = reader;
    const marks = shownMarks(readMarks(id), text.chapters);
    const chapters = new Map(text.chapters.map((c) => [c.index, c]));
    $("#read-marks-none").hidden = marks.length > 0;
    $("#read-marks").hidden = marks.length === 0;
    $("#read-marks").replaceChildren(
      ...marks.map((m) => {
        const li = document.createElement("li");
        const row = document.createElement("button");
        row.type = "button";
        row.className = "row";
        const name = document.createElement("strong");
        name.textContent = readName(m.chapter);
        const words = document.createElement("span");
        words.textContent = excerpt(chapters.get(m.chapter).paragraphs[m.paragraph]);
        const day = document.createElement("span");
        day.className = "muted";
        day.textContent = new Date(m.created).toLocaleDateString(lang);
        row.append(name, words, day);
        const drop = document.createElement("button");
        drop.type = "button";
        drop.className = "plain drop";
        drop.textContent = "×";
        drop.setAttribute("aria-label", t("readBookmarkRemove"));
        for (const button of [row, drop]) {
          button.dataset.chapter = m.chapter;
          button.dataset.paragraph = m.paragraph;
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

  $("#read-contents-open").addEventListener("click", () => {
    if (reader) openContents();
  });
  $("#read-tab-chapters").addEventListener("click", () => showTab(false));
  $("#read-tab-marks").addEventListener("click", () => showTab(true));

  // A chapter chosen from the contents opens at its start.
  $("#read-chapters").addEventListener("click", (ev) => {
    const row = ev.target.closest("button[data-at]");
    const chapter = row && reader && reader.text.chapters[Number(row.dataset.at)];
    if (!chapter) return;
    contentsBox.close();
    setMenu(false);
    jumpTo({ chapter: chapter.index, paragraph: 0, offset: 0 });
  });

  $("#read-marks").addEventListener("click", (ev) => {
    const button = ev.target.closest("button[data-chapter]");
    if (!button || !reader) return;
    const chapter = Number(button.dataset.chapter);
    const paragraph = Number(button.dataset.paragraph);
    if (button.classList.contains("drop")) {
      changeMarks((list, now) => removeMark(list, chapter, paragraph, now));
      return;
    }
    contentsBox.close();
    setMenu(false);
    jumpTo({ chapter, paragraph, offset: 0 });
  });

  // --- search -----------------------------------------------------------------------

  // A hit: the chapter's name, and the words around the match, which stands out.
  function hitRow(hit, n) {
    const li = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.className = "row";
    row.dataset.hit = n;
    const name = document.createElement("span");
    name.className = "muted";
    name.textContent = readName(hit.chapter);
    const words = document.createElement("span");
    const match = document.createElement("mark");
    match.textContent = hit.match;
    words.append(hit.before, match, hit.after); // strings become text, never HTML
    row.append(name, words);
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

  // The search runs as the query is typed, a moment after the last key.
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
    if (!ev.isComposing) searchSoon(); // not while an input method is still putting a word together
  });
  queryBox.addEventListener("compositionend", searchSoon);
  queryBox.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || ev.isComposing) return;
    runSearch();
    queryBox.blur(); // puts away the phone's keyboard, which lies over the results
  });

  // A tap on a hit goes to the match and closes the search.
  $("#read-hits").addEventListener("click", (ev) => {
    const row = ev.target.closest("button[data-hit]");
    const hit = row && reader && reader.hits[Number(row.dataset.hit)];
    if (!hit) return;
    $("#read-search").close();
    setMenu(false);
    jumpTo(hit, true);
  });

  // --- display settings -------------------------------------------------------------

  // Kept per device in localStorage ("reader"), never sent to the laptop.
  function showLook() {
    for (const theme of READ_THEMES) readView.classList.toggle("theme-" + theme, theme === look.theme);
    for (const button of readView.querySelectorAll("[data-look]")) {
      const key = button.dataset.look;
      if (key !== "size") button.setAttribute("aria-pressed", String(look[key] === button.dataset.value));
    }
    $("#read-size").textContent = String(look.size);
    $("#read-smaller").disabled = look.size === READ_SIZES[0];
    $("#read-larger").disabled = look.size === lastOf(READ_SIZES);
    // Keeping the screen on is the browser's to give. Where it cannot, the setting says so.
    const can = "wakeLock" in navigator;
    $("#read-awake").checked = can && look.awake;
    $("#read-awake").disabled = !can;
    $("#read-awake-none").hidden = can;
  }

  // A change applies at once and keeps the place.
  function setLook(change) {
    // Only what the user has chosen is kept, so a theme never picked keeps following the
    // system's dark setting when something else is changed.
    let kept = null;
    try {
      kept = JSON.parse(localStorage.getItem("reader") || "null");
    } catch {
      kept = null;
    }
    const chosen = { ...(kept && typeof kept === "object" ? kept : {}), ...change };
    keep("reader", JSON.stringify(chosen)); // if it cannot be kept, it applies now all the same
    look = readerLook(chosen, matchMedia("(prefers-color-scheme: dark)").matches);
    showLook();
    if (!reader) return;
    if ("mode" in change || "size" in change || "spacing" in change) relayout();
    if ("awake" in change) keepAwake();
  }

  $("#read-settings-open").addEventListener("click", () => {
    showLook();
    $("#read-settings").showModal();
  });
  $("#read-settings").addEventListener("click", (ev) => {
    const button = ev.target.closest("[data-look]");
    if (!button) return;
    const key = button.dataset.look;
    if (key !== "size") return setLook({ [key]: button.dataset.value });
    // Smaller and larger: one step along the sizes.
    const size = READ_SIZES[READ_SIZES.indexOf(look.size) + Number(button.dataset.value)];
    if (size) setLook({ size });
  });
  $("#read-awake").addEventListener("change", (ev) => setLook({ awake: ev.target.checked }));

  // Keeps the screen on while the reader is shown, if the user asked for that and the
  // browser can. The browser lets go of it whenever the page is hidden, so it is asked
  // again when the page is back.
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
    if (wakeLock && !wanted()) keepAwake(); // the reader was left while the browser was asked
  }

  // --- the progress slider and "Listen from here" -----------------------------------

  // The slider runs over the whole book: its value is the share of the book's characters
  // before the place. While it is held, the label says where it would go; let go, the
  // reader goes there. (As for the player's scrubber: whichever event says first that
  // the hold is over counts.)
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

  // "Listen from here" opens the player on the chapter on screen, playing. The player
  // starts by the book's position, which stands only while its paragraph is on screen
  // (it holds the second the audio was at). Anywhere else (another chapter, a newer
  // position from the phone) the place on screen goes first.
  $("#read-listen").addEventListener("click", () => {
    if (!reader) return;
    settleReader();
    const { id } = reader;
    const chapter = readChapter().index;
    const pos = readMirror(id);
    const range = onScreen();
    const seen = pos && pos.chapter === chapter && range && pos.paragraph >= range[0] && pos.paragraph <= range[1];
    if (!seen) {
      const place = placeNow();
      movePosition(id, place.chapter, place.paragraph, null, true, place.offset);
    }
    sessionStorage.setItem("autoplay", "1");
    const to = "#/book/" + id + "/play/" + chapter;
    // Already there when Back was pressed and the player has not shown yet: no hashchange
    // would come, and the flag would wait for some later opening of the player.
    if (location.hash === to) route();
    else location.replace(to); // in the reader's place, as above
  });

  // --- opening and leaving the reader -----------------------------------------------

  // Opens the reader at a place, or brings it to one: not a move by the user.
  function openAt(place) {
    clearTimeout(restTimer); // a scroll of the user's is not taken for one to this place
    restTimer = null;
    reader.place = pullIn(reader.text.chapters, place);
    showPlace(reader.place);
    showChrome();
  }

  async function showRead(id) {
    stopPolling();
    const seq = ++viewSeq;
    if (reader && reader.id === id && !readView.hidden) {
      // On screen already (the language was changed): only what is written around the text.
      showTurns();
      showChrome();
      return;
    }
    const base = "/api/books/" + encodeURIComponent(id);
    const [book, text, server, late] = await withPosition(id, [api(base), loadText(id)]);
    if (seq !== viewSeq || location.hash !== "#/book/" + id + "/read") return;
    rerender = () => showRead(id);
    leaveReader(); // another book's, if the address was changed by hand
    // Shown before the text is laid out: the place is found by measuring it. This is
    // also when the player, if the user comes from it, records where it was.
    show("read", book.title);
    reader = { id, text, at: -1, part: -1, from: 0, els: [], lines: new Map(), page: 0, pages: 1, pitch: 1 };
    Object.assign(reader, { place: null, moved: false, menu: false, hit: null, hits: [] });
    setReaderBook(book);
    showLook();
    setMenu(false);
    // At the book's position; a book never opened, at its beginning.
    openAt(newestPosition(id, server) || { chapter: text.chapters[0].index, paragraph: 0, offset: 0 });
    // A newer position, set on the phone, that the laptop gives only now: the reader goes
    // there, unless the user has moved meanwhile.
    const arrive = (newer) => {
      if (newer && reader && reader.id === id && !reader.moved) openAt(newer);
    };
    // Not in time, and this browser has no position to send and hear the laptop's by.
    if (server === undefined && !readMirror(id)) late.then((pos) => arrive(pos && newestPosition(id, pos)));
    // As on the book page: a position the laptop has not heard of goes to it, and is sent
    // again to hear what it holds when its own did not come in time.
    if (server === undefined) told.delete(id);
    pushPosition(id).then(arrive);
    syncMarks(id);
    keepAwake();
    stage.focus({ preventScroll: true }); // the keys turn pages, or scroll the text, at once
  }

  // The reader is left for another view. Called while its text is still on screen.
  function leaveReader() {
    if (!reader) return;
    settleReader();
    const { id } = reader;
    for (const timer of [sendTimer, markTimer, searchTimer]) clearTimeout(timer);
    for (const box of readView.querySelectorAll("dialog[open]")) box.close();
    $("#read-top").hidden = true;
    $("#read-bottom").hidden = true;
    sliding = false;
    reader = null;
    // No book's text stays in a view that is not shown.
    for (const el of [pageBox, $("#read-chapters"), $("#read-marks"), $("#read-hits")]) el.replaceChildren();
    queryBox.value = "";
    $("#read-search-note").textContent = "";
    keepAwake();
    // What the laptop has not heard of goes now, without waiting out the moment.
    pushPosition(id);
    syncMarks(id);
  }

  // The page goes to the background, or away: the same, in requests that outlive it.
  function readerHidden() {
    if (!reader) return;
    settleReader();
    pushPosition(reader.id);
    if (marksToSend(readMarks(reader.id)).length > 0) syncMarks(reader.id, true);
  }
  window.addEventListener("pagehide", readerHidden);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) readerHidden();
    keepAwake();
  });

  showLook();

  // --- routing ----------------------------------------------------------------------

  async function route() {
    stopPolling();
    settleReader(); // where the user got to there is the book's position for the next view
    const hash = location.hash;
    try {
      const play = PLAY_HASH.exec(hash);
      if (!play) sessionStorage.removeItem("autoplay"); // it is for the player shown next only
      const read = /^#\/book\/([0-9a-f]{12})\/read$/.exec(hash);
      const m = /^#\/book\/([0-9a-f]{12})(\/cast|\/voices)?$/.exec(hash);
      if (play) await showPlay(play[1], Number(play[2]));
      else if (read) await showRead(read[1]);
      else if (m && m[2] === "/cast") await showCast(m[1]);
      else if (m && m[2] === "/voices") await showVoices(m[1]);
      else if (m) await showBook(m[1]);
      else await showLibrary();
    } catch (err) {
      fail(err);
    }
  }

  $("#lang").addEventListener("change", (ev) => {
    lang = ev.target.value;
    keep("lang", lang);
    applyStaticText();
    renderQueue();
    Promise.resolve(rerender()).catch(fail);
  });

  // Pairing link from the QR code: https://<laptop>:8443/#pair=<token>. The fragment
  // never reaches the server. Handled on load (pairToken, taken out above) and on
  // hashchange (the link opened in a tab that already shows the page).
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
  show("loading");
  navigate();
})();
