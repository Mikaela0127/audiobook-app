// A book: cast detection, narration (render chapter 1, approve, render the rest),
// downloads to the phone, and the chapters. A chapter with audio plays when tapped.
import { useEffect, useState } from "react";
import { Alert, RefreshControl, ScrollView, StyleSheet, View } from "react-native";

import { api } from "../api";
import {
  cancelDownload,
  changed,
  download,
  localBook,
  localIndexes,
  missing,
  onLocalChange,
  removeBook,
  useDownloads,
  type BookSnapshot,
} from "../downloads";
import { clock, playable } from "../format";
import { hasKey, useI18n } from "../i18n";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { openChapter } from "../player";
import { base, color, space } from "../theme";
import type { Book, Chapter, Queue } from "../types";
import { Body, Button, Card, CardHead, Link, Loading, Muted, Progress, Row, Title, Warn } from "../ui";
import { useRemote } from "../useRemote";
import { QueueBar } from "./QueueBar";

type Data = { book: Book; queue: Queue };

const active = (state: string) => state === "queued" || state === "running";

export function useChapterName() {
  const { t } = useI18n();
  return (c: Pick<Chapter, "kind" | "title">) =>
    c.kind === "preamble" ? t("preamble") : c.kind === "whole" ? t("wholeBook") : c.title;
}

export function BookScreen({ id }: { id: string }) {
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const remote = useRemote<Data>(
    async () => {
      const [book, queue] = await Promise.all([api<Book>(`/api/books/${id}`), api<Queue>("/api/queue")]);
      return { book, queue };
    },
    [id],
    {
      onUnauthorised: nav.unpaired,
      poll: ({ book }) => active(book.attribution.state) || active(book.render.job.state),
    },
  );
  const [snapshot, setSnapshot] = useState<BookSnapshot | null>(null);
  const [have, setHave] = useState<Set<number>>(new Set());
  const [playError, setPlayError] = useState("");
  const chapterName = useChapterName();

  useEffect(() => {
    const refresh = () => {
      setHave(localIndexes(id));
      localBook(id).then(setSnapshot, () => setSnapshot(null));
    };
    refresh();
    return onLocalChange(refresh);
  }, [id]);

  const offline = isNetwork(remote.error) && !remote.data;
  if (remote.loading && !remote.data) return <Loading />;

  async function play(book: { id: string; title: string; chapters: Chapter[] }, c: Chapter) {
    setPlayError("");
    try {
      await openChapter(book, c.index, { autoplay: true });
      nav.setTab("playing");
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setPlayError(errorText(lang, err));
    }
  }

  if (offline) {
    if (!snapshot) return <ErrorBox error={remote.error} reload={remote.reload} />;
    return (
      <ScrollView contentContainerStyle={styles.page}>
        <Link label={t("back")} onPress={nav.pop} />
        <Title>{snapshot.title}</Title>
        <Warn>{t("offlineBook")}</Warn>
        <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        {playError ? <Warn>{playError}</Warn> : null}
        <View>
          {snapshot.chapters
            .filter((c) => have.has(c.index))
            .map((c) => (
              <Row key={c.index} onPress={() => play(snapshot, c)} style={styles.chapter}>
                <Body style={styles.flex}>{chapterName(c)}</Body>
                <Muted>▶ {clock(c.audio_seconds ?? 0)}</Muted>
              </Row>
            ))}
        </View>
      </ScrollView>
    );
  }
  if (!remote.data) return <ErrorBox error={remote.error} reload={remote.reload} />;
  const { book, queue } = remote.data;

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
    >
      <Link label={t("back")} onPress={nav.pop} />
      <Title meta={`${t("stage." + book.stage)} · ${t("chapterCount", { n: fmt(book.chapter_count) })}`}>
        {book.title}
      </Title>
      <Muted>
        {t("characters")}: {fmt(book.chars)}
      </Muted>
      <QueueBar queue={queue} onChange={remote.reload} />
      {remote.error ? <Warn>{errorText(lang, remote.error)}</Warn> : null}
      <Attribution book={book} reload={remote.reload} />
      <Narration book={book} queue={queue} reload={remote.reload} play={play} />
      <Downloads book={book} have={have} />
      {book.split === "none" ? <Muted>{t("noHeadings")}</Muted> : null}
      {playError ? <Warn>{playError}</Warn> : null}
      <View style={styles.list}>
        {book.chapters.map((c) => (
          <Row key={c.index} onPress={playable(c) ? () => play(book, c) : undefined} style={styles.chapter}>
            <Body style={[styles.flex, !c.attributed && { color: color.muted }]}>{chapterName(c)}</Body>
            {playable(c) ? (
              <Muted style={styles.listen}>
                {have.has(c.index) ? "↓ " : ""}▶ {clock(c.audio_seconds ?? 0)}
              </Muted>
            ) : (
              <Muted>{t("charCount", { n: fmt(c.chars) })}</Muted>
            )}
          </Row>
        ))}
      </View>
    </ScrollView>
  );
}

function ErrorBox({ error, reload }: { error: unknown; reload: () => Promise<void> }) {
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

function usePost() {
  const { lang } = useI18n();
  const nav = useNav();
  const [error, setError] = useState("");
  async function post(path: string, body: unknown, reload: () => Promise<void>) {
    setError("");
    try {
      await api(path, { method: "POST", body });
      await reload();
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    }
  }
  return { post, error };
}

const usd = (x: number) => Number(x).toFixed(x >= 1 ? 2 : 3);

function Attribution({ book, reload }: { book: Book; reload: () => Promise<void> }) {
  const { t, fmt } = useI18n();
  const nav = useNav();
  const { post, error } = usePost();
  const a = book.attribution;
  const total = book.chapter_count;
  const running = active(a.state);
  const aerr = (code: string | null) => (code && hasKey("aerr." + code) ? t("aerr." + code) : t("aerr.internal"));
  const complete = a.chapters_done >= total;
  const label = running
    ? t("attribStop")
    : a.chapters_done > 0 || a.failed.length > 0
      ? t("attribContinue")
      : t("attribStart");
  return (
    <Card>
      <CardHead
        title={t("attribTitle")}
        action={
          running || !complete ? (
            <Button
              label={label}
              kind={running ? "plain" : "primary"}
              onPress={() => post(`/api/books/${book.id}/attribution`, { action: running ? "stop" : "start" }, reload)}
            />
          ) : null
        }
      />
      <Body style={a.state === "failed" ? base.warn : undefined}>
        {a.state === "failed"
          ? t("attrib.failed", { error: aerr(a.error) })
          : t("attrib." + a.state, { done: fmt(a.chapters_done), total: fmt(total) })}
      </Body>
      {a.state !== "none" || a.chapters_done > 0 ? <Progress value={a.chapters_done} max={total} /> : null}
      {!running && a.failed.length > 0 ? (
        <Warn>
          {t("attribFailedChapters", {
            n: fmt(a.failed.length),
            codes: [...new Set(a.failed.map((f) => aerr(f.code)))].join(t("listSep")),
          })}
        </Warn>
      ) : null}
      <Muted>
        {a.cost_usd_peak > 0
          ? t("attribCost", { usd: usd(a.cost_usd_peak) })
          : t("attribEstimate", { usd: usd(a.estimate_usd_peak) })}
      </Muted>
      {error ? <Warn>{error}</Warn> : null}
      {a.chapters_done > 0 ? (
        <View style={styles.links}>
          <Link label={t("castLink")} onPress={() => nav.push({ name: "cast", id: book.id })} />
          <Link label={t("voicesLink")} onPress={() => nav.push({ name: "voices", id: book.id })} />
        </View>
      ) : null}
    </Card>
  );
}

function Narration({
  book,
  queue,
  reload,
  play,
}: {
  book: Book;
  queue: Queue;
  reload: () => Promise<void>;
  play: (book: Book, c: Chapter) => Promise<void>;
}) {
  const { t, fmt } = useI18n();
  const { post, error } = usePost();
  if (book.attribution.chapters_done === 0) return null;
  const r = book.render;
  const job = r.job;
  const running = active(job.state);
  const first = book.chapters.find((c) => c.index === r.first);
  const has = (c: Chapter) => c.audio_seconds !== null && c.audio_seconds !== undefined;
  const firstReady = Boolean(first && has(first));
  const ready = book.chapters.filter(has).length;
  const verr = (code: string | null) => (code && hasKey("verr." + code) ? t("verr." + code) : t("verr.tts_error"));
  let state: string;
  if (job.state === "failed") state = t("render.failed", { error: verr(job.error) });
  else if (job.state === "queued" && queue.paused) state = t("voices.paused");
  else if (job.state === "running" && job.total)
    state = t("render.running", { done: fmt(job.done || 0), total: fmt(job.total) });
  else if (running) state = t("render.queued");
  else if (r.approved) state = t("renderBook", { done: fmt(ready), total: fmt(book.chapters.length) });
  else state = firstReady ? t("render.first") : t("render.none");
  // Missing: not rendered yet, or rendered before a voice was picked anew.
  const behind = (c: Chapter) => c.attributed && (!has(c) || c.audio_stale);
  const missingAny = r.approved ? book.chapters.some(behind) : !firstReady || Boolean(first?.audio_stale);
  const toggleLabel = running
    ? t("voicesStop")
    : r.approved
      ? t("voicesContinue")
      : firstReady
        ? t("renderAgain")
        : t("renderStart");
  const path = `/api/books/${book.id}/render`;
  return (
    <Card>
      <CardHead
        title={t("renderTitle")}
        action={
          running || missingAny ? (
            <Button
              label={toggleLabel}
              kind={running ? "plain" : "primary"}
              onPress={() => post(path, { action: running ? "stop" : r.approved ? "approve" : "start" }, reload)}
            />
          ) : null
        }
      />
      <Body style={job.state === "failed" ? base.warn : undefined}>{state}</Body>
      {job.state === "running" && job.total ? <Progress value={job.done || 0} max={job.total} /> : null}
      <Muted>{r.approved ? t("renderHelpAhead") : t("renderHelp")}</Muted>
      {firstReady && first && playable(first) ? (
        <Link label={t("renderListen")} onPress={() => play(book, first)} />
      ) : null}
      {firstReady && !r.approved ? (
        <Button
          kind="primary"
          label={t("renderApprove")}
          onPress={() => post(path, { action: "approve" }, reload)}
          style={styles.left}
        />
      ) : null}
      {error ? <Warn>{error}</Warn> : null}
    </Card>
  );
}

function Downloads({ book, have }: { book: Book; have: Set<number> }) {
  const { t, fmt } = useI18n();
  const progress = useDownloads();
  const [stale, setStale] = useState<Chapter[]>([]);
  const mine = progress?.bookId === book.id ? progress : null;
  useEffect(() => {
    changed(book).then(setStale, () => setStale([]));
  }, [book, have]);
  const todo = missing(book);
  const rendered = book.chapters.filter(playable).length;
  if (rendered === 0) return null;
  return (
    <Card>
      <CardHead title={t("downloadsTitle")} />
      {mine?.running ? (
        <>
          <Body>{t("downloading", { done: fmt(mine.done), total: fmt(mine.total) })}</Body>
          <Progress value={mine.done} max={mine.total} />
          <Button label={t("cancel")} onPress={cancelDownload} style={styles.left} />
        </>
      ) : (
        <>
          {mine?.error ? <Warn>{t("downloadFailed", { error: mine.error })}</Warn> : null}
          {todo.length === 0 && stale.length === 0 ? <Muted>{t("downloadDone")}</Muted> : null}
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
          {have.size > 0 ? (
            <Link
              label={t("removeDownloads")}
              onPress={() =>
                Alert.alert(t("removeDownloads"), t("removeConfirm", { title: book.title }), [
                  { text: t("cancel"), style: "cancel" },
                  { text: t("remove"), style: "destructive", onPress: () => removeBook(book.id) },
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
  links: { flexDirection: "row", flexWrap: "wrap", gap: 18, marginTop: 4 },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  chapter: { flexDirection: "row", alignItems: "center", gap: 12 },
  flex: { flex: 1 },
  listen: { color: color.lavenderInk },
});
