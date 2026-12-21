// What the phone keeps besides audio, so that everything but rendering works without the
// laptop: the book list, each book's text and cast (files next to its audio, see
// downloads.ts). syncBook() brings one book up to date; syncBooks() does the whole list
// in the background, once per run of the app.
import { File } from "expo-file-system";

import { api } from "./api";
import { bookDir, keptBookDir, readJson, removalCount, root, saveBook, writeJson } from "./downloads";
import { BOOK_ID_RE, SIGNATURE_RE } from "./format";
import { validText } from "./offline";
import { syncPosition, unsynced } from "./positions";
import { validGroups } from "./shelfdata";
import type { Book, BookSummary, BookText, Cast, ShelfGroup } from "./types";

const TEXT_TIMEOUT_MS = 120_000; // a whole book: a few MB over the tailnet

// --- the book list -----------------------------------------------------------------------

const libraryFile = () => new File(root(), "library.json");

export async function localLibrary(): Promise<BookSummary[] | null> {
  const data = await readJson<{ books: BookSummary[] }>(libraryFile());
  return data && Array.isArray(data.books)
    ? data.books.filter((b) => b && typeof b.id === "string" && BOOK_ID_RE.test(b.id))
    : null;
}

/** The shelf's groups kept with the list (none before R1c). */
export async function localGroups(): Promise<ShelfGroup[]> {
  const data = await readJson<{ groups?: unknown }>(libraryFile());
  return validGroups(data?.groups);
}

let libraryJson = "";
let savedGroups: ShelfGroup[] | null = null;

/** Keeps the list; without `groups` (Studio's list) the groups kept before stay. */
export async function saveLibrary(books: BookSummary[], groups?: ShelfGroup[]): Promise<void> {
  const kept = groups ?? savedGroups ?? (await localGroups());
  savedGroups = kept;
  const json = JSON.stringify({ books, groups: kept });
  if (json === libraryJson) return;
  root().create({ intermediates: true, idempotent: true });
  await writeJson(libraryFile(), json);
  libraryJson = json;
}

// --- text ----------------------------------------------------------------------------------

const textFile = (id: string) => new File(bookDir(id), "text.json");
const textMeta = (id: string) => new File(bookDir(id), "text.meta.json");

let textCache: { id: string; text: BookText } | null = null; // the book read last

/** The version of the text on the phone, or null. Cheap: does not read the text. */
export async function localTextVersion(id: string): Promise<string | null> {
  const meta = await readJson<{ version: string }>(textMeta(id));
  return meta && SIGNATURE_RE.test(String(meta.version)) && textFile(id).exists ? meta.version : null;
}

/** The book's text from the phone, or null if it was never fetched. */
export async function localText(id: string): Promise<BookText | null> {
  if (textCache?.id === id) return textCache.text;
  const version = await localTextVersion(id);
  const text = version ? await readJson<BookText>(textFile(id)) : null;
  if (!validText(text) || text.version !== version) {
    // A text that does not match its version: drop the version, so the next sync
    // fetches the text again instead of hearing that the phone has it.
    if (version) {
      const meta = textMeta(id);
      if (meta.exists) meta.delete();
    }
    return null;
  }
  textCache = { id, text };
  return text;
}

/** Fetches the text unless the phone has the laptop's version. Returns whether it changed.
 *  Nothing is kept when the book is removed from the phone meanwhile (see keptBookDir). */
export async function syncText(id: string, removals = removalCount(id)): Promise<boolean> {
  const have = await localTextVersion(id);
  const data = await api<BookText | { version: string; unchanged: true }>(
    `/api/books/${id}/text${have ? "?have=" + have : ""}`,
    { timeoutMs: TEXT_TIMEOUT_MS },
  );
  if (have && data && "unchanged" in data && data.version === have) return false;
  if (!validText(data)) throw new Error("bad text");
  if (!keptBookDir(id, removals)) return false;
  // The version goes first and comes back last: a cut-off write leaves no version, so
  // the text is fetched again instead of being read half-written.
  const meta = textMeta(id);
  try {
    if (meta.exists) meta.delete();
    await writeJson(textFile(id), data);
    await writeJson(meta, { version: data.version });
  } catch (err) {
    if (removalCount(id) !== removals) return false; // the folder went meanwhile
    throw err;
  }
  if (textCache?.id === id) textCache = { id, text: data };
  return true;
}

// --- cast ----------------------------------------------------------------------------------

const castFile = (id: string) => new File(bookDir(id), "cast.json");

export async function localCast(id: string): Promise<Cast | null> {
  const cast = await readJson<Cast>(castFile(id));
  return cast && Array.isArray(cast.characters) ? cast : null;
}

/** `removals`: removalCount(id) read before the cast was asked for (see keptBookDir). */
export async function saveCast(id: string, cast: Cast, removals = removalCount(id)): Promise<void> {
  if (!keptBookDir(id, removals)) return;
  try {
    await writeJson(castFile(id), cast);
  } catch (err) {
    if (removalCount(id) !== removals) return; // the folder went meanwhile
    throw err;
  }
}

// --- keeping books current -------------------------------------------------------------------

/**
 * Everything of a book the phone keeps besides audio, given the book as the laptop just
 * sent it: text, cast, and the position (both ways). Throws on the first failure (the
 * laptop went away); what was done stays. `removals` is removalCount(book.id) read before
 * the book was asked for: a book removed from the phone meanwhile gets no folder back.
 */
export async function syncBookData(book: Book, removals = removalCount(book.id)): Promise<void> {
  await saveBook(book, removals);
  await syncText(book.id, removals);
  if (book.attribution.chapters_done > 0)
    await saveCast(book.id, await api<Cast>(`/api/books/${book.id}/cast`), removals);
  await syncPosition(book.id);
}

const syncedThisRun = new Set<string>();
let listSync: Promise<void> | null = null;

/** Brings every listed book up to date, one after another, once per run of the app. */
export function syncBooks(books: BookSummary[]): Promise<void> {
  if (listSync) return listSync;
  listSync = (async () => {
    try {
      for (const { id } of books) {
        if (!BOOK_ID_RE.test(id)) continue; // never put a malformed id into a request path
        // A book restored from the trash lost its text on the phone: fetched again.
        if (syncedThisRun.has(id) && (await localTextVersion(id))) {
          // Later in the same run only a position the laptop has not seen (set while it
          // was off) is worth a request.
          if (await unsynced(id)) await syncPosition(id);
          continue;
        }
        const removals = removalCount(id);
        await syncBookData(await api<Book>(`/api/books/${id}`), removals);
        syncedThisRun.add(id);
      }
    } catch {
      // The laptop went away, or the pairing was refused: the screens report that.
    } finally {
      listSync = null;
    }
  })();
  return listSync;
}
