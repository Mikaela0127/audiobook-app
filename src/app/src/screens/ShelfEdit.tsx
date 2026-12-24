// The shelf's small editors: a form in a card over the page (rename a book and set its
// author, name a group) and the group editor (new, rename, move up or down, delete). Each
// change goes to the laptop at once; the shelf reloads afterwards.
import { useState } from "react";
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { useSwipeCloses } from "../back";
import { useI18n } from "../i18n";
import { errorText, isUnauthorised, useNav } from "../nav";
import { addGroup, deleteGroup, orderGroups, renameGroup } from "../shelfApi";
import { MAX_GROUP_NAME } from "../shelfdata";
import { base, color, radius, space } from "../theme";
import type { ShelfGroup } from "../types";
import { Button, Muted, OverKeyboard, Warn } from "../ui";

export type FormField = { key: string; label: string; value: string; placeholder?: string; maxLength?: number };

/**
 * A form in a card over the page. `submit` gets the typed values; when it throws, the
 * error shows in the card and the form stays open.
 */
export function FormSheet({
  title,
  fields,
  submit,
  onClose,
}: {
  title: string;
  fields: FormField[];
  submit: (values: Record<string, string>) => Promise<void>;
  onClose: () => void;
}) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.key, f.value])),
  );
  const [error, setError] = useState("");
  useSwipeCloses(onClose);
  async function save() {
    setError("");
    try {
      await submit(values);
      onClose();
    } catch (err) {
      if (isUnauthorised(err)) {
        onClose();
        nav.unpaired();
      } else setError(errorText(lang, err));
    }
  }
  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <Pressable style={styles.back} onPress={onClose} accessibilityLabel={t("cancel")} />
      <OverKeyboard style={styles.center}>
        <View style={styles.card}>
          <Text style={base.h3} accessibilityRole="header">
            {title}
          </Text>
          {fields.map((f, i) => (
            <View key={f.key} style={styles.field}>
              <Text style={base.meta}>{f.label}</Text>
              <TextInput
                value={values[f.key]}
                onChangeText={(v) => setValues((old) => ({ ...old, [f.key]: v }))}
                placeholder={f.placeholder}
                placeholderTextColor={color.muted}
                maxLength={f.maxLength}
                autoFocus={i === 0}
                style={styles.input}
                accessibilityLabel={f.label}
              />
            </View>
          ))}
          {error ? <Warn>{error}</Warn> : null}
          <View style={styles.buttons}>
            <Button label={t("cancel")} onPress={onClose} />
            <Button kind="primary" label={t("shelfSave")} onPress={save} />
          </View>
        </View>
      </OverKeyboard>
    </Modal>
  );
}

/** The group editor: the groups in their order, each with move, rename and delete. */
export function GroupsSheet({
  groups,
  onChanged,
  onClose,
}: {
  groups: ShelfGroup[];
  onChanged: () => void;
  onClose: () => void;
}) {
  const { t, lang } = useI18n();
  const nav = useNav();
  const [list, setList] = useState(groups);
  const [form, setForm] = useState<{ group: ShelfGroup | null } | null>(null);
  const [error, setError] = useState("");
  async function run(op: () => Promise<ShelfGroup[]>) {
    setError("");
    try {
      setList(await op());
      onChanged();
    } catch (err) {
      if (isUnauthorised(err)) {
        onClose();
        nav.unpaired();
      } else setError(errorText(lang, err));
    }
  }
  useSwipeCloses(onClose);
  const move = (i: number, delta: -1 | 1) => {
    const ids = list.map((g) => g.id);
    [ids[i], ids[i + delta]] = [ids[i + delta], ids[i]];
    run(() => orderGroups(ids));
  };
  return (
    <Modal transparent animationType="slide" visible onRequestClose={onClose}>
      <Pressable style={styles.back} onPress={onClose} accessibilityLabel={t("cancel")} />
      <View style={styles.sheet}>
        <Text style={base.h3} accessibilityRole="header">
          {t("shelfGroups")}
        </Text>
        <Muted>{t("shelfGroupsHelp")}</Muted>
        {error ? <Warn>{error}</Warn> : null}
        <ScrollView style={styles.list}>
          {list.length === 0 ? <Muted>{t("shelfNoGroups")}</Muted> : null}
          {list.map((g, i) => (
            <View key={g.id} style={styles.row}>
              <Text style={[base.body, styles.flex]} numberOfLines={1}>
                {g.name}
              </Text>
              <Small label="↑" hint={t("shelfMoveUp")} disabled={i === 0} onPress={() => move(i, -1)} />
              <Small label="↓" hint={t("shelfMoveDown")} disabled={i === list.length - 1} onPress={() => move(i, 1)} />
              <Small label={t("shelfRename")} onPress={() => setForm({ group: g })} />
              <Small
                label={t("remove")}
                danger
                onPress={() =>
                  Alert.alert(t("shelfGroupDelete"), t("shelfGroupDeleteConfirm", { name: g.name }), [
                    { text: t("cancel"), style: "cancel" },
                    { text: t("remove"), style: "destructive", onPress: () => run(() => deleteGroup(g.id)) },
                  ])
                }
              />
            </View>
          ))}
        </ScrollView>
        <View style={styles.buttons}>
          <Button label={t("shelfGroupNew")} onPress={() => setForm({ group: null })} />
          <Button kind="primary" label={t("shelfDone")} onPress={onClose} />
        </View>
      </View>
      {form ? (
        <FormSheet
          title={form.group ? t("shelfGroupRename") : t("shelfGroupNew")}
          fields={[{ key: "name", label: t("shelfGroupName"), value: form.group?.name ?? "", maxLength: MAX_GROUP_NAME }]}
          submit={async ({ name }) => {
            const g = form.group;
            setList(await (g ? renameGroup(g.id, name) : addGroup(name)));
            onChanged();
          }}
          onClose={() => setForm(null)}
        />
      ) : null}
    </Modal>
  );
}

/** A small text button in a row. */
export function Small({
  label,
  hint,
  onPress,
  disabled,
  danger,
}: {
  label: string;
  hint?: string;
  onPress: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={hint ?? label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      style={({ pressed }) => [styles.small, pressed && styles.pressed, disabled && styles.off]}
    >
      <Text style={[base.muted, danger && { color: color.warn }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  back: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(36, 34, 41, 0.28)" },
  center: { flex: 1, justifyContent: "center", padding: space.page },
  card: { gap: 10, padding: space.page, borderRadius: radius.control, backgroundColor: color.surface },
  field: { gap: 4 },
  input: {
    ...base.input,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: radius.inner,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.background,
  },
  buttons: { flexDirection: "row", justifyContent: "flex-end", gap: 10, marginTop: 6 },
  sheet: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    maxHeight: "80%",
    gap: 8,
    paddingHorizontal: space.page,
    paddingTop: 18,
    paddingBottom: 28,
    backgroundColor: color.surface,
    borderTopLeftRadius: radius.control,
    borderTopRightRadius: radius.control,
  },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  flex: { flex: 1 },
  small: { paddingHorizontal: 8, paddingVertical: 6, borderRadius: radius.inner, backgroundColor: color.control },
  pressed: { opacity: 0.7 },
  off: { opacity: 0.35 },
});
