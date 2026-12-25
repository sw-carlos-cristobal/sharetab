import { describe, test, expect } from 'vitest';
import { changedParts, formReads } from './fresh-form';

const read = (over: Partial<Parameters<typeof formReads>[0][number]> = {}) => ({
  isSuccess: true,
  isError: false,
  isFetching: false,
  isPaused: false,
  isFetchedAfterMount: true,
  error: null,
  ...over,
});
const failed = (code?: string) =>
  read({ isSuccess: false, isError: true, error: { data: code ? { code } : undefined } });

// #576: isFetchedAfterMount is also true once a read fails, so a form that waited only for that
// opened on whatever an earlier page had loaded
describe('formReads', () => {
  test('is ready once every read made after the page opened succeeded', () => {
    expect(formReads([read(), read()])).toBe('ready');
  });

  test.each([
    ['the first read', read({ isSuccess: false, isFetching: true, isFetchedAfterMount: false })],
    ['a read since the page opened, whatever is cached', read({ isFetchedAfterMount: false })],
    ['a newer read than the cached copy', read({ isFetching: true, isFetchedAfterMount: false })],
    // Retry reads everything again: one from before it mustn't be paired with one from after (#576)
    ['one that is being read again', read({ isFetching: true })],
    ['one whose retry waits for the tab or the connection', read({ isPaused: true })],
    ['one that has nothing yet', read({ isSuccess: false })],
    ['a retry', { ...failed('INTERNAL_SERVER_ERROR'), isFetching: true }],
  ])('waits for %s', (_, waiting) => {
    expect(formReads([read(), waiting])).toBe('loading');
  });

  test.each([
    ['the server failed', failed('INTERNAL_SERVER_ERROR')],
    ['the server was not reached', failed()],
  ])('has failed when %s, whatever the cache holds', (_, broken) => {
    expect(formReads([read(), broken])).toBe('failed');
  });

  test.each(['NOT_FOUND', 'FORBIDDEN'])('is missing on %s, which a retry would not change', (code) => {
    expect(formReads([failed('INTERNAL_SERVER_ERROR'), failed(code)])).toBe('missing');
  });
});

describe('changedParts', () => {
  const loaded = {
    title: 'Groceries',
    category: null as string | null,
    paidById: 'alice',
    amount: 3000,
    currency: 'USD',
    exchangeRate: 1,
    splitMode: 'EQUAL',
    shares: [
      { userId: 'alice', amount: 1500, shares: 1, percentage: null as number | null },
      { userId: 'bob', amount: 1500, shares: 1, percentage: null as number | null },
    ],
  };
  const none = { title: false, category: false, paidById: false, split: false };

  test('nothing, whatever order the shares come in', () => {
    expect(changedParts(loaded, { ...loaded, shares: [...loaded.shares].reverse() })).toEqual(none);
  });

  test.each([
    ['title', { title: 'Weekly shop' }],
    ['category', { category: 'Food' }],
    ['paidById', { paidById: 'bob' }],
  ])('only the %s', (part, change) => {
    expect(changedParts(loaded, { ...loaded, ...change })).toEqual({ ...none, [part]: true });
  });

  // One part: an amount typed for the old split or currency would undo half of the other's change
  test.each([
    ['the amount', { amount: 4500 }],
    ['the currency', { currency: 'EUR' }],
    ['the rate', { exchangeRate: 1.1 }],
    ['the split mode', { splitMode: 'EXACT' }],
    [
      "someone's part",
      {
        shares: [
          { ...loaded.shares[0]!, amount: 500 },
          { ...loaded.shares[1]!, amount: 2500 },
        ],
      },
    ],
    ["someone's units", { shares: [{ ...loaded.shares[0]!, shares: 2 }, loaded.shares[1]!] }],
    ["someone's percentage", { shares: [{ ...loaded.shares[0]!, percentage: 5000 }, loaded.shares[1]!] }],
    ['who is in it', { shares: [loaded.shares[0]!, { ...loaded.shares[1]!, userId: 'carol' }] }],
    ['someone more', { shares: [...loaded.shares, { ...loaded.shares[1]!, userId: 'carol', amount: 0 }] }],
  ])('the amount and split together, on a change to %s', (_, change) => {
    expect(changedParts(loaded, { ...loaded, ...change })).toEqual({ ...none, split: true });
  });
});
