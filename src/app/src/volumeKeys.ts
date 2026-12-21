// The volume keys as page turns: the JavaScript side of the local module in
// modules/volume-keys (Android only). Where the module is not built in (the web, tests, an
// older build) every call does nothing and no key ever arrives.
import { requireOptionalNativeModule, type EventSubscription } from "expo";

type VolumeKeysModule = {
  enable(on: boolean): void;
  addListener(event: "onVolumeKey", listener: (e: { key: string }) => void): EventSubscription;
};

let native: VolumeKeysModule | null | undefined;
function volumeModule(): VolumeKeysModule | null {
  if (native === undefined) {
    try {
      native = requireOptionalNativeModule<VolumeKeysModule>("VolumeKeys");
    } catch {
      native = null;
    }
  }
  return native;
}

/** Whether the keys can be taken on this build. */
export function volumeKeysAvailable(): boolean {
  return volumeModule() !== null;
}

/**
 * Takes the volume keys until the returned function is called: each press of volume down or
 * up is given to `onKey` ("down" or "up") instead of changing the volume. Turned off again
 * by the returned function, always.
 */
export function takeVolumeKeys(onKey: (key: string) => void): () => void {
  const m = volumeModule();
  if (!m) return () => {};
  const sub = m.addListener("onVolumeKey", (e) => onKey(String(e?.key ?? "")));
  try {
    m.enable(true);
  } catch {
    // Not taken: the keys keep changing the volume.
  }
  return () => {
    try {
      m.enable(false);
    } catch {
      // Gone with the module.
    }
    sub.remove();
  };
}
