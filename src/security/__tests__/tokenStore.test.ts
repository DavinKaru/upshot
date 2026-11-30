import * as SecureStore from 'expo-secure-store';

import { NO_FAILURE, fakeSecureStore } from '@/test/fakeSecureStore';
import { FAKE_TOKEN } from '@/test/upFakes';

import {
  MARKER_KEY,
  MARKER_SERVICE,
  TOKEN_KEY,
  TOKEN_SERVICE,
  classifyError,
  createTokenStore,
  tokenStore,
} from '../tokenStore';

function setup() {
  const fake = fakeSecureStore();
  return { ...fake, tokens: createTokenStore(fake.store) };
}

/** Turns [error, reason] rows into objects with a short label, for readable test names. */
function labelled(rows: [Error, string][]) {
  return rows.map(([error, reason]) => ({
    label: JSON.stringify(error.message.split('\n').pop()!.slice(0, 60)),
    error,
    reason,
  }));
}

const ANDROID_CANCEL = new Error(
  "Calling the 'getValueWithKeyAsync' function has failed\n→ Caused by: Could not authenticate the user: User canceled the authentication. Cancel",
);

describe('save', () => {
  it('stores the token with biometrics, this device only, and a marker without them', async () => {
    const { tokens, option } = setup();
    await expect(tokens.save(FAKE_TOKEN, 'Unlock Upshot')).resolves.toEqual({ ok: true });
    expect(option(TOKEN_KEY, TOKEN_SERVICE)).toEqual({
      keychainService: TOKEN_SERVICE,
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      requireAuthentication: true,
      authenticationPrompt: 'Unlock Upshot',
    });
    expect(option(MARKER_KEY, MARKER_SERVICE)).toEqual({
      keychainService: MARKER_SERVICE,
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  });

  it('leaves the prompt to the platform default when none is given', async () => {
    const { tokens, option } = setup();
    await tokens.save(FAKE_TOKEN);
    expect(option(TOKEN_KEY, TOKEN_SERVICE)).not.toHaveProperty('authenticationPrompt');
  });

  it.each(['', '   '])(
    'treats the blank prompt %p as none, because Android refuses an empty one',
    async (prompt) => {
      const { tokens, option, store } = setup();
      await tokens.save(FAKE_TOKEN, prompt);
      expect(option(TOKEN_KEY, TOKEN_SERVICE)).not.toHaveProperty('authenticationPrompt');
      await tokens.load(prompt);
      for (const [key, options] of (store.getItemAsync as jest.Mock).mock.calls) {
        if (key === TOKEN_KEY) expect(options).not.toHaveProperty('authenticationPrompt');
      }
    },
  );

  it('never stores the token without biometrics', async () => {
    const { tokens, state, store } = setup();
    state.biometrics = false;
    await expect(tokens.save(FAKE_TOKEN)).resolves.toEqual({
      ok: false,
      reason: 'biometrics-unavailable',
    });
    expect(store.setItemAsync).not.toHaveBeenCalled();
  });

  it('treats a throwing biometrics check as no biometrics', async () => {
    const { tokens, store } = setup();
    (store.canUseBiometricAuthentication as jest.Mock).mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(tokens.save(FAKE_TOKEN)).resolves.toEqual({
      ok: false,
      reason: 'biometrics-unavailable',
    });
    expect(store.setItemAsync).not.toHaveBeenCalled();
  });

  it('fails when secure storage is unavailable', async () => {
    const { tokens, state, store } = setup();
    state.available = false;
    await expect(tokens.save(FAKE_TOKEN)).resolves.toEqual({ ok: false, reason: 'unavailable' });
    expect(store.setItemAsync).not.toHaveBeenCalled();
  });

  it('treats a throwing availability check as unavailable', async () => {
    const { tokens, store } = setup();
    (store.isAvailableAsync as jest.Mock).mockRejectedValue(new Error('no module'));
    await expect(tokens.save(FAKE_TOKEN)).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });

  it.each(['', 'short', `${FAKE_TOKEN}\n`, ` ${FAKE_TOKEN}`, 42])(
    'refuses the invalid token %p without touching storage',
    async (token) => {
      const { tokens, store } = setup();
      await expect(tokens.save(token as string)).resolves.toEqual({
        ok: false,
        reason: 'invalid-token',
      });
      expect(store.calls).toEqual([]);
    },
  );

  it('deletes any old token before writing, so an invalidated item cannot block the write', async () => {
    const { tokens, store } = setup();
    await tokens.save(FAKE_TOKEN);
    expect(store.calls).toEqual([
      `delete ${TOKEN_SERVICE}/${TOKEN_KEY}`,
      `delete ${MARKER_SERVICE}/${MARKER_KEY}`,
      `set ${TOKEN_SERVICE}/${TOKEN_KEY}`,
      `set ${MARKER_SERVICE}/${MARKER_KEY}`,
    ]);
  });

  it('replaces an earlier token', async () => {
    const { tokens } = setup();
    await tokens.save(FAKE_TOKEN);
    const second = `${FAKE_TOKEN}SECOND`;
    await tokens.save(second);
    await expect(tokens.load()).resolves.toEqual({ status: 'found', token: second });
  });

  it('fails without writing if the old token cannot be deleted', async () => {
    const { tokens, state, store } = setup();
    state.failNext.delete = [new Error('errSecIO')];
    await expect(tokens.save(FAKE_TOKEN)).resolves.toEqual({ ok: false, reason: 'storage-error' });
    expect(store.setItemAsync).not.toHaveBeenCalled();
  });

  it.each(
    labelled([
      [ANDROID_CANCEL, 'cancelled'],
      [new Error('Could not authenticate the user: Lockout. Too many attempts'), 'locked-out'],
      [
        new Error('Could not authenticate the user: No biometrics are currently enrolled'),
        'biometrics-unavailable',
      ],
      [
        new Error(
          'Could not encrypt the value: The key has been permanently invalidated and cannot be reinitialized',
        ),
        'invalidated',
      ],
      [new Error('Something nobody expected'), 'storage-error'],
    ]),
  )(
    'reports a failed write ($label) as $reason and leaves nothing behind',
    async ({ error, reason }) => {
      const { tokens, state, has } = setup();
      state.failNext.set = [error];
      await expect(tokens.save(FAKE_TOKEN)).resolves.toEqual({ ok: false, reason });
      expect(has(TOKEN_KEY, TOKEN_SERVICE)).toBe(false);
      expect(has(MARKER_KEY, MARKER_SERVICE)).toBe(false);
    },
  );

  it('rolls back the token if the marker cannot be written', async () => {
    const { tokens, state, has } = setup();
    // The first write (the token) works; the second (the marker) fails.
    state.failNext.set = [NO_FAILURE, new Error('disk full')];
    await expect(tokens.save(FAKE_TOKEN)).resolves.toEqual({ ok: false, reason: 'storage-error' });
    expect(has(TOKEN_KEY, TOKEN_SERVICE)).toBe(false);
    expect(has(MARKER_KEY, MARKER_SERVICE)).toBe(false);
  });
});

describe('load', () => {
  it('returns the saved token', async () => {
    const { tokens } = setup();
    await tokens.save(FAKE_TOKEN);
    await expect(tokens.load('Unlock Upshot')).resolves.toEqual({
      status: 'found',
      token: FAKE_TOKEN,
    });
  });

  it('asks with biometrics and the given prompt', async () => {
    const { tokens, store } = setup();
    await tokens.save(FAKE_TOKEN);
    await tokens.load('Unlock Upshot');
    expect(store.getItemAsync).toHaveBeenCalledWith(
      TOKEN_KEY,
      expect.objectContaining({
        requireAuthentication: true,
        authenticationPrompt: 'Unlock Upshot',
      }),
    );
  });

  it('says not-found when nothing was ever saved', async () => {
    const { tokens } = setup();
    await expect(tokens.load()).resolves.toEqual({ status: 'not-found' });
  });

  it('treats an invalidated token as gone: clears it and asks to reconnect', async () => {
    const { tokens, invalidate, has } = setup();
    await tokens.save(FAKE_TOKEN);
    invalidate();
    await expect(tokens.load()).resolves.toEqual({ status: 'needs-reconnect' });
    expect(has(TOKEN_KEY, TOKEN_SERVICE)).toBe(false);
    expect(has(MARKER_KEY, MARKER_SERVICE)).toBe(false);
    // And afterwards it's simply not connected, rather than asking again forever.
    await expect(tokens.load()).resolves.toEqual({ status: 'not-found' });
    await expect(tokens.has()).resolves.toBe(false);
  });

  it('also treats a thrown invalidation error as gone', async () => {
    const { tokens, state, has } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.get = [
      NO_FAILURE, // the marker read works
      new Error(
        'android.security.keystore.KeyPermanentlyInvalidatedException: Key permanently invalidated',
      ),
    ];
    await expect(tokens.load()).resolves.toEqual({ status: 'needs-reconnect' });
    expect(has(TOKEN_KEY, TOKEN_SERVICE)).toBe(false);
  });

  it('still reports needs-reconnect if clearing the leftovers fails', async () => {
    const { tokens, invalidate, state } = setup();
    await tokens.save(FAKE_TOKEN);
    invalidate();
    state.failNext.delete = [new Error('errSecIO'), new Error('errSecIO')];
    await expect(tokens.load()).resolves.toEqual({ status: 'needs-reconnect' });
  });

  it.each(
    labelled([
      [ANDROID_CANCEL, 'cancelled'],
      [
        new Error(
          "Calling the 'getValueWithKeyAsync' function has failed\n→ Caused by: User canceled the operation.",
        ),
        'cancelled',
      ],
      [
        new Error('Could not authenticate the user: Lockout permanent. Too many attempts'),
        'locked-out',
      ],
      [new Error('Could not authenticate the user: Timeout. Took too long'), 'auth-failed'],
      [new Error('User interaction is not allowed.'), 'auth-failed'],
      [
        new Error(
          'Could not authenticate the user: Cannot display biometric prompt when the app is not in the foreground',
        ),
        'auth-failed',
      ],
      [
        new Error(
          'Could not authenticate the user: No hardware available for biometric authentication.',
        ),
        'biometrics-unavailable',
      ],
      [
        new Error("Could not decrypt the value for key 'upshot.upToken'. Caused by: bad tag"),
        'storage-error',
      ],
    ]),
  )('keeps the token when the read fails with $label ($reason)', async ({ error, reason }) => {
    const { tokens, state, has } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.get = [NO_FAILURE, error];
    await expect(tokens.load()).resolves.toEqual({ status: 'failed', reason });
    expect(has(TOKEN_KEY, TOKEN_SERVICE)).toBe(true);
  });

  it('fails without prompting if the marker cannot be read', async () => {
    const { tokens, state, store } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.get = [new Error('errSecIO')];
    await expect(tokens.load()).resolves.toEqual({ status: 'failed', reason: 'storage-error' });
    expect(store.getItemAsync).toHaveBeenCalledTimes(1);
  });

  it('fails when secure storage is unavailable', async () => {
    const { tokens, state } = setup();
    state.available = false;
    await expect(tokens.load()).resolves.toEqual({ status: 'failed', reason: 'unavailable' });
  });

  it('restores a missing marker when the token is there', async () => {
    const { tokens, store, has } = setup();
    await store.setItemAsync(TOKEN_KEY, FAKE_TOKEN, {
      keychainService: TOKEN_SERVICE,
      requireAuthentication: true,
    });
    await expect(tokens.load()).resolves.toEqual({ status: 'found', token: FAKE_TOKEN });
    expect(has(MARKER_KEY, MARKER_SERVICE)).toBe(true);
  });

  it('still returns the token if restoring the marker fails', async () => {
    const { tokens, store, state } = setup();
    await store.setItemAsync(TOKEN_KEY, FAKE_TOKEN, { keychainService: TOKEN_SERVICE });
    state.failNext.set = [new Error('disk full')];
    await expect(tokens.load()).resolves.toEqual({ status: 'found', token: FAKE_TOKEN });
  });

  it('clears a stored value that is not a valid token', async () => {
    const { tokens, store, has } = setup();
    await store.setItemAsync(TOKEN_KEY, 'not a token', { keychainService: TOKEN_SERVICE });
    await store.setItemAsync(MARKER_KEY, '1', { keychainService: MARKER_SERVICE });
    await expect(tokens.load()).resolves.toEqual({ status: 'needs-reconnect' });
    expect(has(TOKEN_KEY, TOKEN_SERVICE)).toBe(false);
  });

  it('never puts native error text in its result', async () => {
    const { tokens, state } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.get = [NO_FAILURE, new Error(`weird ${FAKE_TOKEN}`)];
    const result = await tokens.load();
    expect(JSON.stringify(result)).not.toContain('weird');
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
  });
});

describe('clear', () => {
  it('deletes the token and the marker', async () => {
    const { tokens, has } = setup();
    await tokens.save(FAKE_TOKEN);
    await expect(tokens.clear()).resolves.toEqual({ ok: true });
    expect(has(TOKEN_KEY, TOKEN_SERVICE)).toBe(false);
    expect(has(MARKER_KEY, MARKER_SERVICE)).toBe(false);
  });

  it('is fine when there is nothing to clear', async () => {
    const { tokens } = setup();
    await expect(tokens.clear()).resolves.toEqual({ ok: true });
  });

  it('never prompts: deletes are made without requireAuthentication', async () => {
    const { tokens, store } = setup();
    await tokens.clear();
    for (const [, options] of (store.deleteItemAsync as jest.Mock).mock.calls) {
      expect(options.requireAuthentication).toBeUndefined();
    }
  });

  it('still deletes the marker when deleting the token fails, and reports the failure', async () => {
    const { tokens, state, has } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.delete = [new Error('errSecIO')];
    await expect(tokens.clear()).resolves.toEqual({ ok: false, reason: 'storage-error' });
    expect(has(MARKER_KEY, MARKER_SERVICE)).toBe(false);
  });

  it('fails when secure storage is unavailable', async () => {
    const { tokens, state } = setup();
    state.available = false;
    await expect(tokens.clear()).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('has', () => {
  it('is false before saving and true after, without prompting', async () => {
    const { tokens, store } = setup();
    await expect(tokens.has()).resolves.toBe(false);
    await tokens.save(FAKE_TOKEN);
    (store.getItemAsync as jest.Mock).mockClear();
    await expect(tokens.has()).resolves.toBe(true);
    for (const [, options] of (store.getItemAsync as jest.Mock).mock.calls) {
      expect(options.requireAuthentication).toBeUndefined();
    }
  });

  it('is false after clearing', async () => {
    const { tokens } = setup();
    await tokens.save(FAKE_TOKEN);
    await tokens.clear();
    await expect(tokens.has()).resolves.toBe(false);
  });

  it('is false when storage is unavailable or fails', async () => {
    const { tokens, state } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.get = [new Error('errSecIO')];
    await expect(tokens.has()).resolves.toBe(false);
    state.available = false;
    await expect(tokens.has()).resolves.toBe(false);
  });
});

describe('classifyError', () => {
  it.each([
    ['User canceled the authentication', 'cancelled'],
    ['User canceled the operation.', 'cancelled'],
    ['Lockout', 'locked-out'],
    ['Lockout permanent', 'locked-out'],
    ['No biometrics enrolled', 'biometrics-unavailable'],
    ['Hardware not present', 'biometrics-unavailable'],
    ['Hardware unavailable', 'biometrics-unavailable'],
    ['Biometric authentication is unsupported', 'biometrics-unavailable'],
    ['Biometric authentication requires Android API 23', 'biometrics-unavailable'],
    ['An update is required before the biometrics can be used', 'biometrics-unavailable'],
    ['Biometric authentication status is unknown', 'biometrics-unavailable'],
    ['No device credential', 'biometrics-unavailable'],
    ['You must set `NSFaceIDUsageDescription` in your Info.plist file', 'biometrics-unavailable'],
    ['Authentication failed. Provided passphrase/PIN is incorrect', 'auth-failed'],
    ['Authentication is already in progress', 'auth-failed'],
    ['Timeout', 'auth-failed'],
    ['The key has been permanently invalidated and cannot be reinitialized', 'invalidated'],
    ['KeyPermanentlyInvalidatedException', 'invalidated'],
    ['I/O error.', 'storage-error'],
  ])('classifies %p as %s', (message, reason) => {
    expect(classifyError(new Error(message))).toBe(reason);
  });

  it('copes with thrown values that are not errors', () => {
    expect(classifyError('User canceled the operation.')).toBe('cancelled');
    expect(classifyError(undefined)).toBe('storage-error');
  });
});

describe('tokenStore', () => {
  it('is wired to expo-secure-store', () => {
    expect(typeof tokenStore.save).toBe('function');
    expect(typeof tokenStore.load).toBe('function');
    expect(typeof tokenStore.clear).toBe('function');
    expect(typeof tokenStore.has).toBe('function');
  });
});

describe('native failures in odd shapes', () => {
  it('load returns a result when the store rejects with a value String() cannot convert', async () => {
    const { tokens, store } = setup();
    await tokens.save(FAKE_TOKEN);
    (store.getItemAsync as jest.Mock).mockImplementationOnce(() =>
      Promise.reject(Object.create(null)),
    );
    await expect(tokens.load()).resolves.toEqual({ status: 'failed', reason: 'storage-error' });
  });

  it('load and save return results when an error’s message is not a string', async () => {
    const odd = () =>
      Object.assign(new Error('placeholder'), { message: Symbol('native') as unknown as string });
    const { tokens, state } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.get = [NO_FAILURE, odd()];
    await expect(tokens.load()).resolves.toEqual({ status: 'failed', reason: 'storage-error' });
    state.failNext.set = [odd()];
    await expect(tokens.save(FAKE_TOKEN)).resolves.toEqual({ ok: false, reason: 'storage-error' });
  });

  it('clear returns a result when a delete throws synchronously, and still deletes the rest', async () => {
    const { tokens, store, has } = setup();
    await tokens.save(FAKE_TOKEN);
    (store.deleteItemAsync as jest.Mock).mockImplementationOnce(() => {
      throw new Error('Made-up synchronous failure');
    });
    await expect(tokens.clear()).resolves.toEqual({ ok: false, reason: 'storage-error' });
    expect(has(MARKER_KEY, MARKER_SERVICE)).toBe(false);
  });
});

describe('load when the marker cannot be read', () => {
  it('classifies the error like a failed token read, for example on a locked iPhone', async () => {
    const { tokens, state } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.get = [
      new Error(
        "Calling the 'getValueWithKeyAsync' function has failed\n→ Caused by: User interaction is not allowed.",
      ),
    ];
    await expect(tokens.load()).resolves.toEqual({ status: 'failed', reason: 'auth-failed' });
  });

  it('reports an invalidation-looking marker error as a storage error', async () => {
    const { tokens, state, has } = setup();
    await tokens.save(FAKE_TOKEN);
    state.failNext.get = [new Error('KeyPermanentlyInvalidatedException')];
    await expect(tokens.load()).resolves.toEqual({ status: 'failed', reason: 'storage-error' });
    expect(has(TOKEN_KEY, TOKEN_SERVICE)).toBe(true);
  });
});

describe('operations at the same time', () => {
  const SECOND = `${FAKE_TOKEN}SECOND`;

  it('a load running alongside a save does not undo the save', async () => {
    const { tokens } = setup();
    await tokens.save(FAKE_TOKEN);
    const [saved, loaded] = await Promise.all([tokens.save(SECOND), tokens.load()]);
    expect(saved).toEqual({ ok: true });
    expect(loaded).toEqual({ status: 'found', token: SECOND });
    await expect(tokens.load()).resolves.toEqual({ status: 'found', token: SECOND });
  });

  it('runs operations one at a time, in the order they were called', async () => {
    const { tokens, store } = setup();
    await Promise.all([tokens.save(FAKE_TOKEN), tokens.has(), tokens.clear(), tokens.load()]);
    expect(store.calls).toEqual([
      // save
      `delete ${TOKEN_SERVICE}/${TOKEN_KEY}`,
      `delete ${MARKER_SERVICE}/${MARKER_KEY}`,
      `set ${TOKEN_SERVICE}/${TOKEN_KEY}`,
      `set ${MARKER_SERVICE}/${MARKER_KEY}`,
      // has
      `get ${MARKER_SERVICE}/${MARKER_KEY}`,
      // clear
      `delete ${TOKEN_SERVICE}/${TOKEN_KEY}`,
      `delete ${MARKER_SERVICE}/${MARKER_KEY}`,
      // load
      `get ${MARKER_SERVICE}/${MARKER_KEY}`,
      `get ${TOKEN_SERVICE}/${TOKEN_KEY}`,
    ]);
  });

  it('keeps going after an operation throws unexpectedly', async () => {
    const { tokens, store } = setup();
    (store.isAvailableAsync as jest.Mock).mockImplementationOnce(() => {
      throw new Error('synchronous native failure');
    });
    const [first, second] = await Promise.all([tokens.has(), tokens.save(FAKE_TOKEN)]);
    expect(first).toBe(false);
    expect(second).toEqual({ ok: true });
  });
});
