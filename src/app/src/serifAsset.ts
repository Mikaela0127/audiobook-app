// The Chinese serif the app brings itself: none here, since Android has its own (Noto
// Serif CJK, by the name "serif"). iOS has none: serifAsset.ios.ts takes this file's place
// there, and only the iOS app carries the fonts.
import type { SerifCut } from "./fonts";

export const SERIF_ASSETS: Record<SerifCut, number> | null = null;
