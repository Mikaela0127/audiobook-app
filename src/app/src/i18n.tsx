// Language: picked in Settings, else from the phone's locale. t() looks a key up in the
// app's own strings (and an add-on's), then the web UI's, then English, and fills {name} placeholders.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { getLocales } from "expo-localization";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";

import { CLOUD_STRINGS } from "./cloudStrings";
import { APP_STRINGS, LANGS, type Lang } from "./strings";
import WEB_STRINGS from "./strings.web.json";

const web = WEB_STRINGS as Record<string, Record<string, string>>;
const LANG_KEY = "lang";

export function phoneLanguage(): Lang {
  const locale = getLocales()[0];
  const tag = (locale?.languageTag || "").toLowerCase();
  if (!tag.startsWith("zh")) return "en";
  if (locale?.languageScriptCode === "Hant" || /^zh-(tw|hk|mo|hant)/.test(tag)) return "zh-Hant";
  return "zh-Hans";
}

export function translate(lang: Lang, key: string, vars: Record<string, string | number> = {}): string {
  const text = APP_STRINGS[lang][key] ?? CLOUD_STRINGS[lang][key] ?? web[lang]?.[key] ?? APP_STRINGS.en[key] ?? CLOUD_STRINGS.en[key] ?? web.en?.[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, k: string) => (k in vars ? String(vars[k]) : ""));
}

/** Whether the shared strings have this key (used to map server error codes). */
export function hasKey(key: string): boolean {
  return key in APP_STRINGS.en || key in CLOUD_STRINGS.en || key in (web.en ?? {});
}

type I18n = {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  fmt: (n: number) => string;
};

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(phoneLanguage);
  useEffect(() => {
    AsyncStorage.getItem(LANG_KEY).then((saved) => {
      if (saved && (LANGS as string[]).includes(saved)) setLangState(saved as Lang);
    });
  }, []);
  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    AsyncStorage.setItem(LANG_KEY, next);
  }, []);
  const value = useMemo<I18n>(
    () => ({
      lang,
      setLang,
      t: (key, vars) => translate(lang, key, vars),
      fmt: (n) => Number(n).toLocaleString(lang),
    }),
    [lang, setLang],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const value = useContext(Ctx);
  if (!value) throw new Error("useI18n outside I18nProvider");
  return value;
}
