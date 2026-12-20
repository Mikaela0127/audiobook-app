// The library: the queue, "Upload TXT", and the books. The list kept on the phone shows
// at once and stays when the laptop cannot be reached; when it can, every book's text,
// cast and position are brought up to date in the background.
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import { useEffect, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, View } from "react-native";

import { api, HttpError, rawFetch } from "../api";
import { localBooks, onLocalChange } from "../downloads";
import { bytes } from "../format";
import { useI18n } from "../i18n";
import { errorText, isNetwork, useNav } from "../nav";
import { space } from "../theme";
import type { BookSummary, Queue } from "../types";
import { Body, Button, Loading, Muted, Row, Title, Warn } from "../ui";
import { localLibrary, saveLibrary, syncBooks } from "../store";
import { useRemote } from "../useRemote";
import { QueueBar } from "./QueueBar";

type Data = { books: BookSummary[]; queue: Queue | null }; // queue null: the phone's copy

/** The list kept on the phone; before 0.2 only downloaded books left a trace. */
async function cachedBooks(): Promise<Data | null> {
  const books =
    (await localLibrary()) ??
    (await localBooks()).map(({ book }) => ({
      id: book.id,
      title: book.title,
      chapter_count: book.chapters.length,
      stage: "uploaded",
    }));
  return books.length > 0 ? { books, queue: null } : null;
}

export function LibraryScreen() {
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const remote = useRemote<Data>(
    async () => {
      const [{ books }, queue] = await Promise.all([
        api<{ books: BookSummary[] }>("/api/books"),
        api<Queue>("/api/queue"),
      ]);
      return { books, queue };
    },
    [],
    {
      onUnauthorised: nav.unpaired,
      cache: { read: cachedBooks, write: ({ books }) => saveLibrary(books) },
    },
  );
  const [upload, setUpload] = useState("");
  const [uploading, setUploading] = useState(false);
  const [local, setLocal] = useState<Map<string, { chapters: number; bytes: number }>>(new Map());
  const offline = isNetwork(remote.error);
  const fresh = remote.data && !remote.cached ? remote.data.books : null;

  useEffect(() => {
    if (fresh) syncBooks(fresh);
  }, [fresh]);

  useEffect(() => {
    const refresh = () =>
      localBooks().then(
        (list) => setLocal(new Map(list.map((l) => [l.book.id, l]))),
        () => setLocal(new Map()),
      );
    refresh();
    return onLocalChange(refresh);
  }, []);

  async function pickAndUpload() {
    setUpload("");
    const picked = await DocumentPicker.getDocumentAsync({
      type: ["text/plain", "application/octet-stream"],
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (picked.canceled || !picked.assets?.[0]) return;
    const asset = picked.assets[0];
    const file = new File(asset.uri);
    const title = asset.name.replace(/\.txt$/i, "");
    setUploading(true);
    setUpload(t("uploading"));
    try {
      const res = await rawFetch("/api/books", {
        read: "json",
        method: "POST",
        body: new Uint8Array(await file.arrayBuffer()),
        headers: { "X-Book-Title": encodeURIComponent(title), "Content-Type": "text/plain" },
      });
      const data = res.data;
      if (res.status === 401) return nav.unpaired();
      if (res.status < 200 || res.status >= 300) throw new HttpError(res.status, data?.error ?? null);
      setUpload("");
      await remote.reload();
      if (data?.id) nav.push({ name: "book", id: data.id });
    } catch (err) {
      setUpload(err instanceof HttpError ? errorText(lang, err) : t("err.network"));
    } finally {
      setUploading(false);
      if (file.exists) file.delete();
    }
  }

  if (remote.loading && !remote.data) return <Loading />;

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
    >
      <Title meta={t("appTitle")}>{t("tabBooks")}</Title>
      {offline ? (
        <>
          <Warn>{t("offline")}</Warn>
          <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        </>
      ) : remote.error ? (
        <>
          <Warn>{errorText(lang, remote.error)}</Warn>
          <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        </>
      ) : remote.cached ? (
        <Muted>{t("updating")}</Muted>
      ) : null}
      {remote.data?.queue ? (
        <>
          <QueueBar queue={remote.data.queue} onChange={remote.reload} />
          <Button
            kind="primary"
            label={uploading ? t("uploading") : t("upload")}
            onPress={pickAndUpload}
            disabled={uploading}
            style={styles.left}
          />
          {upload ? <Muted>{upload}</Muted> : null}
        </>
      ) : null}
      {remote.data ? (
        <>
          {remote.data.books.length === 0 ? <Muted>{t("noBooks")}</Muted> : null}
          <View>
            {remote.data.books.map((book) => {
              const here = local.get(book.id);
              return (
                <Row key={book.id} onPress={() => nav.push({ name: "book", id: book.id })}>
                  <Body>{book.title}</Body>
                  <Muted>
                    {t("chapterCount", { n: fmt(book.chapter_count) })} · {t("stage." + book.stage)}
                    {here && here.chapters > 0
                      ? ` · ${t("downloadedMark")} ${fmt(here.chapters)} (${bytes(here.bytes, lang)})`
                      : ""}
                  </Muted>
                </Row>
              );
            })}
          </View>
        </>
      ) : offline ? (
        <Muted>{t("noDownloads")}</Muted>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
});
