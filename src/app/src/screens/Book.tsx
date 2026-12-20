// A book: cast detection, narration (render chapter 1, approve, render the rest),
// downloads to the phone, the way into the reader, and the chapters. A chapter with audio
// plays when tapped.
// The copy kept on the phone shows at once; without the laptop the chapters on the phone
// still play, and the cards that need the laptop are left out.
import { useEffect, useRef, useState } from "react";
import { Alert, RefreshControl, ScrollView, StyleSheet, TextInput, View } from "react-native";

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
import { clock, playable } from "../format";
import { hasKey, useI18n } from "../i18n";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { openChapter } from "../player";
import { getPosition, usePosition } from "../positions";
import { localTextVersion, syncBookData } from "../store";
import { base, color, font, radius, space } from "../theme";
import type { Book, Chapter, Queue } from "../types";
import { Body, Button, Card, CardHead, Link, Loading, Muted, Progress, Row, Segmented, Title, Warn } from "../ui";
import { useRemote } from "../useRemote";
import { QueueBar } from "./QueueBar";

type Data = { book: Book; queue: Queue | null }; // queue null: the phone's copy
const NO_QUEUE: Queue = { paused: false, jobs: { queued: 0, running: 0 } };

// The chapters the user is choosing for cast detection, and whether to wait for
// DeepSeek's off-peak hours. Kept across polls; sent with "start".
type ChapterPick = { id: string; scope: "all" | "pick"; chosen: Set<number>; offpeak: boolean };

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
      cache: {
        read: async () => {
          const book = await localFullBook(id);
          return book ? { book, queue: null } : null;
        },
        write: ({ book }) => saveBook(book), // also while a render is polled: new chapters
      },
    },
  );
  const position = usePosition(id);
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
  const [playError, setPlayError] = useState("");
  const [pick, setPick] = useState<ChapterPick | null>(null);
  const chapterName = useChapterName();
  const loaded = remote.data?.book;
  useEffect(() => {
    if (loaded && (!pick || pick.id !== loaded.id)) {
      const chosen = loaded.attribution.selection;
      setPick({ id: loaded.id, scope: chosen ? "pick" : "all", chosen: new Set(chosen ?? []),
                offpeak: loaded.attribution.offpeak });
    }
  }, [loaded, pick]);

  useEffect(() => {
    const refresh = () => {
      setHave(localIndexes(id));
      localBook(id).then(setSnapshot, () => setSnapshot(null));
    };
    refresh();
    return onLocalChange(refresh);
  }, [id]);

  const offline = isNetwork(remote.error);
  const stored: BookSnapshot | null = remote.data?.book ?? snapshot;
  if (remote.loading && !remote.data) return <Loading />;
  const resume = (book: BookSnapshot, usable: (c: Chapter) => boolean) => {
    const c = position ? book.chapters.find((x) => x.index === position.chapter) : null;
    return c && usable(c) ? (
      <Button
        kind="primary"
        label={t("continueAt", { name: chapterName(c), time: clock(position?.seconds ?? 0) })}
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
        {resume(stored, (c) => have.has(c.index))}
        {hasText ? read(stored) : null}
        {hasText ? <Muted>{t("textOnPhone")}</Muted> : null}
        {remote.data && remote.data.book.attribution.chapters_done > 0 ? (
          <Link label={t("castLink")} onPress={() => nav.push({ name: "cast", id })} />
        ) : null}
        {playError ? <Warn>{playError}</Warn> : null}
        <View style={styles.list}>
          {stored.chapters.map((c) =>
            have.has(c.index) ? (
              <Row key={c.index} onPress={() => play(stored, c)} style={styles.chapter}>
                <Body style={styles.flex}>{chapterName(c)}</Body>
                <Muted style={styles.listen}>↓ ▶ {clock(c.audio_seconds ?? 0)}</Muted>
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
      {queue ? <QueueBar queue={queue} onChange={remote.reload} /> : <Muted>{t("updating")}</Muted>}
      {remote.error ? <Warn>{errorText(lang, remote.error)}</Warn> : null}
      {resume(book, playable)}
      {read(book)}
      {pick ? <Attribution book={book} reload={remote.reload} pick={pick} setPick={setPick} /> : null}
      <Narration book={book} queue={queue ?? NO_QUEUE} reload={remote.reload} play={play} />
      <Downloads book={book} have={have} hasText={hasText} />
      {book.split === "none" ? <Muted>{t("noHeadings")}</Muted> : null}
      {playError ? <Warn>{playError}</Warn> : null}
      <View style={styles.list}>
        {book.chapters.map((c, pos) => {
          const picking = pick?.scope === "pick" && !active(book.attribution.state);
          const toggle = () =>
            setPick((p) => {
              if (!p) return p;
              const chosen = new Set(p.chosen);
              if (chosen.has(c.index)) chosen.delete(c.index);
              else chosen.add(c.index);
              return { ...p, chosen };
            });
          return (
          <Row key={c.index} onPress={picking ? toggle : playable(c) ? () => play(book, c) : undefined}
               style={[styles.chapter, pick?.scope === "pick" && pick.chosen.has(c.index) && styles.chosen]}>
            {pick?.scope === "pick" ? (
              <Muted style={[styles.num, pick.chosen.has(c.index) && styles.chosenNum]}>{String(pos + 1)}</Muted>
            ) : null}
            <Body style={[styles.flex, !c.attributed && { color: color.muted }]}>{chapterName(c)}</Body>
            {playable(c) ? (
              <Muted style={styles.listen}>
                {have.has(c.index) ? "↓ " : ""}▶ {clock(c.audio_seconds ?? 0)}
              </Muted>
            ) : (
              <Muted>{t("charCount", { n: fmt(c.chars) })}</Muted>
            )}
          </Row>
          );
        })}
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

const cny = (x: number) => Number(x).toFixed(x >= 10 ? 1 : 2);

function Attribution({
  book,
  reload,
  pick,
  setPick,
}: {
  book: Book;
  reload: () => Promise<void>;
  pick: ChapterPick;
  setPick: (p: ChapterPick) => void;
}) {
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const { post, error } = usePost();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const a = book.attribution;
  const total = a.chapters_total;
  const running = active(a.state);
  const aerr = (code: string | null) => (code && hasKey("aerr." + code) ? t("aerr." + code) : t("aerr.internal"));
  const hhmm = (iso: string | null) =>
    iso ? new Date(iso).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" }) : "";
  // The estimate covers what the current choice would still analyse.
  const left = book.chapters.filter((c) => !c.attributed && (pick.scope === "all" || pick.chosen.has(c.index)));
  const chars = left.reduce((n, c) => n + c.chars, 0);
  const peak = (chars / 1000) * a.cny_per_1k_chars_peak;
  const money = [
    ...(a.cost_cny > 0 ? [t("attribCost", { cny: cny(a.cost_cny) })] : []),
    ...(chars > 0 ? [t("attribEstimate", { peak: cny(peak), offpeak: cny(peak / 2) })] : []),
  ].join(t("listSep"));
  const nothingChosen = pick.scope === "pick" && pick.chosen.size === 0;
  const complete = left.length === 0 && !nothingChosen;
  const start = (p: ChapterPick) =>
    post(
      `/api/books/${book.id}/attribution`,
      { action: "start", chapters: p.scope === "pick" ? [...p.chosen].sort((x, y) => x - y) : null, offpeak: p.offpeak },
      reload,
    );
  const applyRange = () => {
    const n = book.chapters.length;
    const lo = Math.max(1, Math.min(n, Number(from) || 1));
    const hi = Math.max(lo, Math.min(n, Number(to) || n));
    const chosen = new Set(pick.chosen);
    for (let pos = lo - 1; pos < hi; pos++) chosen.add(book.chapters[pos].index);
    setPick({ ...pick, chosen });
  };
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
              disabled={!running && nothingChosen}
              onPress={() =>
                running ? post(`/api/books/${book.id}/attribution`, { action: "stop" }, reload) : start(pick)
              }
            />
          ) : null
        }
      />
      <Body style={a.state === "failed" ? base.warn : undefined}>
        {a.state === "failed"
          ? t("attrib.failed", { error: aerr(a.error) })
          : a.state === "running" && a.waiting_offpeak
            ? t("attribWaiting", { time: hhmm(a.peak_ends) })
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
      {money ? <Muted>{money}</Muted> : null}
      <Row
        onPress={() => {
          const next = { ...pick, offpeak: !pick.offpeak };
          setPick(next);
          if (running) start(next); // a running job reads it before each request
        }}
        style={styles.check}
      >
        <Body>{(pick.offpeak ? "☑ " : "☐ ") + t("attribOffpeak")}</Body>
      </Row>
      <Muted>{a.peak_now ? t("peakNow", { time: hhmm(a.peak_ends) }) : t("offpeakNow")}</Muted>
      {!running ? (
        <>
          <Muted>{t("attribScope")}</Muted>
          <Segmented
            items={[
              { key: "all", label: t("attribScopeAll") },
              { key: "pick", label: t("attribScopePick") },
            ]}
            value={pick.scope}
            onChange={(scope) => setPick({ ...pick, scope })}
          />
        </>
      ) : null}
      {pick.scope === "pick" && !running ? (
        <View style={styles.range}>
          <Body>{t("rangeFrom")}</Body>
          <TextInput value={from} onChangeText={setFrom} keyboardType="number-pad" maxLength={6} style={styles.rangeInput} />
          <Body>{t("rangeTo")}</Body>
          <TextInput value={to} onChangeText={setTo} keyboardType="number-pad" maxLength={6} style={styles.rangeInput} />
          <Body>{t("rangeUnit")}</Body>
          <Button label={t("rangeApply")} onPress={applyRange} />
          <Button label={t("rangeClear")} onPress={() => setPick({ ...pick, chosen: new Set() })} />
        </View>
      ) : null}
      {pick.scope === "pick" ? <Muted>{t("attribPicked", { n: fmt(pick.chosen.size) })}</Muted> : null}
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
  const chapterName = useChapterName();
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
  else state = firstReady ? t("render.first", { name: chapterName(first!) }) : t("render.none");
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
      <Muted>{r.approved ? t("renderHelpAhead") : t("renderHelp", { name: first ? chapterName(first) : "" })}</Muted>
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

function Downloads({ book, have, hasText }: { book: Book; have: Set<number>; hasText: boolean }) {
  const { t, fmt } = useI18n();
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
  links: { flexDirection: "row", flexWrap: "wrap", gap: 18, marginTop: 4 },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  chapter: { flexDirection: "row", alignItems: "center", gap: 12 },
  num: { fontVariant: ["tabular-nums"], minWidth: 28 },
  // A chosen chapter: the whole row tinted, with a bar on the left.
  chosen: { backgroundColor: color.lavender, borderLeftWidth: 4, borderLeftColor: color.lavenderInk },
  chosenNum: { color: color.lavenderInk, fontWeight: "600" },
  check: { paddingVertical: 6 },
  range: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  rangeInput: {
    ...base.body,
    fontFamily: font.mono,
    minWidth: 64,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: radius.inner,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
  },
  flex: { flex: 1 },
  listen: { color: color.lavenderInk },
});
