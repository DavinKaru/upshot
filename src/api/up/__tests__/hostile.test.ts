import { makeTransaction } from '@/test/fixtures';
import {
  FAKE_TOKEN,
  everythingVisible,
  listBody,
  recordingSleep,
  scriptedFetch,
  upErrorBody,
} from '@/test/upFakes';

import { createUpClient, loopKey } from '../client';
import {
  UpAbortedError,
  UpApiError,
  UpRateLimitedError,
  UpRequestError,
  UpUnexpectedResponseError,
} from '../errors';
import type { FetchLike, ResponseLike } from '../http';

/** Responses from a broken platform or a hostile server, found in adversarial review. */

const BASE = 'https://api.up.com.au/api/v1';
const PING = { meta: { id: 'made-up-customer', statusEmoji: '⚡️' } };
const tx = (n: number) =>
  makeTransaction({ accountId: 'acc-1', cents: -n, at: new Date(Date.UTC(2026, 10, 1, 0, n)) });

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

describe('loopKey', () => {
  it('spells escaped and plain brackets, in either hex case, the same way', () => {
    const plain = `${BASE}/transactions?page[size]=100`;
    expect(loopKey(`${BASE}/transactions?page%5bsize%5d=100`)).toBe(plain);
    expect(loopKey(`${BASE}/transactions?page%5Bsize%5D=100`)).toBe(plain);
    expect(loopKey(plain)).toBe(plain);
  });

  it('decodes escaped letters and symbols', () => {
    expect(loopKey(`${BASE}/%61ccounts?x=%7E%2d`)).toBe(`${BASE}/accounts?x=~-`);
  });

  it('keeps escapes of delimiters and spaces, in upper case', () => {
    expect(loopKey(`${BASE}/t?a=%26%3d%2F%20%2b%25`)).toBe(`${BASE}/t?a=%26%3D%2F%20%2B%25`);
  });
});

describe('a next link with brackets escaped one way, then the other', () => {
  it('stops before re-requesting the page, so no transaction is yielded twice', async () => {
    const fetch = scriptedFetch([
      { body: listBody([tx(1)], `${BASE}/transactions?page%5Bafter%5D=c1&page%5Bsize%5D=100`) },
      { body: listBody([tx(2)], `${BASE}/transactions?page[after]=c1&page[size]=100`) },
      { body: listBody([tx(2)]) },
    ]);
    const client = createUpClient({ token: FAKE_TOKEN, fetch, sleep: recordingSleep().sleep });
    const seen: string[] = [];
    const error = await caught(
      (async () => {
        for await (const t of client.transactions()) seen.push(t.id);
      })(),
    );
    expect((error as UpUnexpectedResponseError).reason).toBe('pagination-loop');
    expect(fetch.calls).toHaveLength(2);
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe('a token echoed with lower-case percent-escapes', () => {
  const lowerHex = encodeURIComponent(FAKE_TOKEN).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

  it('is redacted from Up’s error text', async () => {
    expect(decodeURIComponent(lowerHex)).toBe(FAKE_TOKEN);
    const fetch = scriptedFetch([
      { status: 400, body: upErrorBody(400, `Bad token ${lowerHex}`, `Got Bearer ${lowerHex}`) },
    ]);
    const client = createUpClient({ token: FAKE_TOKEN, fetch, sleep: recordingSleep().sleep });
    const error = await caught(client.ping());
    expect(error).toBeInstanceOf(UpRequestError);
    expect(everythingVisible(error)).not.toContain(lowerHex);
    expect(decodeURIComponent(everythingVisible(error))).not.toContain(FAKE_TOKEN);
  });
});

describe('a next link that is the same page spelt differently', () => {
  it('stops before re-requesting the page, so no transaction is yielded twice', async () => {
    const first = `${BASE}/transactions?page%5Bsize%5D=100`;
    const fetch = scriptedFetch([
      { body: listBody([tx(1), tx(2)], `${BASE}/transactions?page%5bsize%5d=100`) },
      { body: listBody([tx(1), tx(2)], first) },
    ]);
    const client = createUpClient({ token: FAKE_TOKEN, fetch, sleep: recordingSleep().sleep });
    const seen: string[] = [];
    const error = await caught(
      (async () => {
        for await (const t of client.transactions()) seen.push(t.id);
      })(),
    );
    expect((error as UpUnexpectedResponseError).reason).toBe('pagination-loop');
    expect(fetch.calls).toHaveLength(1);
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe.each(['status', 'url'] as const)('a response whose %s getter throws', (prop) => {
  // The getter's error describes the request, Authorization header included.
  const fetch: FetchLike = async (url, init) => {
    const response: ResponseLike = {
      status: 200,
      url,
      headers: { get: () => null },
      text: async () => '{}',
    };
    Object.defineProperty(response, prop, {
      get() {
        throw new Error(`Response for GET ${url} with headers ${JSON.stringify(init.headers)}`);
      },
    });
    return response;
  };

  it('surfaces as an UpApiError that does not contain the token', async () => {
    const client = createUpClient({ token: FAKE_TOKEN, fetch, sleep: recordingSleep().sleep });
    const error = await caught(client.ping());
    expect(error).toBeInstanceOf(UpApiError);
    expect((error as UpUnexpectedResponseError).reason).toBe('unexpected-status');
    expect(everythingVisible(error)).not.toContain(FAKE_TOKEN);
  });
});

describe('a Retry-After too large to represent', () => {
  it('is reported at once, not ignored and retried on backoff', async () => {
    const huge = '9'.repeat(17);
    const fetch = scriptedFetch([
      { status: 429, headers: { 'Retry-After': huge } },
      { status: 429, headers: { 'Retry-After': huge } },
      { status: 429, headers: { 'Retry-After': huge } },
      { body: PING },
    ]);
    const { sleep, waits } = recordingSleep();
    const client = createUpClient({ token: FAKE_TOKEN, fetch, sleep, random: () => 0 });
    const error = await caught(client.ping());
    expect(error).toBeInstanceOf(UpRateLimitedError);
    expect((error as UpRateLimitedError).message).toMatch(/very long time/);
    expect(fetch.calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });
});

describe('a body that happens to match an internal marker', () => {
  it('is invalid JSON, not a cancellation', async () => {
    const fetch = scriptedFetch([{ body: 'stopped' }]);
    const client = createUpClient({ token: FAKE_TOKEN, fetch, sleep: recordingSleep().sleep });
    const error = await caught(client.ping());
    expect(error).not.toBeInstanceOf(UpAbortedError);
    expect((error as UpUnexpectedResponseError).reason).toBe('invalid-json');
  });
});

describe('aborting part way through a page', () => {
  it('stops yielding the rest of the page', async () => {
    const fetch = scriptedFetch([{ body: listBody([tx(1), tx(2), tx(3)]) }]);
    const client = createUpClient({ token: FAKE_TOKEN, fetch, sleep: recordingSleep().sleep });
    const controller = new AbortController();
    const iterator = client.transactions({}, { signal: controller.signal });
    await iterator.next();
    controller.abort();
    await expect(iterator.next()).rejects.toBeInstanceOf(UpAbortedError);
  });
});
