// A book's production page in Studio: cast detection and its cost, the cast and voices,
// the trial chapter and its approval, rendering, and the chapters with their state.
// Without the laptop it shows the last state kept on the phone and starts nothing.
// A chapter tapped opens the book's reader listening from it; the trial chapter has a
// small preview player of its own (preview.ts) that moves neither of the book's places.
// A long chapter list has two floating shortcuts: go to chapter N, and back to the top.
import { useEffect, useRef, useState } from "react";
import { Modal, Pressable, RefreshControl, ScrollView, type ScrollViewInstance, StyleSheet, Text, TextInput, View } from "react-native";

import { api } from "../api";
import { useSwipeCloses } from "../back";
import { localFullBook, localIndexes, onLocalChange, saveBook } from "../downloads";
import { clock, playable } from "../format";
import { hasKey, useI18n } from "../i18n";
import { analysisCost, bookModel, estimateText, money } from "../listen";
import { modelLine, modelTag } from "../models";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { listen } from "../player";
import { chapterKey, seekPreview, stopPreview, toggleChapterPreview, usePreview } from "../preview";
import { bookStage, jumpCount, jumpTarget } from "../studio";
import { base, color, font, radius, space } from "../theme";
import type { Book, Chapter, Queue } from "../types";
import { Body, Button, Card, CardHead, Link, Loading, Muted, OverKeyboard, Progress, Row, Segmented, Title, Warn } from "../ui";
import { useRemote } from "../useRemote";
import { ErrorBox, RenderNextCell, useChapterName } from "./Book";
import { QueueBar } from "./QueueBar";
import { useStageText } from "./Studio";

type Data = { book: Book; queue: Queue | null }; // queue null: the phone's copy
const NO_QUEUE: Queue = { paused: false, jobs: { queued: 0, running: 0 } };

// The chapters the user is choosing for cast detection, whether to wait for off-peak hours,
// and whether to go on with the model now chosen in the control panel. Kept across polls;
// sent with "start".
// cached: taken from the phone's copy, replaced by the laptop's first answer.
type ChapterPick = { id: string; scope: "all" | "pick"; chosen: Set<number>; offpeak: boolean; switchTo: string | null; cached?: boolean };

const active = (state: string) => state === "queued" || state === "running";
// The shortcuts: "go to chapter" from this many chapters, "top" once scrolled this far.
const JUMP_FROM = 8;
const TOP_AFTER = 600;
const FLASH_MS = 1600;

export function ProductionScreen({ id }: { id: string }) {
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
  const listY = useRef(0);
  const rowY = useRef(new Map<number, number>());
  const [far, setFar] = useState(false);
  const [jumping, setJumping] = useState(false);
  const [flash, setFlash] = useState<number | null>(null); // the row just jumped to
  useEffect(() => {
    if (flash === null) return;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);

  if (remote.loading && !remote.data) return <Loading />;
  if (!remote.data) return <ErrorBox error={remote.error} reload={remote.reload} />;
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
  function goTo(pos: number) {
    const y = rowY.current.get(pos);
    if (y === undefined) return;
    scroller.current?.scrollTo({ y: Math.max(0, listY.current + y - 8), animated: true });
    setFlash(pos);
  }

  return (
    <View style={styles.flex}>
    <ScrollView
      ref={scroller}
      contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
      scrollEventThrottle={100}
      onScroll={(e) => setFar(e.nativeEvent.contentOffset.y > TOP_AFTER)}
    >
      <Link label={t("backStudio")} onPress={nav.pop} />
      <Title meta={`${stageText(bookStage(book))} · ${t("chapterCount", { n: fmt(book.chapter_count) })}`}>
        {book.title}
      </Title>
      <Muted>
        {t("characters")}: {fmt(book.chars)}
      </Muted>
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
      <View style={styles.list} onLayout={(e) => (listY.current = e.nativeEvent.layout.y)}>
        {book.chapters.map((c, pos) => {
          const picking = live && pick?.scope === "pick" && !active(book.attribution.state);
          const toggle = () =>
            setPick((p) => {
              if (!p) return p;
              const chosen = new Set(p.chosen);
              if (chosen.has(c.index)) chosen.delete(c.index);
              else chosen.add(c.index);
              return { ...p, chosen };
            });
          return (
          <View key={c.index} onLayout={(e) => rowY.current.set(pos, e.nativeEvent.layout.y)}>
          <Row onPress={picking ? toggle : canPlay(c) ? () => play(book, c) : undefined}
               style={[styles.chapter, flash === pos && styles.flash,
                       pick?.scope === "pick" && pick.chosen.has(c.index) && styles.chosen]}>
            {pick?.scope === "pick" ? (
              <Muted style={[styles.num, pick.chosen.has(c.index) && styles.chosenNum]}>{String(pos + 1)}</Muted>
            ) : null}
            <Body style={[styles.flex, !c.attributed && { color: color.muted }]}>{chapterName(c)}</Body>
            {canPlay(c) ? (
              <Muted style={styles.listen}>
                {have.has(c.index) ? "↓ " : ""}▶ {clock(c.audio_seconds ?? 0)}
              </Muted>
            ) : (
              <Muted>{t("charCount", { n: fmt(c.chars) })}</Muted>
            )}
            {live && !picking ? (
              <RenderNextCell book={book} chapter={c} reload={remote.reload} onError={setNextError} />
            ) : null}
          </Row>
          </View>
          );
        })}
      </View>
    </ScrollView>
    <View style={styles.shortcuts} pointerEvents="box-none">
      {jumpCount(book.chapters.map((c) => c.kind)) >= JUMP_FROM ? (
        <Shortcut label={t("jumpChapter")} onPress={() => setJumping(true)} />
      ) : null}
      {far ? (
        <Shortcut label={`↑ ${t("toTop")}`} onPress={() => scroller.current?.scrollTo({ y: 0, animated: true })} />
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
function Shortcut({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress}
               style={({ pressed }) => [styles.shortcut, pressed && styles.shortcutPressed]}>
      <Text style={[base.body, styles.shortcutText]}>{label}</Text>
    </Pressable>
  );
}

/** Asks for a chapter number (see jumpTarget) and hands back its row's 0-based position. */
function JumpDialog({ kinds, onGo, onClose }: { kinds: string[]; onGo: (pos: number) => void; onClose: () => void }) {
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
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <Pressable style={styles.dialogBack} onPress={onClose} accessibilityLabel={t("cancel")} />
      <OverKeyboard style={styles.dialogWrap}>
        <View style={styles.dialog}>
          <Text style={base.h3} accessibilityRole="header">{t("jumpTitle")}</Text>
          <TextInput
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
            placeholder={t("jumpHint", { n: fmt(count) })}
            placeholderTextColor={color.muted}
            accessibilityLabel={t("jumpHint", { n: fmt(count) })}
            style={styles.rangeInput}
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
  ].join(t("listSep"));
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
      <Muted>{modelLine(t, model)}</Muted>
      <Link label={t("modelsLink")} onPress={() => nav.push({ name: "models" })} />
      {costs ? <Muted>{costs}</Muted> : null}
      {other ? (
        <Row onPress={() => setPick({ ...pick, switchTo: switching ? null : otherTag })} style={styles.check}>
          <Body>{(switching ? "☑ " : "☐ ") + t("attribSwitch", { name: other.name, old: own.name })}</Body>
        </Row>
      ) : null}
      {model.has_offpeak ? (
        <>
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
          <Muted>
            {a.peak_now
              ? t("peakNow", { time: hhmm(a.peak_ends), provider: model.provider_name })
              : t("offpeakNow", { provider: model.provider_name })}
          </Muted>
        </>
      ) : null}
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
      {/* chapters_done counts only the current selection: any analysed chapter has a cast. */}
      {book.chapters.some((c) => c.attributed) ? (
        <View style={styles.links}>
          <Link label={t("castLink")} onPress={() => nav.push({ name: "cast", id: book.id })} />
          <Link label={t("voicesLink")} onPress={() => nav.push({ name: "voices", id: book.id })} />
        </View>
      ) : null}
    </Card>
  );
}

function Narration({ book, queue, reload }: { book: Book; queue: Queue; reload: () => Promise<void> }) {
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
          style={styles.left}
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
  const { t } = useI18n();
  const preview = usePreview();
  const key = chapterKey(id, chapter.index);
  const mine = preview.current === key;
  useEffect(() => stopPreview, []); // leaving the page stops it
  const duration = mine && preview.duration > 0 ? preview.duration : (chapter.audio_seconds ?? 0);
  return (
    <View style={styles.trial}>
      <Link
        label={mine && preview.playing ? `❚❚ ${t("playPause")}` : t("renderListen")}
        onPress={() => toggleChapterPreview(id, chapter.index)}
      />
      {mine ? (
        <>
          <Progress value={preview.time} max={Math.max(1, duration)} />
          <View style={styles.links}>
            <Muted>
              {clock(preview.time)} / {clock(duration)}
            </Muted>
            <Link label={t("playBack15")} onPress={() => seekPreview(preview.time - 15)} />
            <Link label={t("playFwd15")} onPress={() => seekPreview(preview.time + 15)} />
          </View>
        </>
      ) : null}
      {preview.failed === key ? <Warn>{t("playAudioFailed")}</Warn> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  trial: { gap: 6 },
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
    ...base.input,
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
  flash: { backgroundColor: color.lavender },
  shortcuts: { position: "absolute", right: space.page, bottom: 16, alignItems: "flex-end", gap: 10 },
  shortcut: {
    paddingVertical: 9,
    paddingHorizontal: 16,
    borderRadius: 999,
    backgroundColor: color.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    elevation: 3,
    shadowColor: color.shadow,
    shadowOpacity: 1,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
  },
  shortcutPressed: { backgroundColor: color.control },
  shortcutText: { color: color.lavenderInk },
  dialogBack: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(36, 34, 41, 0.28)" },
  dialogWrap: { flex: 1, justifyContent: "center", padding: space.page },
  dialog: { gap: 12, padding: 20, borderRadius: radius.inner * 2, backgroundColor: color.surface },
  dialogButtons: { flexDirection: "row", justifyContent: "flex-end", gap: 10 },
});
