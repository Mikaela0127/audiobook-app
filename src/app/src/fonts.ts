// The reader's fonts, as rules: the built-in choices, what an imported font file must look
// like, the names imported fonts are kept and loaded under, and the list of them as stored.
// The loading and the files are in fontStore.ts. No React, no storage. Tested with node --test.

/** The built-in choices: the system's sans (the reader's old look), its serif, and the bundled kai. */
export const BUILT_IN_FONTS = ["sans", "serif", "kai"] as const;
export type BuiltInFont = (typeof BUILT_IN_FONTS)[number];

export const FONT_LABELS: Record<BuiltInFont, string> = { sans: "readFontSans", serif: "readFontSerif", kai: "readFontKai" };

/** The family the bundled LXGW WenKai TC is loaded under. */
export const KAI_FAMILY = "reader-kai";

/**
 * Source Han Serif, where the app brings it (iOS: serifAsset.ios.ts): a file for each script,
 * with the character forms and the punctuation of China or of Taiwan.
 */
export type SerifCut = "simplified" | "traditional";
export const SERIF_FAMILIES: Record<SerifCut, string> = { simplified: "reader-serif-cn", traditional: "reader-serif-tw" };

/** The file for a text: `traditional` when its characters, as shown, are Traditional ones. */
export function serifCut(traditional: boolean): SerifCut {
  return traditional ? "traditional" : "simplified";
}

/** An imported font file may be at most this large. */
export const FONT_MAX_BYTES = 40 * 1024 * 1024;

/** At most this many imported fonts are kept. */
export const FONT_LIMIT = 12;

/** An imported font as kept in the list: its id (also its file and family name) and the name shown. */
export type ImportedFont = { id: string; name: string; kind: FontKind };
export type FontKind = "ttf" | "otf";

const ID = /^f[0-9a-z]{8,24}$/;
const NAME_MAX = 40;

/** True for an id an imported font can have. */
export function isFontId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

/** True for anything the font setting can hold: a built-in choice or an imported font's id. */
export function isFontSetting(value: unknown): value is string {
  return (BUILT_IN_FONTS as readonly unknown[]).includes(value) || isFontId(value);
}

/** A fresh id for an imported font, from the time and a random number (never from its file name). */
export function newFontId(now: number, random: number): string {
  const time = Math.max(0, Math.floor(now)).toString(36).slice(-9);
  const rest = Math.floor(Math.min(0.999999999, Math.max(0, random)) * 36 ** 8)
    .toString(36)
    .padStart(8, "0");
  return `f${time}${rest}`;
}

/** The family an imported font is loaded under: from its id only. */
export function familyOf(id: string): string {
  return `reader-font-${id}`;
}

/** Its file in the app's fonts folder. */
export function fileNameOf(font: Pick<ImportedFont, "id" | "kind">): string {
  return `${font.id}.${font.kind}`;
}

/**
 * What the first four bytes of a file say it is: a TrueType font (00 01 00 00, or "true"
 * from older Apple fonts), an OpenType font with CFF outlines ("OTTO"), or something else (null).
 */
export function fontKind(head: Uint8Array): FontKind | null {
  if (head.length < 4) return null;
  const [a, b, c, d] = head;
  if (a === 0x00 && b === 0x01 && c === 0x00 && d === 0x00) return "ttf";
  const tag = String.fromCharCode(a, b, c, d);
  if (tag === "true") return "ttf";
  if (tag === "OTTO") return "otf";
  return null;
}

/**
 * The name shown for an imported font, from the file's name: without its extension, with
 * "_" and "-" as spaces, without control characters, trimmed and kept short. Empty: "Font".
 */
export function fontName(fileName: string): string {
  const base = String(fileName ?? "")
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(ttf|otf)$/i, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...base];
  const short = chars.length > NAME_MAX ? chars.slice(0, NAME_MAX).join("").trim() + "…" : base;
  return short || "Font";
}

/** The stored list, as far as it is valid: each id once, names cleaned, at most FONT_LIMIT. */
export function validFontList(data: unknown): ImportedFont[] {
  if (!Array.isArray(data)) return [];
  const out: ImportedFont[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const { id, name, kind } = item as Record<string, unknown>;
    if (!isFontId(id) || seen.has(id) || (kind !== "ttf" && kind !== "otf")) continue;
    seen.add(id);
    out.push({ id, name: fontName(typeof name === "string" ? name : ""), kind });
    if (out.length >= FONT_LIMIT) break;
  }
  return out;
}

/** Of the files in the app's fonts folder, those of imported fonts that the list no longer has. */
export function strayFontFiles(files: readonly string[], list: readonly ImportedFont[]): string[] {
  const kept = new Set(list.map(fileNameOf));
  return files.filter((name) => {
    const [id, kind, ...rest] = name.split(".");
    return isFontId(id) && (kind === "ttf" || kind === "otf") && rest.length === 0 && !kept.has(name);
  });
}

/**
 * The family a font setting needs loaded, or null when the system has it. `ownSerif`: the
 * app brings its own serif, because the system has none for Chinese (iOS); only that one
 * depends on `traditional`, the script of the text on screen.
 */
export function loadedFamily(font: string, ownSerif: boolean, traditional = false): string | null {
  if (font === "kai") return KAI_FAMILY;
  if (font === "serif") return ownSerif ? SERIF_FAMILIES[serifCut(traditional)] : null;
  return isFontId(font) ? familyOf(font) : null;
}

/**
 * The fontFamily the page's text is set in for a font setting, given whether its font is
 * loaded: undefined is the system's sans (also the fallback for a font not loaded).
 */
export function familyFor(
  font: string,
  loaded: (family: string) => boolean,
  ownSerif = false,
  traditional = false,
): string | undefined {
  const family = loadedFamily(font, ownSerif, traditional);
  if (family) return loaded(family) ? family : undefined;
  return font === "serif" ? "serif" : undefined;
}

/**
 * The system's sans on iOS, by name. Without a name iOS sets Chinese in the glyphs of the
 * phone's languages, and mixes two fonts in a line, which makes its lines uneven: a phone
 * in English got Hong Kong's punctuation in a Simplified book.
 */
export function pingFang(traditional: boolean): string {
  return traditional ? "PingFang TC" : "PingFang SC";
}
