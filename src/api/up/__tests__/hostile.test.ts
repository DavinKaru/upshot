import { makeTransaction } from '@/test/fixtures';
import {
  FAKE_TOKEN,
  everythingVisible,
  listBody,
  recordingSleep,
  scriptedFetch,
} from '@/test/upFakes';

import { createUpClient, loopKey } from '../client';
import { UpApiError, UpRateLimitedError, UpUnexpectedResponseError } from '../errors';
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
  it('upper-cases percent-escape hex', () => {
    expect(loopKey(`${BASE}/transactions?page%5bsize%5d=100`)).toBe(
      `${BASE}/transactions?page%5Bsize%5D=100`,
    );
  });

  it('decodes escaped characters that never need escaping', () => {
    expect(loopKey(`${BASE}/%61ccounts?x=%7E%2d`)).toBe(`${BASE}/accounts?x=~-`);
  });

  it('keeps escapes that matter', () => {
    expect(loopKey(`${BASE}/t?a=%26%3D%2F%20`)).toBe(`${BASE}/t?a=%26%3D%2F%20`);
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
