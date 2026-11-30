import { FAKE_TOKEN, everythingVisible } from '@/test/upFakes';

import {
  REDACTED,
  UpAbortedError,
  UpApiError,
  UpNetworkError,
  UpRateLimitedError,
  UpRequestError,
  UpServerError,
  UpUnauthorizedError,
  UpUnexpectedResponseError,
  redact,
  serverText,
} from '../errors';

describe('redact', () => {
  it('replaces every occurrence of the secret', () => {
    expect(redact(`a ${FAKE_TOKEN} b ${FAKE_TOKEN}`, FAKE_TOKEN)).toBe(
      `a ${REDACTED} b ${REDACTED}`,
    );
  });

  it('leaves text without the secret alone', () => {
    expect(redact('nothing to see', FAKE_TOKEN)).toBe('nothing to see');
  });

  it('cannot be tricked into rebuilding the secret around the replacement', () => {
    // The secret contains the replacement text, so one pass would leave a fresh copy behind.
    const secret = `ab${REDACTED}cd`;
    const text = `ab${secret}cd`;
    expect(redact(text, secret)).not.toContain(secret);
  });

  it('refuses secrets too short to redact safely', () => {
    expect(() => redact('x', 'short')).toThrow(RangeError);
  });
});

describe('serverText', () => {
  it('redacts the token and shortens long text', () => {
    const long = `${FAKE_TOKEN}${'x'.repeat(1000)}`;
    const out = serverText(long, FAKE_TOKEN);
    expect(out).not.toContain(FAKE_TOKEN);
    expect(out!.length).toBeLessThanOrEqual(301);
    expect(out!.endsWith('…')).toBe(true);
  });

  it('returns null for anything that is not a non-empty string', () => {
    expect(serverText(undefined, FAKE_TOKEN)).toBeNull();
    expect(serverText('', FAKE_TOKEN)).toBeNull();
    expect(serverText(42, FAKE_TOKEN)).toBeNull();
  });

  it('keeps short text as it is', () => {
    expect(serverText('Not Found', FAKE_TOKEN)).toBe('Not Found');
  });
});

describe('error classes', () => {
  const cases: [UpApiError, string, string][] = [
    [new UpUnauthorizedError(), 'unauthorized', 'UpUnauthorizedError'],
    [new UpRateLimitedError(3000), 'rate-limited', 'UpRateLimitedError'],
    [new UpRateLimitedError(null), 'rate-limited', 'UpRateLimitedError'],
    [new UpNetworkError(true), 'network', 'UpNetworkError'],
    [new UpNetworkError(false), 'network', 'UpNetworkError'],
    [new UpServerError(503), 'server', 'UpServerError'],
    [new UpRequestError(404, 'Not Found', null), 'request', 'UpRequestError'],
    [
      new UpUnexpectedResponseError('invalid-json'),
      'unexpected-response',
      'UpUnexpectedResponseError',
    ],
    [new UpAbortedError(), 'aborted', 'UpAbortedError'],
  ];

  it.each(cases)('%s has its kind, name and class', (error, kind, name) => {
    expect(error).toBeInstanceOf(UpApiError);
    expect(error).toBeInstanceOf(Error);
    expect(error.kind).toBe(kind);
    expect(error.name).toBe(name);
    expect(error.message.length).toBeGreaterThan(0);
    expect(everythingVisible(error)).not.toContain(FAKE_TOKEN);
  });

  it('describes rate limits with and without a wait', () => {
    expect(new UpRateLimitedError(2500).message).toContain('3s');
    expect(new UpRateLimitedError(null).message).not.toContain('wait');
  });

  it('tells timeouts apart from other network failures', () => {
    expect(new UpNetworkError(true).message).toMatch(/timed out/);
    expect(new UpNetworkError(false).message).not.toMatch(/timed out/);
  });

  it('includes the status and a problem in unexpected-response messages', () => {
    const error = new UpUnexpectedResponseError('invalid-shape', 'An account has no balance.', 200);
    expect(error.message).toContain('An account has no balance.');
    expect(error.message).toContain('(status 200)');
    expect(error.reason).toBe('invalid-shape');
  });

  it('includes the title in request errors when there is one', () => {
    expect(new UpRequestError(403, 'Forbidden', null).message).toContain('403: Forbidden');
    expect(new UpRequestError(400, null, null).message).toContain('(400)');
  });
});

describe('redact and encoded copies', () => {
  it('also removes the percent-encoded spelling of the secret', () => {
    const encoded = encodeURIComponent(FAKE_TOKEN);
    expect(encoded).not.toBe(FAKE_TOKEN);
    const out = redact(`echo ${encoded} and ${FAKE_TOKEN}`, FAKE_TOKEN);
    expect(out).not.toContain(encoded);
    expect(out).not.toContain(FAKE_TOKEN);
  });

  it('copes with a secret that cannot be percent-encoded', () => {
    const odd = `${'x'.repeat(12)}\ud800`;
    expect(redact(`a${odd}b`, odd)).toBe(`a${REDACTED}b`);
  });
});
