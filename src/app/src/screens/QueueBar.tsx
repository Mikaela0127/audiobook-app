// The laptop's job queue: running or paused (the GPU freed for games), with a toggle.
import { StyleSheet, View } from "react-native";

import { api } from "../api";
import { useI18n } from "../i18n";
import { isUnauthorised, useNav } from "../nav";
import { color, radius } from "../theme";
import type { Queue } from "../types";
import { Button, Muted } from "../ui";

/** onChange: reload the screen after the toggle. */
export function QueueBar({ queue: q, onChange }: { queue: Queue | null; onChange: () => void | Promise<void> }) {
  const { t } = useI18n();
  const nav = useNav();
  if (!q) return null;
  const jobs = t("queueJobs", { queued: q.jobs.queued, running: q.jobs.running });
  return (
    <View style={[styles.bar, q.paused && styles.paused]}>
      <Muted style={styles.text}>{(q.paused ? t("queuePaused") : t("queueRunning")) + jobs}</Muted>
      <Button
        label={q.paused ? t("resume") : t("pause")}
        onPress={async () => {
          try {
            await api<Queue>("/api/queue", { method: "POST", body: { paused: !q.paused } });
            await onChange();
          } catch (err) {
            if (isUnauthorised(err)) nav.unpaired();
          }
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 10,
    paddingLeft: 14,
    borderRadius: radius.control,
    backgroundColor: color.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
  },
  paused: { backgroundColor: color.lavender, borderColor: color.lavender },
  text: { flex: 1 },
});
