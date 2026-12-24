// The screen's brightness while reading: the reader's own on this screen, and back to the
// system's when it is left. Android keeps a window's own brightness apart from the system's
// and can simply drop it; iOS has one brightness for the whole phone, so what it was before
// the reader set its own is remembered here and set again.
import {
  getBrightnessAsync,
  restoreSystemBrightnessAsync,
  setBrightnessAsync,
} from "expo-brightness";
import { Platform } from "react-native";

const SHARED = Platform.OS === "ios";
let before: number | null = null; // iOS: the phone's brightness when the reader took it
let turn: Promise<void> = Promise.resolve(); // iOS: one change after another, in the order asked

function next(change: () => Promise<void>): Promise<void> {
  turn = turn.then(change).catch(() => {});
  return turn;
}

export { getBrightnessAsync };

/** The reader's own brightness, until giveBrightnessBack. */
export function takeBrightness(value: number): Promise<void> {
  if (!SHARED) return setBrightnessAsync(value).catch(() => {});
  return next(async () => {
    before ??= await getBrightnessAsync();
    await setBrightnessAsync(value);
  });
}

/** Back to the system's brightness. */
export function giveBrightnessBack(): Promise<void> {
  if (!SHARED) return restoreSystemBrightnessAsync().catch(() => {});
  return next(async () => {
    if (before === null) return;
    const value = before;
    before = null;
    await setBrightnessAsync(value);
  });
}
