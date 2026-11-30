import * as fc from 'fast-check';
import * as SecureStore from 'expo-secure-store';

import { MIN_TOKEN_LENGTH } from '@/api/up/urls';
import { fakeSecureStore } from '@/test/fakeSecureStore';

import { TOKEN_KEY, createTokenStore } from '../tokenStore';

/**
 * Model-based property test: random sequences of saves, loads, clears, `has` checks, biometric
 * changes and devices without biometrics, compared against a tiny model of what should be
 * stored.
 */

const tokenArb = fc.string({
  unit: fc.integer({ min: 0x21, max: 0x7e }).map((c) => String.fromCharCode(c)),
  minLength: MIN_TOKEN_LENGTH,
  maxLength: 40,
});

type Op =
  | { op: 'save'; token: string }
  | { op: 'saveInvalid'; token: string }
  | { op: 'load' }
  | { op: 'clear' }
  | { op: 'has' }
  | { op: 'biometricsChange' }
  | { op: 'biometrics'; on: boolean };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  tokenArb.map((token) => ({ op: 'save' as const, token })),
  fc.string({ maxLength: 8 }).map((token) => ({ op: 'saveInvalid' as const, token })),
  fc.constant({ op: 'load' as const }),
  fc.constant({ op: 'clear' as const }),
  fc.constant({ op: 'has' as const }),
  fc.constant({ op: 'biometricsChange' as const }),
  fc.boolean().map((on) => ({ op: 'biometrics' as const, on })),
);

describe('token store properties', () => {
  it('behaves like the model for any sequence of operations', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 25 }), async (ops) => {
        const fake = fakeSecureStore();
        const tokens = createTokenStore(fake.store);
        // The model: the saved token, and whether the OS has invalidated it.
        let saved: string | null = null;
        let invalidated = false;

        for (const step of ops) {
          switch (step.op) {
            case 'save': {
              const result = await tokens.save(step.token);
              if (fake.state.biometrics) {
                expect(result).toEqual({ ok: true });
                saved = step.token;
                invalidated = false;
              } else {
                expect(result).toEqual({ ok: false, reason: 'biometrics-unavailable' });
              }
              break;
            }
            case 'saveInvalid':
              expect(await tokens.save(step.token)).toEqual({ ok: false, reason: 'invalid-token' });
              break;
            case 'load': {
              const result = await tokens.load();
              if (saved === null) expect(result).toEqual({ status: 'not-found' });
              else if (invalidated) {
                expect(result).toEqual({ status: 'needs-reconnect' });
                saved = null;
                invalidated = false;
              } else expect(result).toEqual({ status: 'found', token: saved });
              break;
            }
            case 'clear':
              expect(await tokens.clear()).toEqual({ ok: true });
              saved = null;
              invalidated = false;
              break;
            case 'has':
              expect(await tokens.has()).toBe(saved !== null);
              break;
            case 'biometricsChange':
              fake.invalidate();
              if (saved !== null) invalidated = true;
              break;
            case 'biometrics':
              fake.state.biometrics = step.on;
              break;
          }
        }

        // Whatever happened, the token was only ever written with biometrics, on this device.
        for (const [key, , options] of (fake.store.setItemAsync as jest.Mock).mock.calls) {
          if (key !== TOKEN_KEY) continue;
          expect(options.requireAuthentication).toBe(true);
          expect(options.keychainAccessible).toBe(SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('never throws, whatever the native module throws', async () => {
    const failure = fc.oneof(
      fc.string().map((m) => new Error(m)),
      fc.constantFrom(
        new Error('User canceled the operation.'),
        new Error('Lockout'),
        new Error('KeyPermanentlyInvalidatedException'),
      ),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.option(failure, { nil: undefined }), { maxLength: 6 }),
        fc.array(fc.option(failure, { nil: undefined }), { maxLength: 6 }),
        fc.array(fc.option(failure, { nil: undefined }), { maxLength: 6 }),
        tokenArb,
        async (getFailures, setFailures, deleteFailures, token) => {
          const fake = fakeSecureStore();
          const tokens = createTokenStore(fake.store);
          fake.state.failNext = {
            get: getFailures as Error[],
            set: setFailures as Error[],
            delete: deleteFailures as Error[],
          };
          await tokens.save(token);
          const loaded = await tokens.load();
          await tokens.has();
          await tokens.clear();
          if (loaded.status === 'found') expect(loaded.token).toBe(token);
        },
      ),
      { numRuns: 300 },
    );
  });
});
