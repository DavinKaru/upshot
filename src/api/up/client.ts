import { UpAbortedError, UpUnexpectedResponseError } from './errors';
import {
  DEFAULT_RETRY,
  DEFAULT_TIMEOUT_MS,
  abortableSleep,
  getJson,
  type FetchLike,
  type HttpDeps,
  type RetryOptions,
} from './http';
import type {
  AccountResource,
  CategoryResource,
  ListAccountsParams,
  ListTransactionsParams,
  PingResponse,
  TransactionResource,
} from './types';
import { assertValidToken, buildUpUrl, isUpApiUrl, pathSegment } from './urls';
import {
  isAccount,
  isTransaction,
  parseCategories,
  parsePage,
  parsePing,
  type Page,
} from './validate';

export interface UpClientOptions {
  /** The user's Up personal access token. */
  token: string;
  /** Defaults to the global `fetch`. Tests pass a fake. */
  fetch?: FetchLike;
  /** Per try, covering both the response and reading its body. */
  timeoutMs?: number;
  retry?: Partial<RetryOptions>;
  /** Most pages one list will follow before giving up. */
  maxPages?: number;
  /** For tests. */
  sleep?: HttpDeps['sleep'];
  random?: HttpDeps['random'];
  now?: HttpDeps['now'];
}

export interface CallOptions {
  signal?: AbortSignal;
}

/** Up allows at most 100 records a page. */
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_MAX_PAGES = 10_000;

export type TransactionFilters = Omit<
  ListTransactionsParams,
  'filter[since]' | 'filter[until]' | 'page[size]'
> & {
  /** Only transactions at or after this time. */
  since?: Date | string;
  /** Only transactions before this time. */
  until?: Date | string;
  /** 1 to 100. Defaults to 100, the fewest requests. */
  pageSize?: number;
};

export interface AccountFilters {
  accountType?: ListAccountsParams['filter[accountType]'];
  ownershipType?: ListAccountsParams['filter[ownershipType]'];
  /** 1 to 100. Defaults to 100. */
  pageSize?: number;
}

export interface UpClient {
  /** Checks the token works. Throws `UpUnauthorizedError` if it doesn't. */
  ping(options?: CallOptions): Promise<PingResponse>;
  /** Every account, following pagination. */
  accounts(filters?: AccountFilters, options?: CallOptions): AsyncGenerator<AccountResource>;
  /** Every transaction across all accounts, newest first, following pagination. */
  transactions(
    filters?: TransactionFilters,
    options?: CallOptions,
  ): AsyncGenerator<TransactionResource>;
  /** Every transaction in one account, newest first, following pagination. */
  accountTransactions(
    accountId: string,
    filters?: TransactionFilters,
    options?: CallOptions,
  ): AsyncGenerator<TransactionResource>;
  /** Every category. Up doesn't paginate this list. */
  categories(options?: CallOptions & { parentId?: string }): Promise<CategoryResource[]>;
}

const RFC_3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * Checks every field of an RFC 3339 date-time by hand, rather than with `Date.parse`, which rolls
 * 31 February over into March and varies between engines.
 */
function isRfc3339(value: string): boolean {
  const match = RFC_3339.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second, offsetHour = '0', offsetMinute = '0'] = match
    .slice(1)
    .map((part) => part ?? '0');
  const y = Number(year);
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
    Number(month) - 1
  ];
  if (daysInMonth === undefined) return false;
  return (
    Number(month) >= 1 &&
    Number(month) <= 12 &&
    Number(day) >= 1 &&
    Number(day) <= daysInMonth &&
    Number(hour) <= 23 &&
    Number(minute) <= 59 &&
    Number(second) <= 60 && // RFC 3339 allows a leap second
    Number(offsetHour) <= 23 &&
    Number(offsetMinute) <= 59
  );
}

/** Formats a filter date as RFC 3339. A `Date` becomes UTC, so the device's time zone can't change it. */
export function toRfc3339(value: Date | string, name: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new RangeError(`${name} is an invalid date.`);
    // Outside years 0000 to 9999, toISOString gives "+010000-…", which isn't RFC 3339.
    const text = value.toISOString();
    if (!isRfc3339(text)) throw new RangeError(`${name} must be between the years 0 and 9999.`);
    return text;
  }
  if (typeof value !== 'string' || !isRfc3339(value)) {
    throw new RangeError(
      `${name} must be an RFC 3339 date-time, such as 2026-11-01T00:00:00+11:00.`,
    );
  }
  return value;
}

function pageSize(value: number | undefined): number {
  const size = value ?? MAX_PAGE_SIZE;
  if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
    throw new RangeError(`pageSize must be a whole number from 1 to ${MAX_PAGE_SIZE}.`);
  }
  return size;
}

const STATUSES = new Set(['HELD', 'SETTLED']);

function transactionQuery(filters: TransactionFilters = {}) {
  const status = filters['filter[status]'];
  if (status !== undefined && !STATUSES.has(status)) {
    throw new RangeError('filter[status] must be HELD or SETTLED.');
  }
  return {
    'page[size]': pageSize(filters.pageSize),
    'filter[status]': status,
    'filter[since]': filters.since === undefined ? undefined : toRfc3339(filters.since, 'since'),
    'filter[until]': filters.until === undefined ? undefined : toRfc3339(filters.until, 'until'),
    'filter[category]': filters['filter[category]'],
    'filter[tag]': filters['filter[tag]'],
  };
}

/** Characters whose escaped and plain forms mean different things in a URL. */
const DELIMITERS = new Set(['%', '&', '=', '+', '/', '?', '#', ';']);

/**
 * Spells a URL one way, so the same request can't pass the loop check by being spelt
 * differently. Escapes of printable ASCII are decoded (`%41` → `A`, `%5b` and `%5B` → `[`),
 * except for delimiters, whose escapes just get upper-case hex (`%26` stays `%26`, never `&`).
 * Reordered query parameters still look different; `maxPages` bounds that case.
 */
export function loopKey(url: string): string {
  return url.replace(/%([0-9A-Fa-f]{2})/g, (_escape, hex: string) => {
    const code = parseInt(hex, 16);
    const char = String.fromCharCode(code);
    const printable = code > 0x20 && code < 0x7f;
    return printable && !DELIMITERS.has(char) ? char : `%${hex.toUpperCase()}`;
  });
}

/**
 * Yields each page of a list, following `links.next` until it's `null`.
 *
 * - Refuses (throws `UpUnexpectedResponseError` with reason `unsafe-link`) any `next` that isn't
 *   `https://api.up.com.au/api/v1/…`, before requesting it, so a tampered link can never get the
 *   token sent anywhere else.
 * - Stops with reason `pagination-loop` on a link it has already visited, and with
 *   `too-many-pages` after `maxPages`, so a misbehaving server can't keep it going forever.
 *
 * Both stop by throwing rather than quietly ending, so a caller can never mistake a partial list
 * for a complete one.
 */
export async function* paginate<T>(
  firstUrl: string,
  fetchPage: (url: string) => Promise<Page<T>>,
  maxPages: number = DEFAULT_MAX_PAGES,
  signal?: AbortSignal,
): AsyncGenerator<Page<T>> {
  const visited = new Set<string>();
  let url: string | null = firstUrl;
  while (url !== null) {
    if (signal?.aborted) throw new UpAbortedError();
    if (!isUpApiUrl(url)) throw new UpUnexpectedResponseError('unsafe-link');
    const key = loopKey(url);
    if (visited.has(key)) throw new UpUnexpectedResponseError('pagination-loop');
    if (visited.size >= maxPages) throw new UpUnexpectedResponseError('too-many-pages');
    visited.add(key);
    const page: Page<T> = await fetchPage(url);
    yield page;
    url = page.next;
  }
}

/** Timers treat anything longer than this as 1 ms, so no wait or timeout may exceed it. */
export const MAX_TIMER_MS = 2 ** 31 - 1;
/** More tries than this is a mistake: with backoff it would retry for many minutes. */
export const MAX_ATTEMPTS = 10;

/**
 * Reads a numeric option. `undefined` means the default, so a caller passing
 * `{ maxAttempts: undefined }` can't switch off a limit. Anything else must be a finite number in
 * range, or creating the client fails.
 */
function checkedNumber(name: string, value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a number from ${min} to ${max}.`);
  }
  return value;
}

function checkedInteger(name: string, value: unknown, fallback: number, min: number, max: number) {
  const checked = checkedNumber(name, value, fallback, min, max);
  if (!Number.isInteger(checked)) throw new RangeError(`${name} must be a whole number.`);
  return checked;
}

export function createUpClient(options: UpClientOptions): UpClient {
  // The token lives only in this closure: it isn't a property of the client, so logging or
  // serialising the client can't reveal it.
  const { token } = options;
  assertValidToken(token);

  const globalFetch = globalThis.fetch as unknown as FetchLike | undefined;
  const fetchImpl = options.fetch ?? globalFetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('No fetch implementation available.');
  const retry = options.retry ?? {};
  const deps: HttpDeps = {
    fetch: fetchImpl,
    sleep: options.sleep ?? abortableSleep,
    random: options.random ?? Math.random,
    now: options.now ?? Date.now,
    timeoutMs: checkedNumber('timeoutMs', options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, MAX_TIMER_MS),
    retry: {
      maxAttempts: checkedInteger(
        'retry.maxAttempts',
        retry.maxAttempts,
        DEFAULT_RETRY.maxAttempts,
        1,
        MAX_ATTEMPTS,
      ),
      baseDelayMs: checkedNumber(
        'retry.baseDelayMs',
        retry.baseDelayMs,
        DEFAULT_RETRY.baseDelayMs,
        0,
        MAX_TIMER_MS,
      ),
      maxDelayMs: checkedNumber(
        'retry.maxDelayMs',
        retry.maxDelayMs,
        DEFAULT_RETRY.maxDelayMs,
        0,
        MAX_TIMER_MS,
      ),
      maxRetryAfterMs: checkedNumber(
        'retry.maxRetryAfterMs',
        retry.maxRetryAfterMs,
        DEFAULT_RETRY.maxRetryAfterMs,
        0,
        MAX_TIMER_MS,
      ),
    },
  };
  const maxPages = checkedInteger(
    'maxPages',
    options.maxPages,
    DEFAULT_MAX_PAGES,
    1,
    Number.MAX_SAFE_INTEGER,
  );

  const get = (url: string, signal?: AbortSignal) => getJson(url, token, deps, signal);

  async function* items<T>(
    firstUrl: string,
    item: (value: unknown) => value is T,
    signal?: AbortSignal,
  ): AsyncGenerator<T> {
    const fetchPage = async (url: string) => parsePage(await get(url, signal), item);
    for await (const page of paginate(firstUrl, fetchPage, maxPages, signal)) {
      yield* page.data;
    }
  }

  return {
    async ping({ signal } = {}) {
      return parsePing(await get(buildUpUrl('/util/ping'), signal));
    },

    accounts(filters = {}, { signal } = {}) {
      const url = buildUpUrl('/accounts', {
        'page[size]': pageSize(filters.pageSize),
        'filter[accountType]': filters.accountType,
        'filter[ownershipType]': filters.ownershipType,
      });
      return items(url, isAccount, signal);
    },

    transactions(filters, { signal } = {}) {
      return items(buildUpUrl('/transactions', transactionQuery(filters)), isTransaction, signal);
    },

    accountTransactions(accountId, filters, { signal } = {}) {
      const path = `/accounts/${pathSegment(accountId, 'accountId')}/transactions`;
      return items(buildUpUrl(path, transactionQuery(filters)), isTransaction, signal);
    },

    async categories({ signal, parentId } = {}) {
      const url = buildUpUrl('/categories', { 'filter[parent]': parentId });
      return parseCategories(await get(url, signal)).data;
    },
  };
}
