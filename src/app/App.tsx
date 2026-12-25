// The app shell: pairing until the laptop accepts a token, then the screen of the tab
// shown (each tab keeps its own back stack, see src/navstate.ts), the mini player floating
// over it (src/mini.tsx), and the bottom tabs Shelf / Studio / Me. The reader takes the whole
// screen and draws everything in its own theme; the player lies over the page it opens from.
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

import { loadSession } from "./src/api";
import { keepOutOfBackups } from "./src/backup";
import { startCloud } from "./src/cloud";
import { I18nProvider, useI18n } from "./src/i18n";
import { Icon, type IconName } from "./src/icon";
import { MiniPlayer } from "./src/mini";
import { NavProvider, useNav, type Route, type Tab } from "./src/nav";
import { TABS } from "./src/navstate";
import { followVoice, getPlayerState, prepareAudio, setChapterNamer } from "./src/player";
import { migratePositions } from "./src/positions";
import { loadReaderSettings } from "./src/readerSettings";
import { startFonts } from "./src/fontStore";
import { BookScreen } from "./src/screens/Book";
import { CastScreen } from "./src/screens/Cast";
import { ShelfScreen } from "./src/screens/Shelf";
import { MeScreen } from "./src/screens/Me";
import { ModelsScreen } from "./src/screens/Models";
import { PairScreen } from "./src/screens/Pair";
import { Player } from "./src/screens/Player";
import { ProductionScreen } from "./src/screens/Production";
import { ReaderScreen } from "./src/screens/Reader";
import { StudioScreen } from "./src/screens/Studio";
import { VoicesScreen } from "./src/screens/Voices";
import { makeStyles, size, ThemeProvider, useTheme } from "./src/theme";
import { Loading } from "./src/ui";

keepOutOfBackups(); // before the first file is written

export default function App() {
  return (
    <SafeAreaProvider>
      <I18nProvider>
        <ThemeProvider>
          <Bars />
          <Root />
        </ThemeProvider>
      </I18nProvider>
    </SafeAreaProvider>
  );
}

/** The system's bars, readable on the app's own background whatever the phone's mode is. */
function Bars() {
  const { dark } = useTheme();
  return <StatusBar style={dark ? "light" : "dark"} />;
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
  const styles = useStyles();
  const nav = useNav();
  const { top } = useSafeAreaInsets();
  // An add-on's cloud copies, if it was built with one.
  useEffect(() => startCloud(), []);
  // The reader has the screen to itself: no now-playing bar, no tabs.
  if (nav.route.name === "reader") return <ReaderScreen key={nav.route.id} id={nav.route.id} />;
  // The player lies over the page it was opened from, which stays as it was.
  const player = nav.route.name === "player";
  const page = player ? (nav.below ?? nav.route) : nav.route;
  const read = () => {
    const s = getPlayerState();
    const id = (s.now ?? s.held)?.book.id;
    if (!id) return nav.pop();
    followVoice(id).catch(() => {});
    nav.openReader(id);
  };
  return (
    <View style={styles.safe}>
      <SafeAreaView
        style={styles.safe}
        edges={["top", "left", "right"]}
        accessibilityElementsHidden={player}
        importantForAccessibility={player ? "no-hide-descendants" : "auto"}
      >
        {/* Keyed by tab: the same page kind in two tabs (a book's cast) never shares state. */}
        {/* The window goes edge to edge, so Android does not shrink it for the keyboard. */}
        <View style={styles.body}>
          {/* It measures itself from the box around it, which starts below the status bar. */}
          <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={top} style={styles.body} key={nav.tab}>
            <Screen route={page} onUnpaired={onUnpaired} />
          </KeyboardAvoidingView>
          <MiniPlayer />
        </View>
        <TabBar />
      </SafeAreaView>
      {player ? (
        <View style={StyleSheet.absoluteFill}>
          <Player onClose={nav.pop} onRead={read} />
        </View>
      ) : null}
    </View>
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

const TAB_ICON: Record<Tab, IconName> = { shelf: "shelf", studio: "studio", me: "me" };

/** The tabs, down to the edge of the screen, under the system's gesture bar too. */
function TabBar() {
  const styles = useStyles();
  const { color } = useTheme();
  const { t } = useI18n();
  const nav = useNav();
  const { bottom } = useSafeAreaInsets();
  // The iPhone's home bar leaves room above itself; Android's three buttons do not.
  const under = Platform.OS === "ios" ? bottom - 6 : bottom;
  return (
    <View style={[styles.tabs, { paddingBottom: Math.max(4, under) }]} accessibilityRole="tablist">
      {TABS.map((tab) => {
        const on = nav.tab === tab;
        const ink = on ? color.accentInk : color.muted;
        return (
          <Pressable
            key={tab}
            onPress={() => nav.setTab(tab)}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            style={({ pressed }) => [styles.tab, pressed && styles.pressed]}
          >
            <Icon name={TAB_ICON[tab]} colour={ink} size={24} />
            <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={[styles.tabText, { color: ink }, on && styles.tabOn]}>
              {t(TAB_LABEL[tab])}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const useStyles = makeStyles(({ color, body }) => ({
  safe: { flex: 1, backgroundColor: color.background },
  body: { flex: 1 },
  tabs: {
    flexDirection: "row",
    paddingTop: 6,
    paddingHorizontal: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
    backgroundColor: color.background,
  },
  tab: { flex: 1, minHeight: 48, alignItems: "center", justifyContent: "center", gap: 3 },
  tabText: { fontFamily: body, fontSize: size.tab, lineHeight: 15 },
  tabOn: { fontWeight: "600" },
  pressed: { opacity: 0.6 },
}));
