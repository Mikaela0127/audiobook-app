// A book's production page in Studio: cast detection and its cost, the cast and voices,
// the trial chapter and its approval, rendering, and the chapters with their state.
// Without the laptop it shows the last state kept on the phone and starts nothing.
// A chapter tapped opens the book's reader listening from it; the trial chapter has a
// small preview player of its own (preview.ts) that moves neither of the book's places.
// A long chapter list has "go to chapter N" beside its heading; further down that floats over
// the list, with "top".
import { useEffect, useRef, useState } from "react";
import { Modal, Pressable, RefreshControl, ScrollView, type ScrollViewInstance, StyleSheet, Text, TextInput, View } from "react-native";

import { api } from "../api";
import { useSwipeCloses } from "../back";
import { localFullBook, localIndexes, onLocalChange, saveBook } from "../downloads";
import { chapterLines } from "../chapters";
import { clock, playable } from "../format";
import { hasKey, useI18n } from "../i18n";
import { Icon, type IconName } from "../icon";
import { analysisCost, bookModel, estimateText, money } from "../listen";
import { modelLine, modelTag } from "../models";
import { useMiniHeight } from "../mini";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { listen } from "../player";
import { chapterKey, seekPreview, stopPreview, toggleChapterPreview, usePreview } from "../preview";
import { bookStage, jumpCount, jumpTarget } from "../studio";
import { font, makeStyles, radius, space, TOUCH, useTheme } from "../theme";
import type { Book, Chapter, Queue } from "../types";
import { Body, Button, Card, CardHead, CheckRow, Field, Link, Loading, Meta, Muted, OverKeyboard, PageHead, Progress, Section, Segmented, Warn } from "../ui";
import { useRemote } from "../useRemote";
import { ChapterCell, ErrorBox, RenderNextCell, useChapterName } from "./Book";
import { JumpIcon } from "./Listen";
import { QueueBar } from "./QueueBar";
import { useStageText } from "./Studio";

type Data = { book: Book; queue: Queue | null }; // queue null: the phone's copy
const NO_QUEUE: Queue = { paused: false, jobs: { queued: 0, running: 0 } };

// The chapters the user is choosing for cast detection, whether to wait for off-peak hours,
// and whether to go on with the model now chosen in the control panel. Kept across polls;
// sent with "start".
// cached: taken from the phone's copy, replaced by the laptop's first answer.
type ChapterPick = { id: string; scope: "all" | "pick"; chosen: Set<number>; offpeak: boolean; switchTo: string | null; cached?: boolean };

/** A label without the arrow that a text link carries. */
const plain = (label: string) => label.replace(/\s*›$/, "");
const active = (state: string) => state === "queued" || state === "running";
// The shortcuts: "go to chapter" from this many chapters, "top" once scrolled this far.
const JUMP_FROM = 8;
const TOP_AFTER = 600;
const FLASH_MS = 1600;

export function ProductionScreen({ id }: { id: string }) {
  const mini = useMiniHeight();
  const styles = useStyles();
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const stageText = useStageText();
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
        write: ({ book }) => saveBook(book),
      },
    },
  );
  const [have, setHave] = useState<Set<number>>(new Set());
  const [playError, setPlayError] = useState("");
  const [nextError, setNextError] = useState("");
  const [pick, setPick] = useState<ChapterPick | null>(null);
  const chapterName = useChapterName();
  const loaded = remote.data?.book;
  useEffect(() => {
    // Nothing can be edited before the laptop answers (the card and picking need it).
    if (loaded && (!pick || pick.id !== loaded.id || (pick.cached && !remote.cached))) {
      const chosen = loaded.attribution.selection;
      setPick({ id: loaded.id, scope: chosen ? "pick" : "all", chosen: new Set(chosen ?? []),
                offpeak: loaded.attribution.offpeak, switchTo: null, cached: remote.cached });
    }
  }, [loaded, pick, remote.cached]);
  useEffect(() => {
    const refresh = () => setHave(localIndexes(id));
    refresh();
    return onLocalChange(refresh);
  }, [id]);
  // Where the chapter list and each row (by position) sit in the scrolled content.
  const scroller = useRef<ScrollViewInstance | null>(null);
  const partY = useRef(0);
  const listY = useRef(0);
  const rowY = useRef(new Map<number, number>());
  const [far, setFar] = useState(false);
  const [inList, setInList] = useState(false); // the list's heading is out of sight, above
  const [jumping, setJumping] = useState(false);
  const [flash, setFlash] = useState<number | null>(null); // the row just jumped to
  useEffect(() => {
    if (flash === null) return;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);

  if (remote.loading && !remote.data) return <Loading />;
  if (!remote.data) return <ErrorBox error={remote.error} reload={remote.reload} back={t("backStudio")} />;
  const { book, queue } = remote.data;
  const offline = isNetwork(remote.error);
  // Only the laptop's own answer can start anything: the phone's copy may be old.
  const live = !remote.cached && !offline;

  async function play(b: Book, c: Chapter) {
    setPlayError("");
    try {
      stopPreview();
      await listen(b, c.index, 0);
      nav.openReader(b.id);
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setPlayError(errorText(lang, err));
    }
  }
  const canPlay = (c: Chapter) => (live ? playable(c) : have.has(c.index));
  const picks = pick?.scope === "pick"; // a choice of chapters shows
  const picking = live && picks && !active(book.attribution.state); // and can be changed
  const toggle = (index: number) =>
    setPick((p) => {
      if (!p) return p;
      const chosen = new Set(p.chosen);
      if (chosen.has(index)) chosen.delete(index);
      else chosen.add(index);
      return { ...p, chosen };
    });
  const jumps = jumpCount(book.chapters.map((c) => c.kind)) >= JUMP_FROM;
  const lines = chapterLines(book.chapters, chapterName);
  const digits = Math.max(2, String(book.chapters.length).length);
  function goTo(pos: number) {
    const y = rowY.current.get(pos);
    if (y === undefined) return;
    scroller.current?.scrollTo({ y: Math.max(0, partY.current + listY.current + y - 8), animated: true });
    setFlash(pos);
  }

  return (
    <View style={styles.flex}>
    <ScrollView
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
      ref={scroller}
      contentContainerStyle={[styles.page, { paddingBottom: 120 + mini }]} // clear of the shortcuts below
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
      scrollEventThrottle={100}
      onScroll={(e) => {
        const { y } = e.nativeEvent.contentOffset;
        setFar(y > TOP_AFTER);
        setInList(y > partY.current + listY.current);
      }}
    >
      <PageHead back={t("backStudio")} onBack={nav.pop} title={book.title}>
        {/* A failure is told, with its cause, in the card below, when that is there. */}
        {live && bookStage(book).key === "failed" ? null : <Muted>{stageText(bookStage(book))}</Muted>}
        <Meta>{`${t("chapterCount", { n: fmt(book.chapter_count) })} · ${t("charCount", { n: fmt(book.chars) })}`}</Meta>
      </PageHead>
      {offline ? (
        <>
          <Warn>{t("productionOffline")}</Warn>
          <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        </>
      ) : remote.error ? (
        <>
          <Warn>{errorText(lang, remote.error)}</Warn>
          <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        </>
      ) : queue ? (
        <QueueBar queue={queue} onChange={remote.reload} />
      ) : (
        <Muted>{t("updating")}</Muted>
      )}
      {live && pick ? <Attribution book={book} reload={remote.reload} pick={pick} setPick={setPick} /> : null}
      {live ? <Narration book={book} queue={queue ?? NO_QUEUE} reload={remote.reload} /> : null}
      {book.split === "none" ? <Muted>{t("noHeadings")}</Muted> : null}
      {playError ? <Warn>{playError}</Warn> : null}
      {nextError ? <Warn>{nextError}</Warn> : null}
      <View style={styles.part} onLayout={(e) => (partY.current = e.nativeEvent.layout.y)}>
        <Section
          title={t("chapters")}
          count={fmt(book.chapter_count)}
          action={jumps ? <Button small icon="list" label={t("jumpChapter")} onPress={() => setJumping(true)} /> : null}
        />
        <View style={styles.list} onLayout={(e) => (listY.current = e.nativeEvent.layout.y)}>
          {book.chapters.map((c, pos) => (
            <View
              key={c.index}
              onLayout={(e) => rowY.current.set(pos, e.nativeEvent.layout.y)}
              style={[styles.chapter, picks && pick.chosen.has(c.index) && styles.chosen, flash === pos && styles.flash]}
            >
              <ChapterCell
                // While chapters are chosen the numbers are places in the list, as the range fields count.
                line={picks ? { number: String(pos + 1), name: chapterName(c) } : lines[pos]}
                digits={digits}
                spoken={chapterName(c)}
                time={canPlay(c) ? clock(c.audio_seconds ?? 0) : t("charCount", { n: fmt(c.chars) })}
                dim={!c.attributed}
                now={false}
                tick={picks ? pick.chosen.has(c.index) : undefined}
                choosing={picking}
                here={canPlay(c) && have.has(c.index)}
                onPress={picking ? () => toggle(c.index) : canPlay(c) ? () => play(book, c) : undefined}
              />
              {live && !picking ? (
                <RenderNextCell book={book} chapter={c} reload={remote.reload} onError={setNextError} />
              ) : null}
            </View>
          ))}
        </View>
      </View>
    </ScrollView>
    <View style={[styles.shortcuts, { bottom: 16 + mini }]} pointerEvents="box-none">
      {jumps && inList ? (
        <Shortcut icon="list" label={t("jumpChapter")} onPress={() => setJumping(true)} />
      ) : null}
      {far ? (
        <Shortcut icon="arrowUp" label={t("toTop")} onPress={() => scroller.current?.scrollTo({ y: 0, animated: true })} />
      ) : null}
    </View>
    {jumping ? (
      <JumpDialog
        kinds={book.chapters.map((c) => c.kind)}
        onClose={() => setJumping(false)}
        onGo={(pos) => {
          setJumping(false);
          goTo(pos);
        }}
      />
    ) : null}
    </View>
  );
}

/** A small floating button over the chapter list. */
function Shortcut({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  const styles = useStyles();
  const { base, color } = useTheme();
  return (
    <Pressable accessibilityRole="button" onPress={onPress}
               style={({ pressed }) => [styles.shortcut, pressed && styles.shortcutPressed]}>
      <Icon name={icon} colour={color.accentInk} size={18} />
      <Text maxFontSizeMultiplier={1.6} style={[base.body, styles.shortcutText]}>{label}</Text>
    </Pressable>
  );
}

/** Asks for a chapter number (see jumpTarget) and hands back its row's 0-based position. */
function JumpDialog({ kinds, onGo, onClose }: { kinds: string[]; onGo: (pos: number) => void; onClose: () => void }) {
  const styles = useStyles();
  const { base } = useTheme();
  const { t, fmt } = useI18n();
  const count = jumpCount(kinds);
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);
  useSwipeCloses(onClose);
  const go = () => {
    const pos = jumpTarget(text, kinds);
    if (pos === null) setBad(true);
    else onGo(pos);
  };
  return (
    <Modal transparent statusBarTranslucent animationType="fade" visible onRequestClose={onClose}>
      <Pressable style={styles.dialogBack} onPress={onClose} accessibilityLabel={t("cancel")} />
      <OverKeyboard style={styles.dialogWrap}>
        <View style={styles.dialog}>
          <Text style={base.h3} accessibilityRole="header">{t("jumpTitle")}</Text>
          <Field
            label={t("jumpHint", { n: fmt(count) })}
            value={text}
            onChangeText={(v) => {
              setText(v);
              setBad(false);
            }}
            onSubmitEditing={go}
            autoFocus
            keyboardType="number-pad"
            returnKeyType="go"
            maxLength={6}
            style={styles.number}
          />
          {bad ? <Warn>{t("jumpBad", { n: fmt(count) })}</Warn> : null}
          <View style={styles.dialogButtons}>
            <Button label={t("cancel")} onPress={onClose} />
            <Button label={t("jumpGo")} kind="primary" onPress={go} />
          </View>
        </View>
      </OverKeyboard>
    </Modal>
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
  const styles = useStyles();
  const { base } = useTheme();
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const { post, error } = usePost();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const a = book.attribution;
  const total = a.chapters_total;
  const running = active(a.state);
  // The model is the one the book has, unless the user goes on with the newly chosen one.
  const own = bookModel(a);
  const other = (!running && book.chapters.some((c) => !c.attributed) && a.other_model) || null;
  // The tick is for one named model: it goes when another is chosen.
  const otherTag = other && modelTag(other);
  const switching = other !== null && pick.switchTo === otherTag;
  useEffect(() => {
    if (pick.switchTo !== null && pick.switchTo !== otherTag) setPick({ ...pick, switchTo: null });
  }, [pick, setPick, otherTag]);
  const model = switching ? other : own;
  const provider = own.provider_name;
  const aerr = (code: string | null) =>
    t(code && hasKey("aerr." + code) ? "aerr." + code : "aerr.internal", { provider });
  const hhmm = (iso: string | null) =>
    iso ? new Date(iso).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" }) : "";
  // The estimate covers what the current choice would still analyse.
  const left = book.chapters.filter((c) => !c.attributed && (pick.scope === "all" || pick.chosen.has(c.index)));
  const cost = analysisCost(left, model);
  const spent = [
    ...(a.cost_cny > 0 ? [money("CNY", a.cost_cny)] : []),
    ...(a.cost_usd && a.cost_usd > 0 ? [money("USD", a.cost_usd)] : []),
  ].join(" + ");
  const costs = [
    ...(spent ? [t("attribCost", { cost: spent })] : []),
    ...(cost.peak > 0 ? [estimateText(t, cost)] : []),
  ];
  const nothingChosen = pick.scope === "pick" && pick.chosen.size === 0;
  const complete = left.length === 0 && !nothingChosen;
  const start = (p: ChapterPick) =>
    post(
      `/api/books/${book.id}/attribution`,
      {
        action: "start",
        chapters: p.scope === "pick" ? [...p.chosen].sort((x, y) => x - y) : null,
        offpeak: p.offpeak,
        // An older laptop refuses a field it does not know.
        ...(switching ? { switch_to: other.key } : {}),
      },
      reload,
    );
  const applyRange = () => {
    const n = book.chapters.length;
    if (n === 0) return;
    // Whole chapter numbers only: a pasted "1.5" would point between two chapters.
    const lo = Math.max(1, Math.min(n, Math.trunc(Number(from)) || 1));
    const hi = Math.max(lo, Math.min(n, Math.trunc(Number(to)) || n));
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
            : t("attrib." + a.state, { done: fmt(a.chapters_done), total: fmt(total), provider })}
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
      <View style={styles.block}>
        <Muted>{modelLine(t, model)}</Muted>
        {costs.map((line) => (
          <Muted key={line}>{line}</Muted>
        ))}
        <Link label={`${t("modelsLink")} ›`} onPress={() => nav.push({ name: "models" })} />
      </View>
      {other || model.has_offpeak ? (
        <View style={styles.block}>
          {other ? (
            <CheckRow
              on={switching}
              label={t("attribSwitch", { name: other.name, old: own.name })}
              onPress={() => setPick({ ...pick, switchTo: switching ? null : otherTag })}
              style={styles.check}
            />
          ) : null}
          {model.has_offpeak ? (
            <>
              <CheckRow
                on={pick.offpeak}
                label={t("attribOffpeak")}
                onPress={() => {
                  const next = { ...pick, offpeak: !pick.offpeak };
                  setPick(next);
                  if (running) start(next); // a running job reads it before each request
                }}
                style={styles.check}
              />
              <Muted>
                {a.peak_now
                  ? t("peakNow", { time: hhmm(a.peak_ends), provider: model.provider_name })
                  : t("offpeakNow", { provider: model.provider_name })}
              </Muted>
            </>
          ) : null}
        </View>
      ) : null}
      {!running || pick.scope === "pick" ? (
        <View style={styles.block}>
          {!running ? (
            <>
              <Muted>{t("attribScope")}</Muted>
              <Segmented
                role="radio"
                label={t("attribScope")}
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
            <>
              <View style={styles.range}>
                <Body>{t("rangeFrom")}</Body>
                <TextInput value={from} onChangeText={setFrom} keyboardType="number-pad" maxLength={6} accessibilityLabel={t("rangeFrom")} style={styles.rangeInput} />
                <Body>{t("rangeTo")}</Body>
                <TextInput value={to} onChangeText={setTo} keyboardType="number-pad" maxLength={6} accessibilityLabel={t("rangeTo")} style={styles.rangeInput} />
                {t("rangeUnit") ? <Body>{t("rangeUnit")}</Body> : null}
              </View>
              <View style={styles.buttons}>
                <Button small label={t("rangeApply")} onPress={applyRange} />
                <Button small label={t("rangeClear")} disabled={nothingChosen} onPress={() => setPick({ ...pick, chosen: new Set() })} />
              </View>
            </>
          ) : null}
          {pick.scope === "pick" ? <Muted>{t("attribPicked", { n: fmt(pick.chosen.size) })}</Muted> : null}
        </View>
      ) : null}
      {error ? <Warn>{error}</Warn> : null}
      {/* chapters_done counts only the current selection: any analysed chapter has a cast. */}
      {book.chapters.some((c) => c.attributed) ? (
        <View style={[styles.block, styles.buttons]}>
          <Button icon="cast" label={plain(t("castLink"))} onPress={() => nav.push({ name: "cast", id: book.id })} style={styles.grow} />
          <Button icon="studio" label={plain(t("voicesLink"))} onPress={() => nav.push({ name: "voices", id: book.id })} style={styles.grow} />
        </View>
      ) : null}
    </Card>
  );
}

function Narration({ book, queue, reload }: { book: Book; queue: Queue; reload: () => Promise<void> }) {
  const { base } = useTheme();
  const { t, fmt } = useI18n();
  const { post, error } = usePost();
  const chapterName = useChapterName();
  if (!book.chapters.some((c) => c.attributed)) return null;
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
      {firstReady && first && playable(first) ? <TrialPreview id={book.id} chapter={first} /> : null}
      {firstReady && !r.approved ? (
        <Button
          kind="primary"
          label={t("renderApprove")}
          onPress={() => post(path, { action: "approve" }, reload)}
        />
      ) : null}
      {error ? <Warn>{error}</Warn> : null}
    </Card>
  );
}

/**
 * The trial chapter, heard before approving it: play and pause, the time, and a step
 * back or on. Its own player (preview.ts): the book's reading and listening places stay.
 */
function TrialPreview({ id, chapter }: { id: string; chapter: Chapter }) {
  const styles = useStyles();
  const { color } = useTheme();
  const { t } = useI18n();
  const preview = usePreview();
  const key = chapterKey(id, chapter.index);
  const mine = preview.current === key;
  useEffect(() => stopPreview, []); // leaving the page stops it
  const duration = mine && preview.duration > 0 ? preview.duration : (chapter.audio_seconds ?? 0);
  return (
    <View style={styles.block}>
      <View style={styles.trial}>
        <Button
          icon={mine && preview.playing ? "pause" : "play"}
          label={mine && preview.playing ? t("playPause") : plain(t("renderListen"))}
          onPress={() => toggleChapterPreview(id, chapter.index)}
          style={styles.grow}
        />
        {mine
          ? ([-1, 1] as const).map((side) => (
              <Pressable
                key={side}
                accessibilityRole="button"
                accessibilityLabel={t(side < 0 ? "playBack15" : "playFwd15")}
                onPress={() => seekPreview(preview.time + 15 * side)}
                style={({ pressed }) => [styles.jump, pressed && styles.pressed]}
              >
                <JumpIcon side={side} colour={color.text} size={28} />
              </Pressable>
            ))
          : null}
      </View>
      {mine ? (
        <>
          <Progress value={preview.time} max={Math.max(1, duration)} />
          <Meta>
            {clock(preview.time)} / {clock(duration)}
          </Meta>
        </>
      ) : null}
      {preview.failed === key ? <Warn>{t("playAudioFailed")}</Warn> : null}
    </View>
  );
}

const useStyles = makeStyles(({ base, color, shadow }) => ({
  trial: { flexDirection: "row", alignItems: "center", gap: 8 },
  jump: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
  // A part of a card, under a line.
  block: { gap: 8, paddingTop: 12, marginTop: 2, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  grow: { flexGrow: 1 },
  part: { gap: 10, marginTop: 4 },
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  chapter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  mark: { width: 20, alignItems: "center" },
  // A chosen chapter: the whole row tinted, out to the page's edges.
  chosen: { backgroundColor: color.accentSoft, marginHorizontal: -space.page, paddingHorizontal: space.page },
  check: { paddingVertical: 6 },
  range: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  rangeInput: {
    ...base.input,
    fontFamily: font.mono,
    minWidth: 72,
    minHeight: TOUCH,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: radius.inner,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: color.background,
  },
  number: { fontFamily: font.mono },
  flex: { flex: 1 },
  flash: { backgroundColor: color.accentSoft },
  shortcuts: { position: "absolute", right: space.page, bottom: 16, alignItems: "flex-end", gap: 10 },
  shortcut: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: TOUCH,
    paddingVertical: 9,
    paddingHorizontal: 16,
    borderRadius: radius.pill,
    backgroundColor: color.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    ...shadow.floating,
  },
  shortcutPressed: { backgroundColor: color.control },
  shortcutText: { color: color.accentInk },
  dialogBack: { ...StyleSheet.absoluteFill, backgroundColor: color.scrim },
  dialogWrap: { flex: 1, justifyContent: "center", padding: space.page },
  dialog: { gap: 12, padding: 20, borderRadius: radius.surface, borderWidth: 1, borderColor: color.sheetEdge, backgroundColor: color.surface },
  dialogButtons: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 10 },
}));
