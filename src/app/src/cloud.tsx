// Copies of the downloaded chapters in a cloud storage: the app's own version has none.
// An add-on (scripts/sync.sh <name>) puts its own cloud.tsx, with the same exports, over
// this one; the rest of the app only ever asks here.
import type { ReactElement } from "react";

import type { Lang } from "./strings";
import type { Chapter, Lines } from "./types";

/** At app start. */
export function startCloud(): void {}

/** Whether an account is signed in: the screens then offer "Free up space". */
export function useCloudSignedIn(): boolean {
  return false;
}

/** The card in Me: the account and how the copying goes. */
export function CloudCard(_: { bookIds: string[] }): ReactElement | null {
  return null;
}

/** Asks, then deletes the audio of the books' chapters that have a safe copy. */
export function askFreeUp(_lang: Lang, _ids: string[]): void {}

/** The book's chapters whose audio is in the cloud only (`any`: whoever is signed in). */
export function cloudIndexes(_id: string, _any = false): Set<number> {
  return new Set();
}

/** Whether a chapter can be fetched back now. */
export function onCloud(_id: string, _index: number): boolean {
  return false;
}

/** Fetches a chapter back to the phone; a failure throws HttpError(0, <why>). */
export function fetchFromCloud(_id: string, _index: number): Promise<{ uri: string; lines: Lines } | null> {
  return Promise.resolve(null);
}

/** Without the laptop: fetches the next chapters back ahead of the player. */
export function fetchAheadFromCloud(_book: { id: string; chapters: Chapter[] }, _current: number): Promise<void> {
  return Promise.resolve();
}

/** The player says which chapter's file it has open: that one is never deleted. */
export function setPlayingHere(_fn: (id: string, index: number) => boolean): void {}
