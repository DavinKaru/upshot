import {
  FAKE_TOKEN,
  everythingVisible,
  hangingFetch,
  recordingSleep,
  scriptedFetch,
  upErrorBody,
} from '@/test/upFakes';

import {
  UpAbortedError,
  UpNetworkError,
  UpRateLimitedError,
  UpRequestError,
  UpServerError,
  UpUnauthorizedError,
  UpUnexpectedResponseError,
} from '../errors';
import {
  DEFAULT_RETRY,
  abortableSleep,
  backoffDelay,
  getJson,
  parseHttpDate,
  parseRetryAfter,
  type FetchLike,
  type HttpDeps,
} from '../http';

const URL = 'https://api.up.com.au/api/v1/util/ping';
const NOW = Date.UTC(2026, 10, 23, 1, 0, 0);
const PING = { meta: { id: 'made-up-customer', statusEmoji: '⚡️' } };

function setup(fetch: FetchLike, overrides: Partial<HttpDeps> = {}) {
  const { sleep, waits } = recordingSleep();
  const deps: HttpDeps = {
    fetch,
    sleep,
    random: () => 0.5,
    now: () => NOW,
    timeoutMs: 1_000,
    retry: DEFAULT_RETRY,
    ...overrides,
  };
  return { deps, waits };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the promise to reject');
}

describe('parseRetryAfter', () => {
  it('reads whole seconds', () => {
    expect(parseRetryAfter('7', NOW)).toBe(7000);
    expect(parseRetryAfter(' 0 ', NOW)).toBe(0);
  });

  it('reads an HTTP date, relative to now', () => {
    expect(parseRetryAfter('Mon, 23 Nov 2026 01:00:30 GMT', NOW)).toBe(30_000);
  });

  it('treats a date in the past as no wait', () => {
    expect(parseRetryAfter('Mon, 23 Nov 2026 00:59:00 GMT', NOW)).toBe(0);
  });

  it.each([null, '', 'soon', '-5', '1.5', '1e3', 'Mon, 99 Nov 2026 99:99:99 GMT', '2026-11-23'])(
    'ignores the missing or unreadable value %p',
    (value) => {
      expect(parseRetryAfter(value, NOW)).toBeNull();
    },
  );

  it('reads a number of seconds too big to represent as an endless wait', () => {
    expect(parseRetryAfter('9'.repeat(30), NOW)).toBe(Infinity);
  });
});

describe('backoffDelay', () => {
  const retry = { ...DEFAULT_RETRY, baseDelayMs: 100, maxDelayMs: 1000 };

  it('doubles each retry, between half and all of the ceiling', () => {
    expect(backoffDelay(0, retry, () => 0)).toBe(50);
    expect(backoffDelay(0, retry, () => 0.999999)).toBeCloseTo(100, 2);
    expect(backoffDelay(1, retry, () => 0)).toBe(100);
    expect(backoffDelay(2, retry, () => 0)).toBe(200);
  });

  it('never goes past the maximum', () => {
    expect(backoffDelay(30, retry, () => 0.999999)).toBeLessThanOrEqual(1000);
  });
});

describe('abortableSleep', () => {
  it('resolves after the wait', async () => {
    await expect(abortableSleep(1)).resolves.toBeUndefined();
  });

  it('rejects at once if already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(abortableSleep(10_000, controller.signal)).rejects.toBeInstanceOf(UpAbortedError);
  });

  it('rejects when aborted part way through', async () => {
    const controller = new AbortController();
    const sleeping = abortableSleep(10_000, controller.signal);
    controller.abort();
    await expect(sleeping).rejects.toBeInstanceOf(UpAbortedError);
  });
});

describe('getJson', () => {
  it('sends a GET with the bearer token and returns the parsed body', async () => {
    const fetch = scriptedFetch([{ body: PING }]);
    const { deps } = setup(fetch);
    await expect(getJson(URL, FAKE_TOKEN, deps)).resolves.toEqual(PING);
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0]!.url).toBe(URL);
    expect(fetch.calls[0]!.init.method).toBe('GET');
    expect(fetch.calls[0]!.init.headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(fetch.calls[0]!.init.headers.Accept).toBe('application/json');
    expect(fetch.calls[0]!.init.redirect).toBe('error');
  });

  it('refuses to request a URL that is not on api.up.com.au', async () => {
    const fetch = scriptedFetch([]);
    const { deps } = setup(fetch);
    const error = await caught(getJson('https://evil.example/api/v1/x', FAKE_TOKEN, deps));
    expect(error).toBeInstanceOf(UpUnexpectedResponseError);
    expect((error as UpUnexpectedResponseError).reason).toBe('unsafe-link');
    expect(fetch.calls).toHaveLength(0);
  });

  describe('429', () => {
    it('waits for Retry-After in seconds, then succeeds', async () => {
      const fetch = scriptedFetch([
        { status: 429, headers: { 'Retry-After': '3' } },
        { body: PING },
      ]);
      const { deps, waits } = setup(fetch);
      await expect(getJson(URL, FAKE_TOKEN, deps)).resolves.toEqual(PING);
      expect(waits).toEqual([3000]);
    });

    it('waits for Retry-After as an HTTP date', async () => {
      const fetch = scriptedFetch([
        { status: 429, headers: { 'retry-after': 'Mon, 23 Nov 2026 01:00:12 GMT' } },
        { body: PING },
      ]);
      const { deps, waits } = setup(fetch);
      await getJson(URL, FAKE_TOKEN, deps);
      expect(waits).toEqual([12_000]);
    });

    it('backs off exponentially when Retry-After is missing', async () => {
      const fetch = scriptedFetch([
        { status: 429 },
        { status: 429 },
        { status: 429 },
        { body: PING },
      ]);
      const { deps, waits } = setup(fetch, { random: () => 0 });
      await getJson(URL, FAKE_TOKEN, deps);
      expect(waits).toEqual([250, 500, 1000]);
    });

    it('backs off when Retry-After is garbage', async () => {
      const fetch = scriptedFetch([
        { status: 429, headers: { 'Retry-After': 'later' } },
        { body: PING },
      ]);
      const { deps, waits } = setup(fetch, { random: () => 0 });
      await getJson(URL, FAKE_TOKEN, deps);
      expect(waits).toEqual([250]);
    });

    it('adds jitter to the backoff', async () => {
      const fetch = scriptedFetch([{ status: 429 }, { body: PING }]);
      const { deps, waits } = setup(fetch, { random: () => 0.5 });
      await getJson(URL, FAKE_TOKEN, deps);
      expect(waits).toEqual([375]);
    });

    it('throws UpRateLimitedError when the retries run out', async () => {
      const fetch = scriptedFetch(Array.from({ length: 4 }, () => ({ status: 429 })));
      const { deps, waits } = setup(fetch);
      const error = await caught(getJson(URL, FAKE_TOKEN, deps));
      expect(error).toBeInstanceOf(UpRateLimitedError);
      expect((error as UpRateLimitedError).retryAfterMs).toBeNull();
      expect(fetch.calls).toHaveLength(DEFAULT_RETRY.maxAttempts);
      expect(waits).toHaveLength(DEFAULT_RETRY.maxAttempts - 1);
    });

    it('reports the last Retry-After when the retries run out', async () => {
      const fetch = scriptedFetch(
        Array.from({ length: 4 }, () => ({ status: 429, headers: { 'Retry-After': '2' } })),
      );
      const { deps } = setup(fetch);
      const error = await caught(getJson(URL, FAKE_TOKEN, deps));
      expect((error as UpRateLimitedError).retryAfterMs).toBe(2000);
    });

    it('gives up at once if Up asks for a longer wait than the maximum', async () => {
      const fetch = scriptedFetch([{ status: 429, headers: { 'Retry-After': '3600' } }]);
      const { deps, waits } = setup(fetch);
      const error = await caught(getJson(URL, FAKE_TOKEN, deps));
      expect(error).toBeInstanceOf(UpRateLimitedError);
      expect((error as UpRateLimitedError).retryAfterMs).toBe(3_600_000);
      expect(waits).toEqual([]);
      expect(fetch.calls).toHaveLength(1);
    });

    it('tries once when maxAttempts is 1', async () => {
      const fetch = scriptedFetch([{ status: 429 }]);
      const { deps } = setup(fetch, { retry: { ...DEFAULT_RETRY, maxAttempts: 1 } });
      await expect(getJson(URL, FAKE_TOKEN, deps)).rejects.toBeInstanceOf(UpRateLimitedError);
      expect(fetch.calls).toHaveLength(1);
    });
  });

  describe('5xx', () => {
    it.each([500, 502, 503, 504])('retries %i and then succeeds', async (status) => {
      const fetch = scriptedFetch([{ status }, { body: PING }]);
      const { deps, waits } = setup(fetch);
      await expect(getJson(URL, FAKE_TOKEN, deps)).resolves.toEqual(PING);
      expect(waits).toHaveLength(1);
    });

    it('throws UpServerError with the last status when retries run out', async () => {
      const fetch = scriptedFetch([
        { status: 500 },
        { status: 502 },
        { status: 503 },
        { status: 504 },
      ]);
      const { deps } = setup(fetch);
      const error = await caught(getJson(URL, FAKE_TOKEN, deps));
      expect(error).toBeInstanceOf(UpServerError);
      expect((error as UpServerError).status).toBe(504);
      expect(fetch.calls).toHaveLength(4);
    });

    it('honours Retry-After on a 503', async () => {
      const fetch = scriptedFetch([
        { status: 503, headers: { 'Retry-After': '1' } },
        { body: PING },
      ]);
      const { deps, waits } = setup(fetch);
      await getJson(URL, FAKE_TOKEN, deps);
      expect(waits).toEqual([1000]);
    });
  });

  describe('4xx', () => {
    it('throws UpUnauthorizedError on 401 without retrying', async () => {
      const fetch = scriptedFetch([{ status: 401, body: upErrorBody(401, 'Not Authorized') }]);
      const { deps, waits } = setup(fetch);
      await expect(getJson(URL, FAKE_TOKEN, deps)).rejects.toBeInstanceOf(UpUnauthorizedError);
      expect(fetch.calls).toHaveLength(1);
      expect(waits).toEqual([]);
    });

    it.each([400, 403, 404, 405, 409, 422])(
      'throws UpRequestError on %i without retrying',
      async (status) => {
        const fetch = scriptedFetch([{ status, body: upErrorBody(status, 'Made-up title') }]);
        const { deps, waits } = setup(fetch);
        const error = await caught(getJson(URL, FAKE_TOKEN, deps));
        expect(error).toBeInstanceOf(UpRequestError);
        expect((error as UpRequestError).status).toBe(status);
        expect((error as UpRequestError).title).toBe('Made-up title');
        expect((error as UpRequestError).detail).toBe('Made-up detail.');
        expect(fetch.calls).toHaveLength(1);
        expect(waits).toEqual([]);
      },
    );

    it('copes with a 4xx whose body is not an Up error', async () => {
      const fetch = scriptedFetch([{ status: 404, body: '<html>nope</html>' }]);
      const { deps } = setup(fetch);
      const error = (await caught(getJson(URL, FAKE_TOKEN, deps))) as UpRequestError;
      expect(error).toBeInstanceOf(UpRequestError);
      expect(error.title).toBeNull();
    });

    it('does not retry a 4xx whose body fails to arrive', async () => {
      const fetch = scriptedFetch([{ status: 403, bodyError: new Error('socket closed') }]);
      const { deps } = setup(fetch);
      await expect(getJson(URL, FAKE_TOKEN, deps)).rejects.toBeInstanceOf(UpRequestError);
      expect(fetch.calls).toHaveLength(1);
    });

    it('redacts the token if Up echoes it in an error', async () => {
      const fetch = scriptedFetch([
        { status: 400, body: upErrorBody(400, `Bad ${FAKE_TOKEN}`, `Token ${FAKE_TOKEN} bad`) },
      ]);
      const { deps } = setup(fetch);
      const error = await caught(getJson(URL, FAKE_TOKEN, deps));
      expect(everythingVisible(error)).not.toContain(FAKE_TOKEN);
    });
  });

  describe('network failures', () => {
    it('retries a failed fetch and then succeeds', async () => {
      const fetch = scriptedFetch([new TypeError('Network request failed'), { body: PING }]);
      const { deps } = setup(fetch);
      await expect(getJson(URL, FAKE_TOKEN, deps)).resolves.toEqual(PING);
    });

    it('throws UpNetworkError when retries run out', async () => {
      const fetch = scriptedFetch(Array.from({ length: 4 }, () => new TypeError('offline')));
      const { deps } = setup(fetch);
      const error = await caught(getJson(URL, FAKE_TOKEN, deps));
      expect(error).toBeInstanceOf(UpNetworkError);
      expect((error as UpNetworkError).timedOut).toBe(false);
      expect(fetch.calls).toHaveLength(4);
    });

    it('retries when the body fails to arrive on a 200', async () => {
      const fetch = scriptedFetch([{ bodyError: new Error('reset') }, { body: PING }]);
      const { deps } = setup(fetch);
      await expect(getJson(URL, FAKE_TOKEN, deps)).resolves.toEqual(PING);
    });

    it('never passes on the original error, which could hold the request', async () => {
      const leaky = Object.assign(new TypeError(`failed: Authorization: Bearer ${FAKE_TOKEN}`), {
        request: { headers: { Authorization: `Bearer ${FAKE_TOKEN}` } },
      });
      const fetch = scriptedFetch([leaky, leaky, leaky, leaky]);
      const { deps } = setup(fetch);
      const error = await caught(getJson(URL, FAKE_TOKEN, deps));
      expect(error).toBeInstanceOf(UpNetworkError);
      expect(everythingVisible(error)).not.toContain(FAKE_TOKEN);
      expect((error as Error).cause).toBeUndefined();
    });
  });

  describe('timeouts', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('times out a request with no response, retries, and reports a timeout', async () => {
      const fetch = jest.fn(hangingFetch());
      const { deps } = setup(fetch, { retry: { ...DEFAULT_RETRY, maxAttempts: 2 } });
      const result = caught(getJson(URL, FAKE_TOKEN, deps));
      await jest.advanceTimersByTimeAsync(1_000);
      await jest.advanceTimersByTimeAsync(1_000);
      const error = await result;
      expect(error).toBeInstanceOf(UpNetworkError);
      expect((error as UpNetworkError).timedOut).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
    });

    it('times out even if fetch ignores the abort signal', async () => {
      const { deps } = setup(hangingFetch(true), { retry: { ...DEFAULT_RETRY, maxAttempts: 1 } });
      const result = caught(getJson(URL, FAKE_TOKEN, deps));
      await jest.advanceTimersByTimeAsync(1_000);
      expect(await result).toBeInstanceOf(UpNetworkError);
    });

    it('times out a body that never finishes arriving', async () => {
      const slowBody: FetchLike = async () => ({
        status: 200,
        headers: { get: () => null },
        text: () => new Promise<string>(() => {}),
      });
      const { deps } = setup(slowBody, { retry: { ...DEFAULT_RETRY, maxAttempts: 1 } });
      const result = caught(getJson(URL, FAKE_TOKEN, deps));
      await jest.advanceTimersByTimeAsync(1_000);
      const error = await result;
      expect(error).toBeInstanceOf(UpNetworkError);
      expect((error as UpNetworkError).timedOut).toBe(true);
    });

    it('does not time out a request that answers in time', async () => {
      const fetch = scriptedFetch([{ body: PING }]);
      const { deps } = setup(fetch);
      await expect(getJson(URL, FAKE_TOKEN, deps)).resolves.toEqual(PING);
    });
  });

  describe('aborts', () => {
    it('throws UpAbortedError without a request if already aborted', async () => {
      const fetch = scriptedFetch([]);
      const { deps } = setup(fetch);
      const controller = new AbortController();
      controller.abort();
      await expect(getJson(URL, FAKE_TOKEN, deps, controller.signal)).rejects.toBeInstanceOf(
        UpAbortedError,
      );
      expect(fetch.calls).toHaveLength(0);
    });

    it('throws UpAbortedError when aborted mid-request, and does not retry', async () => {
      const controller = new AbortController();
      const fetch = jest.fn(hangingFetch(true));
      const { deps } = setup(fetch);
      const result = caught(getJson(URL, FAKE_TOKEN, deps, controller.signal));
      controller.abort();
      expect(await result).toBeInstanceOf(UpAbortedError);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('reports an abort as an abort, not a timeout, even with no retries left', async () => {
      const controller = new AbortController();
      const { deps } = setup(hangingFetch(), { retry: { ...DEFAULT_RETRY, maxAttempts: 1 } });
      const result = caught(getJson(URL, FAKE_TOKEN, deps, controller.signal));
      controller.abort();
      expect(await result).toBeInstanceOf(UpAbortedError);
    });

    it('passes the abort on to fetch', async () => {
      const controller = new AbortController();
      const fetch = jest.fn(hangingFetch());
      const { deps } = setup(fetch);
      const result = caught(getJson(URL, FAKE_TOKEN, deps, controller.signal));
      controller.abort();
      expect(await result).toBeInstanceOf(UpAbortedError);
      expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
    });

    it('stops waiting between retries when aborted', async () => {
      const controller = new AbortController();
      const fetch = scriptedFetch([{ status: 503 }, { body: PING }]);
      const { deps } = setup(fetch, {
        sleep: (ms, signal) => {
          controller.abort();
          return abortableSleep(ms, signal);
        },
      });
      await expect(getJson(URL, FAKE_TOKEN, deps, controller.signal)).rejects.toBeInstanceOf(
        UpAbortedError,
      );
      expect(fetch.calls).toHaveLength(1);
    });
  });

  describe('unexpected responses', () => {
    it('throws on malformed JSON without retrying', async () => {
      const fetch = scriptedFetch([{ body: '{"meta": ' }]);
      const { deps } = setup(fetch);
      const error = await caught(getJson(URL, FAKE_TOKEN, deps));
      expect(error).toBeInstanceOf(UpUnexpectedResponseError);
      expect((error as UpUnexpectedResponseError).reason).toBe('invalid-json');
      expect(fetch.calls).toHaveLength(1);
    });

    it('throws on an empty body', async () => {
      const fetch = scriptedFetch([{ body: '' }]);
      const { deps } = setup(fetch);
      const error = (await caught(getJson(URL, FAKE_TOKEN, deps))) as UpUnexpectedResponseError;
      expect(error.reason).toBe('invalid-json');
    });

    it.each([204, 301, 302, 304])('throws on a %i', async (status) => {
      const fetch = scriptedFetch([{ status, body: '' }]);
      const { deps } = setup(fetch);
      const error = (await caught(getJson(URL, FAKE_TOKEN, deps))) as UpUnexpectedResponseError;
      // A 204 has no JSON body; 3xx is never expected.
      expect(error).toBeInstanceOf(UpUnexpectedResponseError);
      expect(['unexpected-status', 'invalid-json']).toContain(error.reason);
    });

    it('refuses a response that was redirected away from Up', async () => {
      const fetch = scriptedFetch([{ body: PING, url: 'https://evil.example/collect' }]);
      const { deps } = setup(fetch);
      const error = (await caught(getJson(URL, FAKE_TOKEN, deps))) as UpUnexpectedResponseError;
      expect(error.reason).toBe('unexpected-redirect');
    });

    it('accepts a response whose url is Up or not reported', async () => {
      const fetch = scriptedFetch([
        { body: PING, url: URL },
        { body: PING, url: '' },
      ]);
      const { deps } = setup(fetch);
      await expect(getJson(URL, FAKE_TOKEN, deps)).resolves.toEqual(PING);
      await expect(getJson(URL, FAKE_TOKEN, deps)).resolves.toEqual(PING);
    });

    it('throws if fetch resolves to something that is not a response', async () => {
      const fetch: FetchLike = async () => ({}) as never;
      const { deps } = setup(fetch);
      const error = (await caught(getJson(URL, FAKE_TOKEN, deps))) as UpUnexpectedResponseError;
      expect(error.reason).toBe('unexpected-status');
    });

    it('treats a throwing headers object as no Retry-After', async () => {
      const fetch = scriptedFetch([
        async () => ({
          status: 429,
          headers: {
            get: () => {
              throw new Error('boom');
            },
          },
          text: async () => '',
        }),
        { body: PING },
      ]);
      const { deps, waits } = setup(fetch, { random: () => 0 });
      await getJson(URL, FAKE_TOKEN, deps);
      expect(waits).toEqual([250]);
    });
  });
});

describe('parseHttpDate', () => {
  const at = (iso: string) => Date.parse(iso);

  it('reads all three HTTP-date formats (RFC 9110)', () => {
    expect(parseHttpDate('Tue, 24 Nov 2026 00:00:30 GMT', NOW)).toBe(at('2026-11-24T00:00:30Z'));
    expect(parseHttpDate('Tuesday, 24-Nov-26 00:00:30 GMT', NOW)).toBe(at('2026-11-24T00:00:30Z'));
    expect(parseHttpDate('Tue Nov 24 00:00:30 2026', NOW)).toBe(at('2026-11-24T00:00:30Z'));
    expect(parseHttpDate('Sun Nov  6 08:49:37 2026', NOW)).toBe(at('2026-11-06T08:49:37Z'));
  });

  it('reads a two-digit year more than 50 years ahead as last century', () => {
    expect(parseHttpDate('Sunday, 06-Nov-94 08:49:37 GMT', NOW)).toBe(at('1994-11-06T08:49:37Z'));
    expect(parseHttpDate('Monday, 06-Nov-76 08:49:37 GMT', NOW)).toBe(at('2076-11-06T08:49:37Z'));
  });

  it('compares whole dates, not just years, for the 50-year rule', () => {
    expect(parseHttpDate('Thursday, 30-Dec-76 00:00:00 GMT', NOW)).toBe(at('1976-12-30T00:00:00Z'));
    expect(parseRetryAfter('Thursday, 30-Dec-76 00:00:00 GMT', NOW)).toBe(0);
  });

  it('refuses a 60th second, which a JavaScript date cannot hold', () => {
    expect(parseHttpDate('Tue, 24 Nov 2026 00:00:60 GMT', NOW)).toBeNull();
  });

  it.each([
    'Tue, 31 Feb 2026 00:00:00 GMT',
    'Tue, 24 Nov 2026 24:00:00 GMT',
    'Tue, 24 Nov 2026 00:60:00 GMT',
    'Tue, 24 Foo 2026 00:00:00 GMT',
    'Tue, 24 Nov 2026 00:00:00 UTC',
    'tue, 24 nov 2026 00:00:00 GMT',
    '2026-11-24T00:00:30Z',
    '',
  ])('refuses %p', (value) => {
    expect(parseHttpDate(value, NOW)).toBeNull();
  });

  it('is used for Retry-After in every format', async () => {
    const fetch = scriptedFetch([
      { status: 429, headers: { 'Retry-After': 'Monday, 23-Nov-26 01:00:30 GMT' } },
      { status: 429, headers: { 'Retry-After': 'Mon Nov 23 01:00:05 2026' } },
      { body: PING },
    ]);
    const { deps, waits } = setup(fetch);
    await getJson(URL, FAKE_TOKEN, deps);
    expect(waits).toEqual([30_000, 5_000]);
  });
});

describe('getJson with bad limits', () => {
  it('tries once when maxAttempts is not a whole number', async () => {
    const fetch = scriptedFetch([{ status: 503 }]);
    const { deps } = setup(fetch, { retry: { ...DEFAULT_RETRY, maxAttempts: NaN } });
    await expect(getJson(URL, FAKE_TOKEN, deps)).rejects.toBeInstanceOf(UpServerError);
    expect(fetch.calls).toHaveLength(1);
  });

  it('waits for no Retry-After when maxRetryAfterMs is not a number', async () => {
    const fetch = scriptedFetch([{ status: 429, headers: { 'Retry-After': '5' } }]);
    const { deps, waits } = setup(fetch, {
      retry: { ...DEFAULT_RETRY, maxRetryAfterMs: undefined as unknown as number },
    });
    await expect(getJson(URL, FAKE_TOKEN, deps)).rejects.toBeInstanceOf(UpRateLimitedError);
    expect(waits).toEqual([]);
  });
});
