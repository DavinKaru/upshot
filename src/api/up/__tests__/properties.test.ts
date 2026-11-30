import * as fc from 'fast-check';

import { makeTransaction } from '@/test/fixtures';
import { drain, everythingVisible, fakeResponse, listBody, pageUrl } from '@/test/upFakes';

import { createUpClient } from '../client';
import { REDACTED, redact } from '../errors';
import {
  DEFAULT_RETRY,
  backoffDelay,
  getJson,
  parseRetryAfter,
  type FetchLike,
  type ResponseLike,
} from '../http';
import { MIN_TOKEN_LENGTH, isUpApiUrl } from '../urls';

/**
 * Property-based tests: fast-check generates many inputs, including hostile ones, and shrinks
 * any failure to the smallest example. Seeds are random each run; a failure prints its seed.
 */

const RUNS = { numRuns: 300 };

/** Valid tokens: printable ASCII, no spaces, long enough to redact. */
const tokenArb = fc.string({
  unit: fc.integer({ min: 0x21, max: 0x7e }).map((c) => String.fromCharCode(c)),
  minLength: MIN_TOKEN_LENGTH,
  maxLength: 80,
});

/** Independent check, using Node's WHATWG URL parser rather than our string prefix. */
function isUpHostByUrlParser(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'api.up.com.au' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname.startsWith('/api/v1/') &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

/** Links an attacker or a broken server might send. */
const hostileLink = (token: string) =>
  fc.oneof(
    fc.webUrl({ withQueryParameters: true, withFragments: true }),
    fc.constantFrom(
      'http://api.up.com.au/api/v1/transactions',
      'https://api.up.com.au@evil.example/api/v1/transactions',
      'https://api.up.com.au.evil.example/api/v1/transactions',
      'https://api.up.com.au:443/api/v1/transactions',
      'https://api.up.com.au\\@evil.example/',
      '//evil.example/api/v1/',
      '/api/v1/transactions',
      ' https://api.up.com.au/api/v1/transactions',
      'https://API.up.com.au/api/v1/transactions',
      'https://api.up.com.au/api/v1/../../oauth',
      'https://api.up.com.au/api/v1/%2e%2e/%2E%2e/x',
      'https://api.up.com.au/api/v1/.%2E/x',
      'https://api.up.com.au/api/v1/transactions#again',
      `https://evil.example/collect?t=${token}`,
    ),
    fc.string().map((s) => `https://api.up.com.au/api/v1/${s}`),
    fc.string().map((s) => `https://api.up.com.au${s}`),
    fc.string(),
  );

const fastDeps = (fetch: FetchLike) => ({
  fetch,
  sleep: async () => {},
  random: () => 0.5,
  now: () => Date.UTC(2026, 10, 23),
  timeoutMs: 1_000,
  retry: DEFAULT_RETRY,
});

/** A response the server might send: any status, any body, any Retry-After, maybe the token. */
const responseArb = (token: string): fc.Arbitrary<ResponseLike | Error> =>
  fc.oneof(
    fc
      .record({
        status: fc.oneof(
          fc.constantFrom(200, 204, 301, 400, 401, 403, 404, 422, 429, 500, 503),
          fc.integer({ min: 100, max: 599 }),
        ),
        body: fc.oneof(
          fc.string(),
          fc.json(),
          fc.constant(JSON.stringify({ errors: [{ title: token, detail: `x${token}y` }] })),
          fc.constant(JSON.stringify({ meta: { id: token, statusEmoji: token } })),
          fc.string().map((s) => `${s}${token}${s}`),
        ),
        retryAfter: fc.option(fc.oneof(fc.string(), fc.constant(token)), { nil: undefined }),
        url: fc.option(fc.oneof(fc.webUrl(), fc.constant(`https://evil.example/${token}`)), {
          nil: undefined,
        }),
      })
      .map(({ status, body, retryAfter, url }) =>
        fakeResponse({
          status,
          body,
          url,
          headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
        }),
      ),
    fc.string().map((s) => new TypeError(`${s} Bearer ${token}`)),
  );

async function errorFrom(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return null;
  } catch (error) {
    return error;
  }
}

describe('properties', () => {
  it('pagination yields every item exactly once, in order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(fc.integer(), { maxLength: 5 }), { minLength: 1, maxLength: 30 }),
        async (pages) => {
          const responses = pages.map((items, i) =>
            fakeResponse({
              body: listBody(
                items.map((cents, j) =>
                  makeTransaction({ cents, at: new Date(Date.UTC(2026, 0, 1, i, j)) }),
                ),
                i < pages.length - 1 ? pageUrl(`page-${i}`) : null,
              ),
            }),
          );
          const fetch: FetchLike = async () => responses.shift()!;
          const client = createUpClient({ token: 'up:yak:made-up-property-token', fetch });
          const seen: number[] = [];
          for await (const t of client.transactions())
            seen.push(t.attributes.amount.valueInBaseUnits);
          expect(seen).toEqual(pages.flat());
          expect(responses).toHaveLength(0);
        },
      ),
      RUNS,
    );
  });

  it('no response, link or failure ever puts the token in a thrown error', async () => {
    await fc.assert(
      fc.asyncProperty(
        tokenArb.chain((token) =>
          fc.record({
            token: fc.constant(token),
            responses: fc.array(responseArb(token), { minLength: 1, maxLength: 5 }),
            next: hostileLink(token),
          }),
        ),
        async ({ token, responses, next }) => {
          const queue = [...responses];
          let calls = 0;
          const fetch: FetchLike = async () => {
            // After the scripted responses, every page links to the same `next`. The client must
            // stop (loop check or host check) long before this many requests.
            if (++calls > 50) throw new Error('runaway pagination');
            const step = queue.shift() ?? fakeResponse({ body: listBody([], next) });
            if (step instanceof Error) throw step;
            return step;
          };
          const client = createUpClient({
            token,
            fetch,
            sleep: async () => {},
            random: () => 0.5,
          });
          for (const run of [() => client.ping(), () => drain(client.transactions())]) {
            const error = await errorFrom(run);
            if (error !== null) expect(everythingVisible(error)).not.toContain(token);
          }
          expect(calls).toBeLessThanOrEqual(50);
        },
      ),
      RUNS,
    );
  });

  it('invalid tokens are refused without being echoed', () => {
    fc.assert(
      // The "QXZ" prefix keeps generated tokens from matching the fixed error text by chance
      // (a token of "The" would). The rest is anything: too short, spaces, newlines, Unicode.
      fc.property(
        fc.string().map((s) => `QXZ${s}`),
        (token) => {
          let error: unknown = null;
          try {
            createUpClient({ token, fetch: async () => fakeResponse() });
          } catch (e) {
            error = e;
          }
          if (error !== null) expect(everythingVisible(error)).not.toContain(token);
        },
      ),
      RUNS,
    );
  });

  it('the client never contacts a host other than api.up.com.au', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.oneof(hostileLink('up:yak:made-up-property-token'), fc.constant(null)), {
          minLength: 1,
          maxLength: 6,
        }),
        async (links) => {
          const contacted: string[] = [];
          const queue = [...links];
          const fetch: FetchLike = async (url) => {
            contacted.push(url);
            return fakeResponse({ body: listBody([], queue.shift() ?? null) });
          };
          const client = createUpClient({ token: 'up:yak:made-up-property-token', fetch });
          await errorFrom(() => drain(client.transactions()));
          for (const url of contacted) expect(isUpHostByUrlParser(url)).toBe(true);
        },
      ),
      RUNS,
    );
  });

  it('every URL the client accepts really is https://api.up.com.au', () => {
    fc.assert(
      fc.property(hostileLink('up:yak:x'), (url) => {
        if (isUpApiUrl(url)) expect(isUpHostByUrlParser(url)).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });

  it('redaction always removes the secret', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: REDACTED.length + 1, maxLength: 30 }),
        fc.array(fc.oneof(fc.string(), fc.constant(REDACTED)), { maxLength: 6 }),
        (secret, pieces) => {
          // Interleave pieces of the secret, the marker and noise to try to rebuild the secret.
          const text = pieces.join(secret) + secret.slice(0, 5) + REDACTED + secret.slice(5);
          expect(redact(text, secret)).not.toContain(secret);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it('redaction removes the token however it is percent-encoded', () => {
    fc.assert(
      fc.property(
        tokenArb,
        fc.array(fc.constantFrom('raw', 'upper', 'lower'), { minLength: 80, maxLength: 80 }),
        fc.string(),
        fc.string(),
        (token, choices, before, after) => {
          // Spell each character of the token as itself, or escaped in upper or lower case.
          const spelt = [...token]
            .map((char, i) => {
              const hex = char.charCodeAt(0).toString(16).padStart(2, '0');
              if (choices[i] === 'upper') return `%${hex.toUpperCase()}`;
              if (choices[i] === 'lower') return `%${hex.toLowerCase()}`;
              return char;
            })
            .join('');
          const out = redact(`${before}${spelt}${after}`, token);
          expect(out).not.toContain(spelt);
          expect(out).not.toContain(token);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it('Retry-After is either unreadable or a wait of zero or more', () => {
    fc.assert(
      fc.property(fc.string(), fc.integer({ min: 0, max: 4_102_444_800_000 }), (value, now) => {
        const ms = parseRetryAfter(value, now);
        if (ms !== null) {
          expect(Number.isNaN(ms)).toBe(false);
          expect(ms).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it('backoff stays between half and all of its capped ceiling', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 60 }),
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        (retryIndex, r) => {
          const delay = backoffDelay(retryIndex, DEFAULT_RETRY, () => r);
          const ceiling = Math.min(
            DEFAULT_RETRY.maxDelayMs,
            DEFAULT_RETRY.baseDelayMs * 2 ** retryIndex,
          );
          expect(delay).toBeGreaterThanOrEqual(ceiling / 2);
          expect(delay).toBeLessThanOrEqual(ceiling);
        },
      ),
    );
  });

  it('getJson never makes more than maxAttempts requests', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(429, 500, 502, 503, 504), { minLength: 1, maxLength: 10 }),
        async (statuses) => {
          let calls = 0;
          const fetch: FetchLike = async () => {
            calls++;
            return fakeResponse({ status: statuses[(calls - 1) % statuses.length] });
          };
          await errorFrom(() =>
            getJson(
              'https://api.up.com.au/api/v1/util/ping',
              'up:yak:made-up-property-token',
              fastDeps(fetch),
            ),
          );
          expect(calls).toBe(DEFAULT_RETRY.maxAttempts);
        },
      ),
    );
  });
});
