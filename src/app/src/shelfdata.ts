// The shelf's arrangement kept on the laptop, pure (tested in shelfdata.test.ts): the
// group tabs and which books each shows, moving a book in the manual order, selecting,
// the names typed into the forms, and checks on what the laptop or the phone's copy says
// about groups, the trash and covers.
import type { ShelfEntry } from "./shelf";
import type { ShelfGroup, TrashBook } from "./types";

/** A group tab: every book, the books of one group (its id), or the books in none. */
export type GroupTab = "all" | "none" | string;

const GROUP_ID_RE = /^[0-9a-f]{8}$/;
const BOOK_ID_RE = /^[0-9a-f]{12}$/;
// The cover's version from the list: 16 hex digits (see cover_version in shelf.py). It
// names the file kept on the phone, so nothing else is accepted.
const COVER_VERSION_RE = /^[0-9a-f]{16}$/;

export const MAX_GROUP_NAME = 40; // as the laptop caps it
export const MAX_AUTHOR = 100;
export const MAX_COVER_BYTES = 2 * 1024 * 1024;

/** The groups from the laptop or the phone's copy, in their order; junk is dropped. */
export function validGroups(data: unknown): ShelfGroup[] {
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const out: ShelfGroup[] = [];
  for (const g of data) {
    if (!g || typeof g !== "object") continue;
    const { id, name, order } = g as Record<string, unknown>;
    if (typeof id !== "string" || !GROUP_ID_RE.test(id) || seen.has(id)) continue;
    if (typeof name !== "string" || !name.trim()) continue;
    seen.add(id);
    out.push({ id, name, order: Number.isInteger(order) ? (order as number) : out.length });
  }
  return out.sort((a, b) => a.order - b.order);
}

/** The trash list from the laptop; junk is dropped. */
export function validTrash(data: unknown): TrashBook[] {
  const books = data && typeof data === "object" ? (data as { books?: unknown }).books : null;
  if (!Array.isArray(books)) return [];
  return books.flatMap((b) => {
    if (!b || typeof b !== "object") return [];
    const { id, title, deleted, size } = b as Record<string, unknown>;
    if (typeof id !== "string" || !BOOK_ID_RE.test(id)) return [];
    return [
      {
        id,
        title: typeof title === "string" ? title : "",
        deleted: typeof deleted === "string" ? deleted : null,
        size: typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : 0,
      },
    ];
  });
}

/** The tabs above the shelf: All, each group, Ungrouped. */
export function groupTabs(groups: ShelfGroup[]): GroupTab[] {
  return ["all", ...groups.map((g) => g.id), "none"];
}

/** The tab to show: a remembered one that still exists, else All (the only one without
 *  groups: the tabs are hidden then, so there would be no way out of Ungrouped). */
export function validTab(tab: GroupTab, groups: ShelfGroup[]): GroupTab {
  if (tab === "none") return groups.length > 0 ? tab : "all";
  return groups.some((g) => g.id === tab) ? tab : "all";
}

/** The group a book is in, if that group still exists. */
export function groupOf(e: Pick<ShelfEntry, "summary">, groups: ShelfGroup[]): string | null {
  const g = e.summary.group;
  return g && groups.some((x) => x.id === g) ? g : null;
}

/** The books a tab shows. */
export function inTab<E extends ShelfEntry>(entries: E[], tab: GroupTab, groups: ShelfGroup[]): E[] {
  if (tab === "all") return entries;
  return entries.filter((e) => (tab === "none" ? groupOf(e, groups) === null : groupOf(e, groups) === tab));
}

/**
 * The manual order after moving one book up (-1) or down (+1) past its neighbour in the
 * shown list (a tab can hide books in between): `all` is every book in manual order, and
 * the two swap places there. null when there is no neighbour, or the neighbour is on the
 * other side of the pinned books (pinned ones stay first, so the move would show nothing).
 */
export function moveInOrder<E extends ShelfEntry>(shown: E[], all: E[], id: string, delta: -1 | 1): string[] | null {
  const i = shown.findIndex((e) => e.summary.id === id);
  const other = i < 0 ? undefined : shown[i + delta];
  if (!other || Boolean(other.summary.pinned) !== Boolean(shown[i].summary.pinned)) return null;
  const ids = all.map((e) => e.summary.id);
  const a = ids.indexOf(id);
  const b = ids.indexOf(other.summary.id);
  if (a < 0 || b < 0) return null;
  [ids[a], ids[b]] = [ids[b], ids[a]];
  return ids;
}

/** Selecting all in a tab adds its books; when all of them are selected already, clears them. */
export function toggleAll(selected: Set<string>, shown: Pick<ShelfEntry, "summary">[]): Set<string> {
  const ids = shown.map((e) => e.summary.id);
  const next = new Set(selected);
  if (ids.length > 0 && ids.every((id) => selected.has(id))) ids.forEach((id) => next.delete(id));
  else ids.forEach((id) => next.add(id));
  return next;
}

/** Whether a batch pin should unpin: every selected book is pinned already. */
export function allPinned(entries: Pick<ShelfEntry, "summary">[], selected: Set<string>): boolean {
  const chosen = entries.filter((e) => selected.has(e.summary.id));
  return chosen.length > 0 && chosen.every((e) => e.summary.pinned);
}

/** A name typed into a form: one line, spaces squeezed, capped; "" clears. */
export function cleanName(text: string, cap: number): string {
  return Array.from(text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim())
    .slice(0, cap)
    .join("");
}

/** The changes a rename form sends: only what differs; "" asks for the uploaded title again. */
export function titleChanges(
  book: { title: string; original_title?: string; author?: string | null },
  form: { title: string; author: string },
): { title?: string; author?: string } {
  const out: { title?: string; author?: string } = {};
  const title = cleanName(form.title, 1000);
  const original = book.original_title ?? book.title;
  if (title !== book.title) out.title = title === original ? "" : title;
  const author = cleanName(form.author, MAX_AUTHOR);
  if (author !== (book.author ?? "")) out.author = author;
  return out;
}

/** The cover version from the list, if it may name a file. */
export function coverVersion(summary: { cover?: unknown }): string | null {
  return typeof summary.cover === "string" && COVER_VERSION_RE.test(summary.cover) ? summary.cover : null;
}

/** The file a cover version is kept in on the phone (in the book's folder). */
export const coverFileName = (version: string) => `cover-${version}.img`;

/** Cover files in a book's folder that are not the current version (to be removed). */
export function staleCovers(names: string[], version: string | null): string[] {
  const keep = version ? coverFileName(version) : null;
  return names.filter((n) => /^cover-[0-9a-f]{16}\.img(\.part)?$/.test(n) && n !== keep);
}

/** A picture's first bytes: PNG, JPEG or WebP, the kinds the laptop keeps. */
export function isImage(head: Uint8Array): boolean {
  const at = (i: number, ...bytes: number[]) => bytes.every((b, k) => head[i + k] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return true;
  if (at(0, 0xff, 0xd8, 0xff)) return true;
  return head.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50);
}

/**
 * Sends `ids` in requests of at most `size` books each (the laptop caps a request), one
 * after another. A request that fails with an error `keepGoing` accepts (some books still
 * in use: the others of that request went) does not stop the rest; the first such error
 * is thrown once every request was sent. Any other error stops at once.
 */
export async function inBatches(
  ids: string[],
  size: number,
  send: (batch: string[]) => Promise<unknown>,
  keepGoing: (err: unknown) => boolean,
): Promise<void> {
  let kept: { err: unknown } | null = null;
  for (let at = 0; at < ids.length; at += size) {
    try {
      await send(ids.slice(at, at + size));
    } catch (err) {
      if (!keepGoing(err)) throw err;
      kept ??= { err };
    }
  }
  if (kept) throw kept.err;
}
