// The reader's menu (the bars above and below the page), and what stands under the page: the
// time and the battery. Split from Reader.tsx; the text and the listening stay there.
import { getBatteryLevelAsync } from "expo-battery";
import { getCalendars } from "expo-localization";
import { useEffect, useState } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { useI18n } from "../i18n";
import { Icon, type IconName } from "../icon";
import { batteryText, clockText, placeAtFraction, progressOf, type BookIndex, type ReaderPlace } from "../reader";
import { font, size } from "../theme";
import { RoundButton, Slider, Small, spoken, ui, type Look } from "./readerUi";

/** The most the small lines around the page grow with the phone's text size: the room is the text's. */
export const EDGE_CAP = 1.5;
const BATTERY_EVERY_MS = 60_000; // the battery's level is asked for once a minute (its listener only tells low and okay)

/**
 * Whether the phone shows a 24-hour clock (unknown: yes). Asked at each drawing of the clock
 * (once a minute, and on coming back to the app), so a change in the phone's settings shows
 * without a restart; the call is synchronous and cheap.
 */
function uses24hourClock(): boolean {
  try {
    return getCalendars()[0]?.uses24hourClock !== false;
  } catch {
    return true;
  }
}

// --- the menu --------------------------------------------------------------------------------

/** The bookmark on a page that has one: a ribbon hanging from the page's edge. */
export function Ribbon({ colour }: { colour: string }) {
  return <Icon name="bookmarked" colour={colour} size={20} />;
}

type TopBarProps = {
  look: Look;
  title: string;
  marked: boolean;
  back: string; // the string key of the back control's words
  onBack: () => void;
  onMark: () => void;
  onSearch: () => void;
  onListen: (() => void) | null; // null: the book's details are not known yet
};

export function TopBar({ look, title, marked, back, onBack, onMark, onSearch, onListen }: TopBarProps) {
  const { t } = useI18n();
  return (
    <View style={[styles.bar, styles.topBar, { backgroundColor: look.surface, borderBottomColor: look.edge }]}>
      <RoundButton look={look} icon="back" label={spoken(t(back))} onPress={onBack} />
      <Text numberOfLines={1} accessibilityRole="header" style={[styles.barTitle, { color: look.ink }]}>
        {title}
      </Text>
      <RoundButton
        look={look}
        icon={marked ? "bookmarked" : "bookmark"}
        colour={marked ? look.accent : look.ink}
        label={marked ? t("readBookmarkRemove") : t("readBookmarkAdd")}
        selected={marked}
        onPress={onMark}
      />
      <RoundButton look={look} icon="search" label={t("readSearch")} onPress={onSearch} />
      {onListen ? <RoundButton look={look} icon="listen" colour={look.accent} label={t("listenHere")} onPress={onListen} /> : null}
    </View>
  );
}

type BottomBarProps = {
  look: Look;
  index: BookIndex;
  here: ReaderPlace;
  nameOf: (chapter: number) => string;
  night: boolean;
  error: string;
  onGo: (place: ReaderPlace) => void;
  onContents: () => void;
  onDisplay: () => void;
  onNight: () => void;
};

export function BottomBar(props: BottomBarProps) {
  const { look, index, here, nameOf, night, error, onGo, onContents, onDisplay, onNight } = props;
  const { t } = useI18n();
  const [drag, setDrag] = useState<number | null>(null);
  // While the slider is dragged, the line above it says where letting go would lead.
  const at = drag === null ? here : placeAtFraction(index, drag);
  const progress = progressOf(index, at);
  const where = t("readProgress", progress);
  return (
    <View style={[styles.bar, styles.bottomBar, { backgroundColor: look.surface, borderTopColor: look.edge }]}>
      <Small look={look} lines={1}>
        {nameOf(at.chapter)} · {where}
      </Small>
      <Slider
        look={look}
        label={t("readSlider")}
        text={where}
        value={drag ?? progress.fraction}
        onDrag={setDrag}
        onPick={(fraction) => onGo(placeAtFraction(index, fraction))}
      />
      <View style={styles.actions}>
        <BarAction look={look} icon="list" label={t("readContents")} onPress={onContents} />
        <BarAction look={look} icon="text" label={t("readSettings")} onPress={onDisplay} />
        <BarAction look={look} icon="timer" label={t("readNight")} on={night} onPress={onNight} />
      </View>
      {error ? (
        <Small look={look} warn live>
          {error}
        </Small>
      ) : null}
    </View>
  );
}

type BarActionProps = { look: Look; icon: IconName; label: string; on?: boolean; onPress: () => void };

/** An icon with its word under it. */
function BarAction({ look, icon, label, on, onPress }: BarActionProps) {
  const ink = on ? look.accent : look.muted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={on === undefined ? {} : { selected: on }}
      onPress={onPress}
      style={({ pressed }) => [styles.action, pressed && ui.pressed]}
    >
      <Icon name={icon} colour={ink} size={22} />
      <Text numberOfLines={2} maxFontSizeMultiplier={1.4} style={[styles.actionText, { fontFamily: look.face, color: ink }]}>
        {label}
      </Text>
    </Pressable>
  );
}

/** The time, under the page. Redrawn as each minute starts, and on coming back to the app. */
export function Clock({ colour }: { colour: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const left = 60_000 - (now.getSeconds() * 1000 + now.getMilliseconds());
    const timer = setTimeout(() => setNow(new Date()), left + 20);
    return () => clearTimeout(timer);
  }, [now]);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") setNow(new Date());
    });
    return () => sub.remove();
  }, []);
  return (
    <Text maxFontSizeMultiplier={EDGE_CAP} style={[styles.footText, { color: colour }]}>
      {clockText(now.getHours(), now.getMinutes(), uses24hourClock())}
    </Text>
  );
}

/**
 * The battery's level, under the page beside the time: asked for once a minute and on coming
 * back to the app (the system tells only low and okay by itself). Nothing while it is not known.
 */
export function Battery({ colour }: { colour: string }) {
  const { t } = useI18n();
  const [level, setLevel] = useState(-1);
  useEffect(() => {
    let live = true;
    const read = () => {
      getBatteryLevelAsync().then(
        (l) => {
          if (live) setLevel(l);
        },
        () => {},
      );
    };
    read();
    const timer = setInterval(read, BATTERY_EVERY_MS);
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") read();
    });
    return () => {
      live = false;
      clearInterval(timer);
      sub.remove();
    };
  }, []);
  const text = batteryText(level);
  if (!text) return null;
  return (
    <Text maxFontSizeMultiplier={EDGE_CAP} accessibilityLabel={t("readBatteryLevel", { level: text })} style={[styles.footText, { color: colour }]}>
      {text}
    </Text>
  );
}

const styles = StyleSheet.create({
  footText: { fontFamily: font.mono, fontVariant: ["tabular-nums"], fontSize: 11, lineHeight: 16 },
  bar: { position: "absolute", left: 0, right: 0 },
  topBar: {
    top: 0,
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bottomBar: {
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    gap: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  barTitle: { flex: 1, fontFamily: font.sans, fontWeight: font.heading, fontSize: size.h3, lineHeight: 23, paddingHorizontal: 4 },
  actions: { flexDirection: "row" },
  action: { flex: 1, minHeight: 52, alignItems: "center", justifyContent: "center", gap: 3 },
  actionText: { fontSize: size.meta, lineHeight: 17, textAlign: "center" },
});
