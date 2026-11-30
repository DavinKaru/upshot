import {
  UpAbortedError,
  UpApiError,
  UpNetworkError,
  UpRateLimitedError,
  UpRequestError,
  UpServerError,
  UpUnauthorizedError,
  UpUnexpectedResponseError,
  serverText,
} from './errors';
import { isUpApiUrl } from './urls';

/** The parts of a `fetch` response the client reads. A real `Response` fits. */
export interface ResponseLike {
  status: number;
  /** The final URL after any redirects. Empty or missing when the platform doesn't report it. */
  url?: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface RequestInitLike {
  method: 'GET';
  headers: Record<string, string>;
  signal: AbortSignal;
  /** Asks `fetch` not to follow redirects. Some platforms ignore this; see `ensureFromUp`. */
  redirect: 'error';
}

export type FetchLike = (url: string, init: RequestInitLike) => Promise<ResponseLike>;

export interface RetryOptions {
  /** Total tries for one request, including the first. */
  maxAttempts: number;
  /** Backoff before the first retry, before jitter. Doubles each retry. */
  baseDelayMs: number;
  /** Most we back off between tries, before jitter. */
  maxDelayMs: number;
  /** If Up asks us to wait longer than this, give up and throw `UpRateLimitedError`. */
  maxRetryAfterMs: number;
}

export const DEFAULT_RETRY: RetryOptions = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  maxRetryAfterMs: 60_000,
};

export const DEFAULT_TIMEOUT_MS = 15_000;

export interface HttpDeps {
  fetch: FetchLike;
  /** Waits `ms`, rejecting early with `UpAbortedError` if `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A number in [0, 1), for jitter. */
  random: () => number;
  /** Milliseconds since the epoch, for `Retry-After` dates. */
  now: () => number;
  timeoutMs: number;
  retry: RetryOptions;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UpAbortedError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UpAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Reads a `Retry-After` header: either whole seconds or an HTTP date. Returns milliseconds to
 * wait (0 for a date in the past, `Infinity` for a number of seconds too big to represent), or
 * `null` when the header is missing or unreadable.
 */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    // Far too long to wait, but clearly a request to wait: report it rather than ignore it.
    return Number.isSafeInteger(seconds) ? seconds * 1000 : Infinity;
  }
  const at = parseHttpDate(trimmed, now);
  return at === null ? null : Math.max(0, at - now);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = MONTHS.join('|');
const DAY = 'Mon|Tue|Wed|Thu|Fri|Sat|Sun';
const LONG_DAY = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const TIME = '(\\d{2}):(\\d{2}):(\\d{2})';
// RFC 9110 §5.6.7: recipients must accept all three formats.
const IMF_FIXDATE = new RegExp(`^(?:${DAY}), (\\d{2}) (${MONTH}) (\\d{4}) ${TIME} GMT$`);
const RFC_850 = new RegExp(`^(?:${LONG_DAY}), (\\d{2})-(${MONTH})-(\\d{2}) ${TIME} GMT$`);
const ASCTIME = new RegExp(`^(?:${DAY}) (${MONTH}) ([ \\d]\\d) ${TIME} (\\d{4})$`);

/**
 * Parses an HTTP date into milliseconds since the epoch, or `null`. Done by hand rather than with
 * `Date.parse`, whose accepted formats vary between JavaScript engines (Hermes included).
 */
export function parseHttpDate(value: string, now: number): number | null {
  // [day, month name, year, hours, minutes, seconds], as strings.
  let fields: string[];
  let match: RegExpExecArray | null;
  let twoDigitYear = false;
  if ((match = IMF_FIXDATE.exec(value))) {
    fields = match.slice(1, 7);
  } else if ((match = RFC_850.exec(value))) {
    fields = match.slice(1, 7);
    twoDigitYear = true;
    fields[2] = String(Math.floor(new Date(now).getUTCFullYear() / 100) * 100 + Number(fields[2]));
  } else if ((match = ASCTIME.exec(value))) {
    const [month, day, h, m, s, year] = match.slice(1, 7);
    fields = [day!, month!, year!, h!, m!, s!];
  } else {
    return null;
  }
  const [day, month, year, h, m, s] = fields as [string, string, string, string, string, string];
  const d = Number(day.trim());
  const [hh, mm, ss] = [h, m, s].map(Number) as [number, number, number];
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const dateIn = (y: number) => Date.UTC(y, MONTHS.indexOf(month), d, hh, mm, ss);
  let at = dateIn(Number(year));
  if (twoDigitYear) {
    // A two-digit year that puts the date more than 50 years ahead means the most recent past
    // year ending in those digits (RFC 9110 §5.6.7). Compared as whole dates, not just years.
    const fiftyYearsAhead = new Date(now);
    fiftyYearsAhead.setUTCFullYear(fiftyYearsAhead.getUTCFullYear() + 50);
    if (at > fiftyYearsAhead.getTime()) at = dateIn(Number(year) - 100);
  }
  // Date.UTC rolls 31 Feb over into March; refuse dates that don't exist.
  return new Date(at).getUTCDate() === d ? at : null;
}

/** Exponential backoff with "equal jitter": half the delay is fixed, half is random. */
export function backoffDelay(retryIndex: number, retry: RetryOptions, random: () => number) {
  const ceiling = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** retryIndex);
  return ceiling / 2 + random() * (ceiling / 2);
}

/**
 * Some platforms follow redirects even when asked not to. If the response says it came from
 * anywhere other than Up, refuse it. (By then the request has been sent; see the threat model.)
 */
function ensureFromUp(finalUrl: unknown) {
  if (typeof finalUrl === 'string' && finalUrl !== '' && !isUpApiUrl(finalUrl)) {
    throw new UpUnexpectedResponseError('unexpected-redirect');
  }
}

/** Wins the race when a request is stopped. A symbol, so no response body can be mistaken for it. */
const STOPPED: unique symbol = Symbol('stopped');

type Attempt =
  | { outcome: 'done'; body: unknown }
  | { outcome: 'retry'; error: UpApiError; retryAfterMs: number | null };

/**
 * Sends one GET with a timeout, and reads and parses its body inside that same timeout.
 * Throws for anything that shouldn't be retried; returns `retry` for anything that should.
 */
async function attempt(
  url: string,
  token: string,
  deps: HttpDeps,
  signal: AbortSignal | undefined,
): Promise<Attempt> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deps.timeoutMs);
  const onCallerAbort = () => controller.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  // Settles as soon as either the timeout or the caller aborts, even if `fetch` or reading the
  // body ignores the signal.
  let stopWaiting: () => void = () => {};
  const stopped = new Promise<typeof STOPPED>((resolve) => {
    stopWaiting = () => resolve(STOPPED);
    controller.signal.addEventListener('abort', stopWaiting, { once: true });
  });
  // Once the controller has aborted: the caller's abort is final, a timeout can be retried.
  const whenStopped = (): Attempt => {
    if (signal?.aborted || !timedOut) throw new UpAbortedError();
    return { outcome: 'retry', error: new UpNetworkError(true), retryAfterMs: null };
  };
  // Deliberately never passes on the original error: it may describe the request, headers
  // included.
  const networkFailure = (): Attempt => ({
    outcome: 'retry',
    error: new UpNetworkError(false),
    retryAfterMs: null,
  });

  try {
    let response: ResponseLike;
    try {
      // Called unbound: a browser's fetch throws "Illegal invocation" if `this` is `deps`.
      const { fetch } = deps;
      const sent = fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: controller.signal,
        redirect: 'error',
      });
      sent.catch(() => {}); // If we stop waiting, a later rejection mustn't go unhandled.
      const raced = await Promise.race([sent, stopped]);
      if (raced === STOPPED) return whenStopped();
      response = raced;
    } catch {
      if (controller.signal.aborted) return whenStopped();
      return networkFailure();
    }

    // Read each property once, inside a try: a throwing getter must not let a raw error (which
    // could describe the request) escape, and reading `url` twice could give two answers.
    let status: unknown;
    let finalUrl: unknown;
    try {
      status = response.status;
      finalUrl = response.url;
    } catch {
      throw new UpUnexpectedResponseError('unexpected-status');
    }
    if (typeof status !== 'number' || !Number.isInteger(status)) {
      throw new UpUnexpectedResponseError('unexpected-status');
    }
    ensureFromUp(finalUrl);

    if (status === 401) throw new UpUnauthorizedError();
    if (status === 429 || (status >= 500 && status <= 599)) {
      const retryAfterMs = parseRetryAfter(readHeader(response, 'retry-after'), deps.now());
      const error =
        status === 429 ? new UpRateLimitedError(retryAfterMs) : new UpServerError(status);
      return { outcome: 'retry', error, retryAfterMs };
    }

    // 1xx, 3xx and anything past 599 are never expected: refuse them without reading the body.
    if (status < 200 || (status >= 300 && status <= 399) || status > 599) {
      throw new UpUnexpectedResponseError('unexpected-status', null, status);
    }

    let text: string | typeof STOPPED | null;
    try {
      const reading = response.text();
      reading.catch(() => {});
      text = await Promise.race([reading, stopped]);
    } catch {
      text = null;
    }
    if (text === STOPPED || text === null) {
      if (signal?.aborted) throw new UpAbortedError();
      // Other 4xx are never retried, even if their body couldn't be read.
      if (status >= 400 && status <= 499) throw new UpRequestError(status, null, null);
      // The body timed out, or the connection dropped part way through it.
      return text === STOPPED ? whenStopped() : networkFailure();
    }

    if (status >= 400 && status <= 499) {
      const first = firstUpError(text);
      throw new UpRequestError(
        status,
        serverText(first?.title, token),
        serverText(first?.detail, token),
      );
    }
    if (status < 200 || status >= 300) {
      throw new UpUnexpectedResponseError('unexpected-status', null, status);
    }
    try {
      return { outcome: 'done', body: JSON.parse(text) as unknown };
    } catch {
      throw new UpUnexpectedResponseError('invalid-json');
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
    controller.signal.removeEventListener('abort', stopWaiting);
  }
}

function readHeader(response: ResponseLike, name: string): string | null {
  try {
    const value = response.headers?.get(name);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function firstUpError(text: string): { title?: unknown; detail?: unknown } | null {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body !== 'object' || body === null) return null;
    const errors = (body as { errors?: unknown }).errors;
    if (!Array.isArray(errors) || typeof errors[0] !== 'object' || errors[0] === null) return null;
    return errors[0] as { title?: unknown; detail?: unknown };
  } catch {
    return null;
  }
}

/**
 * GETs a URL on `api.up.com.au` and returns the parsed JSON body.
 *
 * - 429: waits for `Retry-After` when it's given (giving up if it's longer than
 *   `maxRetryAfterMs`), or backs off exponentially with jitter, up to `maxAttempts` tries.
 * - 5xx and network failures, timeouts included: retried the same way.
 * - 401 and every other 4xx: thrown straight away, never retried.
 */
export async function getJson(
  url: string,
  token: string,
  deps: HttpDeps,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!isUpApiUrl(url)) throw new UpUnexpectedResponseError('unsafe-link');
  // Bad limits fail safe: one try, and no waiting on Retry-After. (The client validates them.)
  const { maxAttempts: tries, maxRetryAfterMs: longestWait } = deps.retry;
  const maxAttempts = Number.isInteger(tries) && tries >= 1 ? tries : 1;
  const maxRetryAfterMs = Number.isFinite(longestWait) ? longestWait : 0;

  for (let tryNumber = 1; ; tryNumber++) {
    if (signal?.aborted) throw new UpAbortedError();
    const result = await attempt(url, token, deps, signal);
    if (result.outcome === 'done') return result.body;

    const { error, retryAfterMs } = result;
    if (retryAfterMs !== null && retryAfterMs > maxRetryAfterMs) throw error;
    if (tryNumber >= maxAttempts) throw error;
    const wait = retryAfterMs ?? backoffDelay(tryNumber - 1, deps.retry, deps.random);
    await deps.sleep(wait, signal);
  }
}
