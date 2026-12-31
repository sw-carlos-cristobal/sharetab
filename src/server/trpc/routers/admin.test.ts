import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Mock next-auth (must come before other imports that transitively import it)
vi.mock('next-auth', () => ({
  default: vi.fn(),
}));
vi.mock('@auth/prisma-adapter', () => ({
  PrismaAdapter: vi.fn(),
}));
vi.mock('next-auth/providers/credentials', () => ({
  default: vi.fn(),
}));
vi.mock('next-auth/providers/google', () => ({
  default: vi.fn(),
}));
vi.mock('next-auth/providers/nodemailer', () => ({
  default: vi.fn(),
}));
vi.mock('bcryptjs', () => ({
  default: { compare: vi.fn() },
}));
vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn().mockReturnValue({
      sendMail: vi.fn().mockResolvedValue({}),
    }),
  },
}));
vi.mock('next/headers', () => ({
  cookies: vi.fn().mockResolvedValue({
    get: vi.fn().mockReturnValue(null),
    set: vi.fn(),
    delete: vi.fn(),
  }),
}));

// Mock the auth module directly
vi.mock('@/server/auth', () => ({
  auth: vi.fn(),
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

// Mock Prisma client
const mockDb = {
  $queryRaw: vi.fn(),
  // Interactive transactions run their callback against the same mocks
  $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(mockDb)),
  user: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    count: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    update: vi.fn(),
  },
  group: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    count: vi.fn(),
    delete: vi.fn(),
  },
  groupMember: {
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  account: {
    deleteMany: vi.fn(),
  },
  session: {
    deleteMany: vi.fn(),
  },
  passwordResetToken: {
    deleteMany: vi.fn(),
  },
  apiToken: {
    deleteMany: vi.fn(),
  },
  guestSplit: {
    findMany: vi.fn(),
  },
  expense: {
    count: vi.fn(),
    groupBy: vi.fn().mockResolvedValue([]),
  },
  settlement: {
    count: vi.fn(),
  },
  receipt: {
    count: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    groupBy: vi.fn().mockResolvedValue([]),
  },
  adminAuditLog: {
    create: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
  },
  systemSetting: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
  systemInvite: {
    create: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  activityLog: {
    findMany: vi.fn().mockResolvedValue([]),
  },
};

vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const { removeReceiptFiles, deleteExpiredSplits, countUnusedReceipts, deleteUnusedReceipts } = vi.hoisted(() => ({
  removeReceiptFiles: vi.fn(),
  deleteExpiredSplits: vi.fn(),
  countUnusedReceipts: vi.fn(),
  deleteUnusedReceipts: vi.fn(),
}));
vi.mock('@/server/lib/receipt-cleanup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/lib/receipt-cleanup')>()),
  removeReceiptFiles,
  deleteExpiredSplits,
  countUnusedReceipts,
  deleteUnusedReceipts,
}));
vi.mock('@/server/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockReturnValue({ allowed: true }),
}));
const { mockCreateProviderByName } = vi.hoisted(() => ({ mockCreateProviderByName: vi.fn() }));
vi.mock('@/server/ai/registry', () => ({
  getAIProvider: vi.fn().mockResolvedValue({
    name: 'mock-provider',
    isAvailable: vi.fn().mockResolvedValue(true),
  }),
  createProviderByName: mockCreateProviderByName,
  isProviderConfigured: vi.fn().mockReturnValue(true),
  clearProviderCache: vi.fn(),
}));
const { mockStartMeridianProxy, mockGetMeridianStartError } = vi.hoisted(() => ({
  mockStartMeridianProxy: vi.fn(),
  mockGetMeridianStartError: vi.fn(),
}));
vi.mock('@/server/ai/providers/meridian', () => ({
  startMeridianProxy: mockStartMeridianProxy,
  getMeridianStartError: mockGetMeridianStartError,
}));
const { mockCheckMeridianHealth, mockInvalidateMeridianHealthCache, mockSendAuthExpiryEmail } = vi.hoisted(() => ({
  mockCheckMeridianHealth: vi.fn(),
  mockInvalidateMeridianHealthCache: vi.fn(),
  mockSendAuthExpiryEmail: vi.fn(),
}));
vi.mock('@/server/lib/auth-health-poller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/lib/auth-health-poller')>()),
  checkMeridianHealth: mockCheckMeridianHealth,
  invalidateMeridianHealthCache: mockInvalidateMeridianHealthCache,
  sendAuthExpiryEmail: mockSendAuthExpiryEmail,
}));
const { issuePasswordResetToken } = vi.hoisted(() => ({ issuePasswordResetToken: vi.fn() }));
vi.mock('@/server/lib/password-reset', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/lib/password-reset')>()),
  issuePasswordResetToken,
}));
const { mockSubmitCode, mockStartLogin } = vi.hoisted(() => ({ mockSubmitCode: vi.fn(), mockStartLogin: vi.fn() }));
vi.mock('@/server/lib/meridian-login', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/lib/meridian-login')>()),
  submitCode: mockSubmitCode,
  startLogin: mockStartLogin,
  isLoginInProgress: vi.fn().mockReturnValue(false),
}));

describe('adminProcedure authorization', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv, ADMIN_EMAIL: 'admin@example.com' };
  });

  test('exports adminProcedure', async () => {
    const { adminProcedure } = await import('./admin');
    expect(adminProcedure).toBeDefined();
  });

  test('adminRouter is defined and has procedures', async () => {
    const { adminRouter } = await import('./admin');
    expect(adminRouter).toBeDefined();
    expect(adminRouter._def).toBeDefined();
  });

  test('router exports both adminRouter and adminProcedure', async () => {
    const mod = await import('./admin');
    expect(mod.adminRouter).toBeDefined();
    expect(mod.adminProcedure).toBeDefined();
  });
});

describe('logAdminAction helper', () => {
  beforeEach(() => {
    vi.resetModules();
    mockDb.adminAuditLog.create.mockClear();
  });

  test('logAdminAction is exported', async () => {
    const { logAdminAction } = await import('./admin');
    expect(logAdminAction).toBeDefined();
    expect(typeof logAdminAction).toBe('function');
  });

  test('logAdminAction creates an audit log entry', async () => {
    const { logAdminAction } = await import('./admin');
    mockDb.adminAuditLog.create.mockResolvedValue({
      id: 'test-id',
      adminId: 'admin-1',
      action: 'USER_DELETED',
      targetId: 'user-1',
      metadata: { email: 'test@test.com' },
    });

    await logAdminAction(mockDb as never, 'admin-1', 'USER_DELETED' as never, 'user-1', { email: 'test@test.com' });

    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: {
        adminId: 'admin-1',
        action: 'USER_DELETED',
        targetId: 'user-1',
        metadata: { email: 'test@test.com' },
      },
    });
  });

  test('logAdminAction handles null metadata', async () => {
    const { logAdminAction } = await import('./admin');
    mockDb.adminAuditLog.create.mockResolvedValue({});

    await logAdminAction(mockDb as never, 'admin-1', 'ORPHANS_CLEANED' as never, null, null);

    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: {
        adminId: 'admin-1',
        action: 'ORPHANS_CLEANED',
      },
    });
  });
});

describe('admin router procedures existence', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv, ADMIN_EMAIL: 'admin@example.com' };
  });

  test('router has all expected procedures', async () => {
    const { adminRouter } = await import('./admin');
    const procedures = Object.keys(adminRouter._def.procedures);

    // Original procedures
    expect(procedures).toContain('getSystemHealth');
    expect(procedures).toContain('listUsers');
    expect(procedures).toContain('deleteUser');
    expect(procedures).toContain('listGroups');
    expect(procedures).toContain('deleteGroup');
    expect(procedures).toContain('getStorageStats');
    expect(procedures).toContain('cleanupOrphans');
    expect(procedures).toContain('cleanupUnusedReceipts');

    // New procedures
    expect(procedures).toContain('getAuditLog');
    expect(procedures).toContain('suspendUser');
    expect(procedures).toContain('unsuspendUser');
    expect(procedures).toContain('getRegistrationMode');
    expect(procedures).toContain('setRegistrationMode');
    expect(procedures).toContain('createSystemInvite');
    expect(procedures).toContain('listSystemInvites');
    expect(procedures).toContain('revokeSystemInvite');
    expect(procedures).toContain('getAnnouncement');
    expect(procedures).toContain('setAnnouncement');
    expect(procedures).toContain('getVenmoEnabled');
    expect(procedures).toContain('setVenmoEnabled');
    expect(procedures).toContain('getGlobalActivity');
    expect(procedures).toContain('getAIStats');
    expect(procedures).toContain('sendTestEmail');
    expect(procedures).toContain('getImpersonationStatus');
  });
});

describe('admin formatBytes helper', () => {
  test('admin router initializes without errors', async () => {
    const { adminRouter } = await import('./admin');
    expect(adminRouter).toBeTruthy();
  });
});

describe('listUsers input schema', () => {
  const originalEnv = process.env;
  let inputSchema: { parse: (v: unknown) => unknown };

  beforeEach(async () => {
    vi.resetModules();
    process.env = { ...originalEnv, ADMIN_EMAIL: 'admin@example.com' };
    const { adminRouter } = await import('./admin');
    const inputs = (adminRouter._def.procedures.listUsers as { _def: { inputs: { parse: (v: unknown) => unknown }[] } })
      ._def.inputs;
    inputSchema = inputs[0]!;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test('accepts valid sortBy values', () => {
    for (const sortBy of ['name', 'email', 'groupCount', 'createdAt']) {
      expect(() => inputSchema.parse({ sortBy })).not.toThrow();
    }
  });

  test('rejects invalid sortBy values', () => {
    expect(() => inputSchema.parse({ sortBy: 'totalAmount' })).toThrow();
    expect(() => inputSchema.parse({ sortBy: 'bogus' })).toThrow();
  });

  test('accepts valid status filters', () => {
    for (const status of ['all', 'active', 'suspended', 'placeholder']) {
      expect(() => inputSchema.parse({ status })).not.toThrow();
    }
  });

  test('defaults to createdAt desc when no sort specified', () => {
    const result = inputSchema.parse({}) as { sortBy: string; sortDirection: string };
    expect(result.sortBy).toBe('createdAt');
    expect(result.sortDirection).toBe('desc');
  });

  test('limits search to 200 characters', () => {
    expect(() => inputSchema.parse({ search: 'a'.repeat(201) })).toThrow();
    expect(() => inputSchema.parse({ search: 'a'.repeat(200) })).not.toThrow();
  });

  test('enforces limit bounds and integer constraint', () => {
    expect(() => inputSchema.parse({ limit: 0 })).toThrow();
    expect(() => inputSchema.parse({ limit: 101 })).toThrow();
    expect(() => inputSchema.parse({ limit: 20.5 })).toThrow();
    expect(() => inputSchema.parse({ limit: 50 })).not.toThrow();
  });
});

describe('listGroups input schema', () => {
  const originalEnv = process.env;
  let inputSchema: { parse: (v: unknown) => unknown };

  beforeEach(async () => {
    vi.resetModules();
    process.env = { ...originalEnv, ADMIN_EMAIL: 'admin@example.com' };
    const { adminRouter } = await import('./admin');
    const inputs = (
      adminRouter._def.procedures.listGroups as { _def: { inputs: { parse: (v: unknown) => unknown }[] } }
    )._def.inputs;
    inputSchema = inputs[0]!;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test('accepts valid sortBy values', () => {
    for (const sortBy of ['name', 'memberCount', 'expenseCount', 'createdAt']) {
      expect(() => inputSchema.parse({ sortBy })).not.toThrow();
    }
  });

  test('rejects computed column sort keys', () => {
    expect(() => inputSchema.parse({ sortBy: 'totalAmount' })).toThrow();
    expect(() => inputSchema.parse({ sortBy: 'lastActivity' })).toThrow();
  });

  test('accepts valid status filters', () => {
    for (const status of ['all', 'active', 'archived']) {
      expect(() => inputSchema.parse({ status })).not.toThrow();
    }
  });

  test('defaults to createdAt desc when no sort specified', () => {
    const result = inputSchema.parse({}) as { sortBy: string; sortDirection: string };
    expect(result.sortBy).toBe('createdAt');
    expect(result.sortDirection).toBe('desc');
  });
});

const adminSession = { user: { id: 'admin-1', email: 'admin@example.com' } };

async function callerAs(
  session: { user: { id: string; email: string } },
  impersonating: { adminId: string; adminEmail: string; targetId: string; targetEmail: string } | null = null,
) {
  const { adminRouter } = await import('./admin');
  const ctx = { session, db: mockDb, headers: new Headers(), impersonating };
  return adminRouter.createCaller(ctx as unknown as Parameters<typeof adminRouter.createCaller>[0]);
}

describe('who adminProcedure lets in (#399)', () => {
  /** The accounts the case-insensitive lookup of ADMIN_EMAIL finds. */
  function accountsWithAdminEmail(rows: { id: string; email: string }[]) {
    mockDb.$queryRaw.mockResolvedValueOnce(rows.map(({ id }) => ({ id })));
    mockDb.user.findMany.mockResolvedValueOnce(rows);
  }

  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('lets in an admin who registered the address in other letter case', async () => {
    accountsWithAdminEmail([{ id: 'admin-1', email: 'Admin@Example.com' }]);
    const api = await callerAs({ user: { id: 'admin-1', email: 'Admin@Example.com' } });
    await expect(api.getRegistrationMode()).resolves.toEqual({ mode: 'open' });
  });

  test('ignores letter case and spaces in ADMIN_EMAIL', async () => {
    vi.stubEnv('ADMIN_EMAIL', '  ADMIN@example.com ');
    accountsWithAdminEmail([{ id: 'admin-1', email: 'admin@example.com' }]);
    const api = await callerAs(adminSession);
    await expect(api.getRegistrationMode()).resolves.toEqual({ mode: 'open' });
  });

  test('refuses a case variant while another account has the address exactly', async () => {
    accountsWithAdminEmail([
      { id: 'other', email: 'Admin@example.com' },
      { id: 'admin-1', email: 'admin@example.com' },
    ]);
    const api = await callerAs({ user: { id: 'other', email: 'Admin@example.com' } });
    await expect(api.getRegistrationMode()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Admin access required',
    });
  });

  test('refuses anyone else', async () => {
    const api = await callerAs({ user: { id: 'user-1', email: 'user@example.com' } });
    await expect(api.getRegistrationMode()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Admin access required',
    });
    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
  });

  test('checks the real admin while impersonating', async () => {
    accountsWithAdminEmail([{ id: 'admin-1', email: 'Admin@example.com' }]);
    const api = await callerAs(
      { user: { id: 'user-1', email: 'user@example.com' } },
      { adminId: 'admin-1', adminEmail: 'Admin@example.com', targetId: 'user-1', targetEmail: 'user@example.com' },
    );
    await expect(api.getRegistrationMode()).resolves.toEqual({ mode: 'open' });
  });
});

describe('registration mode', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each(['invite-only', 'closed'])('returns the stored %s setting', async (mode) => {
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'registrationMode', value: mode });
    const api = await callerAs(adminSession);
    expect(await api.getRegistrationMode()).toEqual({ mode });
  });

  test('reads an unrecognised stored setting as open, as sign-up does', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'registrationMode', value: 'something-else' });
    const api = await callerAs(adminSession);
    expect(await api.getRegistrationMode()).toEqual({ mode: 'open' });
  });

  test.each(['open', 'invite-only', 'closed'] as const)('saves the %s setting', async (mode) => {
    mockDb.systemSetting.upsert.mockResolvedValue({ key: 'registrationMode', value: mode });
    const api = await callerAs(adminSession);
    expect(await api.setRegistrationMode({ mode })).toEqual({ mode });
    expect(mockDb.systemSetting.upsert).toHaveBeenCalledWith({
      where: { key: 'registrationMode' },
      update: { value: mode },
      // A fresh install has no row yet.
      create: { key: 'registrationMode', value: mode },
    });
    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'REGISTRATION_MODE_CHANGED', metadata: { mode } }) as unknown,
      }),
    );
  });

  test('refuses to save a mode ShareTab does not know', async () => {
    const api = await callerAs(adminSession);
    await expect(api.setRegistrationMode({ mode: 'everyone' as 'open' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.systemSetting.upsert).not.toHaveBeenCalled();
  });
});

describe('guest uploads toggle', () => {
  beforeEach(async () => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.stubEnv('DISABLE_GUEST_UPLOADS', '');
    vi.clearAllMocks();
    vi.stubEnv('DISABLE_API', '');
    const { _resetGuestUploadsCache } = await import('@/server/lib/guest-uploads');
    _resetGuestUploadsCache();
    const { _resetApiSettingCache } = await import('@/server/lib/api-tokens');
    _resetApiSettingCache();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('reports guest uploads as enabled until an admin saves the setting', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
    const api = await callerAs(adminSession);
    expect(await api.getGuestUploadsEnabled()).toEqual({ enabled: true, forcedOffByEnv: false });
  });

  test('reports the saved value', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'guestUploadsEnabled', value: 'false' });
    const api = await callerAs(adminSession);
    expect(await api.getGuestUploadsEnabled()).toEqual({ enabled: false, forcedOffByEnv: false });
  });

  test('reports when DISABLE_GUEST_UPLOADS overrides the saved value', async () => {
    vi.stubEnv('DISABLE_GUEST_UPLOADS', 'true');
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
    const api = await callerAs(adminSession);
    expect(await api.getGuestUploadsEnabled()).toEqual({ enabled: true, forcedOffByEnv: true });
  });

  test('saving the setting upserts it and writes an audit entry', async () => {
    const api = await callerAs(adminSession);
    expect(await api.setGuestUploadsEnabled({ enabled: false })).toEqual({ enabled: false });
    expect(mockDb.systemSetting.upsert).toHaveBeenCalledWith({
      where: { key: 'guestUploadsEnabled' },
      update: { value: 'false' },
      create: { key: 'guestUploadsEnabled', value: 'false' },
    });
    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: {
        adminId: 'admin-1',
        action: 'GUEST_UPLOADS_SETTING_CHANGED',
        metadata: { enabled: false },
      },
    });
  });

  test('refuses to save while DISABLE_GUEST_UPLOADS locks the setting', async () => {
    vi.stubEnv('DISABLE_GUEST_UPLOADS', 'true');
    const api = await callerAs(adminSession);
    await expect(api.setGuestUploadsEnabled({ enabled: true })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(mockDb.systemSetting.upsert).not.toHaveBeenCalled();
    expect(mockDb.adminAuditLog.create).not.toHaveBeenCalled();
  });

  // #426: the REST API's switch works as the guest uploads one does
  test('reports the API as enabled until an admin saves the setting', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
    const api = await callerAs(adminSession);
    expect(await api.getApiEnabled()).toEqual({ enabled: true, forcedOffByEnv: false });
  });

  test('saving the API setting upserts it and writes an audit entry', async () => {
    const api = await callerAs(adminSession);
    expect(await api.setApiEnabled({ enabled: false })).toEqual({ enabled: false });
    expect(mockDb.systemSetting.upsert).toHaveBeenCalledWith({
      where: { key: 'apiEnabled' },
      update: { value: 'false' },
      create: { key: 'apiEnabled', value: 'false' },
    });
    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: { adminId: 'admin-1', action: 'API_SETTING_CHANGED', metadata: { enabled: false } },
    });
  });

  test('refuses to save the API setting while DISABLE_API locks it', async () => {
    vi.stubEnv('DISABLE_API', 'true');
    const api = await callerAs(adminSession);
    await expect(api.setApiEnabled({ enabled: true })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      messageKey: 'apiLockedOff',
    });
    expect(mockDb.systemSetting.upsert).not.toHaveBeenCalled();
  });

  test('non-admins cannot read or change the setting', async () => {
    const api = await callerAs({ user: { id: 'user-2', email: 'someone@example.com' } });
    await expect(api.getGuestUploadsEnabled()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(api.setGuestUploadsEnabled({ enabled: false })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.systemSetting.upsert).not.toHaveBeenCalled();
  });
});

describe('testAIProvider', () => {
  const input = { providerName: 'openai-codex', imageBase64: 'aGVsbG8=', mimeType: 'image/png' as const };

  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('reports an extraction failure as 503 with the provider message', async () => {
    // Cloudflare replaces an origin's 502 and 504 bodies with its own HTML
    // page, which hid the provider's message.
    const { getHTTPStatusCodeFromError } = await import('@trpc/server/http');
    mockCreateProviderByName.mockResolvedValue({
      name: 'openai-codex',
      isAvailable: vi.fn().mockResolvedValue(true),
      extractReceipt: vi.fn().mockRejectedValue(new Error('OpenAI Codex request failed (429): usage limit reached')),
    });
    const api = await callerAs(adminSession);

    const error: unknown = await api.testAIProvider(input).catch((err: unknown) => err);

    expect(error).toMatchObject({ message: 'OpenAI Codex request failed (429): usage limit reached' });
    expect(getHTTPStatusCodeFromError(error as Parameters<typeof getHTTPStatusCodeFromError>[0])).toBe(503);
  });

  test('records the failure in the audit log', async () => {
    mockCreateProviderByName.mockResolvedValue({
      name: 'openai-codex',
      isAvailable: vi.fn().mockResolvedValue(true),
      extractReceipt: vi.fn().mockRejectedValue(new Error('boom')),
    });
    const api = await callerAs(adminSession);

    await api.testAIProvider(input).catch(() => undefined);

    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'AI_PROVIDER_TESTED',
        metadata: expect.objectContaining({ provider: 'openai-codex', success: false, error: 'boom' }),
      }),
    });
  });
});

describe('Meridian login and status', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
    mockGetMeridianStartError.mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('a successful login starts the proxy before the status is re-read', async () => {
    // The health check caches "not running" for 15s, so the page's status
    // refetch after the login must not land before the proxy is up.
    mockSubmitCode.mockResolvedValue({ success: true });
    let started = false;
    mockStartMeridianProxy.mockImplementation(async () => {
      await Promise.resolve();
      started = true;
    });
    const startedWhenInvalidated: boolean[] = [];
    mockInvalidateMeridianHealthCache.mockImplementation(() => startedWhenInvalidated.push(started));
    const api = await callerAs(adminSession);

    await api.completeMeridianLogin({ code: 'abc#state' });

    expect(mockStartMeridianProxy).toHaveBeenCalledTimes(1);
    expect(startedWhenInvalidated.at(-1)).toBe(true);
  });

  test('a login reports why the proxy did not start', async () => {
    mockSubmitCode.mockResolvedValue({ success: true });
    mockStartMeridianProxy.mockResolvedValue(undefined);
    mockGetMeridianStartError.mockReturnValue('Meridian proxy did not answer on port 3457');
    const api = await callerAs(adminSession);

    const result = await api.completeMeridianLogin({ code: 'abc#state' });

    expect(result).toMatchObject({ success: true, proxyError: 'Meridian proxy did not answer on port 3457' });
    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'MERIDIAN_LOGIN_COMPLETED',
        metadata: expect.objectContaining({ proxyError: 'Meridian proxy did not answer on port 3457' }),
      }),
    });
  });

  test('a login does not wait forever for a proxy start that hangs', async () => {
    vi.useFakeTimers();
    try {
      mockSubmitCode.mockResolvedValue({ success: true });
      mockStartMeridianProxy.mockReturnValue(new Promise(() => undefined));
      const api = await callerAs(adminSession);

      const login = api.completeMeridianLogin({ code: 'abc#state' });
      await vi.advanceTimersByTimeAsync(20_000);

      await expect(login).resolves.toMatchObject({ success: true });
      expect(mockInvalidateMeridianHealthCache).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a failed login does not start the proxy', async () => {
    mockSubmitCode.mockResolvedValue({ success: false, error: 'invalid code' });
    const api = await callerAs(adminSession);

    await api.completeMeridianLogin({ code: 'abc#state' });

    expect(mockStartMeridianProxy).not.toHaveBeenCalled();
  });

  test('the status shows why the proxy is not running', async () => {
    mockCheckMeridianHealth.mockResolvedValue({ status: 'not_running' });
    mockGetMeridianStartError.mockReturnValue("Cannot find module '@libsql/linux-x64-musl'");
    const api = await callerAs(adminSession);

    expect(await api.getMeridianAuthStatus()).toMatchObject({
      status: 'not_running',
      error: "Cannot find module '@libsql/linux-x64-musl'",
    });
  });

  test('the status leaves a running proxy alone', async () => {
    mockCheckMeridianHealth.mockResolvedValue({ status: 'healthy', email: 'me@example.com' });
    mockGetMeridianStartError.mockReturnValue('an old failure');
    const api = await callerAs(adminSession);

    const status = await api.getMeridianAuthStatus();

    expect(status).toMatchObject({ status: 'healthy', email: 'me@example.com' });
    expect(status).not.toHaveProperty('error');
  });
});

// #265: deleting a group left its placeholder users and scanned receipts behind. The
// admin dashboard's delete removes them as the owner's does (groups.test.ts covers
// what's kept).
describe('deleteGroup', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
    mockDb.group.findUnique.mockResolvedValue({ id: 'g1', name: 'Trip' });
    mockDb.$queryRaw.mockResolvedValue([]);
    mockDb.receipt.findMany.mockResolvedValue([{ id: 'r1', imagePath: 'receipts/r1.jpg' }]);
    mockDb.guestSplit.findMany.mockResolvedValue([]);
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'p1' }]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('deletes the group with its receipts and placeholder members, then the image files', async () => {
    const api = await callerAs(adminSession);
    await expect(api.deleteGroup({ groupId: 'g1' })).resolves.toEqual({ deleted: true, groupId: 'g1' });

    expect(mockDb.$transaction).toHaveBeenCalled();
    expect(mockDb.group.delete).toHaveBeenCalledWith({ where: { id: 'g1' } });
    expect(mockDb.receipt.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['r1'] } } });
    expect(mockDb.user.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: { in: ['p1'] }, isPlaceholder: true }),
    });
    expect(removeReceiptFiles).toHaveBeenCalledWith(['receipts/r1.jpg']);
    expect(removeReceiptFiles.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockDb.group.delete.mock.invocationCallOrder[0]!,
    );
  });
});

// #265: expired splits go with the receipts only they used (receipt-cleanup.test.ts),
// in batches so a backlog doesn't make one long transaction
describe('cleanupExpiredSplits', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // A batch comes back short when the background cleanup or a user deleted some of its
  // splits first, with more left after it, so only an empty batch means none are left
  test('deletes expired splits batch by batch until none are left', async () => {
    deleteExpiredSplits
      .mockResolvedValueOnce(500)
      .mockResolvedValueOnce(498)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(0);
    const api = await callerAs(adminSession);
    await expect(api.cleanupExpiredSplits()).resolves.toEqual({ deletedCount: 1001 });

    expect(deleteExpiredSplits).toHaveBeenCalledTimes(4);
    expect(deleteExpiredSplits).toHaveBeenCalledWith(mockDb, 500);
    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: { adminId: 'admin-1', action: 'EXPIRED_SPLITS_CLEANED', metadata: { deletedCount: 1001 } },
    });
  });
});

// #418: a blank UPLOAD_DIR resolved to the app's own folder, so cleaning up unused files would have
// deleted the app
describe('cleanupOrphans with a blank UPLOAD_DIR', () => {
  test('cleans the default uploads folder and nothing outside it', async () => {
    // Everything happens in a temporary folder standing in for the app's
    const appDir = mkdtempSync(join(tmpdir(), 'sharetab-cleanup-'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(appDir);
    try {
      expect(process.cwd()).toBe(appDir);
      vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
      vi.stubEnv('UPLOAD_DIR', '');
      vi.clearAllMocks();
      cwd.mockReturnValue(appDir);
      mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
      mockDb.receipt.findMany.mockResolvedValue([{ imagePath: 'receipts/kept.jpg' }]);
      mkdirSync(join(appDir, 'uploads', 'receipts'), { recursive: true });
      const outside = join(appDir, 'server.js');
      const kept = join(appDir, 'uploads', 'receipts', 'kept.jpg');
      const orphan = join(appDir, 'uploads', 'receipts', 'orphan.jpg');
      for (const file of [outside, kept, orphan]) writeFileSync(file, 'x');

      const api = await callerAs(adminSession);
      await expect(api.cleanupOrphans()).resolves.toMatchObject({ deletedCount: 1 });
      expect([outside, kept, orphan].map((file) => existsSync(file))).toEqual([true, true, false]);
    } finally {
      cwd.mockRestore();
      vi.unstubAllEnvs();
      rmSync(appDir, { recursive: true, force: true });
    }
  });
});

// #312: receipts no group, expense or split uses stayed for good, with their image files
// (the queries are in receipt-cleanup.ts)
describe('unused receipts', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.stubEnv('UPLOAD_DIR', '/nonexistent-sharetab-uploads');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('storage stats count them, with their size', async () => {
    mockDb.receipt.count.mockResolvedValue(5);
    mockDb.receipt.findMany.mockResolvedValue([]);
    countUnusedReceipts.mockResolvedValue({ count: 2, bytes: 2048 });
    const api = await callerAs(adminSession);

    await expect(api.getStorageStats()).resolves.toMatchObject({
      receiptCount: 5,
      unusedReceiptCount: 2,
      unusedReceiptBytes: 2048,
      unusedReceiptBytesFormatted: '2 KB',
    });
    expect(countUnusedReceipts).toHaveBeenCalledWith(mockDb);
  });

  test('cleaning up deletes them in batches and records it in the audit log', async () => {
    deleteUnusedReceipts.mockResolvedValue(3);
    const api = await callerAs(adminSession);

    await expect(api.cleanupUnusedReceipts()).resolves.toEqual({ deletedCount: 3 });
    expect(deleteUnusedReceipts).toHaveBeenCalledWith(mockDb, 500);
    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: { adminId: 'admin-1', action: 'UNUSED_RECEIPTS_CLEANED', metadata: { deletedCount: 3 } },
    });
  });

  test('with none to clean up, records nothing', async () => {
    deleteUnusedReceipts.mockResolvedValue(0);
    const api = await callerAs(adminSession);

    await expect(api.cleanupUnusedReceipts()).resolves.toEqual({ deletedCount: 0 });
    expect(mockDb.adminAuditLog.create).not.toHaveBeenCalled();
  });

  test('a member who is not the admin is refused', async () => {
    const api = await callerAs({ user: { id: 'user-1', email: 'user@example.com' } });
    await expect(api.cleanupUnusedReceipts()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(deleteUnusedReceipts).not.toHaveBeenCalled();
  });
});

describe('password reset links (#397)', () => {
  const EXPIRES = new Date('2026-10-24T12:00:00Z');
  let target: { id: string; email: string; locale: string; isPlaceholder: boolean; suspendedAt: Date | null } | null;

  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.stubEnv('DISABLE_PASSWORD_LOGIN', '');
    vi.stubEnv('EMAIL_SERVER_HOST', '');
    vi.clearAllMocks();
    target = { id: 'bob', email: 'bob@example.com', locale: 'ja', isPlaceholder: false, suspendedAt: null };
    // The caller's own row (protectedProcedure's suspension check), or the user the link is for
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'admin-1' || where.id === 'user-1' ? { suspendedAt: null } : where.id === 'bob' ? target : null,
    );
    issuePasswordResetToken.mockResolvedValue({ token: 'the-token', expiresAt: EXPIRES });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('makes a 24-hour link for the user, in their language, and records it without the token', async () => {
    const api = await callerAs(adminSession);

    await expect(api.createPasswordResetLink({ userId: 'bob' })).resolves.toEqual({
      token: 'the-token',
      locale: 'ja',
      expiresAt: EXPIRES,
    });
    expect(issuePasswordResetToken).toHaveBeenCalledWith(mockDb, 'bob', 24 * 60 * 60 * 1000);
    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith({
      data: {
        adminId: 'admin-1',
        action: 'PASSWORD_RESET_LINK_CREATED',
        targetId: 'bob',
        metadata: { email: 'bob@example.com' },
      },
    });
    expect(JSON.stringify(mockDb.adminAuditLog.create.mock.calls)).not.toContain('the-token');
  });

  test('a user whose language ShareTab no longer has gets an English link', async () => {
    target!.locale = 'xx';
    const api = await callerAs(adminSession);
    await expect(api.createPasswordResetLink({ userId: 'bob' })).resolves.toMatchObject({ locale: 'en' });
  });

  test('refuses a suspended user or a placeholder, who can’t sign in', async () => {
    const api = await callerAs(adminSession);
    target!.suspendedAt = new Date();
    await expect(api.createPasswordResetLink({ userId: 'bob' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      messageKey: 'passwordResetNotAllowed',
    });
    target = { ...target!, suspendedAt: null, isPlaceholder: true };
    await expect(api.createPasswordResetLink({ userId: 'bob' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      messageKey: 'passwordResetNotAllowed',
    });
    expect(issuePasswordResetToken).not.toHaveBeenCalled();
    expect(mockDb.adminAuditLog.create).not.toHaveBeenCalled();
  });

  test('refuses an unknown user', async () => {
    const api = await callerAs(adminSession);
    await expect(api.createPasswordResetLink({ userId: 'nobody' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('refuses while password login is off', async () => {
    vi.stubEnv('DISABLE_PASSWORD_LOGIN', 'true');
    vi.stubEnv('EMAIL_SERVER_HOST', 'smtp.example.com');
    const api = await callerAs(adminSession);
    await expect(api.createPasswordResetLink({ userId: 'bob' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      messageKey: 'passwordLoginDisabled',
    });
    expect(issuePasswordResetToken).not.toHaveBeenCalled();
  });

  test('a member who is not the admin is refused', async () => {
    const api = await callerAs({ user: { id: 'user-1', email: 'user@example.com' } });
    await expect(api.createPasswordResetLink({ userId: 'bob' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(issuePasswordResetToken).not.toHaveBeenCalled();
  });

  test('suspending a user also deletes their reset link, so unsuspending doesn’t revive it', async () => {
    // A transaction client of its own: the delete must be in the transaction, after the user write
    // (the lock order resetPasswordWithToken uses)
    const tx = {
      user: { update: vi.fn() },
      passwordResetToken: { deleteMany: vi.fn() },
      apiToken: { deleteMany: vi.fn() },
    };
    mockDb.$transaction.mockImplementationOnce(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const api = await callerAs(adminSession);

    await api.suspendUser({ userId: 'bob' });

    expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'bob' }, data: { suspendedAt: expect.any(Date) } });
    expect(tx.passwordResetToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'bob' } });
    expect(tx.user.update.mock.invocationCallOrder[0]).toBeLessThan(
      tx.passwordResetToken.deleteMany.mock.invocationCallOrder[0]!,
    );
    expect(mockDb.passwordResetToken.deleteMany).not.toHaveBeenCalled();
    // API tokens too, so unsuspending doesn't bring them back (#426)
    expect(tx.apiToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'bob' } });
  });

  test('works without email configured: the way back in on such an instance', async () => {
    vi.stubEnv('EMAIL_SERVER_HOST', '');
    const api = await callerAs(adminSession);
    await expect(api.createPasswordResetLink({ userId: 'bob' })).resolves.toMatchObject({ token: 'the-token' });
  });

  test('a user suspended while the link was being made gets none, and nothing is recorded', async () => {
    // issuePasswordResetToken checks again under the user row's lock
    issuePasswordResetToken.mockResolvedValue(null);
    const api = await callerAs(adminSession);
    await expect(api.createPasswordResetLink({ userId: 'bob' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      messageKey: 'passwordResetNotAllowed',
    });
    expect(mockDb.adminAuditLog.create).not.toHaveBeenCalled();
  });

  test('deleting a user also deletes their reset link, in the transaction, after the user write', async () => {
    const tx = {
      user: { update: vi.fn() },
      account: { deleteMany: vi.fn() },
      session: { deleteMany: vi.fn() },
      passwordResetToken: { deleteMany: vi.fn() },
      apiToken: { deleteMany: vi.fn() },
      groupMember: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
        deleteMany: vi.fn(),
      },
    };
    mockDb.$transaction.mockImplementationOnce(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const api = await callerAs(adminSession);

    await api.deleteUser({ userId: 'bob' });

    expect(tx.passwordResetToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'bob' } });
    expect(tx.user.update.mock.invocationCallOrder[0]).toBeLessThan(
      tx.passwordResetToken.deleteMany.mock.invocationCallOrder[0]!,
    );
    expect(mockDb.passwordResetToken.deleteMany).not.toHaveBeenCalled();
    expect(tx.apiToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'bob' } });
  });
});

// #323: deleting an account deleted its memberships, so a balance with it showed under no
// name and couldn't be settled (settlements need both people in the group), and the group
// couldn't be archived or deleted until someone edited the old expenses. The account is
// kept as a "Deleted user" placeholder; its memberships are now marked removed, as a
// placeholder's are (#284), so its balances show under that name and can be settled.
describe('deleting a user keeps their memberships, marked removed', () => {
  // Candidates for owner, in the order the search finds them; then the groups they're taken out of
  function transaction(ownedGroups: string[], candidates: { id: string; userId: string }[], leftGroups: string[] = []) {
    const findFirst = vi.fn();
    for (const candidate of candidates) findFirst.mockResolvedValueOnce(candidate);
    findFirst.mockResolvedValue(null);
    const tx = {
      user: { update: vi.fn() },
      account: { deleteMany: vi.fn() },
      session: { deleteMany: vi.fn() },
      passwordResetToken: { deleteMany: vi.fn() },
      apiToken: { deleteMany: vi.fn() },
      groupMember: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce(ownedGroups.map((groupId) => ({ groupId })))
          .mockResolvedValue(leftGroups.map((groupId) => ({ groupId }))),
        findFirst,
        update: vi.fn(),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        deleteMany: vi.fn(),
      },
      receipt: { updateMany: vi.fn() },
      receiptItemAssignment: { deleteMany: vi.fn() },
    };
    mockDb.$transaction.mockImplementationOnce(async (fn: (client: typeof tx) => unknown) => fn(tx));
    return tx;
  }

  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'bob' ? { id: 'bob', email: 'bob@example.com' } : { suspendedAt: null },
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('marks every membership removed, deleting none', async () => {
    const tx = transaction([], []);
    const api = await callerAs(adminSession);
    await expect(api.deleteUser({ userId: 'bob' })).resolves.toEqual({ deleted: true, userId: 'bob' });

    // The role becomes MEMBER, so no removed row is anyone's owner or admin
    expect(tx.groupMember.updateMany).toHaveBeenCalledWith({
      where: { userId: 'bob', removedAt: null },
      data: { removedAt: expect.any(Date), role: 'MEMBER' },
    });
    expect(tx.groupMember.deleteMany).not.toHaveBeenCalled();
  });

  test('keeps them in a group they own that nobody else could take over', async () => {
    const tx = transaction(['g-own'], []);
    const api = await callerAs(adminSession);
    await api.deleteUser({ userId: 'bob' });

    expect(tx.groupMember.updateMany).toHaveBeenCalledWith({
      where: { userId: 'bob', removedAt: null, groupId: { notIn: ['g-own'] } },
      data: { removedAt: expect.any(Date), role: 'MEMBER' },
    });
  });

  // Someone who left keeps their row too, marked removed (#323): they're not in the group
  test('hands a group they own only to a current member', async () => {
    const tx = transaction(['g-own'], [{ id: 'gm-carol', userId: 'carol' }]);
    const api = await callerAs(adminSession);
    await api.deleteUser({ userId: 'bob' });

    expect(tx.groupMember.findMany).toHaveBeenCalledWith({
      where: { userId: 'bob', role: 'OWNER', removedAt: null },
      select: { groupId: true },
    });
    expect(tx.groupMember.findFirst).toHaveBeenCalledWith({
      where: {
        groupId: 'g-own',
        userId: { notIn: ['bob'] },
        removedAt: null,
        user: { isPlaceholder: false, suspendedAt: null },
      },
      orderBy: { joinedAt: 'asc' },
    });
    // Only while they're still in the group when the grant runs
    expect(tx.groupMember.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'gm-carol', removedAt: null },
      data: { role: 'OWNER' },
    });
    expect(tx.groupMember.updateMany).toHaveBeenLastCalledWith({
      where: { userId: 'bob', removedAt: null },
      data: { removedAt: expect.any(Date), role: 'MEMBER' },
    });
    expect(tx.groupMember.update).not.toHaveBeenCalled();
  });

  // The search takes no lock: the first candidate can leave the group, keeping a removed
  // row, before the grant runs. The grant then finds no current member, and the next
  // candidate is tried.
  test('tries the next member when the first one left before the grant', async () => {
    const tx = transaction(
      ['g-own'],
      [
        { id: 'gm-carol', userId: 'carol' },
        { id: 'gm-dave', userId: 'dave' },
      ],
    );
    tx.groupMember.updateMany.mockResolvedValueOnce({ count: 0 });
    const api = await callerAs(adminSession);
    await api.deleteUser({ userId: 'bob' });

    expect(tx.groupMember.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: { notIn: ['bob', 'carol'] } }) }),
    );
    expect(tx.groupMember.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'gm-dave', removedAt: null },
      data: { role: 'OWNER' },
    });
    // Handed over, so their own row there is marked removed too
    expect(tx.groupMember.updateMany).toHaveBeenLastCalledWith({
      where: { userId: 'bob', removedAt: null },
      data: { removedAt: expect.any(Date), role: 'MEMBER' },
    });
  });

  // #414: they stayed assigned on those groups' receipts saved for later, and their payer, so the
  // receipt page counted their items as assigned to nobody it showed and couldn't finish them
  test("takes them off the receipts saved for later in the groups they're taken out of", async () => {
    const tx = transaction(['g-own'], [], ['g1', 'g2']);
    const api = await callerAs(adminSession);
    await api.deleteUser({ userId: 'bob' });

    // The groups whose rows are marked: they stay in one they own that nobody could take over
    expect(tx.groupMember.findMany).toHaveBeenLastCalledWith({
      where: { userId: 'bob', removedAt: null, groupId: { notIn: ['g-own'] } },
      select: { groupId: true },
    });
    for (const groupId of ['g1', 'g2']) {
      const pending = { groupId, expense: { is: null } };
      expect(tx.receiptItemAssignment.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'bob', receiptItem: { receipt: pending } },
      });
      expect(tx.receipt.updateMany).toHaveBeenCalledWith({
        where: { paidById: 'bob', ...pending },
        data: { paidById: null },
      });
    }
    expect(tx.receiptItemAssignment.deleteMany).toHaveBeenCalledTimes(2);
    expect(tx.receipt.updateMany).toHaveBeenCalledTimes(2);
    // Read before the rows are marked, which would take them out of it
    expect(tx.groupMember.findMany.mock.invocationCallOrder[1]!).toBeLessThan(
      tx.groupMember.updateMany.mock.invocationCallOrder.at(-1)!,
    );
  });

  test('stays in a group they own when every candidate left before the grant', async () => {
    const tx = transaction(['g-own'], [{ id: 'gm-carol', userId: 'carol' }]);
    tx.groupMember.updateMany.mockResolvedValueOnce({ count: 0 });
    const api = await callerAs(adminSession);
    await api.deleteUser({ userId: 'bob' });

    expect(tx.groupMember.updateMany).toHaveBeenLastCalledWith({
      where: { userId: 'bob', removedAt: null, groupId: { notIn: ['g-own'] } },
      data: { removedAt: expect.any(Date), role: 'MEMBER' },
    });
  });
});

describe('admin.startMeridianLogin', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAIL', 'admin@example.com');
    vi.clearAllMocks();
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
    mockStartLogin.mockResolvedValue('https://claude.ai/oauth/authorize?state=s');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('returns the login URL even when the email about it can’t be sent: the login has started', async () => {
    // A failing SMTP server, or AUTH_URL/NEXTAUTH_URL that isn't an http(s) URL
    mockSendAuthExpiryEmail.mockRejectedValue(new Error('AUTH_URL or NEXTAUTH_URL is not an http(s) URL'));
    const api = await callerAs(adminSession);

    await expect(api.startMeridianLogin()).resolves.toEqual({ url: 'https://claude.ai/oauth/authorize?state=s' });
    expect(mockDb.adminAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'MERIDIAN_LOGIN_STARTED' }) }),
    );
  });
});
