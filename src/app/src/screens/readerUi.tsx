// Pieces the reader and its listening controls share: the reader's colours (everything
// on its screen is drawn in its theme's two colours and an accent), a stable callback, a
// slider, a chip and a sheet. Split from Reader.tsx so Listen.tsx can use them too.
import { useCallback, useRef } from "react";
import type { ReactNode } from "react";
import {
  KeyboardAvoidingView,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useI18n } from "../i18n";
import type { Colours } from "../reader";
import { color, font } from "../theme";

/** Everything on the reader's screen is drawn in its theme's two colours and an accent. */
export type Look = {
  dark: boolean;
  paper: string; // the page, and the bars and sheets over it
  ink: string;
  muted: string;
  faint: string;
  rule: string;
  control: string;
  accent: string;
  wash: string; // behind what is chosen, and behind a paragraph that search found
  knob: string; // a switch that is off
  warn: string;
};

export function tone(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

export function lookOf({ background, text, dark }: Pick<Colours, "background" | "text" | "dark">): Look {
  const accent = dark ? color.lavender : color.lavenderInk;
  return {
    dark,
    paper: background,
    ink: text,
    muted: tone(text, 0.8), // small text stays readable on sepia too
    faint: tone(text, 0.4),
    rule: tone(text, 0.16),
    control: tone(text, 0.08),
    accent,
    wash: tone(accent, dark ? 0.2 : 0.13),
    knob: dark ? "#8d8d96" : "#fbfbfd",
    warn: dark ? "#e39a9a" : color.warn,
  };
}

/** A function that stays the same one and calls the one given last. */
export function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}

/** "‹ Previous chapter" without its arrow, for a screen reader. */
export const spoken = (label: string) => label.replace(/[‹›]/g, "").trim();

export type SliderProps = {
  look: Look;
  label: string;
  text: string; // the value in words
  value: number; // 0 to 1
  step?: number; // what a screen reader's "increment" adds, 0 to 1
  onDrag: (fraction: number | null) => void; // null: no longer dragged
  onPick: (fraction: number) => void;
};

/** A track with a thumb (through the whole book, or the text sizes): dragged or tapped; it counts on release. */
export function Slider({ look, label, text, value, step = 0.01, onDrag, onPick }: SliderProps) {
  const width = useRef(0);
  const drag = useStable(onDrag);
  const pick = useStable(onPick);
  const frac = (x: number) => Math.max(0, Math.min(1, width.current > 0 ? x / width.current : 0));
  // Where the finger came down, in the slider. Later events give x in whatever view is
  // under the finger then (on Android), so after that only its travel (dx) is used.
  const start = useRef(0);
  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        start.current = e.nativeEvent.locationX;
        drag(frac(start.current));
      },
      onPanResponderMove: (_e, g) => drag(frac(start.current + g.dx)),
      onPanResponderRelease: (_e, g) => {
        const fraction = frac(start.current + g.dx);
        drag(null);
        pick(fraction);
      },
      onPanResponderTerminate: () => drag(null),
    }),
  ).current;
  const shown = Math.max(0, Math.min(1, value));
  return (
    <View
      style={ui.slider}
      onLayout={(e: LayoutChangeEvent) => (width.current = e.nativeEvent.layout.width)}
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(shown * 100), text }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) =>
        pick(Math.max(0, Math.min(1, shown + (e.nativeEvent.actionName === "increment" ? step : -step))))
      }
      {...pan.panHandlers}
    >
      <View pointerEvents="none" style={[ui.track, { backgroundColor: look.control }]}>
        <View style={[ui.trackFill, { backgroundColor: look.accent, width: `${shown * 100}%` }]} />
      </View>
      <View
        pointerEvents="none"
        style={[ui.thumb, { left: `${shown * 100}%`, backgroundColor: look.paper, borderColor: look.accent }]}
      />
    </View>
  );
}

export type ChipProps = {
  look: Look;
  label: string; // shown, unless `shown` is given; always what a screen reader says
  shown?: string;
  on?: boolean;
  role?: "button" | "tab";
  disabled?: boolean;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
};

/** A control of the reader, in its theme: a button, or one of a few choices. */
export function Chip({ look, label, shown, on, role = "button", disabled, onPress, style }: ChipProps) {
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityState={{ selected: on, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        ui.chip,
        { backgroundColor: on ? look.wash : look.control },
        pressed && ui.pressed,
        disabled && ui.disabled,
        style,
      ]}
    >
      <Text numberOfLines={1} style={[ui.chipText, { color: on ? look.accent : look.ink }]}>
        {shown ?? label}
      </Text>
    </Pressable>
  );
}

export type SheetProps = {
  look: Look;
  title?: string;
  tall?: boolean; // the whole screen (search: its box stays clear of the keyboard)
  onClose: () => void;
  children: ReactNode;
};

/** A panel over the reader, in its theme. A tap beside it closes it; so does going back. */
export function Sheet({ look, title, tall, onClose, children }: SheetProps) {
  const { t } = useI18n();
  const { top } = useSafeAreaInsets();
  // The reader stays below the status bar. On iOS the dark layer goes on up under it, but
  // for a sheet as tall as the reader, which leaves no dark layer to be seen.
  const up = Platform.OS === "ios" && !tall ? { top: -top } : null;
  const inside = (
    <>
      <Pressable
        style={[StyleSheet.absoluteFill, ui.scrim, up]}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel={t("flagClose")}
      />
      <View style={[ui.sheet, tall && ui.sheetTall, { backgroundColor: look.paper, borderColor: look.rule }]}>
        {title ? (
          <View style={ui.sheetHead}>
            <Text accessibilityRole="header" style={[ui.sheetTitle, ui.grow, { color: look.ink }]}>
              {title}
            </Text>
            <Close look={look} onClose={onClose} />
          </View>
        ) : null}
        {children}
      </View>
    </>
  );
  if (Platform.OS !== "ios") return <View style={ui.overlay}>{inside}</View>;
  return (
    // iOS lays the keyboard over the reader: a sheet with a text field moves up above it.
    // (A place on the screen is told from the top of the screen, the overlay's from below the status bar.)
    <KeyboardAvoidingView behavior="padding" enabled={!tall} keyboardVerticalOffset={top} style={ui.overlay}>
      {inside}
    </KeyboardAvoidingView>
  );
}

export function Close({ look, onClose }: { look: Look; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <Pressable accessibilityRole="button" onPress={onClose} hitSlop={10}>
      <Text style={[ui.close, { color: look.muted }]}>{t("flagClose")}</Text>
    </Pressable>
  );
}

export const ui = StyleSheet.create({
  grow: { flex: 1 },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.4 },
  slider: { height: 34, justifyContent: "center" },
  track: { height: 4, borderRadius: 2, overflow: "hidden" },
  trackFill: { height: 4, opacity: 0.7 },
  thumb: { position: "absolute", width: 18, height: 18, marginLeft: -9, borderRadius: 9, borderWidth: 1.5 },
  chip: { minHeight: 40, paddingHorizontal: 14, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  chipText: { fontFamily: font.mono, fontSize: 13 },
  small: { fontFamily: font.mono, fontSize: 12 },
  overlay: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, justifyContent: "flex-end" },
  scrim: { backgroundColor: "rgba(0, 0, 0, 0.32)" },
  sheet: {
    maxHeight: "88%",
    padding: 18,
    paddingBottom: 22,
    gap: 12,
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  sheetTall: { flex: 1, maxHeight: "100%", borderTopLeftRadius: 0, borderTopRightRadius: 0, borderTopWidth: 0 },
  sheetHead: { flexDirection: "row", alignItems: "center", gap: 12 },
  sheetTitle: { fontFamily: font.display, fontWeight: font.heading, fontSize: 17 },
  close: { fontFamily: font.mono, fontSize: 13, textDecorationLine: "underline" },
});
