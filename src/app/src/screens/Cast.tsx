// The cast found so far: main characters first, the rest folded away. Shown from the
// phone's copy when the laptop cannot be reached.
import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";

import { api } from "../api";
import { localBook, saveBook } from "../downloads";
import { useI18n } from "../i18n";
import { Icon } from "../icon";
import { errorText, isNetwork, useNav } from "../nav";
import { makeStyles, space, useTheme } from "../theme";
import type { Book, Cast, CastMember } from "../types";
import { Avatar, Button, Loading, Meta, Muted, PageError, PageHead, Row, Warn } from "../ui";
import { localCast, saveCast } from "../store";
import { useRemote } from "../useRemote";

const MAIN_CAST = 15;

export function CastScreen({ id }: { id: string }) {
  const styles = useStyles();
  const { base, color } = useTheme();
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const [showMinor, setShowMinor] = useState(false);
  const remote = useRemote<[Pick<Book, "title" | "chapters">, Cast]>(
    () => Promise.all([api<Book>(`/api/books/${id}`), api<Cast>(`/api/books/${id}/cast`)]),
    [id],
    {
      onUnauthorised: nav.unpaired,
      cache: {
        read: async () => {
          const [book, cast] = [await localBook(id), await localCast(id)];
          return book && cast ? [book, cast] : null;
        },
        write: async ([book, cast]) => {
          await saveBook(book as Book);
          await saveCast(id, cast);
        },
      },
    },
  );
  if (remote.loading && !remote.data) return <Loading />;
  if (!remote.data)
    return (
      <PageError back={t("backBook")} onBack={nav.pop} message={errorText(lang, remote.error)} retry={t("retry")} onRetry={remote.reload} />
    );
  const [book, cast] = remote.data;
  const speaking = cast.characters.filter((c) => c.lines > 0);
  const main = speaking.filter((c) => !c.minor).slice(0, MAIN_CAST);
  const rest = cast.characters.filter((c) => !main.includes(c));

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
    >
      <PageHead back={t("backBook")} onBack={nav.pop} title={t("castTitle")}>
        <Muted>{book.title}</Muted>
      </PageHead>
      {remote.error ? (
        <>
          <Warn>{isNetwork(remote.error) ? t("offline") : errorText(lang, remote.error)}</Warn>
          <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        </>
      ) : remote.cached ? (
        <Muted>{t("updating")}</Muted>
      ) : null}
      <Muted>
        {t("castSummary", {
          done: fmt(cast.chapters_done),
          total: fmt(book.chapters.length),
          narr: fmt(cast.narrator_quotes),
        })}
      </Muted>
      {cast.characters.length === 0 ? <Muted>{t("castEmpty")}</Muted> : null}
      {main.length > 0 ? (
        <View style={styles.list}>
          {main.map((c, i) => (
            <Member key={i} c={c} />
          ))}
        </View>
      ) : null}
      {rest.length > 0 ? (
        <View>
          <Pressable
            onPress={() => setShowMinor((v) => !v)}
            accessibilityRole="button"
            accessibilityState={{ expanded: showMinor }}
            style={({ pressed }) => [styles.fold, pressed && styles.pressed]}
          >
            <Text style={[base.h3, styles.flex]}>{t("castMinor", { n: fmt(rest.length) })}</Text>
            <Icon name={showMinor ? "up" : "down"} colour={color.muted} />
          </Pressable>
          {showMinor ? (
            <View style={styles.list}>
              {rest.map((c, i) => (
                <Member key={i} c={c} />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
      {cast.joint.length > 0 ? (
        <Muted>
          {t("castJoint", {
            list: cast.joint.map((j) => j.names.join("+") + " (" + fmt(j.lines) + ")").join(t("listSep")),
          })}
        </Muted>
      ) : null}
    </ScrollView>
  );
}

function Member({ c }: { c: CastMember }) {
  const styles = useStyles();
  const { base } = useTheme();
  const { t, fmt } = useI18n();
  const traits = [c.gender, c.age_band].filter((x) => x && x !== "unknown").map((x) => t("trait." + x));
  return (
    <Row style={styles.member}>
      <Avatar id={c.id ?? c.name} name={c.name} />
      <View style={styles.about}>
        <View style={styles.who}>
          <Text style={[base.h3, styles.name]}>{c.name}</Text>
          <Meta>{t("castLines", { n: fmt(c.lines) })}</Meta>
        </View>
        {c.aliases.length ? <Muted>{c.aliases.join(t("listSep"))}</Muted> : null}
        {traits.length ? <Muted>{traits.join(" · ")}</Muted> : null}
        {c.voice ? <Text style={[base.muted, styles.voice]}>{c.voice}</Text> : null}
      </View>
    </Row>
  );
}

const useStyles = makeStyles(({ color }) => ({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  flex: { flex: 1 },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  fold: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 12 },
  pressed: { opacity: 0.6 },
  member: { flexDirection: "row", alignItems: "flex-start", gap: 14 },
  about: { flex: 1, gap: 3 },
  who: { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: 12 },
  name: { flexGrow: 1, flexShrink: 1 },
  voice: { color: color.text },
}));
