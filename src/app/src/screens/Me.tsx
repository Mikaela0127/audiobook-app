// Me: the laptop this phone is paired with (and unpairing), the way
// to the model and its keys, language, fetching chapters
// ahead, what is downloaded on the phone (and freed to a cloud copy), the cloud copies,
// the laptop's trash, and the version.
import Constants from "expo-constants";
import { useEffect, useState } from "react";
import { Alert, ScrollView, Text, View } from "react-native";

import { currentServer, forgetSession } from "../api";
import {
  getAutoDownload,
  localBooks,
  onLocalChange,
  removeAudio,
  setAutoDownload,
  type BookSnapshot,
} from "../downloads";
import { askFreeUp, CloudCard, cloudIndexes, useCloudSignedIn } from "../cloud";
import { Cover, useCover } from "../cover";
import { bytes } from "../format";
import { useI18n } from "../i18n";
import { useNav } from "../nav";
import { AUTO_CHOICES } from "../offline";
import { stop } from "../player";
import { LANG_NAMES, LANGS, type Lang } from "../strings";
import { font, makeStyles, setThemeChoice, size, space, useThemeChoice } from "../theme";
import { THEME_CHOICES, type ThemeChoice } from "../themeChoice";
import { Body, Button, Card, CardHead, Link, Muted, Row, Segmented, Title, useLargeText } from "../ui";
import { TrashCard } from "./Trash";

const THEME_LABEL: Record<ThemeChoice, string> = { auto: "themeAuto", light: "themeLight", dark: "themeDark" };

export function MeScreen({ onUnpaired }: { onUnpaired: () => void }) {
  const styles = useStyles();
  const { t, fmt, lang, setLang } = useI18n();
  const nav = useNav();
  const [local, setLocal] = useState<{ book: BookSnapshot; chapters: number; bytes: number; freed: number }[]>([]);
  const signedIn = useCloudSignedIn();
  const theme = useThemeChoice();
  const large = useLargeText();
  const [auto, setAuto] = useState<number | null>(null);
  useEffect(() => {
    // Books with audio here or kept only in the cloud: a book's text and cast alone are not listed
    // (they are small).
    const freedOf = (id: string) => {
      try {
        return cloudIndexes(id, true).size;
      } catch {
        return 0;
      }
    };
    const refresh = () =>
      localBooks().then(
        (list) =>
          setLocal(
            list.map((l) => ({ ...l, freed: freedOf(l.book.id) })).filter((l) => l.chapters > 0 || l.freed > 0),
          ),
        () => setLocal([]),
      );
    refresh();
    getAutoDownload().then(setAuto, () => {});
    return onLocalChange(refresh);
  }, []);
  const total = local.reduce((n, b) => n + b.bytes, 0);

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Title>{t("tabMe")}</Title>
      <Card>
        <CardHead title={t("settingsServer")} />
        <Text style={styles.server}>{currentServer() ?? "—"}</Text>
        <Button
          small
          kind="danger"
          label={t("settingsUnpair")}
          style={styles.left}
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
      <Card>
        <CardHead title={t("modelsTitle")} />
        <Muted>{t("modelsAbout")}</Muted>
        <Link label={`${t("modelsLink")} ›`} onPress={() => nav.push({ name: "models" })} />
      </Card>
      <Card>
        <CardHead title={t("settingsLanguage")} />
        <Segmented<Lang>
          role="radio"
          label={t("settingsLanguage")}
          items={LANGS.map((l) => ({ key: l, label: LANG_NAMES[l] }))}
          value={lang}
          onChange={setLang}
        />
      </Card>
      <Card>
        <CardHead title={t("themeTitle")} />
        <Segmented<ThemeChoice>
          role="radio"
          label={t("themeTitle")}
          items={THEME_CHOICES.map((c) => ({ key: c, label: t(THEME_LABEL[c]) }))}
          value={theme}
          onChange={setThemeChoice}
        />
        <Muted>{t("themeHelp")}</Muted>
      </Card>
      <Card>
        <CardHead title={t("settingsAuto")} />
        {auto !== null ? (
          <Segmented<string>
            role="radio"
            label={t("settingsAuto")}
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
              {local.map(({ book, chapters, bytes: taken, freed }, i) => (
                <Row key={book.id} last={i === local.length - 1} style={styles.row}>
                  <BookCover id={book.id} title={book.title} />
                  <View style={[styles.flex, large ? styles.under : styles.beside]}>
                    <View style={large ? undefined : styles.about}>
                      <Body>{book.title}</Body>
                      <Muted>
                        {t("chapterCount", { n: fmt(chapters) })} · {bytes(taken, lang)}
                        {freed > 0 ? ` · ${t("cloudOnlyCount", { n: fmt(freed) })}` : ""}
                      </Muted>
                    </View>
                    {signedIn && chapters > 0 ? (
                      <Button
                        small
                        label={t("cloudFreeShort")}
                        spoken={`${t("cloudFreeShort")}: ${book.title}`}
                        onPress={() => askFreeUp(lang, [book.id])}
                      />
                    ) : null}
                    <Button
                      small
                      kind="danger"
                      label={t("remove")}
                      spoken={`${t("remove")}: ${book.title}`}
                      onPress={() =>
                        Alert.alert(t("removeDownloads"), t("removeConfirm", { title: book.title }), [
                          { text: t("cancel"), style: "cancel" },
                          { text: t("remove"), style: "destructive", onPress: () => removeAudio(book.id) },
                        ])
                      }
                    />
                  </View>
                </Row>
              ))}
            </View>
          </>
        )}
      </Card>
      <CloudCard bookIds={local.filter((l) => l.chapters > 0).map((l) => l.book.id)} />
      <TrashCard />
      <Card>
        <CardHead title={t("meAbout")} />
        <Muted>
          {t("appTitle")} {Constants.expoConfig?.version ?? ""}
        </Muted>
      </Card>
    </ScrollView>
  );
}

function BookCover({ id, title }: { id: string; title: string }) {
  return <Cover title={title} uri={useCover(id)} width={36} />;
}

const useStyles = makeStyles(({ base }) => ({
  page: { padding: space.page, paddingTop: 8, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  server: { ...base.body, fontFamily: font.mono, fontSize: size.control },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  flex: { flex: 1 },
  beside: { flexDirection: "row", alignItems: "center", gap: 8 },
  under: { alignItems: "flex-start", gap: 8 }, // large text
  about: { flex: 1, gap: 2 },
}));
