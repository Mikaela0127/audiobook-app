// Which files the shelf takes. The laptop reads them (src/server/audiobook/importers.py) and
// decides the format by their content. Pure, tested with node --test.

/** For the system's file picker; many file managers call a book only a "binary file". */
export const IMPORT_TYPES = [
  "text/plain",
  "text/html",
  "text/markdown",
  "application/xhtml+xml",
  "application/epub+zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/octet-stream",
];

/** The laptop's own cap; a larger file is refused before it is read into memory. */
export const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

/** A file's name without the ending of a format the laptop reads: the book's first title. */
export const bookTitle = (name: string) => name.replace(/\.(txt|epub|docx|html?|xhtml|md|markdown)$/i, "");

/** The headers of an upload: title and file name, which HTTP takes in ASCII only. */
export function importHeaders(file: string): Record<string, string> {
  // Half of a surrogate pair cannot be encoded; the /u flag matches only such halves.
  const name = file.replace(/[\ud800-\udfff]/gu, "");
  return {
    "X-Book-Title": encodeURIComponent(Array.from(bookTitle(name)).slice(0, 200).join("")),
    // Cut at the front: the ending is what tells HTML and Markdown from plain text.
    "X-Book-File": encodeURIComponent(Array.from(name).slice(-200).join("")),
    "Content-Type": "application/octet-stream",
  };
}
