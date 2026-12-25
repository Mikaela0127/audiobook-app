// A book on the shelf: its cover, going on listening or reading, who speaks in it, and the
// chapters. A chapter with audio plays when tapped, and can be downloaded by itself. The
// arrow at the top holds the downloads of the whole book, "…" the way into Studio (making
// the audiobook), the cast and the voices.
// The copy kept on the phone shows at once; without the laptop the chapters on the phone
// still play.
import { useEffect, useRef, useState } from "react";
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";

import { api } from "../api";
import { chapterLines, type ChapterLine } from "../chapters";
import { Cover, useCover } from "../cover";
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
  removalCount,
  removeAudio,
  saveBook,
  useDownloads,
  type BookSnapshot,
} from "../downloads";
import { askFreeUp, cloudIndexes, useCloudSignedIn } from "../cloud";
import { clock, playable } from "../format";
import { useI18n } from "../i18n";
import { Icon } from "../icon";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { listen, resume } from "../player";
import { getPosition, syncPosition, usePosition } from "../positions";
import { renderNext } from "../renderorder";
import { localCast, localTextVersion, saveCast, syncBookData } from "../store";
import { bookStage } from "../studio";
import { font, makeStyles, semibold, size, space, useTheme } from "../theme";
import { NARRATOR_ID } from "../tokens";
import type { Book, Cast, Chapter } from "../types";
import {
  ActionSheet,
  Avatar,
  Back,
  Body,
  Button,
  Card,
  IconButton,
  Link,
  Loading,
  Meta,
  Muted,
  PageError,
  Progress,
  Section,
  Warn,
  type SheetAction,
  useLargeText,
} from "../ui";
import { useRemote } from "../useRemote";
import { useStageText } from "./Studio";

type Data = { book: Book };

const AVATARS = 12; // the main speakers shown; the rest are a tap away

const active = (state: string) => state === "queued" || state === "running";

export function useChapterName() {
  const { t } = useI18n();
  return (c: Pick<Chapter, "kind" | "title">) =>
    c.kind === "preamble" ? t("preamble") : c.kind === "whole" ? t("wholeBook") : c.title;
}

/** A label without the arrow that a text link carries ("See the cast ›"). */
const plain = (label: string) => label.replace(/\s*›$/, "");

export function BookScreen({ id }: { id: string }) {
  const styles = useStyles();
  const large = useLargeText();
  const { base, color } = useTheme();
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
  // Whether the laptop's places have been fetched on this visit: before that, "never heard"
  // may only mean that this phone does not know of it yet.
  const [placesKnown, setPlacesKnown] = useState(false);
  useEffect(() => {
    if (!fresh || placesKnown) return;
    let live = true;
    syncPosition(id).then(
      () => live && setPlacesKnown(true),
      () => {}, // with the laptop's next answer
    );
    return () => {
      live = false;
    };
  }, [id, fresh, placesKnown]);
  const [snapshot, setSnapshot] = useState<BookSnapshot | null>(null);
  const [have, setHave] = useState<Set<number>>(new Set());
  const [freed, setFreed] = useState<Set<number>>(new Set()); // in the cloud only: plays from there
  const signedIn = useCloudSignedIn();
  const [playError, setPlayError] = useState("");
  const [nextError, setNextError] = useState("");
  const chapterName = useChapterName();
  useEffect(() => {
    const refresh = () => {
      setHave(localIndexes(id));
      try {
        setFreed(cloudIndexes(id));
      } catch {
        setFreed(new Set());
      }
      localBook(id).then(setSnapshot, () => setSnapshot(null));
    };
    refresh();
    return onLocalChange(refresh);
  }, [id, signedIn]);

  // Who speaks: the phone's copy at once, and the laptop's while it finds more of them.
  const [cast, setCast] = useState<Cast | null>(null);
  const analysed = fresh?.attribution.chapters_done ?? 0;
  useEffect(() => {
    let live = true;
    localCast(id).then((c) => live && setCast((shown) => shown ?? c), () => {}); // the laptop's may be there first
    return () => {
      live = false;
    };
  }, [id]);
  useEffect(() => {
    if (analysed === 0) return;
    let live = true;
    const removals = removalCount(id); // a book deleted meanwhile must not come back
    api<Cast>(`/api/books/${id}/cast`).then(
      (c) => {
        if (live) setCast(c);
        saveCast(id, c, removals).catch(() => {});
      },
      () => {}, // the copy shows
    );
    return () => {
      live = false;
    };
  }, [id, analysed]);
  const cover = useCover(id);
  const downloads = useDownloads();
  const [stale, setStale] = useState<Chapter[]>([]);
  const full = remote.data?.book ?? null;
  useEffect(() => {
    if (!full) return;
    let live = true; // each chapter that arrives asks anew: only the last answer counts
    changed(full).then((c) => live && setStale(c), () => live && setStale([]));
    return () => {
      live = false;
    };
  }, [full, have]);
  const [sheet, setSheet] = useState<"downloads" | "more" | null>(null);

  const offline = isNetwork(remote.error);
  const book: BookSnapshot | null = full ?? snapshot;
  if (remote.loading && !remote.data) return <Loading />;
  if (!book || (!full && !offline)) return <ErrorBox error={remote.error} reload={remote.reload} />;

  // Without the laptop, what is on the phone (or only in the cloud) plays; the rest waits.
  const usable = (c: Chapter) => (offline ? have.has(c.index) || freed.has(c.index) : playable(c));
  const stage = full ? bookStage(full) : null;
  const mine = downloads?.bookId === id ? downloads : null;
  const todo = offline ? [] : missing(book);
  const update = offline ? [] : stale;
  const rendered = book.chapters.filter(playable);
  const chars = full?.chars ?? book.chapters.reduce((n, c) => n + Math.max(0, c.chars), 0);
  const lines = chapterLines(book.chapters, chapterName);
  const digits = Math.max(2, ...lines.map((l) => l.number.length));

  // Listening goes on where the voice was last: the listening place.
  const heardIn = heard ? (book.chapters.find((c) => c.index === heard.chapter) ?? null) : null;
  const goOn = heardIn && usable(heardIn) ? heardIn : null;
  // A book never heard starts where it is read, or at its first chapter with audio. Starting
  // a chapter moves the places to it, so this waits for the laptop's places, and when the
  // chapter of the place cannot play now, the list is the way in.
  const start = heard || !placesKnown ? null : position ? book.chapters.find((c) => c.index === position.chapter) : book.chapters.find(usable);
  const first = goOn ?? (start && usable(start) ? start : null);
  // Every chapter can be read, rendered or not: the reader opens at the book's position.
  const readIn = position ? (book.chapters.find((c) => c.index === position.chapter) ?? null) : null;
  const canRead = !offline || hasText;

  // Listening happens in the reader: it opens there, following the voice.
  async function play(c: Chapter, fromPlace = false) {
    setPlayError("");
    try {
      // From a place: its second, or the first line of the paragraph read.
      if (fromPlace && ((await getPosition(id, "listening")) ?? (await getPosition(id)))) await resume(book!, offline);
      else await listen(book!, c.index);
      nav.push({ name: "reader", id });
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setPlayError(errorText(lang, err));
    }
  }

  const speaking = (cast?.characters ?? []).filter((c) => c.lines > 0);
  const main = speaking.filter((c) => !c.minor).slice(0, AVATARS);
  const others = speaking.length - main.length;
  const openCast = () => nav.push({ name: "cast", id });
  const canChoose = Boolean(full && !remote.cached && !offline && full.attribution.chapters_done > 0);
  const busy = Boolean(downloads?.running); // one download at a time

  const downloadActions = (): SheetAction[] => {
    const out: SheetAction[] = [];
    if (todo.length > 0)
      out.push({ icon: "download", label: t("downloadAll", { n: fmt(todo.length) }), disabled: busy, onPress: () => void download(book, todo) });
    if (update.length > 0)
      out.push({ icon: "refresh", label: t("downloadUpdate", { n: fmt(update.length) }), disabled: busy, onPress: () => void download(book, update) });
    if (have.size > 0 && signedIn)
      out.push({ icon: "cloud", label: t("cloudFree"), disabled: Boolean(mine?.running), onPress: () => askFreeUp(lang, [id]) });
    if (have.size > 0)
      out.push({
        icon: "trash",
        label: t("removeDownloads"),
        danger: true,
        disabled: Boolean(mine?.running),
        onPress: () =>
          Alert.alert(t("removeDownloads"), t("removeConfirm", { title: book.title }), [
            { text: t("cancel"), style: "cancel" },
            { text: t("remove"), style: "destructive", onPress: () => removeAudio(id) },
          ]),
      });
    return out;
  };
  const downloadNote = [
    hasText ? t("textOnPhone") : "",
    rendered.length > 0 && !offline && todo.length === 0 && update.length === 0 ? t("downloadDone") : "",
  ]
    .filter(Boolean)
    .join("\n");
  const moreActions = (): SheetAction[] => [
    {
      icon: "studio",
      label: !stage ? t("tabStudio") : plain(stage.key === "idle" ? t("makeAudiobook") : t("studioLink", { stage: stageText(stage) })),
      onPress: () => nav.openStudio(id),
    },
    ...(speaking.length > 0 || (full && full.attribution.chapters_done > 0) ? [{ icon: "cast" as const, label: plain(t("castLink")), onPress: openCast }] : []),
    ...(canChoose ? [{ icon: "listen" as const, label: t("bookVoices"), onPress: () => nav.push({ name: "voices", id }) }] : []),
  ];

  return (
    <View style={styles.flex}>
      <ScrollView
        contentContainerStyle={styles.page}
        refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
      >
        <View style={styles.top}>
          <Back label={t("back")} onPress={nav.pop} />
          <View style={styles.topRight}>
            {downloadNote || downloadActions().length > 0 ? (
              <IconButton icon="download" label={t("downloadsTitle")} onPress={() => setSheet("downloads")} />
            ) : null}
            <IconButton icon="more" label={t("moreActions")} onPress={() => setSheet("more")} />
          </View>
        </View>
        <View style={[styles.head, large && styles.stacked]}>
          <Cover title={book.title} uri={cover} width={112} />
          <View style={large ? undefined : styles.flex}>
            <Text style={styles.title} accessibilityRole="header" numberOfLines={4}>
              {book.title}
            </Text>
            <Meta>{`${t("chapterCount", { n: fmt(book.chapters.length) })} · ${t("charCount", { n: fmt(chars) })}`}</Meta>
            {rendered.length > 0 ? (
              <Meta>{t("bookVoiced", { time: clock(rendered.reduce((n, c) => n + (c.audio_seconds ?? 0), 0)) })}</Meta>
            ) : null}
          </View>
        </View>
        {offline ? (
          <>
            <Warn>{t("offlineBook")}</Warn>
            <Button small label={t("retry")} onPress={remote.reload} style={styles.left} />
          </>
        ) : remote.error ? (
          <Warn>{errorText(lang, remote.error)}</Warn>
        ) : remote.cached ? (
          <Muted>{t("updating")}</Muted>
        ) : null}
        {first || canRead ? (
          <View style={[styles.actions, large && styles.stacked, large && styles.stretch]}>
            {first ? (
              <Button
                kind="primary"
                icon="play"
                label={goOn ? t("bookListenOn") : t("shelfListen")}
                figure={goOn ? clock(heard?.seconds ?? 0) : undefined}
                spoken={goOn ? t("continueAt", { name: chapterName(goOn), time: clock(heard?.seconds ?? 0) }) : undefined}
                onPress={() => play(first, true)}
                style={large ? undefined : styles.wide}
              />
            ) : null}
            {canRead ? (
              <Button
                kind={first ? "plain" : "primary"}
                icon="read"
                label={t("readOpen")}
                spoken={readIn ? t("readContinue", { name: chapterName(readIn) }) : undefined}
                onPress={() => nav.push({ name: "reader", id })}
                style={large ? undefined : styles.flex}
              />
            ) : null}
          </View>
        ) : null}
        {offline && hasText ? <Muted>{t("textOnPhone")}</Muted> : null}
        {stage && stage.key !== "done" && stage.key !== "rendered" ? (
          <Link
            label={stage.key === "idle" ? t("makeAudiobook") : t("studioLink", { stage: stageText(stage) })}
            onPress={() => nav.openStudio(id)}
          />
        ) : null}
        {mine?.running ? (
          <Card>
            <Body>{t("downloading", { done: fmt(mine.done), total: fmt(mine.total) })}</Body>
            <Progress value={mine.done} max={mine.total} />
            <Button small label={t("cancel")} onPress={cancelDownload} style={styles.left} />
          </Card>
        ) : mine?.error ? (
          <Warn>{t("downloadFailed", { error: mine.error })}</Warn>
        ) : null}
        {playError ? <Warn>{playError}</Warn> : null}
        {speaking.length > 0 ? (
          <View style={styles.part}>
            <Section
              title={t("castTitle")}
              action={canChoose ? <Link label={t("bookVoices")} onPress={() => nav.push({ name: "voices", id })} /> : null}
            />
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.castRow} contentContainerStyle={styles.cast}>
              {[{ id: NARRATOR_ID, name: t("narrator") }, ...main.map((c) => ({ id: c.id ?? c.name, name: c.name }))].map((c) => (
                <Pressable
                  key={c.id}
                  onPress={openCast}
                  accessibilityRole="button"
                  accessibilityHint={plain(t("castLink"))}
                  style={({ pressed }) => [styles.person, large && styles.personWide, pressed && styles.pressed]}
                >
                  <Avatar id={c.id} name={c.name} size={54} />
                  <Text numberOfLines={1} style={styles.personName}>
                    {c.name}
                  </Text>
                </Pressable>
              ))}
              {others > 0 ? (
                <Pressable
                  onPress={openCast}
                  accessibilityRole="button"
                  accessibilityLabel={t("bookCastMore", { n: fmt(others) })}
                  style={({ pressed }) => [styles.person, pressed && styles.pressed]}
                >
                  <View style={styles.othersRound}>
                    <Text allowFontScaling={false} style={base.number}>
                      +{fmt(others)}
                    </Text>
                  </View>
                </Pressable>
              ) : null}
            </ScrollView>
          </View>
        ) : null}
        <View style={styles.part}>
          <Section
            title={t("chapters")}
            action={have.size > 0 ? <Muted>{t("bookDownloaded", { n: fmt(have.size) })}</Muted> : null}
          />
          {full?.split === "none" ? <Muted>{t("noHeadings")}</Muted> : null}
          {nextError ? <Warn>{nextError}</Warn> : null}
          <View style={styles.list}>
            {book.chapters.map((c, i) => (
              <View key={c.index} style={styles.chapter}>
                <ChapterCell
                  line={lines[i]}
                  digits={digits}
                  spoken={chapterName(c)}
                  onPress={usable(c) ? () => play(c) : undefined}
                  dim={offline ? !usable(c) : !c.attributed}
                  now={goOn?.index === c.index}
                  time={
                    !usable(c)
                      ? t("charCount", { n: fmt(c.chars) })
                      : goOn?.index === c.index
                        ? `${clock(heard?.seconds ?? 0)} / ${clock(c.audio_seconds ?? 0)}`
                        : clock(c.audio_seconds ?? 0)
                  }
                />
                {update.some((x) => x.index === c.index) ? (
                  <IconButton
                    bare
                    icon="refresh"
                    drawn={28}
                    label={t("chapterUpdate", { name: chapterName(c) })}
                    disabled={busy}
                    onPress={() => void download(book, [c])}
                  />
                ) : have.has(c.index) || (freed.has(c.index) && usable(c)) ? (
                  <View style={styles.mark} accessible accessibilityLabel={have.has(c.index) ? t("chapterHere") : t("chapterCloud")}>
                    <Icon name={have.has(c.index) ? "check" : "cloud"} colour={color.muted} size={16} />
                  </View>
                ) : !offline && playable(c) ? (
                  <IconButton
                    bare
                    icon="download"
                    drawn={28}
                    label={t("chapterDownload", { name: chapterName(c) })}
                    disabled={busy}
                    onPress={() => void download(book, [c])}
                  />
                ) : null}
                {!full || remote.cached || offline ? null : (
                  <RenderNextCell book={full} chapter={c} reload={remote.reload} onError={setNextError} />
                )}
              </View>
            ))}
          </View>
        </View>
      </ScrollView>
      {sheet === "downloads" ? (
        <ActionSheet
          title={t("downloadsTitle")}
          note={downloadNote || undefined}
          actions={downloadActions()}
          onClose={() => setSheet(null)}
          cancel={t("cancel")}
        />
      ) : null}
      {sheet === "more" ? (
        <ActionSheet title={book.title} actions={moreActions()} onClose={() => setSheet(null)} cancel={t("cancel")} />
      ) : null}
    </View>
  );
}

/** A chapter's number, name and time; tapping it plays the chapter, when it can be played. */
export function ChapterCell({
  line,
  digits,
  spoken,
  time,
  dim,
  now,
  tick,
  choosing = false,
  here = false,
  onPress,
}: {
  line: ChapterLine;
  digits: number; // of the longest number in the list: the column's width
  spoken: string;
  time: string;
  dim: boolean;
  now: boolean;
  /** Chapters are chosen in this list, and whether this one is. */
  tick?: boolean;
  /** A tap switches that. */
  choosing?: boolean;
  /** The chapter's audio is on the phone: a check at the end. */
  here?: boolean;
  onPress?: () => void;
}) {
  const styles = useStyles();
  const { base, color } = useTheme();
  const { t } = useI18n();
  const label = [spoken, time, here ? t("chapterHere") : ""].filter(Boolean).join(", ");
  const { fontScale } = useWindowDimensions();
  const large = useLargeText();
  const inside = (
    <>
      {tick === undefined ? null : <Icon name={tick ? "on" : "off"} colour={tick ? color.accentInk : color.muted} size={22} />}
      <Text numberOfLines={1} style={[base.number, { width: Math.ceil(digits * size.meta * 0.65 * fontScale) + 4 }]}>
        {line.number}
      </Text>
      <View style={large ? styles.under : styles.beside}>
        <Text style={[base.body, !large && styles.flex, dim && { color: color.muted }, now && styles.now]}>{line.name}</Text>
        <Text style={[base.number, now && styles.nowTime]}>{time}</Text>
      </View>
      {here ? <Icon name="check" colour={color.muted} size={16} /> : null}
    </>
  );
  if (!onPress)
    return (
      <View style={styles.cell} accessible accessibilityLabel={label} accessibilityState={tick === undefined ? undefined : { checked: tick }}>
        {inside}
      </View>
    );
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={choosing ? "checkbox" : "button"}
      accessibilityLabel={label}
      accessibilityState={tick === undefined ? { selected: now } : { checked: tick }}
      style={({ pressed }) => [styles.cell, pressed && styles.pressed]}
    >
      {inside}
    </Pressable>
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
  const styles = useStyles();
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
      {label ? <Muted style={styles.render}>{label}</Muted> : null}
      {next.offer ? <Button small label={t("renderNext")} onPress={press} /> : null}
    </>
  );
}

export function ErrorBox({ error, reload, back }: { error: unknown; reload: () => Promise<void>; back?: string }) {
  const { t, lang } = useI18n();
  const nav = useNav();
  return <PageError back={back ?? t("back")} onBack={nav.pop} message={errorText(lang, error)} retry={t("retry")} onRetry={reload} />;
}

const useStyles = makeStyles(({ base, body, color }) => ({
  flex: { flex: 1 },
  wide: { flex: 1.8 },
  page: { padding: space.page, paddingTop: 8, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  top: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 44 },
  topRight: { flexDirection: "row", gap: 8 },
  head: { flexDirection: "row", alignItems: "flex-end", gap: 18 },
  title: { ...base.h1, fontSize: size.title, lineHeight: 32, marginBottom: 6 },
  actions: { flexDirection: "row", gap: 10 },
  // Large text: one under the other.
  stacked: { flexDirection: "column", alignItems: "flex-start" },
  stretch: { alignItems: "stretch" },
  beside: { flex: 1, flexDirection: "row", alignItems: "center", gap: 12 },
  under: { flex: 1, gap: 2 },
  part: { gap: 10, marginTop: 4 },
  castRow: { marginHorizontal: -space.page },
  cast: { paddingHorizontal: space.page, gap: 14 },
  person: { alignItems: "center", gap: 5, minWidth: 58, maxWidth: 76 },
  personWide: { maxWidth: 200 },
  personName: { fontFamily: body, fontSize: size.meta, lineHeight: 17, color: color.text },
  othersRound: { width: 54, height: 54, borderRadius: 27, alignItems: "center", justifyContent: "center", backgroundColor: color.control },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  chapter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  cell: { flex: 1, minHeight: 48, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 },
  now: { color: color.accentInk, fontWeight: semibold(body) },
  nowTime: { color: color.accentInk, fontWeight: semibold(font.mono) },
  mark: { width: 28, alignItems: "center" },
  render: { color: color.accentInk },
  pressed: { opacity: 0.6 },
}));
