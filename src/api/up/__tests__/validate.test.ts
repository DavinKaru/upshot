import { generateDemoData } from '@/demo/generate';
import { spendingByCategory } from '@/insights/spendingByCategory';
import { makeAccount, makeTransaction } from '@/test/fixtures';
import { listBody } from '@/test/upFakes';

import { UpUnexpectedResponseError } from '../errors';
import type { CategoryResource } from '../types';
import {
  isAccount,
  isCategory,
  isTransaction,
  parseCategories,
  parsePage,
  parsePing,
} from '../validate';

const category = (id: string, parent: string | null): CategoryResource => ({
  type: 'categories',
  id,
  attributes: { name: `Made-up ${id}` },
  relationships: {
    parent: { data: parent ? { type: 'categories', id: parent } : null },
    children: { data: [] },
  },
});

const transaction = () =>
  makeTransaction({ cents: -1234, at: new Date(Date.UTC(2026, 10, 1)), category: 'takeaway' });

/** A deep copy with one change made, for breaking a valid resource in one place. */
function broken<T>(value: T, change: (copy: any) => void): unknown {
  const copy = JSON.parse(JSON.stringify(value));
  change(copy);
  return copy;
}

function problemOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(UpUnexpectedResponseError);
    expect((error as UpUnexpectedResponseError).reason).toBe('invalid-shape');
    return (error as UpUnexpectedResponseError).problem ?? '';
  }
  throw new Error('Expected a shape error');
}

describe('isAccount', () => {
  it('accepts a valid account', () => {
    expect(isAccount(makeAccount('acc-1', 5000))).toBe(true);
  });

  it('accepts an account type it does not know yet', () => {
    expect(
      isAccount(broken(makeAccount('acc-1', 0), (a) => (a.attributes.accountType = 'NEW'))),
    ).toBe(true);
  });

  it.each([
    ['wrong type', (a: any) => (a.type = 'transactions')],
    ['no id', (a: any) => delete a.id],
    ['empty id', (a: any) => (a.id = '')],
    ['no attributes', (a: any) => delete a.attributes],
    ['no displayName', (a: any) => delete a.attributes.displayName],
    ['no accountType', (a: any) => (a.attributes.accountType = 1)],
    ['no ownershipType', (a: any) => delete a.attributes.ownershipType],
    ['no balance', (a: any) => delete a.attributes.balance],
    ['fractional cents', (a: any) => (a.attributes.balance.valueInBaseUnits = 1.5)],
    ['string cents', (a: any) => (a.attributes.balance.valueInBaseUnits = '100')],
    ['no createdAt', (a: any) => delete a.attributes.createdAt],
    ['a createdAt that is not a date', (a: any) => (a.attributes.createdAt = 'yesterday')],
  ])('rejects an account with %s', (_label, change) => {
    expect(problemOf(() => isAccount(broken(makeAccount('acc-1', 0), change)))).not.toBe('');
  });

  it.each([null, 'account', 42, []])('rejects %p', (value) => {
    problemOf(() => isAccount(value));
  });

  it('never puts the data itself into the error', () => {
    const secretName = 'Made-up private saver name';
    const account = broken(makeAccount('acc-1', 0), (a) => {
      a.attributes.displayName = secretName;
      delete a.attributes.balance;
    });
    try {
      isAccount(account);
    } catch (error) {
      expect((error as Error).message).not.toContain(secretName);
    }
  });
});

describe('isTransaction', () => {
  it('accepts a valid transaction', () => {
    expect(isTransaction(transaction())).toBe(true);
  });

  it('accepts a held transaction with no settledAt and no category', () => {
    const held = broken(transaction(), (t) => {
      t.attributes.status = 'HELD';
      t.attributes.settledAt = null;
      t.relationships.category = { data: null };
      t.relationships.parentCategory = { data: null };
    });
    expect(isTransaction(held)).toBe(true);
  });

  it.each([
    ['wrong type', (t: any) => (t.type = 'accounts')],
    ['no status', (t: any) => delete t.attributes.status],
    ['no description', (t: any) => (t.attributes.description = null)],
    ['no amount', (t: any) => delete t.attributes.amount],
    ['amount without cents', (t: any) => delete t.attributes.amount.valueInBaseUnits],
    ['no createdAt', (t: any) => delete t.attributes.createdAt],
    ['a numeric settledAt', (t: any) => (t.attributes.settledAt = 1)],
    ['no relationships', (t: any) => delete t.relationships],
    ['no account', (t: any) => delete t.relationships.account],
    ['an account of the wrong type', (t: any) => (t.relationships.account.data.type = 'tags')],
    ['a broken category', (t: any) => (t.relationships.category = { data: { id: 'x' } })],
    ['a non-object parentCategory', (t: any) => (t.relationships.parentCategory = 'x')],
    ['no category', (t: any) => delete t.relationships.category],
    ['no parentCategory', (t: any) => delete t.relationships.parentCategory],
    ['no transferAccount', (t: any) => delete t.relationships.transferAccount],
    ['a string transferAccount', (t: any) => (t.relationships.transferAccount = { data: 'x' })],
    [
      'a transferAccount of the wrong type',
      (t: any) => (t.relationships.transferAccount = { data: { type: 'tags', id: 'x' } }),
    ],
    ['a createdAt that is not a date', (t: any) => (t.attributes.createdAt = 'made-up')],
    ['an impossible createdAt', (t: any) => (t.attributes.createdAt = '2026-02-31T00:00:00Z')],
    ['a 60-second createdAt', (t: any) => (t.attributes.createdAt = '2026-11-01T12:00:60+11:00')],
    ['a settledAt that is not a date', (t: any) => (t.attributes.settledAt = 'soon')],
    ['a numeric transactionType', (t: any) => (t.attributes.transactionType = 3)],
  ])('rejects a transaction with %s', (_label, change) => {
    expect(problemOf(() => isTransaction(broken(transaction(), change)))).not.toBe('');
  });
});

describe('what the insights rely on', () => {
  it('a transaction the validator accepts never makes the insights throw', () => {
    // Before the validator required these, a transaction without them reached insights and
    // threw a TypeError there.
    const missing = broken(transaction(), (t) => {
      delete t.relationships.transferAccount;
      delete t.relationships.category;
      delete t.relationships.parentCategory;
    });
    expect(() =>
      spendingByCategory([missing as never], [], new Date(Date.UTC(2026, 10, 2))),
    ).toThrow(TypeError);
    problemOf(() => isTransaction(missing));
  });

  it('accepts every account and transaction in the demo data', () => {
    const demo = generateDemoData({ now: new Date(Date.UTC(2026, 10, 23)) });
    for (const account of demo.accounts) expect(isAccount(account)).toBe(true);
    for (const t of demo.transactions) expect(isTransaction(t)).toBe(true);
    expect(demo.transactions.length).toBeGreaterThan(100);
  });
});

describe('isCategory', () => {
  it('accepts parent and child categories', () => {
    expect(isCategory(category('good-life', null))).toBe(true);
    expect(isCategory(category('takeaway', 'good-life'))).toBe(true);
  });

  it.each([
    ['no name', (c: any) => delete c.attributes.name],
    ['no relationships', (c: any) => delete c.relationships],
    ['no parent', (c: any) => delete c.relationships.parent],
    ['a broken parent', (c: any) => (c.relationships.parent.data = { type: 'accounts', id: 'x' })],
  ])('rejects a category with %s', (_label, change) => {
    problemOf(() => isCategory(broken(category('takeaway', 'good-life'), change)));
  });
});

describe('parsePage', () => {
  it('returns the data and next link', () => {
    const next = 'https://api.up.com.au/api/v1/accounts?page%5Bafter%5D=x';
    expect(parsePage(listBody([makeAccount('a', 1)], next), isAccount)).toEqual({
      data: [makeAccount('a', 1)],
      next,
    });
  });

  it('accepts an empty last page', () => {
    expect(parsePage(listBody([]), isAccount)).toEqual({ data: [], next: null });
  });

  it.each([
    ['not an object', 'nope'],
    ['no data', { links: { next: null } }],
    ['data that is not an array', { data: {}, links: { next: null } }],
    ['no links', { data: [] }],
    ['links.next missing', { data: [], links: {} }],
    ['links.next a number', { data: [], links: { next: 3 } }],
  ])('rejects a page with %s', (_label, body) => {
    problemOf(() => parsePage(body, isAccount));
  });

  it('rejects a page with one bad item among good ones', () => {
    const bad = broken(makeAccount('b', 0), (a) => delete a.attributes.balance);
    problemOf(() => parsePage(listBody([makeAccount('a', 0), bad]), isAccount));
  });
});

describe('parseCategories', () => {
  it('returns the categories', () => {
    const data = [category('good-life', null), category('takeaway', 'good-life')];
    expect(parseCategories({ data })).toEqual({ data });
  });

  it('rejects a body without a data array', () => {
    problemOf(() => parseCategories({ categories: [] }));
  });
});

describe('parsePing', () => {
  it('returns only the meta fields', () => {
    expect(parsePing({ meta: { id: 'made-up', statusEmoji: '⚡️', extra: 1 }, more: 2 })).toEqual({
      meta: { id: 'made-up', statusEmoji: '⚡️' },
    });
  });

  it.each([
    ['no meta', {}],
    ['no id', { meta: { statusEmoji: '⚡️' } }],
    ['an empty id', { meta: { id: '', statusEmoji: '⚡️' } }],
    ['no emoji', { meta: { id: 'x' } }],
    ['an array', []],
  ])('rejects a ping with %s', (_label, body) => {
    problemOf(() => parsePing(body));
  });
});
