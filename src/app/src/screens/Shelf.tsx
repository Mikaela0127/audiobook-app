// The shelf, the first screen: the continue card, search, group tabs, order and view, and
// the books as a list or a grid of covers. Tapping a book opens the reader at its reading
// place; a long press opens its menu (details, listen, downloads, pin, group, rename,
// cover, delete, making the audiobook). "Select" edits several books at once; in the
// manual order "Arrange" moves books up and down. "+" imports a book file. The arrangement
// lives on the laptop, so every change to it needs the laptop. The list kept on the phone
// shows at once and stays when the laptop cannot be reached; when it can, every book's
// text, cast, position and cover are brought up to date in the background.
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
} from "react-native";

import { api, HttpError, rawFetch } from "../api";
import { localCover, syncCovers } from "../covers";
import {
  changed,
  download,
  downloadAwake,
  localBooks,
  localFullBook,
  missing,
  onLocalChange,
  playableIndexes,
  removeAudio,
  removeBook,
  saveBook,
  stopDownloading,
  useDownloads,
  type BookSnapshot,
} from "../downloads";
import { askFreeUp, useCloudSignedIn } from "../cloud";
import { playable } from "../format";
import { useI18n } from "../i18n";
import { importHeaders, IMPORT_TYPES, MAX_IMPORT_BYTES } from "../importing";
import { errorText, isNetwork, isUnauthorised, useNav } from "../nav";
import { getPlayerState, resume, stop } from "../player";
import { getPosition } from "../positions";
import {
  continueEntry,
  coverColour,
  isNew,
  lastRead,
  newAudio,
  percent,
  progressOf,
  searchEntries,
  SHELF_SORTS,
  sortEntries,
  DEFAULT_PREFS,
  type ShelfEntry,
  type ShelfPrefs,
  type ShelfSort,
} from "../shelf";
import { deleteBook, removeCover, setOrder, setShelf, uploadCover, type ShelfChanges } from "../shelfApi";
import {
  allPinned,
  coverVersion,
  groupOf,
  groupTabs,
  inTab,
  isImage,
  MAX_AUTHOR,
  MAX_COVER_BYTES,
  moveInOrder,
  titleChanges,
  toggleAll,
  validGroups,
  validTab,
  type GroupTab,
} from "../shelfdata";
import { getOpened, getShelfPrefs, onOpened, setShelfPrefs } from "../shelfStore";
import { localGroups, localLibrary, localTextVersion, saveLibrary, syncBooks } from "../store";
import { studioBusy } from "../studio";
import { base, color, font, radius, space } from "../theme";
import type { Book, BookSummary, Chapter, ShelfGroup } from "../types";
import {
  ActionSheet,
  Body,
  Button,
  Card,
  Loading,
  Muted,
  Progress,
  Segmented,
  Title,
  Warn,
  type SheetAction,
} from "../ui";
import { useRemote } from "../useRemote";
import { useChapterName } from "./Book";
import { FormSheet, GroupsSheet, Small } from "./ShelfEdit";
import { summaryStage, useStageText } from "./Studio";

type Data = { books: BookSummary[]; groups: ShelfGroup[] };

/** The list kept on the phone; before 0.2 only downloaded books left a trace. */
async function cachedBooks(): Promise<Data | null> {
  const books =
    (await localLibrary()) ??
    (await localBooks()).map(({ book }) => ({
      id: book.id,
      title: book.title,
      chapter_count: book.chapters.length,
      stage: "uploaded",
    }));
  return books.length > 0 ? { books, groups: await localGroups() } : null;
}

/** What the phone holds for a book besides the list. */
type Local = { snapshot: BookSnapshot | null; downloaded: number; text: boolean };
type Entry = ShelfEntry & { local: Local };
type Places = Map<string, { chapter: number; updated: number }>;
// checking: the book's details are still being fetched; the download entries follow.
type Menu = { entry: Entry; full: Book | null; stale: Chapter[]; checking: boolean };
// The sheets that follow a menu choice: a group for some books, a book's cover, its names.
type Sheet = { kind: "group"; ids: string[] } | { kind: "cover"; entry: Entry } | { kind: "names"; entry: Entry } | { kind: "groups" };

// The shelf is mounted anew on every return to it: what it read last time shows at once
// instead of a moment of wrong labels and order. `ids` is the list the local reads were for.
const kept: {
  ids: string | null;
  local: Map<string, Local>;
  places: Places;
  opened: Record<string, number> | null;
  prefs: ShelfPrefs | null;
  tab: GroupTab;
  covers: Map<string, string>;
} = {
  ids: null,
  local: new Map(),
  places: new Map(),
  opened: null,
  prefs: null,
  tab: "all",
  covers: new Map(),
};

export function ShelfScreen() {
  const { t, fmt, lang } = useI18n();
  const nav = useNav();
  const chapterName = useChapterName();
  const stageText = useStageText();
  const remote = useRemote<Data>(
    async () => {
      const data = await api<{ books: BookSummary[]; groups?: unknown }>("/api/books");
      return { books: data.books, groups: validGroups(data.groups) };
    },
    [],
    {
      onUnauthorised: nav.unpaired,
      cache: { read: cachedBooks, write: ({ books, groups }) => saveLibrary(books, groups) },
    },
  );
  const [upload, setUpload] = useState("");
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState("");
  const [query, setQuery] = useState("");
  const [prefs, setPrefs] = useState<ShelfPrefs | null>(kept.prefs);
  const [sorting, setSorting] = useState(false);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [localFor, setLocalFor] = useState<string | null>(kept.ids);
  const [local, setLocal] = useState<Map<string, Local>>(kept.local);
  const [positions, setPositions] = useState<Places>(kept.places);
  const [opened, setOpened] = useState<Record<string, number> | null>(kept.opened);
  const [gridWidth, setGridWidth] = useState(0);
  const [tab, setTabState] = useState<GroupTab>(kept.tab);
  const [covers, setCovers] = useState<Map<string, string>>(kept.covers);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [selected, setSelected] = useState<Set<string> | null>(null); // null: not selecting
  const [arranging, setArranging] = useState(false);
  const [order, setOrderOverride] = useState<string[] | null>(null); // a move under way
  const [working, setWorking] = useState(false); // a batch or a delete under way
  const [batchOpen, setBatchOpen] = useState(false);
  const downloads = useDownloads();
  const signedIn = useCloudSignedIn(); // "Free up space"
  const shown = useRef(true);
  const localSeq = useRef(0);
  const menuSeq = useRef(0);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const offline = isNetwork(remote.error);
  // Only with the laptop's own answer: an upload or a download needs it.
  const live = Boolean(remote.data && !remote.cached && !remote.error);
  const books = remote.data?.books;
  const groups = useMemo(() => remote.data?.groups ?? [], [remote.data]);
  const fresh = remote.data && !remote.cached ? remote.data.books : null;
  const shownTab = validTab(tab, groups);
  const setTab = (next: GroupTab) => {
    kept.tab = next;
    setTabState(next);
  };

  useEffect(() => {
    getShelfPrefs().then(
      (p) => {
        kept.prefs ??= p; // a choice made meanwhile wins
        if (shown.current) setPrefs(kept.prefs);
      },
      () => {},
    );
    const refresh = () =>
      getOpened().then(
        (o) => {
          kept.opened = o;
          if (shown.current) setOpened(o);
        },
        () => {},
      );
    refresh();
    return onOpened(refresh);
  }, []);
  const choose = (next: ShelfPrefs) => {
    kept.prefs = next;
    setPrefs(next);
    setShelfPrefs(next);
  };
  const shelf = prefs ?? DEFAULT_PREFS;

  // What the phone holds: the book copies (chapter sizes, audio), downloads, texts.
  const ids = useMemo(() => (books ?? []).map((b) => b.id).join(","), [books]);
  // Runs on every change on the phone (each downloaded chapter too): only the newest run counts.
  const readLocal = useCallback(async () => {
    const my = ++localSeq.current;
    const list = ids ? ids.split(",") : [];
    const phone = new Map((await localBooks().catch(() => [])).map((l) => [l.book.id, l]));
    const out = new Map<string, Local>();
    const places = new Map<string, { chapter: number; updated: number }>();
    for (const id of list) {
      const k = phone.get(id);
      const text = Boolean(await localTextVersion(id).catch(() => null));
      out.set(id, { snapshot: k?.book ?? null, downloaded: k?.chapters ?? 0, text });
      const pos = await getPosition(id).catch(() => null);
      if (pos) places.set(id, { chapter: pos.chapter, updated: pos.updated });
    }
    if (my !== localSeq.current || !shown.current) return;
    Object.assign(kept, { ids, local: out, places });
    setLocal(out);
    setPositions(places);
    setLocalFor(ids);
  }, [ids]);
  useEffect(() => {
    readLocal();
    return onLocalChange(readLocal);
  }, [readLocal]);
  // With the laptop's answer: every book's text, cast and position, then read them again.
  useEffect(() => {
    if (fresh) syncBooks(fresh).then(readLocal, () => {});
  }, [fresh, readLocal]);
  // Covers: the kept pictures show at once (also offline); with the laptop's answer the
  // new ones are fetched, then shown.
  const coverKey = useMemo(() => (books ?? []).map((b) => b.id + ":" + (coverVersion(b) ?? "")).join(","), [books]);
  const readCovers = useCallback(() => {
    const out = new Map<string, string>();
    for (const b of books ?? []) {
      const uri = localCover(b.id, coverVersion(b));
      if (uri) out.set(b.id, uri);
    }
    kept.covers = out;
    if (shown.current) setCovers(out);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverKey]);
  useEffect(readCovers, [readCovers]);
  useEffect(() => {
    if (fresh) syncCovers(fresh).then((changedAny) => changedAny && readCovers(), () => {});
  }, [fresh, readCovers]);

  const entries: Entry[] = useMemo(
    () =>
      (books ?? []).map((summary) => {
        const l = local.get(summary.id) ?? { snapshot: null, downloaded: 0, text: false };
        // While a move goes to the laptop, the new order shows already.
        const place = order ? order.indexOf(summary.id) : -1;
        return {
          summary: place >= 0 ? { ...summary, order: place } : summary,
          chapters: l.snapshot?.chapters ?? null,
          position: positions.get(summary.id) ?? null,
          opened: opened?.[summary.id] ?? null,
          local: l,
        };
      }),
    [books, local, positions, opened, order],
  );
  const shownEntries = useMemo(
    () => sortEntries(searchEntries(inTab(entries, shownTab, groups), query), shelf.sort, lang),
    [entries, shownTab, groups, query, shelf.sort, lang],
  );
  const manualAll = useMemo(() => sortEntries(entries, "manual", lang), [entries, lang]);
  // Moving needs every book in view: no search, the manual order.
  const canArrange = live && shelf.sort === "manual" && !query && selected === null;
  const arrangingNow = arranging && canArrange;
  const current = useMemo(() => continueEntry(entries), [entries]);

  /** The chapter to listen to: the reading place's, if it can be played from here. */
  const listenable = (e: Entry): Chapter | null => {
    const snap = e.local.snapshot;
    if (!snap || !e.position) return null;
    const c = snap.chapters.find((x) => x.index === e.position!.chapter);
    if (!c) return null;
    // On the phone, or kept only in the cloud (fetched back when played without the laptop).
    return playableIndexes(e.summary.id).has(c.index) || (live && playable(c)) ? c : null;
  };
  const canOpen = (e: Entry) => e.local.text || !offline;

  const pick = (e: Entry) =>
    setSelected((old) => {
      const next = new Set(old ?? []);
      if (next.has(e.summary.id)) next.delete(e.summary.id);
      else next.add(e.summary.id);
      return next;
    });

  function read(e: Entry) {
    setMessage("");
    if (!canOpen(e)) return setMessage(t("shelfNoTextOffline"));
    nav.push({ name: "reader", id: e.summary.id });
  }
  // Listening happens in the reader: it opens there and plays on where the voice was last
  // (the listening place; a chapter without audio there is explained in the reader).
  async function listen(e: Entry) {
    setMessage("");
    if (!listenable(e) || !e.local.snapshot) return;
    try {
      await resume(e.local.snapshot, offline);
      nav.push({ name: "reader", id: e.summary.id });
    } catch (err) {
      if (isUnauthorised(err)) nav.unpaired();
      else setMessage(errorText(lang, err));
    }
  }
  // The sheet opens at once; the download entries follow from the book's details, fetched
  // anew while the laptop answers (the copy on the phone is refreshed once per run).
  async function openMenu(e: Entry) {
    const my = ++menuSeq.current;
    const id = e.summary.id;
    setMenu({ entry: e, full: null, stale: [], checking: true });
    let full: Book | null = null;
    if (live) {
      try {
        full = await api<Book>(`/api/books/${id}`);
        saveBook(full).catch(() => {}); // the fresh details are used even if the copy is not saved
      } catch {
        full = null;
      }
    }
    full ??= await localFullBook(id).catch(() => null);
    const stale = full ? await changed(full).catch(() => []) : [];
    if (my !== menuSeq.current || !shown.current) return;
    setMenu((m) => (m && m.entry.summary.id === id ? { ...m, full, stale, checking: false } : m));
  }

  async function pickAndUpload() {
    setUpload("");
    const picked = await DocumentPicker.getDocumentAsync({
      type: IMPORT_TYPES,
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (picked.canceled || !picked.assets?.[0]) return;
    const asset = picked.assets[0];
    const file = new File(asset.uri);
    setUploading(true);
    setUpload(t("uploading"));
    try {
      if (file.size > MAX_IMPORT_BYTES) throw new HttpError(413, "too_large");
      const res = await rawFetch("/api/books", {
        read: "json",
        method: "POST",
        body: new Uint8Array(await file.arrayBuffer()),
        headers: importHeaders(asset.name),
      });
      const data = res.data;
      if (res.status === 401) return nav.unpaired();
      if (res.status < 200 || res.status >= 300) throw new HttpError(res.status, data?.error ?? null);
      setUpload("");
      await remote.reload();
      // Opens in the reader; left for another tab or the player meanwhile: it waits on the shelf.
      if (data?.id && shown.current) nav.openReader(data.id);
    } catch (err) {
      setUpload(err instanceof HttpError ? errorText(lang, err) : t("err.network"));
    } finally {
      setUploading(false);
      if (file.exists) file.delete();
    }
  }

  /** The book's state in a few words: progress, then what is new or under way. */
  const status = (e: Entry): string => {
    const parts: string[] = [];
    const progress = progressOf(e);
    if (e.summary.pinned) parts.push(t("shelfPinned"));
    if (progress !== null) parts.push(percent(progress));
    else if (isNew(e)) parts.push(t("shelfNew"));
    const p = e.summary.production;
    const stage = summaryStage(e.summary);
    if (stage && (studioBusy(stage) || stage.key === "approval")) parts.push(stageText(stage));
    else if (p && p.audio > 0) parts.push(t("shelfAudio", { done: fmt(p.audio), total: fmt(e.summary.chapter_count) }));
    if (newAudio(e)) parts.push(t("shelfNewAudio"));
    const mine = downloads?.bookId === e.summary.id ? downloads : null;
    if (mine?.running) parts.push(t("downloading", { done: fmt(mine.done), total: fmt(mine.total) }));
    else if (e.local.downloaded > 0) parts.push(t("shelfDownloaded", { n: fmt(e.local.downloaded) }));
    if (mine?.error && !mine.running) parts.push(t("downloadFailed", { error: mine.error }));
    if (!canOpen(e)) parts.push(t("shelfNoText"));
    return parts.join(" · ");
  };
  const readDate = (e: Entry) => {
    const at = lastRead(e);
    return at > 0 ? t("shelfLastRead", { date: new Date(at).toLocaleDateString(lang, { month: "short", day: "numeric" }) }) : "";
  };

  const menuActions = (m: Menu): SheetAction[] => {
    const e = m.entry;
    const id = e.summary.id;
    const out: SheetAction[] = [];
    if (canOpen(e)) out.push({ label: t("shelfRead"), onPress: () => read(e) });
    if (listenable(e)) out.push({ label: t("shelfListen"), onPress: () => listen(e) });
    out.push({ label: t("menuDetails"), onPress: () => nav.push({ name: "book", id }) });
    const busy = Boolean(downloads?.running); // one download at a time
    if (m.full && live) {
      const todo = missing(m.full);
      if (todo.length > 0)
        out.push({ label: t("downloadAll", { n: fmt(todo.length) }), disabled: busy, onPress: () => download(m.full!, todo) });
      if (m.stale.length > 0)
        out.push({
          label: t("downloadUpdate", { n: fmt(m.stale.length) }),
          disabled: busy,
          onPress: () => download(m.full!, m.stale),
        });
    }
    if (e.local.downloaded > 0 && signedIn)
      out.push({
        label: t("cloudFree"),
        disabled: downloads?.running && downloads.bookId === id,
        onPress: () => askFreeUp(lang, [id]),
      });
    if (e.local.downloaded > 0)
      out.push({
        label: t("removeDownloads"),
        danger: true,
        disabled: downloads?.running && downloads.bookId === id,
        onPress: () =>
          Alert.alert(t("removeDownloads"), t("removeConfirm", { title: e.summary.title }), [
            { text: t("cancel"), style: "cancel" },
            { text: t("remove"), style: "destructive", onPress: () => removeAudio(id) },
          ]),
      });
    const stage = summaryStage(e.summary);
    out.push({
      label: !stage || stage.key === "idle" ? t("menuMake") : t("menuStudio"),
      onPress: () => nav.openStudio(id),
    });
    // The arrangement lives on the laptop: without it these show, disabled (the note says why).
    out.push(
      {
        label: e.summary.pinned ? t("shelfUnpin") : t("shelfPin"),
        disabled: !live,
        onPress: () => edit([id], { pinned: !e.summary.pinned }),
      },
      { label: t("shelfMoveTo"), disabled: !live, onPress: () => setSheet({ kind: "group", ids: [id] }) },
      { label: t("shelfNames"), disabled: !live, onPress: () => setSheet({ kind: "names", entry: e }) },
      { label: t("shelfCover"), disabled: !live, onPress: () => setSheet({ kind: "cover", entry: e }) },
      { label: t("shelfDelete"), danger: true, disabled: !live || working, onPress: () => confirmDelete([id]) },
    );
    return out;
  };

  // --- the arrangement and deleting -------------------------------------------------------

  /** Runs changes on the laptop, then shows the list again; the first failure is reported. */
  async function changing(op: () => Promise<void>) {
    setMessage("");
    try {
      await op();
    } catch (err) {
      if (isUnauthorised(err)) return nav.unpaired();
      setMessage(errorText(lang, err));
    } finally {
      await remote.reload();
    }
  }
  const edit = (ids: string[], changes: ShelfChanges) =>
    changing(async () => {
      for (const id of ids) await setShelf(id, changes);
    });

  async function move(id: string, delta: -1 | 1) {
    const next = moveInOrder(shownEntries, manualAll, id, delta);
    if (!next) return;
    setOrderOverride(next);
    await changing(() => setOrder(next).then(() => {}));
    if (shown.current) setOrderOverride(null);
  }

  async function chooseCover(e: Entry) {
    setMessage("");
    const picked = await DocumentPicker.getDocumentAsync({ type: "image/*", copyToCacheDirectory: true, multiple: false });
    if (picked.canceled || !picked.assets?.[0]) return;
    const file = new File(picked.assets[0].uri);
    try {
      if ((file.size ?? 0) > MAX_COVER_BYTES) return setMessage(t("shelfCoverTooLarge"));
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length > MAX_COVER_BYTES) return setMessage(t("shelfCoverTooLarge"));
      if (!isImage(bytes.subarray(0, 16))) return setMessage(t("shelfCoverKind"));
      await changing(() => uploadCover(e.summary.id, bytes));
    } finally {
      if (file.exists) file.delete();
    }
  }

  /** Asks once, then deletes the books one after another on the laptop; each one the
   *  laptop has moved to its trash is dropped from the phone too. */
  function confirmDelete(ids: string[]) {
    const titles = ids.map((id) => books?.find((b) => b.id === id)?.title ?? "");
    Alert.alert(
      t("shelfDelete"),
      ids.length === 1 ? t("shelfDeleteConfirm", { title: titles[0] }) : t("shelfDeleteMany", { n: fmt(ids.length) }),
      [
        { text: t("cancel"), style: "cancel" },
        { text: t("shelfDelete"), style: "destructive", onPress: () => deleteMany(ids) },
      ],
    );
  }
  async function deleteMany(ids: string[]) {
    setWorking(true);
    setMessage(t("shelfDeleting"));
    let done = 0;
    let failure = "";
    try {
      for (const id of ids) {
        // Let go of the book first: while the phone streams or downloads a chapter of it,
        // the laptop keeps that file open, and Windows will not move the book's folder.
        if (getPlayerState().now?.book.id === id) stop();
        await stopDownloading(id);
        try {
          await deleteBook(id);
        } catch (err) {
          if (isUnauthorised(err)) return nav.unpaired();
          failure ||= errorText(lang, err);
          continue;
        }
        removeBook(id);
        done++;
      }
    } finally {
      setWorking(false);
      if (shown.current) {
        setSelected(null);
        setMessage(failure ? t("shelfDeleteFailed", { n: fmt(ids.length - done), error: failure }) : t("shelfDeleted", { n: fmt(done) }));
      }
      await remote.reload();
    }
  }

  /** Downloads the missing audio of several books, one book after another. */
  async function downloadMany(ids: string[]) {
    setWorking(true);
    setMessage("");
    try {
      // One hold on the screen for all of them (iOS): it must not lock between two books.
      await downloadAwake(async () => {
        for (const id of ids) {
          const full = await api<Book>(`/api/books/${id}`);
          saveBook(full).catch(() => {});
          const todo = missing(full);
          if (todo.length > 0) await download(full, todo);
        }
      });
    } catch (err) {
      if (isUnauthorised(err)) return nav.unpaired();
      setMessage(errorText(lang, err));
    } finally {
      setWorking(false);
    }
  }

  const selectedIds = selected ? [...selected].filter((id) => entries.some((e) => e.summary.id === id)) : [];
  const batchActions = (): SheetAction[] => {
    const ids = selectedIds;
    const unpin = allPinned(entries, new Set(ids));
    const none = ids.length === 0;
    return [
      { label: t("shelfMoveTo"), disabled: none || !live, onPress: () => setSheet({ kind: "group", ids }) },
      {
        label: unpin ? t("shelfUnpin") : t("shelfPin"),
        disabled: none || !live,
        onPress: () => edit(ids, { pinned: !unpin }).then(() => setSelected(null)),
      },
      {
        label: t("shelfDownloadSelected"),
        disabled: none || !live || working || Boolean(downloads?.running),
        onPress: () => downloadMany(ids),
      },
      {
        label: t("removeDownloads"),
        danger: true,
        disabled: none,
        onPress: () =>
          Alert.alert(t("removeDownloads"), t("shelfRemoveMany", { n: fmt(ids.length) }), [
            { text: t("cancel"), style: "cancel" },
            { text: t("remove"), style: "destructive", onPress: () => ids.forEach((id) => removeAudio(id)) },
          ]),
      },
      { label: t("shelfDelete"), danger: true, disabled: none || !live || working, onPress: () => confirmDelete(ids) },
    ];
  };


  if (remote.loading && !remote.data) return <Loading />;
  // The books wait for the phone's own records, so labels and order do not jump. Once they
  // were read for a list, a changed list (a book added) shows at once and catches up.
  const ready = (localFor === ids || Boolean(localFor)) && opened !== null && prefs !== null;
  const columns = 3;
  const tile = gridWidth > 0 ? Math.floor((gridWidth - space.gap * (columns - 1)) / columns) : 0;

  return (
    <View style={styles.flex}>
      <ScrollView
        contentContainerStyle={styles.page}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={false} onRefresh={remote.reload} />}
      >
        <View style={styles.head}>
          <View style={styles.flex}>
            <Title meta={t("appTitle")}>{t("tabShelf")}</Title>
          </View>
          <Pressable
            onPress={pickAndUpload}
            disabled={uploading || !live}
            accessibilityRole="button"
            accessibilityLabel={t("upload")}
            accessibilityState={{ disabled: uploading || !live }}
            style={[styles.plus, (uploading || !live) && styles.plusOff]}
          >
            <Text style={styles.plusText}>+</Text>
          </Pressable>
        </View>
        {offline ? (
          <>
            <Warn>{t("offline")}</Warn>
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
        {upload ? <Muted>{upload}</Muted> : null}
        {downloads?.running ? (
          <Card>
            <Muted>
              {(books?.find((b) => b.id === downloads.bookId)?.title ?? "") +
                " · " +
                t("downloading", { done: fmt(downloads.done), total: fmt(downloads.total) })}
            </Muted>
            <Progress value={downloads.done} max={downloads.total} />
          </Card>
        ) : null}
        {ready && current && !query ? (
          <Card>
            <Text style={base.meta}>{t("shelfContinue")}</Text>
            <Body>{current.summary.title}</Body>
            <Muted>
              {[
                (() => {
                  const c = current.local.snapshot?.chapters.find((x) => x.index === current.position?.chapter);
                  return c ? chapterName(c) : "";
                })(),
                (() => {
                  const f = progressOf(current);
                  return f === null ? "" : percent(f);
                })(),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Muted>
            <View style={styles.actions}>
              <Button kind="primary" label={t("shelfRead")} onPress={() => read(current)} disabled={!canOpen(current)} />
              {listenable(current) ? <Button label={t("shelfListen")} onPress={() => listen(current)} /> : null}
            </View>
          </Card>
        ) : null}
        {message ? <Warn>{message}</Warn> : null}
        {entries.length > 0 || groups.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs}>
            {groupTabs(groups).map((key) => {
              const on = key === shownTab;
              const label = key === "all" ? t("shelfAll") : key === "none" ? t("shelfUngrouped") : groups.find((g) => g.id === key)?.name;
              return (
                <Pressable
                  key={key}
                  onPress={() => setTab(key)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: on }}
                  style={[styles.chip, on && styles.chipOn]}
                >
                  <Text style={[styles.chipText, !on && { color: color.muted }]} numberOfLines={1}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
            <Pressable
              onPress={() => setSheet({ kind: "groups" })}
              disabled={!live}
              accessibilityRole="button"
              accessibilityLabel={t("shelfGroups")}
              accessibilityState={{ disabled: !live }}
              style={[styles.chip, !live && styles.plusOff]}
            >
              <Text style={[styles.chipText, { color: color.muted }]}>{t("shelfGroupsEdit")}</Text>
            </Pressable>
          </ScrollView>
        ) : null}
        {entries.length > 0 ? (
          <>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t("shelfSearch")}
              placeholderTextColor={color.muted}
              style={styles.search}
              returnKeyType="search"
              accessibilityLabel={t("shelfSearch")}
            />
            <View style={styles.controls}>
              <View style={styles.flex}>
                <Segmented<ShelfPrefs["view"]>
                  items={[
                    { key: "list", label: t("shelfList") },
                    { key: "grid", label: t("shelfGrid") },
                  ]}
                  value={shelf.view}
                  onChange={(view) => choose({ ...shelf, view })}
                />
              </View>
              <Button label={t("shelfOrder", { sort: t("sort." + shelf.sort) })} onPress={() => setSorting(true)} />
            </View>
            {selected ? (
              <View style={[styles.controls, styles.wrap]}>
                <Muted style={styles.flex}>{t("shelfSelected", { n: fmt(selectedIds.length) })}</Muted>
                <Button label={t("shelfSelectAll")} onPress={() => setSelected(toggleAll(selected, shownEntries))} />
                <Button kind="primary" label={t("shelfActions")} disabled={selectedIds.length === 0 || working} onPress={() => setBatchOpen(true)} />
                <Button label={t("shelfDone")} onPress={() => setSelected(null)} />
              </View>
            ) : (
              <View style={styles.controls}>
                <Button
                  label={t("shelfSelect")}
                  onPress={() => {
                    setArranging(false);
                    setSelected(new Set());
                  }}
                />
                {shelf.sort === "manual" ? (
                  <Button
                    kind={arrangingNow ? "primary" : "plain"}
                    label={arrangingNow ? t("shelfDone") : t("shelfArrange")}
                    disabled={!canArrange}
                    onPress={() => setArranging(!arrangingNow)}
                  />
                ) : null}
              </View>
            )}
            {!live && (selected || shelf.sort === "manual") ? <Muted>{t("shelfOfflineEdit")}</Muted> : null}
            {shelf.sort === "manual" && live && query && !selected ? <Muted>{t("shelfArrangeSearch")}</Muted> : null}
          </>
        ) : null}
        {remote.data && entries.length === 0 ? <Muted>{offline ? t("noDownloads") : t("noBooks")}</Muted> : null}
        {entries.length > 0 && shownEntries.length === 0 ? <Muted>{t("shelfNoMatch")}</Muted> : null}
        {!ready ? null : shelf.view === "list" || arrangingNow ? (
          <View style={styles.list}>
            {shownEntries.map((e) => (
              <Pressable
                key={e.summary.id}
                onPress={() => (selected ? pick(e) : read(e))}
                onLongPress={selected || arrangingNow ? undefined : () => openMenu(e)}
                accessibilityRole={selected ? "checkbox" : "button"}
                accessibilityState={selected ? { checked: selected.has(e.summary.id) } : undefined}
                accessibilityHint={selected ? undefined : t("menuDetails")}
                style={({ pressed }) => [styles.row, pressed && styles.pressed]}
              >
                {selected ? <Text style={styles.check}>{selected.has(e.summary.id) ? "☑" : "☐"}</Text> : null}
                <Cover title={e.summary.title} uri={covers.get(e.summary.id)} width={40} dot={newAudio(e)} />
                <View style={styles.rowText}>
                  <Body style={!canOpen(e) && { color: color.muted }}>{e.summary.title}</Body>
                  {e.summary.author ? <Muted>{e.summary.author}</Muted> : null}
                  <Muted>{status(e)}</Muted>
                  {readDate(e) ? <Muted>{readDate(e)}</Muted> : null}
                </View>
                {arrangingNow ? (
                  <View style={styles.arrows}>
                    <Small
                      label="↑"
                      hint={t("shelfMoveUp")}
                      disabled={!moveInOrder(shownEntries, manualAll, e.summary.id, -1)}
                      onPress={() => move(e.summary.id, -1)}
                    />
                    <Small
                      label="↓"
                      hint={t("shelfMoveDown")}
                      disabled={!moveInOrder(shownEntries, manualAll, e.summary.id, 1)}
                      onPress={() => move(e.summary.id, 1)}
                    />
                  </View>
                ) : null}
              </Pressable>
            ))}
          </View>
        ) : (
          <View style={styles.grid} onLayout={(ev: LayoutChangeEvent) => setGridWidth(ev.nativeEvent.layout.width)}>
            {tile > 0
              ? shownEntries.map((e) => (
                  <Pressable
                    key={e.summary.id}
                    onPress={() => (selected ? pick(e) : read(e))}
                    onLongPress={selected ? undefined : () => openMenu(e)}
                    accessibilityRole={selected ? "checkbox" : "button"}
                    accessibilityState={selected ? { checked: selected.has(e.summary.id) } : undefined}
                    accessibilityLabel={`${e.summary.title}. ${status(e)}`}
                    style={({ pressed }) => [{ width: tile }, pressed && styles.pressed]}
                  >
                    <Cover
                      title={e.summary.title}
                      uri={covers.get(e.summary.id)}
                      width={tile}
                      dot={newAudio(e)}
                      large
                      check={selected ? selected.has(e.summary.id) : undefined}
                    />
                    <Text numberOfLines={1} style={[base.muted, styles.tileText]}>
                      {status(e)}
                    </Text>
                  </Pressable>
                ))
              : null}
          </View>
        )}
      </ScrollView>
      {sorting ? (
        <ActionSheet
          title={t("shelfOrder", { sort: t("sort." + shelf.sort) })}
          actions={SHELF_SORTS.map((sort: ShelfSort) => ({
            label: (sort === shelf.sort ? "✓ " : "") + t("sort." + sort),
            onPress: () => choose({ ...shelf, sort }),
          }))}
          onClose={() => setSorting(false)}
          cancel={t("cancel")}
        />
      ) : null}
      {menu ? (
        <ActionSheet
          title={menu.entry.summary.title}
          note={[menu.entry.summary.author ?? "", status(menu.entry), !live ? t("shelfOfflineEdit") : menu.checking ? t("updating") : ""]
            .filter(Boolean)
            .join("\n")}
          actions={menuActions(menu)}
          onClose={() => setMenu(null)}
          cancel={t("cancel")}
        />
      ) : null}
      {batchOpen ? (
        <ActionSheet
          title={t("shelfSelected", { n: fmt(selectedIds.length) })}
          note={!live ? t("shelfOfflineEdit") : undefined}
          actions={batchActions()}
          onClose={() => setBatchOpen(false)}
          cancel={t("cancel")}
        />
      ) : null}
      {sheet?.kind === "group" ? (
        <ActionSheet
          title={t("shelfMoveTo")}
          actions={[
            ...groups.map((g) => ({ id: g.id as string | null, label: g.name })),
            { id: null, label: t("shelfUngrouped") },
          ].map(({ id, label }) => {
            const ids = sheet.ids;
            const here = ids.every((b) => {
              const e = entries.find((x) => x.summary.id === b);
              return e ? groupOf(e, groups) === id : true;
            });
            return {
              label: (here ? "✓ " : "") + label,
              onPress: () => edit(ids, { group: id }).then(() => setSelected(null)),
            };
          })}
          onClose={() => setSheet(null)}
          cancel={t("cancel")}
        />
      ) : null}
      {sheet?.kind === "cover" ? (
        <ActionSheet
          title={t("shelfCover")}
          note={t("shelfCoverHelp")}
          actions={[
            { label: t("shelfCoverChoose"), onPress: () => chooseCover(sheet.entry) },
            ...(coverVersion(sheet.entry.summary)
              ? [
                  {
                    label: t("shelfCoverRemove"),
                    danger: true,
                    onPress: () => changing(() => removeCover(sheet.entry.summary.id).then(() => {})),
                  },
                ]
              : []),
          ]}
          onClose={() => setSheet(null)}
          cancel={t("cancel")}
        />
      ) : null}
      {sheet?.kind === "names" ? (
        <FormSheet
          title={t("shelfNames")}
          fields={[
            {
              key: "title",
              label: t("shelfTitleField"),
              value: sheet.entry.summary.title,
              placeholder: sheet.entry.summary.original_title ?? sheet.entry.summary.title,
            },
            { key: "author", label: t("shelfAuthorField"), value: sheet.entry.summary.author ?? "", maxLength: MAX_AUTHOR },
          ]}
          submit={async (values) => {
            const changes = titleChanges(sheet.entry.summary, { title: values.title, author: values.author });
            if (Object.keys(changes).length === 0) return;
            await setShelf(sheet.entry.summary.id, changes);
            await remote.reload();
          }}
          onClose={() => setSheet(null)}
        />
      ) : null}
      {sheet?.kind === "groups" ? (
        <GroupsSheet groups={groups} onChanged={() => remote.reload()} onClose={() => setSheet(null)} />
      ) : null}
    </View>
  );
}

/** The book's picture when it has one, else a cover made from the title: the title set on
 *  a colour taken from it. `check`: selecting, and whether this one is selected. */
function Cover({
  title,
  uri,
  width,
  dot,
  large,
  check,
}: {
  title: string;
  uri?: string;
  width: number;
  dot: boolean;
  large?: boolean;
  check?: boolean;
}) {
  return (
    <View style={[styles.cover, { width, height: Math.round(width * 4 / 3), backgroundColor: coverColour(title) }]}>
      {uri ? (
        <Image source={{ uri }} style={StyleSheet.absoluteFill} resizeMode="cover" accessibilityIgnoresInvertColors />
      ) : large ? (
        <Text numberOfLines={5} style={styles.coverTitle}>
          {title}
        </Text>
      ) : (
        <Text numberOfLines={2} style={styles.coverSmall}>
          {Array.from(title)[0] ?? ""}
        </Text>
      )}
      {dot ? <View style={styles.dot} /> : null}
      {check !== undefined ? <Text style={styles.tileCheck}>{check ? "☑" : "☐"}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  page: { padding: space.page, gap: space.gap, paddingBottom: 120 },
  left: { alignSelf: "flex-start" },
  head: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  plus: {
    width: 44,
    height: 44,
    marginTop: 14,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: color.lavender,
  },
  plusOff: { opacity: 0.4 },
  plusText: { fontSize: 24, lineHeight: 28, color: color.lavenderInk },
  actions: { flexDirection: "row", gap: 10, marginTop: 6 },
  search: {
    ...base.input,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: radius.inner,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.border,
    backgroundColor: color.surface,
  },
  controls: { flexDirection: "row", alignItems: "center", gap: 10 },
  list: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.border },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  pressed: { backgroundColor: color.lavender },
  rowText: { flex: 1, gap: 2 },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: space.gap },
  tileText: { marginTop: 4 },
  cover: { borderRadius: 6, padding: 6, justifyContent: "center", overflow: "hidden" },
  coverTitle: { fontFamily: font.display, fontWeight: font.heading, fontSize: 14, lineHeight: 19, color: color.text },
  coverSmall: { fontFamily: font.display, fontWeight: font.heading, fontSize: 16, textAlign: "center", color: color.text },
  tabs: { gap: 8, paddingVertical: 2 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.inner,
    backgroundColor: color.control,
  },
  chipOn: { backgroundColor: color.lavender },
  chipText: { fontFamily: font.mono, fontSize: 13, color: color.text },
  check: { fontSize: 20, color: color.lavenderInk },
  arrows: { flexDirection: "row", gap: 6 },
  wrap: { flexWrap: "wrap" },
  tileCheck: {
    position: "absolute",
    bottom: 4,
    right: 6,
    fontSize: 20,
    color: color.lavenderInk,
    backgroundColor: color.surface,
  },
  dot: {
    position: "absolute",
    top: 5,
    right: 5,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: color.lavenderInk,
  },
});
