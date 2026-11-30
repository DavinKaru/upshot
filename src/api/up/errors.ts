/**
 * Errors thrown by the Up API client.
 *
 * Every error the client throws is an `UpApiError`, so callers can tell them apart with
 * `instanceof` or by `kind`. None of them ever holds the personal access token: messages are
 * built from fixed text, anything that came from the server is passed through `redact`, and
 * errors from `fetch` are never attached as a `cause`, because a platform error can carry the
 * request (and its `Authorization` header) with it.
 */

export type UpApiErrorKind =
  | 'unauthorized'
  | 'rate-limited'
  | 'network'
  | 'server'
  | 'request'
  | 'unexpected-response'
  | 'aborted';

export abstract class UpApiError extends Error {
  abstract readonly kind: UpApiErrorKind;

  constructor(message: string) {
    super(message);
    // Keep `instanceof` working however the class is compiled.
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = new.target.name;
  }
}

/** 401: the token is wrong, expired or revoked. Connecting again is the only fix. */
export class UpUnauthorizedError extends UpApiError {
  readonly kind = 'unauthorized';
  constructor() {
    super('Up rejected the personal access token (401). It may have expired or been revoked.');
  }
}

/** 429 that kept happening after every retry, or that asked us to wait longer than we will. */
export class UpRateLimitedError extends UpApiError {
  readonly kind = 'rate-limited';
  constructor(
    /** How long Up asked us to wait, if it said. */
    readonly retryAfterMs: number | null,
  ) {
    super(
      retryAfterMs === null
        ? 'Up is rate limiting requests (429). Try again later.'
        : Number.isFinite(retryAfterMs)
          ? `Up is rate limiting requests (429) and asked to wait ${Math.ceil(retryAfterMs / 1000)}s.`
          : 'Up is rate limiting requests (429) and asked to wait a very long time.',
    );
  }
}

/** The request never got a response: no connection, DNS failure, TLS failure or a timeout. */
export class UpNetworkError extends UpApiError {
  readonly kind = 'network';
  constructor(readonly timedOut: boolean) {
    super(
      timedOut
        ? 'The request to Up timed out.'
        : 'Could not reach Up. Check the internet connection.',
    );
  }
}

/** 5xx that kept happening after every retry. */
export class UpServerError extends UpApiError {
  readonly kind = 'server';
  constructor(readonly status: number) {
    super(`Up had a server error (${status}). Try again later.`);
  }
}

/** Any other 4xx, such as 400, 403, 404 or 422. These are never retried. */
export class UpRequestError extends UpApiError {
  readonly kind = 'request';
  constructor(
    readonly status: number,
    /** Up's error title, redacted and shortened. */
    readonly title: string | null,
    /** Up's error detail, redacted and shortened. */
    readonly detail: string | null,
  ) {
    super(`Up refused the request (${status}${title ? `: ${title}` : ''}).`);
  }
}

export type UnexpectedResponseReason =
  | 'unexpected-status'
  | 'invalid-json'
  | 'invalid-shape'
  | 'unsafe-link'
  | 'pagination-loop'
  | 'too-many-pages'
  | 'unexpected-redirect';

const UNEXPECTED_MESSAGES: Record<UnexpectedResponseReason, string> = {
  'unexpected-status': 'Up sent a response with an unexpected status.',
  'invalid-json': 'Up sent a response that is not valid JSON.',
  'invalid-shape': 'Up sent a response in an unexpected format.',
  'unsafe-link': 'Up sent a pagination link to somewhere other than api.up.com.au. Refused.',
  'pagination-loop': 'Up sent a pagination link that was already visited. Stopped.',
  'too-many-pages': 'Up sent more pages than the client will follow. Stopped.',
  'unexpected-redirect': 'The response came from somewhere other than api.up.com.au. Refused.',
};

/** The response can't be trusted or understood. Never retried. */
export class UpUnexpectedResponseError extends UpApiError {
  readonly kind = 'unexpected-response';
  constructor(
    readonly reason: UnexpectedResponseReason,
    /** Fixed, data-free text saying what was wrong, for example which field was missing. */
    readonly problem: string | null = null,
    readonly status: number | null = null,
  ) {
    super(
      [UNEXPECTED_MESSAGES[reason], problem, status === null ? null : `(status ${status})`]
        .filter(Boolean)
        .join(' '),
    );
  }
}

/** The caller aborted the request through its `AbortSignal`. */
export class UpAbortedError extends UpApiError {
  readonly kind = 'aborted';
  constructor() {
    super('The request to Up was cancelled.');
  }
}

export const REDACTED = '[redacted]';

/** `[0-9A-Fa-f]`-style: a hex digit in either case. */
const anyCaseHex = (digit: string) =>
  /[a-f]/i.test(digit) ? `[${digit.toLowerCase()}${digit.toUpperCase()}]` : digit;

/**
 * A pattern for every way of spelling `secret` in a URL: each ASCII character either as itself
 * or percent-encoded, with the hex in either case. So `up:yak:`, `up%3Ayak%3A`, `up%3ayak%3a` and
 * `%75p%3Ayak:` all match.
 */
function spellings(secret: string): RegExp {
  let source = '';
  for (const char of secret) {
    const literal = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const code = char.charCodeAt(0);
    if (char.length > 1 || code >= 0x80) {
      source += literal;
      continue;
    }
    const [high, low] = code.toString(16).padStart(2, '0');
    source += `(?:${literal}|%${anyCaseHex(high!)}${anyCaseHex(low!)})`;
  }
  return new RegExp(source, 'g');
}

/**
 * Removes every occurrence of `secret` from `text`, in any percent-encoded spelling too, in case
 * a server echoes the token back from a URL. Replaces repeatedly, so that text built to
 * reassemble the secret around a replacement still can't. That terminates because tokens are
 * longer than the replacement (see `assertValidToken`), and every match is at least as long as
 * the secret, so each pass makes the text shorter.
 */
export function redact(text: string, secret: string): string {
  if (secret.length <= REDACTED.length) {
    throw new RangeError('Secrets to redact must be longer than the replacement text.');
  }
  const pattern = spellings(secret);
  let out = text;
  for (;;) {
    const next = out.replace(pattern, REDACTED);
    if (next === out) return out;
    out = next;
  }
}

const MAX_SERVER_TEXT = 300;

/** Redacts, then shortens text that came from the server. */
export function serverText(value: unknown, token: string): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const clean = redact(value, token);
  return clean.length > MAX_SERVER_TEXT ? `${clean.slice(0, MAX_SERVER_TEXT)}…` : clean;
}
