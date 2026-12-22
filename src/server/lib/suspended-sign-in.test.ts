import { beforeEach, describe, expect, test, vi } from 'vitest';
import { isSuspendedSignIn } from './suspended-sign-in';

const db = {
  $queryRaw: vi.fn(),
  account: { findUnique: vi.fn() },
  user: { findUnique: vi.fn(), findMany: vi.fn() },
};
type Db = Parameters<typeof isSuspendedSignIn>[0];
const google = { provider: 'google', providerAccountId: 'g-1', email: 'alice@example.com' };
const check = () => isSuspendedSignIn(db as unknown as Db, google);

beforeEach(() => {
  vi.clearAllMocks();
  db.account.findUnique.mockResolvedValue(null);
  db.$queryRaw.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
});

describe('isSuspendedSignIn', () => {
  test('nobody known: not suspended', async () => {
    expect(await check()).toBe(false);
  });

  test.each([
    [new Date(), true],
    [null, false],
  ])('a linked identity goes by its own account (suspendedAt %s)', async (suspendedAt, expected) => {
    db.account.findUnique.mockResolvedValue({ userId: 'u1' });
    db.user.findUnique.mockResolvedValue({ suspendedAt });
    expect(await check()).toBe(expected);
    // Not by whoever has the provider's address now
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  test.each([
    [new Date(), true],
    [null, false],
  ])('one not linked yet goes by the account with its address (suspendedAt %s)', async (suspendedAt, expected) => {
    db.$queryRaw.mockResolvedValue([{ id: 'u1' }]);
    db.user.findMany.mockResolvedValue([{ id: 'u1', email: 'Alice@example.com', suspendedAt }]);
    expect(await check()).toBe(expected);
  });
});
