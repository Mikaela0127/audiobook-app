// iOS puts an app's documents in iCloud and Finder backups unless their folder says not to:
// the JavaScript side of the local module in modules/backup-exclusion (iOS only). Android
// backup is off for the whole app (app.json).
import { requireNativeModule } from "expo";
import { Platform } from "react-native";

import { PRIVATE_FOLDERS } from "./privateFolders";

/**
 * Keeps the books, their covers and the imported fonts out of backups. Called at each start,
 * before anything is written: it creates the folders when they are missing, so no file is
 * ever in one without the mark.
 */
export function keepOutOfBackups(): void {
  if (Platform.OS !== "ios") return;
  for (const name of PRIVATE_FOLDERS) {
    try {
      requireNativeModule<{ exclude(name: string): void }>("BackupExclusion").exclude(name);
    } catch (err) {
      console.warn(`${name} may be in backups:`, err); // the books still work
    }
  }
}
