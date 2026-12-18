// Turns the web UI's strings (src/web/i18n.js, which sets window.I18N) into
// src/strings.web.json for the app, so both clients share one set of translations.
// Usage: node scripts/gen-strings.mjs <path to src/web/i18n.js> <output json>
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";

const [source, out] = process.argv.slice(2);
if (!source || !out) {
  console.error("usage: gen-strings.mjs <i18n.js> <out.json>");
  process.exit(2);
}
const sandbox = { window: {} };
vm.runInNewContext(readFileSync(source, "utf8"), sandbox, { filename: source, timeout: 1000 });
const table = sandbox.window.I18N;
for (const lang of ["en", "zh-Hans", "zh-Hant"]) {
  if (!table || typeof table[lang] !== "object") throw new Error(`no ${lang} table in ${source}`);
}
writeFileSync(out, JSON.stringify(table, null, 1) + "\n");
