// Pairing input: the QR code on the laptop holds https://<host>:<port>/#pair=<token>
// (the same link the web UI takes). Pure functions, tested with node --test.

export const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;

/** "https://host[:port]" with no path, query, fragment or user info; null otherwise. */
export function normaliseServer(input: string): string | null {
  const m = /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*)(:(\d{1,5}))?\/?$/i.exec(
    input.trim(),
  );
  if (!m) return null;
  const port = m[6];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  return "https://" + m[1].toLowerCase() + (port ? ":" + Number(port) : "");
}

export type Pairing = { server: string; token: string };

/** A scanned pairing link, or null when it is anything else. */
export function parsePairLink(text: string): Pairing | null {
  const at = text.indexOf("#pair=");
  if (at < 0) return null;
  const server = normaliseServer(text.slice(0, at));
  const token = text.slice(at + "#pair=".length);
  if (!server || !TOKEN_RE.test(token)) return null;
  return { server, token };
}
