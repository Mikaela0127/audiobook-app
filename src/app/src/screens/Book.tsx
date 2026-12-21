// A book on the shelf: continue listening, the way into the reader, downloads to the
// phone, the way into Studio (making the audiobook), and the chapters. A chapter with
// audio plays when tapped.
// The copy kept on the phone shows at once; without the laptop the chapters on the phone
// still play.
import { useEffect, useRef, useState } from "react";
import { Alert, RefreshControl, ScrollView, StyleSheet, View } from "react-native";

import { api } from "../api";
import {
  autoDownload,
  cancelDownload,
  changed,
  download,
  localBook,
  localFullBook,
  localIndexes,
  missing,
  onLocalChange,
  removeAudio,
  saveBook,
  useDownloads,
  type BookSnapshot,
} from "../downloads";
import { driveIndexes } from "../drive";
import { useDriveAuth } from "../driveAuth";
import { clock, playable } from "../format";
import { useI18n } from "../i18n";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { listen } from "../player";
import { getPosition, usePosition } from "../positions";
import { renderNext } from "../renderorder";
import { localTextVersion, syncBookData } from "../store";
import { bookStage } from "../studio";
import { color, space } from "../theme";
import type { Book, Chapter } from "../types";
import { Body, Button, Card, CardHead, Link, Loading, Muted, Progress, Row, Title, Warn } from "../ui";
import { useRemote } from "../useRemote";
import { askFreeUp } from "./DriveCard";
import { useStageText } from "./Studio";

type Data = { book: Book };

const active = (state: string) => state === "queued" || state === "running";

export function useChapterName() {
  const { t } = useI18n();
  return (c: Pick<Chapter, "kind" | "title">) =>
    c.kind === "preamble" ? t("preamble") : c.kind === "whole" ? t("wholeBook") : c.title;
}

export function BookScreen({ id }: { id: string }) {
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const stageText = useStageText();
  const remote = useRemote<Data>(
    async () => ({ book: await api<Book>(`/api/books/${id}`) }),
    [id],
    {
      onUnauthorised: nav.unpaired,
      poll: ({ book }) => active(book.attribution.state) || active(book.render.job.state),
      cache: {
        read: async () => {
          const book = await localFullBook(id);
          return book ? { book } : null;
        },
        write: ({ book }) => saveBook(book), // also while a render is polled: new chapters
      },
    },
  );
  const position = usePosition(id);
  const heard = usePosition(id, "listening");
  const [hasText, setHasText] = useState(false);
  const synced = useRef(false);
  const fresh = remote.data && !remote.cached ? remote.data.book : null;
  useEffect(() => {
    localTextVersion(id).then((v) => setHasText(Boolean(v)), () => {});
  }, [id]);
  // Once per visit, with the laptop's answer in hand: keep the book, its text, cast and
  // position on the phone, then fetch the chapters ahead of where the user is.
  useEffect(() => {
    if (!fresh || synced.current) return;
    synced.current = true;
    (async () => {
      await syncBookData(fresh);
      setHasText(true);
      const pos = await getPosition(id);
      if (pos) await autoDownload(fresh, pos.chapter);
    })().catch(() => {
      synced.current = false; // the laptop went away: try again with its next answer
    });
  }, [id, fresh]);
  const [snapshot, setSnapshot] = useState<BookSnapshot | null>(null);
  const [have, setHave] = useState<Set<number>>(new Set());
  const [freed, setFreed] = useState<Set<number>>(new Set()); // on Drive only: plays from there
  const account = useDriveAuth().email;
  const [playError, setPlayError] = useState("");
  const [nextError, setNextError] = useState("");
  const chapterName = useChapterName();
  useEffect(() => {
    const refresh = () => {
      setHave(localIndexes(id));
      try {
        setFreed(driveIndexes(id));
      } catch {
        setFreed(new Set());
      }
      localBook(id).then(setSnapshot, () => setSnapshot(null));
    };
    refresh();
    return onLocalChange(refresh);
  }, [id, account]);

  const offline = isNetwork(remote.error);
  const stored: BookSnapshot | null = remote.data?.book ?? snapshot;
  if (remote.loading && !remote.data) return <Loading />;
  // Listening goes on where the voice was last: the listening place.
  const resume = (book: BookSnapshot, usable: (c: Chapter) => boolean) => {
    const c = heard ? book.chapters.find((x) => x.index === heard.chapter) : null;
    return c && usable(c) ? (
      <Button
        kind="primary"
        label={t("continueAt", { name: chapterName(c), time: clock(heard?.seconds ?? 0) })}
        onPress={() => play(book, c)}
        style={styles.left}
      />
    ) : null;
  };
  // Every chapter can be read, rendered or not: the reader opens at the book's position.
  const read = (book: BookSnapshot) => {
    const c = position ? book.chapters.find((x) => x.index === position.chapter) : null;
    return (
      <Button
        label={c ? t("readContinue", { name: chapterName(c) }) : t("readOpen")}
        onPress={() => nav.push({ name: "reader", id })}
        style={styles.left}
      />
    );
  };

  // Listening happens in the reader: it opens there, following the voice.
  async function play(book: BookSnapshot, c: Chapter) {
    setPlayError("");
    try {
      await listen(book, c.index);
      nav.push({ name: "reader", id });
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setPlayError(errorText(lang, err));
    }
  }

  if (offline) {
    if (!stored) return <ErrorBox error={remote.error} reload={remote.reload} />;
    return (
      <ScrollView
        contentContainerStyle={styles.page}
        refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
      >
        <Link label={t("back")} onPress={nav.pop} />
        <Title meta={t("chapterCount", { n: fmt(stored.chapters.length) })}>{stored.title}</Title>
        <Warn>{t("offlineBook")}</Warn>
        <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        {account && have.size > 0 ? <Link label={t("driveFree")} onPress={() => askFreeUp(lang, [id])} /> : null}
        {resume(stored, (c) => have.has(c.index) || freed.has(c.index))}
        {hasText ? read(stored) : null}
        {hasText ? <Muted>{t("textOnPhone")}</Muted> : null}
        {remote.data && remote.data.book.attribution.chapters_done > 0 ? (
          <Link label={t("castLink")} onPress={() => nav.push({ name: "cast", id })} />
        ) : null}
        {playError ? <Warn>{playError}</Warn> : null}
        <View style={styles.list}>
          {stored.chapters.map((c) =>
            have.has(c.index) || freed.has(c.index) ? (
              <Row key={c.index} onPress={() => play(stored, c)} style={styles.chapter}>
                <Body style={styles.flex}>{chapterName(c)}</Body>
                <Muted style={styles.listen}>
                  {have.has(c.index) ? "↓" : "☁"} ▶ {clock(c.audio_seconds ?? 0)}
                </Muted>
              </Row>
            ) : (
              <Row key={c.index} style={styles.chapter}>
                <Body style={[styles.flex, { color: color.muted }]}>{chapterName(c)}</Body>
                <Muted>{t("charCount", { n: fmt(c.chars) })}</Muted>
              </Row>
            ),
          )}
        </View>
      </ScrollView>
    );
  }
  if (!remote.data) return <ErrorBox error={remote.error} reload={remote.reload} />;
  const { book } = remote.data;
  const stage = bookStage(book);

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
    >
      <Link label={t("back")} onPress={nav.pop} />
      <Title meta={t("chapterCount", { n: fmt(book.chapter_count) })}>{book.title}</Title>
      {remote.cached ? <Muted>{t("updating")}</Muted> : null}
      {remote.error ? <Warn>{errorText(lang, remote.error)}</Warn> : null}
      {resume(book, playable)}
      {read(book)}
      <Link
        label={stage.key === "idle" ? t("makeAudiobook") : t("studioLink", { stage: stageText(stage) })}
        onPress={() => nav.openStudio(id)}
      />
      <Downloads book={book} have={have} hasText={hasText} />
      {book.split === "none" ? <Muted>{t("noHeadings")}</Muted> : null}
      {playError ? <Warn>{playError}</Warn> : null}
      {nextError ? <Warn>{nextError}</Warn> : null}
      <View style={styles.list}>
        {book.chapters.map((c) => (
          <Row key={c.index} onPress={playable(c) ? () => play(book, c) : undefined} style={styles.chapter}>
            <Body style={[styles.flex, !c.attributed && { color: color.muted }]}>{chapterName(c)}</Body>
            {playable(c) ? (
              <Muted style={styles.listen}>
                {have.has(c.index) ? "↓ " : freed.has(c.index) ? "☁ " : ""}▶ {clock(c.audio_seconds ?? 0)}
              </Muted>
            ) : (
              <Muted>{t("charCount", { n: fmt(c.chars) })}</Muted>
            )}
            {remote.cached ? null : (
              <RenderNextCell book={book} chapter={c} reload={remote.reload} onError={setNextError} />
            )}
          </Row>
        ))}
      </View>
    </ScrollView>
  );
}

/**
 * "Render this next" on a chapter row (decision 6), or where the chapter's render stands.
 * Only with the laptop's own answer in hand: the phone's copy may be old. The page is
 * loaded again afterwards, so the row shows the new order.
 */
export function RenderNextCell({
  book,
  chapter,
  reload,
  onError,
}: {
  book: Book;
  chapter: Chapter;
  reload: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const next = renderNext(book.render, chapter);
  if (!next) return null;
  const label = {
    rendering: t("renderNextRunning"),
    next: t("renderNextUp"),
    queued: t("renderNextQueued"),
    none: "",
  }[next.state];
  async function press() {
    onError("");
    try {
      await api(`/api/books/${book.id}/chapters/${chapter.index}/render-next`, { method: "POST" });
      await reload();
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else onError(errorText(lang, err));
    }
  }
  return (
    <>
      {label ? <Muted style={styles.listen}>{label}</Muted> : null}
      {next.offer ? <Button label={t("renderNext")} onPress={press} /> : null}
    </>
  );
}

export function ErrorBox({ error, reload }: { error: unknown; reload: () => Promise<void> }) {
  const { t, lang } = useI18n();
  const nav = useNav();
  return (
    <View style={styles.page}>
      <Link label={t("back")} onPress={nav.pop} />
      <Warn>{errorText(lang, error)}</Warn>
      <Button label={t("retry")} onPress={reload} style={styles.left} />
    </View>
  );
}

function Downloads({ book, have, hasText }: { book: Book; have: Set<number>; hasText: boolean }) {
  const { t, fmt, lang } = useI18n();
  const signedIn = Boolean(useDriveAuth().email);
  const progress = useDownloads();
  const [stale, setStale] = useState<Chapter[]>([]);
  const mine = progress?.bookId === book.id ? progress : null;
  useEffect(() => {
    changed(book).then(setStale, () => setStale([]));
  }, [book, have]);
  const todo = missing(book);
  const rendered = book.chapters.filter(playable).length;
  if (rendered === 0 && !hasText) return null;
  return (
    <Card>
      <CardHead title={t("downloadsTitle")} />
      {hasText ? <Muted>{t("textOnPhone")}</Muted> : null}
      {mine?.running ? (
        <>
          <Body>{t("downloading", { done: fmt(mine.done), total: fmt(mine.total) })}</Body>
          <Progress value={mine.done} max={mine.total} />
          <Button label={t("cancel")} onPress={cancelDownload} style={styles.left} />
        </>
      ) : (
        <>
          {mine?.error ? <Warn>{t("downloadFailed", { error: mine.error })}</Warn> : null}
          {rendered > 0 && todo.length === 0 && stale.length === 0 ? <Muted>{t("downloadDone")}</Muted> : null}
          {todo.length > 0 ? (
            <Button
              kind="primary"
              label={t("downloadAll", { n: fmt(todo.length) })}
              onPress={() => download(book, todo)}
              disabled={Boolean(progress?.running)}
              style={styles.left}
            />
          ) : null}
          {stale.length > 0 ? (
            <Button
              label={t("downloadUpdate", { n: fmt(stale.length) })}
              onPress={() => download(book, stale)}
              disabled={Boolean(progress?.running)}
              style={styles.left}
            />
          ) : null}
          {have.size > 0 && signedIn ? (
            <Link label={t("driveFree")} onPress={() => askFreeUp(lang, [book.id])} />
          ) : null}
          {have.size > 0 ? (
            <Link
              label={t("removeDownloads")}
              onPress={() =>
                Alert.alert(t("removeDownloads"), t("removeConfirm", { title: book.title }), [
                  { text: t("cancel"), style: "cancel" },
                  { text: t("remove"), style: "destructive", onPress: () => removeAudio(book.id) },
                ])
              }
            />
          ) : null}
        </>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  chapter: { flexDirection: "row", alignItems: "center", gap: 12 },
  flex: { flex: 1 },
  listen: { color: color.lavenderInk },
});
