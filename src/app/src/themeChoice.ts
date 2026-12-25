// Which mode the app shows, pure (tested in tokens.test.ts): Auto follows the phone.
export type ThemeChoice = "auto" | "light" | "dark";
export const THEME_CHOICES: ThemeChoice[] = ["auto", "light", "dark"];

/** The stored choice; anything else is Auto. */
export const validChoice = (raw: unknown): ThemeChoice =>
  THEME_CHOICES.includes(raw as ThemeChoice) ? (raw as ThemeChoice) : "auto";

/** `system`: what the phone reports (null: it does not say, taken as light). */
export const isDark = (choice: ThemeChoice, system: string | null | undefined): boolean =>
  choice === "auto" ? system === "dark" : choice === "dark";

/**
 * What the app asks of the phone for its own window (keyboard, system dialogs, status bar).
 * The reader can follow the phone while the app itself does not: then the window has to
 * follow it too, or the phone's mode is hidden from the app.
 */
export const windowMode = (choice: ThemeChoice, readerFollows: boolean): "unspecified" | "light" | "dark" =>
  choice === "auto" || readerFollows ? "unspecified" : choice;
