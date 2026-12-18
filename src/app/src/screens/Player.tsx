// The player: the chapter, the line being read and who reads it, transport controls,
// speed, previous / next chapter, and "flag this line" (record it again, or give a quote
// to another speaker; the new audio replaces the old where you are).
import { useEffect, useRef, useState } from "react";
import {
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";

import { api } from "../api";
import { localBook, localIndexes } from "../downloads";
import { clock, neighbours, playable, runAt, speakerName } from "../format";
import { useI18n } from "../i18n";
import { errorText, isUnauthorised, useNav } from "../nav";
import {
  lastPlayed,
  markPending,
  openChapter,
  pause,
  RATES,
  seekBy,
  seekTo,
  setRate,
  toggle,
  usePlayer,
  type BookRef,
} from "../player";
import { base, color, font, radius, size, space } from "../theme";
import type { Book, Chapter, Run, Unit } from "../types";
import { Body, Button, Card, Link, Muted, Title, Warn } from "../ui";

export function PlayerScreen() {
  const { t, lang } = useI18n();
  const nav = useNav();
  const p = usePlayer();
  const [flagging, setFlagging] = useState<Run | null>(null);
  const [error, setError] = useState("");
  const now = p.now;

  if (!now) return <NothingPlaying />;

  const run = runAt(now.lines, p.currentTime);
  const usable = now.offline
    ? (c: Chapter) => localIndexes(now.book.id).has(c.index)
    : (c: Chapter) => playable(c);
  const { prev, next } = neighbours(now.book.chapters, now.index, usable);
  const go = async (c: Chapter | null) => {
    if (!c) return;
    setError("");
    try {
      await openChapter(now.book, c.index, { autoplay: p.playing });
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Title meta={now.book.title}>{now.title}</Title>
      <Muted>{now.source === "local" ? t("playLocal") : t("playStream")}</Muted>
      <Scrubber time={p.currentTime} duration={p.duration || now.lines.seconds} />
      <View style={styles.times}>
        <Muted>{clock(p.currentTime)}</Muted>
        <Muted>{clock(p.duration || now.lines.seconds)}</Muted>
      </View>
      <View style={styles.transport}>
        <Button label={t("back15")} onPress={() => seekBy(-15)} />
        <Button
          kind="primary"
          label={p.playing ? t("pausePlay") : t("play")}
          onPress={toggle}
          style={styles.playButton}
        />
        <Button label={t("fwd15")} onPress={() => seekBy(15)} />
      </View>
      <View style={styles.rates}>
        <Muted>{t("speed")}</Muted>
        {RATES.map((r) => (
          <Pressable
            key={r}
            onPress={() => setRate(r)}
            style={[styles.rate, p.rate === r && styles.rateOn]}
            accessibilityRole="button"
            accessibilityState={{ selected: p.rate === r }}
          >
            <Text style={[styles.rateText, p.rate === r && { color: color.lavenderInk }]}>{r}×</Text>
          </Pressable>
        ))}
      </View>
      {now.lines.pending ? <Muted>{t("playPending")}</Muted> : null}
      <Card>
        <View style={styles.nowHead}>
          <Text style={base.h3}>{run ? speakerName(now.lines, run.voice, t("narrator")) : " "}</Text>
          {!now.offline ? (
            <Button
              label={t("playFlag")}
              disabled={!run}
              onPress={() => {
                if (!run) return;
                pause();
                setFlagging(run);
              }}
            />
          ) : null}
        </View>
        <Text style={styles.line}>{run ? run.text : ""}</Text>
      </Card>
      {error ? <Warn>{error}</Warn> : null}
      <View style={styles.chapterNav}>
        {prev ? <Link label={t("playPrev")} onPress={() => go(prev)} /> : <View />}
        {next ? <Link label={t("playNext")} onPress={() => go(next)} /> : <View />}
      </View>
      {flagging ? <FlagSheet run={flagging} onClose={() => setFlagging(null)} /> : null}
    </ScrollView>
  );
}

function NothingPlaying() {
  const { t, lang } = useI18n();
  const nav = useNav();
  const [last, setLast] = useState<{ book: BookRef; index: number } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    (async () => {
      const ref = await lastPlayed();
      if (!ref) return;
      let book: BookRef | null = null;
      try {
        book = await api<Book>(`/api/books/${ref.id}`);
      } catch {
        book = await localBook(ref.id).catch(() => null);
      }
      if (live && book && book.chapters.some((c) => c.index === ref.index)) setLast({ book, index: ref.index });
    })();
    return () => {
      live = false;
    };
  }, []);
  return (
    <View style={styles.page}>
      <Title meta={t("appTitle")}>{t("tabPlaying")}</Title>
      <Muted>{t("nothingPlaying")}</Muted>
      {last ? (
        <Button
          kind="primary"
          style={styles.left}
          label={`${t("play")}: ${last.book.title}`}
          onPress={async () => {
            try {
              await openChapter(last.book, last.index);
            } catch (err) {
              if (isUnauthorised(err)) nav.unpaired();
              else setError(errorText(lang, err));
            }
          }}
        />
      ) : null}
      {error ? <Warn>{error}</Warn> : null}
    </View>
  );
}

/** A progress bar that seeks where it is tapped or dragged to. */
function Scrubber({ time, duration }: { time: number; duration: number }) {
  const width = useRef(0);
  const [drag, setDrag] = useState<number | null>(null);
  const durRef = useRef(duration);
  durRef.current = duration;
  const frac = (x: number) => Math.max(0, Math.min(1, width.current > 0 ? x / width.current : 0));
  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => setDrag(frac(e.nativeEvent.locationX)),
      onPanResponderMove: (e) => setDrag(frac(e.nativeEvent.locationX)),
      onPanResponderRelease: (e) => {
        const f = frac(e.nativeEvent.locationX);
        setDrag(null);
        if (durRef.current > 0) seekTo(f * durRef.current);
      },
      onPanResponderTerminate: () => setDrag(null),
    }),
  ).current;
  const shown = drag ?? (duration > 0 ? Math.min(1, time / duration) : 0);
  return (
    <View
      style={styles.scrubBox}
      onLayout={(e: LayoutChangeEvent) => (width.current = e.nativeEvent.layout.width)}
      accessibilityRole="adjustable"
      {...pan.panHandlers}
    >
      <View pointerEvents="none" style={styles.scrubTrack}>
        <View style={[styles.scrubFill, { width: `${shown * 100}%` }]} />
      </View>
      <View pointerEvents="none" style={[styles.knob, { left: `${shown * 100}%` }]} />
    </View>
  );
}

function FlagSheet({ run, onClose }: { run: Run; onClose: () => void }) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const p = usePlayer();
  const now = p.now!;
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState<Unit | null>(null);
  const units = run.units.filter((u) => u.kind !== "narration" || u.fixed);
  const lines = now.lines;

  async function send(body: { unit: string; speaker?: string }) {
    setError("");
    try {
      await api(`/api/books/${now.book.id}/chapters/${now.index}/flag`, { method: "POST", body });
      setDone(true);
      markPending();
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
    }
  }

  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.scrim} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={() => {}}>
          <Text style={base.h3}>{t("flagTitle")}</Text>
          <Text style={styles.flagText}>{run.text}</Text>
          {choosing ? (
            <ScrollView style={styles.choices}>
              {["narrator", ...lines.speakers].map((sid) => (
                <Pressable
                  key={sid}
                  onPress={async () => {
                    const unit = choosing;
                    setChoosing(null);
                    await send({ unit: unit.key, speaker: sid });
                  }}
                  style={({ pressed }) => [styles.choice, pressed && { backgroundColor: color.lavender }]}
                >
                  <Body style={sid === choosing.speaker ? { color: color.lavenderInk } : undefined}>
                    {speakerName(lines, sid, t("narrator"))}
                  </Body>
                </Pressable>
              ))}
            </ScrollView>
          ) : (
            <>
              <Button
                kind="primary"
                label={t("flagRetake")}
                disabled={done}
                onPress={() => send({ unit: run.key })}
                style={styles.left}
              />
              {units.map((u) => (
                <Pressable key={u.key} onPress={() => !done && setChoosing(u)} style={styles.unit}>
                  <Muted>{t("flagSpeaker")}</Muted>
                  <Body style={styles.unitName}>{speakerName(lines, u.speaker, t("narrator"))} ›</Body>
                </Pressable>
              ))}
            </>
          )}
          {done ? <Muted>{t("flagDone")}</Muted> : null}
          {error ? <Warn>{error}</Warn> : null}
          <Link label={choosing ? t("cancel") : t("flagClose")} onPress={choosing ? () => setChoosing(null) : onClose} />
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  times: { flexDirection: "row", justifyContent: "space-between", marginTop: -6 },
  transport: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12 },
  playButton: { minWidth: 110, minHeight: 48 },
  rates: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "center" },
  rate: { paddingHorizontal: 9, paddingVertical: 5, borderRadius: radius.inner, backgroundColor: color.control },
  rateOn: { backgroundColor: color.lavender },
  rateText: { fontFamily: font.mono, fontSize: size.small, color: color.text },
  nowHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, minHeight: 40 },
  line: { fontFamily: font.mono, fontSize: 17, lineHeight: 28, color: color.text },
  chapterNav: { flexDirection: "row", justifyContent: "space-between", marginTop: 8 },
  scrubBox: { height: 32, justifyContent: "center" },
  scrubTrack: { height: 4, borderRadius: 2, backgroundColor: color.control, overflow: "hidden" },
  scrubFill: { height: 4, backgroundColor: color.lavenderInk, opacity: 0.6 },
  knob: {
    position: "absolute",
    width: 16,
    height: 16,
    marginLeft: -8,
    borderRadius: 8,
    backgroundColor: color.lavender,
    borderWidth: 1,
    borderColor: color.lavenderInk,
  },
  scrim: { flex: 1, backgroundColor: "rgba(36, 34, 41, 0.3)", justifyContent: "flex-end" },
  sheet: {
    backgroundColor: color.background,
    borderTopLeftRadius: radius.control,
    borderTopRightRadius: radius.control,
    padding: space.page,
    paddingBottom: 32,
    gap: 12,
    maxHeight: "80%",
  },
  flagText: { ...base.body, color: color.muted },
  unit: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
  },
  unitName: { flex: 1 },
  choices: { maxHeight: 320 },
  choice: {
    paddingVertical: 12,
    paddingHorizontal: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
});
