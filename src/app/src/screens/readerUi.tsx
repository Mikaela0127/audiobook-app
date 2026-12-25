// Pieces the reader, its listening controls and the player share, drawn in the colours they
// are given (a Look, see look.ts): a stable callback, a slider, chips, choices, rows of a
// menu, buttons and a sheet.
import { useCallback, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  KeyboardAvoidingView,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useI18n } from "../i18n";
import { Icon, type IconName } from "../icon";
import type { Look } from "../look";
import { filled, room } from "../spokenLines";
import { font, radius, semibold, size, space, TOUCH } from "../theme";
import { Segmented, useLargeText } from "../ui";

export { lookOf, type Look } from "../look";

/** A function that stays the same one and calls the one given last. */
export function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}

/** "‹ Previous chapter" without its arrow: for a screen reader, and beside an icon. */
export const spoken = (label: string) => label.replace(/[‹›]/g, "").trim();

/** A small line of words: a hint, a count, an error ("warn"). */
export function Small({
  look,
  children,
  warn,
  live,
  lines,
  cap,
  style,
}: {
  look: Look;
  children: ReactNode;
  warn?: boolean;
  /** Said by a screen reader when it changes. */
  live?: boolean;
  lines?: number;
  /** The most the phone's text size may enlarge it, where room is short. */
  cap?: number;
  style?: StyleProp<TextStyle>;
}) {
  return (
    <Text
      maxFontSizeMultiplier={cap}
      accessibilityLiveRegion={live ? "polite" : undefined}
      numberOfLines={lines}
      style={[ui.small, { fontFamily: look.face, color: warn ? look.warn : look.muted }, style]}
    >
      {children}
    </Text>
  );
}

export type SliderProps = {
  look: Look;
  label: string;
  text: string; // the value in words
  value: number; // 0 to 1
  step?: number; // what a screen reader's "increment" adds, 0 to 1
  /** The track in parts (shares that add up to 1), without a thumb until it is dragged: the chapter's progress. */
  parts?: number[];
  onDrag: (fraction: number | null) => void; // null: no longer dragged
  onPick: (fraction: number) => void;
};

/** A track with a thumb (through the whole book, or the text sizes): dragged or tapped; it counts on release. */
export function Slider({ look, label, text, value, step = 0.01, parts, onDrag, onPick }: SliderProps) {
  const width = useRef(0);
  const [held, setHeld] = useState(false);
  const drag = useStable((fraction: number | null) => {
    setHeld(fraction !== null);
    onDrag(fraction);
  });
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
  const full = parts ? filled(parts, shown) : [];
  return (
    <View
      style={ui.slider}
      onLayout={(e: LayoutChangeEvent) => (width.current = e.nativeEvent.layout.width)}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(shown * 100), text }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) =>
        pick(Math.max(0, Math.min(1, shown + (e.nativeEvent.actionName === "increment" ? step : -step))))
      }
      {...pan.panHandlers}
    >
      {parts ? (
        <View pointerEvents="none" style={ui.parts}>
          {parts.map((p, i) => (
            <View key={i} style={[ui.part, { flex: p, backgroundColor: look.control }]}>
              <View style={[ui.partFill, { width: `${full[i] * 100}%`, backgroundColor: look.fill }]} />
            </View>
          ))}
        </View>
      ) : (
        <View pointerEvents="none" style={[ui.track, { backgroundColor: look.control }]}>
          <View style={[ui.trackFill, { backgroundColor: look.fill, width: `${shown * 100}%` }]} />
        </View>
      )}
      {parts && !held ? null : (
        <View
          pointerEvents="none"
          style={[ui.thumb, { left: `${shown * 100}%`, backgroundColor: look.surface, borderColor: look.fill }]}
        />
      )}
    </View>
  );
}

export type ChipProps = {
  look: Look;
  label: string; // shown, unless `shown` is given; always what a screen reader says
  shown?: string;
  icon?: IconName;
  on?: boolean;
  /** The one main action of a card or a window: filled with the accent. */
  main?: boolean;
  disabled?: boolean;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
};

/** A control of the reader, in its theme: a button, or one of a few choices. */
export function Chip({ look, label, shown, icon, on, main, disabled, onPress, style }: ChipProps) {
  const ink = main ? look.onFill : on ? look.accent : look.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: on, disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={(TOUCH - CHIP) / 2}
      style={({ pressed }) => [
        ui.chip,
        { backgroundColor: main ? look.fill : on ? look.wash : look.control },
        pressed && ui.pressed,
        disabled && ui.disabled,
        style,
      ]}
    >
      {icon ? <Icon name={icon} colour={ink} size={18} /> : null}
      {shown === "" ? null : (
        <Text numberOfLines={2} style={[ui.chipText, { fontFamily: look.face, color: ink }, (on || main) && { fontWeight: semibold(look.face) }]}>
          {shown ?? label}
        </Text>
      )}
    </Pressable>
  );
}

/** Two to five views of a sheet. */
export function Tabs<K extends string>(props: {
  look: Look;
  items: { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
}) {
  const { look, ...rest } = props;
  return <Segmented {...rest} paint={{ track: look.control, selected: look.selected, muted: look.muted, text: look.ink }} />;
}

/** One of a setting's few choices: a segmented control while the words fit, else chips. */
export function Choices<K extends string | number>(props: {
  look: Look;
  about: string;
  items: { key: K; label: string }[];
  value: K;
  disabled?: boolean;
  onChange: (key: K) => void;
}) {
  const { look, about, items, value, disabled, onChange } = props;
  const large = useLargeText();
  const { width, fontScale } = useWindowDimensions();
  // What a choice has for its word, in a row of a sheet beside the setting's name (see BESIDE);
  // Latin letters are set in the wider monospaced font.
  const cell = (Math.min(width, 700) - BESIDE) / items.length - 12;
  const word = Math.max(...items.map((i) => room(i.label) * (/[a-z]/i.test(i.label) ? 1.2 : 1)));
  const fits = !large && items.length <= 4 && word * size.small * fontScale + 4 <= cell;
  if (fits)
    return (
      <Segmented
        role="radio"
        label={about}
        disabled={disabled}
        items={items.map((i) => ({ key: String(i.key), label: i.label }))}
        value={String(value)}
        onChange={(key) => {
          const item = items.find((i) => String(i.key) === key);
          if (item) onChange(item.key);
        }}
        paint={{ track: look.control, selected: look.selected, muted: look.muted, text: look.ink }}
      />
    );
  return (
    <View style={ui.chips}>
      {items.map((i) => (
        <Chip key={String(i.key)} look={look} label={i.label} on={i.key === value} disabled={disabled} onPress={() => onChange(i.key)} />
      ))}
    </View>
  );
}

/** A row of a menu: what stands before it (an icon, an avatar), the words, and a mark after it. */
export function MenuRow(props: {
  look: Look;
  label: string;
  icon?: IconName;
  before?: ReactNode;
  /** It leads to more choices. */
  more?: boolean;
  /** One of several, and this is the one. */
  on?: boolean;
  disabled?: boolean;
  last?: boolean;
  onPress: () => void;
}) {
  const { look, label, icon, before, more, on, disabled, last, onPress } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled), ...(on === undefined ? {} : { selected: on }) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        ui.menuRow,
        { borderBottomColor: look.rule },
        last && ui.menuLast,
        pressed && { backgroundColor: look.control },
        disabled && ui.disabled,
      ]}
    >
      {icon ? <Icon name={icon} colour={look.muted} /> : before}
      <Text style={[ui.menuText, { fontFamily: look.face, color: on ? look.accent : look.ink }, on && { fontWeight: semibold(look.face) }]}>{label}</Text>
      {more ? <Icon name="forward" colour={look.muted} size={18} /> : on ? <Icon name="check" colour={look.accent} /> : null}
    </Pressable>
  );
}

/** A round button with an icon alone, of 44 whatever is drawn. */
export function RoundButton(props: {
  look: Look;
  icon: IconName;
  label: string;
  colour?: string;
  drawn?: number;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { look, icon, label, colour, drawn = 22, selected, disabled, onPress } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled), ...(selected === undefined ? {} : { selected }) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [ui.round, pressed && ui.pressed, disabled && ui.disabled]}
    >
      <Icon name={icon} colour={colour ?? look.ink} size={drawn} />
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
  const { top, bottom } = useSafeAreaInsets();
  // The page stays below the status bar. The dark layer goes on up under it, but for a sheet
  // as tall as the page, which leaves no dark layer to be seen.
  const up = tall ? null : { top: -top };
  // The sheet's own colour goes on down under the system's bar, which the reader stays above.
  const down = { marginBottom: -bottom, paddingBottom: 18 + bottom };
  const inside = (
    <>
      <Pressable
        style={[StyleSheet.absoluteFill, { backgroundColor: look.scrim }, up]}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel={t("flagClose")}
      />
      <View style={[ui.sheet, down, tall && ui.sheetTall, { backgroundColor: look.surface, borderColor: look.edge }]}>
        {title ? (
          <View style={ui.sheetHead}>
            <Text accessibilityRole="header" numberOfLines={2} style={[ui.sheetTitle, ui.grow, { color: look.ink }]}>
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
    // VoiceOver stays in the sheet, off the page dimmed behind it.
    <KeyboardAvoidingView behavior="padding" enabled={!tall} keyboardVerticalOffset={top} style={ui.overlay} accessibilityViewIsModal>
      {inside}
    </KeyboardAvoidingView>
  );
}

export function Close({ look, onClose }: { look: Look; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("flagClose")}
      onPress={onClose}
      hitSlop={(TOUCH - CLOSE) / 2}
      style={({ pressed }) => [ui.close, { backgroundColor: look.control }, pressed && ui.pressed]}
    >
      <Icon name="close" colour={look.muted} size={18} />
    </Pressable>
  );
}

const CLOSE = 32;
const BESIDE = 40 + 88 + 8; // the sheet's padding, a setting's name with its gap, the track's padding
const CHIP = 40;

export const ui = StyleSheet.create({
  grow: { flex: 1 },
  strong: { fontWeight: "600" },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.4 },
  slider: { height: TOUCH, justifyContent: "center" },
  track: { height: 4, borderRadius: radius.pill, overflow: "hidden" },
  trackFill: { height: 4 },
  parts: { flexDirection: "row", gap: 2 },
  part: { height: 6, borderRadius: radius.pill, overflow: "hidden" },
  partFill: { height: 6 },
  thumb: { position: "absolute", width: 18, height: 18, marginLeft: -9, borderRadius: 9, borderWidth: 1.5 },
  chip: {
    minHeight: CHIP,
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: radius.inner,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: { fontSize: size.control, lineHeight: 20, textAlign: "center", flexShrink: 1 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  small: { fontSize: size.small, lineHeight: 19 },
  number: { fontFamily: font.mono, fontVariant: ["tabular-nums"], fontSize: size.meta, lineHeight: 18 },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 50,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  menuLast: { borderBottomWidth: 0 },
  menuText: { flex: 1, fontSize: size.body, lineHeight: 22 },
  round: { width: TOUCH, height: TOUCH, borderRadius: TOUCH / 2, alignItems: "center", justifyContent: "center" },
  overlay: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, justifyContent: "flex-end" },
  sheet: {
    maxHeight: "88%",
    padding: space.page,
    gap: 12,
    borderTopLeftRadius: radius.surface,
    borderTopRightRadius: radius.surface,
    borderTopWidth: 1,
  },
  // (The limit is off: it grows on down under the system's bar too, see `down`.)
  sheetTall: { flex: 1, maxHeight: "200%", borderTopLeftRadius: 0, borderTopRightRadius: 0, borderTopWidth: 0 },
  sheetHead: { flexDirection: "row", alignItems: "center", gap: 12 },
  sheetTitle: { fontFamily: font.sans, fontWeight: font.heading, fontSize: size.h2, lineHeight: 25 },
  close: { width: CLOSE, height: CLOSE, borderRadius: CLOSE / 2, alignItems: "center", justifyContent: "center" },
});
