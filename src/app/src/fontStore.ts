// The reader's fonts on this phone: the bundled kai, loaded the first time it is chosen (or
// at start when it is the setting); on iOS the bundled serif, of which the reader loads the
// file for the script of its text; and fonts imported from the phone, copied into the app's
// documents (fonts/<id>.ttf or .otf), listed in storage and loaded at each start under a
// family made from a fresh id. A font that fails to load is marked failed: the reader then
// sets the text in the system's sans and says so. The rules are in fonts.ts.
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as Font from "expo-font";
import { useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";

import {
  familyFor,
  familyOf,
  fileNameOf,
  FONT_LIMIT,
  FONT_MAX_BYTES,
  fontKind,
  fontName,
  isFontId,
  KAI_FAMILY,
  loadedFamily,
  newFontId,
  pingFang,
  SERIF_FAMILIES,
  serifCut,
  strayFontFiles,
  validFontList,
  type ImportedFont,
  type SerifCut,
} from "./fonts";
import { FONTS_FOLDER } from "./privateFolders";
import { SERIF_ASSETS } from "./serifAsset";

const KEY = "reader:fonts";
const KAI_ASSET = require("../assets/fonts/LXGWWenKaiTC-Regular.ttf");
const OWN_SERIF = SERIF_ASSETS !== null;

type State = {
  list: ImportedFont[];
  listed: boolean; // the stored list has been read
  loaded: ReadonlySet<string>; // families ready to use
  failed: ReadonlySet<string>; // families that could not be loaded
};

let state: State = { list: [], listed: false, loaded: new Set(), failed: new Set() };
const loads = new Map<string, Promise<boolean>>(); // per family, once per run (a failure is tried again)
let reading: Promise<ImportedFont[]> | null = null;
let swept = false; // the files of removed fonts were looked for in this run
let listRead = false; // the stored list could be read: an empty one does mean no fonts
let write: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

function set(change: Partial<State>) {
  state = { ...state, ...change };
  listeners.forEach((l) => l());
}

const fontsDir = () => new Directory(Paths.document, FONTS_FOLDER);
const fileOf = (font: ImportedFont) => new File(fontsDir(), fileNameOf(font));

function saveList(list: ImportedFont[]) {
  set({ list });
  write = write.then(() => AsyncStorage.setItem(KEY, JSON.stringify(list))).catch(() => {});
  return write;
}

/** The stored list of imported fonts (read once). Never fails. */
export function readFontList(): Promise<ImportedFont[]> {
  if (!reading)
    reading = AsyncStorage.getItem(KEY)
      .then((raw) => {
        const list = validFontList(JSON.parse(raw || "[]"));
        listRead = true;
        return list;
      })
      .catch(() => [])
      .then((list) => {
        set({ list, listed: true });
        return list;
      });
  return reading;
}

function loadFamily(family: string, source: Font.FontSource): Promise<boolean> {
  const known = loads.get(family);
  if (known) return known;
  const run = (async () => {
    try {
      if (!Font.isLoaded(family)) await Font.loadAsync({ [family]: source });
      const failed = new Set(state.failed);
      failed.delete(family);
      set({ loaded: new Set(state.loaded).add(family), failed });
      return true;
    } catch {
      loads.delete(family); // tried again the next time it is asked for
      set({ failed: new Set(state.failed).add(family) });
      return false;
    }
  })();
  loads.set(family, run);
  return run;
}

/**
 * Loads the font a setting names, if it needs loading. True: ready (the system's fonts always
 * are). `cut`: which file of the app's own serif, by the script of the text (iOS).
 */
export async function ensureFont(font: string, cut: SerifCut = "simplified"): Promise<boolean> {
  if (font === "kai") return loadFamily(KAI_FAMILY, KAI_ASSET);
  if (font === "serif" && SERIF_ASSETS !== null) return loadFamily(SERIF_FAMILIES[cut], SERIF_ASSETS[cut]);
  if (!isFontId(font)) return true;
  const list = await readFontList();
  const entry = list.find((f) => f.id === font);
  const family = familyOf(font);
  if (!entry || !fileOf(entry).exists) {
    set({ failed: new Set(state.failed).add(family) });
    return false;
  }
  return loadFamily(family, fileOf(entry).uri);
}

/**
 * iOS: the files of fonts removed in an earlier run. A font's file must stay while the font
 * is registered: iOS knows fonts by the name inside the file, so removing a copy of a font
 * the app brings (or of another imported one) took the letters away from that one too.
 */
function sweepRemoved(list: ImportedFont[]) {
  if (swept) return; // later in a run a removed font may still be registered
  swept = true;
  try {
    const dir = fontsDir();
    if (!listRead || !dir.exists) return;
    const files = dir.list().filter((f): f is File => f instanceof File);
    const stray = new Set(strayFontFiles(files.map((f) => f.name), list));
    for (const file of files) if (stray.has(file.name)) file.delete();
  } catch {
    // Left for the next start: nothing lists them.
  }
}

/**
 * At the start of the app: every imported font is loaded, and the bundled kai if it is the
 * setting. The bundled serif is not: which of its files a book needs, only the reader knows.
 */
export async function startFonts(setting: Promise<string>): Promise<void> {
  const list = await readFontList();
  if (Platform.OS === "ios") sweepRemoved(list); // before any is registered
  const font = await setting.catch(() => "sans");
  if (font === "kai") ensureFont(font).catch(() => {});
  await Promise.all(list.map((f) => ensureFont(f.id)));
}

export type ImportResult =
  | { ok: true; font: ImportedFont }
  | { ok: false; error: "readFontNotFont" | "readFontTooLarge" | "readFontTooMany" | "readFontFailed" };

/**
 * Picks a font file from the phone: a TTF or OTF (by its first bytes, whatever its name or
 * type says) of at most FONT_MAX_BYTES. It is copied into the app's fonts folder under a
 * fresh id, loaded, and added to the list. null: nothing was picked.
 */
export async function importFont(): Promise<ImportResult | null> {
  const list = await readFontList();
  if (list.length >= FONT_LIMIT) return { ok: false, error: "readFontTooMany" };
  const picked = await DocumentPicker.getDocumentAsync({
    // Phones label font files with all sorts of types: any file, checked by its first bytes.
    type: "*/*",
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (picked.canceled || !picked.assets?.[0]) return null;
  const asset = picked.assets[0];
  const source = new File(asset.uri);
  let kept: File | null = null;
  try {
    if ((asset.size ?? 0) > FONT_MAX_BYTES || (source.size ?? 0) > FONT_MAX_BYTES) return { ok: false, error: "readFontTooLarge" };
    const handle = source.open();
    let head: Uint8Array;
    try {
      head = handle.readBytesSync(4);
    } finally {
      handle.close();
    }
    const kind = fontKind(head);
    if (!kind) return { ok: false, error: "readFontNotFont" };
    const font: ImportedFont = { id: newFontId(Date.now(), Math.random()), name: fontName(asset.name), kind };
    fontsDir().create({ intermediates: true, idempotent: true });
    kept = fileOf(font);
    await source.copy(kept);
    if (!(await loadFamily(familyOf(font.id), kept.uri))) {
      if (kept.exists) kept.delete();
      return { ok: false, error: "readFontFailed" };
    }
    await saveList([...state.list.filter((f) => f.id !== font.id), font]);
    return { ok: true, font };
  } catch {
    if (kept?.exists) kept.delete();
    return { ok: false, error: "readFontFailed" };
  } finally {
    if (source.exists) source.delete();
  }
}

/** Removes an imported font: from the list, then its file (iOS: at the next start). Its family stays loaded until the app restarts. */
export async function removeFont(id: string): Promise<void> {
  const list = await readFontList();
  const entry = list.find((f) => f.id === id);
  if (!entry) return;
  await saveList(list.filter((f) => f.id !== id));
  if (Platform.OS === "ios") return; // sweepRemoved
  try {
    const file = fileOf(entry);
    if (file.exists) file.delete();
  } catch {
    // A file left behind is harmless: nothing lists it.
  }
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => state;

/** The imported fonts, in the order they were added. */
export function useImportedFonts(): ImportedFont[] {
  const now = useSyncExternalStore(subscribe, snapshot);
  useEffect(() => {
    readFontList();
  }, []);
  return now.list;
}

/**
 * The fontFamily for a font setting (undefined: the system's sans), whether it is still
 * loading, and whether it failed (the sans is used then). Asks for the font to be loaded.
 * `traditional`: the text on screen is in Traditional characters (iOS's sans and serif
 * depend on it).
 */
export function useFont(font: string, traditional = false): { family: string | undefined; waiting: boolean; failed: boolean } {
  const now = useSyncExternalStore(subscribe, snapshot);
  const cut = serifCut(OWN_SERIF && traditional);
  useEffect(() => {
    ensureFont(font, cut).catch(() => {});
  }, [font, cut]);
  const own = loadedFamily(font, OWN_SERIF, traditional);
  const family = familyFor(font, (f) => now.loaded.has(f), OWN_SERIF, traditional);
  const failed = own !== null && now.failed.has(own) && !now.loaded.has(own);
  const sans = Platform.OS === "ios" ? pingFang(traditional) : undefined;
  return { family: family ?? sans, waiting: own !== null && !family && !failed, failed };
}
