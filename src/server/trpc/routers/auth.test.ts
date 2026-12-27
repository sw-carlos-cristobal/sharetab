import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { Prisma } from '@/generated/prisma/client';

vi.mock('next/headers', () => ({
  cookies: vi.fn().mockResolvedValue({ get: vi.fn().mockReturnValue(null) }),
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('bcryptjs', () => ({
  default: { hash: vi.fn().mockResolvedValue('hashed'), compare: vi.fn() },
}));

const mockDb = {
  systemSetting: { findUnique: vi.fn() },
  systemInvite: { findUnique: vi.fn() },
  user: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  passwordResetToken: { deleteMany: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
};
vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const passwordReset = {
  emailPasswordResetLink: vi.fn(),
  emailPasswordChanged: vi.fn(),
  resetPasswordWithToken: vi.fn(),
};
// The real passwordTransaction runs on mockDb's $transaction
vi.mock('@/server/lib/password-reset', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/lib/password-reset')>()),
  ...passwordReset,
}));

import bcrypt from 'bcryptjs';
import { logger } from '@/server/lib/logger';
import { checkRateLimit } from '@/server/lib/rate-limit';

const OIDC_ENV = {
  OIDC_ISSUER: 'https://auth.example.com/application/o/sharetab/',
  OIDC_CLIENT_ID: 'sharetab',
  OIDC_CLIENT_SECRET: 's3cret',
  OIDC_DISPLAY_NAME: 'Authentik',
};

async function caller(
  session: { user: { id: string } } | null = null,
  headers = new Headers(),
  impersonating: { adminId: string } | null = null,
) {
  const { authRouter } = await import('./auth');
  const ctx = { session, db: mockDb, headers, impersonating };
  return authRouter.createCaller(ctx as unknown as Parameters<typeof authRouter.createCaller>[0]);
}

function stubEnv(env: Record<string, string>) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}

beforeEach(() => {
  vi.clearAllMocks();
  // Start from a clean auth env regardless of the developer's .env
  for (const key of [
    ...Object.keys(OIDC_ENV),
    'DISABLE_PASSWORD_LOGIN',
    'EMAIL_SERVER_HOST',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'PASSWORD_RESET_RATE_LIMIT_MAX',
    'AUTH_RATE_LIMIT_MAX',
  ]) {
    vi.stubEnv(key, '');
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('auth.getLoginOptions', () => {
  test('defaults to password login only', async () => {
    const api = await caller();
    expect(await api.getLoginOptions()).toEqual({
      passwordLogin: true,
      passwordReset: false,
      magicLink: false,
      oidc: null,
      google: false,
    });
  });

  test('offers password reset by email when email is configured', async () => {
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    const api = await caller();
    expect(await api.getLoginOptions()).toMatchObject({ passwordLogin: true, passwordReset: true, magicLink: true });
  });

  test('exposes the OIDC button name but never the issuer or secret', async () => {
    stubEnv({ ...OIDC_ENV, EMAIL_SERVER_HOST: 'smtp.example.com', DISABLE_PASSWORD_LOGIN: 'true' });
    const api = await caller();
    const options = await api.getLoginOptions();
    expect(options).toEqual({
      passwordLogin: false,
      // No passwords to reset while password login is off
      passwordReset: false,
      magicLink: true,
      oidc: { name: 'Authentik' },
      google: false,
    });
    expect(JSON.stringify(options)).not.toContain('s3cret');
    expect(JSON.stringify(options)).not.toContain('auth.example.com');
  });

  test('reports Google when configured, without its client id or secret', async () => {
    stubEnv({ GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'g-secret' });
    const api = await caller();
    const options = await api.getLoginOptions();
    expect(options).toEqual({ passwordLogin: true, passwordReset: false, magicLink: false, oidc: null, google: true });
    expect(JSON.stringify(options)).not.toContain('g-secret');
    expect(JSON.stringify(options)).not.toContain('googleusercontent');
  });

  test('a partial Google config shows no Google button', async () => {
    stubEnv({ GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com' });
    const api = await caller();
    expect((await api.getLoginOptions()).google).toBe(false);
  });
});

describe('password login disabled', () => {
  beforeEach(() => {
    stubEnv({ ...OIDC_ENV, DISABLE_PASSWORD_LOGIN: 'true' });
  });

  test('register is refused before touching the database', async () => {
    const api = await caller();
    await expect(
      api.register({ name: 'Alice', email: 'alice@example.com', password: 'password123' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Registration is currently closed.' });
    expect(mockDb.systemSetting.findUnique).not.toHaveBeenCalled();
    expect(mockDb.user.findUnique).not.toHaveBeenCalled();
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('getRegistrationMode reports closed regardless of the admin setting', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'registrationMode', value: 'open' });
    const api = await caller();
    expect(await api.getRegistrationMode()).toEqual({ mode: 'closed' });
  });
});

describe('auth.register duplicate check', () => {
  test('refuses an email that differs from an existing one only by case', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
    mockDb.$queryRaw.mockResolvedValue([{ id: 'bob' }]);
    mockDb.user.findMany.mockResolvedValue([{ id: 'bob', email: 'Bob@example.com' }]);
    const api = await caller();
    await expect(
      api.register({ name: 'Mallory', email: 'bob@example.com', password: 'password123' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  // Two sign-ups for case variants of one address can both pass the check
  // above; the database's unique index on lower(email) stops the second.
  function signUpRace(createError: unknown) {
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
    mockDb.$queryRaw.mockResolvedValue([]);
    const tx = { user: { create: vi.fn().mockRejectedValue(createError) } };
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
  }

  test('a sign-up that loses the race to a case variant gets the same conflict error', async () => {
    signUpRace(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the constraint: `User_email_lower_key`', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    const api = await caller();
    await expect(
      api.register({ name: 'Mallory', email: 'bob@example.com', password: 'password123' }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Unable to create account. Please try a different email or sign in.',
    });
  });

  test('other database errors from creating the user are not reported as a duplicate', async () => {
    signUpRace(
      new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );
    const api = await caller();
    await expect(
      api.register({ name: 'Mallory', email: 'bob@example.com', password: 'password123' }),
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  test('an invite that is claimed concurrently is still reported as an invite error', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'registrationMode', value: 'invite-only' });
    mockDb.systemInvite.findUnique.mockResolvedValue({ code: 'inv', revokedAt: null, usedAt: null, expiresAt: null });
    mockDb.$queryRaw.mockResolvedValue([]);
    const tx = {
      user: { create: vi.fn().mockResolvedValue({ id: 'new', name: 'Mallory', email: 'bob@example.com' }) },
      systemInvite: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const api = await caller();
    await expect(
      api.register({ name: 'Mallory', email: 'bob@example.com', password: 'password123', inviteCode: 'inv' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Invalid or expired invite code.' });
  });
});

describe('names are trimmed', () => {
  test('register refuses a name that is only whitespace', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
    mockDb.$queryRaw.mockResolvedValue([]);
    const api = await caller();
    await expect(api.register({ name: '   ', email: 'ws@example.com', password: 'password123' })).rejects.toMatchObject(
      {
        code: 'BAD_REQUEST',
      },
    );
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('register stores the name without surrounding whitespace', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
    mockDb.$queryRaw.mockResolvedValue([]);
    const tx = { user: { create: vi.fn().mockResolvedValue({ id: 'new', name: 'Ada', email: 'ada@example.com' }) } };
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const api = await caller();
    await api.register({ name: '  Ada  ', email: 'ada@example.com', password: 'password123' });
    expect(tx.user.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Ada' }) }),
    );
  });

  test('updateProfile refuses a name that is only whitespace', async () => {
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
    const api = await caller({ user: { id: 'u1' } });
    await expect(api.updateProfile({ name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });

  test('updateProfile stores the name without surrounding whitespace', async () => {
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
    mockDb.user.update.mockResolvedValue({ id: 'u1', name: 'Ada', email: 'ada@example.com' });
    const api = await caller({ user: { id: 'u1' } });
    await api.updateProfile({ name: '  Ada  ' });
    expect(mockDb.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { name: 'Ada' } }));
  });

  // #407: these saved, and then the group page left out Pay via Venmo without saying why
  test.each(['@', 'ada lovelace', '@ada lovelace', ' @ ', '@@', '@ @'])(
    'updateProfile refuses the Venmo username %j',
    async (venmoUsername) => {
      mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
      const api = await caller({ user: { id: 'u1' } });
      await expect(api.updateProfile({ venmoUsername })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        messageKey: 'invalidVenmoUsername',
      });
      expect(mockDb.user.update).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['ada-lovelace', 'ada-lovelace'],
    [' @ada-lovelace ', 'ada-lovelace'],
    ['@@ada-lovelace', 'ada-lovelace'],
    ['   ', null],
    [null, null],
  ])('updateProfile stores the Venmo username %j as %j', async (venmoUsername, stored) => {
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
    mockDb.user.update.mockResolvedValue({ id: 'u1', venmoUsername: stored });
    const api = await caller({ user: { id: 'u1' } });
    await api.updateProfile({ venmoUsername });
    expect(mockDb.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { venmoUsername: stored } }));
  });
});

describe('password login enabled', () => {
  test('getRegistrationMode returns the admin setting', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'registrationMode', value: 'invite-only' });
    const api = await caller();
    expect(await api.getRegistrationMode()).toEqual({ mode: 'invite-only' });
  });

  test('getRegistrationMode reads an unrecognised setting as open, as register does', async () => {
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'registrationMode', value: 'something-else' });
    const api = await caller();
    expect(await api.getRegistrationMode()).toEqual({ mode: 'open' });
  });

  test('register is refused while the setting is closed', async () => {
    stubEnv({ REGISTER_RATE_LIMIT_MAX: '9999' });
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'registrationMode', value: 'closed' });
    const api = await caller();
    await expect(
      api.register({ name: 'Ada', email: 'ada@example.com', password: 'password123' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('register goes ahead with an unrecognised setting, read as open', async () => {
    stubEnv({ REGISTER_RATE_LIMIT_MAX: '9999' });
    mockDb.systemSetting.findUnique.mockResolvedValue({ key: 'registrationMode', value: 'something-else' });
    mockDb.$queryRaw.mockResolvedValue([]);
    const tx = { user: { create: vi.fn().mockResolvedValue({ id: 'new', name: 'Ada', email: 'ada@example.com' }) } };
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const api = await caller();
    await api.register({ name: 'Ada', email: 'ada@example.com', password: 'password123' });
    expect(tx.user.create).toHaveBeenCalled();
  });
});

describe('auth.getProfile', () => {
  test('reports whether the user has a password without returning the hash', async () => {
    mockDb.user.findUnique.mockResolvedValue({
      name: 'Alice',
      email: 'alice@example.com',
      venmoUsername: null,
      locale: 'en',
      defaultCurrency: 'USD',
      passwordHash: 'hashed',
    });
    const api = await caller({ user: { id: 'user-1' } });
    const profile = await api.getProfile();
    expect(profile.hasPassword).toBe(true);
    expect(profile).not.toHaveProperty('passwordHash');
  });

  test("returns the caller's id, so the client can tell who tRPC acts as while impersonating", async () => {
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-1',
      name: 'Alice',
      email: 'alice@example.com',
      passwordHash: null,
    });
    const api = await caller({ user: { id: 'user-1' } });
    await api.getProfile();
    expect(mockDb.user.findUnique).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: 'user-1' }, select: expect.objectContaining({ id: true }) }),
    );
  });

  test('hasPassword is false for OIDC-only users', async () => {
    mockDb.user.findUnique.mockResolvedValue({
      name: 'Alice',
      email: 'alice@example.com',
      venmoUsername: null,
      locale: 'en',
      defaultCurrency: 'USD',
      passwordHash: null,
    });
    const api = await caller({ user: { id: 'user-1' } });
    expect((await api.getProfile()).hasPassword).toBe(false);
  });
});

describe('auth.changePassword', () => {
  const tx = { user: { updateMany: vi.fn() }, passwordResetToken: { deleteMany: vi.fn() } };
  const owner = { id: 'user-1', email: 'Owner@Example.com', locale: 'sv', suspendedAt: null, passwordHash: 'old-hash' };

  beforeEach(() => {
    mockDb.user.findUnique.mockResolvedValue(owner);
    vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    tx.user.updateMany.mockResolvedValue({ count: 1 });
    passwordReset.emailPasswordChanged.mockResolvedValue(undefined);
  });

  test('sets the password and a new password version, and ends the reset link, in one transaction', async () => {
    const api = await caller({ user: { id: 'user-1' } });

    await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' });

    expect(bcrypt.compare).toHaveBeenCalledWith('password123', 'old-hash');
    expect(bcrypt.hash).toHaveBeenCalledWith('new-password', 12);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      // Only while the password is still the one just checked
      where: { id: 'user-1', passwordHash: 'old-hash' },
      data: { passwordHash: 'hashed', passwordChangedAt: expect.any(Date) },
    });
    expect(tx.passwordResetToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(tx.user.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.passwordResetToken.deleteMany.mock.invocationCallOrder[0]!,
    );
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });

  test('says who to sign in again as: the user, whose sessions this change ended', async () => {
    const api = await caller({ user: { id: 'user-1' } });
    expect(await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' })).toEqual({
      success: true,
      signInAs: owner.email,
    });
  });

  test('says no one to sign in again as while an admin impersonates: the session is the admin’s, and stays', async () => {
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'admin-1' ? { suspendedAt: null, passwordChangedAt: null } : owner,
    );
    const api = await caller({ user: { id: 'user-1' } }, new Headers(), { adminId: 'admin-1' });
    expect(await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' })).toEqual({
      success: true,
      signInAs: null,
    });
  });

  test('a full connection pool or a timed-out transaction is reported as busy', async () => {
    mockDb.$transaction.mockRejectedValue(Object.assign(new Error('Unable to start a transaction'), { code: 'P2028' }));
    const api = await caller({ user: { id: 'user-1' } });
    await expect(
      api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', messageKey: 'serverBusy' });
  });

  test('wrong current passwords are limited for 15 minutes', async () => {
    mockDb.user.findUnique.mockResolvedValue({ ...owner, id: 'window', email: 'window@example.com' });
    vi.mocked(bcrypt.compare).mockResolvedValue(false as never);
    vi.useFakeTimers();
    try {
      const api = await caller({ user: { id: 'window' } });
      for (let i = 0; i < 5; i++) {
        await api.changePassword({ currentPassword: `guess-${i}`, newPassword: 'new-password' }).catch(() => {});
      }
      vi.advanceTimersByTime(15 * 60 * 1000);
      await expect(
        api.changePassword({ currentPassword: 'guess-5', newPassword: 'new-password' }),
      ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
      vi.advanceTimersByTime(1);
      await expect(
        api.changePassword({ currentPassword: 'guess-6', newPassword: 'new-password' }),
      ).rejects.toMatchObject({ messageKey: 'wrongPassword' });
    } finally {
      vi.useRealTimers();
    }
  });

  test('AUTH_RATE_LIMIT_MAX sets the Settings limit, as it does the login form’s', async () => {
    stubEnv({ AUTH_RATE_LIMIT_MAX: '2' });
    mockDb.user.findUnique.mockResolvedValue({ ...owner, id: 'two-guesses', email: 'two@example.com' });
    vi.mocked(bcrypt.compare).mockResolvedValue(false as never);
    const api = await caller({ user: { id: 'two-guesses' } });
    for (let i = 0; i < 2; i++) {
      await expect(
        api.changePassword({ currentPassword: `guess-${i}`, newPassword: 'new-password' }),
      ).rejects.toMatchObject({ messageKey: 'wrongPassword' });
    }
    await expect(api.changePassword({ currentPassword: 'guess-2', newPassword: 'new-password' })).rejects.toMatchObject(
      { code: 'TOO_MANY_REQUESTS' },
    );
  });

  test('refuses a wrong current password, changing nothing', async () => {
    vi.mocked(bcrypt.compare).mockResolvedValue(false as never);
    const api = await caller({ user: { id: 'user-1' } });
    await expect(
      api.changePassword({ currentPassword: 'wrong-pass', newPassword: 'new-password' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', messageKey: 'wrongPassword' });
    expect(bcrypt.hash).not.toHaveBeenCalled();
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('is refused while password login is off, checking nothing', async () => {
    stubEnv({ ...OIDC_ENV, DISABLE_PASSWORD_LOGIN: 'true' });
    const api = await caller({ user: { id: 'user-1' } });
    await expect(
      api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', messageKey: 'passwordLoginDisabled' });
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('refuses an account that has no password', async () => {
    mockDb.user.findUnique.mockResolvedValue({ ...owner, passwordHash: null });
    const api = await caller({ user: { id: 'user-1' } });
    await expect(
      api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', messageKey: 'noPasswordToChange' });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('limits wrong current passwords, on a counter of its own', async () => {
    mockDb.user.findUnique.mockResolvedValue({ ...owner, id: 'guesser', email: 'guesser@example.com' });
    vi.mocked(bcrypt.compare).mockResolvedValue(false as never);
    // A full login bucket for the address doesn't block a change: anyone can fill that one
    const { loginRateLimitKey } = await import('@/server/lib/password-login');
    for (let i = 0; i < 5; i++) checkRateLimit(loginRateLimitKey('guesser@example.com'), 5, 15 * 60 * 1000);
    const api = await caller({ user: { id: 'user-1' } });

    for (let i = 0; i < 5; i++) {
      await expect(
        api.changePassword({ currentPassword: `guess-${i}`, newPassword: 'new-password' }),
      ).rejects.toMatchObject({ messageKey: 'wrongPassword' });
    }
    await expect(api.changePassword({ currentPassword: 'guess-6', newPassword: 'new-password' })).rejects.toMatchObject(
      { code: 'TOO_MANY_REQUESTS', messageKey: 'tooManyRequestsLater' },
    );
    expect(bcrypt.compare).toHaveBeenCalledTimes(5);
  });

  test('counts a guess before checking it, so guesses sent at once are limited too', async () => {
    mockDb.user.findUnique.mockResolvedValue({ ...owner, id: 'burst', email: 'burst@example.com' });
    // Each check gives way to the others, as bcrypt does while it hashes
    vi.mocked(bcrypt.compare).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(false), 1)) as never,
    );
    const api = await caller({ user: { id: 'burst' } });

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        api.changePassword({ currentPassword: `guess-${i}`, newPassword: 'new-password' }),
      ),
    );

    expect(bcrypt.compare).toHaveBeenCalledTimes(5);
    const codes = results.map((result) =>
      result.status === 'rejected' ? (result.reason as { code: string }).code : 'ok',
    );
    expect(codes.filter((code) => code === 'UNAUTHORIZED')).toHaveLength(5);
    expect(codes.filter((code) => code === 'TOO_MANY_REQUESTS')).toHaveLength(5);
  });

  test('a right password clears the count, so earlier wrong guesses are forgotten', async () => {
    mockDb.user.findUnique.mockResolvedValue({ ...owner, id: 'mistyper', email: 'mistyper@example.com' });
    const api = await caller({ user: { id: 'mistyper' } });
    vi.mocked(bcrypt.compare).mockResolvedValue(false as never);
    for (let i = 0; i < 4; i++) {
      await api.changePassword({ currentPassword: `typo-${i}`, newPassword: 'new-password' }).catch(() => {});
    }
    vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
    await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' });

    // The four typos are forgotten: five more wrong guesses are checked before the limit
    vi.mocked(bcrypt.compare).mockClear();
    vi.mocked(bcrypt.compare).mockResolvedValue(false as never);
    for (let i = 0; i < 5; i++) {
      await expect(
        api.changePassword({ currentPassword: `again-${i}`, newPassword: 'new-password' }),
      ).rejects.toMatchObject({ messageKey: 'wrongPassword' });
    }
    expect(bcrypt.compare).toHaveBeenCalledTimes(5);
  });

  test('takes a new password of 8 characters to 72 bytes, as registration does', async () => {
    const api = await caller({ user: { id: 'user-1' } });
    await api.changePassword({ currentPassword: 'password123', newPassword: '8-chars!' });
    await api.changePassword({ currentPassword: 'password123', newPassword: 'x'.repeat(72) });
    mockDb.$transaction.mockClear();
    for (const newPassword of ['7-chars', 'x'.repeat(73)]) {
      await expect(api.changePassword({ currentPassword: 'password123', newPassword })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('a password reset that got in meanwhile wins, and the change is refused', async () => {
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller({ user: { id: 'user-1' } });

    await expect(
      api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' }),
    ).rejects.toMatchObject({ code: 'CONFLICT', messageKey: 'passwordChangedElsewhere' });
    expect(tx.passwordResetToken.deleteMany).not.toHaveBeenCalled();
  });

  test('a refused change emails nothing, even with email configured', async () => {
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller({ user: { id: 'user-1' } });
    await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' }).catch(() => {});
    expect(passwordReset.emailPasswordChanged).not.toHaveBeenCalled();
  });

  test('a failed "password changed" email is logged without its message', async () => {
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    passwordReset.emailPasswordChanged.mockRejectedValue(
      Object.assign(new Error('rejected owner@example.com'), { code: 'EENVELOPE', command: 'RCPT TO' }),
    );
    const api = await caller({ user: { id: 'user-1' } });

    expect(await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' })).toMatchObject({
      success: true,
    });
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith('auth.password_changed_email_failed', {
        error: 'Error',
        code: 'EENVELOPE',
        command: 'RCPT TO',
      }),
    );
  });

  test('lifts the sign-in limit for the account, so this device can sign in again with the new password', async () => {
    const { loginRateLimitKey } = await import('@/server/lib/password-login');
    const key = loginRateLimitKey('owner@example.com');
    for (let i = 0; i < 5; i++) checkRateLimit(key, 5, 15 * 60 * 1000);
    const api = await caller({ user: { id: 'user-1' } });

    await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' });

    expect(checkRateLimit(key, 5, 15 * 60 * 1000).allowed).toBe(true);
  });

  test('emails the account that its password changed when email is configured, without waiting', async () => {
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    passwordReset.emailPasswordChanged.mockReturnValue(new Promise(() => {}));
    const api = await caller({ user: { id: 'user-1' } });

    expect(await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' })).toMatchObject({
      success: true,
    });
    expect(passwordReset.emailPasswordChanged).toHaveBeenCalledWith(
      expect.objectContaining({ email: owner.email, locale: 'sv' }),
    );
  });

  test('sends no email without email configured', async () => {
    const api = await caller({ user: { id: 'user-1' } });
    await api.changePassword({ currentPassword: 'password123', newPassword: 'new-password' });
    expect(passwordReset.emailPasswordChanged).not.toHaveBeenCalled();
  });
});

// bcrypt reads only a password's first 72 bytes (#456)
describe('new password length', () => {
  // 24 characters of 3 bytes each: at the limit
  const FITS = 'パ'.repeat(24);
  // 25 of them, 75 bytes: under 100 characters, as the old limit was
  const TOO_LONG = 'パ'.repeat(25);
  const tooLong = { code: 'BAD_REQUEST', messageKey: 'passwordTooLong' };

  test('register refuses a password under 8 characters', async () => {
    const api = await caller();
    await expect(api.register({ name: 'Ada', email: 'ada@example.com', password: '7-chars' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  test('register refuses a password over 72 bytes, with a message of its own, before anything else', async () => {
    const api = await caller();
    for (const password of [TOO_LONG, 'x'.repeat(73), 'x'.repeat(101)]) {
      await expect(api.register({ name: 'Ada', email: 'ada@example.com', password })).rejects.toMatchObject(tooLong);
    }
    expect(mockDb.systemSetting.findUnique).not.toHaveBeenCalled();
    expect(bcrypt.hash).not.toHaveBeenCalled();
  });

  test('register takes a 72-byte password of multi-byte characters', async () => {
    stubEnv({ REGISTER_RATE_LIMIT_MAX: '9999' });
    mockDb.systemSetting.findUnique.mockResolvedValue(null);
    mockDb.$queryRaw.mockResolvedValue([]);
    const tx = { user: { create: vi.fn().mockResolvedValue({ id: 'new', name: 'Ada', email: 'ada@example.com' }) } };
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const api = await caller();
    await api.register({ name: 'Ada', email: 'ada@example.com', password: FITS });
    expect(bcrypt.hash).toHaveBeenCalledWith(FITS, 12);
  });

  test('changePassword refuses a new password over 72 bytes before checking the current one', async () => {
    mockDb.user.findUnique.mockResolvedValue({ id: 'user-1', email: 'a@example.com', passwordHash: 'old-hash' });
    const api = await caller({ user: { id: 'user-1' } });
    await expect(api.changePassword({ currentPassword: 'password123', newPassword: TOO_LONG })).rejects.toMatchObject(
      tooLong,
    );
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(bcrypt.hash).not.toHaveBeenCalled();
  });

  test('changePassword takes a 72-byte password of multi-byte characters', async () => {
    const tx = {
      user: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      passwordResetToken: { deleteMany: vi.fn() },
    };
    mockDb.user.findUnique.mockResolvedValue({ id: 'user-1', email: 'a@example.com', passwordHash: 'old-hash' });
    vi.mocked(bcrypt.compare).mockResolvedValue(true as never);
    mockDb.$transaction.mockImplementation(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const api = await caller({ user: { id: 'user-1' } });
    await api.changePassword({ currentPassword: 'password123', newPassword: FITS });
    expect(bcrypt.hash).toHaveBeenCalledWith(FITS, 12);
  });

  test('resetPassword refuses a password over 72 bytes without using the link', async () => {
    const api = await caller();
    await expect(api.resetPassword({ token: 'T'.repeat(43), password: TOO_LONG })).rejects.toMatchObject(tooLong);
    expect(passwordReset.resetPasswordWithToken).not.toHaveBeenCalled();
  });

  test('resetPassword takes a 72-byte password of multi-byte characters', async () => {
    passwordReset.resetPasswordWithToken.mockResolvedValue({ userId: 'bob', email: 'bob@example.com', locale: 'en' });
    passwordReset.emailPasswordChanged.mockResolvedValue(undefined);
    const api = await caller();
    expect(await api.resetPassword({ token: 'T'.repeat(43), password: FITS })).toEqual({ ok: true });
    expect(passwordReset.resetPasswordWithToken).toHaveBeenCalledWith(mockDb, 'T'.repeat(43), FITS);
  });
});

describe('auth.requestPasswordReset', () => {
  beforeEach(() => {
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    passwordReset.emailPasswordResetLink.mockResolvedValue(undefined);
  });

  test('answers the same whether or not the address has an account, without waiting for the email', async () => {
    // Never settles: the answer can't depend on the lookup, the database writes or the SMTP server
    passwordReset.emailPasswordResetLink.mockReturnValue(new Promise(() => {}));
    const api = await caller();

    expect(await api.requestPasswordReset({ email: 'known@example.com' })).toEqual({ ok: true });
    expect(await api.requestPasswordReset({ email: 'unknown@example.com' })).toEqual({ ok: true });
    expect(passwordReset.emailPasswordResetLink).toHaveBeenCalledWith(mockDb, 'known@example.com');
    expect(passwordReset.emailPasswordResetLink).toHaveBeenCalledWith(mockDb, 'unknown@example.com');
  });

  test('takes the address trimmed, and refuses one too long to be real', async () => {
    const api = await caller();
    await api.requestPasswordReset({ email: '  trimmed@example.com ' });
    expect(passwordReset.emailPasswordResetLink).toHaveBeenCalledWith(mockDb, 'trimmed@example.com');
    await expect(api.requestPasswordReset({ email: `${'a'.repeat(250)}@example.com` })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  test('is refused without email configured, sending nothing', async () => {
    stubEnv({ EMAIL_SERVER_HOST: '' });
    const api = await caller();
    await expect(api.requestPasswordReset({ email: 'bob@example.com' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      messageKey: 'passwordResetUnavailable',
    });
    expect(passwordReset.emailPasswordResetLink).not.toHaveBeenCalled();
  });

  test('is refused while password login is off', async () => {
    stubEnv({ ...OIDC_ENV, DISABLE_PASSWORD_LOGIN: 'true' });
    const api = await caller();
    await expect(api.requestPasswordReset({ email: 'bob@example.com' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      messageKey: 'passwordLoginDisabled',
    });
    expect(passwordReset.emailPasswordResetLink).not.toHaveBeenCalled();
  });

  test('limits requests per client address across email addresses', async () => {
    const api = await caller(null, new Headers({ 'x-real-ip': '203.0.113.7' }));
    for (let i = 0; i < 20; i++) {
      await api.requestPasswordReset({ email: `spray-${i}@example.com` });
    }
    await expect(api.requestPasswordReset({ email: 'spray-20@example.com' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      messageKey: 'passwordResetRateLimited',
    });
    expect(passwordReset.emailPasswordResetLink).toHaveBeenCalledTimes(20);
    // Another client isn't held up
    const other = await caller(null, new Headers({ 'x-real-ip': '203.0.113.8' }));
    expect(await other.requestPasswordReset({ email: 'spray-21@example.com' })).toEqual({ ok: true });
  });

  test('PASSWORD_RESET_RATE_LIMIT_MAX raises the per-client limit, for test runs that share one IP', async () => {
    stubEnv({ PASSWORD_RESET_RATE_LIMIT_MAX: '25' });
    const api = await caller(null, new Headers({ 'x-real-ip': '203.0.113.11' }));
    for (let i = 0; i < 25; i++) {
      await api.requestPasswordReset({ email: `raised-${i}@example.com` });
    }
    await expect(api.requestPasswordReset({ email: 'raised-25@example.com' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });

  test('the per-client request limit lasts an hour', async () => {
    vi.useFakeTimers();
    try {
      const api = await caller(null, new Headers({ 'x-real-ip': '203.0.113.40' }));
      for (let i = 0; i < 20; i++) await api.requestPasswordReset({ email: `hour-${i}@example.com` });
      vi.advanceTimersByTime(60 * 60 * 1000);
      await expect(api.requestPasswordReset({ email: 'hour-20@example.com' })).rejects.toMatchObject({
        code: 'TOO_MANY_REQUESTS',
      });
      vi.advanceTimersByTime(1);
      expect(await api.requestPasswordReset({ email: 'hour-21@example.com' })).toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  test('without a header naming the client, there is no shared per-client bucket to exhaust', async () => {
    const api = await caller();
    for (let i = 0; i < 25; i++) {
      expect(await api.requestPasswordReset({ email: `no-ip-${i}@example.com` })).toEqual({ ok: true });
    }
  });

  test('logs what failed, without the message that can carry the address', async () => {
    passwordReset.emailPasswordResetLink.mockRejectedValue(
      Object.assign(new Error('Invalid login for user@example.com'), {
        code: 'EAUTH',
        responseCode: 535,
        command: 'AUTH PLAIN',
      }),
    );
    const api = await caller();

    expect(await api.requestPasswordReset({ email: 'smtp-auth@example.com' })).toEqual({ ok: true });

    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith('auth.password_reset_email_failed', {
        error: 'Error',
        code: 'EAUTH',
        responseCode: 535,
        command: 'AUTH PLAIN',
      }),
    );
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('example.com');
  });
});

describe('auth.resetPassword', () => {
  const TOKEN = 'T'.repeat(43);
  const resetUser = { userId: 'bob', email: 'Bob@example.com', locale: 'de' };

  beforeEach(() => {
    passwordReset.emailPasswordChanged.mockResolvedValue(undefined);
  });

  test('sets the new password with a valid link', async () => {
    passwordReset.resetPasswordWithToken.mockResolvedValue(resetUser);
    const api = await caller();

    expect(await api.resetPassword({ token: TOKEN, password: 'new-password' })).toEqual({ ok: true });
    // The lib hashes the password once it has claimed the link
    expect(passwordReset.resetPasswordWithToken).toHaveBeenCalledWith(mockDb, TOKEN, 'new-password');
  });

  test('lifts the sign-in limit for the account, so the new password works at once', async () => {
    // Imported here: password-login loads the mocked db, which the hoisted mocks can't reach yet
    const { loginRateLimitKey } = await import('@/server/lib/password-login');
    const key = loginRateLimitKey('reset-me@example.com');
    for (let i = 0; i < 5; i++) checkRateLimit(key, 5, 15 * 60 * 1000);
    expect(checkRateLimit(key, 5, 15 * 60 * 1000).allowed).toBe(false);
    passwordReset.resetPasswordWithToken.mockResolvedValue({ ...resetUser, email: 'Reset-Me@example.com' });
    const api = await caller();

    await api.resetPassword({ token: TOKEN, password: 'new-password' });

    expect(checkRateLimit(key, 5, 15 * 60 * 1000).allowed).toBe(true);
  });

  test('also clears wrong current passwords counted in Settings', async () => {
    for (let i = 0; i < 5; i++) checkRateLimit('password-change:bob', 5, 15 * 60 * 1000);
    passwordReset.resetPasswordWithToken.mockResolvedValue(resetUser);
    const api = await caller();

    await api.resetPassword({ token: TOKEN, password: 'new-password' });

    expect(checkRateLimit('password-change:bob', 5, 15 * 60 * 1000).allowed).toBe(true);
  });

  test('takes a token of 1 to 200 characters', async () => {
    passwordReset.resetPasswordWithToken.mockResolvedValue(null);
    const api = await caller();
    for (const token of ['', 'x'.repeat(201)]) {
      await expect(api.resetPassword({ token, password: 'new-password' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    expect(passwordReset.resetPasswordWithToken).not.toHaveBeenCalled();
    await api.resetPassword({ token: 'x'.repeat(200), password: 'new-password' }).catch(() => {});
    expect(passwordReset.resetPasswordWithToken).toHaveBeenCalledWith(mockDb, 'x'.repeat(200), 'new-password');
  });

  test('the per-client submission limit lasts 15 minutes', async () => {
    passwordReset.resetPasswordWithToken.mockResolvedValue(null);
    vi.useFakeTimers();
    try {
      const api = await caller(null, new Headers({ 'x-real-ip': '203.0.113.41' }));
      for (let i = 0; i < 30; i++) await api.resetPassword({ token: TOKEN, password: 'new-password' }).catch(() => {});
      vi.advanceTimersByTime(15 * 60 * 1000);
      await expect(api.resetPassword({ token: TOKEN, password: 'new-password' })).rejects.toMatchObject({
        code: 'TOO_MANY_REQUESTS',
      });
      vi.advanceTimersByTime(1);
      await expect(api.resetPassword({ token: TOKEN, password: 'new-password' })).rejects.toMatchObject({
        messageKey: 'resetLinkInvalid',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('emails the account that its password changed when email is configured', async () => {
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    passwordReset.resetPasswordWithToken.mockResolvedValue(resetUser);
    const api = await caller();

    await api.resetPassword({ token: TOKEN, password: 'new-password' });

    expect(passwordReset.emailPasswordChanged).toHaveBeenCalledWith(resetUser);
  });

  test('refuses an unknown, expired or used link, sending no email', async () => {
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    passwordReset.resetPasswordWithToken.mockResolvedValue(null);
    const api = await caller();
    await expect(api.resetPassword({ token: TOKEN, password: 'new-password' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      messageKey: 'resetLinkInvalid',
    });
    expect(passwordReset.emailPasswordChanged).not.toHaveBeenCalled();
  });

  test('a failed "password changed" email is logged, and the reset still succeeds', async () => {
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    passwordReset.resetPasswordWithToken.mockResolvedValue(resetUser);
    passwordReset.emailPasswordChanged.mockRejectedValue(Object.assign(new Error('down'), { code: 'ECONNECTION' }));
    const api = await caller();

    expect(await api.resetPassword({ token: TOKEN, password: 'new-password' })).toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith('auth.password_changed_email_failed', {
        error: 'Error',
        code: 'ECONNECTION',
      }),
    );
  });

  test('PASSWORD_RESET_RATE_LIMIT_MAX sets the submission limit too, and requests and submissions count apart', async () => {
    stubEnv({ PASSWORD_RESET_RATE_LIMIT_MAX: '3' });
    passwordReset.resetPasswordWithToken.mockResolvedValue(null);
    const headers = new Headers({ 'x-real-ip': '203.0.113.30' });
    const api = await caller(null, headers);
    for (let i = 0; i < 3; i++) await api.resetPassword({ token: TOKEN, password: 'new-password' }).catch(() => {});
    await expect(api.resetPassword({ token: TOKEN, password: 'new-password' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    // Submissions used up; requests from the same client still have their own budget
    stubEnv({ EMAIL_SERVER_HOST: 'smtp.example.com' });
    passwordReset.emailPasswordResetLink.mockResolvedValue(undefined);
    expect(await api.requestPasswordReset({ email: 'apart@example.com' })).toEqual({ ok: true });
  });

  test('limits link submissions per client address', async () => {
    passwordReset.resetPasswordWithToken.mockResolvedValue(null);
    const api = await caller(null, new Headers({ 'x-real-ip': '203.0.113.20' }));
    for (let i = 0; i < 30; i++) {
      await api.resetPassword({ token: TOKEN, password: 'new-password' }).catch(() => {});
    }
    await expect(api.resetPassword({ token: TOKEN, password: 'new-password' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(passwordReset.resetPasswordWithToken).toHaveBeenCalledTimes(30);
  });

  test('never logs the token or the password', async () => {
    passwordReset.resetPasswordWithToken.mockResolvedValueOnce(resetUser);
    passwordReset.resetPasswordWithToken.mockResolvedValueOnce(null);
    const api = await caller();

    await api.resetPassword({ token: TOKEN, password: 'new-password' });
    await api.resetPassword({ token: TOKEN, password: 'new-password' }).catch(() => {});

    const logged = JSON.stringify([
      vi.mocked(logger.info).mock.calls,
      vi.mocked(logger.warn).mock.calls,
      vi.mocked(logger.error).mock.calls,
      vi.mocked(logger.debug).mock.calls,
    ]);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain('new-password');
  });

  test('takes a password of 8 characters to 72 bytes, as registration does', async () => {
    passwordReset.resetPasswordWithToken.mockResolvedValue(resetUser);
    const api = await caller();
    await api.resetPassword({ token: TOKEN, password: '8-chars!' });
    await api.resetPassword({ token: TOKEN, password: 'x'.repeat(72) });
    passwordReset.resetPasswordWithToken.mockClear();
    await expect(api.resetPassword({ token: TOKEN, password: '7-chars' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(api.resetPassword({ token: TOKEN, password: 'x'.repeat(73) })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(passwordReset.resetPasswordWithToken).not.toHaveBeenCalled();
  });

  test('is refused while password login is off', async () => {
    stubEnv({ ...OIDC_ENV, DISABLE_PASSWORD_LOGIN: 'true' });
    const api = await caller();
    await expect(api.resetPassword({ token: TOKEN, password: 'new-password' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      messageKey: 'passwordLoginDisabled',
    });
    expect(passwordReset.resetPasswordWithToken).not.toHaveBeenCalled();
  });
});
