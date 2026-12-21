// The laptop's shelf routes: the arrangement (title, author, group, pin, manual order),
// groups, covers, delete to trash and the trash. Ids are checked before they go into a path.
import { api, HttpError, rawFetch } from "./api";
import { BOOK_ID_RE } from "./format";
import { inBatches, validGroups, validTrash } from "./shelfdata";
import type { ShelfGroup, TrashBook } from "./types";

// The laptop waits up to 90 s for its workers to leave a book it deletes.
const DELETE_TIMEOUT_MS = 120_000;
const MAX_ORDERED = 900; // books per request, as the laptop takes them (order, emptying)

const book = (id: string) => {
  if (!BOOK_ID_RE.test(id)) throw new Error("bad book id");
  return `/api/books/${id}`;
};
const group = (id: string) => {
  if (!/^[0-9a-f]{8}$/.test(id)) throw new Error("bad group id");
  return `/api/shelf/groups/${id}`;
};

export type ShelfChanges = { title?: string; author?: string; group?: string | null; pinned?: boolean };

export const setShelf = (id: string, changes: ShelfChanges) =>
  api(book(id) + "/shelf", { method: "POST", body: changes });

export const setOrder = (ids: string[]) =>
  api("/api/shelf/order", { method: "POST", body: { books: ids.slice(0, MAX_ORDERED) } });

const groups = (data: { groups?: unknown }) => validGroups(data?.groups);

export const addGroup = async (name: string): Promise<ShelfGroup[]> =>
  groups(await api("/api/shelf/groups", { method: "POST", body: { name } }));
export const renameGroup = async (id: string, name: string): Promise<ShelfGroup[]> =>
  groups(await api(group(id), { method: "POST", body: { name } }));
export const orderGroups = async (ids: string[]): Promise<ShelfGroup[]> =>
  groups(await api("/api/shelf/groups/order", { method: "POST", body: { groups: ids } }));
export const deleteGroup = async (id: string): Promise<ShelfGroup[]> =>
  groups(await api(group(id) + "/delete", { method: "POST" }));

export async function uploadCover(id: string, bytes: Uint8Array): Promise<void> {
  const res = await rawFetch(book(id) + "/cover", {
    read: "json",
    method: "POST",
    body: bytes,
    headers: { "Content-Type": "application/octet-stream" },
    timeoutMs: 120_000,
  });
  if (res.status < 200 || res.status >= 300) throw new HttpError(res.status, res.data?.error ?? null);
}

export const removeCover = (id: string) => api(book(id) + "/cover/remove", { method: "POST" });

/** Moves the book to the laptop's trash, once nothing works on it any more. */
export const deleteBook = (id: string) => api(book(id) + "/delete", { method: "POST", timeoutMs: DELETE_TIMEOUT_MS });

export const trashList = async (): Promise<TrashBook[]> => validTrash(await api("/api/trash"));

export const restoreBook = (id: string) => {
  if (!BOOK_ID_RE.test(id)) throw new Error("bad book id");
  return api(`/api/trash/${id}/restore`, { method: "POST" });
};

/** Removes for good the books in the trash the user was shown (`ids`), never one deleted
 *  meanwhile from another device. All of them, in requests the laptop takes; a book still
 *  in use (409) does not keep the later requests from going. */
export const emptyTrash = (ids: string[]) =>
  inBatches(
    ids,
    MAX_ORDERED,
    (books) => api("/api/trash/empty", { method: "POST", body: { books }, timeoutMs: 120_000 }),
    (err) => err instanceof HttpError && err.status === 409,
  );
