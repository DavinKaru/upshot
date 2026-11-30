import { REDACTED } from './errors';
import { UP_API_BASE_URL } from './types';

/**
 * Every URL the client requests must start with this. The `/` straight after the host ends the
 * authority, so tricks like `https://api.up.com.au@evil.example/`,
 * `https://api.up.com.au.evil.example/` or `https://api.up.com.au:8443/` can't match. Checked as
 * a string rather than with `URL`, so it doesn't depend on React Native's `URL` implementation.
 */
export const UP_API_PREFIX = `${UP_API_BASE_URL}/`;

// Everything but printable ASCII, and backslashes: URL parsers strip, encode or reinterpret
// these, so a link containing one might not mean what the prefix check saw.
function hasUnsafeCharacter(url: string): boolean {
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    // Anything outside printable ASCII (controls, spaces, Unicode spaces and line separators,
    // any non-ASCII character, which parsers would percent-encode) and backslash. Up's links
    // are plain ASCII, so refusing the rest also means a page can't be respelt to dodge the
    // loop check.
    if (code <= 0x20 || code >= 0x7f || code === 0x5c) return true;
  }
  return false;
}

/** "." or "..", spelt plainly or percent-encoded, which URL parsers resolve away. */
function isDotSegment(segment: string): boolean {
  const decoded = segment.toLowerCase().split('%2e').join('.');
  return decoded === '.' || decoded === '..';
}

/**
 * True only for an `https` URL on `api.up.com.au` whose path stays under `/api/v1/`. Also
 * refuses a `#fragment` (Up never sends one, and `fetch` drops it, so two links differing only
 * there would be the same request) and dot segments (which would let one page be spelt many ways,
 * or step outside `/api/v1/`).
 */
export function isUpApiUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url.startsWith(UP_API_PREFIX)) return false;
  if (hasUnsafeCharacter(url) || url.includes('#')) return false;
  const path = url.slice(UP_API_PREFIX.length).split('?')[0]!;
  return !path.split('/').some(isDotSegment);
}

/** Builds `${UP_API_BASE_URL}${path}?query`, leaving out undefined query values. */
export function buildUpUrl(path: string, query: Record<string, string | number | undefined> = {}) {
  if (!path.startsWith('/')) throw new RangeError('API paths must start with "/".');
  const pairs = Object.entries(query)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  return `${UP_API_BASE_URL}${path}${pairs.length > 0 ? `?${pairs.join('&')}` : ''}`;
}

/** Encodes one path segment, such as an account ID. */
export function pathSegment(value: string, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  // encodeURIComponent leaves "." alone, so ".." would climb out of the path.
  if (isDotSegment(value)) throw new TypeError(`${name} can't be "." or "..".`);
  return encodeURIComponent(value);
}

/**
 * Shortest token we accept. Real Up tokens are far longer; this only has to be longer than the
 * redaction marker, so that redacting always terminates and can never rebuild the token.
 */
export const MIN_TOKEN_LENGTH = REDACTED.length + 6;

/**
 * Checks a personal access token is safe to put in a header: printable ASCII with no spaces,
 * and long enough to redact. It doesn't check the format any further (for example the
 * `up:yak:` prefix), because Up doesn't document one. The error never contains the token.
 */
export function assertValidToken(token: unknown): asserts token is string {
  if (typeof token !== 'string') throw new TypeError('The Up token must be a string.');
  if (token.length < MIN_TOKEN_LENGTH) throw new TypeError('The Up token is too short.');
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new TypeError('The Up token contains spaces or characters that are not allowed.');
  }
}
