// The app shell: pairing until the laptop accepts a token, then the screen of the tab
// shown (each tab keeps its own back stack, see src/navstate.ts), a slim now-playing bar,
// and the bottom tabs Shelf / Studio / Me. The reader takes the whole screen; listening
// happens there, so the now-playing bar opens the playing book's reader.
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { useCallback, useEffect, useState } from "react";
import { Appearance, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

import { loadSession } from "./src/api";
import { keepOutOfBackups } from "./src/backup";
import { startCloud } from "./src/cloud";
import { I18nProvider, useI18n } from "./src/i18n";
import { NavProvider, useNav, type Route, type Tab } from "./src/nav";
import { TABS } from "./src/navstate";
import { followVoice, prepareAudio, setChapterNamer, stopHere, toggle, usePlayer } from "./src/player";
import { migratePositions } from "./src/positions";
import { loadReaderSettings } from "./src/readerSettings";
import { startFonts } from "./src/fontStore";
import { BookScreen } from "./src/screens/Book";
import { CastScreen } from "./src/screens/Cast";
import { ShelfScreen } from "./src/screens/Shelf";
import { MeScreen } from "./src/screens/Me";
import { ModelsScreen } from "./src/screens/Models";
import { PairScreen } from "./src/screens/Pair";
import { ProductionScreen } from "./src/screens/Production";
import { ReaderScreen } from "./src/screens/Reader";
import { StudioScreen } from "./src/screens/Studio";
import { VoicesScreen } from "./src/screens/Voices";
import { color, font, space } from "./src/theme";
import { Loading, Segmented } from "./src/ui";

SystemUI.setBackgroundColorAsync(color.background);
keepOutOfBackups(); // before the first file is written
// The app has light colours only. Android is told so in app.json; on iOS that would hide the
// system's dark mode for good, and the reader can follow it (Reader.tsx, useSystemDark).
if (Platform.OS === "ios") Appearance.setColorScheme("light");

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
  useEffect(prepareAudio, []);
  useEffect(() => {
    // Imported fonts are loaded at each start (and the bundled kai when it is the setting),
    // so the reader opens in its font.
    startFonts(loadReaderSettings().then((s) => s.font)).catch(() => {});
  }, []);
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
  const nav = useNav();
  // An add-on's cloud copies, if it was built with one.
  useEffect(() => startCloud(), []);
  // The reader has the screen to itself: no now-playing bar, no tabs.
  if (nav.route.name === "reader") return <ReaderScreen key={nav.route.id} id={nav.route.id} />;
  return (
    <SafeAreaView style={styles.safe} edges={["top", "left", "right"]}>
      {/* Keyed by tab: the same page kind in two tabs (a book's cast) never shares state. */}
      {/* The window goes edge to edge, so Android does not shrink it for the keyboard. */}
      <KeyboardAvoidingView behavior="padding" style={styles.body} key={nav.tab}>
        <Screen route={nav.route} onUnpaired={onUnpaired} />
      </KeyboardAvoidingView>
      <MiniPlayer />
      <TabBar />
    </SafeAreaView>
  );
}

function Screen({ route, onUnpaired }: { route: Route; onUnpaired: () => void }) {
  switch (route.name) {
    case "shelf":
      return <ShelfScreen />;
    case "studio":
      return <StudioScreen />;
    case "me":
      return <MeScreen onUnpaired={onUnpaired} />;
    case "models":
      return <ModelsScreen />;
    case "book":
      return <BookScreen key={route.id} id={route.id} />;
    case "production":
      return <ProductionScreen key={route.id} id={route.id} />;
    case "cast":
      return <CastScreen key={route.id} id={route.id} />;
    case "voices":
      return <VoicesScreen key={route.id} id={route.id} />;
    default:
      return null;
  }
}

const TAB_LABEL: Record<Tab, string> = { shelf: "tabShelf", studio: "tabStudio", me: "tabMe" };

/** The tabs on white down to the edge of the screen, under the system's gesture bar too. */
function TabBar() {
  const { t } = useI18n();
  const nav = useNav();
  const { bottom } = useSafeAreaInsets();
  return (
    <View style={[styles.tabs, { paddingBottom: 8 + bottom }]}>
      <Segmented
        items={TABS.map((tab) => ({ key: tab, label: t(TAB_LABEL[tab]) }))}
        value={nav.tab}
        onChange={nav.setTab}
      />
    </View>
  );
}

/**
 * The book playing, under the tabs. A tap opens that book's reader, following the voice:
 * listening happens in the reader, so there is no player screen to open (and the reader
 * shows where the voice is, its listen bar has every control the old player had).
 */
function MiniPlayer() {
  const p = usePlayer();
  const nav = useNav();
  const { t } = useI18n();
  const book = p.now?.book ?? p.held?.book;
  if (!book) return null;
  const frac = p.now && p.duration > 0 ? Math.min(1, p.currentTime / p.duration) : 0;
  const open = () => {
    followVoice(book.id).catch(() => {});
    nav.openReader(book.id);
  };
  return (
    <View style={styles.mini}>
      <View style={[styles.miniFill, { width: `${frac * 100}%` }]} />
      <Pressable
        style={styles.miniText}
        onPress={open}
        accessibilityRole="button"
        accessibilityHint={t("miniOpen")}
      >
        <Text numberOfLines={1} style={styles.miniTitle}>
          {p.now?.title ?? book.title}
        </Text>
        <Text numberOfLines={1} style={styles.miniBook}>
          {p.now ? book.title : t("miniWaiting")}
        </Text>
      </Pressable>
      <Pressable
        onPress={toggle}
        disabled={!p.now}
        style={[styles.miniButton, !p.now && styles.miniOff]}
        accessibilityRole="button"
        accessibilityLabel={p.playing ? t("playPause") : t("playPlay")}
      >
        <Text style={styles.miniIcon}>{p.playing ? "❚❚" : "▶"}</Text>
      </Pressable>
      {/* Stores where the audio is, then stops and clears the lock screen; the place stays.
          A chapter opened meanwhile is left playing. */}
      <Pressable
        onPress={() => void stopHere()}
        style={styles.miniClose}
        accessibilityRole="button"
        accessibilityLabel={t("miniClose")}
      >
        <Text style={styles.miniCloseIcon}>✕</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.background },
  tabs: {
    paddingTop: 8,
    paddingHorizontal: space.page,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
    backgroundColor: color.surface,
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
  miniOff: { opacity: 0.4 },
  miniIcon: { fontSize: 14, color: color.lavenderInk },
  miniClose: { width: 36, height: 44, alignItems: "center", justifyContent: "center" },
  miniCloseIcon: { fontSize: 14, color: color.muted },
});
