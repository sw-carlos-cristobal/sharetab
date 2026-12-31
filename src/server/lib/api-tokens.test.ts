import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));

import {
  _resetApiSettingCache,
  authenticateApiToken,
  bearerToken,
  hashApiToken,
  isApiEnabled,
  newApiToken,
  readApiSetting,
  saveApiSetting,
} from './api-tokens';

const user = { id: 'u1', name: 'Ana', email: 'ana@example.com', locale: 'en', suspendedAt: null, isPlaceholder: false };

function tokenDb(row: unknown) {
  const db = {
    apiToken: {
      findUnique: vi.fn().mockResolvedValue(row),
      update: vi.fn().mockResolvedValue({}),
    },
  };
  return { db, prisma: db as unknown as PrismaClient };
}

function settingDb(value: string | null) {
  const db = {
    systemSetting: {
      findUnique: vi.fn().mockResolvedValue(value === null ? null : { value }),
      upsert: vi.fn().mockResolvedValue({}),
    },
  };
  return { db, prisma: db as unknown as PrismaClient };
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetApiSettingCache();
  vi.stubEnv('DISABLE_API', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('newApiToken', () => {
  test('makes an st_ token with 256 random bits, its hash and a short prefix', () => {
    const { token, tokenHash, prefix } = newApiToken();
    expect(token).toMatch(/^st_[A-Za-z0-9_-]{43}$/);
    expect(tokenHash).toBe(hashApiToken(token));
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(prefix).toBe(token.slice(0, 11));
    expect(newApiToken().token).not.toBe(token);
  });
});

describe('bearerToken', () => {
  const { token } = newApiToken();

  test('reads the token from a Bearer header, case-insensitively', () => {
    expect(bearerToken(`Bearer ${token}`)).toBe(token);
    expect(bearerToken(`bearer ${token}`)).toBe(token);
  });

  test('ignores anything that cannot be a token', () => {
    expect(bearerToken(null)).toBeNull();
    expect(bearerToken(token)).toBeNull();
    expect(bearerToken(`Basic ${token}`)).toBeNull();
    expect(bearerToken('Bearer st_short')).toBeNull();
    expect(bearerToken(`Bearer ${token} extra`)).toBeNull();
  });
});

describe('authenticateApiToken', () => {
  const { token } = newApiToken();
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: 't1',
    scope: 'WRITE',
    expiresAt: null,
    lastUsedAt: null,
    user,
    ...overrides,
  });

  test('looks the token up by its hash and returns its owner', async () => {
    const { db, prisma } = tokenDb(row());
    const principal = await authenticateApiToken(prisma, token);
    expect(db.apiToken.findUnique.mock.calls[0]![0].where).toEqual({ tokenHash: hashApiToken(token) });
    expect(principal).toEqual({
      tokenId: 't1',
      scope: 'WRITE',
      user: { id: 'u1', name: 'Ana', email: 'ana@example.com', locale: 'en' },
    });
  });

  test('refuses an unknown token, an expired one, and one whose owner is suspended or deleted', async () => {
    expect(await authenticateApiToken(tokenDb(null).prisma, token)).toBeNull();
    expect(await authenticateApiToken(tokenDb(row({ expiresAt: new Date(Date.now() - 1) })).prisma, token)).toBeNull();
    expect(
      await authenticateApiToken(tokenDb(row({ user: { ...user, suspendedAt: new Date() } })).prisma, token),
    ).toBeNull();
    expect(
      await authenticateApiToken(tokenDb(row({ user: { ...user, isPlaceholder: true } })).prisma, token),
    ).toBeNull();
  });

  test('accepts a token that expires later', async () => {
    const { prisma } = tokenDb(row({ expiresAt: new Date(Date.now() + 60_000) }));
    expect(await authenticateApiToken(prisma, token)).not.toBeNull();
  });

  test('records the use at most once a minute', async () => {
    const fresh = tokenDb(row({ lastUsedAt: new Date(Date.now() - 10_000) }));
    await authenticateApiToken(fresh.prisma, token);
    expect(fresh.db.apiToken.update).not.toHaveBeenCalled();

    const stale = tokenDb(row({ lastUsedAt: new Date(Date.now() - 120_000) }));
    await authenticateApiToken(stale.prisma, token);
    expect(stale.db.apiToken.update).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: { lastUsedAt: expect.any(Date) },
    });
  });

  test('a failed use record does not fail the request', async () => {
    const { db, prisma } = tokenDb(row());
    db.apiToken.update.mockRejectedValue(new Error('db down'));
    expect(await authenticateApiToken(prisma, token)).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn).toHaveBeenCalledWith('api.token_touch_failed', expect.objectContaining({ tokenId: 't1' }));
  });
});

describe('API setting', () => {
  test('is on until an admin turns it off', async () => {
    expect(await readApiSetting(settingDb(null).prisma)).toBe(true);
    _resetApiSettingCache();
    expect(await readApiSetting(settingDb('false').prisma)).toBe(false);
  });

  test('saving updates the cached value at once', async () => {
    const { db, prisma } = settingDb(null);
    expect(await isApiEnabled(prisma)).toBe(true);
    await saveApiSetting(prisma, false);
    expect(await isApiEnabled(prisma)).toBe(false);
    expect(db.systemSetting.findUnique).toHaveBeenCalledTimes(1);
  });

  test('DISABLE_API turns it off whatever the toggle says', async () => {
    vi.stubEnv('DISABLE_API', 'true');
    expect(await isApiEnabled(settingDb('true').prisma)).toBe(false);
  });

  test('an invalid DISABLE_API is ignored, with one warning', async () => {
    vi.stubEnv('DISABLE_API', 'maybe');
    expect(await isApiEnabled(settingDb(null).prisma)).toBe(true);
    expect(await isApiEnabled(settingDb(null).prisma)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
