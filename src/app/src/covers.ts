// Cover pictures kept on the phone, so covers show without the laptop: one file per book
// in its folder, named by the list's cover version (shelfdata.coverFileName), so a new
// picture is never shown from an old file.
import { File } from "expo-file-system";

import { HttpError, rawFetch } from "./api";
import { bookDir, removalCount } from "./downloads";
import { BOOK_ID_RE } from "./format";
import { coverFileName, coverVersion, staleCovers } from "./shelfdata";
import type { BookSummary } from "./types";

const COVER_TIMEOUT_MS = 60_000;

/** The kept picture for this version, as a file URI, or null. */
export function localCover(id: string, version: string | null): string | null {
  if (!version || !BOOK_ID_RE.test(id)) return null;
  const file = new File(bookDir(id), coverFileName(version));
  return file.exists ? file.uri : null;
}

let running: Promise<unknown> = Promise.resolve();

/**
 * Brings the kept pictures in line with the list: fetches new ones, drops replaced and
 * removed ones. Returns whether anything changed. Stops when the laptop goes away. Runs
 * one after another, so two never share a .part file.
 */
export function syncCovers(books: BookSummary[]): Promise<boolean> {
  const run = running.then(
    () => sync(books),
    () => sync(books),
  );
  running = run.catch(() => {});
  return run;
}

async function sync(books: BookSummary[]): Promise<boolean> {
  let changed = false;
  for (const book of books) {
    if (!BOOK_ID_RE.test(book.id)) continue;
    const version = coverVersion(book);
    const dir = bookDir(book.id);
    if (dir.exists)
      for (const name of staleCovers(
        dir.list().map((item) => item.name),
        version,
      )) {
        const old = new File(dir, name);
        if (old.exists) old.delete();
        changed = true;
      }
    if (!version || localCover(book.id, version)) continue;
    const removals = removalCount(book.id);
    let data: Uint8Array;
    try {
      data = (await rawFetch(`/api/books/${book.id}/cover?v=${version}`, { read: "bytes", timeoutMs: COVER_TIMEOUT_MS }))
        .data;
    } catch (err) {
      if (err instanceof HttpError && err.status !== 0) continue; // removed meanwhile: next time
      throw err;
    }
    // Deleted from the phone while the picture came: creating the folder again would leave
    // one holding only a cover. No await between this check and the create; a removal
    // later deletes the folder with what is in it, and the writes below never create it.
    if (removalCount(book.id) !== removals) continue;
    dir.create({ intermediates: true, idempotent: true });
    const tmp = new File(dir, coverFileName(version) + ".part");
    try {
      if (tmp.exists) tmp.delete();
      await tmp.write(data);
      await tmp.move(new File(dir, coverFileName(version)), { overwrite: true });
    } catch (err) {
      if (removalCount(book.id) !== removals) continue; // the folder went meanwhile
      throw err;
    }
    changed = true;
  }
  return changed;
}
