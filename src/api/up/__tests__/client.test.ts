import { makeAccount, makeTransaction } from '@/test/fixtures';
import {
  FAKE_TOKEN,
  everythingVisible,
  listBody,
  pageUrl,
  recordingSleep,
  scriptedFetch,
  upErrorBody,
} from '@/test/upFakes';

import {
  DEFAULT_MAX_PAGES,
  MAX_ATTEMPTS,
  MAX_TIMER_MS,
  createUpClient,
  paginate,
  toRfc3339,
  type UpClientOptions,
} from '../client';
import {
  UpAbortedError,
  UpRateLimitedError,
  UpRequestError,
  UpServerError,
  UpUnauthorizedError,
  UpUnexpectedResponseError,
} from '../errors';
import { DEFAULT_RETRY, type FetchLike } from '../http';
import type { Page } from '../validate';

const BASE = 'https://api.up.com.au/api/v1';
const PING = { meta: { id: 'made-up-customer', statusEmoji: '⚡️' } };

function client(fetch: FetchLike, options: Partial<UpClientOptions> = {}) {
  return createUpClient({
    token: FAKE_TOKEN,
    fetch,
    sleep: recordingSleep().sleep,
    random: () => 0,
    ...options,
  });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

const tx = (n: number) =>
  makeTransaction({ accountId: 'acc-1', cents: -n, at: new Date(Date.UTC(2026, 10, 1, 0, n)) });

describe('createUpClient', () => {
  it('rejects an invalid token without echoing it', () => {
    const bad = `${FAKE_TOKEN} with a space`;
    expect(() => createUpClient({ token: bad, fetch: scriptedFetch([]) })).toThrow(TypeError);
    try {
      createUpClient({ token: bad, fetch: scriptedFetch([]) });
    } catch (error) {
      expect(everythingVisible(error)).not.toContain(FAKE_TOKEN);
    }
  });

  it('rejects a non-positive timeout', () => {
    expect(() => client(scriptedFetch([]), { timeoutMs: 0 })).toThrow(RangeError);
  });

  it('fails clearly with no fetch available', () => {
    const original = globalThis.fetch;
    try {
      // @ts-expect-error: simulating a platform without fetch
      delete globalThis.fetch;
      expect(() => createUpClient({ token: FAKE_TOKEN })).toThrow(/fetch/);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('uses the global fetch when none is given', async () => {
    const original = globalThis.fetch;
    const fetch = scriptedFetch([{ body: PING }]);
    try {
      globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
      await createUpClient({ token: FAKE_TOKEN }).ping();
      expect(fetch.calls).toHaveLength(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('does not keep the token where logging the client would show it', () => {
    const upClient = client(scriptedFetch([]));
    expect(JSON.stringify(upClient)).not.toContain(FAKE_TOKEN);
    expect(Object.values(upClient).map(String).join()).not.toContain(FAKE_TOKEN);
  });
});

describe('ping', () => {
  it('calls /util/ping and returns the customer ID', async () => {
    const fetch = scriptedFetch([{ body: PING }]);
    await expect(client(fetch).ping()).resolves.toEqual(PING);
    expect(fetch.calls[0]!.url).toBe(`${BASE}/util/ping`);
  });

  it('throws UpUnauthorizedError for a bad token', async () => {
    const fetch = scriptedFetch([{ status: 401, body: upErrorBody(401, 'Not Authorized') }]);
    await expect(client(fetch).ping()).rejects.toBeInstanceOf(UpUnauthorizedError);
  });

  it('throws on a 200 with the wrong shape', async () => {
    const fetch = scriptedFetch([{ body: { data: [] } }]);
    const error = (await caught(client(fetch).ping())) as UpUnexpectedResponseError;
    expect(error.reason).toBe('invalid-shape');
  });
});

describe('accounts', () => {
  it('lists every account across pages, with page[size]=100 by default', async () => {
    const next = `${BASE}/accounts?page%5Bafter%5D=Y3Vyc29y&page%5Bsize%5D=100`;
    const fetch = scriptedFetch([
      { body: listBody([makeAccount('acc-1', 100), makeAccount('acc-2', 200)], next) },
      { body: listBody([makeAccount('acc-3', 300)]) },
    ]);
    const accounts = await collect(client(fetch).accounts());
    expect(accounts.map((a) => a.id)).toEqual(['acc-1', 'acc-2', 'acc-3']);
    expect(fetch.calls.map((c) => c.url)).toEqual([`${BASE}/accounts?page%5Bsize%5D=100`, next]);
  });

  it('passes the account filters', async () => {
    const fetch = scriptedFetch([{ body: listBody([]) }]);
    await collect(
      client(fetch).accounts({ accountType: 'SAVER', ownershipType: 'JOINT', pageSize: 10 }),
    );
    expect(fetch.calls[0]!.url).toBe(
      `${BASE}/accounts?page%5Bsize%5D=10&filter%5BaccountType%5D=SAVER&filter%5BownershipType%5D=JOINT`,
    );
  });

  it.each([0, 101, 1.5, NaN, -1])('rejects page size %p before any request', (pageSize) => {
    const fetch = scriptedFetch([]);
    expect(() => client(fetch).accounts({ pageSize })).toThrow(RangeError);
    expect(fetch.calls).toHaveLength(0);
  });
});

describe('transactions', () => {
  it('passes since, until, status and page size', async () => {
    const fetch = scriptedFetch([{ body: listBody([]) }]);
    await collect(
      client(fetch).transactions({
        since: '2026-10-01T00:00:00+10:00',
        until: new Date(Date.UTC(2026, 10, 1)),
        'filter[status]': 'SETTLED',
        pageSize: 50,
      }),
    );
    expect(fetch.calls[0]!.url).toBe(
      `${BASE}/transactions?page%5Bsize%5D=50&filter%5Bstatus%5D=SETTLED` +
        '&filter%5Bsince%5D=2026-10-01T00%3A00%3A00%2B10%3A00' +
        '&filter%5Buntil%5D=2026-11-01T00%3A00%3A00.000Z',
    );
  });

  it('passes the category and tag filters', async () => {
    const fetch = scriptedFetch([{ body: listBody([]) }]);
    await collect(
      client(fetch).transactions({ 'filter[category]': 'takeaway', 'filter[tag]': 'Made Up Tag' }),
    );
    expect(fetch.calls[0]!.url).toContain('filter%5Bcategory%5D=takeaway');
    expect(fetch.calls[0]!.url).toContain('filter%5Btag%5D=Made%20Up%20Tag');
  });

  it('rejects an unknown status', () => {
    expect(() =>
      client(scriptedFetch([])).transactions({ 'filter[status]': 'PENDING' as 'HELD' }),
    ).toThrow(RangeError);
  });

  it.each([
    'yesterday',
    '2026-11-01',
    '2026-11-01T00:00:00',
    '2026-13-45T99:00:00Z',
    '2026-02-31T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-11-01T24:00:00Z',
    '2026-11-01T00:60:00Z',
    '2026-11-01T00:00:00+24:00',
    '2026-00-10T00:00:00Z',
    '2026-12-31T23:59:60Z',
    '2026-11-01T12:00:60+11:00',
  ])('rejects the date %p', (since) => {
    expect(() => client(scriptedFetch([])).transactions({ since })).toThrow(RangeError);
  });

  it('rejects an invalid Date', () => {
    expect(() => client(scriptedFetch([])).transactions({ until: new Date(NaN) })).toThrow(
      RangeError,
    );
  });

  it.each([new Date(Date.UTC(10000, 0, 1)), new Date(Date.UTC(-1, 0, 1))])(
    'rejects %p, which toISOString can only write as an expanded year',
    (until) => {
      expect(() => client(scriptedFetch([])).transactions({ until })).toThrow(RangeError);
    },
  );

  it.each(['2028-02-29T00:00:00Z', '2000-02-29T00:00:00Z', '0000-02-29T00:00:00Z'])(
    'accepts the real (if unusual) date %p',
    (since) => {
      expect(() => client(scriptedFetch([])).transactions({ since })).not.toThrow();
    },
  );

  it('yields transactions from every page in order', async () => {
    const fetch = scriptedFetch([
      { body: listBody([tx(1), tx(2)], pageUrl('a')) },
      { body: listBody([tx(3)], pageUrl('b')) },
      { body: listBody([tx(4)]) },
    ]);
    const all = await collect(client(fetch).transactions());
    expect(all.map((t) => t.attributes.amount.valueInBaseUnits)).toEqual([-1, -2, -3, -4]);
  });
});

describe('accountTransactions', () => {
  it('lists one account’s transactions, encoding the ID', async () => {
    const fetch = scriptedFetch([{ body: listBody([tx(1)]) }]);
    const all = await collect(
      client(fetch).accountTransactions('acc/1?x', { 'filter[status]': 'HELD' }),
    );
    expect(all).toHaveLength(1);
    expect(fetch.calls[0]!.url).toBe(
      `${BASE}/accounts/acc%2F1%3Fx/transactions?page%5Bsize%5D=100&filter%5Bstatus%5D=HELD`,
    );
  });

  it('rejects an empty account ID', () => {
    expect(() => client(scriptedFetch([])).accountTransactions('')).toThrow(TypeError);
  });

  it('turns a 404 for an unknown account into UpRequestError', async () => {
    const fetch = scriptedFetch([{ status: 404, body: upErrorBody(404, 'Not Found') }]);
    const error = await caught(collect(client(fetch).accountTransactions('missing')));
    expect(error).toBeInstanceOf(UpRequestError);
    expect((error as UpRequestError).status).toBe(404);
  });
});

describe('categories', () => {
  const categories = [
    {
      type: 'categories',
      id: 'good-life',
      attributes: { name: 'Good Life' },
      relationships: { parent: { data: null }, children: { data: [] } },
    },
  ];

  it('returns every category from one unpaginated request', async () => {
    const fetch = scriptedFetch([{ body: { data: categories } }]);
    await expect(client(fetch).categories()).resolves.toEqual(categories);
    expect(fetch.calls[0]!.url).toBe(`${BASE}/categories`);
  });

  it('can ask for one parent’s children', async () => {
    const fetch = scriptedFetch([{ body: { data: [] } }]);
    await client(fetch).categories({ parentId: 'good-life' });
    expect(fetch.calls[0]!.url).toBe(`${BASE}/categories?filter%5Bparent%5D=good-life`);
  });
});

describe('pagination through the client', () => {
  it('stops after an empty last page', async () => {
    const fetch = scriptedFetch([{ body: listBody([]) }]);
    await expect(collect(client(fetch).transactions())).resolves.toEqual([]);
    expect(fetch.calls).toHaveLength(1);
  });

  it('carries on past an empty page that still has a next link', async () => {
    const fetch = scriptedFetch([
      { body: listBody([], pageUrl('a')) },
      { body: listBody([tx(1)]) },
    ]);
    await expect(collect(client(fetch).transactions())).resolves.toHaveLength(1);
  });

  it('follows many pages', async () => {
    const pages = 250;
    const fetch = scriptedFetch(
      Array.from({ length: pages }, (_, i) => ({
        body: listBody([tx(i)], i < pages - 1 ? pageUrl(`p${i}`) : null),
      })),
    );
    const all = await collect(client(fetch).transactions());
    expect(all).toHaveLength(pages);
    expect(fetch.calls).toHaveLength(pages);
  });

  it('refuses a next link to another host, after yielding the safe pages', async () => {
    const fetch = scriptedFetch([
      { body: listBody([tx(1)], 'https://evil.example/api/v1/transactions?page=2') },
    ]);
    const seen: number[] = [];
    const error = await caught(
      (async () => {
        for await (const t of client(fetch).transactions())
          seen.push(t.attributes.amount.valueInBaseUnits);
      })(),
    );
    expect(seen).toEqual([-1]);
    expect((error as UpUnexpectedResponseError).reason).toBe('unsafe-link');
    expect(fetch.calls).toHaveLength(1);
  });

  it('refuses an http next link', async () => {
    const fetch = scriptedFetch([
      { body: listBody([tx(1)], 'http://api.up.com.au/api/v1/transactions?page%5Bafter%5D=x') },
    ]);
    const error = await caught(collect(client(fetch).transactions()));
    expect((error as UpUnexpectedResponseError).reason).toBe('unsafe-link');
    expect(fetch.calls).toHaveLength(1);
  });

  it('stops when a next link repeats, so a loop cannot run forever', async () => {
    const fetch = scriptedFetch([
      { body: listBody([tx(1)], pageUrl('a')) },
      { body: listBody([tx(2)], pageUrl('b')) },
      { body: listBody([tx(3)], pageUrl('a')) },
    ]);
    const error = await caught(collect(client(fetch).transactions()));
    expect((error as UpUnexpectedResponseError).reason).toBe('pagination-loop');
    expect(fetch.calls).toHaveLength(3);
  });

  it('stops when a page links to itself', async () => {
    const first = `${BASE}/transactions?page%5Bsize%5D=100`;
    const fetch = scriptedFetch([{ body: listBody([tx(1)], first) }]);
    const error = await caught(collect(client(fetch).transactions()));
    expect((error as UpUnexpectedResponseError).reason).toBe('pagination-loop');
  });

  it('stops after maxPages', async () => {
    const fetch = scriptedFetch(
      Array.from({ length: 5 }, (_, i) => ({ body: listBody([tx(i)], pageUrl(`p${i}`)) })),
    );
    const error = await caught(collect(client(fetch, { maxPages: 3 }).transactions()));
    expect((error as UpUnexpectedResponseError).reason).toBe('too-many-pages');
    expect(fetch.calls).toHaveLength(3);
  });

  it('rejects a page in the wrong shape', async () => {
    const fetch = scriptedFetch([{ body: { data: [tx(1)] } }]);
    const error = (await caught(
      collect(client(fetch).transactions()),
    )) as UpUnexpectedResponseError;
    expect(error.reason).toBe('invalid-shape');
  });

  it('stops requesting when the caller stops iterating', async () => {
    const fetch = scriptedFetch([
      { body: listBody([tx(1), tx(2)], pageUrl('a')) },
      { body: listBody([tx(3)]) },
    ]);
    for await (const t of client(fetch).transactions()) {
      expect(t).toBeDefined();
      break;
    }
    expect(fetch.calls).toHaveLength(1);
  });

  it('stops with UpAbortedError when aborted between pages', async () => {
    const controller = new AbortController();
    const fetch = scriptedFetch([
      { body: listBody([tx(1)], pageUrl('a')) },
      { body: listBody([tx(2)]) },
    ]);
    const error = await caught(
      (async () => {
        for await (const t of client(fetch).transactions({}, { signal: controller.signal })) {
          expect(t).toBeDefined();
          controller.abort();
        }
      })(),
    );
    expect(error).toBeInstanceOf(UpAbortedError);
    expect(fetch.calls).toHaveLength(1);
  });
});

describe('paginate', () => {
  const page = <T>(data: T[], next: string | null): Page<T> => ({ data, next });

  it('yields pages in order until next is null', async () => {
    const pages = [page([1], pageUrl('a')), page([2], null)];
    const fetchPage = jest.fn(async () => pages.shift()!);
    const out = await collect(paginate(`${BASE}/x`, fetchPage));
    expect(out.map((p) => p.data)).toEqual([[1], [2]]);
    expect(fetchPage.mock.calls).toEqual([[`${BASE}/x`], [pageUrl('a')]]);
  });

  it('refuses an unsafe first URL', async () => {
    const fetchPage = jest.fn();
    const error = await caught(collect(paginate('https://evil.example/x', fetchPage)));
    expect((error as UpUnexpectedResponseError).reason).toBe('unsafe-link');
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('defaults to a generous page limit', () => {
    expect(DEFAULT_MAX_PAGES).toBeGreaterThanOrEqual(1000);
  });

  it('stops at once if the signal has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchPage = jest.fn();
    const error = await caught(
      collect(paginate(`${BASE}/x`, fetchPage, DEFAULT_MAX_PAGES, controller.signal)),
    );
    expect(error).toBeInstanceOf(UpAbortedError);
    expect(fetchPage).not.toHaveBeenCalled();
  });
});

describe('toRfc3339', () => {
  it('turns a Date into UTC, whatever the device time zone', () => {
    expect(toRfc3339(new Date(Date.UTC(2026, 0, 31, 13, 0)), 'since')).toBe(
      '2026-01-31T13:00:00.000Z',
    );
  });

  it.each(['2026-11-01T00:00:00Z', '2026-11-01T00:00:00.123+11:00', '2026-11-01T00:00:00-05:30'])(
    'passes through the valid string %p',
    (value) => {
      expect(toRfc3339(value, 'since')).toBe(value);
    },
  );
});

describe('next links that repeat a page or leave /api/v1/', () => {
  it('refuses a next link that is the same page with a #fragment', async () => {
    const fetch = scriptedFetch([{ body: listBody([tx(1)], `${pageUrl('a')}#2`) }]);
    const error = (await caught(
      collect(client(fetch).transactions()),
    )) as UpUnexpectedResponseError;
    expect(error.reason).toBe('unsafe-link');
    expect(fetch.calls).toHaveLength(1);
  });

  it('refuses a next link spelt with a dot segment', async () => {
    const fetch = scriptedFetch([
      { body: listBody([tx(1)], `${BASE}/x/../transactions?page%5Bsize%5D=100`) },
    ]);
    const error = (await caught(
      collect(client(fetch).transactions()),
    )) as UpUnexpectedResponseError;
    expect(error.reason).toBe('unsafe-link');
    expect(fetch.calls).toHaveLength(1);
  });

  it.each(['..', '.'])('refuses the account ID %p before any request', (accountId) => {
    const fetch = scriptedFetch([]);
    expect(() => client(fetch).accountTransactions(accountId)).toThrow(TypeError);
    expect(fetch.calls).toHaveLength(0);
  });
});

describe('client options', () => {
  it('uses the defaults for options passed as undefined, so limits stay on', async () => {
    const fetch = scriptedFetch(Array.from({ length: 10 }, () => ({ status: 503 })));
    const upClient = client(fetch, {
      timeoutMs: undefined,
      maxPages: undefined,
      retry: {
        maxAttempts: undefined,
        baseDelayMs: undefined,
        maxDelayMs: undefined,
        maxRetryAfterMs: undefined,
      },
    });
    await expect(upClient.ping()).rejects.toBeInstanceOf(UpServerError);
    expect(fetch.calls).toHaveLength(DEFAULT_RETRY.maxAttempts);
  });

  it('still refuses a long Retry-After when maxRetryAfterMs is passed as undefined', async () => {
    const fetch = scriptedFetch([{ status: 429, headers: { 'Retry-After': '86400' } }]);
    const { sleep, waits } = recordingSleep();
    const upClient = client(fetch, { sleep, retry: { maxRetryAfterMs: undefined } });
    await expect(upClient.ping()).rejects.toBeInstanceOf(UpRateLimitedError);
    expect(waits).toEqual([]);
  });

  it.each([
    ['timeoutMs', { timeoutMs: Infinity }],
    ['timeoutMs', { timeoutMs: 2 ** 31 }],
    ['timeoutMs', { timeoutMs: NaN }],
    ['timeoutMs', { timeoutMs: -1 }],
    ['maxPages', { maxPages: 0 }],
    ['maxPages', { maxPages: NaN }],
    ['maxPages', { maxPages: 1.5 }],
    ['retry.maxAttempts', { retry: { maxAttempts: 0 } }],
    ['retry.maxAttempts', { retry: { maxAttempts: NaN } }],
    ['retry.maxAttempts', { retry: { maxAttempts: 2.5 } }],
    ['retry.maxAttempts', { retry: { maxAttempts: MAX_ATTEMPTS + 1 } }],
    ['retry.baseDelayMs', { retry: { baseDelayMs: -5 } }],
    ['retry.maxDelayMs', { retry: { maxDelayMs: Infinity } }],
    ['retry.maxRetryAfterMs', { retry: { maxRetryAfterMs: MAX_TIMER_MS + 1 } }],
  ] as [string, Partial<UpClientOptions>][])(
    'rejects a bad %s when creating the client',
    (name, options) => {
      expect(() => client(scriptedFetch([]), options)).toThrow(
        new RegExp(name.replace('.', '\\.')),
      );
    },
  );

  it('accepts the largest timeout a timer can hold', async () => {
    const fetch = scriptedFetch([{ body: PING }]);
    await expect(client(fetch, { timeoutMs: MAX_TIMER_MS }).ping()).resolves.toEqual(PING);
  });
});
