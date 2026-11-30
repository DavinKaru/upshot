import { UpAbortedError } from '@/api/up/errors';
import type { FetchLike, RequestInitLike, ResponseLike } from '@/api/up/http';
import { UP_API_BASE_URL } from '@/api/up/types';

/**
 * Fakes for testing the Up API client without a network. Everything here is made up: the token
 * is not a real Up token, and IDs and merchants are invented.
 */

/** A made-up token in the shape Up's docs show. It has never been valid anywhere. */
export const FAKE_TOKEN = 'up:yak:FAKEtokenForTestsOnly0123456789abcdefNOTREAL';

export interface FakeResponseInit {
  status?: number;
  headers?: Record<string, string>;
  /** A string is sent as is; anything else is JSON-encoded. */
  body?: unknown;
  url?: string;
  /** Make reading the body fail, like a dropped connection. */
  bodyError?: Error;
}

export function fakeResponse({
  status = 200,
  headers = {},
  body = {},
  url,
  bodyError,
}: FakeResponseInit = {}): ResponseLike {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    url,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    text: () =>
      bodyError
        ? Promise.reject(bodyError)
        : Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

export interface RecordedCall {
  url: string;
  init: RequestInitLike;
}

type Step =
  FakeResponseInit | Error | ((url: string, init: RequestInitLike) => Promise<ResponseLike>);

/**
 * A `fetch` that answers from a script, one step per call, and records every call. Runs out
 * loudly, so a test notices an unexpected extra request.
 */
export function scriptedFetch(steps: Step[]): FetchLike & { calls: RecordedCall[] } {
  const queue = [...steps];
  const calls: RecordedCall[] = [];
  const fetch = (async (url: string, init: RequestInitLike) => {
    calls.push({ url, init });
    const step = queue.shift();
    if (step === undefined) throw new Error(`Unexpected extra request (call ${calls.length})`);
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step(url, init);
    return fakeResponse(step);
  }) as FetchLike & { calls: RecordedCall[] };
  fetch.calls = calls;
  return fetch;
}

/** A `fetch` that never answers until its signal aborts, and ignores it if `ignoreAbort`. */
export function hangingFetch(ignoreAbort = false): FetchLike {
  return (_url, init) =>
    new Promise((_resolve, reject) => {
      if (ignoreAbort) return;
      init.signal.addEventListener('abort', () => reject(new Error('The operation was aborted.')));
    });
}

/** A `sleep` that resolves at once and records how long it was asked to wait. */
export function recordingSleep() {
  const waits: number[] = [];
  const sleep = async (ms: number, signal?: AbortSignal) => {
    waits.push(ms);
    if (signal?.aborted) throw new UpAbortedError();
  };
  return { sleep, waits };
}

/** Reads an async iterable to the end and returns everything it yielded. */
export async function drain<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

/** One page of a paginated list in Up's format. */
export function listBody(data: unknown[], next: string | null = null) {
  return { data, links: { prev: null, next } };
}

export const pageUrl = (cursor: string) =>
  `${UP_API_BASE_URL}/transactions?page%5Bafter%5D=${encodeURIComponent(cursor)}&page%5Bsize%5D=100`;

/** A JSON:API error body like Up's. */
export function upErrorBody(status: number, title: string, detail = 'Made-up detail.') {
  return { errors: [{ status: String(status), title, detail }] };
}

/** Every string a thrown value could show: message, stack, JSON, toString and own properties. */
export function everythingVisible(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message, error.stack ?? '', String(error), JSON.stringify(error)];
  for (const key of Object.getOwnPropertyNames(error)) {
    parts.push(`${key}=${safeString((error as unknown as Record<string, unknown>)[key])}`);
  }
  if ('cause' in error) parts.push(safeString(error.cause));
  return parts.join('\n');
}

function safeString(value: unknown): string {
  try {
    return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  } catch {
    return String(value);
  }
}
