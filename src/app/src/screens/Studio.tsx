// Studio: making audiobooks. The laptop's render queue and its pause, then the books by
// where they stand (in progress, finished, not started); a book opens its production
// page. The book list carries each book's production summary, so one request covers all,
// repeated while the laptop works. Without the laptop the last list kept on the phone is
// shown and nothing starts.
import { useCallback } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";

import { api } from "../api";
import { useI18n } from "../i18n";
import { errorText, isNetwork, useNav } from "../nav";
import { localLibrary, saveLibrary } from "../store";
import { studioBusy, studioGroup, studioStage, type StudioGroup, type StudioStage } from "../studio";
import { base, space } from "../theme";
import type { BookSummary, Queue } from "../types";
import { Body, Button, Loading, Muted, Row, Title, Warn } from "../ui";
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
  const { t, lang } = useI18n();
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
      <Title meta={t("appTitle")}>{t("tabStudio")}</Title>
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
          <View key={group}>
            <Text style={[base.meta, styles.heading]} accessibilityRole="header">
              {t(label)}
            </Text>
            {inGroup.map(({ summary, stage }) => (
              <Row key={summary.id} onPress={() => nav.push({ name: "production", id: summary.id })}>
                <Body>{summary.title}</Body>
                {stage ? <Muted>{stageText(stage)}</Muted> : null}
              </Row>
            ))}
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  heading: { paddingBottom: 6 },
});
