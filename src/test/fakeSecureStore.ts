import * as SecureStore from 'expo-secure-store';

import type { SecureStoreLike } from '@/security/tokenStore';

/** In a `failNext` list: let this call through. */
export const NO_FAILURE = undefined as unknown as Error;

type Item = { value: string; options: SecureStore.SecureStoreOptions; invalidated: boolean };

/**
 * An in-memory expo-secure-store. Entries are keyed by service and key, like the real thing.
 * `invalidate()` mimics the OS invalidating the biometric key after biometrics change: entries
 * saved with `requireAuthentication` are still there but read as `null`, which is what
 * expo-secure-store 58 does on both platforms. Entries saved afterwards are fine.
 */
export function fakeSecureStore() {
  const items = new Map<string, Item>();
  const id = (key: string, options?: SecureStore.SecureStoreOptions) =>
    `${options?.keychainService ?? 'app'}/${key}`;
  const state = {
    available: true,
    biometrics: true,
    /** Errors to throw from the next calls, by method. `NO_FAILURE` lets one through. */
    failNext: {} as Partial<Record<'get' | 'set' | 'delete', Error[]>>,
  };
  const takeFailure = (method: 'get' | 'set' | 'delete') => {
    const error = state.failNext[method]?.shift();
    if (error) throw error;
  };

  const store: SecureStoreLike & { calls: string[] } = {
    calls: [],
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    isAvailableAsync: jest.fn(async () => state.available),
    canUseBiometricAuthentication: jest.fn(() => state.biometrics),
    getItemAsync: jest.fn(async (key: string, options?: SecureStore.SecureStoreOptions) => {
      store.calls.push(`get ${id(key, options)}`);
      takeFailure('get');
      const item = items.get(id(key, options));
      if (!item || item.invalidated) return null;
      return item.value;
    }),
    setItemAsync: jest.fn(
      async (key: string, value: string, options: SecureStore.SecureStoreOptions = {}) => {
        store.calls.push(`set ${id(key, options)}`);
        takeFailure('set');
        items.set(id(key, options), { value, options, invalidated: false });
      },
    ),
    deleteItemAsync: jest.fn(async (key: string, options?: SecureStore.SecureStoreOptions) => {
      store.calls.push(`delete ${id(key, options)}`);
      takeFailure('delete');
      items.delete(id(key, options));
    }),
  };
  return {
    store,
    state,
    items,
    invalidate: () => {
      for (const item of items.values()) {
        if (item.options.requireAuthentication) item.invalidated = true;
      }
    },
    has: (key: string, service: string) => items.has(`${service}/${key}`),
    option: (key: string, service: string) => items.get(`${service}/${key}`)?.options,
  };
}
