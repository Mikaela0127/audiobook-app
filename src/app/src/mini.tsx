// What plays, floating above the tabs. A tap opens the player (screens/Player.tsx).
import { Pressable, Text, View } from "react-native";

import { speakerAt, speakerName } from "./format";
import { useI18n } from "./i18n";
import { Icon } from "./icon";
import { useNav } from "./nav";
import { stopHere, toggle, usePlayerWith } from "./player";
import { font, makeStyles, radius, size, useTheme } from "./theme";
import { NARRATOR_ID } from "./tokens";
import { Avatar } from "./ui";

const HEIGHT = 58;
const GAP = 10;

const shownIn = (s: { now: unknown; held: unknown }) => Boolean(s.now || s.held);

/** How much of a page's bottom the mini player covers: 0 while nothing plays. */
export function useMiniHeight(): number {
  return usePlayerWith(shownIn) ? HEIGHT + GAP : 0;
}

export function MiniPlayer() {
  const styles = useStyles();
  const { color } = useTheme();
  const nav = useNav();
  const { t } = useI18n();
  // Drawn again when the speaker changes, not with every report of the time.
  const p = usePlayerWith((s) => ({
    book: s.now?.book ?? s.held?.book ?? null,
    lines: s.now?.lines ?? null,
    chapter: s.now?.title ?? "",
    speaker: s.now ? speakerAt(s.now.lines, s.currentTime) : NARRATOR_ID,
    playing: s.playing,
  }));
  if (!p.book) return null;
  const { title } = p.book;
  const name = p.lines ? speakerName(p.lines, p.speaker, t("narrator")) : t("narrator");
  return (
    <View style={styles.mini}>
      <Place />
      <Pressable style={styles.open} onPress={() => nav.push({ name: "player" })} accessibilityRole="button" accessibilityHint={t("miniOpen")}>
        <Avatar id={p.speaker} name={name} size={36} />
        <View style={styles.text}>
          <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={styles.title}>
            {title}
          </Text>
          <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={styles.sub}>
            {p.lines ? `${name} · ${p.chapter}` : t("miniWaiting")}
          </Text>
        </View>
      </Pressable>
      <Pressable
        onPress={toggle}
        disabled={!p.lines}
        style={({ pressed }) => [styles.button, pressed && styles.pressed, !p.lines && styles.off]}
        accessibilityRole="button"
        accessibilityLabel={p.playing ? t("playPause") : t("playPlay")}
        accessibilityState={{ disabled: !p.lines }}
      >
        <Icon name={p.playing ? "pause" : "play"} colour={color.text} size={24} />
      </Pressable>
      {/* Stores where the audio is, then stops and clears the lock screen; the place stays.
          A chapter opened meanwhile is left playing. */}
      <Pressable
        onPress={() => void stopHere()}
        style={({ pressed }) => [styles.button, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel={t("miniClose")}
      >
        <Icon name="close" colour={color.muted} size={18} />
      </Pressable>
    </View>
  );
}

/** How far into the chapter the voice is: a thin line along the bottom. */
function Place() {
  const styles = useStyles();
  const percent = usePlayerWith((s) => (s.now && s.duration > 0 ? Math.min(100, Math.round((s.currentTime / s.duration) * 100)) : -1));
  if (percent < 0) return null;
  return (
    <View style={styles.track} pointerEvents="none">
      <View style={[styles.fill, { width: `${percent}%` }]} />
    </View>
  );
}

const useStyles = makeStyles(({ color, body, shadow }) => ({
  mini: {
    position: "absolute",
    left: 12,
    right: 12,
    bottom: GAP,
    height: HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 12,
    paddingRight: 4,
    borderRadius: radius.panel,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: color.surface,
    ...shadow.floating,
  },
  track: { position: "absolute", left: radius.panel, right: radius.panel, bottom: 0, height: 2, borderRadius: radius.pill, overflow: "hidden" },
  fill: { height: 2, borderRadius: radius.pill, backgroundColor: color.accent },
  open: { flex: 1, height: "100%", flexDirection: "row", alignItems: "center", gap: 12 },
  text: { flex: 1 },
  title: { fontFamily: font.sans, fontWeight: "600", fontSize: size.control, lineHeight: 19, color: color.text },
  sub: { fontFamily: body, fontSize: size.meta, lineHeight: 17, color: color.muted },
  button: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
  off: { opacity: 0.4 },
}));
