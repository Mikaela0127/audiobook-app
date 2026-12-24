// The laptop's API. The access token lives in SecureStore (Android Keystore, iOS Keychain) and goes
// out as the cookie the web UI uses, set by hand on each request: expo/fetch runs with
// credentials "omit", so no cookie jar keeps or adds anything, and redirects are refused
// so the token never follows one to another host. The token is never logged.
import { fetch } from "expo/fetch";
import * as SecureStore from "expo-secure-store";

import { normaliseServer, TOKEN_RE, type Pairing } from "./pairing";

const SESSION_KEY = "session";
const COOKIE_NAME = "__Host-ab_token";
const TIMEOUT_MS = 20_000;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(code || String(status));
  }
}

let session: Pairing | null = null;

export async function loadSession(): Promise<Pairing | null> {
  try {
    const raw = await SecureStore.getItemAsync(SESSION_KEY);
    const data = raw ? (JSON.parse(raw) as Partial<Pairing>) : null;
    const server = data && typeof data.server === "string" ? normaliseServer(data.server) : null;
    session =
      server && typeof data?.token === "string" && TOKEN_RE.test(data.token) ? { server, token: data.token } : null;
  } catch {
    session = null;
  }
  return session;
}

export function currentServer(): string | null {
  return session?.server ?? null;
}

export async function forgetSession(): Promise<void> {
  session = null;
  await SecureStore.deleteItemAsync(SESSION_KEY);
}

/** Headers that authenticate a request to the laptop (also for audio and downloads). */
export function authHeaders(): Record<string, string> {
  if (!session) throw new HttpError(401, "unpaired");
  return { Cookie: `${COOKIE_NAME}=${session.token}` };
}

function checkPath(path: string) {
  if (!path.startsWith("/api/")) throw new Error("not an /api path");
}

/** A full URL on the paired laptop for an /api path. */
export function url(path: string): string {
  if (!session) throw new HttpError(401, "unpaired");
  checkPath(path);
  return session.server + path;
}

type Options = {
  method?: "GET" | "POST";
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  expect204?: boolean;
};

async function send(server: string, path: string, opts: Options, auth: Record<string, string>) {
  checkPath(path);
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { ...auth, ...(opts.headers ?? {}) };
  if (method !== "GET") headers["X-Audiobook-Client"] = "1";
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs ?? TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(server + path, {
        method,
        headers,
        body,
        credentials: "omit",
        redirect: "manual",
        signal: abort.signal,
      });
    } catch {
      throw new HttpError(0, "network");
    }
    if (res.status >= 300 && res.status < 400) throw new HttpError(res.status, null);
    if (opts.expect204 && res.status !== 204) throw new HttpError(res.status, null);
    if (res.status === 204) return null;
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) throw new HttpError(res.status, data && typeof data.error === "string" ? data.error : null);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export async function api<T = any>(path: string, opts: Options = {}): Promise<T> {
  if (!session) throw new HttpError(401, "unpaired");
  return (await send(session.server, path, opts, authHeaders())) as T;
}

/** Checks the token with the laptop, then keeps it. Throws HttpError on failure. */
export async function pair(pairing: Pairing): Promise<void> {
  const server = normaliseServer(pairing.server);
  if (!server || !TOKEN_RE.test(pairing.token)) throw new HttpError(401, null);
  await send(server, "/api/pair", { method: "POST", body: { token: pairing.token }, expect204: true }, {});
  await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify({ server, token: pairing.token }), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY, // iOS: never in a backup for another device
  });
  session = { server, token: pairing.token };
}

/**
 * An authenticated request with a binary body or answer (audio download, book upload),
 * under the same rules as api(): no cookie jar, no redirects. The body is read here, so
 * the timeout always ends with the request, and any network failure is HttpError(0).
 */
export async function rawFetch<K extends "bytes" | "json">(
  path: string,
  init: {
    read: K;
    method?: "GET" | "POST";
    body?: Uint8Array;
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<{ status: number; data: K extends "bytes" ? Uint8Array : any }> {
  if (!session) throw new HttpError(401, "unpaired");
  const target = url(path);
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { ...authHeaders(), ...(init.headers ?? {}) };
  if (method !== "GET") headers["X-Audiobook-Client"] = "1";
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), init.timeoutMs ?? 300_000);
  try {
    let res;
    try {
      res = await fetch(target, {
        method,
        headers,
        body: init.body as unknown as BodyInit | undefined, // any ArrayBufferView is accepted
        credentials: "omit",
        redirect: "manual",
        signal: abort.signal,
      });
    } catch {
      throw new HttpError(0, "network");
    }
    if (res.status >= 300 && res.status < 400) throw new HttpError(res.status, null);
    if (init.read === "json") {
      let data: any = null;
      try {
        data = await res.json();
      } catch {
        /* not JSON */
      }
      return { status: res.status, data };
    }
    if (res.status !== 200) throw new HttpError(res.status, null);
    try {
      return { status: res.status, data: new Uint8Array(await res.arrayBuffer()) as any };
    } catch {
      throw new HttpError(0, "network");
    }
  } finally {
    clearTimeout(timer);
  }
}
