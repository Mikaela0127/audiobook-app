// The look on a phone: which mode is shown (Auto, Light or Dark, kept on this phone), and the
// tokens (tokens.ts) as styles. A screen takes its colours from useTheme() and its styles
// from makeStyles(), so a change of mode or of language shows at once, everywhere.
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SystemUI from "expo-system-ui";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { Appearance, AppState, Platform, StyleSheet, useColorScheme, type TextStyle, type ViewStyle } from "react-native";

import { useI18n } from "./i18n";
import { isDark, validChoice, windowMode, type ThemeChoice } from "./themeChoice";
import { DARK, LIGHT, size, type Palette } from "./tokens";

export { radius, size, space, TOUCH } from "./tokens";

// --- type ------------------------------------------------------------------------------------

const MONO = Platform.select({ android: "monospace", ios: "ui-monospace", default: "monospace" });
// Without a name on purpose, also on Android: for a family given by name React Native knows only
// regular and bold there, and drew every 600 as regular (ReactFontManager, nearestStyle).
const SANS: string | undefined = undefined;

/** Numbers and small labels in every language; the body text of an English interface. */
export const mono: TextStyle = { fontFamily: MONO, fontVariant: ["tabular-nums"] };

export const font = {
  mono: MONO,
  sans: SANS,
  // The house style's 580; a phone has no 580, and 600 is the closest real weight.
  heading: "600" as const,
};

/** Semibold for text in a font. Android's monospace goes by its name, and there only bold differs from regular. */
export const semibold = (face?: string): "600" | "700" => (Platform.OS === "android" && face === MONO ? "700" : "600");

// --- the theme -------------------------------------------------------------------------------

const lift = (color: Palette, opacity: number, radius: number, y: number, elevation: number): ViewStyle => ({
  shadowColor: color.shadow,
  shadowOpacity: opacity,
  shadowRadius: radius,
  shadowOffset: { width: 0, height: y },
  elevation,
});

function makeTheme(dark: boolean, english: boolean) {
  const color = dark ? DARK : LIGHT;
  // Chinese has no monospace of its own on phones: there the body is the system's sans.
  const face = english ? MONO : SANS;
  const bodySize = english ? size.control : size.body;
  const body = { fontFamily: face, fontSize: bodySize, lineHeight: 23, color: color.text };
  const heading = { fontFamily: SANS, fontWeight: font.heading, color: color.text };
  return {
    dark,
    color,
    body: face,
    // The only things that cast one: a segmented selection, and what floats over the page.
    shadow: { selection: lift(color, 0.12, 4, 1, 1), floating: lift(color, dark ? 0.5 : 0.1, 24, 8, 8) },
    base: StyleSheet.create({
      body,
      // A single-line text field: iOS sets text with a line height low in its field.
      input: Platform.OS === "ios" ? { ...body, lineHeight: undefined } : body,
      strong: { ...body, fontWeight: semibold(face) },
      muted: { fontFamily: face, fontSize: size.small, lineHeight: 19, color: color.muted },
      number: { ...mono, fontSize: size.meta, lineHeight: 18, color: color.muted },
      h1: { ...heading, fontSize: size.h1, lineHeight: 36 },
      h2: { ...heading, fontSize: size.h2, lineHeight: 25 },
      h3: { ...heading, fontSize: size.h3, lineHeight: 23 },
      warn: { fontFamily: face, fontSize: size.small, lineHeight: 19, color: color.warn },
    }),
  };
}

export type Theme = ReturnType<typeof makeTheme>;

// Made once each, so that styles made from one can be kept by it.
const made = new Map<string, Theme>();
function themeFor(dark: boolean, english: boolean): Theme {
  const key = `${dark}/${english}`;
  let theme = made.get(key);
  if (!theme) made.set(key, (theme = makeTheme(dark, english)));
  return theme;
}

const Ctx = createContext<Theme>(themeFor(false, false));
export const useTheme = (): Theme => useContext(Ctx);

/** What it holds is shown light or dark as it says: the player over a dark reader is dark too. */
export function ThemeMode({ dark, children }: { dark: boolean; children: ReactNode }) {
  const { lang } = useI18n();
  return <Ctx.Provider value={themeFor(dark, lang === "en")}>{children}</Ctx.Provider>;
}

/** Styles that depend on the theme: `const useStyles = makeStyles(({ color }) => ({ ... }))`. */
export function makeStyles<const T extends Record<string, ViewStyle & TextStyle>>(make: (theme: Theme) => T): () => T {
  const kept = new Map<Theme, T>();
  return () => {
    const theme = useTheme();
    const styles = kept.get(theme) ?? (StyleSheet.create(make(theme)) as T);
    kept.set(theme, styles);
    return styles;
  };
}

// --- the choice ------------------------------------------------------------------------------

const KEY = "theme";

type State = { choice: ThemeChoice; loaded: boolean; checked: number };
let state: State = { choice: "auto", loaded: false, checked: 0 };
let readers = 0; // readers on screen that follow the phone's mode
const listeners = new Set<() => void>();

function set(change: Partial<State>) {
  state = { ...state, ...change };
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

const askWindow = () => Appearance.setColorScheme(windowMode(state.choice, readers > 0));

/** The stored choice, read once at the start of the app. Never fails. */
export async function loadThemeChoice(): Promise<void> {
  const choice = validChoice(await AsyncStorage.getItem(KEY).catch(() => null));
  if (!state.loaded) set({ choice, loaded: true }); // one made meanwhile holds
  askWindow();
}

export function setThemeChoice(choice: ThemeChoice): void {
  set({ choice, loaded: true });
  askWindow();
  AsyncStorage.setItem(KEY, choice).catch(() => {}); // holds until the app is closed
}

// A change of the phone's mode while the app was in the background may not be reported:
// asked again on every return.
AppState.addEventListener("change", (now) => {
  if (now !== "active") return;
  askWindow();
  set({ checked: state.checked + 1 });
});

export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, () => state).choice;
}

/** Whether the phone is in dark mode, for a reader that follows it whatever the app shows. */
export function useSystemDark(follow: boolean): boolean {
  useSyncExternalStore(subscribe, () => state.checked); // drawn again on every return, to read it anew
  const scheme = useColorScheme();
  useEffect(() => {
    if (!follow) return;
    readers++;
    askWindow();
    return () => {
      readers--;
      askWindow();
    };
  }, [follow]);
  return follow && scheme === "dark";
}

/** Holds the app back until the choice is known, so that it does not open in the wrong mode. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const { lang } = useI18n();
  const scheme = useColorScheme();
  const { choice, loaded } = useSyncExternalStore(subscribe, () => state);
  const [asked] = useState(loadThemeChoice);
  void asked;
  const dark = isDark(choice, scheme);
  const theme = useMemo(() => themeFor(dark, lang === "en"), [dark, lang]);
  useEffect(() => {
    if (loaded) SystemUI.setBackgroundColorAsync(theme.color.background).catch(() => {});
  }, [loaded, theme]);
  if (!loaded) return null;
  return <Ctx.Provider value={theme}>{children}</Ctx.Provider>;
}
