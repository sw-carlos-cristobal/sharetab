import { describe, test, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { AppError } from '@/server/lib/app-error';

const { caller, authenticate, apiEnabled, idempotencyKeys } = vi.hoisted(() => ({
  caller: {
    groups: { list: vi.fn(), get: vi.fn() },
    balances: { getGroupBalances: vi.fn(), getSimplifiedDebts: vi.fn() },
    expenses: { list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    settlements: { list: vi.fn(), create: vi.fn() },
  },
  authenticate: vi.fn(),
  apiEnabled: vi.fn(),
  idempotencyKeys: {
    deleteMany: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('@/server/db', () => ({ db: { apiIdempotencyKey: idempotencyKeys } }));
vi.mock('@/server/trpc/router', () => ({ appRouter: { createCaller: () => caller } }));
vi.mock('@/server/trpc/init', () => ({ createApiContext: vi.fn() }));
vi.mock('@/server/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/server/lib/api-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/lib/api-tokens')>()),
  authenticateApiToken: authenticate,
  isApiEnabled: apiEnabled,
}));

import { handleApiRequest } from './v1';

const TOKEN = 'st_' + 'a'.repeat(43);
let ip = 0;

function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  ip += 1;
  return handleApiRequest(
    new Request(`http://localhost/api/v1/${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'x-real-ip': `10.0.0.${ip}`, ...headers },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    }),
    path.split('?')[0]!.split('/'),
  );
}

const principal = (scope: 'READ' | 'WRITE', tokenId = `t-${Math.random()}`) => ({
  tokenId,
  scope,
  user: { id: 'me', name: 'Me', email: 'me@example.com', locale: 'en' },
});

const group = {
  id: 'g1',
  name: 'Flat',
  description: null,
  emoji: '🏠',
  currency: 'EUR',
  simplifyDebts: true,
  archivedAt: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-02'),
  members: [
    {
      role: 'OWNER',
      user: { id: 'me', name: 'Me', email: 'me@example.com', isPlaceholder: false, placeholderName: null },
    },
    {
      role: 'MEMBER',
      user: { id: 'bob', name: 'Bob', email: 'bob@example.com', isPlaceholder: false, placeholderName: null },
    },
    {
      role: 'MEMBER',
      user: { id: 'cy', name: null, email: 'p@placeholder.local', isPlaceholder: true, placeholderName: 'Cy' },
    },
  ],
  removedMembers: [],
};

const storedExpense = (overrides: Record<string, unknown> = {}) => ({
  id: 'e1',
  groupId: 'g1',
  title: 'Groceries',
  description: null,
  amount: 1000,
  currency: 'EUR',
  exchangeRate: 1,
  baseCurrencyAmount: null,
  category: null,
  expenseDate: new Date('2026-12-30T12:00:00Z'),
  splitMode: 'EQUAL',
  paidById: 'me',
  addedById: 'me',
  shares: [
    { userId: 'me', amount: 500, shares: 1, percentage: null },
    { userId: 'bob', amount: 500, shares: 1, percentage: null },
  ],
  deletedAt: null,
  createdAt: new Date('2026-12-30'),
  updatedAt: new Date('2026-12-30'),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  apiEnabled.mockResolvedValue(true);
  authenticate.mockResolvedValue(principal('WRITE'));
  caller.groups.get.mockResolvedValue(group);
  caller.expenses.create.mockImplementation((input) => Promise.resolve(storedExpense({ ...input, shares: [] })));
  idempotencyKeys.create.mockResolvedValue({ id: 'k1' });
  idempotencyKeys.delete.mockResolvedValue({});
});

describe('authentication', () => {
  test('a request without a valid token is refused with 401', async () => {
    authenticate.mockResolvedValue(null);
    const res = await request('GET', 'groups');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect((await res.json()).error).toMatchObject({ code: 'UNAUTHORIZED', key: 'apiTokenInvalid' });
  });

  test('a header that cannot hold a token is refused without a lookup', async () => {
    const res = await request('GET', 'groups', undefined, { authorization: 'Bearer nope' });
    expect(res.status).toBe(401);
    expect(authenticate).not.toHaveBeenCalled();
  });

  test('every request is refused while the API is off', async () => {
    apiEnabled.mockResolvedValue(false);
    const res = await request('GET', 'groups');
    expect(res.status).toBe(403);
    expect((await res.json()).error.key).toBe('apiDisabled');
    expect(authenticate).not.toHaveBeenCalled();
  });

  test('an IP that keeps sending bad tokens is slowed down', async () => {
    authenticate.mockResolvedValue(null);
    const send = () =>
      handleApiRequest(
        new Request('http://localhost/api/v1/groups', {
          headers: { authorization: `Bearer ${TOKEN}`, 'x-real-ip': '192.0.2.1' },
        }),
        ['groups'],
      );
    for (let i = 0; i < 30; i++) expect((await send()).status).toBe(401);
    const limited = await send();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('a token is limited to its requests per minute', async () => {
    vi.stubEnv('API_RATE_LIMIT_MAX', '2');
    authenticate.mockResolvedValue(principal('READ', 'limited'));
    caller.groups.list.mockResolvedValue([]);
    expect((await request('GET', 'groups')).status).toBe(200);
    expect((await request('GET', 'groups')).status).toBe(200);
    expect((await request('GET', 'groups')).status).toBe(429);
    vi.unstubAllEnvs();
  });
});

describe('routing and scopes', () => {
  test('an unknown route is 404 and a known one with the wrong method 405', async () => {
    expect((await request('GET', 'nope')).status).toBe(404);
    expect((await request('PUT', 'groups')).status).toBe(405);
  });

  test('a read-only token can read but not write', async () => {
    authenticate.mockResolvedValue(principal('READ'));
    caller.balances.getGroupBalances.mockResolvedValue({ balances: [] });
    caller.balances.getSimplifiedDebts.mockResolvedValue({ debts: [] });
    expect((await request('GET', 'groups/g1/balances')).status).toBe(200);

    const res = await request('POST', 'groups/g1/expenses', { title: 'x', amount: 100 });
    expect(res.status).toBe(403);
    expect((await res.json()).error.key).toBe('apiTokenReadOnly');
    expect((await request('DELETE', 'groups/g1/expenses/e1')).status).toBe(403);
    expect(caller.expenses.create).not.toHaveBeenCalled();
    expect(caller.expenses.delete).not.toHaveBeenCalled();
  });
});

describe('reads', () => {
  test('GET /me names the token owner and scope', async () => {
    authenticate.mockResolvedValue(principal('READ', 'tok'));
    const res = await request('GET', 'me');
    expect(await res.json()).toEqual({
      id: 'me',
      name: 'Me',
      email: 'me@example.com',
      token: { id: 'tok', scope: 'READ' },
    });
  });

  test('GET /groups/:id hides placeholder emails', async () => {
    const body = await (await request('GET', 'groups/g1')).json();
    expect(body.members).toEqual([
      { id: 'me', name: 'Me', email: 'me@example.com', role: 'OWNER', isPlaceholder: false },
      { id: 'bob', name: 'Bob', email: 'bob@example.com', role: 'MEMBER', isPlaceholder: false },
      { id: 'cy', name: 'Cy', email: null, role: 'MEMBER', isPlaceholder: true },
    ]);
  });

  test('GET balances returns balances and the simplified debts', async () => {
    caller.balances.getGroupBalances.mockResolvedValue({
      balances: [{ userId: 'bob', paid: 0, owes: 500, net: -500 }],
    });
    caller.balances.getSimplifiedDebts.mockResolvedValue({ debts: [{ from: 'bob', to: 'me', amount: 500 }] });
    const body = await (await request('GET', 'groups/g1/balances')).json();
    expect(body).toEqual({
      currency: 'EUR',
      balances: [{ userId: 'bob', paid: 0, owes: 500, net: -500 }],
      debts: [{ fromId: 'bob', toId: 'me', amount: 500 }],
    });
  });

  test('GET expenses passes paging on and returns a stable shape', async () => {
    caller.expenses.list.mockResolvedValue({ expenses: [storedExpense()], nextCursor: 'next' });
    const res = await request('GET', 'groups/g1/expenses?limit=10&search=gro');
    const body = await res.json();
    expect(caller.expenses.list).toHaveBeenCalledWith({ groupId: 'g1', limit: 10, search: 'gro' });
    expect(body.nextCursor).toBe('next');
    expect(body.expenses[0]).toMatchObject({
      id: 'e1',
      date: '2026-12-30T12:00:00.000Z',
      shares: [
        { userId: 'me', amount: 500, units: 1, percentage: null },
        { userId: 'bob', amount: 500, units: 1, percentage: null },
      ],
    });
  });

  test('an error from a procedure keeps its status and translated message', async () => {
    caller.groups.get.mockRejectedValue(new AppError('FORBIDDEN', 'notGroupMember'));
    const res = await request('GET', 'groups/g1', undefined, { 'x-locale': 'de' });
    expect(res.status).toBe(403);
    const { error } = await res.json();
    expect(error.key).toBe('notGroupMember');
    expect(error.message).not.toBe(new AppError('FORBIDDEN', 'notGroupMember').message);
  });
});

describe('creating an expense', () => {
  test('defaults to an equal split among the whole group, paid by the token owner, in the group currency', async () => {
    const res = await request('POST', 'groups/g1/expenses', { title: 'Pizza', amount: 1000, date: '2026-12-24' });
    expect(res.status).toBe(201);
    expect(caller.expenses.create).toHaveBeenCalledWith({
      groupId: 'g1',
      title: 'Pizza',
      amount: 1000,
      currency: 'EUR',
      paidById: 'me',
      splitMode: 'EQUAL',
      expenseDate: '2026-12-24T12:00:00.000Z',
      shares: [
        { userId: 'me', amount: 334 },
        { userId: 'bob', amount: 333 },
        { userId: 'cy', amount: 333 },
      ],
    });
  });

  test('splits equally among chosen people, or takes exact shares', async () => {
    await request('POST', 'groups/g1/expenses', {
      title: 'A',
      amount: 1000,
      split: { mode: 'equal', userIds: ['me', 'bob'] },
    });
    expect(caller.expenses.create.mock.calls[0]![0].shares).toEqual([
      { userId: 'me', amount: 500 },
      { userId: 'bob', amount: 500 },
    ]);

    const exact = [
      { userId: 'me', amount: 700 },
      { userId: 'bob', amount: 300 },
    ];
    await request('POST', 'groups/g1/expenses', { title: 'B', amount: 1000, split: { mode: 'exact', shares: exact } });
    expect(caller.expenses.create.mock.calls[1]![0]).toMatchObject({ splitMode: 'EXACT', shares: exact });
  });

  test('an equal split in a currency without decimals is in whole units', async () => {
    await request('POST', 'groups/g1/expenses', {
      title: 'Sushi',
      amount: 100000,
      currency: 'jpy',
      split: { mode: 'equal', userIds: ['me', 'bob', 'cy'] },
    });
    const input = caller.expenses.create.mock.calls[0]![0];
    expect(input.currency).toBe('JPY');
    expect(input.shares.every((s: { amount: number }) => s.amount % 100 === 0)).toBe(true);
    expect(input.shares.reduce((sum: number, s: { amount: number }) => sum + s.amount, 0)).toBe(100000);
  });

  test('a body that is not valid JSON or has unknown fields is refused with 400', async () => {
    const bad = await request('POST', 'groups/g1/expenses', '{nope');
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.key).toBe('apiInvalidJson');

    const extra = await request('POST', 'groups/g1/expenses', { title: 'x', amount: 100, amont: 5 });
    expect(extra.status).toBe(400);
    expect((await extra.json()).error.key).toBe('apiInvalidRequest');

    const fraction = await request('POST', 'groups/g1/expenses', { title: 'x', amount: 10.5 });
    expect(fraction.status).toBe(400);
    expect(caller.expenses.create).not.toHaveBeenCalled();
  });
});

describe('Idempotency-Key', () => {
  const body = { title: 'Pizza', amount: 1000 };

  test('stores the answer of the first request', async () => {
    const res = await request('POST', 'groups/g1/expenses', body, { 'idempotency-key': 'abc' });
    expect(res.status).toBe(201);
    expect(idempotencyKeys.create).toHaveBeenCalledWith({
      data: { tokenId: expect.any(String), key: 'abc', requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      select: { id: true },
    });
    expect(idempotencyKeys.update).toHaveBeenCalledWith({
      where: { id: 'k1' },
      data: { status: 201, response: expect.objectContaining({ id: 'e1', title: 'Pizza' }) },
    });
  });

  test('a retry gets the first answer without creating again', async () => {
    const duplicate = new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
    idempotencyKeys.create.mockRejectedValue(duplicate);
    let requestHash = '';
    idempotencyKeys.findUnique.mockImplementation(() =>
      Promise.resolve({ requestHash, status: 201, response: { id: 'e1' } }),
    );
    // The hash of the same request, as the first one stored it
    const { createHash } = await import('crypto');
    requestHash = createHash('sha256')
      .update(`POST groups/g1/expenses\n${JSON.stringify(body)}`)
      .digest('hex');

    const res = await request('POST', 'groups/g1/expenses', body, { 'idempotency-key': 'abc' });
    expect(res.status).toBe(201);
    expect(res.headers.get('idempotent-replayed')).toBe('true');
    expect(await res.json()).toEqual({ id: 'e1' });
    expect(caller.expenses.create).not.toHaveBeenCalled();
  });

  test('the same key with another request is refused, and one still running is a conflict', async () => {
    const duplicate = new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
    idempotencyKeys.create.mockRejectedValue(duplicate);

    idempotencyKeys.findUnique.mockResolvedValue({ requestHash: 'other', status: 201, response: {} });
    const reused = await request('POST', 'groups/g1/expenses', body, { 'idempotency-key': 'abc' });
    expect(reused.status).toBe(422);
    expect((await reused.json()).error.key).toBe('idempotencyKeyReused');

    const { createHash } = await import('crypto');
    const requestHash = createHash('sha256')
      .update(`POST groups/g1/expenses\n${JSON.stringify(body)}`)
      .digest('hex');
    idempotencyKeys.findUnique.mockResolvedValue({ requestHash, status: null, response: null });
    const running = await request('POST', 'groups/g1/expenses', body, { 'idempotency-key': 'abc' });
    expect(running.status).toBe(409);
    expect(caller.expenses.create).not.toHaveBeenCalled();
  });

  test('a failed create frees its key for a retry', async () => {
    caller.expenses.create.mockRejectedValue(new AppError('BAD_REQUEST', 'paidByNotMember'));
    const res = await request('POST', 'groups/g1/expenses', body, { 'idempotency-key': 'abc' });
    expect(res.status).toBe(400);
    expect(idempotencyKeys.delete).toHaveBeenCalledWith({ where: { id: 'k1' } });
    expect(idempotencyKeys.update).not.toHaveBeenCalled();
  });
});

describe('editing and deleting', () => {
  test('a new amount alone keeps the expense’s people, split equally', async () => {
    caller.expenses.get.mockResolvedValue(storedExpense());
    caller.expenses.update.mockResolvedValue(storedExpense({ amount: 1500 }));
    const res = await request('PATCH', 'groups/g1/expenses/e1', { amount: 1500 });
    expect(res.status).toBe(200);
    expect(caller.expenses.update).toHaveBeenCalledWith({
      groupId: 'g1',
      expenseId: 'e1',
      amount: 1500,
      splitMode: 'EQUAL',
      shares: [
        { userId: 'me', amount: 750 },
        { userId: 'bob', amount: 750 },
      ],
    });
  });

  test('a new amount on an expense not split equally needs a split', async () => {
    caller.expenses.get.mockResolvedValue(storedExpense({ splitMode: 'EXACT' }));
    const res = await request('PATCH', 'groups/g1/expenses/e1', { amount: 1500 });
    expect(res.status).toBe(400);
    expect(caller.expenses.update).not.toHaveBeenCalled();
  });

  test('a title change sends only the title', async () => {
    caller.expenses.update.mockResolvedValue(storedExpense({ title: 'Food' }));
    await request('PATCH', 'groups/g1/expenses/e1', { title: 'Food' });
    expect(caller.expenses.update).toHaveBeenCalledWith({ groupId: 'g1', expenseId: 'e1', title: 'Food' });
    expect(caller.expenses.get).not.toHaveBeenCalled();
  });

  test('DELETE answers 204', async () => {
    caller.expenses.delete.mockResolvedValue({ success: true });
    const res = await request('DELETE', 'groups/g1/expenses/e1');
    expect(res.status).toBe(204);
    expect(caller.expenses.delete).toHaveBeenCalledWith({ groupId: 'g1', expenseId: 'e1' });
  });
});

describe('payments', () => {
  test('records a payment in the group currency by default', async () => {
    caller.settlements.create.mockResolvedValue({
      id: 's1',
      groupId: 'g1',
      fromId: 'me',
      toId: 'bob',
      amount: 500,
      currency: 'EUR',
      exchangeRate: 1,
      baseCurrencyAmount: null,
      note: null,
      settledAt: new Date('2026-12-30T10:00:00Z'),
    });
    const res = await request('POST', 'groups/g1/payments', { toId: 'bob', amount: 500 });
    expect(res.status).toBe(201);
    expect(caller.settlements.create).toHaveBeenCalledWith({
      groupId: 'g1',
      toId: 'bob',
      amount: 500,
      currency: 'EUR',
    });
    expect(await res.json()).toMatchObject({ id: 's1', fromId: 'me', toId: 'bob', date: '2026-12-30T10:00:00.000Z' });
  });
});
