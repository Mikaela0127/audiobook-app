// Pairing: scan the QR code the laptop shows (https://<laptop>:8443/#pair=<token>), or
// type the address and the token. The token is checked with the laptop before it is kept.
import { CameraView, useCameraPermissions } from "expo-camera";
import { useRef, useState } from "react";
import { Alert, Modal, Platform, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { HttpError, pair } from "../api";
import { useI18n } from "../i18n";
import { normaliseServer, parsePairLink, TOKEN_RE, type Pairing } from "../pairing";
import { base, color, font, radius, space } from "../theme";
import { Body, Button, Muted, Title, Warn } from "../ui";

// The laptop's address may be set at build time (scripts/local.env); the QR code carries it anyway.
const DEFAULT_SERVER = process.env.EXPO_PUBLIC_DEFAULT_SERVER ?? "";
const EMPTIED_MS = 100; // long enough for the emptied field to be drawn

export function PairScreen({ onPaired }: { onPaired: () => void }) {
  const { t } = useI18n();
  const [server, setServer] = useState(DEFAULT_SERVER);
  const [token, setToken] = useState("");
  const [message, setMessage] = useState("");
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const handled = useRef(false);
  const busy = useRef(false);
  const [pairing, setPairing] = useState(false);
  const [leaving, setLeaving] = useState(false); // iOS: paired, the page goes next

  async function tryPair(p: Pairing) {
    if (busy.current) return;
    busy.current = true;
    setPairing(true);
    setMessage("");
    try {
      await pair(p);
      setToken("");
      if (Platform.OS === "ios") {
        // iOS offers to save a password when a filled-in password field goes with its page.
        // So the field is emptied and made an ordinary one first, and the page goes after that.
        setLeaving(true);
        await new Promise((resolve) => setTimeout(resolve, EMPTIED_MS));
      }
      onPaired();
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 0;
      setMessage(
        status === 401
          ? t("pairWrong")
          : status === 429
            ? t("pairWait")
            : err instanceof HttpError && err.code === "network"
              ? t("err.network")
              : t("pairFailed"),
      );
    } finally {
      busy.current = false;
      setPairing(false);
    }
  }

  /** A scanned code names the server: show it before the token goes there. */
  function confirmScanned(p: Pairing) {
    Alert.alert(t("pairConfirmTitle"), t("pairConfirm", { server: p.server }), [
      { text: t("cancel"), style: "cancel" },
      {
        text: t("pairButton"),
        onPress: () => {
          setServer(p.server);
          tryPair(p);
        },
      },
    ]);
  }

  async function submit() {
    const s = normaliseServer(server);
    if (!s) return setMessage(t("pairBadServer"));
    const tok = token.trim();
    if (!TOKEN_RE.test(tok)) return setMessage(t("pairWrong"));
    await tryPair({ server: s, token: tok });
  }

  async function scan() {
    setMessage("");
    const p = permission?.granted ? permission : await requestPermission();
    if (!p.granted) return setMessage(t("pairCamera"));
    handled.current = false;
    setScanning(true);
  }

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
        <Title meta={t("appTitle")}>{t("pairTitle")}</Title>
        <Body>{t("pairIntroApp")}</Body>
        <Button kind="primary" label={t("pairScan")} onPress={scan} disabled={pairing} style={styles.scan} />
        <View style={styles.field}>
          <Muted>{t("pairServer")}</Muted>
          <TextInput
            value={server}
            onChangeText={setServer}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="https://<laptop>.ts.net:8443"
            placeholderTextColor={color.muted}
            style={styles.input}
          />
        </View>
        <View style={styles.field}>
          <Muted>{t("pairToken")}</Muted>
          <TextInput
            value={token}
            onChangeText={setToken}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry={!leaving}
            importantForAutofill="no"
            style={styles.input}
          />
        </View>
        <Button label={t("pairButton")} onPress={submit} disabled={!token.trim() || pairing} />
        {message ? <Warn>{message}</Warn> : null}
      </ScrollView>
      <Modal visible={scanning} animationType="slide" onRequestClose={() => setScanning(false)}>
        <View style={styles.cameraBox}>
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={({ data }) => {
              if (handled.current) return;
              handled.current = true;
              setScanning(false);
              const p = parsePairLink(data);
              if (!p) setMessage(t("pairBadLink"));
              else confirmScanned(p);
            }}
          />
          <SafeAreaView style={styles.cameraBar}>
            <Button label={t("cancel")} onPress={() => setScanning(false)} />
          </SafeAreaView>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.background },
  page: { padding: space.page, gap: space.gap },
  scan: { alignSelf: "flex-start", marginVertical: 6 },
  field: { gap: 6 },
  input: {
    ...base.input,
    fontFamily: font.mono,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radius.inner,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.surface,
  },
  cameraBox: { flex: 1, backgroundColor: "#000" },
  cameraBar: { position: "absolute", left: 0, right: 0, bottom: 0, alignItems: "center", padding: 24 },
});
