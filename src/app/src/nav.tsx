// Navigation: three tabs (Books, Playing, Settings), and a stack inside Books
// (library -> book -> cast / voices / reader). The Android back button pops the stack,
// then returns to Books, then leaves the app.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { BackHandler } from "react-native";

import { HttpError } from "./api";
import { hasKey, translate } from "./i18n";
import type { Lang } from "./strings";

export type Tab = "books" | "playing" | "settings";
export type Route = { name: "library" } | { name: "book" | "cast" | "voices" | "reader"; id: string };

type Nav = {
  tab: Tab;
  setTab: (tab: Tab) => void;
  route: Route;
  push: (route: Route) => void;
  pop: () => void;
  /** Opens a book's reader from any tab, on top of that book's page: "back" leads there. */
  openReader: (id: string) => void;
  /** The pairing was refused (401): back to the pairing screen. */
  unpaired: () => void;
};

const Ctx = createContext<Nav | null>(null);

export function NavProvider({ children, onUnpaired }: { children: ReactNode; onUnpaired: () => void }) {
  const [tab, setTab] = useState<Tab>("books");
  const [stack, setStack] = useState<Route[]>([{ name: "library" }]);
  const push = useCallback((route: Route) => {
    setTab("books");
    setStack((s) => [...s, route]);
  }, []);
  const pop = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  const openReader = useCallback((id: string) => {
    setTab("books");
    setStack((s) => {
      const top = s[s.length - 1];
      if (top.name === "reader" && top.id === id) return s;
      // Above the book's page if the stack has it, else the stack becomes library -> book.
      const at = s.findIndex((r) => r.name === "book" && r.id === id);
      const below: Route[] = at >= 0 ? s.slice(0, at + 1) : [s[0], { name: "book", id }];
      return [...below, { name: "reader", id }];
    });
  }, []);
  const shown = useRef({ tab, stack });
  shown.current = { tab, stack };
  useEffect(() => {
    // Added once and never again: listeners are asked last-added first, so one that a
    // screen adds later (the reader closes its menu or a sheet) is asked before this one.
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (shown.current.tab !== "books") {
        setTab("books");
        return true;
      }
      if (shown.current.stack.length > 1) {
        pop();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [pop]);
  const value = useMemo<Nav>(
    () => ({ tab, setTab, route: stack[stack.length - 1], push, pop, openReader, unpaired: onUnpaired }),
    [tab, stack, push, pop, openReader, onUnpaired],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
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
