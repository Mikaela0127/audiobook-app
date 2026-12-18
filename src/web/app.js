// Phone UI: pairing, Library, Book, Cast. Plain DOM, no framework, no build step.
// All server text (titles, chapter names) is inserted with textContent, never as HTML.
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
  const views = ["loading", "pair", "library", "book", "cast", "voices", "play", "error"];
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

  async function api(path, { method = "GET", body, headers = {} } = {}) {
    const init = { method, headers: { ...headers }, credentials: "same-origin", cache: "no-store" };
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
    const [book] = await Promise.all([api("/api/books/" + encodeURIComponent(id)), loadQueue()]);
    if (seq !== viewSeq || location.hash !== "#/book/" + id) return; // the user moved on
    rerender = () => showBook(id);
    $("#book-stage").textContent = t("stage." + book.stage);
    $("#book-count").textContent = fmt(book.chapter_count);
    $("#book-chars").textContent = fmt(book.chars);
    $("#book-split").hidden = book.split !== "none";
    $("#chapters").replaceChildren(
      ...book.chapters.map((ch) => {
        const li = document.createElement("li");
        const name = document.createElement("span");
        name.textContent =
          ch.kind === "preamble" ? t("preamble") : ch.kind === "whole" ? t("wholeBook") : ch.title;
        name.classList.toggle("done", ch.attributed);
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

  const usd = (x) => Number(x).toFixed(x >= 1 ? 2 : 3);

  function attribError(code) {
    return code && window.I18N.en["aerr." + code] ? t("aerr." + code) : t("aerr.internal");
  }

  function renderAttribution(id, book) {
    const a = book.attribution;
    const total = book.chapter_count;
    const vars = { done: fmt(a.chapters_done), total: fmt(total) };
    const state = $("#attrib-state");
    state.textContent =
      a.state === "failed" ? t("attrib.failed", { error: attribError(a.error) }) : t("attrib." + a.state, vars);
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

    $("#attrib-cost").textContent =
      a.cost_usd_peak > 0
        ? t("attribCost", { usd: usd(a.cost_usd_peak) })
        : t("attribEstimate", { usd: usd(a.estimate_usd_peak) });

    const button = $("#attrib-toggle");
    const complete = a.chapters_done >= total;
    button.hidden = !active && complete;
    button.textContent = active
      ? t("attribStop")
      : a.chapters_done > 0 || a.failed.length > 0
        ? t("attribContinue")
        : t("attribStart");
    button.onclick = async () => {
      button.disabled = true;
      try {
        await api("/api/books/" + encodeURIComponent(id) + "/attribution", {
          method: "POST",
          body: { action: active ? "stop" : "start" },
        });
        await showBook(id);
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
    else state.textContent = firstReady ? t("render.first") : t("render.none");
    state.classList.toggle("warn", job.state === "failed");
    const bar = $("#render-progress");
    bar.hidden = !(job.state === "running" && job.total);
    bar.max = Math.max(job.total || 0, 1);
    bar.value = job.done || 0;
    $("#render-help").textContent = r.approved ? t("renderHelpAhead") : t("renderHelp");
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

  // The player: one chapter's MP3 with the line being read under it. "Flag this line"
  // offers a new take of the line or another speaker for a quote in it.
  const chapterAudio = $("#play-audio");
  let playing_ = null; // {id, index, lines, book} of the player view
  let flagRun = null;
  let lastSave = 0;
  let restoring = false; // between a src change and its position being restored

  function savePosition(force = false) {
    if (!playing_ || restoring || chapterAudio.readyState < 1 || chapterAudio.ended) return;
    if (!force && Date.now() - lastSave < 3000) return;
    lastSave = Date.now();
    localStorage.setItem(posKey(playing_.id, playing_.index), String(chapterAudio.currentTime));
  }

  function closeFlag() {
    $("#flag-box").hidden = true;
    flagRun = null;
  }

  function leavePlayer() {
    chapterAudio.onloadedmetadata = null; // no late seek or autoplay in another view
    if (restoring) {
      playing_ = null; // never restored: nothing to save, and reopening loads it again
      restoring = false;
    } else {
      savePosition(true);
    }
    if (!chapterAudio.paused) chapterAudio.pause();
    closeFlag();
  }

  function posKey(id, index) {
    return "pos:" + id + ":" + index;
  }

  function runAt(lines, time) {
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
    return found >= 0 ? lines.runs[found] : null;
  }

  function speakerName(lines, idOrNarrator) {
    if (!idOrNarrator || idOrNarrator === "narrator") return t("narrator");
    return idOrNarrator
      .split("+")
      .map((x) => lines.names[x] || x)
      .join("+");
  }

  function showNow() {
    if (!playing_) return;
    const run = runAt(playing_.lines, chapterAudio.currentTime);
    $("#play-who").textContent = run ? speakerName(playing_.lines, run.voice) : "";
    $("#play-text").textContent = run ? run.text : "";
    $("#play-flag").disabled = !run;
  }

  chapterAudio.addEventListener("timeupdate", () => {
    showNow();
    savePosition();
  });
  chapterAudio.addEventListener("seeked", () => {
    showNow();
    savePosition(true);
  });
  chapterAudio.addEventListener("pause", () => savePosition(true));
  chapterAudio.addEventListener("ended", () => {
    if (!playing_) return;
    localStorage.removeItem(posKey(playing_.id, playing_.index));
    lastSave = Date.now(); // the pause event right after must not write the end back
    const next = $("#play-next");
    if (!next.hidden) {
      sessionStorage.setItem("autoplay", "1");
      location.hash = next.getAttribute("href");
    }
  });

  function openFlag() {
    if (!playing_) return;
    const run = runAt(playing_.lines, chapterAudio.currentTime);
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
    const [book, lines] = await Promise.all([api(base), api(base + "/chapters/" + index + "/lines")]);
    if (seq !== viewSeq || location.hash !== "#/book/" + id + "/play/" + index) return;
    rerender = () => showPlay(id, index);
    const same = playing_ && playing_.id === id && playing_.index === index;
    const changed = !same || playing_.lines.signature !== lines.signature;
    if (changed) {
      if (!same) savePosition(true); // the chapter being left (prev/next link)
      const loaded = same && chapterAudio.readyState >= 1;
      const at = loaded ? chapterAudio.currentTime : Number(localStorage.getItem(posKey(id, index)) || 0);
      const wasPlaying = loaded && !chapterAudio.paused;
      restoring = true;
      playing_ = { id, index, lines, book };
      chapterAudio.onloadedmetadata = () => {
        chapterAudio.onloadedmetadata = null;
        restoring = false;
        if (location.hash !== "#/book/" + id + "/play/" + index) return; // left meanwhile
        const end = Math.max(0, chapterAudio.duration - 0.5);
        if (at > 0) chapterAudio.currentTime = Math.min(at, end);
        if (wasPlaying || autoplay) chapterAudio.play().catch(() => {});
      };
      chapterAudio.src = base + "/chapters/" + index + "/audio?v=" + lines.signature;
      closeFlag();
    } else {
      playing_ = { id, index, lines, book };
    }
    $("#play-pending").hidden = !lines.pending;
    const pos = book.chapters.findIndex((c) => c.index === index);
    // The nearest chapter with audio each way (a chapter with nothing to read is skipped).
    const nav = (el, ch, key) => {
      el.hidden = !ch;
      if (ch) {
        el.href = "#/book/" + id + "/play/" + ch.index;
        el.textContent = t(key);
      }
    };
    const playable = (c) => c.audio_seconds > 0;
    nav($("#play-prev"), book.chapters.slice(0, pos).reverse().find(playable), "playPrev");
    nav($("#play-next"), book.chapters.slice(pos + 1).find(playable), "playNext");
    showNow();
    show("play", chapterName(book.chapters[pos]) + " · " + book.title, ["#/book/" + id, "backBook"]);
    if (lines.pending) schedulePlayPoll(id, index);
  }

  // --- routing ----------------------------------------------------------------------

  async function route() {
    stopPolling();
    const hash = location.hash;
    try {
      const play = /^#\/book\/([0-9a-f]{12})\/play\/(\d{1,6})$/.exec(hash);
      const m = /^#\/book\/([0-9a-f]{12})(\/cast|\/voices)?$/.exec(hash);
      if (play) await showPlay(play[1], Number(play[2]));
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
    localStorage.setItem("lang", lang);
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
