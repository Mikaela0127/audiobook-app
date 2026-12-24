// Going back one step, whatever the phone offers for it: Android's back button or gesture,
// and on iOS, which has neither for an app with its own pages, a swipe from the left edge
// (the rules are in edgeSwipe.ts). Both ask the same listeners, last-added first.
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { BackHandler, Platform, StyleSheet, View, type GestureResponderEvent } from "react-native";

import { atEdge, BackSteps, decide, goesBack, type Point } from "./edgeSwipe";

const steps = new BackSteps(); // iOS: BackHandler does nothing there
let dialogs = 0; // open dialogs that a swipe closes

/** Asks `step` when the user goes back, before those added earlier. It says whether it did anything. */
export function onBack(step: () => boolean): () => void {
  if (Platform.OS === "ios") return steps.add(step);
  const sub = BackHandler.addEventListener("hardwareBackPress", step);
  return () => sub.remove();
}

/**
 * A dialog in a window of its own (React Native's Modal): going back closes it. Android
 * tells the Modal itself (onRequestClose); on iOS a swipe in the dialog reaches the page
 * under it, and must not take that page away.
 */
export function useSwipeCloses(onClose: () => void) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    dialogs++;
    const remove = steps.add(() => {
      latest.current();
      return true;
    });
    return () => {
      dialogs--;
      remove();
    };
  }, []);
}

const pointOf = (e: GestureResponderEvent): Point => ({
  x: e.nativeEvent.pageX,
  y: e.nativeEvent.pageY,
  at: e.nativeEvent.timestamp,
});

/**
 * The screen, where on iOS a swipe from the left edge goes back while `on` (there is a page
 * to go back to), and closes an open dialog in any case. It takes the finger only once that
 * moves to the right from the edge; a slider or a handle that already holds the finger keeps
 * it, and everything that starts further in is left alone.
 */
export function SwipeBack({ on, children }: { on: boolean; children: ReactNode }) {
  const from = useRef<Point | null>(null); // where a finger came down at the edge, while it may be a swipe back
  if (Platform.OS !== "ios") return children;
  return (
    <View
      style={styles.fill}
      onStartShouldSetResponderCapture={(e) => {
        const p = pointOf(e);
        from.current = (on || dialogs > 0) && atEdge(p, e.nativeEvent.touches.length) ? p : null;
        return false; // a tap is not ours
      }}
      onMoveShouldSetResponderCapture={(e) => {
        if (!from.current) return false;
        const what = decide(from.current, pointOf(e));
        if (what === "leave") from.current = null;
        return what === "take";
      }}
      onResponderTerminationRequest={() => false}
      onResponderStart={(e) => {
        if (e.nativeEvent.touches.length > 1) from.current = null; // a second finger: not a swipe
      }}
      onResponderRelease={(e) => {
        const start = from.current;
        from.current = null;
        if (start && goesBack(start, pointOf(e))) steps.run();
      }}
      onResponderReject={() => (from.current = null)}
      onResponderTerminate={() => (from.current = null)}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
