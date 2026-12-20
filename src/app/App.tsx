// The app shell: pairing until the laptop accepts a token, then a header with the
// site-style tab switcher (Books / Playing / Settings), the screen, and a slim
// now-playing bar on the tabs that are not the player. The reader takes the whole screen.
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { loadSession } from "./src/api";
import { I18nProvider, useI18n } from "./src/i18n";
import { NavProvider, useNav, type Tab } from "./src/nav";
import { setChapterNamer, toggle, usePlayer } from "./src/player";
import { migratePositions } from "./src/positions";
import { BookScreen } from "./src/screens/Book";
import { CastScreen } from "./src/screens/Cast";
import { LibraryScreen } from "./src/screens/Library";
import { PairScreen } from "./src/screens/Pair";
import { PlayerScreen } from "./src/screens/Player";
import { ReaderScreen } from "./src/screens/Reader";
import { SettingsScreen } from "./src/screens/Settings";
import { VoicesScreen } from "./src/screens/Voices";
import { color, font, space } from "./src/theme";
import { Loading, Segmented } from "./src/ui";

SystemUI.setBackgroundColorAsync(color.background);

export default function App() {
  return (
    <SafeAreaProvider>
      <I18nProvider>
        <StatusBar style="dark" />
        <Root />
      </I18nProvider>
    </SafeAreaProvider>
  );
}

function Root() {
  const [paired, setPaired] = useState<boolean | null>(null);
  const { t } = useI18n();
  useEffect(() => {
    migratePositions()
      .catch(() => {})
      .then(loadSession)
      .then((s) => setPaired(Boolean(s)));
  }, []);
  useEffect(() => {
    setChapterNamer((c) => (c.kind === "preamble" ? t("preamble") : c.kind === "whole" ? t("wholeBook") : c.title));
  }, [t]);
  const onUnpaired = useCallback(() => setPaired(false), []);
  if (paired === null) return <Loading />;
  if (!paired) return <PairScreen onPaired={() => setPaired(true)} />;
  return (
    <NavProvider onUnpaired={onUnpaired}>
      <Shell onUnpaired={onUnpaired} />
    </NavProvider>
  );
}

function Shell({ onUnpaired }: { onUnpaired: () => void }) {
  const { t } = useI18n();
  const nav = useNav();
  // The reader has the screen to itself: no tabs above it, no now-playing bar below.
  if (nav.tab === "books" && nav.route.name === "reader")
    return <ReaderScreen key={nav.route.id} id={nav.route.id} />;
  return (
    <SafeAreaView style={styles.safe} edges={["top", "left", "right", "bottom"]}>
      <View style={styles.header}>
        <Segmented<Tab>
          items={[
            { key: "books", label: t("tabBooks") },
            { key: "playing", label: t("tabPlaying") },
            { key: "settings", label: t("tabSettings") },
          ]}
          value={nav.tab}
          onChange={nav.setTab}
        />
      </View>
      <View style={styles.body}>
        {nav.tab === "books" ? (
          <BooksTab />
        ) : nav.tab === "playing" ? (
          <PlayerScreen />
        ) : (
          <SettingsScreen onUnpaired={onUnpaired} />
        )}
      </View>
      {nav.tab !== "playing" ? <MiniPlayer /> : null}
    </SafeAreaView>
  );
}

function BooksTab() {
  const { route } = useNav();
  switch (route.name) {
    case "book":
      return <BookScreen key={route.id} id={route.id} />;
    case "cast":
      return <CastScreen key={route.id} id={route.id} />;
    case "voices":
      return <VoicesScreen key={route.id} id={route.id} />;
    default:
      return <LibraryScreen />;
  }
}

function MiniPlayer() {
  const p = usePlayer();
  const nav = useNav();
  const { t } = useI18n();
  if (!p.now) return null;
  const frac = p.duration > 0 ? Math.min(1, p.currentTime / p.duration) : 0;
  return (
    <View style={styles.mini}>
      <View style={[styles.miniFill, { width: `${frac * 100}%` }]} />
      <Pressable style={styles.miniText} onPress={() => nav.setTab("playing")}>
        <Text numberOfLines={1} style={styles.miniTitle}>
          {p.now.title}
        </Text>
        <Text numberOfLines={1} style={styles.miniBook}>
          {p.now.book.title}
        </Text>
      </Pressable>
      <Pressable
        onPress={toggle}
        style={styles.miniButton}
        accessibilityRole="button"
        accessibilityLabel={p.playing ? t("playPause") : t("playPlay")}
      >
        <Text style={styles.miniIcon}>{p.playing ? "❚❚" : "▶"}</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.background },
  header: {
    paddingHorizontal: space.page,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
    backgroundColor: "rgba(247, 247, 250, 0.95)",
  },
  body: { flex: 1 },
  mini: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: space.page,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
    backgroundColor: color.surface,
  },
  miniFill: { position: "absolute", top: 0, left: 0, height: 2, backgroundColor: color.lavenderInk, opacity: 0.5 },
  miniText: { flex: 1 },
  miniTitle: { fontFamily: font.mono, fontSize: 13, color: color.text },
  miniBook: { fontFamily: font.mono, fontSize: 11, color: color.muted },
  miniButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: color.lavender,
    alignItems: "center",
    justifyContent: "center",
  },
  miniIcon: { fontSize: 14, color: color.lavenderInk },
});
