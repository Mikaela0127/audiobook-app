// Building blocks of every screen: hairlines and white surfaces instead of shadows, one
// accent-filled button per view, a segmented control with a sliding selection, menus from
// the bottom. All colours and shapes come from the theme (src/theme.tsx, src/tokens.ts).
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
  TextInput,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useSwipeCloses } from "./back";
import { Icon, type IconName } from "./icon";
import { font, makeStyles, mono, radius, semibold, size, space, TOUCH, useTheme } from "./theme";
import { castColour, initialOf } from "./tokens";

/** The name of a page, with an optional small line above it and controls at its right. */
export function Title({ children, meta, action }: { children: ReactNode; meta?: ReactNode; action?: ReactNode }) {
  const styles = useStyles();
  const { base } = useTheme();
  return (
    <View style={styles.titleRow}>
      <View style={styles.titleBox}>
        {meta ? <Text style={base.muted}>{meta}</Text> : null}
        <Text style={base.h1} accessibilityRole="header">
          {children}
        </Text>
      </View>
      {action ? <View style={styles.titleAction}>{action}</View> : null}
    </View>
  );
}

export function Body({ children, style }: { children: ReactNode; style?: StyleProp<TextStyle> }) {
  const { base } = useTheme();
  return <Text style={[base.body, style]}>{children}</Text>;
}

export function Muted({ children, style }: { children: ReactNode; style?: StyleProp<TextStyle> }) {
  const { base } = useTheme();
  return <Text style={[base.muted, style]}>{children}</Text>;
}

/** Numbers and short facts, in figures of one width. */
export function Meta({ children, style }: { children: ReactNode; style?: StyleProp<TextStyle> }) {
  const { base } = useTheme();
  return <Text style={[base.number, style]}>{children}</Text>;
}

/** Whether the phone's text is so large that what stands side by side goes one under the other. */
export const useLargeText = () => useWindowDimensions().fontScale > 1.5;

export function Warn({ children }: { children: ReactNode }) {
  const { base } = useTheme();
  return <Text style={base.warn}>{children}</Text>;
}

type ButtonProps = {
  label: string;
  onPress: () => void | Promise<void>;
  /** primary: the one main action of a view. danger: deletes or takes away. */
  kind?: "primary" | "plain" | "danger";
  icon?: IconName;
  /** What a screen reader says when the label alone is too short. */
  spoken?: string;
  /** A number after the label, such as a time. */
  figure?: string;
  /** Low, for a row in a list; the finger still gets the full size. */
  small?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
};

export function Button({ label, onPress, kind = "plain", icon, spoken, figure, small, disabled, style }: ButtonProps) {
  const styles = useStyles();
  const { color } = useTheme();
  const [busy, setBusy] = useState(false);
  const off = disabled || busy;
  const ink = kind === "primary" ? color.onAccent : kind === "danger" ? color.warn : color.text;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={spoken ?? (figure ? `${label} ${figure}` : label)}
      accessibilityState={{ disabled: off }}
      disabled={off}
      hitSlop={small ? (TOUCH - SMALL) / 2 : undefined}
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
        small && styles.buttonSmall,
        kind === "primary" && styles.primary,
        pressed && styles.pressed,
        off && styles.disabled,
        style,
      ]}
    >
      {icon ? <Icon name={icon} colour={ink} size={small ? 16 : 20} /> : null}
      <Text style={[styles.buttonText, small && styles.buttonTextSmall, { color: ink }]}>{label}</Text>
      {figure ? <Text style={[styles.figure, { color: ink }]}>{figure}</Text> : null}
    </Pressable>
  );
}

const SMALL = 34;
const ROUND = 38;

/** A round button with an icon alone; `label` is what a screen reader says. */
export function IconButton({
  icon,
  label,
  onPress,
  disabled,
  on,
  bare,
  danger,
  drawn = ROUND,
  style,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** Chosen, or its panel is open. */
  on?: boolean;
  /** Without the grey circle. */
  bare?: boolean;
  /** It deletes something. */
  danger?: boolean;
  /** The size of the circle; the touch area is never under TOUCH. */
  drawn?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const styles = useStyles();
  const { color } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={Math.max(0, (TOUCH - drawn) / 2)}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled), ...(on === undefined ? {} : { selected: on }) }}
      style={({ pressed }) => [
        styles.round,
        { width: drawn, height: drawn, borderRadius: drawn / 2 },
        bare && styles.bare,
        on && styles.roundOn,
        pressed && styles.pressed,
        disabled && styles.disabled,
        style,
      ]}
    >
      <Icon name={icon} colour={danger ? color.warn : on ? color.accentInk : bare ? color.muted : color.text} />
    </Pressable>
  );
}

/** A text link in the accent's ink. A "›" at the label's end is drawn as an icon. */
export function Link({ label, onPress }: { label: string; onPress: () => void }) {
  const styles = useStyles();
  const { color } = useTheme();
  const text = label.replace(/\s*›$/, "");
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={text} onPress={onPress} hitSlop={12} style={styles.linkBox}>
      {({ pressed }) => (
        <>
          <Text style={[styles.link, pressed && { color: color.text }]}>{text}</Text>
          {text !== label ? <Icon name="forward" colour={pressed ? color.text : color.accentInk} size={16} /> : null}
        </>
      )}
    </Pressable>
  );
}

/** The way back at the top of a page. */
export function Back({ label, onPress }: { label: string; onPress: () => void }) {
  return <IconButton icon="back" label={label.replace(/^‹\s*/, "")} onPress={onPress} />;
}

/** The top of a page under a tab: the way back beside its name, and what it is about below that. */
export function PageHead({ back, onBack, title, children }: { back: string; onBack: () => void; title: string; children?: ReactNode }) {
  const styles = useStyles();
  const { base } = useTheme();
  return (
    <View style={styles.pageHead}>
      <Back label={back} onPress={onBack} />
      <View style={styles.grow}>
        <Text style={base.h2} accessibilityRole="header">
          {title}
        </Text>
        {children}
      </View>
    </View>
  );
}

/** A page that could not be loaded: the way back, what happened, and trying again. */
export function PageError({ back, onBack, message, retry, onRetry }: { back: string; onBack: () => void; message: string; retry: string; onRetry: () => void | Promise<void> }) {
  const styles = useStyles();
  return (
    <View style={styles.pageError}>
      <Back label={back} onPress={onBack} />
      <Warn>{message}</Warn>
      <Button label={retry} onPress={onRetry} style={styles.left} />
    </View>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const styles = useStyles();
  return <View style={[styles.card, style]}>{children}</View>;
}

export function CardHead({ title, action }: { title: string; action?: ReactNode }) {
  const styles = useStyles();
  const { base } = useTheme();
  return (
    <View style={[styles.cardHead, styles.wrap]}>
      <Text style={[base.h3, styles.shrink]} accessibilityRole="header">
        {title}
      </Text>
      {action}
    </View>
  );
}

/** The heading of a part of a page, with a count beside it and a control at the right. */
export function Section({ title, count, action }: { title: string; count?: string; action?: ReactNode }) {
  const styles = useStyles();
  const { base } = useTheme();
  const large = useLargeText();
  return (
    <View style={[styles.cardHead, large && styles.wrap]}>
      <View style={styles.sectionTitle}>
        <Text style={[base.h2, styles.shrink]} numberOfLines={large ? undefined : 1} accessibilityRole="header">
          {title}
        </Text>
        {count ? <Text style={[base.number, styles.sectionCount]}>{count}</Text> : null}
      </View>
      {action}
    </View>
  );
}

/** A small tag. "on" is a fact worth seeing (audio is there), "warn" something wrong. */
export function Pill({ label, kind = "plain" }: { label: string; kind?: "plain" | "on" | "warn" }) {
  const styles = useStyles();
  return (
    <View style={[styles.pill, kind === "on" && styles.pillOn, kind === "warn" && styles.pillWarn]}>
      <Text style={[styles.pillText, kind === "on" && styles.pillTextOn, kind === "warn" && styles.pillTextWarn]}>{label}</Text>
    </View>
  );
}

/** A character's sign: the first character of the name on the character's colour. */
export function Avatar({ id, name, size: drawn = 40, dark }: { id: string; name: string; size?: number; dark?: boolean }) {
  const styles = useStyles();
  const theme = useTheme();
  const tint = castColour(id, dark ?? theme.dark); // the reader is dark by its own theme
  return (
    <View
      style={[styles.avatar, { width: drawn, height: drawn, borderRadius: drawn / 2, backgroundColor: tint.wash }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Text
        allowFontScaling={false}
        style={{ fontFamily: font.sans, fontWeight: "600", color: tint.ink, fontSize: Math.round(drawn * 0.38), lineHeight: Math.round(drawn * 0.56) }}
      >
        {initialOf(name)}
      </Text>
    </View>
  );
}

export function Progress({ value, max }: { value: number; max: number }) {
  const styles = useStyles();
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

/** A row in a list separated by hairlines. */
export function Row({
  children,
  onPress,
  last,
  style,
}: {
  children: ReactNode;
  onPress?: () => void;
  /** The last one in a card, whose edge closes the list: no line under it. */
  last?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const styles = useStyles();
  if (!onPress) return <View style={[styles.row, last && styles.rowLast, style]}>{children}</View>;
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.row, last && styles.rowLast, pressed && styles.rowPressed, style]}>
      {children}
    </Pressable>
  );
}

/**
 * A row that is on or off: a tick for something to switch, or ("radio") one of several. The
 * whole row is the control.
 */
export function CheckRow({
  on,
  label,
  detail = [],
  onPress,
  disabled = false,
  role = "checkbox",
  style,
}: {
  on: boolean;
  label: string;
  detail?: (string | null)[];
  onPress: () => void;
  disabled?: boolean;
  role?: "checkbox" | "radio";
  style?: StyleProp<ViewStyle>;
}) {
  const styles = useStyles();
  const { base, color } = useTheme();
  const still = disabled || (role === "radio" && on); // one of several is not taken back
  const lines = detail.filter((x): x is string => Boolean(x));
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityState={{ checked: on, disabled }}
      accessibilityLabel={[label, ...lines].join(". ")}
      onPress={still ? undefined : onPress}
      style={({ pressed }) => [styles.checkRow, pressed && !still && styles.pressed, disabled && styles.disabled, style]}
    >
      <Icon name={on ? "on" : "off"} colour={on ? color.accentInk : color.muted} size={22} />
      <View style={styles.checkText}>
        <Text style={[base.body, on && role === "radio" && styles.checkOn]}>{label}</Text>
        {lines.map((line) => (
          <Text key={line} style={base.muted}>
            {line}
          </Text>
        ))}
      </View>
    </Pressable>
  );
}

/** A text field under its name. Everything a TextInput takes goes to it as it is. */
export function Field({ label, style, ...input }: { label: string } & TextInputProps) {
  const styles = useStyles();
  const { base, color } = useTheme();
  return (
    <View style={styles.field}>
      <Text style={base.muted}>{label}</Text>
      <TextInput accessibilityLabel={label} placeholderTextColor={color.muted} {...input} style={[styles.input, input.multiline && styles.inputHigh, style]} />
    </View>
  );
}

export function Loading() {
  const styles = useStyles();
  const { color } = useTheme();
  return (
    <View style={styles.center}>
      <ActivityIndicator color={color.accent} />
    </View>
  );
}

/** A segmented control's colours, where they are not the app's (the reader's sheets). */
export type SegmentedPaint = { track: string; selected: string; muted: string; text: string };

/** Two to five sibling views: a grey track, with one selection sliding under the choice. */
export function Segmented<K extends string>({
  items,
  value,
  onChange,
  disabled = false,
  role = "tab",
  label,
  paint,
}: {
  items: { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
  disabled?: boolean;
  /** "radio": one of a setting's choices, not a view. */
  role?: "tab" | "radio";
  /** What the choice is about, for a screen reader. */
  label?: string;
  paint?: SegmentedPaint;
}) {
  const styles = useStyles();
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
      style={[styles.segTrack, paint && { backgroundColor: paint.track }, disabled && styles.disabled]}
      onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
      accessibilityRole={role === "tab" ? "tablist" : "radiogroup"}
      accessibilityLabel={label}
    >
      {cell > 0 ? (
        <Animated.View
          style={[
            styles.segSlider,
            paint && { backgroundColor: paint.selected },
            { width: cell, transform: [{ translateX: Animated.multiply(x, cell) }] },
            disabled && styles.segFlat,
          ]}
        />
      ) : null}
      {items.map((item) => {
        const selected = item.key === value;
        return (
          <Pressable
            key={item.key}
            accessibilityRole={role}
            accessibilityState={role === "tab" ? { selected, disabled } : { checked: selected, disabled }}
            disabled={disabled}
            hitSlop={{ top: 4, bottom: 4 }}
            onPress={() => onChange(item.key)}
            style={styles.segButton}
          >
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={1.6} // the options of one control keep about one size
              adjustsFontSizeToFit // the largest text sizes: a whole word a little smaller, not a cut one
              minimumFontScale={0.6}
              style={[
                styles.segText,
                selected && styles.segTextOn,
                paint && { color: selected ? paint.text : paint.muted },
              ]}
            >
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

const LIST_PROPS = Platform.OS === "ios" ? { alwaysBounceVertical: false } : {}; // no bounce when all fits

export type SheetAction = {
  label: string;
  onPress: () => void;
  icon?: IconName;
  /** One of several, and this is the one: a check at its right. */
  chosen?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** Starts a new group: a heading above it. */
  head?: string;
};

/**
 * A menu sliding up from the bottom (a book's menu): a title, the actions, and
 * Cancel. Back or a tap outside closes it; an action closes it before it runs. On iOS the
 * action waits until the sheet is gone: a file picker opened from a closing sheet goes with it.
 * The actions scroll when they do not fit (a small phone, large text, many groups), with room
 * left above to tap: iOS has no back button, and Cancel may be out of sight.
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
  const styles = useStyles();
  const { base, color } = useTheme();
  const { bottom } = useSafeAreaInsets();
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
  return (
    <Modal
      transparent
      statusBarTranslucent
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
      <View style={[styles.sheet, { paddingBottom: Math.max(space.page, bottom) }]}>
        <Text style={base.h3} numberOfLines={2} accessibilityRole="header">
          {title}
        </Text>
        {note ? <Text style={base.muted}>{note}</Text> : null}
        <ScrollView style={styles.sheetList} {...LIST_PROPS}>
          {actions.map((a) => {
            const ink = a.disabled ? color.muted : a.danger ? color.warn : a.chosen ? color.accentInk : color.text;
            return (
              <View key={a.label}>
                {a.head ? <Text style={[base.muted, styles.sheetHead]}>{a.head}</Text> : null}
                <Pressable
                  disabled={a.disabled}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: Boolean(a.disabled), ...(a.chosen === undefined ? {} : { selected: a.chosen }) }}
                  onPress={() => (Platform.OS === "ios" ? setChosen((first) => first ?? a) : run(a))}
                  style={({ pressed }) => [styles.sheetItem, pressed && styles.rowPressed, a.disabled && styles.disabled]}
                >
                  {a.icon ? <Icon name={a.icon} colour={a.danger || a.chosen ? ink : color.muted} /> : null}
                  <Text style={[base.body, styles.grow, { color: ink }, a.chosen && styles.strong]}>{a.label}</Text>
                  {a.chosen ? <Icon name="check" colour={color.accentInk} /> : null}
                </Pressable>
              </View>
            );
          })}
          <Pressable
            accessibilityRole="button"
            onPress={close}
            style={({ pressed }) => [styles.sheetItem, styles.sheetLast, pressed && styles.rowPressed]}
          >
            <Text style={[base.body, { color: color.muted }]}>{cancel}</Text>
          </Pressable>
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles(({ base, color, body, shadow }) => ({
  left: { alignSelf: "flex-start" },
  pageHead: { flexDirection: "row", alignItems: "center", gap: 14 },
  pageError: { padding: space.page, gap: space.gap },
  checkRow: { minHeight: TOUCH, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 },
  checkText: { flex: 1, gap: 2 },
  checkOn: { color: color.accentInk, fontWeight: semibold(body) },
  field: { gap: 6 },
  input: {
    ...base.input,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radius.inner,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: color.background,
  },
  inputHigh: { minHeight: 80, textAlignVertical: "top" },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: TOUCH },
  titleBox: { flex: 1 },
  titleAction: { flexDirection: "row", gap: 8 },
  shrink: { flexShrink: 1 },
  grow: { flex: 1 },
  strong: { fontWeight: semibold(body) },
  sheetBack: { flex: 1, marginBottom: -radius.surface, backgroundColor: color.scrim }, // on under the round corners
  sheet: {
    maxHeight: "88%",
    gap: 4,
    paddingHorizontal: space.page,
    paddingTop: space.page,
    backgroundColor: color.surface,
    borderTopLeftRadius: radius.surface,
    borderTopRightRadius: radius.surface,
    borderTopWidth: 1,
    borderColor: color.sheetEdge,
  },
  sheetList: { flexGrow: 0, flexShrink: 1, marginTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  sheetHead: { paddingTop: 14, paddingBottom: 2 },
  sheetItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 48,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  sheetLast: { borderBottomWidth: 0 },
  button: {
    minHeight: 46,
    flexDirection: "row",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radius.inner,
    backgroundColor: color.control,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonSmall: { minHeight: SMALL, paddingHorizontal: 12, paddingVertical: 6 },
  primary: { backgroundColor: color.accent },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.5 },
  buttonText: { fontFamily: body, fontWeight: semibold(body), fontSize: size.body, flexShrink: 1, textAlign: "center" },
  buttonTextSmall: { fontSize: size.small },
  figure: { ...mono, fontSize: size.meta, fontWeight: semibold(font.mono) },
  round: { alignItems: "center", justifyContent: "center", backgroundColor: color.control },
  roundOn: { backgroundColor: color.accentSoft },
  bare: { backgroundColor: "transparent" },
  linkBox: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 2 },
  link: { flexShrink: 1, fontFamily: body, fontSize: size.control, lineHeight: 20, color: color.accentInk },
  card: {
    padding: 16,
    gap: 10,
    borderRadius: radius.surface,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: color.surface,
  },
  wrap: { flexWrap: "wrap" }, // a long button goes under the title
  cardHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  sectionTitle: { flexDirection: "row", alignItems: "baseline", gap: 8, flexShrink: 1 },
  sectionCount: { fontWeight: semibold(font.mono) },
  pill: { alignSelf: "flex-start", borderRadius: radius.pill, backgroundColor: color.control, paddingHorizontal: 11, paddingVertical: 3 },
  pillOn: { backgroundColor: color.accentSoft },
  pillWarn: { backgroundColor: color.warnSoft },
  pillText: { fontFamily: body, fontSize: size.meta, lineHeight: 18, color: color.muted },
  pillTextOn: { color: color.accentInk, fontWeight: semibold(body) },
  pillTextWarn: { color: color.warn },
  avatar: { alignItems: "center", justifyContent: "center" },
  track: { height: 4, borderRadius: radius.pill, backgroundColor: color.control, overflow: "hidden" },
  fill: { height: 4, borderRadius: radius.pill, backgroundColor: color.accent },
  row: {
    paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
    gap: 4,
  },
  rowLast: { borderBottomWidth: 0, paddingBottom: 2 },
  rowPressed: { backgroundColor: color.control },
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
    backgroundColor: color.selected,
    ...shadow.selection,
  },
  segFlat: { elevation: 0, shadowOpacity: 0 }, // Android shows a shadow through what is dimmed
  segButton: { flex: 1, minHeight: 36, alignItems: "center", justifyContent: "center", paddingHorizontal: 6 },
  segText: { fontFamily: body, fontSize: size.small, color: color.muted },
  segTextOn: { color: color.text, fontWeight: semibold(body) },
}));
