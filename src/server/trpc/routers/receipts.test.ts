import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { calculateReceiptSplitTotals } from '@/lib/split-calculator';
import { getExchangeRate } from '@/server/lib/exchange-rates';
import { Prisma } from '@/generated/prisma/client';
import { processReceiptImage } from '@/server/lib/receipt-processor';

vi.mock('next/headers', () => ({
  cookies: vi.fn().mockResolvedValue({ get: vi.fn().mockReturnValue(null) }),
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/lib/receipt-processor', () => ({ processReceiptImage: vi.fn() }));
vi.mock('@/server/lib/exchange-rates', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getExchangeRate: vi.fn(),
}));
const unlink = vi.fn();
vi.mock('fs/promises', async (importOriginal) => ({ ...(await importOriginal<object>()), unlink }));

const mockDb = {
  user: { findUnique: vi.fn() },
  group: { findUnique: vi.fn() },
  groupMember: { findUnique: vi.fn(), findMany: vi.fn() },
  receipt: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  },
  receiptItem: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
  receiptItemAssignment: { deleteMany: vi.fn(), createMany: vi.fn() },
  expense: { create: vi.fn(), findUnique: vi.fn() },
  guestSplit: { findMany: vi.fn() },
  activityLog: { create: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
};
vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

async function caller(userId = 'u1') {
  const { receiptsRouter } = await import('./receipts');
  const ctx = { session: { user: { id: userId } }, db: mockDb, headers: new Headers(), impersonating: null };
  return receiptsRouter.createCaller(ctx as unknown as Parameters<typeof receiptsRouter.createCaller>[0]);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
});

describe('AI provider setup (#280)', () => {
  test('no receipts procedure exposes the AI provider setup', async () => {
    const { receiptsRouter } = await import('./receipts');
    const names = Object.keys(receiptsRouter._def.procedures).filter((name) => /provider/i.test(name));
    expect(names, 'the AI provider setup is admin-only, in admin.getSystemHealth').toEqual([]);
  });
});

describe('receipt item names are trimmed', () => {
  test('addItem refuses a name that is only whitespace', async () => {
    const api = await caller();
    await expect(api.addItem({ receiptId: 'r1', name: '   ', unitPrice: 100, totalPrice: 100 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.receiptItem.create).not.toHaveBeenCalled();
  });

  test('updateItem refuses a name that is only whitespace', async () => {
    const api = await caller();
    await expect(api.updateItem({ itemId: 'i1', name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.receiptItem.findUnique).not.toHaveBeenCalled();
  });
});

// #289: the archived check ran in its own statement before the write, so an
// archive that landed in between let the expense through, and the group could
// end up archived with a balance nobody can settle.
describe('a group archived while a receipt was being finished (#289)', () => {
  const rawSql = () => mockDb.$queryRaw.mock.calls.map(([strings]) => (strings as string[]).join('?'));
  const finish = {
    groupId: 'g1',
    receiptId: 'r1',
    title: 'Lunch',
    paidById: 'u1',
    assignments: [{ receiptItemId: 'i1', userIds: ['u1'] }],
  };
  // What the transaction's row locks read: the group, and the receipt (still in the group, scanned)
  const locksRead = (group: object, receipt: object | null = { groupId: 'g1', status: 'COMPLETED' }) =>
    mockDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('FROM "Receipt"') ? (receipt ? [receipt] : []) : [group],
    );

  beforeEach(() => {
    mockDb.groupMember.findUnique.mockResolvedValue({ role: 'MEMBER', userId: 'u1', groupId: 'g1' });
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'u1' }]);
    mockDb.receipt.findUnique.mockResolvedValue({
      id: 'r1',
      status: 'COMPLETED',
      groupId: 'g1',
      uploadedById: 'u1',
      extractedData: { subtotal: 1000, tax: 0, tip: 0, total: 1000, currency: 'USD' },
    });
    mockDb.receiptItem.findMany.mockResolvedValue([{ id: 'i1', totalPrice: 1000 }]);
    // The early check still sees the group active, but by the time the
    // transaction locks its row, it's archived
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'USD' });
    locksRead({ archivedAt: new Date() });
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
  });

  test('assignItemsAndCreateExpense refuses, writing nothing', async () => {
    const api = await caller();
    await expect(api.assignItemsAndCreateExpense(finish)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Cannot create expenses in archived groups',
    });
    expect(mockDb.expense.create).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });

  test('an active group is locked FOR SHARE inside the transaction, before the write', async () => {
    locksRead({ archivedAt: null, currency: 'USD' });
    mockDb.expense.create.mockResolvedValue({ id: 'e1' });
    const api = await caller();
    await api.assignItemsAndCreateExpense(finish);

    expect(rawSql()).toEqual([
      expect.stringMatching(/FROM "Group" WHERE "id" = \? FOR SHARE/),
      expect.stringMatching(/FROM "Receipt" WHERE "id" = \? FOR SHARE/),
    ]);
    const [locked] = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    expect(locked).toBeLessThan(mockDb.expense.create.mock.invocationCallOrder[0]!);
  });

  // Codex on #308: see the expenses test of the same name
  test('assignItemsAndCreateExpense checks its people are members inside the transaction, after the lock', async () => {
    locksRead({ archivedAt: null, currency: 'USD' });
    mockDb.expense.create.mockResolvedValue({ id: 'e1' });
    const api = await caller();
    await api.assignItemsAndCreateExpense(finish);

    const [locked] = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(locked!);
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockDb.expense.create.mock.invocationCallOrder[0]!,
    );
    // Not a placeholder removed from the group (#284)
    expect(mockDb.groupMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', removedAt: null } }),
    );
  });

  // Codex on #319: deleting a receipt from the pending list keeps it off the group while a
  // claim session uses it (#318), so an expense that passed the checks above just before
  // must see that under the receipt's lock, not link a receipt the group can no longer open
  test('a receipt taken off the group meanwhile is refused, writing nothing', async () => {
    locksRead({ archivedAt: null, currency: 'USD' }, { groupId: null });
    const api = await caller();
    await expect(api.assignItemsAndCreateExpense(finish)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Receipt was removed from this group',
    });
    expect(mockDb.expense.create).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });

  test('a receipt deleted meanwhile is refused, writing nothing', async () => {
    locksRead({ archivedAt: null, currency: 'USD' }, null);
    const api = await caller();
    await expect(api.assignItemsAndCreateExpense(finish)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockDb.expense.create).not.toHaveBeenCalled();
  });
});

// #318: the group scan page's Share Link makes a claim session from a group receipt, and
// deleting the receipt from the group's pending list deleted it under the claim page, which
// shows its photo. It now leaves the group, and goes only once no split uses it.
describe('deleting a pending receipt (#318)', () => {
  const rawSql = () => mockDb.$queryRaw.mock.calls.map(([strings]) => (strings as string[]).join('?'));

  beforeEach(() => {
    mockDb.$transaction.mockImplementation((fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
    mockDb.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    mockDb.receipt.findUnique.mockResolvedValue({
      id: 'r1',
      groupId: 'g1',
      uploadedById: 'u1',
      savedById: null,
      imagePath: 'receipts/r1.jpg',
    });
    mockDb.expense.findUnique.mockResolvedValue(null);
    // Off the group, with no expense: what the cleanup finds under the lock
    mockDb.receipt.findMany.mockResolvedValue([{ id: 'r1', imagePath: 'receipts/r1.jpg' }]);
    mockDb.guestSplit.findMany.mockResolvedValue([]);
  });

  test('one a claim session uses leaves the group, and stays for the claim page', async () => {
    mockDb.guestSplit.findMany.mockResolvedValue([{ receiptId: 'r1' }]);
    const api = await caller();
    await api.deletePending({ receiptId: 'r1' });

    expect(mockDb.receipt.update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { groupId: null } });
    expect(mockDb.receipt.delete).not.toHaveBeenCalled();
    expect(mockDb.receipt.deleteMany).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
  });

  test('one nothing else uses is deleted, its file once the transaction has committed', async () => {
    let committed = false;
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => {
      const result = await fn(mockDb);
      committed = true;
      return result;
    });
    unlink.mockImplementation(async () => expect(committed).toBe(true));
    const api = await caller();
    await api.deletePending({ receiptId: 'r1' });

    expect(mockDb.receipt.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['r1'] } } });
    expect(unlink).toHaveBeenCalledTimes(1);
    expect(unlink.mock.calls[0]![0]).toMatch(/receipts\/r1\.jpg$/);
  });

  test('locks the receipt before checking for an expense, so one made meanwhile is seen', async () => {
    const api = await caller();
    await api.deletePending({ receiptId: 'r1' });

    expect(rawSql()[0]).toMatch(/FROM "Receipt" WHERE "id" = \? FOR UPDATE/);
    const [locked] = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    expect(mockDb.expense.findUnique.mock.invocationCallOrder[0]).toBeGreaterThan(locked!);
    expect(mockDb.receipt.update.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockDb.expense.findUnique.mock.invocationCallOrder[0]!,
    );
  });

  test('one an expense was made from is refused and kept', async () => {
    mockDb.expense.findUnique.mockResolvedValue({ id: 'e1' });
    const api = await caller();
    await expect(api.deletePending({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mockDb.receipt.update).not.toHaveBeenCalled();
    expect(mockDb.receipt.delete).not.toHaveBeenCalled();
    expect(mockDb.receipt.deleteMany).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
  });

  test('one deleted by someone else in the meantime is NOT_FOUND', async () => {
    mockDb.$queryRaw.mockResolvedValue([]);
    const api = await caller();
    await expect(api.deletePending({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });

  test('someone who neither uploaded nor saved it is refused', async () => {
    mockDb.receipt.findUnique.mockResolvedValue({ id: 'r1', groupId: 'g1', uploadedById: 'u2', savedById: 'u3' });
    const api = await caller();
    await expect(api.deletePending({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });
});

// Codex on #319: deleting a receipt from the pending list now keeps it (off the group) while a
// claim session uses it, so a save for later that read it just before must not put it back
describe('saving a receipt for later while it is deleted from the pending list (#318)', () => {
  const rawSql = () => mockDb.$queryRaw.mock.calls.map(([strings]) => (strings as string[]).join('?'));
  const inGroup = {
    id: 'r1',
    status: 'COMPLETED',
    groupId: 'g1',
    uploadedById: 'u2',
    group: { members: [{ userId: 'u1' }] },
  };
  const offGroup = { id: 'r1', status: 'COMPLETED', groupId: null, uploadedById: 'u2', group: null };

  beforeEach(() => {
    mockDb.groupMember.findUnique.mockResolvedValue({ role: 'MEMBER', userId: 'u1', groupId: 'g1' });
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
    mockDb.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    mockDb.expense.findUnique.mockResolvedValue(null);
  });

  test('a receipt taken off the group before the save got its lock is refused, and stays off it', async () => {
    // The check before the transaction saw it in the group; under the lock it's gone from it
    mockDb.receipt.findUnique.mockResolvedValueOnce(inGroup).mockResolvedValue(offGroup);
    const api = await caller();
    await expect(api.saveForLater({ groupId: 'g1', receiptId: 'r1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });

  test("the receipt is locked before it's read in the transaction", async () => {
    mockDb.receipt.findUnique.mockResolvedValue(inGroup);
    const api = await caller();
    await api.saveForLater({ groupId: 'g1', receiptId: 'r1' });

    const receiptLock = rawSql().findIndex((sql) => /FROM "Receipt" WHERE "id" = \? FOR NO KEY UPDATE/.test(sql));
    expect(receiptLock).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[receiptLock];
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    const lastRead = mockDb.receipt.findUnique.mock.invocationCallOrder.at(-1)!;
    expect(lastRead).toBeGreaterThan(locked!);
    expect(mockDb.receipt.update.mock.invocationCallOrder[0]).toBeGreaterThan(lastRead);
  });

  // #414: a save checking who is in the group while someone was being removed could put them
  // back on the receipt after the removal took them off. A removal holds the group's row
  // (lockGroupMembers), so the save waits for it and then finds them gone, or the removal waits
  // for the save and takes off whom it saved. The group's row comes before the receipt's, as in
  // Create Expense: a removal holding it updates receipts, so the other order could deadlock.
  test("the group's row is locked before the receipt's, and before who is in the group is read", async () => {
    mockDb.receipt.findUnique.mockResolvedValue(inGroup);
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'u1' }]);
    const api = await caller();
    await api.saveForLater({ groupId: 'g1', receiptId: 'r1', paidById: 'u1' });

    expect(rawSql()[0]).toMatch(/FROM "Group" WHERE "id" = \? FOR SHARE/);
    expect(mockDb.$queryRaw.mock.calls[0]!.slice(1)).toEqual(['g1']);
    expect(rawSql()[1]).toMatch(/FROM "Receipt" WHERE "id" = \? FOR NO KEY UPDATE/);
    const [groupLocked] = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(groupLocked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(groupLocked!);
  });

  // #414: the message showed the person's raw id
  test('a payer no longer in the group is refused without their id in the message', async () => {
    mockDb.receipt.findUnique.mockResolvedValue(inGroup);
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'u1' }]);
    const api = await caller();
    const refusal = api.saveForLater({
      groupId: 'g1',
      receiptId: 'r1',
      paidById: 'carol',
      assignments: [{ receiptItemId: 'i1', userIds: ['u1'] }],
    });
    await expect(refusal).rejects.toMatchObject({ code: 'BAD_REQUEST', messageKey: 'payerNotMember' });
    await expect(refusal).rejects.not.toMatchObject({ message: expect.stringContaining('carol') });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });

  test('an assignee no longer in the group is refused without their id in the message', async () => {
    mockDb.receipt.findUnique.mockResolvedValue(inGroup);
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'u1' }]);
    const api = await caller();
    const refusal = api.saveForLater({
      groupId: 'g1',
      receiptId: 'r1',
      paidById: 'u1',
      assignments: [{ receiptItemId: 'i1', userIds: ['u1', 'carol'] }],
    });
    await expect(refusal).rejects.toMatchObject({ code: 'BAD_REQUEST', messageKey: 'assigneeNotMember' });
    await expect(refusal).rejects.not.toMatchObject({ message: expect.stringContaining('carol') });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });

  // #411: the message showed the item's raw id
  test('an item that is not on the receipt is refused without its id in the message', async () => {
    mockDb.receipt.findUnique.mockResolvedValue(inGroup);
    mockDb.receiptItem.findMany.mockResolvedValue([{ id: 'i1' }]);
    const api = await caller();
    await expect(
      api.saveForLater({
        groupId: 'g1',
        receiptId: 'r1',
        assignments: [
          { receiptItemId: 'i1', userIds: [] },
          { receiptItemId: 'deleted', userIds: [] },
        ],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', messageKey: 'itemNotOnReceipt' });
    expect(mockDb.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });

  test('a placeholder removed from the group is not saved as the payer (#284)', async () => {
    mockDb.receipt.findUnique.mockResolvedValue(inGroup);
    mockDb.groupMember.findMany.mockResolvedValue([]);
    const api = await caller();
    await expect(api.saveForLater({ groupId: 'g1', receiptId: 'r1', paidById: 'hal' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.groupMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', userId: { in: ['hal'] }, removedAt: null } }),
    );
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });
});

// #412: Save for later sent only the payer and the assignments, so a reopened receipt lost the
// tip typed over the scanned one (and the expense made from it charged the scanned tip) and its title
describe("Save for later keeps the receipt page's title and tip (#412)", () => {
  const inGroup = {
    id: 'r1',
    status: 'COMPLETED',
    groupId: 'g1',
    uploadedById: 'u1',
    group: { members: [{ userId: 'u1' }], currency: 'USD' },
  };
  const saved = () => mockDb.receipt.update.mock.calls.at(-1)![0].data;

  beforeEach(() => {
    mockDb.groupMember.findUnique.mockResolvedValue({ role: 'MEMBER', userId: 'u1', groupId: 'g1' });
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
    mockDb.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    mockDb.expense.findUnique.mockResolvedValue(null);
    mockDb.receipt.findUnique.mockResolvedValue(inGroup);
  });

  test('saves the title and the tip typed over the scanned one', async () => {
    const api = await caller();
    await api.saveForLater({ groupId: 'g1', receiptId: 'r1', title: 'Team lunch', tipOverride: 1200 });
    expect(saved()).toMatchObject({ title: 'Team lunch', tipOverride: 1200 });
  });

  test('saves a tip of 0 (none, over a scanned one) and the largest tip a column holds as given', async () => {
    const api = await caller();
    await api.saveForLater({ groupId: 'g1', receiptId: 'r1', tipOverride: 0 });
    expect(saved()).toMatchObject({ tipOverride: 0 });

    await api.saveForLater({ groupId: 'g1', receiptId: 'r1', tipOverride: 2_147_483_647 });
    expect(saved()).toMatchObject({ tipOverride: 2_147_483_647 });
  });

  test('null clears them, and leaving them out keeps what was saved', async () => {
    const api = await caller();
    await api.saveForLater({ groupId: 'g1', receiptId: 'r1', title: null, tipOverride: null });
    expect(saved()).toMatchObject({ title: null, tipOverride: null });

    await api.saveForLater({ groupId: 'g1', receiptId: 'r1' });
    expect(saved()).not.toHaveProperty('title');
    expect(saved()).not.toHaveProperty('tipOverride');
  });

  test('a title is trimmed, and one that is only whitespace is saved as none', async () => {
    const api = await caller();
    await api.saveForLater({ groupId: 'g1', receiptId: 'r1', title: '  Dinner  ' });
    expect(saved()).toMatchObject({ title: 'Dinner' });

    await api.saveForLater({ groupId: 'g1', receiptId: 'r1', title: '   ' });
    expect(saved()).toMatchObject({ title: null });
  });

  test('refuses a tip Create Expense would refuse, or one too large to store', async () => {
    const api = await caller();
    for (const tipOverride of [-1, 12.5, 2_147_483_648]) {
      await expect(api.saveForLater({ groupId: 'g1', receiptId: 'r1', tipOverride })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    await expect(api.saveForLater({ groupId: 'g1', receiptId: 'r1', title: 'x'.repeat(201) })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });

  test('the receipt page gets them back', async () => {
    mockDb.receipt.findUnique.mockResolvedValue({
      ...inGroup,
      title: 'Team lunch',
      tipOverride: 1200,
      extractedData: { subtotal: 1000, tax: 0, tip: 0, total: 1000 },
      items: [],
    });
    const api = await caller();
    const { receipt } = await api.getReceiptItems({ receiptId: 'r1' });
    expect(receipt).toMatchObject({ title: 'Team lunch', tipOverride: 1200 });
    // The scanned tip is kept, so the page can still show it
    expect(receipt.extractedData?.tip).toBe(0);
  });
});

// Codex on #319: processing a receipt for a group also sets its group, so one queued behind a
// delete from the pending list must not put the receipt back in the group
// Codex on #322: a placeholder removed from a group keeps their row (#284), and an admin can
// impersonate a placeholder, so the receipt checks must not take that row as membership
describe('a caller whose membership was removed (#284)', () => {
  test("can open none of the group's receipts", async () => {
    mockDb.receipt.findUnique.mockResolvedValue({ id: 'r1', groupId: 'g1', group: { members: [] } });
    const api = await caller();
    await expect(api.processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.receipt.findUnique.mock.calls[0]![0].include.group).toEqual({
      include: { members: { where: { removedAt: null } } },
    });
  });

  test("can't scan a receipt into the group", async () => {
    mockDb.receipt.findUnique.mockResolvedValue({ id: 'r1', groupId: null, uploadedById: 'u1', group: null });
    mockDb.groupMember.findUnique.mockResolvedValue({
      role: 'MEMBER',
      userId: 'u1',
      groupId: 'g1',
      removedAt: new Date(),
    });
    const api = await caller();
    await expect(api.processReceipt({ receiptId: 'r1', groupId: 'g1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.receipt.updateMany).not.toHaveBeenCalled();
  });
});

describe('processing a receipt while it is deleted from the pending list (#318)', () => {
  const inGroup = {
    id: 'r1',
    status: 'COMPLETED',
    groupId: 'g1',
    uploadedById: 'u2',
    group: { members: [{ userId: 'u1' }] },
  };

  beforeEach(() => {
    mockDb.groupMember.findUnique.mockResolvedValue({ role: 'MEMBER', userId: 'u1', groupId: 'g1' });
    mockDb.receipt.findUnique.mockResolvedValue(inGroup);
  });

  test('claims it only while it is still where the access check found it', async () => {
    mockDb.receipt.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller();
    await expect(api.processReceipt({ receiptId: 'r1', groupId: 'g1' })).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(mockDb.receipt.updateMany.mock.calls[0]![0].where).toMatchObject({ id: 'r1', groupId: 'g1' });
  });

  test('says it was removed from the group when that is why the claim failed', async () => {
    mockDb.receipt.updateMany.mockResolvedValue({ count: 0 });
    mockDb.receipt.findUnique.mockResolvedValueOnce(inGroup).mockResolvedValue({ groupId: null });
    const api = await caller();
    await expect(api.processReceipt({ receiptId: 'r1', groupId: 'g1' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Receipt was removed from this group',
    });
  });

  test('a receipt still in its group but being processed is reported as that', async () => {
    mockDb.receipt.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller();
    await expect(api.processReceipt({ receiptId: 'r1', groupId: 'g1' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Receipt is already being processed',
    });
  });
});

// #364: the receipt page previews each person's total sharing tax and tip over the sum of the
// items, but the save shared them over the subtotal the scan read, the last person taking what
// was left. Once the items stopped adding up to that subtotal (an item added, deleted or
// repriced), the saved split wasn't the one the user confirmed.
describe("a receipt's saved split matches the receipt page's preview (#364)", () => {
  type Item = { id: string; totalPrice: number };
  type Assignment = { receiptItemId: string; userIds: string[] };

  // The group's currency as its row lock reads it
  let lockedCurrency: string;

  function scanned(
    items: Item[],
    extractedData: { subtotal: number; tax: number; tip: number; currency?: string; date?: string },
  ) {
    const stored = { currency: 'USD', ...extractedData, total: extractedData.subtotal + extractedData.tax };
    mockDb.receipt.findUnique.mockResolvedValue({
      id: 'r1',
      status: 'COMPLETED',
      groupId: 'g1',
      uploadedById: 'u1',
      extractedData: stored,
      // Unused now: the mutation read the items here before #364, so a revert runs to its own numbers
      // (and fails the tests whose items don't add up to the scanned subtotal)
      items,
    });
    // The receipt as its lock reads it: unchanged since the read above
    mockDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('FROM "Receipt"')
        ? [{ groupId: 'g1', status: 'COMPLETED', extractedData: stored }]
        : [{ archivedAt: null, currency: lockedCurrency }],
    );
    // The items as they are when the expense is made, read under the receipt's lock
    mockDb.receiptItem.findMany.mockResolvedValue(items);
  }

  type Options = {
    tipOverride?: number;
    expectedShares?: { userId: string; amount: number }[];
    exchangeRate?: number;
    expectedCurrency?: string;
  };
  const finishWith = (assignments: Assignment[], options: Options = {}) => ({
    groupId: 'g1',
    receiptId: 'r1',
    title: 'Dinner',
    paidById: 'alice',
    assignments,
    ...options,
  });

  async function save(assignments: Assignment[], options?: Options) {
    const api = await caller();
    await api.assignItemsAndCreateExpense(finishWith(assignments, options));
    const { data } = mockDb.expense.create.mock.calls[0]![0] as {
      data: {
        amount: number;
        baseCurrencyAmount: number | null;
        shares: { create: { userId: string; amount: number }[] };
      };
    };
    const shares = Object.fromEntries(data.shares.create.map((s) => [s.userId, s.amount]));
    expect(
      Object.values(shares).reduce((a, b) => a + b, 0),
      'the shares add up to the amount',
    ).toBe(data.amount);
    return { amount: data.amount, shares };
  }

  // What the receipt page shows each person before they save
  function preview(items: Item[], assignments: Assignment[], tax: number, tip: number) {
    return Object.fromEntries(
      calculateReceiptSplitTotals({ items, assignments, tax, tip }).map((person) => [person.userId, person.total]),
    );
  }

  async function expectRefused(assignments: Assignment[], error: object, options?: Options) {
    const api = await caller();
    await expect(api.assignItemsAndCreateExpense(finishWith(assignments, options))).rejects.toMatchObject(error);
    expect(mockDb.expense.create).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.createMany).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    mockDb.groupMember.findUnique.mockResolvedValue({ role: 'MEMBER', userId: 'u1', groupId: 'g1' });
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'alice' }, { userId: 'bob' }, { userId: 'carol' }]);
    lockedCurrency = 'USD';
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'USD' });
    mockDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('FROM "Receipt"')
        ? [{ groupId: 'g1', status: 'COMPLETED' }]
        : [{ archivedAt: null, currency: lockedCurrency }],
    );
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
    mockDb.expense.create.mockResolvedValue({ id: 'e1' });
    vi.mocked(getExchangeRate).mockReset();
  });

  // #576: see the expenses test of the same name
  test('refuses when the group currency changed since it was read', async () => {
    const items = [{ id: 'i1', totalPrice: 2000 }];
    scanned(items, { subtotal: 2000, tax: 0, tip: 0 });
    lockedCurrency = 'EUR';
    await expectRefused([{ receiptItemId: 'i1', userIds: ['alice'] }], {
      code: 'CONFLICT',
      message: expect.stringContaining("This group's currency just changed"),
    });
  });

  test('an item the scan missed, added by hand (the steps in the issue)', async () => {
    // Scanned: two $20.00 items, subtotal $40.00, tax $4.00. Then a $10.00 item is added.
    const items = [
      { id: 'i1', totalPrice: 2000 },
      { id: 'i2', totalPrice: 2000 },
      { id: 'i3', totalPrice: 1000 },
    ];
    scanned(items, { subtotal: 4000, tax: 400, tip: 0 });
    const assignments = [
      { receiptItemId: 'i1', userIds: ['alice'] },
      { receiptItemId: 'i2', userIds: ['bob'] },
      { receiptItemId: 'i3', userIds: ['carol'] },
    ];

    expect(preview(items, assignments, 400, 0)).toEqual({ alice: 2160, bob: 2160, carol: 1080 });
    expect(await save(assignments)).toEqual({ amount: 5400, shares: { alice: 2160, bob: 2160, carol: 1080 } });
    // The assignments saved are the ones the split was calculated from
    expect(mockDb.receiptItemAssignment.deleteMany).toHaveBeenCalledWith({
      where: { receiptItemId: { in: ['i1', 'i2', 'i3'] } },
    });
    expect(mockDb.receiptItemAssignment.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          { receiptItemId: 'i1', userId: 'alice' },
          { receiptItemId: 'i2', userId: 'bob' },
          { receiptItemId: 'i3', userId: 'carol' },
        ],
      }),
    );
    expect(mockDb.activityLog.create.mock.calls[0]![0].data.metadata).toMatchObject({ amount: 5400 });
  });

  test('a duplicate line deleted', async () => {
    // Scanned: three $20.00 items (one read twice), subtotal $60.00, tax $6.00
    const items = [
      { id: 'i1', totalPrice: 2000 },
      { id: 'i2', totalPrice: 2000 },
    ];
    scanned(items, { subtotal: 6000, tax: 600, tip: 0 });
    const assignments = [
      { receiptItemId: 'i1', userIds: ['alice'] },
      { receiptItemId: 'i2', userIds: ['bob'] },
    ];

    expect(preview(items, assignments, 600, 0)).toEqual({ alice: 2300, bob: 2300 });
    expect(await save(assignments)).toEqual({ amount: 4600, shares: { alice: 2300, bob: 2300 } });
  });

  test('a misread price corrected', async () => {
    // Scanned: two $20.00 items, subtotal $40.00, tax $4.00, tip $5.00; the second was $30.00
    const items = [
      { id: 'i1', totalPrice: 2000 },
      { id: 'i2', totalPrice: 3000 },
    ];
    scanned(items, { subtotal: 4000, tax: 400, tip: 500 });
    const assignments = [
      { receiptItemId: 'i1', userIds: ['alice'] },
      { receiptItemId: 'i2', userIds: ['bob'] },
    ];

    expect(preview(items, assignments, 400, 500)).toEqual({ alice: 2360, bob: 3540 });
    expect(await save(assignments)).toEqual({ amount: 5900, shares: { alice: 2360, bob: 3540 } });
  });

  test('items shared unevenly, with a tip override', async () => {
    const items = [
      { id: 'i1', totalPrice: 1001 },
      { id: 'i2', totalPrice: 333 },
      { id: 'i3', totalPrice: 2999 },
    ];
    scanned(items, { subtotal: 4000, tax: 347, tip: 0 });
    const assignments = [
      { receiptItemId: 'i1', userIds: ['carol', 'alice', 'bob'] },
      { receiptItemId: 'i2', userIds: ['bob', 'alice'] },
      { receiptItemId: 'i3', userIds: ['alice'] },
    ];

    // By hand: carol 334 + 27 tax + 47 tip; alice 3499 + 280 + 493; bob 500 + 40 + 71. Each tax
    // and tip share is within a cent of exact, the leftover cents going to the largest remainders
    const expected = { carol: 408, alice: 4272, bob: 611 };
    expect(preview(items, assignments, 347, 611)).toEqual(expected);
    expect(await save(assignments, { tipOverride: 611 })).toEqual({
      amount: 1001 + 333 + 2999 + 347 + 611,
      shares: expected,
    });
  });

  test('a tip override of zero replaces the scanned tip', async () => {
    const items = [
      { id: 'i1', totalPrice: 1000 },
      { id: 'i2', totalPrice: 3000 },
    ];
    scanned(items, { subtotal: 4000, tax: 400, tip: 500 });
    const assignments = [
      { receiptItemId: 'i1', userIds: ['alice'] },
      { receiptItemId: 'i2', userIds: ['bob'] },
    ];

    expect(await save(assignments, { tipOverride: 0 })).toEqual({ amount: 4400, shares: { alice: 1100, bob: 3300 } });
  });

  // Three $10.00 items, tax $1.00: 33.33 cents each, a tie, so the leftover cent goes to the first
  // (#331). The server keeps the order it was sent, not the order it reads the items in
  test.each([
    [['i1', 'i2', 'i3'], { alice: 1034, bob: 1033, carol: 1033 }],
    [['i3', 'i1', 'i2'], { carol: 1034, alice: 1033, bob: 1033 }],
  ])(
    "the first person in the page's order takes a tied leftover cent, as in the preview (%j)",
    async (order, expected) => {
      const items = [
        { id: 'i1', totalPrice: 1000 },
        { id: 'i2', totalPrice: 1000 },
        { id: 'i3', totalPrice: 1000 },
      ];
      scanned(items, { subtotal: 3000, tax: 100, tip: 0 });
      const people: Record<string, string> = { i1: 'alice', i2: 'bob', i3: 'carol' };
      const assignments = order.map((id) => ({ receiptItemId: id, userIds: [people[id]!] }));

      expect(preview(items, assignments, 100, 0)).toEqual(expected);
      expect((await save(assignments)).shares).toEqual(expected);
    },
  );

  // #364: the page sends the totals it showed, so a receipt changed on another device after the
  // page loaded it (an item repriced, the tax edited) isn't saved as a split nobody saw
  test('the totals the page showed are saved when they are still the split', async () => {
    scanned(
      [
        { id: 'i1', totalPrice: 2000 },
        { id: 'i2', totalPrice: 3000 },
      ],
      { subtotal: 5000, tax: 500, tip: 0 },
    );
    const assignments = [
      { receiptItemId: 'i1', userIds: ['alice'] },
      { receiptItemId: 'i2', userIds: ['bob'] },
    ];
    const expectedShares = [
      { userId: 'bob', amount: 3300 },
      { userId: 'alice', amount: 2200 },
    ];

    expect((await save(assignments, { expectedShares })).shares).toEqual({ alice: 2200, bob: 3300 });
  });

  test.each([
    [
      'an item repriced',
      [
        { userId: 'alice', amount: 2200 },
        { userId: 'bob', amount: 2200 },
      ],
    ],
    ['someone missing', [{ userId: 'alice', amount: 2200 }]],
    [
      'someone extra',
      [
        { userId: 'alice', amount: 2200 },
        { userId: 'bob', amount: 3300 },
        { userId: 'carol', amount: 0 },
      ],
    ],
    [
      'the two people swapped',
      [
        { userId: 'alice', amount: 3300 },
        { userId: 'bob', amount: 2200 },
      ],
    ],
    [
      'a cent off',
      [
        { userId: 'alice', amount: 2201 },
        { userId: 'bob', amount: 3299 },
      ],
    ],
    [
      'one person twice',
      [
        { userId: 'alice', amount: 2200 },
        { userId: 'alice', amount: 2200 },
      ],
    ],
  ])('totals that differ from the split (%s) are refused, writing nothing', async (_, expectedShares) => {
    scanned(
      [
        { id: 'i1', totalPrice: 2000 },
        { id: 'i2', totalPrice: 3000 },
      ],
      { subtotal: 5000, tax: 500, tip: 0 },
    );
    await expectRefused(
      [
        { receiptItemId: 'i1', userIds: ['alice'] },
        { receiptItemId: 'i2', userIds: ['bob'] },
      ],
      { code: 'CONFLICT', messageKey: 'receiptChangedElsewhere' },
      { expectedShares },
    );
  });

  // The page only sends items it shows, and only once each has someone: an item it doesn't know,
  // or one it left out, was deleted or added on another device since it loaded the receipt
  test.each([
    [
      'an item deleted elsewhere',
      [{ id: 'i1', totalPrice: 2000 }],
      [
        { receiptItemId: 'i1', userIds: ['alice'] },
        { receiptItemId: 'i2', userIds: ['bob'] },
      ],
    ],
    [
      'an item added elsewhere',
      [
        { id: 'i1', totalPrice: 2000 },
        { id: 'i2', totalPrice: 3000 },
        { id: 'i3', totalPrice: 1000 },
      ],
      [
        { receiptItemId: 'i1', userIds: ['alice'] },
        { receiptItemId: 'i2', userIds: ['bob'] },
      ],
    ],
  ])('from the page, %s says the receipt changed, writing nothing', async (_, items, assignments) => {
    scanned(items, { subtotal: 5000, tax: 0, tip: 0 });
    await expectRefused(
      assignments,
      { code: 'CONFLICT', messageKey: 'receiptChangedElsewhere' },
      {
        expectedShares: [
          { userId: 'alice', amount: 2000 },
          { userId: 'bob', amount: 3000 },
        ],
      },
    );
  });

  test("a receipt in another currency converts the total of the shares at the receipt's date", async () => {
    vi.mocked(getExchangeRate).mockResolvedValue(1.1);
    const items = [
      { id: 'i1', totalPrice: 2000 },
      { id: 'i2', totalPrice: 2000 },
      { id: 'i3', totalPrice: 1000 },
    ];
    scanned(items, { subtotal: 4000, tax: 400, tip: 0, currency: 'EUR', date: '2026-10-01' });
    const assignments = [
      { receiptItemId: 'i1', userIds: ['alice'] },
      { receiptItemId: 'i2', userIds: ['bob'] },
      { receiptItemId: 'i3', userIds: ['carol'] },
    ];

    expect(await save(assignments)).toEqual({ amount: 5400, shares: { alice: 2160, bob: 2160, carol: 1080 } });
    expect(getExchangeRate).toHaveBeenCalledWith('EUR', 'USD', '2026-10-01');
    expect(mockDb.expense.create.mock.calls[0]![0].data).toMatchObject({
      currency: 'EUR',
      exchangeRate: 1.1,
      baseCurrencyAmount: 5940,
    });
  });

  // #362: the expense was dated the moment it was saved, while its rate was the receipt date's
  describe("the expense is dated the receipt's day (#362)", () => {
    const now = new Date('2026-11-11T15:30:00Z');
    const assignments = [{ receiptItemId: 'i1', userIds: ['alice'] }];

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test('a receipt in the group currency', async () => {
      scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0, date: '2026-10-15' });
      await save(assignments);
      expect(mockDb.expense.create.mock.calls[0]![0].data.expenseDate).toEqual(new Date('2026-10-15T10:00:00Z'));
      expect(getExchangeRate).not.toHaveBeenCalled();
    });

    test("a receipt in another currency, converted at that day's rate", async () => {
      vi.mocked(getExchangeRate).mockResolvedValue(1.1);
      scanned([{ id: 'i1', totalPrice: 2000 }], {
        subtotal: 2000,
        tax: 0,
        tip: 0,
        currency: 'EUR',
        date: '2026-10-15',
      });
      await save(assignments);
      expect(getExchangeRate).toHaveBeenCalledWith('EUR', 'USD', '2026-10-15');
      expect(mockDb.expense.create.mock.calls[0]![0].data).toMatchObject({
        expenseDate: new Date('2026-10-15T10:00:00Z'),
        exchangeRate: 1.1,
        baseCurrencyAmount: 2200,
      });
    });

    // No date, or one after today (here a misread year)
    test.each([undefined, '2027-10-15'])("a receipt dated %j is dated now, at today's rate", async (date) => {
      vi.mocked(getExchangeRate).mockResolvedValue(1.1);
      scanned([{ id: 'i1', totalPrice: 2000 }], {
        subtotal: 2000,
        tax: 0,
        tip: 0,
        currency: 'EUR',
        ...(date !== undefined ? { date } : {}),
      });
      await save(assignments);
      expect(getExchangeRate).toHaveBeenCalledWith('EUR', 'USD', undefined);
      expect(mockDb.expense.create.mock.calls[0]![0].data.expenseDate).toEqual(now);
    });
  });

  test('a receipt in another currency with no rate available is refused, writing nothing', async () => {
    vi.mocked(getExchangeRate).mockResolvedValue(null);
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0, currency: 'EUR' });
    // The message the expense form gets, which asks for a manual rate, and which the receipt page
    // reads to open its rate field (#361)
    await expectRefused([{ receiptItemId: 'i1', userIds: ['alice'] }], {
      code: 'BAD_REQUEST',
      messageKey: 'exchangeRateUnavailable',
    });
  });

  // #361: a currency Frankfurter doesn't carry never gets a rate, so the receipt couldn't become
  // an expense at all
  test('a rate entered by hand is used in place of looking one up', async () => {
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 200, tip: 0, currency: 'AED' });
    await save([{ receiptItemId: 'i1', userIds: ['alice'] }], { exchangeRate: 0.27 });

    expect(getExchangeRate).not.toHaveBeenCalled();
    expect(mockDb.expense.create.mock.calls[0]![0].data).toMatchObject({
      amount: 2200,
      currency: 'AED',
      exchangeRate: 0.27,
      baseCurrencyAmount: 594,
    });
  });

  test("a rate entered by hand for a receipt in the group's currency is ignored", async () => {
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0 });
    await save([{ receiptItemId: 'i1', userIds: ['alice'] }], { exchangeRate: 2 });
    expect(mockDb.expense.create.mock.calls[0]![0].data).toMatchObject({
      currency: 'USD',
      exchangeRate: 1,
      baseCurrencyAmount: null,
    });
  });

  test.each([0, -1, 1_000_001, Number.POSITIVE_INFINITY])('a rate of %s is refused', async (exchangeRate) => {
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0, currency: 'EUR' });
    await expectRefused([{ receiptItemId: 'i1', userIds: ['alice'] }], { code: 'BAD_REQUEST' }, { exchangeRate });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  // #335: a currency with no decimals is shared and saved in whole units
  describe('in yen', () => {
    const everyone = [{ receiptItemId: 'i1', userIds: ['alice', 'bob', 'carol'] }];

    beforeEach(() => {
      lockedCurrency = 'JPY';
      mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'JPY' });
    });

    test('a ¥1,000 item shared three ways saves ¥334, ¥333 and ¥333', async () => {
      scanned([{ id: 'i1', totalPrice: 100000 }], { subtotal: 100000, tax: 0, tip: 0, currency: 'JPY' });
      expect(await save(everyone)).toEqual({ amount: 100000, shares: { alice: 33400, bob: 33300, carol: 33300 } });
    });

    test('a tip with hundredths is refused, writing nothing', async () => {
      scanned([{ id: 'i1', totalPrice: 100000 }], { subtotal: 100000, tax: 0, tip: 0, currency: 'JPY' });
      await expectRefused(
        everyone,
        { code: 'BAD_REQUEST', message: 'Amounts in JPY must be whole units, with no decimals.' },
        { tipOverride: 15050 },
      );
    });

    test('a receipt in dollars lands on a whole yen', async () => {
      // $10.00 at 150.3271 yen to the dollar is ¥1,503.271
      scanned([{ id: 'i1', totalPrice: 1000 }], { subtotal: 1000, tax: 0, tip: 0, currency: 'USD' });
      await save(everyone, { exchangeRate: 150.3271 });
      expect(mockDb.expense.create.mock.calls[0]![0].data).toMatchObject({ amount: 1000, baseCurrencyAmount: 150300 });
    });
  });

  // #361: the receipt's currency can be changed on another device, and the expense must be in the
  // one the page showed
  test('a receipt whose currency changed since the page loaded it is refused, writing nothing', async () => {
    vi.mocked(getExchangeRate).mockResolvedValue(1.1);
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0, currency: 'GBP' });
    await expectRefused(
      [{ receiptItemId: 'i1', userIds: ['alice'] }],
      { code: 'CONFLICT', messageKey: 'receiptChangedElsewhere' },
      { expectedCurrency: 'EUR' },
    );
    expect(getExchangeRate).not.toHaveBeenCalled();
  });

  test('a receipt whose currency changes before its lock is taken is refused, writing nothing', async () => {
    vi.mocked(getExchangeRate).mockResolvedValue(1.1);
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0, currency: 'EUR' });
    // Changed to GBP after the read the rate was looked up for, before the transaction locked it
    mockDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('FROM "Receipt"')
        ? [{ groupId: 'g1', status: 'COMPLETED', extractedData: { subtotal: 2000, tax: 0, tip: 0, currency: 'GBP' } }]
        : [{ archivedAt: null, currency: lockedCurrency }],
    );
    await expectRefused(
      [{ receiptItemId: 'i1', userIds: ['alice'] }],
      { code: 'CONFLICT', messageKey: 'receiptChangedElsewhere' },
      { expectedCurrency: 'EUR' },
    );
  });

  test("the currency the page showed, when it is the receipt's, saves the expense in it", async () => {
    vi.mocked(getExchangeRate).mockResolvedValue(1.1);
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0, currency: 'eur' });
    await save([{ receiptItemId: 'i1', userIds: ['alice'] }], { expectedCurrency: 'EUR' });
    expect(mockDb.expense.create.mock.calls[0]![0].data).toMatchObject({ currency: 'EUR', exchangeRate: 1.1 });
  });

  // An item added, deleted or repriced on another device just before the expense is made: the
  // split is calculated from the items as the transaction reads them, after the receipt's lock
  test('the items are read inside the transaction, after the receipt is locked', async () => {
    const items = [{ id: 'i1', totalPrice: 2000 }];
    scanned(items, { subtotal: 2000, tax: 0, tip: 0 });
    // The transaction's own client, so a read or lock made outside it is seen
    const txQueryRaw = vi.fn(mockDb.$queryRaw.getMockImplementation());
    const txFindMany = vi.fn().mockResolvedValue(items);
    const tx = { ...mockDb, $queryRaw: txQueryRaw, receiptItem: { ...mockDb.receiptItem, findMany: txFindMany } };
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    await save([{ receiptItemId: 'i1', userIds: ['alice'] }]);

    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
    expect(mockDb.receiptItem.findMany).not.toHaveBeenCalled();
    const receiptLock = txQueryRaw.mock.calls.findIndex(([strings]) =>
      (strings as string[]).join('?').includes('FROM "Receipt" WHERE "id" = ? FOR SHARE'),
    );
    expect(txQueryRaw.mock.calls[receiptLock]!.slice(1)).toEqual(['r1']);
    // It reads the status and currency it checks
    expect((txQueryRaw.mock.calls[receiptLock]![0] as string[]).join('?')).toMatch(
      /"groupId", "status", "extractedData" FROM/,
    );
    const [itemsRead] = txFindMany.mock.invocationCallOrder;
    expect(itemsRead).toBeGreaterThan(txQueryRaw.mock.invocationCallOrder[receiptLock]!);
    expect(itemsRead).toBeLessThan(mockDb.expense.create.mock.invocationCallOrder[0]!);
    expect(txFindMany).toHaveBeenCalledWith({ where: { receiptId: 'r1' }, select: { id: true, totalPrice: true } });
  });

  test('an item added meanwhile that nobody has is refused, writing nothing', async () => {
    scanned(
      [
        { id: 'i1', totalPrice: 2000 },
        { id: 'i2', totalPrice: 2000 },
      ],
      { subtotal: 4000, tax: 400, tip: 0 },
    );
    await expectRefused([{ receiptItemId: 'i1', userIds: ['alice'] }], {
      code: 'PRECONDITION_FAILED',
      messageKey: 'receiptItemsUnassigned',
    });
  });

  test('an item that is not on the receipt (deleted meanwhile, or another receipt’s) is refused, writing nothing', async () => {
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0 });
    await expectRefused(
      [
        { receiptItemId: 'i1', userIds: ['alice'] },
        { receiptItemId: 'foreign', userIds: ['bob'] },
      ],
      { code: 'BAD_REQUEST', messageKey: 'itemNotOnReceipt' },
    );
  });

  test('a receipt being scanned again meanwhile is refused, writing nothing', async () => {
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0 });
    mockDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('FROM "Receipt"')
        ? [{ groupId: 'g1', status: 'PROCESSING' }]
        : [{ archivedAt: null, currency: lockedCurrency }],
    );
    await expectRefused([{ receiptItemId: 'i1', userIds: ['alice'] }], {
      code: 'BAD_REQUEST',
      messageKey: 'receiptNotReady',
    });
  });

  test('a receipt with no items is refused, writing nothing', async () => {
    scanned([], { subtotal: 4000, tax: 400, tip: 0 });
    await expectRefused([], { code: 'PRECONDITION_FAILED', messageKey: 'receiptItemsUnassigned' });
  });

  // The items were read, then one was deleted on another device before its assignments were
  // written: the insert fails on its foreign key, and in Postgres the whole expense rolls back
  // (this mock transaction can't show that)
  test('an item deleted before its assignments are written says the receipt changed', async () => {
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 0, tip: 0 });
    mockDb.receiptItemAssignment.createMany.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );
    const api = await caller();
    await expect(
      api.assignItemsAndCreateExpense(finishWith([{ receiptItemId: 'i1', userIds: ['alice'] }])),
    ).rejects.toMatchObject({ code: 'CONFLICT', messageKey: 'receiptChangedElsewhere' });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('with expectedShares, a receipt with no items says the receipt changed', async () => {
    scanned([], { subtotal: 2000, tax: 0, tip: 0 });
    await expectRefused([], { code: 'CONFLICT', messageKey: 'receiptChangedElsewhere' }, { expectedShares: [] });
  });

  test('an item listed with nobody on it is refused, writing nothing', async () => {
    scanned(
      [
        { id: 'i1', totalPrice: 2000 },
        { id: 'i2', totalPrice: 2000 },
      ],
      { subtotal: 4000, tax: 400, tip: 0 },
    );
    await expectRefused(
      [
        { receiptItemId: 'i1', userIds: ['alice'] },
        { receiptItemId: 'i2', userIds: [] },
      ],
      { code: 'BAD_REQUEST' },
    );
  });

  test.each([
    [
      'an item listed twice',
      [
        { receiptItemId: 'i1', userIds: ['alice'] },
        { receiptItemId: 'i1', userIds: ['bob'] },
      ],
    ],
    ['someone listed twice on an item', [{ receiptItemId: 'i1', userIds: ['alice', 'alice'] }]],
  ])('%s is refused, writing nothing', async (_, assignments) => {
    scanned([{ id: 'i1', totalPrice: 2000 }], { subtotal: 2000, tax: 200, tip: 0 });
    await expectRefused(assignments, { code: 'BAD_REQUEST' });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });
});

// #361: a receipt whose currency the scan couldn't read was saved as USD, so a euro receipt in a
// EUR group was converted from USD. It's in its group's currency now, and every read of it shows one.
describe("a receipt's currency when the scan can't tell (#361)", () => {
  const inGroup = (currency: string) => ({
    id: 'r1',
    status: 'COMPLETED',
    groupId: 'g1',
    uploadedById: 'u1',
    imagePath: 'r1.jpg',
    mimeType: 'image/jpeg',
    group: { currency, members: [{ userId: 'u1' }] },
  });

  beforeEach(() => {
    mockDb.groupMember.findUnique.mockResolvedValue({ role: 'MEMBER', userId: 'u1', groupId: 'g1' });
    mockDb.receipt.updateMany.mockResolvedValue({ count: 1 });
    vi.mocked(processReceiptImage).mockResolvedValue({ status: 'COMPLETED' } as never);
  });

  test("a scan into a group falls back to that group's currency", async () => {
    mockDb.receipt.findUnique.mockResolvedValue({ ...inGroup('USD'), groupId: null, group: null });
    mockDb.group.findUnique.mockResolvedValue({ currency: 'EUR' });
    const api = await caller();
    await api.processReceipt({ receiptId: 'r1', groupId: 'g1' });

    expect(mockDb.group.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'g1' } }));
    expect(processReceiptImage).toHaveBeenCalledWith(expect.objectContaining({ fallbackCurrency: 'EUR' }));
  });

  // Once the receipt is claimed, only the scan's own try marks it FAILED; a lookup failing in between
  // would leave it PROCESSING, refusing every retry, for 15 minutes
  test("the group's currency is looked up before the receipt is claimed for the scan", async () => {
    mockDb.receipt.findUnique.mockResolvedValue({ ...inGroup('USD'), groupId: null, group: null });
    mockDb.group.findUnique.mockRejectedValue(new Error('connection lost'));
    const api = await caller();
    await expect(api.processReceipt({ receiptId: 'r1', groupId: 'g1' })).rejects.toThrow();

    expect(mockDb.receipt.updateMany).not.toHaveBeenCalled();
    expect(processReceiptImage).not.toHaveBeenCalled();
  });

  test("a rescan of a receipt in a group falls back to its group's currency", async () => {
    mockDb.receipt.findUnique.mockResolvedValue(inGroup('EUR'));
    mockDb.group.findUnique.mockResolvedValue({ currency: 'EUR' });
    const api = await caller();
    await api.processReceipt({ receiptId: 'r1' });
    expect(processReceiptImage).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackCurrency: 'EUR' }));

    await api.retryProcessing({ receiptId: 'r1' });
    expect(processReceiptImage).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackCurrency: 'EUR' }));
  });

  test('a scan outside any group falls back to USD', async () => {
    mockDb.receipt.findUnique.mockResolvedValue({ ...inGroup('USD'), groupId: null, group: null });
    const api = await caller();
    await api.processReceipt({ receiptId: 'r1' });
    expect(processReceiptImage).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackCurrency: 'USD' }));

    await api.retryProcessing({ receiptId: 'r1' });
    expect(processReceiptImage).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackCurrency: 'USD' }));
  });

  test("the receipt page gets the receipt's own currency, or its group's when it has none", async () => {
    const api = await caller();
    mockDb.receipt.findUnique.mockResolvedValue({ ...inGroup('EUR'), extractedData: { total: 100 }, items: [] });
    expect((await api.getReceiptItems({ receiptId: 'r1' })).receipt.extractedData?.currency).toBe('EUR');

    mockDb.receipt.findUnique.mockResolvedValue({
      ...inGroup('EUR'),
      extractedData: { total: 100, currency: 'GBP' },
      items: [],
    });
    expect((await api.getReceiptItems({ receiptId: 'r1' })).receipt.extractedData?.currency).toBe('GBP');
  });

  test("the group's saved receipts each show their own currency, or the group's when they have none", async () => {
    mockDb.group.findUnique.mockResolvedValue({ currency: 'EUR' });
    mockDb.receipt.findMany.mockResolvedValue([
      { id: 'r1', createdAt: new Date(), extractedData: { total: 100, currency: 'GBP' } },
      { id: 'r2', createdAt: new Date(), extractedData: { total: 200 } },
      { id: 'r3', createdAt: new Date(), extractedData: null },
    ]);
    const api = await caller();
    const pending = await api.listPending({ groupId: 'g1' });
    expect(pending.map((r) => r.extractedData?.currency ?? null)).toEqual(['GBP', 'EUR', null]);
  });

  test("an expense from a receipt with no currency is in the group's, with no rate to look up", async () => {
    const extractedData = { subtotal: 1000, tax: 0, tip: 0, total: 1000 };
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'u1' }]);
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'EUR' });
    mockDb.receipt.findUnique.mockResolvedValue({ ...inGroup('EUR'), extractedData });
    mockDb.receiptItem.findMany.mockResolvedValue([{ id: 'i1', totalPrice: 1000 }]);
    mockDb.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('FROM "Receipt"')
        ? [{ groupId: 'g1', status: 'COMPLETED', extractedData }]
        : [{ archivedAt: null, currency: 'EUR' }],
    );
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
    mockDb.expense.create.mockResolvedValue({ id: 'e1' });
    vi.mocked(getExchangeRate).mockReset();

    const api = await caller();
    await api.assignItemsAndCreateExpense({
      groupId: 'g1',
      receiptId: 'r1',
      title: 'Lunch',
      paidById: 'u1',
      assignments: [{ receiptItemId: 'i1', userIds: ['u1'] }],
    });
    expect(getExchangeRate).not.toHaveBeenCalled();
    expect(mockDb.expense.create.mock.calls[0]![0].data).toMatchObject({
      currency: 'EUR',
      exchangeRate: 1,
      baseCurrencyAmount: null,
    });
  });
});

// #361: the only way to correct a receipt's currency was Rescan with corrections, which reran the
// whole scan, depended on the model obeying, and replaced every item
describe("changing a receipt's currency (#361)", () => {
  const rawSql = () => mockDb.$queryRaw.mock.calls.map(([strings]) => (strings as string[]).join('?'));
  const stored = { merchantName: 'Cafe', subtotal: 1000, tax: 80, tip: 0, total: 1080, currency: 'USD' };
  const receipt = (fields: object = {}) => ({
    id: 'r1',
    status: 'COMPLETED',
    groupId: 'g1',
    uploadedById: 'u2',
    extractedData: stored,
    group: { currency: 'USD', members: [{ userId: 'u1' }] },
    ...fields,
  });

  beforeEach(() => {
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
    mockDb.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    mockDb.receipt.findUnique.mockResolvedValue(receipt());
    mockDb.expense.findUnique.mockResolvedValue(null);
  });

  test('saves the code on the receipt, keeping what the scan read, under its row lock', async () => {
    const api = await caller();
    expect(await api.setCurrency({ receiptId: 'r1', currency: 'eur' })).toEqual({ currency: 'EUR' });

    expect(rawSql()).toEqual(['SELECT 1 FROM "Receipt" WHERE "id" = ? FOR NO KEY UPDATE']);
    expect(mockDb.receipt.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { extractedData: { ...stored, currency: 'EUR' } },
    });
    // The receipt it changes is the one read after the lock
    expect(mockDb.receipt.update.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockDb.$queryRaw.mock.invocationCallOrder[0]!,
    );
    expect(mockDb.receipt.findUnique.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      mockDb.$queryRaw.mock.invocationCallOrder[0]!,
    );
  });

  test.each(['', 'EURO', '$', 'U$D'])('refuses %j, which is not a currency code', async (currency) => {
    const api = await caller();
    await expect(api.setCurrency({ receiptId: 'r1', currency })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });

  test('refuses someone outside the group', async () => {
    mockDb.receipt.findUnique.mockResolvedValue(receipt({ group: { currency: 'USD', members: [{ userId: 'u9' }] } }));
    const api = await caller();
    await expect(api.setCurrency({ receiptId: 'r1', currency: 'EUR' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });

  test('refuses a receipt being scanned, whose scan would replace it', async () => {
    mockDb.receipt.findUnique.mockResolvedValue(receipt({ status: 'PROCESSING' }));
    const api = await caller();
    await expect(api.setCurrency({ receiptId: 'r1', currency: 'EUR' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      messageKey: 'receiptNotProcessed',
    });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });

  test('refuses a receipt that already has its expense, which keeps the currency it was saved in', async () => {
    mockDb.expense.findUnique.mockResolvedValue({ id: 'e1' });
    const api = await caller();
    await expect(api.setCurrency({ receiptId: 'r1', currency: 'EUR' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      messageKey: 'receiptAlreadyHasExpense',
    });
    expect(mockDb.receipt.update).not.toHaveBeenCalled();
  });
});

// #434: the group scan path had no limit, so any account could run AI scans on the operator's key
// without end, and signing up got around the guest scan cap
describe('AI scan limits for signed-in users (#434)', () => {
  const HOUR = 60 * 60 * 1000;
  const ownReceipt = {
    id: 'r1',
    status: 'FAILED',
    groupId: null,
    uploadedById: 'u1',
    imagePath: 'r1.jpg',
    mimeType: 'image/jpeg',
    group: null,
  };
  // The limits are counted in memory for the whole file; each test starts a day later, so the
  // windows earlier tests opened are over
  let clock = Date.now();

  beforeEach(() => {
    clock += 25 * HOUR;
    vi.spyOn(Date, 'now').mockReturnValue(clock);
    vi.stubEnv('USER_AI_LIMIT', '2');
    mockDb.receipt.findUnique.mockResolvedValue(ownReceipt);
    mockDb.receipt.updateMany.mockResolvedValue({ count: 1 });
    vi.mocked(processReceiptImage).mockResolvedValue({ status: 'COMPLETED' } as never);
  });

  afterEach(() => {
    vi.mocked(Date.now).mockRestore();
    vi.unstubAllEnvs();
  });

  test('processReceipt allows USER_AI_LIMIT scans an hour, then refuses without claiming or scanning', async () => {
    const api = await caller();
    await api.processReceipt({ receiptId: 'r1' });
    await api.processReceipt({ receiptId: 'r1' });
    await expect(api.processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      messageKey: 'processingRateLimited',
    });

    expect(mockDb.receipt.updateMany).toHaveBeenCalledTimes(2);
    expect(processReceiptImage).toHaveBeenCalledTimes(2);
  });

  test('retryProcessing spends the same budget', async () => {
    const api = await caller();
    await api.processReceipt({ receiptId: 'r1' });
    await api.retryProcessing({ receiptId: 'r1' });
    await expect(api.retryProcessing({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await expect(api.processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(processReceiptImage).toHaveBeenCalledTimes(2);
  });

  test('another account has its own budget', async () => {
    await (await caller()).processReceipt({ receiptId: 'r1' });
    await (await caller()).processReceipt({ receiptId: 'r1' });
    await expect((await caller()).processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });

    mockDb.receipt.findUnique.mockResolvedValue({ ...ownReceipt, uploadedById: 'u2' });
    await expect((await caller('u2')).processReceipt({ receiptId: 'r1' })).resolves.toBeDefined();
  });

  test('a receipt already being scanned gives the attempt back', async () => {
    mockDb.receipt.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 });
    const api = await caller();
    await expect(api.processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(api.retryProcessing({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'CONFLICT' });

    await api.processReceipt({ receiptId: 'r1' });
    await api.retryProcessing({ receiptId: 'r1' });
    expect(processReceiptImage).toHaveBeenCalledTimes(2);
  });

  test('a scan the caller may not run spends nothing', async () => {
    mockDb.receipt.findUnique.mockResolvedValue({ ...ownReceipt, uploadedById: 'u2' });
    const api = await caller();
    for (let i = 0; i < 3; i++) {
      await expect(api.processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(api.retryProcessing({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    mockDb.receipt.findUnique.mockResolvedValue(ownReceipt);
    await api.processReceipt({ receiptId: 'r1' });
    await api.retryProcessing({ receiptId: 'r1' });
  });

  test('a scan whose provider failed still counts: the provider was asked', async () => {
    vi.mocked(processReceiptImage).mockRejectedValue(new Error('provider down'));
    const api = await caller();
    await expect(api.processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    await expect(api.retryProcessing({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    await expect(api.processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  test('every account spends the global AI scan cap', async () => {
    vi.stubEnv('AI_GLOBAL_LIMIT', '2');
    await (await caller()).processReceipt({ receiptId: 'r1' });
    mockDb.receipt.findUnique.mockResolvedValue({ ...ownReceipt, uploadedById: 'u2' });
    await (await caller('u2')).processReceipt({ receiptId: 'r1' });

    mockDb.receipt.findUnique.mockResolvedValue({ ...ownReceipt, uploadedById: 'u3' });
    await expect((await caller('u3')).processReceipt({ receiptId: 'r1' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      messageKey: 'processingRateLimited',
    });
    expect(processReceiptImage).toHaveBeenCalledTimes(2);
  });
});
