import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('next/headers', () => ({
  cookies: vi.fn().mockResolvedValue({ get: vi.fn().mockReturnValue(null) }),
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));

const mockDb = {
  user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
  group: {
    create: vi.fn(),
    updateManyAndReturn: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    delete: vi.fn(),
  },
  groupMember: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(),
  },
  groupInvite: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  activityLog: { create: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn() },
  expense: { count: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  expenseShare: {
    count: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
  },
  settlement: { count: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  receipt: { updateMany: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  guestSplit: { findMany: vi.fn() },
  receiptItem: { findMany: vi.fn() },
  receiptItemAssignment: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
};
vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const { removeReceiptFiles } = vi.hoisted(() => ({ removeReceiptFiles: vi.fn() }));
vi.mock('@/server/lib/receipt-cleanup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/lib/receipt-cleanup')>()),
  removeReceiptFiles,
}));

async function caller(userId = 'owner') {
  const { groupsRouter } = await import('./groups');
  const ctx = { session: { user: { id: userId } }, db: mockDb, headers: new Headers(), impersonating: null };
  return groupsRouter.createCaller(ctx as unknown as Parameters<typeof groupsRouter.createCaller>[0]);
}

beforeEach(() => {
  vi.resetAllMocks();
  // protectedProcedure looks the caller up; groupMemberProcedure checks membership.
  mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  mockDb.groupMember.findUnique.mockResolvedValue({ role: 'OWNER', userId: 'owner', groupId: 'g1' });
  mockDb.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === 'function' ? arg(mockDb) : Promise.all(arg as Promise<unknown>[]),
  );
  // The merge locks the target's membership row; it's there unless a test says otherwise
  mockDb.$queryRaw.mockResolvedValue([{ id: 'gm-target' }]);
  mockDb.groupMember.findMany.mockResolvedValue([]);
});

type Membership = { id: string; role: 'OWNER' | 'ADMIN' | 'MEMBER'; userId: string; groupId: string };
const member = (userId: string, role: Membership['role'], extra: object = {}) => ({
  id: `gm-${userId}`,
  role,
  userId,
  groupId: 'g1',
  ...extra,
});

// Memberships by user id as the request finds them before it locks the group (the
// middleware's check), and once it holds the lock: a transfer that commits in between
// changes them (#309)
function mockMemberships(before: Record<string, object>, after: Record<string, object> = before) {
  let locked = false;
  mockDb.$queryRaw.mockImplementation(async () => {
    locked = true;
    return [];
  });
  mockDb.groupMember.findUnique.mockImplementation(
    async ({ where }: { where: { userId_groupId: { userId: string } } }) =>
      (locked ? after : before)[where.userId_groupId.userId] ?? null,
  );
}

// #284: a placeholder can't sign in, but an admin can impersonate one
test("a removed placeholder's membership doesn't open the group", async () => {
  mockDb.groupMember.findUnique.mockResolvedValue({ ...member('owner', 'MEMBER'), removedAt: new Date() });
  mockDb.group.findUnique.mockResolvedValue({ id: 'g1', members: [] });
  const api = await caller();
  await expect(api.get({ groupId: 'g1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

// Codex on #322: the list matched the caller's membership row even once removed, so an
// admin impersonating a removed placeholder saw a group tile that wouldn't open
test.each(['list', 'listArchived'] as const)(
  "%s leaves out a group the caller's membership was removed from",
  async (proc) => {
    mockDb.group.findMany.mockResolvedValue([]);
    const api = await caller();
    await api[proc]();
    expect(mockDb.group.findMany.mock.calls[0]![0].where.members).toEqual({
      some: { userId: 'owner', removedAt: null },
    });
  },
);

// #327: a deleted expense keeps its row so it can be restored; the group tile's count leaves it out
test.each(['list', 'listArchived'] as const)("%s's expense count leaves out deleted expenses", async (proc) => {
  mockDb.group.findMany.mockResolvedValue([]);
  const api = await caller();
  await api[proc]();
  expect(mockDb.group.findMany.mock.calls[0]![0].include._count).toEqual({
    select: { expenses: { where: { deletedAt: null } } },
  });
});

// #327: a deleted expense or payment still locks the currency: one restored after a change
// would keep its amounts in, or converted to, the group's old currency
describe('changing the group currency', () => {
  beforeEach(() => {
    mockDb.group.findUnique.mockResolvedValue({ currency: 'USD' });
    mockDb.group.updateManyAndReturn.mockResolvedValue([{ id: 'g1', currency: 'EUR' }]);
  });

  test.each([
    ['an expense', 1, 0],
    ['a payment', 0, 1],
  ])('is refused once the group has %s, deleted ones included', async (_, expenses, settlements) => {
    mockDb.expense.count.mockResolvedValue(expenses);
    mockDb.settlement.count.mockResolvedValue(settlements);
    const api = await caller();
    await expect(api.update({ groupId: 'g1', currency: 'EUR' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message:
        'Cannot change group currency after expenses or settlements have been recorded, deleted ones included, since they can be restored. Create a new group with the desired currency instead.',
    });
    expect(mockDb.expense.count).toHaveBeenCalledWith({ where: { groupId: 'g1' }, take: 1 });
    expect(mockDb.settlement.count).toHaveBeenCalledWith({ where: { groupId: 'g1' }, take: 1 });
    expect(mockDb.group.updateManyAndReturn).not.toHaveBeenCalled();
  });

  test('goes ahead in a group with no expenses or payments', async () => {
    mockDb.expense.count.mockResolvedValue(0);
    mockDb.settlement.count.mockResolvedValue(0);
    const api = await caller();
    await api.update({ groupId: 'g1', currency: 'EUR' });
    expect(mockDb.group.updateManyAndReturn).toHaveBeenCalled();
  });

  // #576: an expense added between the count and the change got past the lock on the currency.
  // Every write that adds an expense or payment holds the group's row FOR SHARE (lockActiveGroup),
  // so none is added between the counts and the change under this lock, as long as all of them run
  // in the transaction that holds it.
  test('counts expenses and payments, then changes it, under the group lock', async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      group: {
        findUnique: vi.fn().mockResolvedValue({ currency: 'USD' }),
        updateManyAndReturn: vi.fn().mockResolvedValue([{ id: 'g1', currency: 'EUR' }]),
      },
      expense: { count: vi.fn().mockResolvedValue(0) },
      settlement: { count: vi.fn().mockResolvedValue(0) },
    };
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const api = await caller();
    await expect(api.update({ groupId: 'g1', currency: 'EUR' })).resolves.toEqual({ id: 'g1', currency: 'EUR' });

    const [strings] = tx.$queryRaw.mock.calls[0]!;
    expect((strings as string[]).join('?')).toMatch(/FROM "Group" WHERE "id" = \? FOR NO KEY UPDATE/);
    const order = [
      tx.$queryRaw,
      tx.group.findUnique,
      tx.expense.count,
      tx.settlement.count,
      tx.group.updateManyAndReturn,
    ].map((fn) => fn.mock.invocationCallOrder[0]!);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    for (const outside of [
      mockDb.$queryRaw,
      mockDb.group.findUnique,
      mockDb.expense.count,
      mockDb.settlement.count,
      mockDb.group.updateManyAndReturn,
    ]) {
      expect(outside).not.toHaveBeenCalled();
    }
  });
});

// #413: the settings form sends the name, description and currency together, so one opened
// before someone else's change put the old values back
describe('saving group details loaded before they changed (#413)', () => {
  const loaded = { name: 'Trip', description: null, currency: 'USD' };
  const save = { groupId: 'g1', name: 'Trip to Rome', currency: 'USD', expected: loaded };

  test("writes only over the details the page loaded, and answers with what's stored", async () => {
    const stored = { id: 'g1', name: 'Trip to Rome', description: null, currency: 'USD' };
    mockDb.group.updateManyAndReturn.mockResolvedValue([stored]);
    const api = await caller();
    await expect(api.update(save)).resolves.toEqual(stored);
    expect(mockDb.group.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: 'g1', name: 'Trip', description: null, currency: 'USD' },
      data: { name: 'Trip to Rome', currency: 'USD' },
    });
  });

  test('is refused when they no longer match', async () => {
    mockDb.group.updateManyAndReturn.mockResolvedValue([]);
    const api = await caller();
    await expect(api.update(save)).rejects.toMatchObject({
      code: 'CONFLICT',
      message:
        "This group's details have changed since you opened this page. Load the latest version, then check it and save again.",
    });
  });

  // The form sends the currency it loaded; someone else's change to it isn't this save's
  test('is refused for that, not for a currency this save leaves alone', async () => {
    mockDb.group.findUnique.mockResolvedValue({ currency: 'EUR' });
    mockDb.expense.count.mockResolvedValue(1);
    mockDb.settlement.count.mockResolvedValue(0);
    mockDb.group.updateManyAndReturn.mockResolvedValue([]);
    const api = await caller();
    await expect(api.update(save)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('still checks a currency the save changes', async () => {
    mockDb.group.findUnique.mockResolvedValue({ currency: 'USD' });
    mockDb.expense.count.mockResolvedValue(1);
    mockDb.settlement.count.mockResolvedValue(0);
    const api = await caller();
    await expect(api.update({ ...save, currency: 'EUR' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.updateManyAndReturn).not.toHaveBeenCalled();
  });
});

describe('group and placeholder names are trimmed', () => {
  test('create refuses a group name that is only whitespace', async () => {
    const api = await caller();
    await expect(api.create({ name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.create).not.toHaveBeenCalled();
  });

  test('create stores the group name without surrounding whitespace', async () => {
    mockDb.group.create.mockResolvedValue({ id: 'g1', name: 'Trip' });
    const api = await caller();
    await api.create({ name: '  Trip  ' });
    expect(mockDb.group.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Trip' }) }),
    );
  });

  test('update refuses a group name that is only whitespace', async () => {
    const api = await caller();
    await expect(api.update({ groupId: 'g1', name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.updateManyAndReturn).not.toHaveBeenCalled();
  });

  test('addPlaceholder refuses a name that is only whitespace', async () => {
    const api = await caller();
    await expect(api.addPlaceholder({ groupId: 'g1', name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.user.create).not.toHaveBeenCalled();
  });

  test('addPlaceholder stores the name without surrounding whitespace', async () => {
    mockDb.user.create.mockResolvedValue({ id: 'p1', name: 'Dave' });
    const api = await caller();
    await api.addPlaceholder({ groupId: 'g1', name: '  Dave  ' });
    expect(mockDb.user.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Dave', placeholderName: 'Dave' }) }),
    );
  });

  // #265: a group deleted between two separate writes left the new placeholder with no
  // group. One write rolls the placeholder back when its membership can't be made.
  test('addPlaceholder creates the placeholder and its membership in one write', async () => {
    mockDb.user.create.mockResolvedValue({ id: 'p1', name: 'Dave' });
    const api = await caller();
    await api.addPlaceholder({ groupId: 'g1', name: 'Dave' });
    expect(mockDb.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isPlaceholder: true, groupMembers: { create: { groupId: 'g1' } } }),
      }),
    );
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
  });

  test('renamePlaceholder refuses a name that is only whitespace', async () => {
    // The caller lookup, then the placeholder lookup: without the trim the rename would go through.
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ id: 'p1', isPlaceholder: true });
    const api = await caller();
    await expect(api.renamePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', name: '   ' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });
});

// #265: "Alice" and "alice" could both be added to a group, and the expense pickers then
// showed two rows that look the same. A placeholder's name is compared with every
// member's, ignoring case and surrounding spaces, as claim sessions compare names.
describe('placeholder names are unique in the group', () => {
  const members = [
    { userId: 'owner', user: { name: 'Olivia Owner', placeholderName: null } },
    { userId: 'p1', user: { name: 'Alice', placeholderName: 'Alice' } },
  ];
  const lockIndex = () =>
    mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = \? FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );

  beforeEach(() => {
    mockDb.groupMember.findMany.mockResolvedValue(members);
    mockDb.user.create.mockResolvedValue({ id: 'p2', name: 'Bob' });
  });

  test.each(['alice', '  ALICE ', 'olivia owner'])(
    'addPlaceholder refuses %j, a name a member already has',
    async (name) => {
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockDb.user.create).not.toHaveBeenCalled();
      expect(mockDb.activityLog.create).not.toHaveBeenCalled();
    },
  );

  // Two people adding "Alice" at the same moment would each see no Alice yet
  test('addPlaceholder reads the names under the group member lock, then adds', async () => {
    const api = await caller();
    await api.addPlaceholder({ groupId: 'g1', name: 'Bob' });

    expect(lockIndex()).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockIndex()]!;
    expect(mockDb.groupMember.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { groupId: 'g1' } }));
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(locked);
    expect(mockDb.user.create.mock.invocationCallOrder[0]!).toBeGreaterThan(locked);
  });

  // #284: a removed placeholder keeps their name, since their expenses still show it
  describe('when a removed placeholder has the name', () => {
    const hal = {
      userId: 'p9',
      removedAt: new Date('2026-10-01'),
      user: { name: 'Hal', placeholderName: 'Hal', isPlaceholder: true },
    };

    beforeEach(() => {
      mockDb.groupMember.findMany.mockResolvedValue([...members, hal]);
      mockDb.groupMember.updateMany.mockResolvedValue({ count: 1 });
    });

    test('addPlaceholder brings them back instead of adding someone new', async () => {
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: ' hal ' })).resolves.toEqual({
        id: 'p9',
        name: 'Hal',
        isPlaceholder: true,
        restored: true,
      });
      expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
        where: { userId: 'p9', groupId: 'g1', removedAt: { not: null } },
        data: { removedAt: null },
      });
      expect(mockDb.user.create).not.toHaveBeenCalled();
      expect(mockDb.activityLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'PLACEHOLDER_CREATED',
            metadata: { placeholderName: 'Hal', placeholderUserId: 'p9', restored: true },
          }),
        }),
      );
    });

    // Only possible with names added before #265 made them unique
    test('addPlaceholder refuses a name a current member has, even if someone removed has it too', async () => {
      mockDb.groupMember.findMany.mockResolvedValue([
        hal,
        { userId: 'p8', removedAt: null, user: { name: 'hal', placeholderName: 'hal', isPlaceholder: true } },
      ]);
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: 'Hal' })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
      expect(mockDb.user.create).not.toHaveBeenCalled();
    });

    // #323: someone with an account who left keeps their row too. One who renamed themselves
    // to Hal's name in Settings, and joined before Hal was added, doesn't keep Hal from
    // coming back.
    test('addPlaceholder brings them back even when someone else who left has the name', async () => {
      mockDb.groupMember.findMany.mockResolvedValue([
        ...members,
        {
          userId: 'u-hal',
          removedAt: new Date('2026-09-01'),
          user: { name: 'Hal', placeholderName: null, isPlaceholder: false, suspendedAt: null },
        },
        hal,
      ]);
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: 'Hal' })).resolves.toMatchObject({
        id: 'p9',
        restored: true,
      });
      expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
        where: { userId: 'p9', groupId: 'g1', removedAt: { not: null } },
        data: { removedAt: null },
      });
    });

    // #323: an account an instance admin deleted (a placeholder the owner or a group admin added included) becomes a
    // suspended placeholder with its memberships marked removed; it's never brought back.
    test('addPlaceholder refuses the name of a deleted account instead of bringing it back', async () => {
      mockDb.groupMember.findMany.mockResolvedValue([
        ...members,
        {
          userId: 'gone',
          removedAt: new Date('2026-10-01'),
          user: { name: 'Deleted user', placeholderName: 'Deleted user', isPlaceholder: true, suspendedAt: new Date() },
        },
      ]);
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: 'Deleted user' })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
      expect(mockDb.user.create).not.toHaveBeenCalled();
    });

    // An admin deleting Hal's account meanwhile marks only current memberships, so bringing
    // this row back would bring the deleted account back too (#323)
    // After the row, in the order a merge of them takes the two (row, then account), so the
    // two can't deadlock
    test("addPlaceholder locks the placeholder's account once their row is back", async () => {
      const api = await caller();
      await api.addPlaceholder({ groupId: 'g1', name: 'Hal' });
      const accountLock = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
        /FROM "User" WHERE "id" = \? AND "isPlaceholder" = true FOR SHARE/.test((strings as string[]).join('?')),
      );
      expect(accountLock).toBeGreaterThanOrEqual(0);
      expect(mockDb.$queryRaw.mock.calls[accountLock]!.slice(1)).toEqual(['p9']);
      expect(mockDb.$queryRaw.mock.invocationCallOrder[accountLock]!).toBeGreaterThan(
        mockDb.groupMember.updateMany.mock.invocationCallOrder[0]!,
      );
    });

    // Throwing rolls the row back
    test("addPlaceholder refuses the name once the placeholder's account was deleted meanwhile", async () => {
      mockDb.$queryRaw.mockResolvedValue([{ suspendedAt: new Date() }]);
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: 'Hal' })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockDb.user.create).not.toHaveBeenCalled();
      expect(mockDb.activityLog.create).not.toHaveBeenCalled();
    });

    test("addPlaceholder refuses the name when the placeholder's account is gone", async () => {
      mockDb.$queryRaw.mockResolvedValue([]);
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: 'Hal' })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockDb.user.create).not.toHaveBeenCalled();
    });

    // Nothing to bring back, so nothing to lock
    test("addPlaceholder doesn't lock the account when there's no removed row to bring back", async () => {
      mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
      mockDb.user.create.mockResolvedValue({ id: 'p10', name: 'Hal' });
      const api = await caller();
      await api.addPlaceholder({ groupId: 'g1', name: 'Hal' });
      const accountLock = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
        /FROM "User"/.test((strings as string[]).join('?')),
      );
      expect(accountLock).toBe(-1);
    });

    test('addPlaceholder adds someone new when the removed one was merged meanwhile', async () => {
      mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
      mockDb.user.create.mockResolvedValue({ id: 'p10', name: 'Hal' });
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: 'Hal' })).resolves.toEqual({
        id: 'p10',
        name: 'Hal',
        isPlaceholder: true,
        restored: false,
      });
      expect(mockDb.user.create).toHaveBeenCalled();
    });

    test('renamePlaceholder refuses it', async () => {
      mockDb.user.findUnique
        .mockResolvedValueOnce({ suspendedAt: null })
        .mockResolvedValueOnce({ id: 'p1', isPlaceholder: true });
      const api = await caller();
      await expect(
        api.renamePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', name: 'HAL' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockDb.user.update).not.toHaveBeenCalled();
    });
  });

  test('renamePlaceholder refuses a name another member already has', async () => {
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ id: 'p3', isPlaceholder: true });
    const api = await caller();
    await expect(
      api.renamePlaceholder({ groupId: 'g1', placeholderUserId: 'p3', name: 'ALICE' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });

  test("renamePlaceholder reads the names under the group member lock, and lets a placeholder change its own name's case", async () => {
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ id: 'p1', isPlaceholder: true });
    mockDb.user.update.mockResolvedValue({ id: 'p1', name: 'alice' });
    const api = await caller();
    await api.renamePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', name: 'alice' });

    expect(mockDb.user.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { placeholderName: 'alice', name: 'alice' },
    });
    expect(lockIndex()).toBeGreaterThanOrEqual(0);
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockDb.$queryRaw.mock.invocationCallOrder[lockIndex()]!,
    );
  });
});

// A 256-bit token as newShareToken makes them
const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

describe('invites', () => {
  const inAWeek = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const validInvite = () => ({
    usedAt: null,
    expiresAt: inAWeek(),
    group: { name: 'Ski Trip', _count: { members: 4 } },
    createdBy: { name: 'Alice', isPlaceholder: false, suspendedAt: null },
  });

  test('createInvite records who made the invite', async () => {
    mockDb.groupInvite.create.mockResolvedValue({ token: 't1' });
    const api = await caller();
    await api.createInvite({ groupId: 'g1' });
    expect(mockDb.groupInvite.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ createdById: 'owner' }) }),
    );
    // Its token is ours, not the column's cuid
    const { data } = mockDb.groupInvite.create.mock.calls[0]![0] as { data: { token: string } };
    expect(data.token).toMatch(SHARE_TOKEN);
  });

  describe('a link whose maker left the group', () => {
    const madeAt = new Date('2026-12-01T12:00:00Z');
    // Memberships by user: no entry for no row
    function memberships(rows: Record<string, { joinedAt: Date; removedAt: Date | null }>) {
      mockDb.groupMember.findUnique.mockImplementation(
        async ({ where }: { where: { userId_groupId: { userId: string } } }) => {
          const { userId } = where.userId_groupId;
          return userId in rows ? { id: `gm-${userId}`, userId, groupId: 'g1', ...rows[userId] } : null;
        },
      );
    }
    const before = new Date('2026-11-01T12:00:00Z');
    const after = new Date('2026-12-02T12:00:00Z');
    const removed = { mallory: { joinedAt: before, removedAt: after } };
    beforeEach(() => {
      mockDb.groupInvite.findUnique.mockResolvedValue({
        ...validInvite(),
        id: 'i1',
        groupId: 'g1',
        createdById: 'mallory',
        createdAt: madeAt,
      });
      mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
      mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null, isPlaceholder: false });
    });

    test.each([
      ['its maker, removed from the group', 'mallory', removed],
      ['its maker, whose membership is gone', 'mallory', {}],
      ['anyone else', 'bob', removed],
      [
        'anyone else, once its maker is back through another link',
        'bob',
        { mallory: { joinedAt: after, removedAt: null } },
      ],
    ])('lets nobody in: %s', async (_label, userId, rows) => {
      memberships(rows);
      const api = await caller(userId);
      await expect(api.getInvite({ token: 't1' })).resolves.toBeNull();
      await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
      expect(mockDb.groupMember.create).not.toHaveBeenCalled();
      expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    });

    test('works while its maker is a member', async () => {
      memberships({ mallory: { joinedAt: before, removedAt: null } });
      mockDb.$queryRaw.mockResolvedValue([{ id: 'bob' }]);
      const api = await caller('bob');
      await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ groupName: 'Ski Trip' });
      await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: false });
    });
  });

  test('joinByInvite counts a link that matches nothing toward the lookup limit, and not one that does', async () => {
    const api = await caller('guesser');
    // Opening a link again as a member is no guess, however often
    mockDb.groupInvite.findUnique.mockResolvedValue({ id: 'i1', groupId: 'g1', usedAt: null, expiresAt: inAWeek() });
    mockDb.groupMember.findUnique.mockResolvedValue({ id: 'gm-guesser', userId: 'guesser', removedAt: null });
    for (let i = 0; i < 40; i++) await expect(api.joinByInvite({ token: 't1' })).resolves.toBeDefined();

    mockDb.groupInvite.findUnique.mockResolvedValue(null);
    for (let i = 0; i < 30; i++) {
      await expect(api.joinByInvite({ token: `x${i}` })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(api.joinByInvite({ token: 'x31' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await expect(api.getInvite({ token: 'x31' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  test('getInvite returns the group name, inviter and member count', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue(validInvite());
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toEqual({
      groupName: 'Ski Trip',
      inviterName: 'Alice',
      memberCount: 4,
      placeholderName: null,
    });
    expect(mockDb.groupInvite.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { token: 't1' } }));
  });

  test('getInvite returns null for a token that matches no invite', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue(null);
    const api = await caller();
    await expect(api.getInvite({ token: 'nope' })).resolves.toBeNull();
  });

  test('getInvite returns null for an invite that was already used', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), usedAt: new Date() });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toBeNull();
  });

  test('getInvite returns null for an expired invite', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), expiresAt: new Date(Date.now() - 1000) });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toBeNull();
  });

  test('getInvite has no inviter for an invite made before inviters were recorded', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), createdBy: null });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ groupName: 'Ski Trip', inviterName: null });
  });

  test('getInvite has no inviter once the inviter is a placeholder (a deleted account)', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      ...validInvite(),
      // admin.deleteUser also suspends the account; leave that out to pin the placeholder check on its own
      createdBy: { name: 'Deleted user', isPlaceholder: true, suspendedAt: null },
    });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ inviterName: null });
  });

  test('getInvite has no inviter while the inviter is suspended', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      ...validInvite(),
      createdBy: { name: 'Mallory', isPlaceholder: false, suspendedAt: new Date() },
    });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ inviterName: null });
  });

  test('getInvite and joinByInvite refuse a token longer than 64 characters without a lookup', async () => {
    const api = await caller();
    const token = 'x'.repeat(65);
    await expect(api.getInvite({ token })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(api.joinByInvite({ token })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.groupInvite.findUnique).not.toHaveBeenCalled();
  });

  // #276: the link would only fail once someone accepted it
  test.each([
    ['a deleted account', { suspendedAt: new Date(), isPlaceholder: true }, null],
    ['a placeholder in an archived group', { suspendedAt: null, isPlaceholder: true }, new Date()],
  ])('createInvite refuses a claim link for %s', async (_, placeholder, archivedAt) => {
    mockDb.user.findUnique.mockResolvedValueOnce({ suspendedAt: null }).mockResolvedValueOnce(placeholder);
    mockDb.group.findUnique.mockResolvedValue({ archivedAt });
    const api = await caller();
    await expect(api.createInvite({ groupId: 'g1', placeholderUserId: 'p1' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.groupInvite.create).not.toHaveBeenCalled();
  });

  // #276: accepting a link made for a placeholder takes over their expenses and
  // payments, so the invite page says whose.
  test('getInvite names the placeholder a claim link hands over', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), groupId: 'g1', placeholderUserId: 'p1' });
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ isPlaceholder: true, placeholderName: 'Bob', name: 'Bob' });
    mockDb.groupMember.findUnique.mockResolvedValue({ id: 'gm-p1', userId: 'p1', groupId: 'g1' });
    const api = await caller('bob');
    await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ placeholderName: 'Bob' });
  });

  // A claim link is for that placeholder only; once they're merged or removed it's dead
  test('getInvite treats a claim link whose placeholder is gone as invalid', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), groupId: 'g1', placeholderUserId: 'p1' });
    mockDb.user.findUnique.mockResolvedValueOnce({ suspendedAt: null }).mockResolvedValueOnce(null);
    const api = await caller('bob');
    await expect(api.getInvite({ token: 't1' })).resolves.toBeNull();
  });

  test('joinByInvite refuses a claim link whose placeholder is gone, without joining', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      expiresAt: inAWeek(),
      placeholderUserId: 'p1',
    });
    // Merged into someone else through another link: the user row is gone
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? null : { suspendedAt: null, isPlaceholder: false },
    );
    mockDb.groupMember.findUnique.mockResolvedValue(null);
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    const api = await caller('mallory');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
  });

  // #323: an admin deleting the account while it joins would otherwise leave the deleted
  // account in the group
  test('joinByInvite refuses a first join once the account was deleted, without joining', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ id: 'i1', groupId: 'g1', usedAt: null, expiresAt: inAWeek() });
    mockDb.groupMember.findUnique.mockResolvedValue(null);
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    mockDb.$queryRaw.mockResolvedValue([]);
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('joinByInvite refuses an invite someone else redeemed first, without joining', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ id: 'i1', groupId: 'g1', usedAt: null, expiresAt: inAWeek() });
    mockDb.groupMember.findUnique.mockResolvedValue(null);
    // Redeemed between the lookup and the claim
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupInvite.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'i1', usedAt: null, expiresAt: { gte: expect.any(Date) } } }),
    );
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
  });

  // Not a member when the invite is looked up; a member by the time the claim fails
  function claimFailsAfterJoining(usedById: string) {
    mockDb.groupInvite.findUnique
      .mockResolvedValueOnce({ id: 'i1', groupId: 'g1', usedAt: null, expiresAt: inAWeek(), placeholderUserId: 'p1' })
      .mockResolvedValue({ usedById });
    mockDb.groupMember.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ id: 'gm-bob', userId: 'bob' });
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 0 });
  }

  test('joinByInvite answers a second submit of the same join as already a member', async () => {
    claimFailsAfterJoining('bob');
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: true });
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
  });

  // They joined through another link meanwhile, and someone else took this one (and its placeholder)
  test('joinByInvite tells someone who lost the invite to another person that it is gone, even if they joined meanwhile', async () => {
    claimFailsAfterJoining('charlie');
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  // An admin merged the placeholder between this request's check and its merge
  test('joinByInvite does not join a first-time claimant whose placeholder went to someone else', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      expiresAt: inAWeek(),
      placeholderUserId: 'p1',
    });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? { suspendedAt: null, isPlaceholder: true } : { suspendedAt: null, isPlaceholder: false },
    );
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) =>
        where.userId_groupId.userId === 'p1' ? { id: 'gm-p1', userId: 'p1', groupId: 'g1' } : null,
    );
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    // The merge finds the placeholder's membership already gone
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 0 });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('joinByInvite answers a retry of a join that already went through as already a member', async () => {
    // The first request joined them and used the invite; its answer never arrived
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: new Date(),
      usedById: 'bob',
      expiresAt: inAWeek(),
    });
    mockDb.groupMember.findUnique.mockResolvedValue({ id: 'gm-bob', userId: 'bob' });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: true });
    expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
  });

  function memberOpensClaimLink({ claimed, usedById }: { claimed: boolean; usedById?: string }) {
    mockDb.groupInvite.findUnique
      .mockResolvedValueOnce({ id: 'i1', groupId: 'g1', usedAt: null, expiresAt: inAWeek(), placeholderUserId: 'p1' })
      .mockResolvedValue({ usedById: usedById ?? null });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? { suspendedAt: null, isPlaceholder: true } : { suspendedAt: null, isPlaceholder: false },
    );
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) => ({
        id: `gm-${where.userId_groupId.userId}`,
        userId: where.userId_groupId.userId,
        groupId: 'g1',
      }),
    );
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: claimed ? 1 : 0 });
  }

  test('joinByInvite tells a member who lost a claim link to someone else that the link is gone', async () => {
    memberOpensClaimLink({ claimed: false, usedById: 'charlie' });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
  });

  test('joinByInvite tells a member that a claim link is gone once its placeholder was merged elsewhere', async () => {
    memberOpensClaimLink({ claimed: true, usedById: 'charlie' });
    // The placeholder's user row is gone (merged through another link)
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? null : { suspendedAt: null, isPlaceholder: false },
    );
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
  });

  test("joinByInvite answers a member's second submit of their own claim as done", async () => {
    memberOpensClaimLink({ claimed: false, usedById: 'bob' });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: true });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
  });

  test('joinByInvite does not hand a placeholder to a member who left before the claim went through', async () => {
    memberOpensClaimLink({ claimed: true });
    // In the group when the request starts; the merge's lock finds no membership row
    mockDb.$queryRaw.mockResolvedValue([]);
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    // A share lock, so a removal waits for the merge instead of slipping in after the check
    const [sql, ...values] = mockDb.$queryRaw.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
    // Someone who left keeps their row, marked removed (#323), and isn't in the group
    expect(sql.join('?')).toMatch(
      /FROM "GroupMember" WHERE "userId" = \? AND "groupId" = \? AND "removedAt" IS NULL FOR SHARE/,
    );
    expect(values).toEqual(['bob', 'g1']);
  });

  // Codex on #322: only an instance admin impersonating a removed placeholder could reach this
  // with a placeholder's row (#284); a placeholder comes back only by the owner or a group
  // admin adding their name again
  test("joinByInvite doesn't let a removed placeholder back in", async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      usedById: null,
      expiresAt: inAWeek(),
      placeholderUserId: null,
    });
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null, isPlaceholder: true });
    mockDb.groupMember.findUnique.mockResolvedValue({ ...member('owner', 'MEMBER'), removedAt: new Date() });
    const api = await caller();
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
  });

  // #323: someone who left keeps their membership row, marked removed, so coming back
  // brings back that row rather than making a second one (one row per person and group)
  describe('someone who left the group', () => {
    const plainInvite = { id: 'i1', groupId: 'g1', usedAt: null, usedById: null, expiresAt: inAWeek() };
    const restored = {
      // Not for an account an admin deleted, which became a placeholder
      where: { id: 'gm-bob', removedAt: { not: null }, user: { isPlaceholder: false, suspendedAt: null } },
      // Any member can make a plain link, so they come back as MEMBER whatever the row says
      data: { removedAt: null, role: 'MEMBER', joinedAt: expect.any(Date) },
    };

    beforeEach(() => {
      mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null, isPlaceholder: false });
      mockDb.groupMember.findUnique.mockResolvedValue(member('bob', 'ADMIN', { removedAt: new Date() }));
      mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
      mockDb.groupMember.updateMany.mockResolvedValue({ count: 1 });
    });

    test('joins again by invite, with the same membership', async () => {
      mockDb.groupInvite.findUnique.mockResolvedValue(plainInvite);
      const api = await caller('bob');
      await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: false });
      expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith(restored);
      expect(mockDb.groupMember.create).not.toHaveBeenCalled();
      // Using the invite first, so two people can't both join on one link
      expect(mockDb.groupInvite.updateMany.mock.invocationCallOrder[0]!).toBeLessThan(
        mockDb.groupMember.updateMany.mock.invocationCallOrder[0]!,
      );
      expect(mockDb.activityLog.create).toHaveBeenCalledWith({
        data: { groupId: 'g1', userId: 'bob', type: 'MEMBER_JOINED' },
      });
    });

    test('takes over the placeholder a claim link is for once back in the group', async () => {
      mockDb.groupInvite.findUnique.mockResolvedValue({ ...plainInvite, placeholderUserId: 'p1' });
      mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'p1' ? { suspendedAt: null, isPlaceholder: true } : { suspendedAt: null, isPlaceholder: false },
      );
      mockDb.groupMember.findUnique.mockImplementation(
        async ({ where }: { where: { userId_groupId: { userId: string } } }) =>
          where.userId_groupId.userId === 'p1'
            ? { id: 'gm-p1', userId: 'p1', groupId: 'g1', removedAt: null }
            : member('bob', 'MEMBER', { removedAt: new Date() }),
      );
      mockDb.groupMember.deleteMany.mockResolvedValue({ count: 1 });
      mockDb.expenseShare.findMany.mockResolvedValue([]);
      mockDb.receiptItem.findMany.mockResolvedValue([]);
      mockDb.groupMember.count.mockResolvedValue(0);
      const api = await caller('bob');
      await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: false });
      expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith(restored);
      expect(mockDb.expense.updateMany).toHaveBeenCalledWith({
        where: { paidById: 'p1', groupId: 'g1' },
        data: { paidById: 'bob' },
      });
      // Back in the group before the merge checks they're in it
      const mergeLock = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
        /FROM "GroupMember" .* FOR SHARE/.test((strings as string[]).join('?')),
      );
      expect(mergeLock).toBeGreaterThanOrEqual(0);
      expect(mockDb.groupMember.updateMany.mock.invocationCallOrder[0]!).toBeLessThan(
        mockDb.$queryRaw.mock.invocationCallOrder[mergeLock]!,
      );
    });

    // An admin deleting the account updates its user row first, then marks its current
    // memberships: one still marked removed is skipped, so a restore landing meanwhile would
    // leave the deleted account in the group. Locking the account waits for the deletion.
    test('locks their account, once the invite is theirs and before bringing the row back', async () => {
      mockDb.groupInvite.findUnique.mockResolvedValue(plainInvite);
      const api = await caller('bob');
      await api.joinByInvite({ token: 't1' });

      const accountLock = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
        /FROM "User" WHERE "id" = \? AND "isPlaceholder" = false AND "suspendedAt" IS NULL FOR SHARE/.test(
          (strings as string[]).join('?'),
        ),
      );
      expect(accountLock).toBeGreaterThanOrEqual(0);
      expect(mockDb.$queryRaw.mock.calls[accountLock]!.slice(1)).toEqual(['bob']);
      const locked = mockDb.$queryRaw.mock.invocationCallOrder[accountLock]!;
      expect(locked).toBeGreaterThan(mockDb.groupInvite.updateMany.mock.invocationCallOrder[0]!);
      expect(locked).toBeLessThan(mockDb.groupMember.updateMany.mock.invocationCallOrder[0]!);
    });

    test('refuses the link once the account was deleted, giving the invite back', async () => {
      mockDb.groupInvite.findUnique.mockResolvedValue(plainInvite);
      // The deletion committed while this waited for the account's row
      mockDb.$queryRaw.mockResolvedValue([]);
      const api = await caller('bob');
      await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
      expect(mockDb.groupMember.create).not.toHaveBeenCalled();
      expect(mockDb.activityLog.create).not.toHaveBeenCalled();
    });

    // The link they joined with the first time: it's used, and they're not in the group now
    test("isn't let back in by the link they used before", async () => {
      mockDb.groupInvite.findUnique.mockResolvedValue({ ...plainInvite, usedAt: new Date(), usedById: 'bob' });
      const api = await caller('bob');
      await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
      expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
    });

    // Back in through another link at the same moment:
    // throwing gives the invite back
    test('refuses the link when there is no removed membership left to bring back', async () => {
      mockDb.groupInvite.findUnique.mockResolvedValue(plainInvite);
      mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
      const api = await caller('bob');
      await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(mockDb.groupMember.create).not.toHaveBeenCalled();
      expect(mockDb.activityLog.create).not.toHaveBeenCalled();
    });
  });

  test('joinByInvite with a claim link hands the placeholder to someone already in the group', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      expiresAt: inAWeek(),
      placeholderUserId: 'p1',
    });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? { suspendedAt: null, isPlaceholder: true } : { suspendedAt: null, isPlaceholder: false },
    );
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) => ({
        id: `gm-${where.userId_groupId.userId}`,
        userId: where.userId_groupId.userId,
        groupId: 'g1',
      }),
    );
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.expenseShare.findMany.mockResolvedValue([]);
    mockDb.receiptItem.findMany.mockResolvedValue([]);
    mockDb.groupMember.count.mockResolvedValue(0);
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: true });
    expect(mockDb.groupInvite.updateMany).toHaveBeenCalled();
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
    // Not one removed from the group since the check above (#284)
    expect(mockDb.groupMember.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'p1', groupId: 'g1', removedAt: null },
    });
    expect(mockDb.expense.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', groupId: 'g1' },
      data: { paidById: 'bob' },
    });
  });

  test('joinByInvite with a claim link joins and takes over the placeholder in one transaction', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      expiresAt: inAWeek(),
      placeholderUserId: 'p1',
    });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? { suspendedAt: null, isPlaceholder: true } : { suspendedAt: null, isPlaceholder: false },
    );
    // Bob isn't a member until the transaction adds him
    let bobJoined = false;
    mockDb.groupMember.create.mockImplementation(async () => (bobJoined = true));
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) => {
        const userId = where.userId_groupId.userId;
        return userId === 'p1' || bobJoined ? { id: `gm-${userId}`, userId, groupId: 'g1' } : null;
      },
    );
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.expenseShare.findMany.mockResolvedValue([]);
    mockDb.receiptItem.findMany.mockResolvedValue([]);
    mockDb.groupMember.count.mockResolvedValue(0);
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: false });
    expect(mockDb.groupMember.create).toHaveBeenCalledWith({ data: { userId: 'bob', groupId: 'g1' } });
    expect(mockDb.groupMember.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'p1', groupId: 'g1', removedAt: null },
    });
    expect(mockDb.expense.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', groupId: 'g1' },
      data: { paidById: 'bob' },
    });
    expect(mockDb.user.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
  });

  test('getInvite allows 30 lookups a minute per user, then refuses without a lookup', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue(null);
    const api = await caller('prober');
    for (let i = 0; i < 30; i++) await api.getInvite({ token: `guess-${i}` });
    await expect(api.getInvite({ token: 'guess-30' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockDb.groupInvite.findUnique).toHaveBeenCalledTimes(30);
    // Another user's budget is separate
    await expect((await caller('someone-else')).getInvite({ token: 'guess-0' })).resolves.toBeNull();
  });
});

// #260: removing a placeholder moved their shares onto each expense's payer,
// their expenses onto the acting admin, and deleted their settlements, so
// whatever they owed or were owed vanished from everyone else's balance.
// #284: one at a zero balance is marked removed instead, history and all.
describe('removing a placeholder', () => {
  // Alice (p1) paid $10.00 split with the owner, so the owner owes Alice $5.00
  const ownerOwesAlice = [
    {
      paidById: 'p1',
      amount: 1000,
      baseCurrencyAmount: null,
      shares: [
        { userId: 'owner', amount: 500 },
        { userId: 'p1', amount: 500 },
      ],
    },
  ];
  const ownerPaidAlice = [{ fromId: 'owner', toId: 'p1', amount: 500, baseCurrencyAmount: null }];

  function setUp({
    shares = 0,
    expenses = 0,
    settlements = 0,
    target = member('p1', 'MEMBER') as object,
  }: { shares?: number; expenses?: number; settlements?: number; target?: object } = {}) {
    mockMemberships({ owner: member('owner', 'OWNER'), p1: target });
    // The caller lookup, then the target's user row
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ isPlaceholder: true, name: 'Alice', placeholderName: 'Alice' });
    mockDb.expenseShare.count.mockResolvedValue(shares);
    mockDb.expense.count.mockResolvedValue(expenses);
    mockDb.settlement.count.mockResolvedValue(settlements);
    mockDb.expense.findMany.mockResolvedValue([]);
    mockDb.settlement.findMany.mockResolvedValue([]);
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 1 });
    // Read by the old cleanup, which looked up the shares to move
    mockDb.expenseShare.findMany.mockResolvedValue([]);
  }

  function expectNothingChanged() {
    expect(mockDb.expenseShare.update).not.toHaveBeenCalled();
    expect(mockDb.expenseShare.create).not.toHaveBeenCalled();
    expect(mockDb.expenseShare.delete).not.toHaveBeenCalled();
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.user.delete).not.toHaveBeenCalled();
  }

  // Their balance would drop out of view with nobody to settle it
  test('is refused while the placeholder owes or is owed money', async () => {
    setUp({ shares: 1, expenses: 1 });
    mockDb.expense.findMany.mockResolvedValue(ownerOwesAlice);
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: "Alice still owes or is owed money in this group, so they can't be removed. Settle up first.",
    });
    expectNothingChanged();
    // #327: a deleted expense or payment leaves the balance this reads
    expect(mockDb.expense.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', deletedAt: null } }),
    );
    expect(mockDb.settlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', deletedAt: null } }),
    );
  });

  // Moving their part onto others shifts who owes whom, so it all stays theirs
  test.each([
    ['has a share in an expense', { shares: 1 }],
    ['paid an expense', { expenses: 1 }],
    ['is in a settlement', { settlements: 1 }],
  ])('marks a settled-up placeholder who %s removed, keeping their history', async (_, history) => {
    setUp(history);
    mockDb.expense.findMany.mockResolvedValue(ownerOwesAlice);
    mockDb.settlement.findMany.mockResolvedValue(ownerPaidAlice);
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).resolves.toEqual({ success: true });

    // Only if they weren't merged or removed meanwhile
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
      where: { id: 'gm-p1', removedAt: null },
      data: { removedAt: expect.any(Date) },
    });
    expect(mockDb.user.delete).not.toHaveBeenCalled();
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    expect(mockDb.expenseShare.update).not.toHaveBeenCalled();
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    // A receipt saved for later can't be finished with them in it. Ones already made into
    // expenses keep their items' people, which a merge hands over.
    const pending = { groupId: 'g1', expense: { is: null } };
    expect(mockDb.receiptItemAssignment.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'p1', receiptItem: { receipt: pending } },
    });
    expect(mockDb.receipt.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', ...pending },
      data: { paidById: null },
    });
    expect(mockDb.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'MEMBER_LEFT',
          metadata: { removedUserId: 'p1', wasPlaceholder: true },
        }),
      }),
    );
  });

  // Balance changes take the group's row lock too, so this one is final
  test('reads the balance under the group member lock', async () => {
    setUp({ shares: 1 });
    const api = await caller();
    await api.removeMember({ groupId: 'g1', userId: 'p1' });
    expect(mockDb.expense.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockDb.$queryRaw.mock.invocationCallOrder[0]!,
    );
  });

  test('finds nobody to remove once they were merged meanwhile', async () => {
    setUp({ shares: 1 });
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('finds nobody to remove when they were removed already', async () => {
    setUp({ shares: 1, target: member('p1', 'MEMBER', { removedAt: new Date() }) });
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expectNothingChanged();
  });

  test('deletes a placeholder who was never in an expense or payment', async () => {
    setUp();
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).resolves.toEqual({ success: true });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    // Their activity-log entries stay (the user link is cleared by the database)
    expect(mockDb.activityLog.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.deleteMany).toHaveBeenCalledWith({ where: { userId: 'p1' } });
    // #414: a receipt saved for later named them as its payer, an id no user has once they're deleted
    expect(mockDb.receipt.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', groupId: 'g1', expense: { is: null } },
      data: { paidById: null },
    });
    expect(mockDb.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'MEMBER_LEFT' }) }),
    );
    expect(mockDb.user.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
  });
});

// #279: members had no way to leave a group, and the server let the owner
// leave (leaving the group with nobody who can manage or delete it) and let a
// member leave while owing money (the group, and that debt, then drop out of
// their view).
describe('leaving a group', () => {
  // The owner paid $10.00 split with Bob, so Bob owes the owner $5.00.
  const bobOwesHalf = [
    {
      paidById: 'owner',
      amount: 1000,
      baseCurrencyAmount: null,
      shares: [
        { userId: 'owner', amount: 500 },
        { userId: 'bob', amount: 500 },
      ],
    },
  ];
  const bobPaidBack = [{ fromId: 'bob', toId: 'owner', amount: 500, baseCurrencyAmount: null }];

  // The caller's user lookup, then the target's user row. The target is in one of the
  // group's expenses unless a test says otherwise.
  function setUp(
    caller: { userId: string; role: Membership['role'] },
    target: { userId: string; role: Membership['role'] },
  ) {
    mockMemberships({
      [caller.userId]: member(caller.userId, caller.role),
      [target.userId]: member(target.userId, target.role),
    });
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ isPlaceholder: false, name: target.userId, placeholderName: null });
    mockDb.expense.findMany.mockResolvedValue(bobOwesHalf);
    mockDb.settlement.findMany.mockResolvedValue([]);
    mockDb.expenseShare.count.mockResolvedValue(1);
    mockDb.expense.count.mockResolvedValue(0);
    mockDb.settlement.count.mockResolvedValue(0);
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 1 });
  }

  // #342: a removed row goes back to MEMBER, so nobody removed keeps an admin's role
  const markedRemoved = (id: string) => ({
    where: { id, removedAt: null },
    data: { removedAt: expect.any(Date), role: 'MEMBER' },
  });

  test("the owner can't leave", async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'owner', role: 'OWNER' });
    mockDb.expense.findMany.mockResolvedValue([]);
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'owner' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        "The group's owner can't leave it. Transfer ownership to another member first, or delete the group if nobody needs it.",
    });
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
  });

  test.each([
    ['owes money', 'bob'],
    ['is owed money', 'owner'],
  ] as const)("a member who %s can't leave", async (_, leaver) => {
    setUp({ userId: leaver, role: 'MEMBER' }, { userId: leaver, role: 'MEMBER' });
    const api = await caller(leaver);
    await expect(api.removeMember({ groupId: 'g1', userId: leaver })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'You still owe or are owed money in this group. Settle up before you leave.',
    });
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    // #327: a deleted expense or payment leaves the balance this reads
    expect(mockDb.expense.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', deletedAt: null } }),
    );
    expect(mockDb.settlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', deletedAt: null } }),
    );
  });

  // #323: their membership row stays, marked removed as a placeholder's is (#284), so
  // their name still shows in the balances and a balance that comes back can be settled
  test('a member who is settled up leaves, and their history stays', async () => {
    setUp({ userId: 'bob', role: 'MEMBER' }, { userId: 'bob', role: 'MEMBER' });
    mockDb.settlement.findMany.mockResolvedValue(bobPaidBack);
    const api = await caller('bob');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith(markedRemoved('gm-bob'));
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'MEMBER_LEFT', metadata: { removedUserId: 'bob' } }),
      }),
    );
  });

  // #342: rejoining by invite makes them a member again, and no role read counts a removed row
  test('an admin who leaves is no longer an admin', async () => {
    setUp({ userId: 'bob', role: 'ADMIN' }, { userId: 'bob', role: 'ADMIN' });
    mockDb.settlement.findMany.mockResolvedValue(bobPaidBack);
    const api = await caller('bob');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith(markedRemoved('gm-bob'));
  });

  // Removing someone else is a separate decision for the owner or an admin, who still sees the
  // balance (and the archive and delete checks name it), so it isn't held up by one.
  // #323: the balance stays under their name and can be settled with them.
  test('the owner can still remove a member who owes money', async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith(markedRemoved('gm-bob'));
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
  });

  // Their expenses and payments in other groups don't count: nothing here shows their name
  test("reads only this group's expenses and payments to decide whether they're in its history", async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
    const api = await caller('owner');
    await api.removeMember({ groupId: 'g1', userId: 'bob' });
    expect(mockDb.expenseShare.count).toHaveBeenCalledWith({ where: { userId: 'bob', expense: { groupId: 'g1' } } });
    expect(mockDb.expense.count).toHaveBeenCalledWith({
      where: { groupId: 'g1', OR: [{ paidById: 'bob' }, { addedById: 'bob' }] },
    });
    expect(mockDb.settlement.count).toHaveBeenCalledWith({
      where: { groupId: 'g1', OR: [{ fromId: 'bob' }, { toId: 'bob' }] },
    });
  });

  // The caller's own row is gone (they left, with no history) once the lock is held
  test('a caller whose membership is gone under the lock removes nobody', async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'carol', role: 'MEMBER' });
    mockMemberships(
      { owner: member('owner', 'ADMIN'), carol: member('carol', 'MEMBER') },
      { carol: member('carol', 'MEMBER') },
    );
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'carol' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
  });

  // A placeholder merge into them takes no group lock, only a share lock on their row
  // (mergePlaceholderIntoUser). Without waiting for it, a removal could find no history,
  // then delete the row of someone the merge just gave a balance to.
  test('locks their membership row before reading their history', async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
    const api = await caller('owner');
    await api.removeMember({ groupId: 'g1', userId: 'bob' });

    const rowLock = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "GroupMember" WHERE "userId" = \? AND "groupId" = \? FOR NO KEY UPDATE/.test(
        (strings as string[]).join('?'),
      ),
    );
    expect(rowLock).toBeGreaterThanOrEqual(0);
    expect(mockDb.$queryRaw.mock.calls[rowLock]!.slice(1)).toEqual(['bob', 'g1']);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[rowLock]!;
    // After the group lock (#279), before every read the removal decides on
    expect(locked).toBeGreaterThan(mockDb.$queryRaw.mock.invocationCallOrder[0]!);
    expect(locked).toBeLessThan(mockDb.groupMember.findUnique.mock.invocationCallOrder[1]!);
    expect(locked).toBeLessThan(mockDb.expenseShare.count.mock.invocationCallOrder[0]!);
  });

  // Any one of them is enough: a payer in none of the shares, or someone only in a payment,
  // still has a balance under their name
  test.each([
    ['has a share in an expense', { shares: 1, expenses: 0, settlements: 0 }],
    ['paid or added an expense', { shares: 0, expenses: 1, settlements: 0 }],
    ['made or got a payment', { shares: 0, expenses: 0, settlements: 1 }],
  ])('keeps the membership of a member who only %s, marked removed', async (_, counts) => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
    mockDb.expenseShare.count.mockResolvedValue(counts.shares);
    mockDb.expense.count.mockResolvedValue(counts.expenses);
    mockDb.settlement.count.mockResolvedValue(counts.settlements);
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith(markedRemoved('gm-bob'));
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
  });

  // #414: they stayed assigned on the group's receipts saved for later, and stayed their
  // payer. The receipt page shows only current members, so their items counted as assigned
  // to nobody it showed, and both Create Expense and Save for later were refused.
  describe("takes them off the group's receipts saved for later (#414)", () => {
    const pending = { groupId: 'g1', expense: { is: null } };
    function expectTakenOff(userId: string) {
      // Receipts made into expenses keep who had which item
      expect(mockDb.receiptItemAssignment.deleteMany).toHaveBeenCalledWith({
        where: { userId, receiptItem: { receipt: pending } },
      });
      expect(mockDb.receipt.updateMany).toHaveBeenCalledWith({
        where: { paidById: userId, ...pending },
        data: { paidById: null },
      });
    }

    test.each([
      ['in the group history', 1],
      ['in none of its expenses or payments', 0],
    ])('when a member %s leaves', async (_, shares) => {
      setUp({ userId: 'bob', role: 'MEMBER' }, { userId: 'bob', role: 'MEMBER' });
      mockDb.settlement.findMany.mockResolvedValue(bobPaidBack);
      mockDb.expenseShare.count.mockResolvedValue(shares);
      const api = await caller('bob');
      await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).resolves.toEqual({ success: true });
      expectTakenOff('bob');
    });

    test('when the owner removes them', async () => {
      setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
      const api = await caller('owner');
      await api.removeMember({ groupId: 'g1', userId: 'bob' });
      expectTakenOff('bob');
    });

    // A Save for later takes the group's row FOR SHARE before it checks who is in the group,
    // so it either finished first and this takes the people it saved off, or waits and finds
    // them gone
    test('under the group lock', async () => {
      setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
      const api = await caller('owner');
      await api.removeMember({ groupId: 'g1', userId: 'bob' });
      const locked = mockDb.$queryRaw.mock.invocationCallOrder[0]!;
      expect(mockDb.receiptItemAssignment.deleteMany.mock.invocationCallOrder[0]!).toBeGreaterThan(locked);
      expect(mockDb.receipt.updateMany.mock.invocationCallOrder[0]!).toBeGreaterThan(locked);
    });

    test("not when they can't leave", async () => {
      setUp({ userId: 'bob', role: 'MEMBER' }, { userId: 'bob', role: 'MEMBER' });
      const api = await caller('bob');
      await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
      expect(mockDb.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
      expect(mockDb.receipt.updateMany).not.toHaveBeenCalled();
    });
  });

  // Nothing in the group shows their name, so there's nothing to keep the row for
  test("deletes the membership of a member who is in none of the group's expenses or payments", async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
    mockDb.expenseShare.count.mockResolvedValue(0);
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.delete).toHaveBeenCalledWith({ where: { id: 'gm-bob' } });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  test('finds nobody to remove once they were removed already', async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
    mockMemberships({
      owner: member('owner', 'OWNER'),
      bob: member('bob', 'MEMBER', { removedAt: new Date() }),
    });
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
  });

  // Defensive: the row lock makes an admin deleting the account (no group lock) wait, so
  // the read already sees the mark; this pins what happens if a mark ever gets past it
  test('finds nobody to remove once their membership was marked removed meanwhile', async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  // #323: no path leaves a removed row ADMIN, but it mustn't be read as one anyway
  test('a caller removed from the group meanwhile removes nobody', async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'carol', role: 'MEMBER' });
    mockMemberships(
      { owner: member('owner', 'ADMIN'), carol: member('carol', 'MEMBER') },
      { owner: member('owner', 'ADMIN', { removedAt: new Date() }), carol: member('carol', 'MEMBER') },
    );
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'carol' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Cannot remove other members',
    });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
  });

  // Codex on #308: a balance change that checked this member before they left
  // could commit after the balance check, leaving them gone with a balance. The
  // leave locks the group's row against those writes (they hold it FOR SHARE,
  // see lockActiveGroup) before it reads the balance and removes the membership.
  test('locks the group row before reading the balance and removing the membership', async () => {
    setUp({ userId: 'bob', role: 'MEMBER' }, { userId: 'bob', role: 'MEMBER' });
    mockDb.settlement.findMany.mockResolvedValue(bobPaidBack);
    const api = await caller('bob');
    await api.removeMember({ groupId: 'g1', userId: 'bob' });

    const lockCall = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = .* FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );
    expect(lockCall).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockCall]!;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    expect(locked).toBeLessThan(mockDb.expense.findMany.mock.invocationCallOrder[0]!);
    expect(locked).toBeLessThan(mockDb.expenseShare.count.mock.invocationCallOrder[0]!);
    expect(locked).toBeLessThan(mockDb.groupMember.updateMany.mock.invocationCallOrder[0]!);
  });

  // #309: ownership can move while a removal is in flight. A transfer takes the same
  // lock, so the roles a removal decides on are read once it holds the lock.
  describe('when ownership moved after the request started', () => {
    beforeEach(() => {
      mockDb.user.findUnique
        .mockResolvedValueOnce({ suspendedAt: null })
        .mockResolvedValueOnce({ isPlaceholder: false, name: 'x', placeholderName: null });
      mockDb.expense.findMany.mockResolvedValue([]);
      mockDb.settlement.findMany.mockResolvedValue([]);
    });

    test("the new owner can't leave", async () => {
      mockMemberships(
        { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER') },
        { owner: member('owner', 'MEMBER'), bob: member('bob', 'OWNER') },
      );
      const api = await caller('bob');
      await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message:
          "The group's owner can't leave it. Transfer ownership to another member first, or delete the group if nobody needs it.",
      });
      expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    });

    test("the new owner can't be removed", async () => {
      mockMemberships(
        { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER') },
        { owner: member('owner', 'ADMIN'), bob: member('bob', 'OWNER') },
      );
      const api = await caller('owner');
      await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Cannot remove the owner',
      });
      expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    });

    test("the former owner can't remove anyone", async () => {
      mockMemberships(
        { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER'), carol: member('carol', 'MEMBER') },
        { owner: member('owner', 'MEMBER'), bob: member('bob', 'OWNER'), carol: member('carol', 'MEMBER') },
      );
      const api = await caller('owner');
      await expect(api.removeMember({ groupId: 'g1', userId: 'carol' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Cannot remove other members',
      });
      expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    });
  });
});

// #309: an owner had no way to hand the group over, so they couldn't leave a group
// other people still use
describe('transferring ownership', () => {
  const account = { isPlaceholder: false, suspendedAt: null };

  beforeEach(() => {
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 1 });
  });

  test('makes a member with an account the owner, and the old owner a member', async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).resolves.toEqual({ success: true });
    // #323: only while they're still in the group
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
      where: { id: 'gm-bob', removedAt: null },
      data: { role: 'OWNER' },
    });
    // Only while they still own the group and are in it
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
      where: { id: 'gm-owner', role: 'OWNER', removedAt: null },
      data: { role: 'MEMBER' },
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).toHaveBeenCalledWith({
      data: {
        groupId: 'g1',
        userId: 'owner',
        type: 'OWNERSHIP_TRANSFERRED',
        metadata: { fromUserId: 'owner', toUserId: 'bob' },
      },
    });
  });

  // A removal or leave takes the same lock, so neither can slip in between the checks
  // and the role change (lockGroupMembers)
  test('locks the group before reading the roles and changing them', async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) });
    const api = await caller('owner');
    await api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' });

    const lockCall = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = .* FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );
    expect(lockCall).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockCall]!;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    // Every membership read after the middleware's
    const reads = mockDb.groupMember.findUnique.mock.invocationCallOrder.slice(1);
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const read of reads) expect(read).toBeGreaterThan(locked);
  });

  test.each(['MEMBER', 'ADMIN'] as const)('is refused to a group %s', async (role) => {
    mockMemberships({ owner: member('owner', role), bob: member('bob', 'MEMBER', { user: account }) });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can transfer ownership',
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  // Two transfers sent at once (say to two different members) both pass the
  // middleware's check; without the check under the lock, the second would leave
  // the group with two owners
  test('is refused once the caller no longer owns the group', async () => {
    mockMemberships(
      { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) },
      { owner: member('owner', 'MEMBER'), bob: member('bob', 'MEMBER', { user: account }) },
    );
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can transfer ownership',
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  test('is refused to the owner themselves', async () => {
    mockMemberships({ owner: member('owner', 'OWNER', { user: account }) });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'owner' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'You already own this group',
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  test('is refused to someone not in the group', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Member not found',
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  // #323: someone who left keeps their membership row, marked removed
  test('is refused to someone who left the group', async () => {
    mockMemberships({
      owner: member('owner', 'OWNER'),
      bob: member('bob', 'MEMBER', { user: account, removedAt: new Date() }),
    });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Member not found',
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  // An admin deleting their account (which takes no group lock) can mark the row removed
  // after it was read: the grant waits for that, then finds no current member to make owner,
  // and the old owner keeps the group
  test('is refused when they were removed after their membership was read', async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) });
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Member not found',
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  // An admin deleting the owner's account (no group lock) can hand the group to someone
  // else and mark the owner's row removed after it was read: the demote then finds no
  // current owner, and throwing rolls the grant back, so the group never has two owners
  test("is refused when the caller's account was deleted after their role was read", async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) });
    mockDb.groupMember.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can transfer ownership',
    });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('is refused once the caller was removed from the group', async () => {
    mockMemberships(
      { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) },
      { owner: member('owner', 'OWNER', { removedAt: new Date() }), bob: member('bob', 'MEMBER', { user: account }) },
    );
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  test.each([
    ['a placeholder', { isPlaceholder: true, suspendedAt: null }, 'Only a member with an account can own a group'],
    [
      'a suspended account',
      { isPlaceholder: false, suspendedAt: new Date() },
      "That member's account is suspended, so they can't own the group",
    ],
  ])('is refused to %s', async (_, user, message) => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user }) });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message,
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });
});

// #342: nothing assigned ADMIN, so every owner-or-admin action was the owner's alone
describe("changing a member's role", () => {
  const account = { isPlaceholder: false, suspendedAt: null };

  beforeEach(() => {
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 1 });
  });

  test.each([
    ['makes a member an admin', 'MEMBER', 'ADMIN'],
    ['makes an admin a member again', 'ADMIN', 'MEMBER'],
  ] as const)('%s', async (_, from, to) => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', from, { user: account }) });
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: to })).resolves.toEqual({ success: true });
    // Only while they're still in the group with the role read: an instance admin deleting
    // an account takes no group lock (see transferOwnership)
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
      where: { id: 'gm-bob', role: from, removedAt: null },
      data: { role: to },
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).toHaveBeenCalledWith({
      data: {
        groupId: 'g1',
        userId: 'owner',
        type: 'MEMBER_ROLE_CHANGED',
        metadata: { targetUserId: 'bob', fromRole: from, toRole: to },
      },
    });
  });

  // A transfer of ownership and a removal take the same lock, so the roles read are current
  test('locks the group before reading the roles', async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) });
    const api = await caller('owner');
    await api.setRole({ groupId: 'g1', userId: 'bob', role: 'ADMIN' });

    const lockCall = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = .* FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );
    expect(lockCall).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockCall]!;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    // Every membership read after the middleware's
    const reads = mockDb.groupMember.findUnique.mock.invocationCallOrder.slice(1);
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const read of reads) expect(read).toBeGreaterThan(locked);
  });

  // An admin can't make more admins, or take the role away from another
  test.each(['MEMBER', 'ADMIN'] as const)('is refused to a group %s', async (role) => {
    mockMemberships({ owner: member('owner', role), bob: member('bob', 'ADMIN', { user: account }) });
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: 'MEMBER' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can make or remove admins',
    });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  test('is refused once the caller no longer owns the group', async () => {
    mockMemberships(
      { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) },
      { owner: member('owner', 'MEMBER'), bob: member('bob', 'OWNER', { user: account }) },
    );
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: 'MEMBER' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can make or remove admins',
    });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  test('is refused once the caller was removed from the group', async () => {
    mockMemberships(
      { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) },
      { owner: member('owner', 'OWNER', { removedAt: new Date() }), bob: member('bob', 'MEMBER', { user: account }) },
    );
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: 'ADMIN' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  // Ownership changes by transferring it (or an instance admin deleting the owner's account), never here
  test.each(['ADMIN', 'MEMBER'] as const)("doesn't change the owner's role to %s", async (role) => {
    mockMemberships({ owner: member('owner', 'OWNER', { user: account }) });
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'owner', role })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "The owner's role can't be changed. Transfer ownership to someone else instead.",
    });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  test("doesn't make anyone the owner", async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'ADMIN', { user: account }) });
    const api = await caller('owner');
    await expect(
      api.setRole({ groupId: 'g1', userId: 'bob', role: 'OWNER' as unknown as 'ADMIN' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  test.each([
    ['someone not in the group', {}],
    ['someone who left the group', { bob: member('bob', 'MEMBER', { user: account, removedAt: new Date() }) }],
  ])('is refused to %s', async (_, others) => {
    mockMemberships({ owner: member('owner', 'OWNER'), ...others });
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: 'ADMIN' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Member not found',
    });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
  });

  // A placeholder can't sign in and a suspended account is refused every tRPC call, so neither could use the role
  test.each([
    ['a placeholder', { isPlaceholder: true, suspendedAt: null }, 'Only a member with an account can be an admin'],
    [
      'a suspended account',
      { isPlaceholder: false, suspendedAt: new Date() },
      "That member's account is suspended, so they can't be an admin",
    ],
  ])("doesn't make %s an admin", async (_, user, message) => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user }) });
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: 'ADMIN' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message,
    });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('takes the role away from an admin whose account was suspended', async () => {
    mockMemberships({
      owner: member('owner', 'OWNER'),
      bob: member('bob', 'ADMIN', { user: { isPlaceholder: false, suspendedAt: new Date() } }),
    });
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: 'MEMBER' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
      where: { id: 'gm-bob', role: 'ADMIN', removedAt: null },
      data: { role: 'MEMBER' },
    });
  });

  // A second click, or a page that hadn't refreshed yet
  test('changes nothing when they already have the role', async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'ADMIN', { user: account }) });
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: 'ADMIN' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  // An instance admin deleting their account takes no group lock, and can mark the row removed
  // after it was read: the change waits for that, then finds no current member to change
  test('is refused when they were removed after their membership was read', async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'ADMIN', { user: account }) });
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller('owner');
    await expect(api.setRole({ groupId: 'g1', userId: 'bob', role: 'MEMBER' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Member not found',
    });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });
});

// #309: ownership can move while a delete is in flight. A delete can't be undone, so
// the owner's role is read again once the delete holds the lock a transfer takes.
describe('deleting a group', () => {
  beforeEach(() => {
    mockDb.receipt.findMany.mockResolvedValue([]);
    mockDb.groupMember.findMany.mockResolvedValue([]);
    mockDb.guestSplit.findMany.mockResolvedValue([]);
    mockDb.expense.findMany.mockResolvedValue([]);
    mockDb.settlement.findMany.mockResolvedValue([]);
  });

  // #390: deleting took every open balance with it, for every member, on the owner's
  // say alone. It's refused until everyone is settled up, as archiving is (#275).
  describe('with open balances', () => {
    // The owner paid $10.00 split with Bob, so Bob owes the owner $5.00
    const bobOwesHalf = [
      {
        paidById: 'owner',
        amount: 1000,
        baseCurrencyAmount: null,
        shares: [
          { userId: 'owner', amount: 500 },
          { userId: 'bob', amount: 500 },
        ],
      },
    ];
    // Who the group's members are, for the former-member check; the placeholder
    // lookup the delete itself makes finds none
    const membersAre = (userIds: string[]) =>
      mockDb.groupMember.findMany.mockImplementation(async ({ where }: { where: { user?: unknown } }) =>
        where.user ? [] : userIds.map((userId) => ({ userId })),
      );

    beforeEach(() => {
      mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER') });
      mockDb.expense.findMany.mockResolvedValue(bobOwesHalf);
      membersAre(['owner', 'bob']);
    });

    test('is refused while anyone in the group owes money', async () => {
      mockDb.receipt.findMany.mockResolvedValue([{ id: 'r1', imagePath: 'receipts/r1.jpg' }]);
      const api = await caller('owner');
      await expect(api.delete({ groupId: 'g1' })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'This group still has unsettled balances. Settle up before deleting it.',
      });
      expect(mockDb.expense.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { groupId: 'g1', deletedAt: null } }),
      );
      expect(mockDb.settlement.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { groupId: 'g1', deletedAt: null } }),
      );
      expect(mockDb.group.delete).not.toHaveBeenCalled();
      expect(mockDb.receipt.deleteMany).not.toHaveBeenCalled();
      expect(mockDb.user.deleteMany).not.toHaveBeenCalled();
      expect(removeReceiptFiles).not.toHaveBeenCalled();
    });

    // Settlements need both people to be members, so "settle up" alone can't clear a
    // balance with someone who left, or whose account an admin deleted, before #323 (no row)
    test.each([
      ['owes', 'owner'],
      ['is owed', 'bob'],
    ])('says so when someone no longer in the group %s money', async (_, paidById) => {
      mockDb.expense.findMany.mockResolvedValue([{ ...bobOwesHalf[0]!, paidById }]);
      membersAre(['owner']);
      const api = await caller('owner');
      await expect(api.delete({ groupId: 'g1' })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message:
          "Someone who is no longer in this group still owes or is owed money, so it can't be deleted. Invite them back to settle up, or edit or delete the expenses and payments they're in.",
      });
      expect(mockDb.group.delete).not.toHaveBeenCalled();
      // Every membership row, a removed placeholder's included: they keep their row and
      // can still be settled with (#284), so their balance gets the plain message
      expect(mockDb.groupMember.findMany).toHaveBeenCalledWith({ where: { groupId: 'g1' }, select: { userId: true } });
    });

    test('goes ahead once everyone is settled up', async () => {
      // Bob paid the owner back
      mockDb.settlement.findMany.mockResolvedValue([
        { fromId: 'bob', toId: 'owner', amount: 500, baseCurrencyAmount: null },
      ]);
      const api = await caller('owner');
      await expect(api.delete({ groupId: 'g1' })).resolves.toEqual({ success: true });
      expect(mockDb.group.delete).toHaveBeenCalledWith({ where: { id: 'g1' } });
    });

    // Expense and payment writes hold the group's row FOR SHARE until they commit
    // (lockActiveGroup), and the delete's lock waits for those, so what they change
    // is final once it's held (a placeholder merge takes no group lock: see
    // requireSettledUp)
    test('reads the balances once it holds the lock, before deleting anything', async () => {
      mockDb.expense.findMany.mockResolvedValue([]);
      const api = await caller('owner');
      await api.delete({ groupId: 'g1' });

      const lockCall = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
        /FROM "Group" WHERE "id" = .* FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
      );
      const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockCall]!;
      const readExpenses = mockDb.expense.findMany.mock.invocationCallOrder[0]!;
      const readPayments = mockDb.settlement.findMany.mock.invocationCallOrder[0]!;
      expect(readExpenses).toBeGreaterThan(locked);
      expect(readPayments).toBeGreaterThan(locked);
      expect(mockDb.group.delete.mock.invocationCallOrder[0]!).toBeGreaterThan(Math.max(readExpenses, readPayments));
      expect(mockDb.receipt.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(
        Math.max(readExpenses, readPayments),
      );
    });
  });

  test('the owner deletes it', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    const api = await caller('owner');
    await expect(api.delete({ groupId: 'g1' })).resolves.toEqual({ success: true });
    expect(mockDb.group.delete).toHaveBeenCalledWith({ where: { id: 'g1' } });
  });

  // #323: no path leaves a removed row OWNER, but it mustn't be read as one anyway
  test('is refused once the caller was removed from the group', async () => {
    mockMemberships(
      { owner: member('owner', 'OWNER') },
      { owner: member('owner', 'OWNER', { removedAt: new Date() }) },
    );
    const api = await caller('owner');
    await expect(api.delete({ groupId: 'g1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.group.delete).not.toHaveBeenCalled();
  });

  test("locks the group before reading the owner's role and deleting it", async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    const lockCall = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = .* FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );
    expect(lockCall).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockCall]!;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    // The read after the middleware's
    const reads = mockDb.groupMember.findUnique.mock.invocationCallOrder.slice(1);
    expect(reads.length).toBeGreaterThanOrEqual(1);
    for (const read of reads) expect(read).toBeGreaterThan(locked);
    expect(mockDb.group.delete.mock.invocationCallOrder[0]!).toBeGreaterThan(locked);
  });

  test.each(['MEMBER', 'ADMIN'] as const)('is refused to a group %s', async (role) => {
    mockMemberships({ owner: member('owner', role) });
    const api = await caller('owner');
    await expect(api.delete({ groupId: 'g1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can delete a group',
    });
    expect(mockDb.group.delete).not.toHaveBeenCalled();
  });

  // The old owner sends a delete while handing the group over: it would otherwise
  // delete a group someone else now owns
  test('is refused once the caller has handed the group over', async () => {
    mockMemberships(
      { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER') },
      { owner: member('owner', 'MEMBER'), bob: member('bob', 'OWNER') },
    );
    const api = await caller('owner');
    await expect(api.delete({ groupId: 'g1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can delete a group',
    });
    expect(mockDb.group.delete).not.toHaveBeenCalled();
    expect(mockDb.receipt.deleteMany).not.toHaveBeenCalled();
    expect(removeReceiptFiles).not.toHaveBeenCalled();
  });

  // #265: the group's scanned receipts stayed behind, with their items, assignments
  // and image files
  test("deletes the group's receipts, and their image files once that's committed", async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    mockDb.receipt.findMany.mockResolvedValue([
      { id: 'r1', imagePath: 'receipts/r1.jpg' },
      { id: 'r2', imagePath: 'receipts/r2.jpg' },
    ]);
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    expect(mockDb.receipt.findMany).toHaveBeenCalledWith({
      where: { groupId: 'g1' },
      select: { id: true, imagePath: true },
    });
    expect(mockDb.receipt.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['r1', 'r2'] } } });
    expect(removeReceiptFiles).toHaveBeenCalledWith(['receipts/r1.jpg', 'receipts/r2.jpg']);
    // Only once the transaction is over, so a rollback can't leave a receipt without its image
    expect(removeReceiptFiles.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockDb.group.delete.mock.invocationCallOrder[0]!,
    );
  });

  // The claim page shows the receipt's image, so the receipt stays until its last
  // split goes (guest.deleteSplit)
  test('keeps a receipt that a Quick Split or claim session still shows', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    mockDb.receipt.findMany.mockResolvedValue([
      { id: 'r1', imagePath: 'receipts/r1.jpg' },
      { id: 'r2', imagePath: 'receipts/r2.jpg' },
    ]);
    mockDb.guestSplit.findMany.mockResolvedValue([{ receiptId: 'r2' }]);
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    expect(mockDb.guestSplit.findMany).toHaveBeenCalledWith({
      where: { receiptId: { in: ['r1', 'r2'] } },
      select: { receiptId: true },
    });
    expect(mockDb.receipt.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['r1'] } } });
    expect(removeReceiptFiles).toHaveBeenCalledWith(['receipts/r1.jpg']);
  });

  // Nothing new can join the group or be scanned into it once its receipts are read,
  // and a split deleted at the same moment waits for the receipt it shares
  test('locks the group and its receipts before reading them', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    const sql = mockDb.$queryRaw.mock.calls.map(([strings]) => (strings as string[]).join('?'));
    const groupLock = sql.findIndex((q) => /FROM "Group" WHERE "id" = \? FOR UPDATE/.test(q));
    const receiptLock = sql.findIndex((q) => /FROM "Receipt" WHERE "groupId" = \?.* FOR UPDATE/.test(q));
    expect(groupLock).toBeGreaterThanOrEqual(0);
    expect(receiptLock).toBeGreaterThanOrEqual(0);
    const order = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(order[receiptLock]!).toBeGreaterThan(order[groupLock]!);
    expect(mockDb.receipt.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(order[receiptLock]!);
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(order[groupLock]!);
  });

  // #265: placeholders can't sign in, so once the group is gone nothing can reach them. An
  // account an admin deleted is a placeholder that can be in other groups (#323), and one
  // that acted as admin is still named in the audit log, which keeps it
  test('deletes its placeholder members once the group is gone', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'p1' }, { userId: 'p2' }]);
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    expect(mockDb.groupMember.findMany).toHaveBeenCalledWith({
      where: { groupId: 'g1', user: { isPlaceholder: true } },
      select: { userId: true },
    });
    // Only ones nothing else refers to, so a placeholder that somehow is
    // can't make the delete fail. An account an admin deleted is a placeholder
    // too, and keeps the group's row marked removed (#323): one that was an admin
    // is still named in the admin audit log.
    expect(mockDb.user.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['p1', 'p2'] },
        isPlaceholder: true,
        groupMembers: { none: {} },
        expensesPaid: { none: {} },
        expensesAdded: { none: {} },
        expenseShares: { none: {} },
        settlementsPaid: { none: {} },
        settlementsFor: { none: {} },
        adminAuditLogs: { none: {} },
      },
    });
    expect(mockDb.user.deleteMany.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockDb.group.delete.mock.invocationCallOrder[0]!,
    );
  });
});

// #276: merging a placeholder into the member it stands for moves their
// expenses, shares and payments over, so the balance follows them.
describe('merging a placeholder into a member', () => {
  const users: Record<string, { suspendedAt: null; isPlaceholder: boolean }> = {
    owner: { suspendedAt: null, isPlaceholder: false },
    bob: { suspendedAt: null, isPlaceholder: false },
    p1: { suspendedAt: null, isPlaceholder: true },
    p2: { suspendedAt: null, isPlaceholder: true },
  };
  // admin.deleteUser turns an account into a suspended placeholder that keeps its history in other groups
  const deletedAccount = { suspendedAt: new Date(), isPlaceholder: true };

  beforeEach(() => {
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => users[where.id] ?? null);
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) => {
        const userId = where.userId_groupId.userId;
        return { id: `gm-${userId}`, role: userId === 'owner' ? 'OWNER' : 'MEMBER', userId, groupId: 'g1' };
      },
    );
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.expenseShare.findMany.mockResolvedValue([]);
    mockDb.receiptItem.findMany.mockResolvedValue([]);
    mockDb.groupMember.count.mockResolvedValue(0);
  });

  function expectNothingMoved() {
    expect(mockDb.expenseShare.update).not.toHaveBeenCalled();
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.user.delete).not.toHaveBeenCalled();
  }

  test('refuses to merge a placeholder into itself', async () => {
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'p1' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNothingMoved();
  });

  test('refuses to merge a placeholder into another placeholder', async () => {
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'p2' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNothingMoved();
  });

  test('refuses to merge a deleted account', async () => {
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? deletedAccount : (users[where.id] ?? null),
    );
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNothingMoved();
  });

  // An archived group refuses changes to its expenses and payments, and a merge rewrites both.
  test('refuses to merge in an archived group', async () => {
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: new Date() });
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('archived') });
    expectNothingMoved();
  });

  // Two merges of one placeholder (an admin's merge and a claim link, say): the
  // second waits on the first's lock on the membership, then finds it gone.
  test('a merge that finds the placeholder already merged moves nothing', async () => {
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 0 });
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expectNothingMoved();
  });

  test('moves the payer of a receipt saved for later to the member', async () => {
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.receipt.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', OR: [{ groupId: 'g1' }, { expense: { groupId: 'g1' } }] },
      data: { paidById: 'bob' },
    });
  });

  test('moves a share only the placeholder had to the member', async () => {
    mockDb.expenseShare.findMany.mockResolvedValue([
      {
        id: 's-p1',
        expenseId: 'e1',
        userId: 'p1',
        amount: 500,
        shares: 1,
        percentage: null,
        expense: { splitMode: 'EQUAL' },
      },
    ]);
    mockDb.expenseShare.findUnique.mockResolvedValue(null);
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.expenseShare.update).toHaveBeenCalledWith({ where: { id: 's-p1' }, data: { userId: 'bob' } });
    expect(mockDb.expense.update).not.toHaveBeenCalled();
  });

  // #576: moving only a share left the expense's updatedAt alone, so an edit form opened before the
  // merge could still save over it. Before the shares are read: an edit in progress of an expense
  // the placeholder is already in replaces its shares with new rows, so the merge waits for it here
  // and then reads the new ones, instead of failing on rows that are gone. The expenses they paid or
  // added too, so those are locked before the merge writes anything in one.
  test('moves updatedAt on every expense the placeholder is in, before reading the shares', async () => {
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.expense.updateMany.mock.calls[0]![0]).toEqual({
      where: {
        groupId: 'g1',
        OR: [{ shares: { some: { userId: 'p1' } } }, { paidById: 'p1' }, { addedById: 'p1' }],
      },
      data: { updatedAt: expect.any(Date) },
    });
    expect(mockDb.expense.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockDb.expenseShare.findMany.mock.invocationCallOrder[0]!,
    );
  });

  // An edit that adds the placeholder to another expense can finish between the two reads
  test('moves updatedAt on an expense whose share turned up since', async () => {
    mockDb.expenseShare.findMany.mockResolvedValue([
      {
        id: 's1',
        expenseId: 'e1',
        userId: 'p1',
        amount: 5,
        shares: 1,
        percentage: null,
        expense: { splitMode: 'EXACT' },
      },
      {
        id: 's2',
        expenseId: 'e2',
        userId: 'p1',
        amount: 5,
        shares: 1,
        percentage: null,
        expense: { splitMode: 'EXACT' },
      },
    ]);
    mockDb.expenseShare.findUnique.mockResolvedValue(null);
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.expense.updateMany.mock.calls[1]![0]).toEqual({
      where: { id: { in: ['e1', 'e2'] } },
      data: { updatedAt: expect.any(Date) },
    });
    expect(mockDb.expense.updateMany.mock.invocationCallOrder[1]).toBeGreaterThan(
      mockDb.expenseShare.findMany.mock.invocationCallOrder[0]!,
    );
  });

  // Recomputing units or percentages for the merged person can land a cent away
  // from what's stored, so the expense keeps the stored amounts as exact ones.
  test('an expense both were in becomes an exact split of the stored amounts', async () => {
    mockDb.expenseShare.findMany.mockResolvedValue([
      {
        id: 's-p1',
        expenseId: 'e1',
        userId: 'p1',
        amount: 333,
        shares: 1,
        percentage: null,
        expense: { splitMode: 'EQUAL' },
      },
    ]);
    mockDb.expenseShare.findUnique.mockResolvedValue({
      id: 's-bob',
      expenseId: 'e1',
      userId: 'bob',
      amount: 333,
      shares: 1,
      percentage: null,
    });
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.expenseShare.delete).toHaveBeenCalledWith({ where: { id: 's-p1' } });
    expect(mockDb.expenseShare.update).toHaveBeenCalledWith({
      where: { id: 's-bob' },
      data: { amount: 666, shares: 1, percentage: null },
    });
    expect(mockDb.expense.update).toHaveBeenCalledWith({ where: { id: 'e1' }, data: { splitMode: 'EXACT' } });
  });

  // #327: a deleted expense or payment can be restored, so it has to name the member too,
  // and a deleted payment between the two would become a payment to themselves as well
  test('hands over deleted expenses and payments too, and drops deleted payments between the two', async () => {
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    const queries = [
      mockDb.expenseShare.findMany,
      mockDb.expense.updateMany,
      mockDb.settlement.updateMany,
      mockDb.settlement.deleteMany,
    ].flatMap((fn) => fn.mock.calls.map(([args]) => args));
    expect(queries.length).toBeGreaterThanOrEqual(8);
    for (const query of queries) {
      expect(JSON.stringify(query)).not.toContain('deletedAt');
    }
    expect(mockDb.expense.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', groupId: 'g1' },
      data: { paidById: 'bob' },
    });
  });

  test('drops payments between the placeholder and the member, which would become payments to themselves', async () => {
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.settlement.deleteMany).toHaveBeenCalledWith({
      where: {
        groupId: 'g1',
        OR: [
          { fromId: 'p1', toId: 'bob' },
          { fromId: 'bob', toId: 'p1' },
        ],
      },
    });
    // Before the placeholder's other payments move over
    expect(mockDb.settlement.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockDb.settlement.updateMany.mock.invocationCallOrder[0]!,
    );
    expect(mockDb.settlement.updateMany).toHaveBeenCalledWith({
      where: { fromId: 'p1', groupId: 'g1' },
      data: { fromId: 'bob' },
    });
  });
});

// #275: archiving hid a group's open balances from the dashboard, and an
// archived group refuses settlements, so the debt was frozen out of sight.
describe('archiving a group', () => {
  const expense = (paidById: string, shares: { userId: string; amount: number }[]) => ({
    paidById,
    amount: shares.reduce((sum, s) => sum + s.amount, 0),
    baseCurrencyAmount: null,
    shares,
  });
  // The owner paid $10.00 split with Bob, so Bob owes the owner $5.00.
  const bobOwesHalf = [
    expense('owner', [
      { userId: 'owner', amount: 500 },
      { userId: 'bob', amount: 500 },
    ]),
  ];
  // Calls made inside the archive's transaction, in order
  let inTransaction: string[] | null = null;
  const track = (name: string) => () => inTransaction?.push(name);

  beforeEach(() => {
    inTransaction = null;
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => {
      inTransaction = [];
      return fn(mockDb);
    });
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'owner' }, { userId: 'bob' }]);
    mockDb.group.updateMany.mockImplementation(async () => (track('archive')(), { count: 1 }));
    mockDb.group.findUnique.mockResolvedValue({ id: 'g1', name: 'Trip', archivedAt: new Date() });
    mockDb.expense.findMany.mockImplementation(async () => (track('read expenses')(), bobOwesHalf));
    mockDb.settlement.findMany.mockImplementation(async () => (track('read payments')(), []));
  });

  test('is refused while anyone in the group owes money', async () => {
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'This group still has unsettled balances. Settle up before archiving it.',
    });
    expect(mockDb.expense.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', deletedAt: null } }),
    );
    expect(mockDb.settlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', deletedAt: null } }),
    );
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  // Settlements need both people to be members, so "settle up" alone can't clear a
  // balance with someone who left, or whose account an admin deleted, before #323 (no row)
  test('says so when the open balance belongs to someone no longer in the group', async () => {
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'owner' }]);
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message:
        "Someone who is no longer in this group still owes or is owed money, so it can't be archived. Invite them back to settle up, or edit or delete the expenses and payments they're in.",
    });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('goes ahead once everyone is settled up', async () => {
    // Bob paid the owner back.
    mockDb.settlement.findMany.mockResolvedValue([
      { fromId: 'bob', toId: 'owner', amount: 500, baseCurrencyAmount: null },
    ]);
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).resolves.toMatchObject({ id: 'g1', name: 'Trip' });
    expect(mockDb.group.updateMany).toHaveBeenCalledWith({
      where: { id: 'g1', archivedAt: null },
      data: { archivedAt: expect.any(Date) },
    });
    expect(mockDb.activityLog.create).toHaveBeenCalledWith({
      data: { groupId: 'g1', userId: 'owner', type: 'GROUP_ARCHIVED', metadata: { name: 'Trip' } },
    });
  });

  // #289: the balances were read, then the group archived in a separate
  // statement, so an expense or payment written in between left the group
  // archived with a balance nobody could settle. Archiving first takes the
  // group's row lock, which waits for every balance change in flight (each holds
  // the row FOR SHARE) and holds off new ones, so the balances read after it are
  // final, and a refusal throws inside the transaction, undoing the archive.
  test('archives before reading the balances, all in one transaction', async () => {
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(inTransaction).toEqual(['archive', 'read expenses', 'read payments']);
  });

  test('leaves a group archived already as it is', async () => {
    mockDb.group.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).resolves.toMatchObject({ id: 'g1' });
    expect(mockDb.expense.findMany).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });
});
