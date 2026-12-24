// Voice candidates: 3 per round for the narrator and each main character. Listen, pick
// one, or describe another voice for 3 new candidates. Runs on the laptop's GPU.
import { useEffect, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, TextInput, View } from "react-native";

import { api } from "../api";
import { hasKey, useI18n } from "../i18n";
import { errorText, isUnauthorised, useNav } from "../nav";
import { stopPreview, togglePreview, usePreview } from "../preview";
import { base, color, font, radius, space } from "../theme";
import type { Book, Candidate, Queue, Round, VoiceMember, Voices } from "../types";
import { Body, Button, Card, CardHead, Link, Loading, Muted, Progress, Row, Title, Warn } from "../ui";
import { useRemote } from "../useRemote";
import { QueueBar } from "./QueueBar";

const active = (state: string) => state === "queued" || state === "running";

export function VoicesScreen({ id }: { id: string }) {
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const [error, setError] = useState("");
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
      <View style={styles.page}>
        <Link label={t("backBook")} onPress={nav.pop} />
        <Warn>{errorText(lang, remote.error)}</Warn>
      </View>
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

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets // iOS scrolls only a one-line field clear of the keyboard by itself
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
    >
      <Link label={t("backBook")} onPress={nav.pop} />
      <Title meta={book.title}>{t("voicesTitle")}</Title>
      <QueueBar queue={queue} onChange={remote.reload} />
      <Card>
        <CardHead
          title={t("voicesCardTitle")}
          action={
            running || missing ? (
              <Button
                kind={running ? "plain" : "primary"}
                label={
                  running
                    ? t("voicesStop")
                    : v.characters.some((m) => m.rounds.length)
                      ? t("voicesContinue")
                      : t("voicesStart")
                }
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
        {error ? <Warn>{error}</Warn> : null}
      </Card>
      <View style={styles.list}>
        {v.characters.map((m) => (
          <Member key={m.id} id={id} m={m} post={post} verr={verr} />
        ))}
      </View>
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
  const { t } = useI18n();
  const [describing, setDescribing] = useState(false);
  const [text, setText] = useState("");
  return (
    <Row>
      <View style={styles.who}>
        <Body style={styles.name}>{m.narrator ? t("narrator") : m.name}</Body>
        {m.chosen ? (
          <Muted style={styles.chosenTag}>{t("voiceChosenTag", { round: m.chosen.round, n: m.chosen.n })}</Muted>
        ) : null}
      </View>
      {m.voice ? <Muted>{m.voice}</Muted> : null}
      {m.rounds.map((round) => (
        <View key={round.round} style={styles.round}>
          <Muted>
            {round.description
              ? t("voiceRoundOwn", { round: round.round, text: round.description })
              : t("voiceRound", { round: round.round })}
          </Muted>
          <View style={styles.cands}>
            {round.candidates.map((c) => (
              <CandidateBox key={c.n} id={id} m={m} round={round} c={c} post={post} verr={verr} />
            ))}
          </View>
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
            <View style={styles.cands}>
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
          <Link label={t("voiceDescribe")} onPress={() => setDescribing(true)} />
        )
      ) : null}
    </Row>
  );
}

function CandidateBox({
  id,
  m,
  round,
  c,
  post,
  verr,
}: {
  id: string;
  m: VoiceMember;
  round: Round;
  c: Candidate;
  post: (path: string, body: unknown) => Promise<boolean>;
  verr: (code: string | null) => string;
}) {
  const { t } = useI18n();
  const preview = usePreview();
  const key = `${m.slot}/${round.round}/${c.n}`;
  const chosen = Boolean(m.chosen && m.chosen.round === round.round && m.chosen.n === c.n);
  const playing = preview.current === key;
  return (
    <View style={[styles.cand, chosen && styles.chosen]}>
      <Button
        label={playing ? `■ ${c.n}` : preview.failed === key ? t("voicePlayFailed") : `▶ ${c.n}`}
        disabled={!c.ready}
        onPress={() => togglePreview(key, `/api/books/${id}/voices/${key}/line.wav`)}
      />
      {c.ready ? (
        <Button
          kind={chosen ? "primary" : "plain"}
          label={chosen ? t("voiceChosen") : t("voicePick")}
          disabled={chosen}
          onPress={() => post("/pick", { character: m.id, round: round.round, n: c.n }).then(() => {})}
        />
      ) : (
        <Muted>{c.failed ? verr(c.failed) : t("voiceWaiting")}</Muted>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  who: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 12 },
  name: { fontWeight: "600" },
  chosenTag: { color: color.lavenderInk },
  round: { gap: 8, marginTop: 10 },
  cands: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  cand: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    padding: 4,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
  },
  chosen: { backgroundColor: color.lavender, borderColor: color.lavender },
  describe: { gap: 8, marginTop: 10 },
  input: {
    ...base.body,
    fontFamily: font.mono,
    minHeight: 72,
    padding: 10,
    textAlignVertical: "top",
    borderRadius: radius.inner,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.surface,
  },
});
