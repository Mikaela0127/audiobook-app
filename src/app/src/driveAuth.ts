// Signing in to Google for the Drive copies (Android). Scope drive.file only: the app sees
// just the files it created. There is no web client id, no offline access and no client
// secret: Google matches the Android OAuth client by package name and certificate SHA-1.
// The access token is asked of Google Play services when a request needs it and kept in
// memory only, never stored, logged or shown. A 401 from Drive clears it (Play services
// drops its cached copy too) and the request is tried once more with a fresh one.
// Not signed in, nothing here runs and the app works as before.
// Failures are HttpError(0, "drive_…"): status 0, so no screen takes one for the laptop's
// 401 (which unpairs), and errorText() shows the string "err.drive_…".
import { GoogleSignin, isErrorWithCode, type User } from "@react-native-google-signin/google-signin";
import { useSyncExternalStore } from "react";

import { HttpError } from "./api";
import { DRIVE_FILE_SCOPE, normEmail, signInErrorCode, withRetry } from "./drivecore.ts";

/** `email`: the signed-in account, lower case. `error`: a code, shown as "err.<code>". */
export type AuthState = { email: string | null; busy: boolean; error: string | null };

let state: AuthState = { email: null, busy: false, error: null };
const listeners = new Set<() => void>();
let configured = false;
let started = false;
let token: string | null = null;
let asking: Promise<string> | null = null; // the module allows one token request at a time

function set(patch: Partial<AuthState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function onAuthChange(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useDriveAuth(): AuthState {
  return useSyncExternalStore(onAuthChange, () => state);
}

/** The signed-in account (lower case), or null. */
export function driveAccount(): string | null {
  return state.email;
}

export const driveError = (code: string) => new HttpError(0, code);

function configure() {
  if (configured) return;
  GoogleSignin.configure({ scopes: [DRIVE_FILE_SCOPE] });
  configured = true;
}

const hasDrive = (user: User | null) => Boolean(user?.scopes?.includes(DRIVE_FILE_SCOPE));

function accept(user: User | null): boolean {
  const email = normEmail(user?.user?.email);
  if (!email || !hasDrive(user)) return false;
  if (email !== state.email) token = null;
  set({ email, error: null });
  return true;
}

/** An error from the sign-in module as a code (its message is never shown). */
function authCode(err: unknown): string {
  if (err instanceof HttpError && err.code) return err.code;
  return signInErrorCode(isErrorWithCode(err) ? err.code : null);
}

/**
 * At app start: the account signed in last, if any, without asking the user. The cached
 * account counts at once (the phone may be offline); Google is asked in the background.
 */
export async function startDriveAuth(): Promise<void> {
  if (started) return;
  started = true;
  try {
    configure();
    if (!GoogleSignin.hasPreviousSignIn()) return;
    accept(GoogleSignin.getCurrentUser());
    const res = await GoogleSignin.signInSilently();
    if (res.type !== "success" || !accept(res.data)) {
      token = null;
      set({ email: null });
    }
  } catch {
    // Offline or Play services busy: the cached account stays until a request says otherwise.
  }
}

/** Signs in with the Google account picker. Returns true when signed in with Drive access. */
export async function signIn(): Promise<boolean> {
  if (state.busy) return false;
  set({ busy: true, error: null });
  try {
    configure();
    await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    const res = await GoogleSignin.signIn();
    if (res.type !== "success") {
      set({ error: "drive_cancelled" });
      return false;
    }
    let user: User | null = res.data;
    if (!hasDrive(user)) {
      const more = await GoogleSignin.addScopes({ scopes: [DRIVE_FILE_SCOPE] });
      user = more && more.type === "success" ? more.data : null;
    }
    if (!accept(user)) {
      set({ email: null, error: "drive_scope" });
      await GoogleSignin.signOut().catch(() => {});
      return false;
    }
    return true;
  } catch (err) {
    set({ error: authCode(err) });
    return false;
  } finally {
    set({ busy: false });
  }
}

/** Signs out of Google here. The records (drive.json) stay, for a later sign-in. */
export async function signOut(): Promise<void> {
  const old = token;
  token = null;
  set({ email: null, error: null });
  if (old) await GoogleSignin.clearCachedAccessToken(old).catch(() => {});
  await GoogleSignin.signOut().catch(() => {});
}

// --- the access token ------------------------------------------------------------------

const TOKEN_TIMEOUT_MS = 60_000;

/** The access token for Drive (from memory, else from Play services). */
export function accessToken(): Promise<string> {
  if (!state.email) return Promise.reject(driveError("drive_signed_out"));
  if (token) return Promise.resolve(token);
  if (asking) return asking;
  const email = state.email;
  let run: Promise<string> | null = null;
  run = (async () => {
    try {
      // getTokens may open Google's consent screen (access revoked); in the background that
      // screen can be blocked and the call never settle, which would hold every Drive job.
      const res = await new Promise<Awaited<ReturnType<typeof GoogleSignin.getTokens>>>((resolve, reject) => {
        const timer = setTimeout(() => reject(driveError("drive_signin")), TOKEN_TIMEOUT_MS);
        GoogleSignin.getTokens().then(
          (value) => (clearTimeout(timer), resolve(value)),
          (err) => (clearTimeout(timer), reject(err)),
        );
      });
      const got = res?.accessToken;
      if (typeof got !== "string" || !got) throw driveError("drive_signin");
      if (state.email !== email) throw driveError("drive_signed_out"); // signed out meanwhile
      token = got;
      return got;
    } catch (err) {
      throw err instanceof HttpError && err.code?.startsWith("drive_") ? err : driveError(authCode(err));
    } finally {
      if (asking === run) asking = null;
    }
  })();
  asking = run;
  return asking;
}

/** Drive refused `used` (401): forget it here and in Play services, so the next is fresh. */
export async function dropToken(used: string): Promise<void> {
  if (token === used) token = null;
  await GoogleSignin.clearCachedAccessToken(used).catch(() => {});
}

/**
 * Runs `request` with the token; on a 401 the token is dropped and the request runs once
 * more with a fresh one. `request` returns the HTTP status with its result.
 */
export function withToken<T extends { status: number }>(request: (token: string) => Promise<T>): Promise<T> {
  return withRetry(accessToken, dropToken, request);
}
