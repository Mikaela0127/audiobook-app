// OpenCC for the reader's Traditional characters: loaded and built only once the setting
// is on (the first time it is chosen, or when the reader opens with it on), then kept for
// the run of the app. Only the cn-to-Traditional build is used (opencc-js/cn2t, from "cn"
// to "tw": the phrase-aware conversion with Taiwan's character forms, no Taiwan vocabulary,
// which would change lengths), and its small reverse (opencc-js/t2cn) for search queries.
// The shape rules that keep every offset valid are in script.ts.
import { useEffect, useSyncExternalStore } from "react";

import { cachedConversion, convertParts, type Convert } from "./script";

/** How the reader shows text in Traditional characters. */
export type Display = {
  text: Convert; // a paragraph, a title, an excerpt: the same shape as the original
  parts: (parts: string[]) => string[]; // pieces that belong together (a search snippet)
  back: Convert | null; // Traditional back to Simplified, for a search query; null: not available
};

type State = { display: Display | null; failed: boolean };

let state: State = { display: null, failed: false };
let loading: Promise<Display> | null = null;
const listeners = new Set<() => void>();

function set(next: State) {
  state = next;
  listeners.forEach((l) => l());
}

async function build(): Promise<Display> {
  const forward = await import("opencc-js/cn2t");
  const convert = forward.Converter({ from: "cn", to: "tw" });
  let back: Convert | null = null;
  try {
    const reverse = await import("opencc-js/t2cn");
    back = reverse.Converter({ from: "tw", to: "cn" });
  } catch {
    back = null; // search then looks for the query as typed only
  }
  return { text: cachedConversion(convert), parts: (parts) => convertParts(parts, convert), back };
}

/** Loads the converter (once; a failed load is tried again on the next call). */
export function loadTraditional(): Promise<Display> {
  if (!loading) {
    loading = build();
    loading.then(
      (display) => set({ display, failed: false }),
      () => {
        loading = null;
        set({ display: null, failed: true });
      },
    );
  }
  return loading;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => state;

/**
 * The display conversion while `on`: null while it loads (the text is shown as it is
 * meanwhile), when it failed to load, and when `on` is false.
 */
export function useTraditional(on: boolean): { display: Display | null; waiting: boolean; failed: boolean } {
  const now = useSyncExternalStore(subscribe, snapshot);
  useEffect(() => {
    if (on) loadTraditional().catch(() => {});
  }, [on]);
  if (!on) return { display: null, waiting: false, failed: false };
  return { display: now.display, waiting: !now.display && !now.failed, failed: now.failed };
}
