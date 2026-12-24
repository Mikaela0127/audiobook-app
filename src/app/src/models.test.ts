// Run with `npm test`. All names are invented for the tests.
import { test } from "node:test";
import assert from "node:assert/strict";

import { bookCost, chosenModel, customChanged, customForm, modelLine, modelTag, ranked, readCustom, serviceOf } from "./models.ts";
import type { ModelChoice, ModelStatus } from "./types.ts";

const t = (key: string, vars: Record<string, string | number> = {}) => [key, ...Object.values(vars)].join(" ");
const choice = (provider: string, id: string, accuracy: ModelChoice["accuracy"], more: Partial<ModelChoice> = {}): ModelChoice => ({
  key: `${provider}/${id}`, provider, provider_name: provider.toUpperCase(), id, name: id, currency: "USD",
  per_1k_chars: 0.001, has_offpeak: false, accuracy, ...more,
});
const status = (more: Partial<ModelStatus> = {}): ModelStatus => ({
  provider: "a", id: "x", choices: [choice("a", "x", [99, 80]), choice("b", "y", [98, 95])], keys: { a: [], b: [] }, custom: null, ...more,
});

test("the hard story ranks the models, untested ones last", () => {
  const list = [choice("custom", "custom", null), choice("a", "x", [99, 80]), choice("b", "y", [98, 95]), choice("c", "z", [99, 95])];
  assert.deepEqual(ranked(list).map((m) => m.id), ["z", "y", "x", "custom"]);
  assert.equal(list[0].id, "custom"); // the list itself is left alone
});

test("the keys on show belong to a service, the user's own to its address", () => {
  const s = status();
  assert.equal(serviceOf(s, chosenModel(s)), "a");
  const own = status({ provider: "custom", id: "custom", choices: [choice("custom", "custom", null)], custom: { url: "https://r.example/v1" } });
  assert.equal(serviceOf(own, chosenModel(own)), "customhttps://r.example/v1");
  assert.equal(chosenModel(status({ id: "gone" })), null);
  assert.equal(serviceOf(s, null), "");
});

test("the model line names the key, or says that none is in use", () => {
  const m = { name: "X", provider_name: "A" };
  assert.equal(modelLine(t, m), "attribModel X"); // an older laptop does not say
  assert.equal(modelLine(t, { ...m, api_key: null }), "attribModel X · attribNoKey A");
  assert.equal(modelLine(t, { ...m, api_key: { name: "mine", added: null } }), "attribModel X · attribKey mine");
  assert.equal(modelLine(t, { ...m, api_key: { name: "", added: null } }), "attribModel X · attribKey keyOld");
});

test("a book's cost, with half price off-peak, or none without a price", () => {
  assert.equal(bookCost(t, choice("a", "x", null)), "costBook $0.70");
  assert.equal(bookCost(t, choice("a", "x", null, { currency: "CNY", has_offpeak: true, per_1k_chars: 0.01 })), "costBook ¥7.00 (costOffpeak ¥3.50)");
  assert.equal(bookCost(t, choice("a", "x", null, { per_1k_chars: 0 })), null);
});

test("the own model's form goes both ways", () => {
  const saved = { format: "messages", url: "https://r.example/v1/messages", model: "m", name: null, temperature: 0, max_tokens: null,
    chunk_chars: 4000, timeout: null, fields: { a: 1 }, price_in: 1.5, price_out: 2, currency: "CNY" };
  const form = customForm(saved);
  assert.equal(form.temperature, "0");
  assert.equal(form.max_tokens, "");
  assert.deepEqual(readCustom(form), { body: { ...saved, name: "" } });
  assert.deepEqual(readCustom(customForm(null)), { body: { format: "chat", currency: "USD", url: "", model: "", name: "",
    fields: {}, temperature: null, max_tokens: null, chunk_chars: null, timeout: null, price_in: null, price_out: null } });
});

test("what cannot be read is named", () => {
  const form = customForm(null);
  for (const bad of ["abc", "0x10", "1,5", "-1", "1e3"]) assert.deepEqual(readCustom({ ...form, timeout: bad }), { error: "custom_timeout" });
  assert.deepEqual(readCustom({ ...form, fields: "{" }), { error: "custom_fields" });
  assert.ok("body" in readCustom({ ...form, price_in: ".5" }));
});

test("a form counts as changed only while it differs from what is saved", () => {
  const form = customForm(null);
  assert.equal(customChanged(null, null), false);
  assert.equal(customChanged(form, null), false);
  assert.equal(customChanged({ ...form, url: "https://a.example/v1" }, null), true);
});

test("the user's own model is another one once its name or price changes", () => {
  const own = { key: "custom/custom", name: "local", currency: "USD" as const, per_1k_chars: 0 };
  assert.equal(modelTag(own), modelTag({ ...own }));
  assert.notEqual(modelTag(own), modelTag({ ...own, name: "relay" }));
  assert.notEqual(modelTag(own), modelTag({ ...own, per_1k_chars: 0.01 }));
});

test("curly quotes from an iPhone's keyboard are read as straight ones, and only there", () => {
  const typed = (fields: string) => ({ ...customForm(null), fields });
  const fieldsOf = (fields: string) => {
    const read = readCustom(typed(fields), true);
    return "body" in read ? read.body.fields : read.error;
  };
  assert.deepEqual(fieldsOf("{\u201creasoning_effort\u201d: \u201clow\u201d}"), { reasoning_effort: "low" });
  // Already right: a curly quote inside a value is meant, and stays.
  assert.deepEqual(fieldsOf('{"stop": "\u201d"}'), { stop: "\u201d" });
  assert.deepEqual(fieldsOf(""), {});
  assert.equal(fieldsOf("{\u201cstop\u201d"), "custom_fields");
  // Elsewhere the text is taken as it is.
  assert.deepEqual(readCustom(typed("{\u201ca\u201d: 1}")), { error: "custom_fields" });
});
