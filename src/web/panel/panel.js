// Local control panel client (docs/windows-app.md).
// Runs under strict CSP ("default-src 'self'; img-src 'self' blob:; form-action 'none'"):
// no inline styles, no innerHTML with dynamic text, no cookies/credentials.
"use strict";

(() => {
  const KEY_STORAGE = "panel-key";
  const LANG_STORAGE = "panel-lang";
  const KEY_HEADER = "X-Audiobook-Panel-Key";
  const STATUS_POLL_MS = 3000;
  const SETUP_POLL_MS = 2000;
  const QR_HIDE_MS = 2 * 60 * 1000;

  // Move `#k=<secret>` from the URL fragment into sessionStorage and scrub the address bar.
  if (location.hash.startsWith("#k=")) {
    const raw = location.hash.slice(3);
    if (raw) {
      sessionStorage.setItem(KEY_STORAGE, raw);
    } else {
      sessionStorage.removeItem(KEY_STORAGE);
    }
    history.replaceState(null, "", "/");
  }

  const $ = (sel) => document.querySelector(sel);

  let lang = pickLanguage();
  let locked = false;
  let lastStatus = null;
  let lastSetup = null;
  let lastLogLines = null;
  let lastServerKey = "";

  let statusTimer = null;
  let statusInFlight = false;
  let statusRefreshQueued = false;
  let setupTimer = null;
  let setupInFlight = false;
  let qrBlobUrl = null;
  let qrTimer = null;

  // --- language ---------------------------------------------------------------------

  function pickLanguage() {
    try {
      const saved = localStorage.getItem(LANG_STORAGE);
      if (saved && Object.hasOwn(window.I18N, saved)) return saved;
    } catch {
      /* localStorage unavailable */
    }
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
    document.title = t("panelTitle");
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    $("#deepseek-input").placeholder = t("deepseekPlaceholder");
    $("#qr-img").alt = t("qrAlt");
    $("#lang").value = lang;
  }

  $("#lang").addEventListener("change", () => {
    const next = $("#lang").value;
    if (!Object.hasOwn(window.I18N, next)) return;
    lang = next;
    try {
      localStorage.setItem(LANG_STORAGE, lang);
    } catch {
      /* ignore */
    }
    applyStaticText();
    if (lastStatus) renderStatus(lastStatus);
    if (lastSetup) renderSetup(lastSetup);
    if (lastLogLines !== null) renderLog(lastLogLines);
    updateQrButtonLabel();
  });

  // --- HTTP & auth ------------------------------------------------------------------

  class HttpError extends Error {
    constructor(status, code) {
      super(code || String(status));
      this.status = status;
      this.code = code;
    }
  }

  function panelKey() {
    return sessionStorage.getItem(KEY_STORAGE) || "";
  }

  async function request(path, { method = "GET", body, expectBlob = false } = {}) {
    const key = panelKey();
    if (!key) throw new HttpError(401, "unauthorised");

    const init = {
      method,
      headers: { [KEY_HEADER]: key },
      credentials: "omit",
      cache: "no-store",
    };
    if (method === "POST") {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body === undefined ? {} : body);
    }

    let res;
    try {
      res = await fetch(path, init);
    } catch {
      throw new HttpError(0, "network");
    }

    if (res.status === 401) {
      showLocked(true);
      throw new HttpError(401, "unauthorised");
    }
    if (res.status === 204) return null;

    if (!res.ok) {
      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON response */
      }
      throw new HttpError(res.status, data && data.error);
    }

    if (expectBlob) return res.blob();
    return res.json();
  }

  function errorText(err) {
    if (err.code && window.I18N.en["err." + err.code]) {
      return t("err." + err.code);
    }
    return t("err.generic", { status: err.status || "?" });
  }

  function setMsg(el, text, kind = "warn") {
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle("warn", kind === "warn");
    el.classList.toggle("ok", kind === "ok");
  }

  function showLocked(clearStoredKey = false) {
    locked = true;
    if (clearStoredKey) sessionStorage.removeItem(KEY_STORAGE);
    stopStatusPoll();
    stopSetupPoll();
    hideQr();
    $("#view-loading").hidden = true;
    $("#view-panel").hidden = true;
    $("#version").hidden = true;
    $("#view-locked").hidden = false;
  }

  // --- QR code lifecycle ------------------------------------------------------------

  function updateQrButtonLabel() {
    $("#qr-toggle-btn").textContent = qrBlobUrl ? t("qrHide") : t("qrShow");
  }

  function hideQr() {
    clearTimeout(qrTimer);
    qrTimer = null;
    $("#qr-box").hidden = true;
    $("#qr-img").removeAttribute("src");
    if (qrBlobUrl) {
      URL.revokeObjectURL(qrBlobUrl);
      qrBlobUrl = null;
    }
    updateQrButtonLabel();
  }

  async function showQr() {
    const btn = $("#qr-toggle-btn");
    btn.disabled = true;
    setMsg($("#pair-msg"), "");
    try {
      const blob = await request("/api/pair.svg", { expectBlob: true });
      hideQr();
      qrBlobUrl = URL.createObjectURL(blob);
      $("#qr-img").src = qrBlobUrl;
      $("#qr-box").hidden = false;
      updateQrButtonLabel();
      qrTimer = setTimeout(hideQr, QR_HIDE_MS);
    } catch (err) {
      if (err.status !== 401) setMsg($("#pair-msg"), errorText(err));
    } finally {
      btn.disabled = false;
    }
  }

  window.addEventListener("pagehide", hideQr);

  // --- rendering --------------------------------------------------------------------

  function formatSince(epochSeconds) {
    if (typeof epochSeconds !== "number" || !Number.isFinite(epochSeconds)) return "";
    const d = new Date(epochSeconds * 1000);
    return t("sinceTime", { time: d.toLocaleTimeString(lang) });
  }

  function renderStatus(data) {
    lastStatus = data;
    $("#view-loading").hidden = true;
    $("#view-locked").hidden = true;
    $("#view-panel").hidden = false;

    if (data.version) {
      $("#version").textContent = "v" + data.version;
      $("#version").hidden = false;
    }

    // Card 1: Status
    const srv = data.server || {};
    const srvState = srv.state || "stopped";
    const srvEl = $("#server-state");
    srvEl.textContent = t("srv." + srvState);
    srvEl.classList.toggle("ok", srvState === "running");
    srvEl.classList.toggle("warn", srvState === "failed" || srvState === "waiting_for_token");
    $("#server-since").textContent = srv.since ? " " + formatSince(srv.since) : "";

    const urlCell = $("#server-url-cell");
    urlCell.textContent = "";
    if (srv.url) {
      const code = document.createElement("code");
      code.textContent = srv.url;
      urlCell.appendChild(code);
    } else {
      const span = document.createElement("span");
      span.className = "muted";
      span.textContent = t("urlUnavailable");
      urlCell.appendChild(span);
    }

    const tn = data.tailnet || {};
    const tnEl = $("#tailnet-state");
    if (tn.up && tn.dns_name) {
      tnEl.textContent = t("tailnetUp", { dns: tn.dns_name });
      tnEl.classList.remove("warn");
    } else {
      tnEl.textContent = t("tailnetDown");
      tnEl.classList.add("warn");
    }

    const paused = Boolean(data.paused);
    $("#pause-btn").textContent = paused ? t("resume") : t("pause");
    const qState = $("#queue-state");
    qState.textContent = paused ? t("queuePaused") : t("queueRunning");
    qState.classList.toggle("warn", paused);

    const q = data.queue || {};
    $("#queue-counts").textContent = t("queueCounts", {
      queued: q.queued ?? 0,
      running: q.running ?? 0,
      done: q.done ?? 0,
      failed: q.failed ?? 0,
    });

    // Card 2: Pair a phone
    const hasToken = Boolean(data.token);
    $("#pair-no-token").hidden = hasToken;
    $("#token-create-btn").hidden = hasToken;
    $("#qr-toggle-btn").hidden = !hasToken;
    $("#token-replace-btn").hidden = !hasToken;
    if (!hasToken && qrBlobUrl) hideQr();
    updateQrButtonLabel();

    // Card 3: DeepSeek key
    const hasKey = Boolean(data.deepseek_key);
    const keyBadge = $("#deepseek-badge");
    keyBadge.textContent = hasKey ? t("deepseekSet") : t("deepseekUnset");
    keyBadge.classList.toggle("ok", hasKey);
    keyBadge.classList.toggle("warn", !hasKey);

    // Card 4: Voice models
    const tts = data.tts || {};
    renderModelPresence($("#tts-index"), Boolean(tts.index));
    renderModelPresence($("#tts-design"), Boolean(tts.design));
    syncSetupStateFromStatus(data.setup || "idle");

    renderBackup(data.backup);

    // Card 6: Server controls & log refresh when state transition occurs
    $("#srv-start").disabled = srvState === "running" || srvState === "starting";
    $("#srv-stop").disabled = srvState === "stopped";
    $("#srv-restart").disabled = false;

    const serverKey = `${srvState}:${srv.since || 0}`;
    if (serverKey !== lastServerKey) {
      lastServerKey = serverKey;
      loadLog();
    }
  }

  // Card 5: Backup folder
  function renderBackup(backup) {
    $("#card-backup").hidden = !backup;
    if (!backup) return;
    const badge = $("#backup-badge");
    badge.textContent = backup.on ? t("backupOn") : t("backupOff");
    badge.classList.toggle("ok", Boolean(backup.on));

    const line = $("#backup-folder");
    line.textContent = "";
    line.hidden = !backup.folder;
    if (backup.folder) {
      const code = document.createElement("code");
      code.textContent = backup.folder;
      line.appendChild(code);
    }

    const counted = backup.on && typeof backup.total === "number";
    const count = $("#backup-count");
    count.hidden = !counted;
    if (counted) {
      const done = backup.copied >= backup.total;
      count.textContent = t(backup.running ? "backupCopying" : done ? "backupUpToDate" : "backupCopied",
        { n: backup.copied, total: backup.total });
    }

    const choose = $("#backup-choose");
    choose.textContent = backup.choosing ? t("backupChoosing") : t(backup.folder ? "backupChange" : "backupChoose");
    choose.disabled = Boolean(backup.choosing);
    choose.classList.toggle("plain", Boolean(backup.folder));
    $("#backup-on").hidden = Boolean(backup.on) || !backup.folder;
    $("#backup-copy").hidden = !backup.on;
    $("#backup-copy").disabled = Boolean(backup.running);
    $("#backup-off").hidden = !backup.on;

    const error = backup.choose_error || (backup.on ? backup.error : null);
    setMsg($("#backup-msg"), error ? errorText({ code: error }) : "");
  }

  function renderModelPresence(el, present) {
    el.textContent = present ? t("ttsPresent") : t("ttsMissing");
    el.classList.toggle("ok", present);
    el.classList.toggle("warn", !present);
  }

  function updateInstallButtonState() {
    const setupRunning = (lastSetup && lastSetup.state === "running") ||
      (lastStatus && lastStatus.setup === "running");
    $("#setup-btn").disabled = !$("#tts-agree").checked || Boolean(setupRunning);
  }

  function syncSetupStateFromStatus(setupState) {
    renderSetupBadge(setupState);
    updateInstallButtonState();
    if (setupState === "running") {
      ensureSetupPoll();
    } else if ((setupState === "done" || setupState === "failed") &&
               (!lastSetup || lastSetup.state !== setupState)) {
      fetchSetupOnce();
    }
  }

  function renderSetupBadge(state) {
    const badge = $("#setup-badge");
    if (!state || state === "idle") {
      badge.hidden = true;
      badge.textContent = "";
      badge.classList.remove("ok", "warn");
      return;
    }
    badge.hidden = false;
    badge.textContent = t("setup." + state);
    badge.classList.toggle("ok", state === "done");
    badge.classList.toggle("warn", state === "failed" || state === "running");
  }

  function renderSetup(data) {
    const prevState = lastSetup && lastSetup.state;
    lastSetup = data;
    const state = data.state || "idle";
    renderSetupBadge(state);
    updateInstallButtonState();

    const lines = Array.isArray(data.lines) ? data.lines : [];
    const pre = $("#setup-log");
    if (state === "running" || lines.length > 0) {
      const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
      pre.textContent = lines.join("\n");
      pre.hidden = false;
      if (nearBottom) pre.scrollTop = pre.scrollHeight;
    }

    if (prevState === "running" && state !== "running") {
      loadStatus();
    }
  }

  function renderLog(lines) {
    lastLogLines = lines;
    const pre = $("#server-log");
    if (!lines.length) {
      pre.textContent = t("logEmpty");
      pre.classList.add("muted");
      return;
    }
    pre.classList.remove("muted");
    pre.textContent = lines.join("\n");
    pre.scrollTop = pre.scrollHeight;
  }

  // --- polling ----------------------------------------------------------------------

  function stopStatusPoll() {
    clearTimeout(statusTimer);
    statusTimer = null;
  }

  function scheduleStatusPoll() {
    stopStatusPoll();
    if (!locked && document.visibilityState === "visible") {
      statusTimer = setTimeout(pollStatusLoop, STATUS_POLL_MS);
    }
  }

  async function loadStatus() {
    if (locked) return;
    if (statusInFlight) {
      statusRefreshQueued = true;
      return;
    }
    statusInFlight = true;
    try {
      do {
        statusRefreshQueued = false;
        const data = await request("/api/status");
        setMsg($("#net-banner"), "");
        renderStatus(data);
      } while (statusRefreshQueued && !locked);
    } catch (err) {
      if (err.status !== 401) {
        $("#view-loading").hidden = true;
        $("#view-panel").hidden = false;
        setMsg($("#net-banner"), errorText(err));
      }
    } finally {
      statusInFlight = false;
    }
  }

  async function pollStatusLoop() {
    await loadStatus();
    scheduleStatusPoll();
  }

  function stopSetupPoll() {
    clearTimeout(setupTimer);
    setupTimer = null;
  }

  function ensureSetupPoll() {
    if (setupTimer !== null || setupInFlight || locked) return;
    pollSetupLoop();
  }

  async function fetchSetupOnce() {
    if (locked || setupInFlight) return null;
    setupInFlight = true;
    try {
      const data = await request("/api/setup");
      renderSetup(data);
      return data;
    } catch (err) {
      if (err.status !== 401) setMsg($("#setup-msg"), errorText(err));
      return null;
    } finally {
      setupInFlight = false;
    }
  }

  async function pollSetupLoop() {
    stopSetupPoll();
    const data = await fetchSetupOnce();
    if (!locked && data && data.state === "running") {
      setupTimer = setTimeout(pollSetupLoop, SETUP_POLL_MS);
    }
  }

  async function loadLog() {
    if (locked) return;
    try {
      const data = await request("/api/log");
      renderLog(Array.isArray(data && data.lines) ? data.lines : []);
    } catch (err) {
      if (err.status !== 401) setMsg($("#server-msg"), errorText(err));
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (locked) return;
    if (document.visibilityState === "visible") {
      pollStatusLoop();
    } else {
      stopStatusPoll();
    }
  });

  // --- actions ----------------------------------------------------------------------

  $("#pause-btn").addEventListener("click", async () => {
    const btn = $("#pause-btn");
    const nextPaused = !(lastStatus && lastStatus.paused);
    btn.disabled = true;
    setMsg($("#status-msg"), "");
    try {
      await request("/api/pause", { method: "POST", body: { paused: nextPaused } });
      await loadStatus();
    } catch (err) {
      if (err.status !== 401) setMsg($("#status-msg"), errorText(err));
    } finally {
      btn.disabled = false;
    }
  });

  $("#token-create-btn").addEventListener("click", async () => {
    const btn = $("#token-create-btn");
    btn.disabled = true;
    setMsg($("#pair-msg"), "");
    try {
      await request("/api/token", { method: "POST", body: { replace: false } });
      setMsg($("#pair-msg"), t("tokenCreated"), "ok");
      await loadStatus();
    } catch (err) {
      if (err.status !== 401) setMsg($("#pair-msg"), errorText(err));
    } finally {
      btn.disabled = false;
    }
  });

  $("#token-replace-btn").addEventListener("click", async () => {
    if (!window.confirm(t("tokenReplaceConfirm"))) return;
    const btn = $("#token-replace-btn");
    btn.disabled = true;
    setMsg($("#pair-msg"), "");
    hideQr();
    try {
      await request("/api/token", { method: "POST", body: { replace: true } });
      setMsg($("#pair-msg"), t("tokenReplaced"), "ok");
      await loadStatus();
    } catch (err) {
      if (err.status !== 401) setMsg($("#pair-msg"), errorText(err));
    } finally {
      btn.disabled = false;
    }
  });

  $("#qr-toggle-btn").addEventListener("click", () => {
    if (qrBlobUrl) {
      hideQr();
    } else {
      showQr();
    }
  });

  async function saveDeepseekKey() {
    const input = $("#deepseek-input");
    const key = input.value.trim();
    input.value = "";
    if (!key) return;
    const btn = $("#deepseek-save");
    btn.disabled = true;
    setMsg($("#deepseek-msg"), "");
    try {
      await request("/api/deepseek-key", { method: "POST", body: { key } });
      setMsg($("#deepseek-msg"), t("deepseekSaved"), "ok");
      await loadStatus();
    } catch (err) {
      if (err.status !== 401) setMsg($("#deepseek-msg"), errorText(err));
    } finally {
      btn.disabled = false;
    }
  }

  $("#deepseek-save").addEventListener("click", saveDeepseekKey);
  $("#deepseek-input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      saveDeepseekKey();
    }
  });

  $("#tts-agree").addEventListener("change", updateInstallButtonState);

  $("#setup-btn").addEventListener("click", async () => {
    if (!$("#tts-agree").checked) return;
    const btn = $("#setup-btn");
    btn.disabled = true;
    setMsg($("#setup-msg"), "");
    try {
      await request("/api/setup", { method: "POST", body: {} });
      $("#setup-log").hidden = false;
      $("#setup-log").textContent = "";
      lastSetup = { state: "running", lines: [] };
      renderSetupBadge("running");
      ensureSetupPoll();
    } catch (err) {
      if (err.status !== 401) setMsg($("#setup-msg"), errorText(err));
      updateInstallButtonState();
    }
  });

  for (const action of ["choose", "on", "copy", "off"]) {
    const btn = $("#backup-" + action);
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await request("/api/backup", { method: "POST", body: { action } });
        btn.disabled = false;
        await loadStatus();
      } catch (err) {
        btn.disabled = false;
        if (err.status !== 401) setMsg($("#backup-msg"), errorText(err));
      }
    });
  }

  async function serverAction(action) {
    setMsg($("#server-msg"), "");
    const buttons = [$("#srv-start"), $("#srv-stop"), $("#srv-restart")];
    buttons.forEach((b) => {
      b.disabled = true;
    });
    try {
      await request("/api/server", { method: "POST", body: { action } });
      await loadStatus();
      await loadLog();
    } catch (err) {
      if (err.status !== 401) setMsg($("#server-msg"), errorText(err));
    } finally {
      $("#srv-restart").disabled = false;
      if (lastStatus) {
        const st = (lastStatus.server && lastStatus.server.state) || "stopped";
        $("#srv-start").disabled = st === "running" || st === "starting";
        $("#srv-stop").disabled = st === "stopped";
      } else {
        $("#srv-start").disabled = false;
        $("#srv-stop").disabled = false;
      }
    }
  }

  $("#srv-start").addEventListener("click", () => serverAction("start"));
  $("#srv-stop").addEventListener("click", () => serverAction("stop"));
  $("#srv-restart").addEventListener("click", () => serverAction("restart"));
  $("#log-refresh").addEventListener("click", () => {
    setMsg($("#server-msg"), "");
    loadLog();
  });

  // --- startup ----------------------------------------------------------------------

  applyStaticText();
  if (!panelKey()) {
    showLocked(false);
  } else {
    pollStatusLoop();
  }
})();
