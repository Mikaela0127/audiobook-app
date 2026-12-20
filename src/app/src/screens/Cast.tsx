// The cast found so far: main characters first, the rest folded away. Shown from the
// phone's copy when the laptop cannot be reached.
import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";

import { api } from "../api";
import { localBook, saveBook } from "../downloads";
import { useI18n } from "../i18n";
import { isNetwork, useNav } from "../nav";
import { base, color, space } from "../theme";
import type { Book, Cast, CastMember } from "../types";
import { Body, Link, Loading, Muted, Row, Title, Warn } from "../ui";
import { localCast, saveCast } from "../store";
import { useRemote } from "../useRemote";
import { errorText } from "../nav";

const MAIN_CAST = 15;

export function CastScreen({ id }: { id: string }) {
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
      <View style={styles.page}>
        <Link label={t("backBook")} onPress={nav.pop} />
        <Warn>{errorText(lang, remote.error)}</Warn>
      </View>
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
      <Link label={t("backBook")} onPress={nav.pop} />
      <Title meta={book.title}>{t("castTitle")}</Title>
      {isNetwork(remote.error) ? <Warn>{t("offline")}</Warn> : null}
      <Muted>
        {t("castSummary", {
          done: fmt(cast.chapters_done),
          total: fmt(book.chapters.length),
          narr: fmt(cast.narrator_quotes),
        })}
      </Muted>
      {cast.characters.length === 0 ? <Muted>{t("castEmpty")}</Muted> : null}
      <View style={styles.list}>
        {main.map((c, i) => (
          <Member key={i} c={c} />
        ))}
      </View>
      {rest.length > 0 ? (
        <>
          <Pressable onPress={() => setShowMinor((v) => !v)} accessibilityRole="button">
            <Text style={[base.body, { color: color.muted }]}>
              {showMinor ? "▾ " : "▸ "}
              {t("castMinor", { n: fmt(rest.length) })}
            </Text>
          </Pressable>
          {showMinor ? (
            <View style={styles.list}>
              {rest.map((c, i) => (
                <Member key={i} c={c} />
              ))}
            </View>
          ) : null}
        </>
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
  const { t, fmt } = useI18n();
  const traits = [c.gender, c.age_band].filter((x) => x && x !== "unknown").map((x) => t("trait." + x));
  return (
    <Row>
      <View style={styles.who}>
        <Body style={styles.name}>{c.name}</Body>
        <Muted>{t("castLines", { n: fmt(c.lines) })}</Muted>
      </View>
      {c.aliases.length ? <Muted>{c.aliases.join(t("listSep"))}</Muted> : null}
      {traits.length ? <Muted>{traits.join(" · ")}</Muted> : null}
      {c.voice ? <Body style={styles.voice}>{c.voice}</Body> : null}
    </Row>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  who: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 12 },
  name: { fontWeight: "600" },
  voice: { color: color.lavenderInk, fontSize: 13 },
});
