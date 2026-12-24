// The folders of the app's documents. All of them hold the user's books and fonts, so on
// iOS each is left out of backups (backup.ts); a new folder belongs in this list.
export const BOOKS_FOLDER = "books";
export const FONTS_FOLDER = "fonts";

export const PRIVATE_FOLDERS: readonly string[] = [BOOKS_FOLDER, FONTS_FOLDER];
