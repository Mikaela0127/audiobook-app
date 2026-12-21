// Me > Trash: the books deleted on the laptop, with their size, Restore and Empty. The
// trash lives on the laptop only, so without it the card says so and offers nothing.
import { useState } from "react";
import { Alert, StyleSheet, View } from "react-native";

import { bytes } from "../format";
import { useI18n } from "../i18n";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { emptyTrash, restoreBook, trashList } from "../shelfApi";
import type { TrashBook } from "../types";
import { Body, Button, Card, CardHead, Link, Muted, Row, Warn } from "../ui";
import { useRemote } from "../useRemote";

export function TrashCard() {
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
            <Link
              label={t("trashEmpty")}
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
      ) : remote.loading && !remote.data ? null : books.length === 0 ? (
        <Muted>{t("trashNone")}</Muted>
      ) : (
        <>
          <Muted>{t("trashHelp", { size: bytes(total, lang) })}</Muted>
          <View>
            {books.map((b) => (
              <Row key={b.id} style={styles.row}>
                <View style={styles.flex}>
                  <Body>{b.title || b.id}</Body>
                  <Muted>{[bytes(b.size, lang), t("trashDeletedOn", { date: date(b.deleted) })].join(" · ")}</Muted>
                </View>
                {busy ? null : <Link label={t("trashRestore")} onPress={() => act(() => restoreBook(b.id), t("trashRestored", { title: b.title }))} />}
              </Row>
            ))}
          </View>
        </>
      )}
      {message ? message.error ? <Warn>{message.text}</Warn> : <Muted>{message.text}</Muted> : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  left: { alignSelf: "flex-start" },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  flex: { flex: 1, gap: 2 },
});
