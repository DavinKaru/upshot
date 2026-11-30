import { FAKE_TOKEN } from '@/test/upFakes';

import { MIN_TOKEN_LENGTH, assertValidToken, buildUpUrl, isUpApiUrl, pathSegment } from '../urls';

describe('isUpApiUrl', () => {
  it.each([
    'https://api.up.com.au/api/v1/accounts',
    'https://api.up.com.au/api/v1/transactions?page%5Bafter%5D=WyJhIl0%3D&page%5Bsize%5D=100',
    'https://api.up.com.au/api/v1/util/ping',
  ])('accepts %s', (url) => {
    expect(isUpApiUrl(url)).toBe(true);
  });

  it.each([
    ['plain http', 'http://api.up.com.au/api/v1/accounts'],
    ['another host', 'https://evil.example/api/v1/accounts'],
    ['a look-alike subdomain', 'https://api.up.com.au.evil.example/api/v1/accounts'],
    ['userinfo before another host', 'https://api.up.com.au@evil.example/api/v1/accounts'],
    ['a port', 'https://api.up.com.au:8443/api/v1/accounts'],
    ['another path on the host', 'https://api.up.com.au/other'],
    ['a scheme-relative link', '//api.up.com.au/api/v1/accounts'],
    ['a relative link', '/api/v1/accounts'],
    ['upper case', 'HTTPS://API.UP.COM.AU/api/v1/accounts'],
    ['leading space', ' https://api.up.com.au/api/v1/accounts'],
    ['a tab', 'https://api.up.com.au/api/v1/acc\tounts'],
    ['a newline', 'https://api.up.com.au/api/v1/accounts\n'],
    ['a backslash', 'https://api.up.com.au/api/v1/\\evil.example'],
    ['a line separator', 'https://api.up.com.au/api/v1/a\u2028b'],
    ['a C1 control', 'https://api.up.com.au/api/v1/a\u0085b'],
    ['javascript', 'javascript:alert(1)'],
    ['empty', ''],
  ])('rejects %s', (_label, url) => {
    expect(isUpApiUrl(url)).toBe(false);
  });

  it.each([null, undefined, 42, {}, ['https://api.up.com.au/api/v1/']])(
    'rejects the non-string %p',
    (value) => {
      expect(isUpApiUrl(value)).toBe(false);
    },
  );
});

describe('buildUpUrl', () => {
  it('joins the base URL and path', () => {
    expect(buildUpUrl('/util/ping')).toBe('https://api.up.com.au/api/v1/util/ping');
  });

  it('encodes query keys and values and skips undefined ones', () => {
    expect(
      buildUpUrl('/transactions', {
        'page[size]': 100,
        'filter[since]': '2026-11-01T00:00:00+11:00',
        'filter[tag]': undefined,
      }),
    ).toBe(
      'https://api.up.com.au/api/v1/transactions?page%5Bsize%5D=100&filter%5Bsince%5D=2026-11-01T00%3A00%3A00%2B11%3A00',
    );
  });

  it('refuses a path without a leading slash', () => {
    expect(() => buildUpUrl('util/ping')).toThrow(RangeError);
  });

  it('always builds URLs the client will accept', () => {
    expect(isUpApiUrl(buildUpUrl('/accounts', { 'filter[tag]': 'a b/c?d&e' }))).toBe(true);
  });
});

describe('pathSegment', () => {
  it('encodes characters that would change the path', () => {
    expect(pathSegment('../../evil?x=1', 'accountId')).toBe('..%2F..%2Fevil%3Fx%3D1');
  });

  it('refuses an empty or non-string value', () => {
    expect(() => pathSegment('', 'accountId')).toThrow(TypeError);
    expect(() => pathSegment(undefined as unknown as string, 'accountId')).toThrow(TypeError);
  });
});

describe('assertValidToken', () => {
  it('accepts a token in the documented shape', () => {
    expect(() => assertValidToken(FAKE_TOKEN)).not.toThrow();
  });

  it.each([
    ['not a string', 42],
    ['empty', ''],
    ['too short', 'x'.repeat(MIN_TOKEN_LENGTH - 1)],
    ['a space', `${FAKE_TOKEN} x`],
    ['a newline, which could inject a header', `${FAKE_TOKEN}\r\nX-Evil: 1`],
    ['non-ASCII', `${FAKE_TOKEN}é`],
  ])('rejects a token with %s, without echoing it', (_label, token) => {
    let message = '';
    try {
      assertValidToken(token);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    if (typeof token === 'string' && token.length > 0) expect(message).not.toContain(token);
  });
});

describe('isUpApiUrl and paths that leave /api/v1/ or repeat a page', () => {
  it.each([
    'https://api.up.com.au/api/v1/../../oauth/authorize',
    'https://api.up.com.au/api/v1/%2e%2e/%2e%2e/somewhere-else',
    'https://api.up.com.au/api/v1/.%2E/.%2E/somewhere-else',
    'https://api.up.com.au/api/v1/./transactions',
    'https://api.up.com.au/api/v1/x/../transactions?page%5Bsize%5D=100',
  ])('rejects the dot segments in %s', (url) => {
    expect(isUpApiUrl(url)).toBe(false);
  });

  it.each(['\u00a0', '\u3000', '\ufeff', '\u202f', '\u2000', 'é'])(
    'rejects the non-ASCII character %p, even in the query',
    (char) => {
      expect(
        isUpApiUrl(`https://api.up.com.au/api/v1/transactions?filter%5Btag%5D=a${char}b`),
      ).toBe(false);
    },
  );

  it('rejects a fragment, which fetch would drop', () => {
    expect(isUpApiUrl('https://api.up.com.au/api/v1/transactions#2')).toBe(false);
  });

  it('still accepts dots inside a segment and encoded dots in the query', () => {
    expect(isUpApiUrl('https://api.up.com.au/api/v1/accounts/a.b/transactions')).toBe(true);
    expect(isUpApiUrl('https://api.up.com.au/api/v1/transactions?x=..&y=%2e%2e')).toBe(true);
  });
});

describe('pathSegment and dot segments', () => {
  it.each(['.', '..', '%2e%2E'])('refuses %p, which would climb out of the path', (value) => {
    expect(() => pathSegment(value, 'accountId')).toThrow(TypeError);
  });

  it('allows dots inside a value', () => {
    expect(pathSegment('a..b', 'accountId')).toBe('a..b');
  });
});
