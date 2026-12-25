// The shelf's small editors: a form in a card over the page (rename a book and set its
// author, name a group) and the group editor (new, rename, move up or down, delete). Each
// change goes to the laptop at once; the shelf reloads afterwards.
import { useState } from "react";
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useSwipeCloses } from "../back";
import { useI18n } from "../i18n";
import { errorText, isUnauthorised, useNav } from "../nav";
import { addGroup, deleteGroup, orderGroups, renameGroup } from "../shelfApi";
import { MAX_GROUP_NAME } from "../shelfdata";
import { makeStyles, radius, space, useTheme } from "../theme";
import type { ShelfGroup } from "../types";
import { Button, Field, IconButton, Muted, OverKeyboard, Warn } from "../ui";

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
  const styles = useStyles();
  const { base } = useTheme();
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
    <Modal transparent statusBarTranslucent animationType="fade" visible onRequestClose={onClose}>
      <Pressable style={styles.back} onPress={onClose} accessibilityLabel={t("cancel")} />
      <OverKeyboard style={styles.center}>
        <View style={styles.card}>
          <Text style={base.h3} accessibilityRole="header">
            {title}
          </Text>
          {fields.map((f, i) => (
            <Field
              key={f.key}
              label={f.label}
              value={values[f.key]}
              onChangeText={(v) => setValues((old) => ({ ...old, [f.key]: v }))}
              placeholder={f.placeholder}
              maxLength={f.maxLength}
              autoFocus={i === 0}
            />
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
  const styles = useStyles();
  const { base } = useTheme();
  const { t, lang } = useI18n();
  const nav = useNav();
  const { bottom } = useSafeAreaInsets();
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
    <Modal transparent statusBarTranslucent animationType="slide" visible onRequestClose={onClose}>
      <Pressable style={styles.above} onPress={onClose} accessibilityLabel={t("cancel")} />
      <View style={[styles.sheet, { paddingBottom: Math.max(space.page, bottom) }]}>
        <Text style={base.h3} accessibilityRole="header">
          {t("shelfGroups")}
        </Text>
        <Muted>{t("shelfGroupsHelp")}</Muted>
        {error ? <Warn>{error}</Warn> : null}
        <ScrollView style={styles.list}>
          {list.length === 0 ? <Muted style={styles.none}>{t("shelfNoGroups")}</Muted> : null}
          {list.map((g, i) => (
            <View key={g.id} style={styles.row}>
              <Text style={[base.body, styles.flex]} numberOfLines={1}>
                {g.name}
              </Text>
              <IconButton bare icon="arrowUp" drawn={36} label={`${t("shelfMoveUp")}: ${g.name}`} disabled={i === 0} onPress={() => move(i, -1)} />
              <IconButton bare icon="arrowDown" drawn={36} label={`${t("shelfMoveDown")}: ${g.name}`} disabled={i === list.length - 1} onPress={() => move(i, 1)} />
              <IconButton bare icon="edit" drawn={36} label={`${t("shelfRename")}: ${g.name}`} onPress={() => setForm({ group: g })} />
              <IconButton
                bare
                danger
                icon="trash"
                drawn={36}
                label={`${t("remove")}: ${g.name}`}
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

const useStyles = makeStyles(({ color }) => ({
  back: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: color.scrim },
  center: { flex: 1, justifyContent: "center", padding: space.page },
  card: {
    gap: 10,
    padding: space.page,
    borderRadius: radius.surface,
    borderWidth: 1,
    borderColor: color.sheetEdge,
    backgroundColor: color.surface,
  },
  buttons: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 10, marginTop: 6 },
  // As the menus of ui.tsx (ActionSheet): the page's dimness goes on under the round corners.
  above: { flex: 1, marginBottom: -radius.surface, backgroundColor: color.scrim },
  sheet: {
    maxHeight: "80%",
    gap: 8,
    paddingHorizontal: space.page,
    paddingTop: space.page,
    borderTopWidth: 1,
    borderColor: color.sheetEdge,
    backgroundColor: color.surface,
    borderTopLeftRadius: radius.surface,
    borderTopRightRadius: radius.surface,
  },
  none: { paddingVertical: 14 },
  list: { flexGrow: 0, flexShrink: 1, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 48,
    paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  flex: { flex: 1 },
}));
