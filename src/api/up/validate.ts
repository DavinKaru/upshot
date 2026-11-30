import { isRfc3339 } from './dates';
import { UpUnexpectedResponseError } from './errors';
import type {
  AccountResource,
  CategoryResource,
  ListCategoriesResponse,
  Money,
  PingResponse,
  TransactionResource,
} from './types';

/**
 * Checks Up's responses have the shape the rest of the app relies on, so a bad body fails here
 * with a typed error instead of as `undefined` somewhere in a chart.
 *
 * It checks structure and the fields Upshot reads, not every field in Up's reference. Enum-like
 * strings (such as `accountType`) only have to be strings, so a new value Up adds later doesn't
 * break the app. Problems are described by field name only: values are personal data and never
 * go into an error.
 */

type Check<T> = (value: unknown) => value is T;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isNonEmptyString = (value: unknown): value is string => isString(value) && value !== '';
const isNullableString = (value: unknown) => value === null || isString(value);

function fail(problem: string): never {
  throw new UpUnexpectedResponseError('invalid-shape', problem);
}

function isMoney(value: unknown): value is Money {
  return (
    isObject(value) &&
    isString(value.currencyCode) &&
    isString(value.value) &&
    Number.isSafeInteger(value.valueInBaseUnits)
  );
}

function isIdentifier(value: unknown, type: string) {
  return isObject(value) && value.type === type && isNonEmptyString(value.id);
}

function resource(value: unknown, type: string): Record<string, unknown> {
  if (!isObject(value) || value.type !== type || !isNonEmptyString(value.id)) {
    fail(`Expected a "${type}" resource with an id.`);
  }
  if (!isObject(value.attributes)) fail(`A "${type}" resource has no attributes.`);
  return value;
}

export const isAccount: Check<AccountResource> = (value): value is AccountResource => {
  const { attributes: a } = resource(value, 'accounts') as { attributes: Record<string, unknown> };
  if (!isString(a.displayName)) fail('An account has no displayName.');
  if (!isString(a.accountType)) fail('An account has no accountType.');
  if (!isString(a.ownershipType)) fail('An account has no ownershipType.');
  if (!isMoney(a.balance)) fail('An account has no valid balance.');
  if (!isRfc3339(a.createdAt)) fail('An account has no valid createdAt.');
  return true;
};

/** A to-one relationship that Up always includes, whose `data` may be null. */
function hasOptionalLink(rel: Record<string, unknown>, name: string, type: string): boolean {
  const link = rel[name];
  return isObject(link) && (link.data === null || isIdentifier(link.data, type));
}

export const isTransaction: Check<TransactionResource> = (value): value is TransactionResource => {
  const r = resource(value, 'transactions');
  const a = r.attributes as Record<string, unknown>;
  if (!isString(a.status)) fail('A transaction has no status.');
  if (!isString(a.description)) fail('A transaction has no description.');
  if (!isMoney(a.amount)) fail('A transaction has no valid amount.');
  // Charts turn these into dates, so they must be real date-times, not just strings.
  if (!isRfc3339(a.createdAt)) fail('A transaction has no valid createdAt.');
  if (a.settledAt !== null && !isRfc3339(a.settledAt)) {
    fail('A transaction has an invalid settledAt.');
  }
  if (!isNullableString(a.transactionType)) fail('A transaction has an invalid transactionType.');
  const rel = r.relationships;
  if (!isObject(rel) || !isObject(rel.account) || !isIdentifier(rel.account.data, 'accounts')) {
    fail('A transaction has no account relationship.');
  }
  // Up's reference marks all three as required, and insights read each one's `data`.
  if (!hasOptionalLink(rel, 'transferAccount', 'accounts')) {
    fail('A transaction has no valid transferAccount relationship.');
  }
  for (const name of ['category', 'parentCategory']) {
    if (!hasOptionalLink(rel, name, 'categories')) {
      fail(`A transaction has no valid ${name} relationship.`);
    }
  }
  return true;
};

export const isCategory: Check<CategoryResource> = (value): value is CategoryResource => {
  const r = resource(value, 'categories');
  if (!isString((r.attributes as Record<string, unknown>).name)) fail('A category has no name.');
  const rel = r.relationships;
  if (
    !isObject(rel) ||
    !isObject(rel.parent) ||
    (rel.parent.data !== null && !isIdentifier(rel.parent.data, 'categories'))
  ) {
    fail('A category has no valid parent relationship.');
  }
  return true;
};

export interface Page<T> {
  data: T[];
  /** The next page's URL, still unchecked. `null` on the last page. */
  next: string | null;
}

/** A paginated list: `{ data: [...], links: { next } }`. Checks every item. */
export function parsePage<T>(body: unknown, item: Check<T>): Page<T> {
  if (!isObject(body) || !Array.isArray(body.data)) fail('Expected a list with a data array.');
  if (!isObject(body.links) || !isNullableString(body.links.next)) {
    fail('Expected a list with links.next.');
  }
  for (const entry of body.data) item(entry);
  return { data: body.data as T[], next: body.links.next as string | null };
}

/** The categories list, which isn't paginated. */
export function parseCategories(body: unknown): ListCategoriesResponse {
  if (!isObject(body) || !Array.isArray(body.data)) fail('Expected a list with a data array.');
  for (const entry of body.data) isCategory(entry);
  return { data: body.data as CategoryResource[] };
}

export function parsePing(body: unknown): PingResponse {
  if (!isObject(body) || !isObject(body.meta)) fail('Expected a ping response with meta.');
  if (!isNonEmptyString(body.meta.id) || !isString(body.meta.statusEmoji)) {
    fail('Expected a ping response with meta.id and meta.statusEmoji.');
  }
  return { meta: { id: body.meta.id, statusEmoji: body.meta.statusEmoji } };
}
