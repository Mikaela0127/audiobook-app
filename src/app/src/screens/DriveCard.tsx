// The "Google Drive" card in Me: sign in and out, the account, "Copy downloads to Drive",
// how the copying goes, "Copy now" and freeing space in every book. Also the one way any
// screen frees a book's space (askFreeUp), so the question and the answer read the same.
import { useEffect, useState } from "react";
import { Alert, StyleSheet, Switch, Text, View } from "react-native";

import { downloadingBook } from "../downloads";
import { freeUp, getCopy, setCopy, uploadNow, useDriveStatus } from "../drive";
import { signIn, signOut, useDriveAuth } from "../driveAuth";
import { translate, useI18n } from "../i18n";
import type { Lang } from "../strings";
import { color, font, size } from "../theme";
import { Body, Button, Card, CardHead, Link, Muted, Progress, Warn } from "../ui";

/** Asks, then deletes the MP3s of the books' chapters safely on Drive; then says what happened. */
export function askFreeUp(lang: Lang, ids: string[]): void {
  const t = (key: string, vars?: Record<string, string | number>) => translate(lang, key, vars);
  const fmt = (n: number) => Number(n).toLocaleString(lang);
  Alert.alert(t("driveFree"), t("driveFreeConfirm"), [
    { text: t("cancel"), style: "cancel" },
    {
      text: t("driveFree"),
      style: "destructive",
      onPress: async () => {
        const res = await freeUp(ids);
        const lines = [t("driveFreed", { n: fmt(res.freed) })];
        if (res.kept > 0) lines.push(t("driveKept", { n: fmt(res.kept) }));
        if (res.error) lines.push(t("err." + res.error));
        Alert.alert(t("driveFree"), lines.join("\n"));
      },
    },
  ]);
}

export function DriveCard({ bookIds }: { bookIds: string[] }) {
  const { t, fmt, lang } = useI18n();
  const auth = useDriveAuth();
  const progress = useDriveStatus();
  const [copy, setCopyShown] = useState<boolean | null>(null);
  useEffect(() => {
    getCopy().then(setCopyShown, () => setCopyShown(true));
  }, [auth.email]);

  if (!auth.email) {
    return (
      <Card>
        <CardHead title={t("driveTitle")} />
        <Muted>{t("driveHelp")}</Muted>
        {auth.error ? <Warn>{t("err." + auth.error)}</Warn> : null}
        <Button label={t("driveSignIn")} onPress={() => void signIn()} disabled={auth.busy} style={styles.left} />
      </Card>
    );
  }
  return (
    <Card>
      <CardHead title={t("driveTitle")} />
      <Body>{t("driveSignedIn", { email: auth.email })}</Body>
      {copy !== null ? (
        <View style={styles.switchRow}>
          <Text style={styles.switchLabel}>{t("driveCopy")}</Text>
          <Switch
            accessibilityLabel={t("driveCopy")}
            value={copy}
            onValueChange={(on) => {
              setCopyShown(on);
              setCopy(on).catch(() => {});
            }}
            trackColor={{ false: color.control, true: color.lavender }}
            thumbColor={copy ? color.lavenderInk : color.surface}
          />
        </View>
      ) : null}
      <Muted>{t("driveAnyNetwork")}</Muted>
      {progress.running ? (
        <>
          <Body>{t("driveUploading", { done: fmt(progress.done), total: fmt(progress.total) })}</Body>
          <Progress value={progress.done} max={progress.total} />
        </>
      ) : progress.error ? (
        <Warn>{t("driveUploadFailed", { error: t("err." + progress.error) })}</Warn>
      ) : copy && progress.finished && progress.done === progress.total ? (
        <Muted>{t("driveUpToDate")}</Muted>
      ) : null}
      {copy ? (
        <Button label={t("driveUploadNow")} onPress={uploadNow} disabled={progress.running} style={styles.left} />
      ) : null}
      {bookIds.length > 0 ? (
        <Link label={t("driveFreeAll")} onPress={() => askFreeUp(lang, bookIds.filter((id) => id !== downloadingBook()))} />
      ) : null}
      <Link
        label={t("driveSignOut")}
        onPress={() =>
          Alert.alert(t("driveSignOut"), t("driveSignOutConfirm"), [
            { text: t("cancel"), style: "cancel" },
            { text: t("driveSignOut"), onPress: () => void signOut() },
          ])
        }
      />
    </Card>
  );
}

const styles = StyleSheet.create({
  left: { alignSelf: "flex-start" },
  switchRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  switchLabel: { flex: 1, fontFamily: font.mono, fontSize: size.body, color: color.text },
});
