// Building blocks in a quiet style: hairline rules instead of heavy
// cards, monospace text, dashed-underline links, a segmented control with a lavender
// slider, lavender for anything selected.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  ActivityIndicator,
  Animated,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";

import { useSwipeCloses } from "./back";
import { base, color, font, radius, size, space } from "./theme";

export function Title({ children, meta }: { children: ReactNode; meta?: ReactNode }) {
  return (
    <View style={styles.titleBox}>
      {meta ? <Text style={base.meta}>{meta}</Text> : null}
      <Text style={base.h2} accessibilityRole="header">
        {children}
      </Text>
    </View>
  );
}

export function Body({ children, style }: { children: ReactNode; style?: StyleProp<TextStyle> }) {
  return <Text style={[base.body, style]}>{children}</Text>;
}

export function Muted({ children, style }: { children: ReactNode; style?: StyleProp<TextStyle> }) {
  return <Text style={[base.muted, style]}>{children}</Text>;
}

export function Warn({ children }: { children: ReactNode }) {
  return <Text style={base.warn}>{children}</Text>;
}

type ButtonProps = {
  label: string;
  onPress: () => void | Promise<void>;
  kind?: "primary" | "plain";
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
};

/** A control-surface button; "primary" wears the lavender selected colour. */
export function Button({ label, onPress, kind = "plain", disabled, style }: ButtonProps) {
  const [busy, setBusy] = useState(false);
  const off = disabled || busy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: off }}
      disabled={off}
      onPress={async () => {
        setBusy(true);
        try {
          await onPress();
        } finally {
          setBusy(false);
        }
      }}
      style={({ pressed }) => [
        styles.button,
        kind === "primary" && styles.primary,
        pressed && styles.pressed,
        off && styles.disabled,
        style,
      ]}
    >
      <Text style={[styles.buttonText, kind === "primary" && { color: color.lavenderInk }]}>{label}</Text>
    </Pressable>
  );
}

/** A text link with the site's dashed underline. */
export function Link({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="link" onPress={onPress} hitSlop={8} style={styles.linkBox}>
      {({ pressed }) => <Text style={[styles.link, pressed && { color: color.text }]}>{label}</Text>}
    </Pressable>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.card, style]}>{children}</View>;
}

export function CardHead({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <View style={styles.cardHead}>
      <Text style={base.h3}>{title}</Text>
      {action}
    </View>
  );
}

export function Progress({ value, max }: { value: number; max: number }) {
  const frac = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  return (
    <View
      style={styles.track}
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: Math.max(max, 1), now: value }}
    >
      <View style={[styles.fill, { width: `${frac * 100}%` }]} />
    </View>
  );
}

/** A row in a list separated by hairlines, like the site's post list. */
export function Row({
  children,
  onPress,
  style,
}: {
  children: ReactNode;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  if (!onPress) return <View style={[styles.row, style]}>{children}</View>;
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.row, pressed && styles.rowPressed, style]}>
      {children}
    </Pressable>
  );
}

export function Loading() {
  return (
    <View style={styles.center}>
      <ActivityIndicator color={color.lavenderInk} />
    </View>
  );
}

/** The site's tab switcher: a grey track with one lavender surface sliding under the choice. */
export function Segmented<K extends string>({
  items,
  value,
  onChange,
  disabled = false,
}: {
  items: { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
  disabled?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const index = Math.max(
    0,
    items.findIndex((i) => i.key === value),
  );
  const x = useRef(new Animated.Value(index)).current;
  useEffect(() => {
    Animated.timing(x, { toValue: index, duration: 180, useNativeDriver: true }).start();
  }, [index, x]);
  const cell = width > 0 ? (width - 8) / items.length : 0;
  return (
    <View
      style={styles.segTrack}
      onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
      accessibilityRole="tablist"
    >
      {cell > 0 ? (
        <Animated.View
          style={[styles.segSlider, { width: cell, transform: [{ translateX: Animated.multiply(x, cell) }] }]}
        />
      ) : null}
      {items.map((item) => {
        const selected = item.key === value;
        return (
          <Pressable
            key={item.key}
            accessibilityRole="tab"
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            onPress={() => onChange(item.key)}
            style={styles.segButton}
          >
            <Text numberOfLines={1} style={[styles.segText, !selected && { color: color.muted }]}>
              {item.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * The middle of a dialog with a text field, kept above the keyboard: Android shrinks a
 * dialog's window for it, iOS leaves that to the app. Taps beside the card go through.
 */
export function OverKeyboard({ style, children }: { style: StyleProp<ViewStyle>; children: ReactNode }) {
  const middle = (
    <View style={style} pointerEvents="box-none">
      {children}
    </View>
  );
  if (Platform.OS !== "ios") return middle;
  return (
    // Around the view, not in its place: the padding for the keyboard replaces the one in a style.
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }} pointerEvents="box-none">
      {middle}
    </KeyboardAvoidingView>
  );
}

const LIST_PROPS = Platform.OS === "ios" ? { alwaysBounceVertical: false } : {};

export type SheetAction = { label: string; onPress: () => void; danger?: boolean; disabled?: boolean };

/**
 * A menu sliding up from the bottom (a book's long-press menu): a title, the actions, and
 * Cancel. Back or a tap outside closes it; an action closes it before it runs. On iOS the
 * action waits until the sheet is gone: a file picker opened from a closing sheet goes with it.
 * There the actions scroll when they do not fit (a small iPhone, many groups), with room left
 * above to tap: iOS has no back button, and Cancel may be out of sight.
 */
export function ActionSheet({
  title,
  note,
  actions,
  onClose,
  cancel,
}: {
  title: string;
  note?: string;
  actions: SheetAction[];
  onClose: () => void;
  cancel: string;
}) {
  const [chosen, setChosen] = useState<SheetAction | null>(null); // iOS only
  const ran = useRef(false);
  // One chosen runs when the sheet is gone: until then a tap beside it must not drop it.
  const close = () => {
    if (!chosen) onClose();
  };
  useSwipeCloses(close);
  const run = (a: SheetAction) => {
    onClose();
    a.onPress();
  };
  const List = Platform.OS === "ios" ? ScrollView : View;
  return (
    <Modal
      transparent
      animationType="slide"
      visible={!chosen}
      onRequestClose={close}
      onDismiss={() => {
        if (!chosen || ran.current) return;
        ran.current = true;
        run(chosen);
      }}
    >
      <Pressable style={styles.sheetBack} onPress={close} accessibilityLabel={cancel} />
      <View style={[styles.sheet, Platform.OS === "ios" && styles.sheetCap]}>
        <Text style={base.h3} numberOfLines={2} accessibilityRole="header">
          {title}
        </Text>
        {note ? <Text style={base.muted}>{note}</Text> : null}
        <List style={[styles.sheetList, Platform.OS === "ios" && styles.sheetScroll]} {...LIST_PROPS}>
          {actions.map((a) => (
            <Pressable
              key={a.label}
              disabled={a.disabled}
              accessibilityRole="button"
              accessibilityState={{ disabled: Boolean(a.disabled) }}
              onPress={() => (Platform.OS === "ios" ? setChosen((first) => first ?? a) : run(a))}
              style={({ pressed }) => [styles.sheetItem, pressed && styles.rowPressed]}
            >
              <Text style={[base.body, a.danger && { color: color.warn }, a.disabled && { color: color.muted }]}>
                {a.label}
              </Text>
            </Pressable>
          ))}
          <Pressable
            accessibilityRole="button"
            onPress={close}
            style={({ pressed }) => [styles.sheetItem, pressed && styles.rowPressed]}
          >
            <Text style={[base.body, { color: color.muted }]}>{cancel}</Text>
          </Pressable>
        </List>
      </View>
    </Modal>
  );
}

export const styles = StyleSheet.create({
  titleBox: { gap: 6, paddingTop: 8, paddingBottom: 18 },
  sheetBack: { flex: 1, backgroundColor: "rgba(36, 34, 41, 0.28)" },
  sheet: {
    gap: 6,
    paddingHorizontal: space.page,
    paddingTop: 18,
    paddingBottom: 28,
    backgroundColor: color.surface,
    borderTopLeftRadius: radius.control,
    borderTopRightRadius: radius.control,
  },
  sheetCap: { maxHeight: "88%" },
  sheetScroll: { flexGrow: 0, flexShrink: 1 },
  sheetList: { marginTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  sheetItem: {
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  button: {
    minHeight: 40,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radius.inner,
    backgroundColor: color.control,
    alignItems: "center",
    justifyContent: "center",
  },
  primary: {
    backgroundColor: color.lavender,
    shadowColor: color.shadow,
    shadowOpacity: 1,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.45 },
  buttonText: { fontFamily: font.mono, fontSize: 13, color: color.text },
  linkBox: { alignSelf: "flex-start" },
  link: {
    fontFamily: font.mono,
    fontSize: size.body,
    color: color.muted,
    textDecorationLine: "underline",
    textDecorationStyle: "dashed",
    textDecorationColor: color.dashed,
  },
  card: {
    paddingVertical: 18,
    gap: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
  },
  cardHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  track: { height: 4, borderRadius: 2, backgroundColor: color.control, overflow: "hidden" },
  fill: { height: 4, backgroundColor: color.lavenderInk, opacity: 0.55 },
  row: {
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
    gap: 4,
  },
  rowPressed: { backgroundColor: color.lavender },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: space.page },
  segTrack: {
    flexDirection: "row",
    padding: 4,
    borderRadius: radius.control,
    backgroundColor: color.control,
  },
  segSlider: {
    position: "absolute",
    top: 4,
    bottom: 4,
    left: 4,
    borderRadius: radius.inner,
    backgroundColor: color.lavender,
    shadowColor: color.shadow,
    shadowOpacity: 1,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  segButton: { flex: 1, minHeight: 36, alignItems: "center", justifyContent: "center", paddingHorizontal: 6 },
  segText: { fontFamily: font.mono, fontSize: 13, color: color.text },
});
