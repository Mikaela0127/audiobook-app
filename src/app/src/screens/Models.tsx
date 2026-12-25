// The model that labels who speaks: choosing one, its API keys (several per service, one in
// use), the user's own model, and a test. Everything is kept on the laptop. A key typed
// here goes there and nowhere else: it is not stored on the phone, never comes back, and
// leaves the field once it is saved or another service is shown.
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  type TextInputProps,
} from "react-native";

import { api, HttpError } from "../api";
import { hasKey, useI18n } from "../i18n";
import {
  bookCost,
  chosenModel,
  customChanged,
  customForm,
  keyName,
  OWN_MODEL,
  ranked,
  readCustom,
  serviceOf,
  type CustomForm,
} from "../models";
import { errorText, isUnauthorised, useNav } from "../nav";
import { font, makeStyles, space } from "../theme";
import type { ModelChoice, ModelKey, ModelStatus } from "../types";
import { Body, Button, Card, CardHead, CheckRow, Field, IconButton, Link, Loading, Muted, PageError, PageHead, Segmented, Warn } from "../ui";
import { useRemote } from "../useRemote";

const TEST_TIMEOUT_MS = 320_000; // the laptop gives the user's own model up to 300 s

export function ModelsScreen() {
  const styles = useStyles();
  const { t, lang } = useI18n();
  const nav = useNav();
  const backLabel = t(nav.below?.name === "production" ? "backBook" : "backMe");
  // The answer to the last change, and how many there were before what was loaded was asked
  // for: a change that was made meanwhile is newer.
  const [answer, setAnswer] = useState<{ status: ModelStatus; change: number } | null>(null);
  const changes = useRef(0);
  const remote = useRemote<{ status: ModelStatus; change: number }>(
    async () => {
      const change = changes.current;
      return { status: await api<ModelStatus>("/api/models"), change };
    },
    [],
    { onUnauthorised: nav.unpaired },
  );
  const newest = answer && (!remote.data || answer.change > remote.data.change) ? answer : remote.data;
  const status = newest?.status;

  if (remote.loading && !status) return <Loading />;
  if (!status) {
    // A laptop older than this page has no such address.
    const old = remote.error instanceof HttpError && remote.error.status === 404;
    return (
      <PageError
        back={backLabel}
        onBack={nav.pop}
        message={old ? t("modelsOldLaptop") : errorText(lang, remote.error)}
        retry={t("retry")}
        onRetry={remote.reload}
      />
    );
  }
  return (
    <ScrollView
      contentContainerStyle={styles.page}
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets // iOS scrolls only a one-line field clear of the keyboard by itself
      refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
    >
      <PageHead back={backLabel} onBack={nav.pop} title={t("modelsTitle")} />
      {remote.error ? (
        <>
          <Warn>{errorText(lang, remote.error)}</Warn>
          <Button label={t("retry")} onPress={remote.reload} style={styles.left} />
        </>
      ) : null}
      <Models
        status={status}
        setStatus={(s) => setAnswer({ status: s, change: ++changes.current })}
        reload={remote.reload}
      />
    </ScrollView>
  );
}

type Message = { text: string; ok?: boolean };

function Models({
  status,
  setStatus,
  reload,
}: {
  status: ModelStatus;
  setStatus: (s: ModelStatus) => void;
  reload: () => Promise<void>;
}) {
  const styles = useStyles();
  const { t, lang } = useI18n();
  const nav = useNav();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [ownOpen, setOwnOpen] = useState(false); // "own model" picked, not set up yet
  const [form, setForm] = useState<CustomForm | null>(null); // unsaved changes to it
  const running = useRef(false);

  const opening = ownOpen && !status.custom;
  const m = opening ? null : chosenModel(status);
  const showForm = opening || m?.provider === "custom";
  // A key or a test is for the saved settings, not for what is being typed.
  const unsaved = opening || (showForm && customChanged(form, status.custom));
  // Another model was chosen on the laptop: what was typed here is not for next time.
  useEffect(() => {
    if (!showForm) setForm(null);
  }, [showForm]);
  const service = serviceOf(status, m);
  const keys = m ? status.keys[m.provider] : [];

  // One request at a time; false when it failed (and the message says why).
  const run = async (work: () => Promise<Message | null>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await work());
      return true;
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else {
        setMessage({ text: errorText(lang, err) });
        reload(); // the laptop may have it, or something else was changed there
      }
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const change = (path: string, body: unknown, done: (s: ModelStatus) => string | null) =>
    run(async () => {
      const next = await api<ModelStatus>(path, { method: "POST", body });
      setStatus(next);
      const text = done(next);
      return text === null ? null : { text, ok: true };
    });

  const choose = (choice: ModelChoice) => {
    // Only once it is done: when it fails, the form stays as it was typed.
    change("/api/models/choose", { provider: choice.provider, id: choice.id }, () => {
      setOwnOpen(false);
      setForm(null);
      return null;
    });
  };
  const saveOwn = async () => {
    const read = readCustom(form ?? customForm(status.custom), Platform.OS === "ios");
    if ("error" in read) return setMessage({ text: t("err." + read.error) });
    const saved = await change("/api/models/custom", read.body, (s) =>
      t((s.keys.custom ?? []).some((k) => k.active) ? "customSavedKey" : "customSaved"),
    );
    if (saved) setForm(null);
  };
  const test = () =>
    m &&
    run(async () => {
      setMessage({ text: t("modelTesting", { name: m.name }), ok: true });
      const { error } = await api<{ error: string | null }>("/api/models/test", {
        method: "POST",
        body: { provider: m.provider, id: m.id },
        timeoutMs: TEST_TIMEOUT_MS,
      });
      if (!error) return { text: t("modelWorks", { name: m.name }), ok: true };
      if (error === "no_key") reload(); // deleted elsewhere
      const why = hasKey("model." + error) ? "model." + error : "model.bad_request";
      return { text: t(why, { provider: m.provider_name }) };
    });

  const note = "modelNote." + (m ? m.id : "custom");
  const privacy = "privacy." + (m ? m.provider : "custom");
  return (
    <>
      <Card>
        <CardHead title={t("modelTitle")} />
        <Muted>{t("modelHelp")}</Muted>
        <View accessibilityRole="radiogroup" style={styles.list}>
          {ranked(status.choices).map((c) => (
            <Choice
              key={c.key}
              on={c.key === m?.key}
              label={c.name}
              detail={[
                c.accuracy
                  ? `${t("costAccuracy")} ${c.accuracy[0]}% (${t("accuracyHard", { percent: c.accuracy[1] })})`
                  : t("accuracyNone"),
                bookCost(t, c),
              ]}
              onPress={() => choose(c)}
              disabled={busy}
            />
          ))}
          {!status.custom ? (
            <Choice
              key={OWN_MODEL}
              on={opening}
              label={t("customNew")}
              onPress={() => {
                setMessage(null);
                setOwnOpen(true);
              }}
              disabled={busy}
            />
          ) : null}
        </View>
        {hasKey(note) ? <Muted>{t(note)}</Muted> : null}
        {hasKey(privacy) ? <Muted>{t(privacy)}</Muted> : null}
      </Card>
      {showForm ? (
        <OwnModel form={form ?? customForm(status.custom)} setForm={setForm} save={saveOwn} busy={busy} />
      ) : null}
      {message ? message.ok ? <Body style={styles.good}>{message.text}</Body> : <Warn>{message.text}</Warn> : null}
      {m ? (
        <Card>
          <CardHead
            title={t("keysTitle", { provider: m.provider_name })}
            action={
              <Button small label={t("modelTest")} onPress={() => void test()} disabled={busy || unsaved || !keys.some((k) => k.active)} />
            }
          />
          {keys.length === 0 ? <Warn>{t("keyNone")}</Warn> : null}
          {keys.length > 0 && !keys.some((k) => k.active) ? <Warn>{t("keyPick")}</Warn> : null}
          <View accessibilityRole="radiogroup">
            {keys.map((k) => (
              <KeyRow
                key={k.id}
                k={k}
                provider={m.provider_name}
                busy={busy}
                use={() => change(`/api/models/keys/${k.id}/use`, undefined, () => t("keyUsed", { name: keyName(t, k) }))}
                remove={() => change(`/api/models/keys/${k.id}/delete`, undefined, () => t("keyDeleted"))}
              />
            ))}
          </View>
          {/* Keyed by service: a key typed for one is never saved for another. */}
          <NewKey
            key={service}
            first={keys.length === 0}
            busy={busy || unsaved}
            add={(key, name) =>
              change(
                "/api/models/keys",
                { provider: m.provider, key, name, ...(m.provider === "custom" ? { url: status.custom?.url } : {}) },
                () => t("keyAddedNow"),
              )
            }
          />
          <Muted>{t("keysHelp")}</Muted>
        </Card>
      ) : null}
      <Card>
        <CardHead title={t("costTitle")} />
        <Muted>{t("accuracyHelp")}</Muted>
        <Muted>{t("costHelp")}</Muted>
      </Card>
    </>
  );
}

/** One of several, in a list. */
function Choice(props: { on: boolean; label: string; detail?: (string | null)[]; onPress: () => void; disabled: boolean }) {
  const styles = useStyles();
  return <CheckRow role="radio" style={styles.choice} {...props} />;
}

function KeyRow({
  k,
  provider,
  busy,
  use,
  remove,
}: {
  k: ModelKey;
  provider: string;
  busy: boolean;
  use: () => void;
  remove: () => void;
}) {
  const styles = useStyles();
  const { t, lang } = useI18n();
  const name = keyName(t, k);
  return (
    <View style={styles.key}>
      <CheckRow
        role="radio"
        on={k.active}
        label={name}
        detail={[k.added ? t("keyAdded", { date: new Date(k.added).toLocaleDateString(lang) }) : null]}
        onPress={use}
        disabled={busy}
        style={styles.flex}
      />
      <IconButton
        bare
        danger
        icon="trash"
        drawn={36}
        label={`${t("keyDelete")}: ${name}`}
        disabled={busy}
        onPress={() =>
          Alert.alert(t("keyDelete"), t("keyDeleteConfirm", { name, provider }), [
            { text: t("cancel"), style: "cancel" },
            { text: t("keyDelete"), style: "destructive", onPress: remove },
          ])
        }
      />
    </View>
  );
}

function NewKey({
  first,
  busy,
  add,
}: {
  first: boolean;
  busy: boolean;
  add: (key: string, name: string) => Promise<boolean>;
}) {
  const styles = useStyles();
  const { t } = useI18n();
  const [open, setOpen] = useState(first);
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  if (!open) return <Button small icon="add" label={t("keyAdd")} onPress={() => setOpen(true)} style={styles.left} />;
  return (
    <>
      <Input label={t("keyValue")} value={key} onChangeText={setKey} maxLength={600} secureTextEntry editable={!busy} />
      <Input label={t("keyName")} value={name} onChangeText={setName} maxLength={40} editable={!busy} />
      <Button
        kind="primary"
        label={t("keySave")}
        disabled={busy || !key.trim()}
        onPress={async () => {
          if (!(await add(key.trim(), name))) return;
          setKey("");
          setName("");
          setOpen(false);
        }}
      />
    </>
  );
}

function OwnModel({
  form,
  setForm,
  save,
  busy,
}: {
  form: CustomForm;
  setForm: (f: CustomForm) => void;
  save: () => Promise<void>;
  busy: boolean;
}) {
  const { t } = useI18n();
  const [more, setMore] = useState(false);
  const field = (name: keyof CustomForm, label: string, extra: TextInputProps = {}) => (
    <Input label={t(label)} value={form[name]} onChangeText={(v) => setForm({ ...form, [name]: v })} editable={!busy} {...extra} />
  );
  const number: TextInputProps = { keyboardType: "decimal-pad", maxLength: 12 };
  return (
    <Card>
      <Muted>{t("customFormat")}</Muted>
      <Segmented
        role="radio"
        label={t("customFormat")}
        items={[
          { key: "chat", label: "OpenAI" },
          { key: "messages", label: "Claude" },
        ]}
        value={form.format}
        onChange={(format) => setForm({ ...form, format })}
        disabled={busy}
      />
      <Muted>{t(form.format === "chat" ? "customFormatChat" : "customFormatMessages")}</Muted>
      {field("url", "customUrl", { keyboardType: "url", maxLength: 300, placeholder: "https://api.example.com/v1" })}
      <Muted>{t("customUrlHelp")}</Muted>
      {field("model", "customModel", { maxLength: 120, placeholder: "deepseek-chat" })}
      {field("name", "customName", { maxLength: 40 })}
      {more ? (
        <>
          {field("temperature", "customTemperature", number)}
          {field("max_tokens", "customMaxTokens", number)}
          {field("chunk_chars", "customChunk", { ...number, placeholder: "8000" })}
          {field("timeout", "customTimeout", { ...number, placeholder: "300" })}
          {field("fields", "customFields", { multiline: true, maxLength: 2000, placeholder: '{"reasoning_effort": "low"}' })}
          <Muted>{t("customFieldsHelp")}</Muted>
          {field("price_in", "customPriceIn", number)}
          {field("price_out", "customPriceOut", number)}
          <Muted>{t("customCurrency")}</Muted>
          <Segmented
            role="radio"
            label={t("customCurrency")}
            items={[
              { key: "USD", label: "USD $" },
              { key: "CNY", label: "CNY ¥" },
            ]}
            value={form.currency}
            onChange={(currency) => setForm({ ...form, currency })}
            disabled={busy}
          />
        </>
      ) : (
        <Link label={t("customMore")} onPress={() => setMore(true)} />
      )}
      <Button kind="primary" label={t("customSave")} onPress={save} disabled={busy} />
    </Card>
  );
}

/** A field for what is neither a word nor a password of this phone's: nothing corrects or keeps it. */
function Input(input: { label: string } & TextInputProps) {
  const styles = useStyles();
  return (
    <Field
      autoCapitalize="none"
      autoCorrect={false}
      autoComplete="off"
      importantForAutofill="no"
      textContentType={input.secureTextEntry ? "oneTimeCode" : "none"} // iOS: no offer to save a key as a password
      {...input}
      style={styles.input}
    />
  );
}

const useStyles = makeStyles(({ color }) => ({
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  choice: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.border },
  good: { color: color.accentInk },
  key: { flexDirection: "row", alignItems: "center", gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.border },
  flex: { flex: 1 },
  input: { fontFamily: font.mono },
}));
