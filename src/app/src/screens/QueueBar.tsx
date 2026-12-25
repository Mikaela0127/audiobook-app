// The laptop's job queue: running or paused (the GPU freed for games), with a toggle.
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { api } from "../api";
import { useI18n } from "../i18n";
import { errorText, isUnauthorised, useNav } from "../nav";
import { makeStyles, radius, useTheme } from "../theme";
import type { Queue } from "../types";
import { Button, useLargeText, Warn } from "../ui";

/** onChange: reload the screen after the toggle. */
export function QueueBar({ queue: q, onChange }: { queue: Queue | null; onChange: () => void | Promise<void> }) {
  const styles = useStyles();
  const { base } = useTheme();
  const { t, lang } = useI18n();
  const nav = useNav();
  const large = useLargeText();
  const [error, setError] = useState("");
  if (!q) return null;
  const jobs = t("queueJobs", { queued: q.jobs.queued, running: q.jobs.running });
  return (
    <View style={[styles.bar, q.paused && styles.paused]}>
      <View style={large ? styles.stack : styles.row}>
        <Text style={[base.muted, !large && styles.text, q.paused && styles.pausedText]}>{(q.paused ? t("queuePaused") : t("queueRunning")) + jobs}</Text>
        <Button
          small
          icon={q.paused ? "play" : "pause"}
          label={q.paused ? t("resume") : t("pause")}
          style={q.paused && styles.resume}
          onPress={async () => {
            setError("");
            try {
              await api<Queue>("/api/queue", { method: "POST", body: { paused: !q.paused } });
              await onChange();
            } catch (err) {
              if (isUnauthorised(err)) nav.unpaired();
              else setError(errorText(lang, err));
            }
          }}
        />
      </View>
      {error ? <Warn>{error}</Warn> : null}
    </View>
  );
}

const useStyles = makeStyles(({ color }) => ({
  bar: {
    gap: 6,
    paddingVertical: 10,
    paddingLeft: 16,
    paddingRight: 12,
    borderRadius: radius.panel,
    backgroundColor: color.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
  },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  stack: { alignItems: "flex-start", gap: 8 },
  paused: { backgroundColor: color.accentSoft, borderColor: color.accentSoft },
  pausedText: { color: color.accentInk },
  resume: { backgroundColor: color.surface },
  text: { flex: 1 },
}));
