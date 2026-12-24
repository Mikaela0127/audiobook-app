// Visual tokens: a light, low-contrast off-white with a pale lavender selected state,
// monospace body text and sans-serif display headings at weight 580. Light only.
import { Platform, StyleSheet } from "react-native";

export const color = {
  background: "#f7f7fa",
  surface: "#ffffff",
  text: "#242229",
  muted: "#706c78",
  border: "#e5e2e9",
  lavender: "#ebe3ff",
  lavenderInk: "#4d367a",
  control: "#ecebf0",
  dashed: "#aaa5b1",
  warn: "#9a3b3b",
  focus: "rgba(120, 88, 181, 0.24)",
  shadow: "rgba(69, 47, 108, 0.1)",
};

export const font = {
  mono: Platform.select({ android: "monospace", ios: "Menlo", default: "monospace" }),
  display: Platform.select({ android: "sans-serif", ios: "System", default: undefined }),
  // The site's tuned 580; Android has no 580, and 600 is the closest real weight.
  heading: "600" as const,
};

export const size = {
  h1: 30,
  h2: 20,
  h3: 16,
  body: 14,
  small: 12,
  meta: 11,
};

export const radius = { control: 14, inner: 11 };

export const space = { page: 20, gap: 14 };

const body = { fontFamily: font.mono, fontSize: size.body, color: color.text, lineHeight: 22 };

export const base = StyleSheet.create({
  body,
  // A single-line text field: iOS sets text with a line height low in its field.
  input: Platform.OS === "ios" ? { ...body, lineHeight: undefined } : body,
  muted: { fontFamily: font.mono, fontSize: size.small, color: color.muted, lineHeight: 18 },
  meta: {
    fontFamily: font.mono,
    fontSize: size.meta,
    color: color.muted,
    textTransform: "uppercase",
    letterSpacing: 0,
  },
  h1: { fontFamily: font.display, fontWeight: font.heading, fontSize: size.h1, color: color.text },
  h2: { fontFamily: font.display, fontWeight: font.heading, fontSize: size.h2, color: color.text },
  h3: { fontFamily: font.display, fontWeight: font.heading, fontSize: size.h3, color: color.text },
  warn: { fontFamily: font.mono, fontSize: size.small, color: color.warn, lineHeight: 18 },
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
});
