// Loads data for a screen, refreshes it every few seconds while `poll(data)` says a job
// is running (only while the app is in front), drops answers that arrive after a newer
// request, and sends a refused pairing (401) back to the pairing screen.
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { isUnauthorised } from "./nav";

type Remote<T> = {
  data: T | null;
  error: unknown;
  loading: boolean;
  reload: () => Promise<void>;
};

export function useRemote<T>(
  load: () => Promise<T>,
  deps: unknown[],
  opts: { poll?: (data: T) => boolean; every?: number; onUnauthorised: () => void },
): Remote<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const hasData = useRef(false);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const run = useCallback(async () => {
    const my = ++seq.current;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    try {
      const value = await load();
      if (!alive.current || my !== seq.current) return;
      setData(value);
      hasData.current = true;
      setError(null);
      if (optsRef.current.poll?.(value)) schedule();
    } catch (err) {
      if (!alive.current || my !== seq.current) return;
      if (isUnauthorised(err)) {
        optsRef.current.onUnauthorised();
        return;
      }
      setError(err);
      // A poll that failed (the phone lost the network for a moment) tries again.
      if (hasData.current) schedule();
    } finally {
      if (alive.current && my === seq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  function schedule() {
    timer.current = setTimeout(() => {
      if (AppState.currentState === "active") run();
      else schedule();
    }, optsRef.current.every ?? 4000);
  }

  useEffect(() => {
    alive.current = true;
    setLoading(true);
    run();
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") run();
    });
    return () => {
      alive.current = false;
      sub.remove();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [run]);

  return { data, error, loading, reload: run };
}
