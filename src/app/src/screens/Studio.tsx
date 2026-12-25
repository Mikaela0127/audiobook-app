// Studio: making audiobooks. The laptop's render queue and its pause, then the books by
// where they stand (in progress, finished, not started); a book opens its production
// page. The book list carries each book's production summary, so one request covers all,
// repeated while the laptop works. Without the laptop the last list kept on the phone is
// shown and nothing starts.
import { useCallback, useMemo } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";

import { api } from "../api";
import { Cover } from "../cover";
import { localCover } from "../covers";
import { useI18n } from "../i18n";
import { Icon } from "../icon";
import { errorText, isNetwork, useNav } from "../nav";
import { coverVersion } from "../shelfdata";
import { localLibrary, saveLibrary } from "../store";
import { studioBusy, studioGroup, studioStage, type StudioGroup, type StudioStage } from "../studio";
import { makeStyles, semibold, space, useTheme } from "../theme";
import type { BookSummary, Queue } from "../types";
import { Button, Loading, Muted, Progress, Row, Section, Title, Warn } from "../ui";
import { useRemote } from "../useRemote";
import { QueueBar } from "./QueueBar";

type Data = { books: BookSummary[]; queue: Queue | null }; // queue null: the phone's copy

/** A book's stage as a phrase. */
export function useStageText() {
  const { t, fmt } = useI18n();
  return useCallback(
    (stage: StudioStage) =>
      "done" in stage
        ? t("studio." + stage.key, { done: fmt(stage.done), total: fmt(stage.total) })
        : t("studio." + stage.key),
    [t, fmt],
  );
}

/** A listed book's stage; null from a laptop older than the summary. */
export const summaryStage = (b: BookSummary) => (b.production ? studioStage(b.production, b.chapter_count) : null);

const GROUPS: { group: StudioGroup; label: string }[] = [
  { group: "active", label: "studioActive" },
  { group: "done", label: "studioDone" },
  { group: "idle", label: "studioIdle" },
];

export function StudioScreen() {
  const styles = useStyles();
  const { base, color } = useTheme();
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const stageText = useStageText();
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
      poll: ({ books, queue }) =>
        Boolean(queue && queue.jobs.running + queue.jobs.queued > 0) ||
        books.some((b) => {
          const stage = summaryStage(b);
          return stage !== null && studioBusy(stage);
        }),
      cache: {
        read: async () => {
          const books = await localLibrary();
          return books ? { books, queue: null } : null;
        },
        write: ({ books }) => saveLibrary(books),
      },
    },
  );

  const listed = remote.data?.books;
  const covers = useMemo(() => new Map(listed?.map((b) => [b.id, localCover(b.id, coverVersion(b)) ?? undefined])), [listed]);

  if (remote.loading && !remote.data) return <Loading />;
  const offline = isNetwork(remote.error);
  const books = remote.data?.books ?? [];
  const placed = books.map((summary) => {
    const stage = summaryStage(summary);
    return { summary, stage, group: stage ? studioGroup(stage) : ("idle" as StudioGroup) };
  });

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
    >
      <Title>{t("tabStudio")}</Title>
      <Muted>{t("studioIntro")}</Muted>
      {offline ? (
        <>
          <Warn>{t("studioOffline")}</Warn>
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
      {remote.data?.queue ? <QueueBar queue={remote.data.queue} onChange={remote.reload} /> : null}
      {remote.data && books.length === 0 ? <Muted>{t("studioEmpty")}</Muted> : null}
      {GROUPS.map(({ group, label }) => {
        const inGroup = placed.filter((e) => e.group === group);
        if (inGroup.length === 0) return null;
        return (
          <View key={group} style={styles.group}>
            <Section title={t(label)} count={fmt(inGroup.length)} />
            <View style={styles.list}>
              {inGroup.map(({ summary, stage }) => (
                <Row key={summary.id} style={styles.book} onPress={() => nav.push({ name: "production", id: summary.id })}>
                  <Cover title={summary.title} uri={covers.get(summary.id)} width={48} />
                  <View style={styles.about}>
                    <Text style={base.h3}>{summary.title}</Text>
                    {stage ? (
                      <Text style={[base.muted, stage.key === "failed" && base.warn, stage.key === "approval" && styles.asks]}>
                        {stageText(stage)}
                      </Text>
                    ) : null}
                    {stage && "done" in stage ? <Progress value={stage.done} max={stage.total} /> : null}
                  </View>
                  <Icon name="forward" colour={color.muted} size={18} />
                </Row>
              ))}
            </View>
          </View>
        );
      })}
    </ScrollView>
  );
}

const useStyles = makeStyles(({ color, body }) => ({
  page: { padding: space.page, paddingTop: 8, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  group: { gap: 10, marginTop: 4 },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  book: { flexDirection: "row", alignItems: "center", gap: 14 },
  about: { flex: 1, gap: 6 },
  asks: { color: color.accentInk, fontWeight: semibold(body) }, // it waits for the user
}));
