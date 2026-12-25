// Voice candidates, a card for each character: 3 per round for the narrator and each main
// character. Listen, pick one, or describe another voice for 3 new candidates. Runs on the
// laptop's GPU.
import { useEffect, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { api } from "../api";
import { clock } from "../format";
import { hasKey, useI18n } from "../i18n";
import { Icon } from "../icon";
import { errorText, isUnauthorised, useNav } from "../nav";
import { stopPreview, togglePreview, usePreview } from "../preview";
import { font, makeStyles, radius, size, space, TOUCH, useTheme } from "../theme";
import { NARRATOR_ID } from "../tokens";
import type { Book, Candidate, Queue, Round, VoiceMember, Voices } from "../types";
import { Avatar, Body, Button, Card, CardHead, Link, Loading, Muted, PageError, PageHead, Progress, Segmented, Warn } from "../ui";
import { useRemote } from "../useRemote";
import { QueueBar } from "./QueueBar";

const active = (state: string) => state === "queued" || state === "running";

export function VoicesScreen({ id }: { id: string }) {
  const styles = useStyles();
  const { base } = useTheme();
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const [error, setError] = useState("");
  const [shown, setShown] = useState<"all" | "left">("all");
  // "Not picked" lists who was without a voice when it was chosen: a card does not go away
  // under the finger the moment its voice is picked, with a clip of it still playing.
  const [kept, setKept] = useState<string[]>([]);
  const remote = useRemote(
    () =>
      Promise.all([api<Book>(`/api/books/${id}`), api<Voices>(`/api/books/${id}/voices`), api<Queue>("/api/queue")]),
    [id],
    { onUnauthorised: nav.unpaired, poll: ([, v]) => active(v.job.state) },
  );
  useEffect(() => stopPreview, []);

  async function post(path: string, body: unknown) {
    setError("");
    try {
      await api(`/api/books/${id}/voices${path}`, { method: "POST", body });
      await remote.reload();
      return true;
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setError(errorText(lang, err));
      return false;
    }
  }

  if (remote.loading && !remote.data) return <Loading />;
  if (!remote.data)
    return (
      <PageError back={t("backBook")} onBack={nav.pop} message={errorText(lang, remote.error)} retry={t("retry")} onRetry={remote.reload} />
    );
  const [book, v, queue] = remote.data;
  const job = v.job;
  const running = active(job.state);
  const verr = (code: string | null) => (code && hasKey("verr." + code) ? t("verr." + code) : t("verr.tts_error"));
  let state: string;
  if (job.state === "failed") state = t("voices.failed", { error: verr(job.error) });
  else if (job.state === "queued" && queue.paused) state = t("voices.paused");
  else state = t("voices." + job.state, { done: fmt(job.done || 0), total: fmt(job.total || 0) });
  const missing = v.characters.some(
    (m) => !m.rounds.length || m.rounds.some((r) => r.candidates.some((c) => !c.ready && !c.failed)),
  );

  const left = v.characters.filter((m) => !m.chosen);
  const listed = shown === "all" ? v.characters : v.characters.filter((m) => !m.chosen || kept.includes(m.id));
  const label = running
    ? t("voicesStop")
    : v.characters.some((m) => m.rounds.length)
      ? t("voicesContinue")
      : t("voicesStart");
  const jobCard = (
    <>
      <Card>
        <CardHead
          title={t("voicesCardTitle")}
          action={
            running || missing ? (
              <Button
                kind={running ? "plain" : "primary"}
                label={label}
                onPress={async () => {
                  await post("", { action: running ? "stop" : "start" });
                }}
              />
            ) : null
          }
        />
        <Body style={job.state === "failed" ? base.warn : undefined}>{state}</Body>
        {job.state === "running" && job.total ? <Progress value={job.done || 0} max={job.total} /> : null}
        <Muted>{t("voicesHelp")}</Muted>
      </Card>
      <QueueBar queue={queue} onChange={remote.reload} />
    </>
  );
  // While there is something to make, that comes first; with every voice made, the choosing does.
  const making = running || missing || job.state === "failed";

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets // iOS scrolls only a one-line field clear of the keyboard by itself
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
    >
      <PageHead back={t("backBook")} onBack={nav.pop} title={t("voicesChoose")}>
        {/* The count stays whole beside a long title, and under it where there is no room. */}
        <View style={styles.sub}>
          <Text numberOfLines={1} style={[base.muted, styles.title]}>
            {book.title}
          </Text>
          <Text style={base.muted}>
            {t("voicesPicked", { n: v.characters.length - left.length, total: v.characters.length })}
          </Text>
        </View>
      </PageHead>
      {v.characters.length ? (
        <Segmented<"all" | "left">
          value={shown}
          onChange={(to) => {
            setKept(left.map((m) => m.id));
            setShown(to);
          }}
          items={[
            { key: "all", label: t("voicesAll", { n: v.characters.length }) },
            { key: "left", label: t("voicesLeft", { n: left.length }) },
          ]}
        />
      ) : null}
      {error ? <Warn>{error}</Warn> : null}
      {making ? jobCard : null}
      {listed.map((m) => (
        <Member key={m.id} id={id} m={m} post={post} verr={verr} />
      ))}
      {listed.length === 0 && v.characters.length > 0 ? <Muted style={styles.none}>{t("voicesAllPicked")}</Muted> : null}
      {making ? null : jobCard}
    </ScrollView>
  );
}

function Member({
  id,
  m,
  post,
  verr,
}: {
  id: string;
  m: VoiceMember;
  post: (path: string, body: unknown) => Promise<boolean>;
  verr: (code: string | null) => string;
}) {
  const styles = useStyles();
  const { base, color } = useTheme();
  const { t } = useI18n();
  const [describing, setDescribing] = useState(false);
  const [text, setText] = useState("");
  const name = m.narrator ? t("narrator") : m.name;
  return (
    <Card style={styles.card}>
      <View style={styles.who}>
        <Avatar id={m.narrator ? NARRATOR_ID : m.id} name={name} size={46} />
        <View style={styles.flex}>
          <Text style={base.h3} accessibilityRole="header">
            {name}
          </Text>
          {m.voice ? <Muted>{m.voice}</Muted> : null}
        </View>
      </View>
      {m.rounds.map((round) => (
        <View key={round.round}>
          {/* The only round, from the character's own description, needs no heading. */}
          {round.description || m.rounds.length > 1 ? (
            <Muted style={styles.round}>
              {round.description
                ? t("voiceRoundOwn", { round: round.round, text: round.description })
                : t("voiceRound", { round: round.round })}
            </Muted>
          ) : null}
          {round.candidates.map((c) => (
            <CandidateRow key={c.n} id={id} m={m} name={name} round={round} c={c} post={post} verr={verr} />
          ))}
        </View>
      ))}
      {m.rounds.length ? (
        describing ? (
          <View style={styles.describe}>
            <TextInput
              value={text}
              onChangeText={setText}
              maxLength={300}
              multiline
              placeholder={t("voiceDescribeHint")}
              placeholderTextColor={color.muted}
              style={styles.input}
            />
            <View style={styles.buttons}>
              <Button
                kind="primary"
                label={t("voiceDescribeSend")}
                disabled={!text.trim()}
                onPress={async () => {
                  if (await post("/describe", { character: m.id, description: text.trim() })) {
                    setText("");
                    setDescribing(false);
                  }
                }}
              />
              <Button label={t("cancel")} onPress={() => setDescribing(false)} />
            </View>
          </View>
        ) : (
          <View style={styles.more}>
            <Link label={t("voiceDescribe")} onPress={() => setDescribing(true)} />
          </View>
        )
      ) : null}
    </Card>
  );
}

/** One candidate: hear it, and pick it. */
function CandidateRow({
  id,
  m,
  name,
  round,
  c,
  post,
  verr,
}: {
  id: string;
  m: VoiceMember;
  name: string;
  round: Round;
  c: Candidate;
  post: (path: string, body: unknown) => Promise<boolean>;
  verr: (code: string | null) => string;
}) {
  const styles = useStyles();
  const { base, color } = useTheme();
  const { t } = useI18n();
  const preview = usePreview();
  const key = `${m.slot}/${round.round}/${c.n}`;
  const [busy, setBusy] = useState(false);
  const chosen = Boolean(m.chosen && m.chosen.round === round.round && m.chosen.n === c.n);
  const playing = preview.current === key;
  const failed = preview.failed === key;
  const label = t("voiceNumber", { n: c.n });
  const about = `${name}, ${label}`;
  return (
    <View style={styles.cand}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${t(playing ? "voicesStop" : "playPlay")}: ${about}`}
        accessibilityState={{ disabled: !c.ready }}
        disabled={!c.ready}
        onPress={() => togglePreview(key, `/api/books/${id}/voices/${key}/line.wav`)}
        style={({ pressed }) => [styles.touch, pressed && styles.pressed, !c.ready && styles.off]}
      >
        <View style={[styles.play, chosen && styles.playChosen, playing && styles.playing]}>
          <Icon
            name={playing ? "stop" : "play"}
            colour={playing ? color.onAccent : chosen ? color.accentInk : color.text}
            size={16}
          />
        </View>
      </Pressable>
      <View style={styles.flex}>
        <Text style={base.body}>{label}</Text>
        {failed ? (
          <Text accessibilityLiveRegion="polite" style={base.warn}>
            {t("voicePlayFailed")}
          </Text>
        ) : null}
      </View>
      {playing && preview.duration > 0 ? <Text style={base.number}>{clock(preview.duration)}</Text> : null}
      {c.ready ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${t(chosen ? "voicePicked" : "voicePick")}: ${about}`}
          accessibilityState={{ selected: chosen, disabled: chosen || busy }}
          disabled={chosen || busy}
          onPress={async () => {
            setBusy(true);
            await post("/pick", { character: m.id, round: round.round, n: c.n });
            setBusy(false);
          }}
          style={({ pressed }) => [styles.pickTouch, pressed && styles.pressed, busy && styles.off]}
        >
          <View style={[styles.pick, chosen && styles.picked]}>
            <Text style={[styles.pickText, chosen && styles.pickedText]}>{t(chosen ? "voicePicked" : "voicePick")}</Text>
          </View>
        </Pressable>
      ) : (
        <Muted style={styles.why}>{c.failed ? verr(c.failed) : t("voiceWaiting")}</Muted>
      )}
    </View>
  );
}

const useStyles = makeStyles(({ base, body, color }) => ({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  flex: { flex: 1 },
  sub: { flexDirection: "row", flexWrap: "wrap", columnGap: 12 },
  title: { flexShrink: 1 },
  none: { textAlign: "center", paddingVertical: 24 },
  card: { gap: 0, paddingVertical: 14 },
  who: { flexDirection: "row", alignItems: "center", gap: 14, paddingBottom: 12 },
  round: { paddingTop: 12, paddingBottom: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  cand: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 54,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.border,
  },
  // Drawn 34 wide, 44 to the finger; the circle still starts at the card's edge.
  touch: { width: TOUCH, height: TOUCH, marginLeft: -5, alignItems: "center", justifyContent: "center" },
  play: { width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center", backgroundColor: color.control },
  playChosen: { backgroundColor: color.accentSoft },
  playing: { backgroundColor: color.accent },
  pickTouch: { minHeight: TOUCH, minWidth: TOUCH, justifyContent: "center" },
  pick: { borderRadius: radius.pill, backgroundColor: color.control, paddingHorizontal: 12, paddingVertical: 5 },
  picked: { backgroundColor: color.accentSoft },
  pickText: { fontFamily: body, fontSize: size.small, lineHeight: 19, color: color.text },
  pickedText: { fontFamily: font.sans, fontWeight: "600", color: color.accentInk },
  why: { flexShrink: 1, maxWidth: "55%", textAlign: "right" },
  pressed: { opacity: 0.7 },
  off: { opacity: 0.4 },
  more: { paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  describe: { gap: 8, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  input: {
    ...base.body,
    minHeight: 72,
    padding: 10,
    textAlignVertical: "top",
    borderRadius: radius.inner,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.background,
  },
}));
