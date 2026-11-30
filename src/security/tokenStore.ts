import * as SecureStore from 'expo-secure-store';

import { assertValidToken } from '@/api/up/urls';

/**
 * Keeps the Up personal access token in the iOS Keychain or Android Keystore, behind Face ID or
 * a fingerprint.
 *
 * Every function returns a result instead of throwing, and no result ever carries a native
 * error message: those can be long and vary by platform and version, so they're classified
 * into a fixed set of reasons and then dropped.
 *
 * How it stores things:
 *
 * - The token is saved with `requireAuthentication: true` and
 *   `WHEN_UNLOCKED_THIS_DEVICE_ONLY`: readable only while the phone is unlocked, only after a
 *   biometric check, never restored onto another device, and wiped by the OS when the enrolled
 *   biometrics change (iOS `biometryCurrentSet`; Android invalidates the Keystore key).
 * - A separate "token saved" marker is kept without biometrics. It holds no secret. It lets
 *   `has()` answer without a Face ID prompt, and it's how `load()` tells "never connected" from
 *   "the OS invalidated the token": expo-secure-store returns `null` for both.
 * - If the device can't do biometrics, saving fails. It never falls back to storing the token
 *   without them.
 */

/** Stored under these names. Keys may only contain letters, digits, ".", "-" and "_". */
export const TOKEN_KEY = 'upshot.upToken';
export const MARKER_KEY = 'upshot.upTokenSaved';
// Separate keychain services, as the docs say authenticated and unauthenticated items shouldn't
// share one.
export const TOKEN_SERVICE = 'upshot.auth';
export const MARKER_SERVICE = 'upshot.meta';
const MARKER_VALUE = '1';

/** The parts of expo-secure-store this module uses, so tests can pass a fake. */
export interface SecureStoreLike {
  isAvailableAsync(): Promise<boolean>;
  canUseBiometricAuthentication(): boolean;
  getItemAsync(key: string, options?: SecureStore.SecureStoreOptions): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: SecureStore.SecureStoreOptions): Promise<void>;
  deleteItemAsync(key: string, options?: SecureStore.SecureStoreOptions): Promise<void>;
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: SecureStore.KeychainAccessibilityConstant;
}

/** Why a storage call failed. */
export type FailureReason =
  /** Secure storage doesn't exist here (for example on the web). */
  | 'unavailable'
  /** No biometric hardware, none enrolled, or not strong enough for the Keystore. */
  | 'biometrics-unavailable'
  /** The user cancelled the Face ID or fingerprint prompt. */
  | 'cancelled'
  /** Too many failed attempts; biometrics are locked for now. */
  | 'locked-out'
  /** Authentication failed for another reason: a failed match, a timeout, or the app wasn't in
   * the foreground. Usually worth trying again. */
  | 'auth-failed'
  /** The store itself failed: a keychain or keystore error, or a corrupt entry. */
  | 'storage-error';

export type SaveResult =
  { ok: true } | { ok: false; reason: FailureReason | 'invalid-token' | 'invalidated' };

export type LoadResult =
  | { status: 'found'; token: string }
  /** No token has been saved. */
  | { status: 'not-found' }
  /** A token was saved but the OS has invalidated it, usually because biometrics changed. It
   * has been cleared; the user needs to connect again. */
  | { status: 'needs-reconnect' }
  | { status: 'failed'; reason: FailureReason };

export type ClearResult = { ok: true } | { ok: false; reason: 'unavailable' | 'storage-error' };

export interface TokenStore {
  /** Replaces any saved token. Prompts for biometrics on Android. */
  save(token: string, prompt?: string): Promise<SaveResult>;
  /** Reads the token, prompting for biometrics. */
  load(prompt?: string): Promise<LoadResult>;
  /** Deletes the token and the marker. Never prompts. */
  clear(): Promise<ClearResult>;
  /** Whether a token was saved, without prompting. True can still mean it has since been
   * invalidated: only `load()` can tell. Storage errors count as false. */
  has(): Promise<boolean>;
}

/**
 * Sorts a native error into a reason, by message, because neither platform documents stable
 * codes. The strings come from expo-secure-store 58's native code (AuthenticationPrompt.kt,
 * AuthenticationHelper.kt and SecureStoreExceptions.swift). Unknown errors are storage errors.
 */
export function classifyError(error: unknown): FailureReason | 'invalidated' {
  let message: string;
  try {
    const raw: unknown = error instanceof Error ? error.message : error;
    // String() of a symbol or of an object with no prototype, or a throwing toString, throws.
    message = typeof raw === 'string' ? raw : String(raw);
  } catch {
    message = '';
  }
  if (/permanently invalidated|KeyPermanentlyInvalidated/i.test(message)) return 'invalidated';
  if (/cancel/i.test(message)) return 'cancelled';
  if (/lockout/i.test(message)) return 'locked-out';
  if (
    /no biometrics|biometrics are currently enrolled|no hardware|hardware not present|hardware unavailable|biometric authentication is unsupported|requires android api|update is required|status is unknown|no device credential|NSFaceIDUsageDescription/i.test(
      message,
    )
  ) {
    return 'biometrics-unavailable';
  }
  if (
    /could not authenticate|authentication failed|user interaction is not allowed|timeout|not in the foreground|already in progress/i.test(
      message,
    )
  ) {
    return 'auth-failed';
  }
  return 'storage-error';
}

export function createTokenStore(store: SecureStoreLike = SecureStore): TokenStore {
  const tokenOptions = (prompt?: string): SecureStore.SecureStoreOptions => ({
    keychainService: TOKEN_SERVICE,
    keychainAccessible: store.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    requireAuthentication: true,
    // Android can't show an empty prompt (androidx throws), so blank means the platform default.
    ...(typeof prompt === 'string' && prompt.trim() !== '' ? { authenticationPrompt: prompt } : {}),
  });
  const markerOptions: SecureStore.SecureStoreOptions = {
    keychainService: MARKER_SERVICE,
    keychainAccessible: store.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  };

  async function available(): Promise<boolean> {
    try {
      return (await store.isAvailableAsync()) === true;
    } catch {
      return false;
    }
  }

  async function clear(): Promise<ClearResult> {
    if (!(await available())) return { ok: false, reason: 'unavailable' };
    // Try both even if the first fails, so a failure can't leave the other behind. The token
    // goes first: a leftover marker only means "needs reconnecting", a leftover token is worse.
    const results = await Promise.allSettled([
      // Wrapped so a synchronous throw becomes a rejection, rather than escaping clear().
      Promise.resolve().then(() =>
        store.deleteItemAsync(TOKEN_KEY, { keychainService: TOKEN_SERVICE }),
      ),
      Promise.resolve().then(() =>
        store.deleteItemAsync(MARKER_KEY, { keychainService: MARKER_SERVICE }),
      ),
    ]);
    return results.every((r) => r.status === 'fulfilled')
      ? { ok: true }
      : { ok: false, reason: 'storage-error' };
  }

  async function hasMarker(): Promise<boolean> {
    return (await store.getItemAsync(MARKER_KEY, markerOptions)) !== null;
  }

  const operations: TokenStore = {
    async save(token, prompt) {
      try {
        assertValidToken(token);
      } catch {
        return { ok: false, reason: 'invalid-token' };
      }
      if (!(await available())) return { ok: false, reason: 'unavailable' };
      let biometrics = false;
      try {
        biometrics = store.canUseBiometricAuthentication() === true;
      } catch {
        biometrics = false;
      }
      // Never store the token without biometrics.
      if (!biometrics) return { ok: false, reason: 'biometrics-unavailable' };

      // Delete first. On iOS, an item the OS has invalidated still exists and would make the
      // write fail as a duplicate; deleting also means iOS doesn't ask for Face ID just to
      // overwrite. Up only allows one live token, so the old one is no use once replaced.
      const cleared = await clear();
      if (!cleared.ok) return { ok: false, reason: cleared.reason };

      try {
        await store.setItemAsync(TOKEN_KEY, token, tokenOptions(prompt));
      } catch (error) {
        await clear(); // Don't leave half a save behind.
        return { ok: false, reason: classifyError(error) };
      }
      try {
        await store.setItemAsync(MARKER_KEY, MARKER_VALUE, markerOptions);
      } catch {
        // Without the marker, invalidation would later look like "never connected". Roll back.
        await clear();
        return { ok: false, reason: 'storage-error' };
      }
      return { ok: true };
    },

    async load(prompt) {
      if (!(await available())) return { status: 'failed', reason: 'unavailable' };

      let marker: boolean;
      try {
        marker = await hasMarker();
      } catch (error) {
        // For example "User interaction is not allowed." while the phone is locked.
        const reason = classifyError(error);
        return { status: 'failed', reason: reason === 'invalidated' ? 'storage-error' : reason };
      }

      let token: string | null;
      try {
        token = await store.getItemAsync(TOKEN_KEY, tokenOptions(prompt));
      } catch (error) {
        const reason = classifyError(error);
        if (reason !== 'invalidated') return { status: 'failed', reason };
        token = null; // Some versions throw on invalidation instead of returning null.
        marker = true;
      }

      if (token === null) {
        if (!marker) return { status: 'not-found' };
        // Saved, but the OS has made it unreadable. Remove what's left, so the next save
        // starts clean.
        await clear();
        return { status: 'needs-reconnect' };
      }

      try {
        assertValidToken(token);
      } catch {
        // Not something we saved. Treat it like an invalidated token.
        await clear();
        return { status: 'needs-reconnect' };
      }

      if (!marker) {
        // The token is there but the marker isn't (a save interrupted between the two
        // writes). Put the marker back so a later invalidation is still noticed.
        try {
          await store.setItemAsync(MARKER_KEY, MARKER_VALUE, markerOptions);
        } catch {
          // Not fatal: the token was read fine.
        }
      }
      return { status: 'found', token };
    },

    clear,

    async has() {
      if (!(await available())) return false;
      try {
        return await hasMarker();
      } catch {
        return false;
      }
    },
  };

  // One operation at a time. Each is several native calls, and interleaving them breaks things:
  // a `load()` that reads between `save()` deleting the old token and writing the new one would
  // take the gap for an invalidated token and clear the new one.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation, operation);
    queue = result.catch(() => {});
    return result;
  }

  return {
    save: (token, prompt) => serial(() => operations.save(token, prompt)),
    load: (prompt) => serial(() => operations.load(prompt)),
    clear: () => serial(() => operations.clear()),
    has: () => serial(() => operations.has()),
  };
}

/**
 * The app's token store, backed by expo-secure-store. Use this one everywhere: operations are
 * queued per store, so two stores over the same keys could still interleave.
 */
export const tokenStore = createTokenStore();
