// The Chinese serif the iOS app brings itself, because iOS has none an app can count on:
// Source Han Serif, one weight, in the mainland's forms for Simplified text and in Taiwan's
// for Traditional text. Its licence is beside it (assets/fonts/SourceHanSerif-OFL.txt).
// See serifAsset.ts for Android.
import type { SerifCut } from "./fonts";

export const SERIF_ASSETS: Record<SerifCut, number> | null = {
  simplified: require("../assets/fonts/SourceHanSerifCN-Regular.otf"),
  traditional: require("../assets/fonts/SourceHanSerifTW-Regular.otf"),
};
