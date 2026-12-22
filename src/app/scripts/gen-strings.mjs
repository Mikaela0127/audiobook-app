// Turns the web UI's strings (src/web/i18n.js, which sets window.I18N,
// and models-i18n.js, which adds to it) into
// src/strings.web.json for the app, so both clients share one set of translations.
// Usage: node scripts/gen-strings.mjs <string file>... <output json>
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";

const sources = process.argv.slice(2);
const out = sources.pop();
if (sources.length === 0) {
  console.error("usage: gen-strings.mjs <i18n.js>... <out.json>");
  process.exit(2);
}
const sandbox = { window: {} };
const context = vm.createContext(sandbox);
for (const source of sources) {
  vm.runInContext(readFileSync(source, "utf8"), context, { filename: source, timeout: 1000 });
}
const table = sandbox.window.I18N;
for (const lang of ["en", "zh-Hans", "zh-Hant"]) {
  if (!table || typeof table[lang] !== "object") throw new Error(`no ${lang} table in ${sources[0]}`);
}
writeFileSync(out, JSON.stringify(table, null, 1) + "\n");
