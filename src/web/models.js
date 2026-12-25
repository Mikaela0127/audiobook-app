// The card for the model that labels who speaks: which model, its API keys, the user's own
// model, a test, and the costs. One script for the phone's page (app.js) and the control
// panel on the computer (panel/panel.js); the server's side of it is audiobook/models.py.
//
// A key goes one way, from the password field to the server: it is never read back, never
// stored here, and the field is emptied once it is saved or the service on show changes.
"use strict";

(() => {
  // Constant markup; everything that varies is set as text.
  const MARKUP = `
    <div class="card-head">
      <h2 data-i18n="modelTitle"></h2>
      <span class="tag warn" data-part="badge"></span>
    </div>
    <p class="muted small" data-i18n="modelHelp"></p>
    <div class="stack">
      <select data-part="select" data-i18n-label="modelTitle"></select>
      <button type="button" class="quiet" data-part="test" data-i18n="modelTest"></button>
    </div>
    <p class="small" data-part="note"></p>
    <form class="fields" data-part="custom" novalidate hidden>
      <label><span data-i18n="customFormat"></span>
        <select name="format">
          <option value="chat" data-i18n="customFormatChat"></option>
          <option value="messages" data-i18n="customFormatMessages"></option>
        </select></label>
      <label><span data-i18n="customUrl"></span>
        <input name="url" type="url" maxlength="300" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://api.example.com/v1">
        <small class="muted" data-i18n="customUrlHelp"></small></label>
      <label><span data-i18n="customModel"></span>
        <input name="model" maxlength="120" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="deepseek-chat"></label>
      <label><span data-i18n="customName"></span>
        <input name="name" maxlength="40" autocomplete="off"></label>
      <details>
        <summary data-i18n="customMore"></summary>
        <div class="fields two">
          <label><span data-i18n="customTemperature"></span>
            <input name="temperature" type="number" min="0" max="2" step="any"></label>
          <label><span data-i18n="customMaxTokens"></span>
            <input name="max_tokens" type="number" min="256" max="200000" step="1"></label>
          <label><span data-i18n="customChunk"></span>
            <input name="chunk_chars" type="number" min="1000" max="8000" step="1" placeholder="8000"></label>
          <label><span data-i18n="customTimeout"></span>
            <input name="timeout" type="number" min="30" max="1800" step="1" placeholder="300"></label>
          <label class="wide"><span data-i18n="customFields"></span>
            <textarea name="fields" rows="3" maxlength="2000" autocapitalize="off" spellcheck="false" placeholder='{"reasoning_effort": "low"}'></textarea>
            <small class="muted" data-i18n="customFieldsHelp"></small></label>
          <label><span data-i18n="customPriceIn"></span>
            <input name="price_in" type="number" min="0" max="10000" step="any"></label>
          <label><span data-i18n="customPriceOut"></span>
            <input name="price_out" type="number" min="0" max="10000" step="any"></label>
          <label><span data-i18n="customCurrency"></span>
            <select name="currency">
              <option value="USD">USD $</option>
              <option value="CNY">CNY ¥</option>
            </select></label>
        </div>
      </details>
      <div class="actions"><button type="submit" data-i18n="customSave"></button></div>
    </form>
    <p class="muted small" data-part="privacy" hidden></p>
    <p class="msg" role="status" data-part="msg" hidden></p>
    <div data-part="keys">
      <h3 data-part="keys-title"></h3>
      <ul class="keys" data-part="key-list"></ul>
      <details data-part="add">
        <summary data-i18n="keyAdd"></summary>
        <form class="fields" data-part="add-form" novalidate>
          <label><span data-i18n="keyValue"></span>
            <input name="key" type="password" maxlength="600" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
          <label><span data-i18n="keyName"></span>
            <input name="name" maxlength="40" autocomplete="off"></label>
          <div class="actions"><button type="submit" data-i18n="keySave"></button></div>
        </form>
      </details>
      <p class="muted small" data-i18n="keysHelp"></p>
    </div>
    <table class="costs small">
      <caption data-i18n="costTitle"></caption>
      <thead>
        <tr>
          <th scope="col" data-i18n="costModel"></th>
          <th scope="col" data-i18n="costAccuracy"></th>
          <th scope="col" data-i18n="costPer100k"></th>
          <th scope="col" data-i18n="costBook"></th>
        </tr>
      </thead>
      <tbody data-part="costs"></tbody>
    </table>
    <p class="muted small" data-i18n="accuracyHelp"></p>
    <p class="muted small" data-i18n="costHelp"></p>`;

  const NUMBERS = ["temperature", "max_tokens", "chunk_chars", "timeout", "price_in", "price_out"];
  const NEW_CUSTOM = "custom/custom"; // the key of the user's own model, set up or not

  const element = (tag, className, text) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  };

  const money = (currency, amount) => (currency === "CNY" ? "¥" : "$") + amount.toFixed(2);

  // Most accurate first. The hard story decides: on the ordinary one nearly all are equal.
  function ranked(choices) {
    const of = (m, i) => (m.accuracy ? m.accuracy[i] : 0);
    return [...choices].sort((a, b) => of(b, 1) - of(a, 1) || of(b, 0) - of(a, 0));
  }

  /**
   * Fills `root` with the card. The page gives its own ways to talk and to translate:
   * t(key, vars), hasText(key), lang(), post(path, body) -> the answer, errorText(err) ->
   * what to show ("" when the page has dealt with it), load() -> the state on the server,
   * changed(model), called with every new state, and ask(text) -> whether to go on. Returns { show(model), relabel() }.
   */
  window.ModelCard = function ModelCard(root, { t, hasText, lang, post, errorText, load, changed, ask = (text) => window.confirm(text) }) {
    root.innerHTML = MARKUP;
    const part = (name) => root.querySelector(`[data-part="${name}"]`);
    const select = part("select");
    const custom = part("custom");
    const addForm = part("add-form");
    const keyInput = addForm.elements.key;

    let model = null; // the state on the server, as last heard
    let view = ""; // what the card was built from
    let service = null; // whose keys are on show: the service, and the address for the custom one
    let busy = false; // something is being changed or tested
    let customOpen = false; // "own model" is picked in the list but not set up yet
    let customDirty = false; // its form has changes that are not saved
    let customFilled = ""; // what was in it when it was filled
    let customShown = null; // the saved settings the form was filled with
    let changes = 0; // goes up with every change and every state shown: what was asked for before is old
    let missed = null; // a state that came during a test

    const current = () => (!model || customOpen ? null : model.choices.find((m) => m.provider === model.provider && m.id === model.id));
    const keyName = (k) => k.name || t(k.added ? "keyUnnamed" : "keyOld");

    function say(text, kind = "warn") {
      const el = part("msg");
      el.textContent = text;
      el.hidden = !text;
      el.classList.toggle("warn", kind === "warn");
      el.classList.toggle("ok", kind === "ok");
    }

    function setBusy(on) {
      busy = on;
      // A key or a test is for the saved settings, not for what is being typed.
      for (const el of root.querySelectorAll("input, select, textarea, button")) el.disabled = busy;
      const unsaved = customOpen || customDirty;
      const m = current();
      const inUse = Boolean(m) && model.keys[m.provider].some((k) => k.active);
      for (const el of addForm.elements) el.disabled = busy || unsaved;
      part("test").disabled = busy || unsaved || !inUse;
    }

    function clearKey() {
      addForm.reset();
    }

    // Runs one change. The answer is the new state of everything, so what is shown next
    // (and what a key saved next is for) is what the server has.
    async function change(path, body, done) {
      if (busy) return;
      say("");
      setBusy(true);
      changes++;
      let next = null;
      let problem = "";
      try {
        next = await post(path, body);
        if (done) done(next);
      } catch (err) {
        problem = errorText(err);
        say(problem);
      }
      changes++;
      setBusy(false);
      if (next) {
        view = "";
        render(next);
        changed(next);
      } else {
        rebuild(); // back to what is really chosen, and then to what the server has now
        if (problem) reload();
      }
    }

    function reload() {
      const at = changes;
      load().then((next) => at === changes && render(next), () => {});
    }

    function fillCustom(saved) {
      const s = saved || { format: "chat", currency: "USD" };
      for (const el of custom.querySelectorAll("[name]")) el.value = s[el.name] ?? "";
      custom.elements.fields.value = s.fields && Object.keys(s.fields).length ? JSON.stringify(s.fields, null, 2) : "";
      custom.elements.currency.value = s.currency || "USD";
      customFilled = customText();
      customDirty = false;
    }

    function customText() {
      return JSON.stringify([...custom.elements].filter((el) => el.name).map((el) => el.value));
    }

    // The form as the server takes it; throws an error with a code when it cannot be read.
    function readCustom() {
      const body = {};
      for (const el of custom.querySelectorAll("[name]")) body[el.name] = el.value.trim();
      for (const name of NUMBERS) {
        if (custom.elements[name].validity.badInput) throw { code: "custom_" + name };
        body[name] = body[name] === "" ? null : Number(body[name]);
      }
      try {
        body.fields = body.fields ? JSON.parse(body.fields) : {};
      } catch {
        throw { code: "custom_fields" };
      }
      return body;
    }

    function keyRow(m, k) {
      const row = element("li");
      const label = element("label");
      const radio = element("input");
      radio.type = "radio";
      radio.name = "key-in-use";
      radio.checked = k.active;
      radio.addEventListener("change", () =>
        change(`/api/models/keys/${k.id}/use`, undefined, () => say(t("keyUsed", { name: keyName(k) }), "ok")));
      const text = element("span", "key-text");
      text.append(element("strong", "", keyName(k)));
      if (k.added) text.append(element("span", "muted small", t("keyAdded", { date: new Date(k.added).toLocaleDateString(lang()) })));
      label.append(radio, text);
      const remove = element("button", "quiet small-key danger", t("keyDelete"));
      remove.type = "button";
      remove.setAttribute("aria-label", `${t("keyDelete")}: ${keyName(k)}`);
      remove.addEventListener("click", async () => {
        if (!(await ask(t("keyDeleteConfirm", { name: keyName(k), provider: m.provider_name })))) return;
        change(`/api/models/keys/${k.id}/delete`, undefined, () => say(t("keyDeleted"), "ok"));
      });
      row.append(label, remove);
      return row;
    }

    // One row of the table. The second line of a cell: accuracy on the hard story, half
    // price off-peak.
    function costRow(m, rank, chosen) {
      const cell = (first, second) => {
        const td = element("td", "", first);
        if (second) td.append(element("span", "muted", second));
        return td;
      };
      const row = element("tr", chosen ? "chosen" : "");
      const name = element("th", "", m.accuracy ? `${rank}. ${m.name}` : m.name);
      name.scope = "row";
      row.append(name, m.accuracy
        ? cell(`${m.accuracy[0]}%`, t("accuracyHard", { percent: m.accuracy[1] }))
        : cell("—", t("accuracyNone")));
      for (const thousands of [100, 700]) {
        const peak = m.per_1k_chars * thousands;
        const half = m.has_offpeak && t("costOffpeak", { price: money(m.currency, peak / 2) });
        row.append(cell(peak ? money(m.currency, peak) : "—", half));
      }
      return row;
    }

    function rebuild() {
      view = "";
      if (model) render(model);
    }

    function show(next) {
      changes++;
      render(next);
    }

    // Leaves nothing typed behind: the page was left, or the pairing or the panel ended.
    function reset() {
      customOpen = false;
      customShown = null;
      fillCustom(model && model.custom);
      service = null;
      clearKey();
      say("");
      rebuild();
    }

    function render(next) {
      if (busy) {
        missed = next; // a change's own answer is newer; after a test it is shown
        return;
      }
      model = next;
      if (model.custom) customOpen = false;
      const now = lang() + customOpen + JSON.stringify(model);
      if (now === view) return; // a rebuild would close the open list
      view = now;
      const m = current();

      select.replaceChildren(...model.choices.map((c) => new Option(c.name, c.key)));
      if (!model.custom) select.append(new Option(t("customNew"), NEW_CUSTOM));
      select.value = m ? m.key : NEW_CUSTOM;
      const provider = m ? m.provider : "custom";
      const note = "modelNote." + (m ? m.id : "custom");
      part("note").textContent = hasText(note) ? t(note) : "";
      const privacy = "privacy." + provider;
      part("privacy").hidden = !hasText(privacy);
      part("privacy").textContent = hasText(privacy) ? t(privacy) : "";

      custom.hidden = provider !== "custom";
      const saved = JSON.stringify(model.custom);
      if ((saved !== customShown && !customDirty) || custom.hidden) {
        fillCustom(model.custom); // never over what is being typed
        customShown = saved;
      }

      const keys = m ? model.keys[m.provider] : [];
      const inUse = keys.find((k) => k.active);
      const badge = part("badge");
      badge.textContent = t(keys.length ? "keyPick" : "keyNone");
      badge.hidden = Boolean(inUse); // the list says which
      part("keys").hidden = !m;
      part("keys-title").textContent = m ? t("keysTitle", { provider: m.provider_name }) : "";
      part("key-list").replaceChildren(...keys.map((k) => keyRow(m, k)));
      // A key typed for one service must never be saved for another.
      const of = m ? m.provider + (m.provider === "custom" ? model.custom.url : "") : "";
      if (of !== service) {
        clearKey();
        part("add").open = keys.length === 0;
      }
      service = of;

      part("costs").replaceChildren(...ranked(model.choices).map((c, i) => costRow(c, i + 1, Boolean(m) && c.key === m.key)));
      setBusy(false);
    }

    function relabel() {
      if (!busy) say(""); // in the old language, or from an earlier visit
      for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
      for (const el of root.querySelectorAll("[data-i18n-label]")) el.setAttribute("aria-label", t(el.dataset.i18nLabel));
      rebuild();
    }

    select.addEventListener("change", () => {
      const m = model.choices.find((c) => c.key === select.value);
      say("");
      if (m) {
        // Only once it is done: when it fails, the form stays as it was typed.
        change("/api/models/choose", { provider: m.provider, id: m.id }, () => {
          customOpen = false;
          customDirty = false;
        });
      } else {
        customOpen = true; // not set up yet: only its form opens, the model in use stays
        rebuild();
      }
    });

    custom.addEventListener("input", () => {
      customDirty = customText() !== customFilled;
      say("");
      setBusy(busy);
    });

    custom.addEventListener("submit", (ev) => {
      ev.preventDefault();
      let body;
      try {
        body = readCustom();
      } catch (err) {
        return say(errorText(err));
      }
      change("/api/models/custom", body, (next) => {
        customDirty = false;
        customShown = null; // show the settings as the server keeps them
        say(t(next.keys.custom.some((k) => k.active) ? "customSavedKey" : "customSaved"), "ok");
      });
    });

    addForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const m = current();
      const key = keyInput.value.trim();
      if (!m || !key || busy || customDirty) return;
      const body = { provider: m.provider, key, name: addForm.elements.name.value };
      if (m.provider === "custom") body.url = model.custom.url; // the address on show
      change("/api/models/keys", body, () => {
        clearKey();
        part("add").open = false;
        say(t("keyAddedNow"), "ok");
      });
    });

    part("test").addEventListener("click", async () => {
      const m = current();
      if (!m || busy) return;
      setBusy(true);
      missed = null;
      say(t("modelTesting", { name: m.name }), "");
      try {
        const { error } = await post("/api/models/test", { provider: m.provider, id: m.id });
        const why = hasText("model." + error) ? "model." + error : "model.bad_request";
        if (error) say(t(why, { provider: m.provider_name }));
        else say(t("modelWorks", { name: m.name }), "ok");
        setBusy(false);
        if (missed) render(missed);
        if (error === "no_key") reload(); // deleted elsewhere
      } catch (err) {
        say(errorText(err));
        setBusy(false);
        if (missed) render(missed);
      }
    });

    relabel();
    setBusy(false);
    // version: compare it before and after loading a state; when it differs, that state is old.
    return { show, relabel, reset, version: () => changes };
  };
})();
