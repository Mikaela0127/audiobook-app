// The model that labels who speaks, its API keys and the user's own model, as the laptop
// tells them (GET /api/models, src/server/audiobook/models.py). Pure functions, tested
// without React; the screen is screens/Models.tsx, the web page's twin src/web/models.js.
import { money } from "./listen.ts";
import type { AttributionModel, KeyInUse, ModelChoice, ModelStatus } from "./types";

/** The key of the user's own model, set up or not. */
export const OWN_MODEL = "custom/custom";

export function chosenModel(s: ModelStatus): ModelChoice | null {
  return s.choices.find((m) => m.provider === s.provider && m.id === s.id) ?? null;
}

/** Most accurate first. The hard story decides: on the ordinary one nearly all are equal. */
export function ranked(choices: ModelChoice[]): ModelChoice[] {
  const of = (m: ModelChoice, i: 0 | 1) => m.accuracy?.[i] ?? 0;
  return [...choices].sort((a, b) => of(b, 1) - of(a, 1) || of(b, 0) - of(a, 0));
}

/** Whose keys are on show: the service, and for the user's own model also its address. */
export function serviceOf(s: ModelStatus, m: ModelChoice | null): string {
  return m === null ? "" : m.provider + (m.provider === "custom" ? (s.custom?.url ?? "") : "");
}

type T = (key: string, vars?: Record<string, string | number>) => string;

export function keyName(t: T, k: KeyInUse): string {
  return k.name || t(k.added ? "keyUnnamed" : "keyOld");
}

/** "Model: X · key: Y". Only the model's name from a laptop that does not tell the key. */
export function modelLine(t: T, m: Pick<AttributionModel, "name" | "provider_name" | "api_key">): string {
  const key = m.api_key;
  const model = t("attribModel", { name: m.name });
  if (key === undefined) return model;
  return `${model} · ${key ? t("attribKey", { name: keyName(t, key) }) : t("attribNoKey", { provider: m.provider_name })}`;
}

/** What a book of 700,000 characters would cost; null without a price. */
export function bookCost(t: T, m: ModelChoice): string | null {
  const peak = m.per_1k_chars * 700;
  if (!(peak > 0)) return null;
  const half = m.has_offpeak ? ` (${t("costOffpeak", { price: money(m.currency, peak / 2) })})` : "";
  return `${t("costBook")} ${money(m.currency, peak)}${half}`;
}

// --- the form of the user's own model ---------------------------------------------------

export const CUSTOM_NUMBERS = ["temperature", "max_tokens", "chunk_chars", "timeout", "price_in", "price_out"] as const;
export const CUSTOM_TEXTS = ["url", "model", "name", "fields"] as const;
type FieldName = (typeof CUSTOM_NUMBERS)[number] | (typeof CUSTOM_TEXTS)[number];

/** The form as typed: every field is text. */
export type CustomForm = Record<FieldName, string> & { format: "chat" | "messages"; currency: "USD" | "CNY" };

export function customForm(saved: ModelStatus["custom"]): CustomForm {
  const s: Record<string, unknown> = saved ?? {};
  const text = (name: string) => (s[name] === null || s[name] === undefined ? "" : String(s[name]));
  const form = {} as CustomForm;
  for (const name of [...CUSTOM_NUMBERS, ...CUSTOM_TEXTS]) form[name] = text(name);
  const fields = s.fields as object | null | undefined;
  form.fields = fields && Object.keys(fields).length > 0 ? JSON.stringify(fields, null, 2) : "";
  form.format = s.format === "messages" ? "messages" : "chat";
  form.currency = s.currency === "CNY" ? "CNY" : "USD";
  return form;
}

/** Whether something was changed in the form: typing a letter and taking it back is no change. */
export function customChanged(form: CustomForm | null, saved: ModelStatus["custom"]): boolean {
  const was = customForm(saved);
  return form !== null && (Object.keys(was) as (keyof CustomForm)[]).some((name) => form[name] !== was[name]);
}

/** Tells one offered model from another. The user's own model keeps its key when it becomes
    another one, so its name and price count too. */
export function modelTag(m: Pick<AttributionModel, "key" | "name" | "currency" | "per_1k_chars">): string {
  return [m.key, m.name, m.currency, m.per_1k_chars].join("|");
}

/** JSON as typed on an iPhone, whose keyboard makes curly quotes of straight ones: read as it
    is if it can be (a curly quote may be meant), else with every double quote straight. */
function parseTyped(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.replace(/[\u201c-\u201f]/g, '"'));
  }
}

/** The form as the laptop takes it, or the code of what cannot be read. `curly`: the
    keyboard may have made curly quotes (iOS). */
export function readCustom(form: CustomForm, curly = false): { body: Record<string, unknown> } | { error: string } {
  const body: Record<string, unknown> = { format: form.format, currency: form.currency };
  for (const name of CUSTOM_TEXTS) body[name] = form[name].trim();
  for (const name of CUSTOM_NUMBERS) {
    const typed = form[name].trim();
    // Digits and a point only: Number() would also take "0x10".
    if (typed !== "" && !/^\d*\.?\d+$/.test(typed)) return { error: "custom_" + name };
    body[name] = typed === "" ? null : Number(typed);
  }
  try {
    body.fields = body.fields ? (curly ? parseTyped : JSON.parse)(body.fields as string) : {};
  } catch {
    return { error: "custom_fields" };
  }
  return { body };
}
