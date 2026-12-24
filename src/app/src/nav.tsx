// Navigation: three bottom tabs (Shelf, Studio, Me), each with its own back stack (the rules
// are in navstate.ts). The Android back button pops the tab's stack, returns to the shelf,
// then leaves the app; on iOS a swipe from the left edge pops the tab's stack (back.tsx).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Platform } from "react-native";

import { HttpError } from "./api";
import { onBack, SwipeBack } from "./back";
import { hasKey, translate } from "./i18n";
import * as N from "./navstate";
import type { Lang } from "./strings";

export type { Page, Route, Tab } from "./navstate";

type Nav = {
  tab: N.Tab;
  /** A tab tapped: its stack as it was left; tapped again while shown, its first page. */
  setTab: (tab: N.Tab) => void;
  route: N.Route;
  /** The page back leads to within the tab; null at the tab's first page. */
  below: N.Route | null;
  push: (route: N.Page) => void;
  pop: () => void;
  /** Opens a book's reader on the shelf, from anywhere. */
  openReader: (id: string) => void;
  /** Opens a book's production page in Studio. */
  openStudio: (id: string) => void;
  /** The pairing was refused (401): back to the pairing screen. */
  unpaired: () => void;
};

const Ctx = createContext<Nav | null>(null);

export function NavProvider({ children, onUnpaired }: { children: ReactNode; onUnpaired: () => void }) {
  const [state, setState] = useState<N.NavState>(N.initialNav);
  const setTab = useCallback((tab: N.Tab) => setState((s) => N.selectTab(s, tab)), []);
  const push = useCallback((route: N.Page) => setState((s) => N.push(s, route)), []);
  const pop = useCallback(() => setState(N.pop), []);
  const openReader = useCallback((id: string) => setState((s) => N.openReader(s, id)), []);
  const openStudio = useCallback((id: string) => setState((s) => N.openStudio(s, id)), []);
  const shown = useRef(state);
  shown.current = state;
  useEffect(() => {
    // Added once and never again: listeners are asked last-added first, so one that a
    // screen adds later (the reader closes its menu or a sheet) is asked before this one.
    const step = Platform.OS === "ios" ? N.swipeBack : N.back;
    return onBack(() => {
      // Decided on what is shown; a second press before the re-render goes one step further.
      const next = step(shown.current);
      if (!next) return false;
      shown.current = next;
      setState((s) => step(s) ?? s);
      return true;
    });
  }, []);
  const value = useMemo<Nav>(
    () => ({
      tab: state.tab,
      setTab,
      route: N.top(state),
      below: N.below(state),
      push,
      pop,
      openReader,
      openStudio,
      unpaired: onUnpaired,
    }),
    [state, setTab, push, pop, openReader, openStudio, onUnpaired],
  );
  return (
    <Ctx.Provider value={value}>
      <SwipeBack on={value.below !== null}>{children}</SwipeBack>
    </Ctx.Provider>
  );
}

export function useNav(): Nav {
  const value = useContext(Ctx);
  if (!value) throw new Error("useNav outside NavProvider");
  return value;
}

/** A server or network error as a sentence. */
export function errorText(lang: Lang, err: unknown): string {
  if (err instanceof HttpError) {
    if (err.code === "network") return translate(lang, "err.network");
    if (err.code && hasKey("err." + err.code)) return translate(lang, "err." + err.code);
    if (err.status === 404) return translate(lang, "err.notfound");
    return translate(lang, "err.generic", { status: err.status });
  }
  return translate(lang, "err.generic", { status: (err as Error)?.message ?? "?" });
}

export const isUnauthorised = (err: unknown) => err instanceof HttpError && err.status === 401;
export const isNetwork = (err: unknown) => err instanceof HttpError && err.code === "network";
