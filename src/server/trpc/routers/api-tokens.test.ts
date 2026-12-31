import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('next/headers', () => ({
  cookies: vi.fn().mockResolvedValue({ get: vi.fn().mockReturnValue(null) }),
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));

const mockDb = {
  user: { findUnique: vi.fn() },
  systemSetting: { findUnique: vi.fn() },
  apiToken: { findMany: vi.fn(), count: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
};
vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

async function caller(impersonating: unknown = null) {
  const { apiTokensRouter } = await import('./api-tokens');
  const ctx = { session: { user: { id: 'me' } }, db: mockDb, headers: new Headers(), impersonating };
  return apiTokensRouter.createCaller(ctx as unknown as Parameters<typeof apiTokensRouter.createCaller>[0]);
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('DISABLE_API', '');
  const { _resetApiSettingCache } = await import('@/server/lib/api-tokens');
  _resetApiSettingCache();
  mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  mockDb.systemSetting.findUnique.mockResolvedValue(null);
  mockDb.apiToken.count.mockResolvedValue(0);
  mockDb.apiToken.create.mockImplementation(({ data }) =>
    Promise.resolve({ id: 't1', name: data.name, prefix: data.prefix, scope: data.scope, expiresAt: data.expiresAt }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('apiTokens.create', () => {
  test('returns the token once and stores only its hash', async () => {
    const api = await caller();
    const created = await api.create({ name: ' Home Assistant ', scope: 'WRITE', expiresInDays: 30 });

    expect(created.token).toMatch(/^st_/);
    const data = mockDb.apiToken.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ userId: 'me', name: 'Home Assistant', scope: 'WRITE' });
    expect(data.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(data)).not.toContain(created.token);
    expect(data.prefix).toBe(created.token.slice(0, 11));
    const days = (data.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
  });

  test('a token without expiry has none', async () => {
    const api = await caller();
    await api.create({ name: 'Script', scope: 'READ', expiresInDays: null });
    expect(mockDb.apiToken.create.mock.calls[0]![0].data.expiresAt).toBeNull();
  });

  test('only the offered expiry choices are accepted', async () => {
    const api = await caller();
    await expect(api.create({ name: 'Script', scope: 'READ', expiresInDays: 5 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  test('is refused while the API is off', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue({ value: 'false' });
    const api = await caller();
    await expect(api.create({ name: 'Script', scope: 'READ', expiresInDays: null })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      messageKey: 'apiDisabled',
    });
    expect(mockDb.apiToken.create).not.toHaveBeenCalled();
  });

  test('is refused to an admin viewing as someone else', async () => {
    const api = await caller({ adminId: 'admin', targetId: 'me' });
    await expect(api.create({ name: 'Script', scope: 'READ', expiresInDays: null })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      messageKey: 'apiTokenImpersonating',
    });
  });

  test('is refused past the per-account limit', async () => {
    mockDb.apiToken.count.mockResolvedValue(20);
    const api = await caller();
    await expect(api.create({ name: 'Script', scope: 'READ', expiresInDays: null })).rejects.toMatchObject({
      messageKey: 'apiTokenLimit',
    });
  });
});

describe('apiTokens.list and revoke', () => {
  test('lists only the caller’s tokens, without hashes', async () => {
    mockDb.apiToken.findMany.mockResolvedValue([]);
    const api = await caller();
    expect(await api.list()).toEqual({ tokens: [], apiEnabled: true });
    const query = mockDb.apiToken.findMany.mock.calls[0]![0];
    expect(query.where).toEqual({ userId: 'me' });
    expect(query.select.tokenHash).toBeUndefined();
  });

  test('revokes only the caller’s own token', async () => {
    mockDb.apiToken.deleteMany.mockResolvedValue({ count: 1 });
    const api = await caller();
    expect(await api.revoke({ tokenId: 't1' })).toEqual({ revoked: true });
    expect(mockDb.apiToken.deleteMany).toHaveBeenCalledWith({ where: { id: 't1', userId: 'me' } });

    mockDb.apiToken.deleteMany.mockResolvedValue({ count: 0 });
    await expect(api.revoke({ tokenId: 'someone-elses' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
