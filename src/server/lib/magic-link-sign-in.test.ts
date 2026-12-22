import { beforeEach, describe, expect, test, vi } from 'vitest';

const { emailPasswordRemoved, logger } = vi.hoisted(() => ({
  emailPasswordRemoved: vi.fn(async () => undefined),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('./password-reset', () => ({ emailPasswordRemoved }));
vi.mock('./logger', () => ({ logger }));

const { checkMagicLinkRequest, checkMagicLinkSignIn } = await import('./magic-link-sign-in');

const tx = { user: { updateMany: vi.fn() }, passwordResetToken: { deleteMany: vi.fn() } };
const db = {
  $queryRaw: vi.fn(),
  user: { findMany: vi.fn() },
  verificationToken: { deleteMany: vi.fn() },
  $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
};
type Db = Parameters<typeof checkMagicLinkSignIn>[0];

const ALICE = {
  id: 'alice',
  email: 'alice@example.com',
  locale: 'de',
  emailVerified: null as Date | null,
  passwordHash: 'hash' as string | null,
  suspendedAt: null as Date | null,
};

function userFound(user: typeof ALICE | null) {
  db.$queryRaw.mockResolvedValue(user ? [{ id: user.id }] : []);
  db.user.findMany.mockResolvedValue(user ? [user] : []);
}

function signIn(passwordLogin = true) {
  return checkMagicLinkSignIn(db as unknown as Db, { email: 'alice@example.com', passwordLogin });
}

// The rate limiter is the real one, whose counters live as long as the module
let unique = 0;
function newEmail() {
  unique += 1;
  return `user${unique}@example.com`;
}
function fromIp(ip: string) {
  return new Headers({ 'x-real-ip': ip });
}
function request(email: string, headers: Headers) {
  return checkMagicLinkRequest(db as unknown as Db, { email, headers });
}

beforeEach(() => {
  vi.clearAllMocks();
  tx.user.updateMany.mockResolvedValue({ count: 1 });
  db.verificationToken.deleteMany.mockResolvedValue({ count: 0 });
});

describe('checkMagicLinkSignIn', () => {
  test('lets a new address in, writing nothing', async () => {
    userFound(null);
    expect(await signIn()).toBe(true);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  test('refuses a suspended account and changes nothing on it', async () => {
    userFound({ ...ALICE, suspendedAt: new Date() });
    expect(await signIn()).toBe('/login?error=AccountSuspended');
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  test('removes a password set before anyone confirmed the address, with its sessions and reset link', async () => {
    userFound(ALICE);
    expect(await signIn()).toBe(true);
    const update = tx.user.updateMany.mock.calls[0]![0] as { where: unknown; data: Record<string, unknown> };
    // Checked again in the write, so a sign-in at the same moment can't remove a password set since
    expect(update.where).toEqual({ id: 'alice', emailVerified: null, passwordHash: { not: null } });
    expect(update.data).toEqual({
      passwordHash: null,
      // The password version (#397): every session signed in under the old one ends
      passwordChangedAt: expect.any(Date),
      emailVerified: expect.any(Date),
    });
    expect(tx.passwordResetToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'alice' } });
    expect(emailPasswordRemoved).toHaveBeenCalledWith(ALICE);
  });

  test("doesn't send the email while password sign-in is off, where its link leads nowhere", async () => {
    userFound(ALICE);
    expect(await signIn(false)).toBe(true);
    expect(tx.user.updateMany).toHaveBeenCalled();
    expect(emailPasswordRemoved).not.toHaveBeenCalled();
  });

  test('a failed email leaves the sign-in alone', async () => {
    userFound(ALICE);
    emailPasswordRemoved.mockRejectedValueOnce(new Error('smtp down'));
    expect(await signIn()).toBe(true);
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith('auth.password_removed_email_failed', expect.anything()),
    );
  });

  test('sends nothing when another sign-in removed it first', async () => {
    userFound(ALICE);
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    expect(await signIn()).toBe(true);
    expect(tx.passwordResetToken.deleteMany).not.toHaveBeenCalled();
    expect(emailPasswordRemoved).not.toHaveBeenCalled();
  });

  test.each([
    ['an address already confirmed', { emailVerified: new Date() }],
    ['an account without a password', { passwordHash: null }],
  ])('leaves %s alone', async (_label, change) => {
    userFound({ ...ALICE, ...change });
    expect(await signIn()).toBe(true);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe('checkMagicLinkRequest', () => {
  const LIMITED = '/login?error=MagicLinkRateLimited';

  test('an address gets 5 links an hour, whoever asks', async () => {
    const email = newEmail();
    for (let i = 0; i < 5; i++) expect(await request(email, fromIp(`198.51.100.${i}`))).toBe(true);
    expect(await request(email, fromIp('198.51.100.9'))).toBe(LIMITED);
    expect(await request(newEmail(), fromIp('198.51.100.9'))).toBe(true);
  });

  test('a client gets 20 an hour across addresses', async () => {
    const headers = fromIp('203.0.113.1');
    for (let i = 0; i < 20; i++) expect(await request(newEmail(), headers)).toBe(true);
    expect(await request(newEmail(), headers)).toBe(LIMITED);
  });

  test('refuses an address longer than any real one before it reaches the limiter', async () => {
    const long = `${'a'.repeat(250)}@example.com`;
    for (let i = 0; i < 25; i++) expect(await request(long, fromIp('203.0.113.2'))).toBe('/login?error=EmailSignin');
    expect(await request(newEmail(), fromIp('203.0.113.2'))).toBe(true);
  });

  test('clears expired links, and a failure there stops nothing', async () => {
    db.verificationToken.deleteMany.mockRejectedValueOnce(new Error('db down'));
    expect(await request(newEmail(), fromIp('203.0.113.3'))).toBe(true);
    expect(db.verificationToken.deleteMany).toHaveBeenCalledWith({ where: { expires: { lt: expect.any(Date) } } });
  });

  test('the instance sends 100 an hour', async () => {
    let sent = 0;
    for (let i = 0; i < 120; i++) if ((await request(newEmail(), fromIp(`192.0.2.${i}`))) === true) sent++;
    // Fewer than 100 here: the tests above spent from the same hour
    expect(sent).toBeLessThan(100);
    expect(sent).toBeGreaterThan(50);
    expect(await request(newEmail(), fromIp('192.0.2.200'))).toBe(LIMITED);
  });
});
