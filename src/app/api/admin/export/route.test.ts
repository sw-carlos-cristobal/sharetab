import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Prisma } from '@/generated/prisma/client';

const { auth, logAdminAction, mockDb } = vi.hoisted(() => {
  const models = new Map<string, { findMany: ReturnType<typeof vi.fn> }>();
  const queryRaw = vi.fn();
  // Every model the export reads answers findMany with no rows.
  const mockDb = new Proxy({} as Record<string, unknown>, {
    get(_, key) {
      if (typeof key !== 'string') return undefined;
      if (key === '$queryRaw') return queryRaw;
      if (!models.has(key)) models.set(key, { findMany: vi.fn().mockResolvedValue([]) });
      return models.get(key);
    },
  });
  return { auth: vi.fn(), logAdminAction: vi.fn(), mockDb };
});
vi.mock('@/server/auth', () => ({ auth }));
vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/trpc/routers/admin', () => ({ logAdminAction }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET } from './route';

type Mocked = { findMany: ReturnType<typeof vi.fn> };
const queryRaw = mockDb['$queryRaw'] as ReturnType<typeof vi.fn>;
const users = mockDb['user'] as Mocked;

/** The accounts the case-insensitive lookup of ADMIN_EMAIL finds. */
function accountsWithAdminEmail(rows: { id: string; email: string }[]) {
  queryRaw.mockResolvedValueOnce(rows.map(({ id }) => ({ id })));
  users.findMany.mockResolvedValueOnce(rows);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/admin/export: who counts as the admin (#399)', () => {
  test('exports for the admin', async () => {
    auth.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' } });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(logAdminAction).toHaveBeenCalledWith(mockDb, 'admin-1', 'EXPORT_CREATED', null, expect.any(Object));
  });

  test('exports for an admin who registered the address in other letter case', async () => {
    vi.stubEnv('ADMIN_EMAIL', ' admin@example.com ');
    accountsWithAdminEmail([{ id: 'admin-1', email: 'Admin@Example.com' }]);
    auth.mockResolvedValue({ user: { id: 'admin-1', email: 'Admin@Example.com' } });
    expect((await GET()).status).toBe(200);
  });

  test('refuses a case variant while another account has the address exactly', async () => {
    accountsWithAdminEmail([
      { id: 'other', email: 'Admin@example.com' },
      { id: 'admin-1', email: 'admin@example.com' },
    ]);
    auth.mockResolvedValue({ user: { id: 'other', email: 'Admin@example.com' } });
    expect((await GET()).status).toBe(403);
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  test('refuses anyone else, and a signed-out request', async () => {
    auth.mockResolvedValue({ user: { id: 'user-1', email: 'user@example.com' } });
    expect((await GET()).status).toBe(403);
    auth.mockResolvedValue(null);
    expect((await GET()).status).toBe(403);
    expect(logAdminAction).not.toHaveBeenCalled();
  });
});

// What the schema stores that the export leaves out on purpose: a whole model, or one field of a
// model it exports. A new model or field fails the test below until the route exports it or it's
// listed here with the reason.
const LEFT_OUT: Record<string, string> = {
  Account: 'tokens from Google and OIDC sign-ins',
  ApiIdempotencyKey: 'API answers kept for a day so a retried create is not repeated',
  ApiToken: 'API token hashes',
  PasswordResetToken: 'password reset links',
  Session: 'session tokens',
  VerificationToken: 'magic link tokens',
  'Receipt.rawResponse': "the scan's parsed result, or its error, which can hold a provider's whole error response",
  'User.passwordHash': 'a password hash',
};

describe('GET /api/admin/export: what it holds (#573)', () => {
  test('has every model and field in the Prisma schema except those left out on purpose', async () => {
    const models = Object.values(Prisma.ModelName).map((model) => ({
      model,
      fields: Object.values(Prisma[`${model}ScalarFieldEnum` as const]) as string[],
      delegate: model.charAt(0).toLowerCase() + model.slice(1),
    }));
    // Each table holds one row, whose values name their own column. Like Prisma, a query with a
    // select gets only the fields it names, and one with an omit gets all but those.
    for (const { model, fields, delegate } of models) {
      (mockDb[delegate] as Mocked).findMany.mockImplementation(
        async (args?: { select?: Record<string, boolean>; omit?: Record<string, boolean> }) => {
          const selected = fields.filter((field) => (args?.select ? args.select[field] : !args?.omit?.[field]));
          return [Object.fromEntries(selected.map((field) => [field, `${model}.${field}`]))];
        },
      );
    }
    auth.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' } });

    const { data } = (await (await GET()).json()) as { data: Record<string, Record<string, string>[]> };

    const missing = models.flatMap(({ model, fields, delegate }) => {
      const row = data[`${delegate}s`]?.[0]; // User is exported as `users`
      const absent = fields.filter((field) => row?.[field] !== `${model}.${field}`);
      return absent.length === fields.length ? [model] : absent.map((field) => `${model}.${field}`);
    });
    expect(missing.sort()).toEqual(Object.keys(LEFT_OUT).sort());
  });
});
