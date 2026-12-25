// Me > Trash: the books deleted on the laptop, with their size, Restore and Empty. The
// trash lives on the laptop only, so without it the card says so and offers nothing.
import { useState } from "react";
import { Alert, Text, View } from "react-native";

import { Cover } from "../cover";
import { bytes } from "../format";
import { useI18n } from "../i18n";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { emptyTrash, restoreBook, trashList } from "../shelfApi";
import { makeStyles, useTheme } from "../theme";
import type { TrashBook } from "../types";
import { Button, Card, CardHead, Muted, Row, Warn, useLargeText } from "../ui";
import { useRemote } from "../useRemote";

export function TrashCard() {
  const styles = useStyles();
  const large = useLargeText();
  const { base } = useTheme();
  const { t, lang } = useI18n();
  const nav = useNav();
  const remote = useRemote<TrashBook[]>(trashList, [], { onUnauthorised: nav.unpaired });
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const books = remote.data ?? [];
  const live = Boolean(remote.data && !remote.error);
  const total = books.reduce((n, b) => n + b.size, 0);

  async function act(op: () => Promise<unknown>, done: string) {
    setMessage(null);
    setBusy(true);
    try {
      await op();
      setMessage({ text: done, error: false });
    } catch (err) {
      if (isUnauthorised(err)) return nav.unpaired();
      setMessage({ text: errorText(lang, err), error: true });
    } finally {
      setBusy(false);
      await remote.reload();
    }
  }
  const date = (iso: string | null) => {
    const at = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(at) ? new Date(at).toLocaleDateString(lang, { month: "short", day: "numeric" }) : "";
  };

  return (
    <Card>
      <CardHead
        title={t("trashTitle")}
        action={
          live && books.length > 0 ? (
            <Button
              small
              kind="danger"
              label={t("trashEmpty")}
              disabled={busy}
              onPress={() =>
                Alert.alert(t("trashEmpty"), t("trashEmptyConfirm", { n: books.length }), [
                  { text: t("cancel"), style: "cancel" },
                  {
                    text: t("trashEmpty"),
                    style: "destructive",
                    // The books counted in the question, not whatever the trash holds by now.
                    onPress: () => act(() => emptyTrash(books.map((b) => b.id)), t("trashEmptied")),
                  },
                ])
              }
            />
          ) : null
        }
      />
      {remote.error ? (
        <>
          <Muted>{isNetwork(remote.error) ? t("trashOffline") : errorText(lang, remote.error)}</Muted>
          <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        </>
      ) : remote.loading && !remote.data ? (
        <Muted>{t("updating")}</Muted>
      ) : books.length === 0 ? (
        <Muted>{t("trashNone")}</Muted>
      ) : (
        <>
          <Muted>{t("trashHelp", { size: bytes(total, lang) })}</Muted>
          <View>
            {books.map((b, i) => (
              <Row key={b.id} last={i === books.length - 1} style={styles.row}>
                <Cover title={b.title || b.id} width={36} />
                <View style={[styles.flex, large ? styles.under : styles.beside]}>
                  <View style={large ? undefined : styles.flex}>
                    <Text style={base.body}>{b.title || b.id}</Text>
                    <Muted>{[bytes(b.size, lang), t("trashDeletedOn", { date: date(b.deleted) })].join(" · ")}</Muted>
                  </View>
                  {busy ? null : <Button small label={t("trashRestore")} spoken={`${t("trashRestore")}: ${b.title || b.id}`} onPress={() => act(() => restoreBook(b.id), t("trashRestored", { title: b.title }))} />}
                </View>
              </Row>
            ))}
          </View>
        </>
      )}
      {message ? message.error ? <Warn>{message.text}</Warn> : <Muted>{message.text}</Muted> : null}
    </Card>
  );
}

const useStyles = makeStyles(() => ({
  left: { alignSelf: "flex-start" },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  flex: { flex: 1, gap: 2 },
  beside: { flexDirection: "row", alignItems: "center", gap: 12 },
  under: { alignItems: "flex-start", gap: 8 }, // large text
}));
