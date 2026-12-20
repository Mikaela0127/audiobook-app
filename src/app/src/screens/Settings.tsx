// Settings: language, fetching chapters ahead, what is downloaded on the phone, the
// server, unpairing.
import Constants from "expo-constants";
import { useEffect, useState } from "react";
import { Alert, ScrollView, StyleSheet, View } from "react-native";

import { currentServer, forgetSession } from "../api";
import {
  getAutoDownload,
  localBooks,
  onLocalChange,
  removeAudio,
  setAutoDownload,
  type BookSnapshot,
} from "../downloads";
import { bytes } from "../format";
import { useI18n } from "../i18n";
import { AUTO_CHOICES } from "../offline";
import { stop } from "../player";
import { LANG_NAMES, LANGS, type Lang } from "../strings";
import { space } from "../theme";
import { Body, Card, CardHead, Link, Muted, Row, Segmented, Title } from "../ui";

export function SettingsScreen({ onUnpaired }: { onUnpaired: () => void }) {
  const { t, fmt, lang, setLang } = useI18n();
  const [local, setLocal] = useState<{ book: BookSnapshot; chapters: number; bytes: number }[]>([]);
  const [auto, setAuto] = useState<number | null>(null);
  useEffect(() => {
    // Books with audio here: a book's text and cast alone are not listed (they are small).
    const refresh = () =>
      localBooks().then(
        (list) => setLocal(list.filter((l) => l.chapters > 0)),
        () => setLocal([]),
      );
    refresh();
    getAutoDownload().then(setAuto, () => {});
    return onLocalChange(refresh);
  }, []);
  const total = local.reduce((n, b) => n + b.bytes, 0);

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Title meta={t("appTitle")}>{t("tabSettings")}</Title>
      <Card>
        <CardHead title={t("settingsLanguage")} />
        <Segmented<Lang>
          items={LANGS.map((l) => ({ key: l, label: LANG_NAMES[l] }))}
          value={lang}
          onChange={setLang}
        />
      </Card>
      <Card>
        <CardHead title={t("settingsAuto")} />
        {auto !== null ? (
          <Segmented<string>
            items={AUTO_CHOICES.map((n) => ({ key: String(n), label: n === 0 ? t("autoOff") : fmt(n) }))}
            value={String(auto)}
            onChange={(key) => {
              setAuto(Number(key));
              setAutoDownload(Number(key));
            }}
          />
        ) : null}
        <Muted>{t("settingsAutoHelp")}</Muted>
      </Card>
      <Card>
        <CardHead title={t("settingsDownloads")} />
        {local.length === 0 ? (
          <Muted>{t("noDownloads")}</Muted>
        ) : (
          <>
            <Muted>{t("storageUsed", { size: bytes(total, lang) })}</Muted>
            <View>
              {local.map(({ book, chapters, bytes: size }) => (
                <Row key={book.id} style={styles.row}>
                  <View style={styles.flex}>
                    <Body>{book.title}</Body>
                    <Muted>
                      {t("chapterCount", { n: fmt(chapters) })} · {bytes(size, lang)}
                    </Muted>
                  </View>
                  <Link
                    label={t("remove")}
                    onPress={() =>
                      Alert.alert(t("removeDownloads"), t("removeConfirm", { title: book.title }), [
                        { text: t("cancel"), style: "cancel" },
                        { text: t("remove"), style: "destructive", onPress: () => removeAudio(book.id) },
                      ])
                    }
                  />
                </Row>
              ))}
            </View>
          </>
        )}
      </Card>
      <Card>
        <CardHead title={t("settingsServer")} />
        <Body>{currentServer() ?? "—"}</Body>
        <Link
          label={t("settingsUnpair")}
          onPress={() =>
            Alert.alert(t("settingsUnpair"), t("settingsUnpairConfirm"), [
              { text: t("cancel"), style: "cancel" },
              {
                text: t("settingsUnpair"),
                style: "destructive",
                onPress: async () => {
                  stop();
                  await forgetSession();
                  onUnpaired();
                },
              },
            ])
          }
        />
      </Card>
      <Muted>
        {t("appTitle")} {Constants.expoConfig?.version ?? ""}
      </Muted>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  flex: { flex: 1, gap: 2 },
});
