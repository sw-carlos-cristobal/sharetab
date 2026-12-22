/**
 * Magic links, for the Auth.js `signIn` callback, which runs twice for one: when it's requested
 * (`checkMagicLinkRequest`, before the email goes out) and when it's opened
 * (`checkMagicLinkSignIn`, after Auth.js has checked and used up its token).
 */

import type { PrismaClient } from '@/generated/prisma/client';
import { FALLBACK_IP, getClientIp } from './client-ip';
import { logger } from './logger';
import { describeMailError } from './mailer';
import { emailPasswordRemoved } from './password-reset';
import { spendBudget, type Quota } from './receipt-limits';
import { ACCOUNT_SUSPENDED_URL } from './suspended-sign-in';
import { MAX_EMAIL_LENGTH, findUserByEmail } from './user-email';

/** Links sent an hour: to one address, to one client, and by the whole instance. */
const LINKS_PER_EMAIL = 5;
const LINKS_PER_IP = 20;
const LINKS_PER_INSTANCE = 100;

/**
 * Whether to send the link: `true`, or where to redirect a refusal. The answer doesn't depend on
 * whether the address has an account. Without a client IP header the per-client limit is skipped,
 * as for password login; the other two still hold.
 */
export async function checkMagicLinkRequest(
  db: PrismaClient,
  { email, headers }: { email: string; headers: Headers },
): Promise<true | string> {
  if (email.length > MAX_EMAIL_LENGTH) return '/login?error=EmailSignin';

  const ip = getClientIp(headers);
  const quotas: Quota[] = [
    { key: 'magic-link-global', max: LINKS_PER_INSTANCE },
    { key: `magic-link-email:${email.toLowerCase()}`, max: LINKS_PER_EMAIL },
    ...(ip === FALLBACK_IP ? [] : [{ key: `magic-link-ip:${ip}`, max: LINKS_PER_IP }]),
  ];
  if (!spendBudget(quotas)) {
    logger.warn('auth.magic_link_rate_limited', { ip });
    return '/login?error=MagicLinkRateLimited';
  }

  // Auth.js deletes a link's row only when it's opened
  void db.verificationToken.deleteMany({ where: { expires: { lt: new Date() } } }).catch((error: unknown) => {
    logger.warn('auth.magic_link_cleanup_failed', { error: error instanceof Error ? error.name : 'unknown' });
  });
  return true;
}

/**
 * Whether an opened link signs in: `true`, or where to redirect a refusal.
 *
 * Registration doesn't confirm the address, so whoever set the password on an account whose
 * address nobody has confirmed may not be the person who just opened its mail. That password goes,
 * with every session signed in under it (`passwordChangedAt`, #397) and any reset link, and the
 * account is told how to set a new one. The OIDC policy refuses to link such an account instead
 * (`password_registration_open`); here the mailbox's owner gets in.
 */
export async function checkMagicLinkSignIn(
  db: PrismaClient,
  { email, passwordLogin }: { email: string; passwordLogin: boolean },
): Promise<true | string> {
  const user = await findUserByEmail(db, email);
  if (!user) return true;
  if (user.suspendedAt) {
    logger.warn('auth.magic_link_denied', { userId: user.id, reason: 'suspended' });
    return ACCOUNT_SUSPENDED_URL;
  }
  if (user.emailVerified || !user.passwordHash) return true;

  const now = new Date();
  // The user row, then its token row: the lock order in password-reset.ts
  const removed = await db.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({
      where: { id: user.id, emailVerified: null, passwordHash: { not: null } },
      data: { passwordHash: null, passwordChangedAt: now, emailVerified: now },
    });
    if (count > 0) await tx.passwordResetToken.deleteMany({ where: { userId: user.id } });
    return count > 0;
  });
  if (!removed) return true;

  logger.warn('auth.unconfirmed_password_removed', { userId: user.id });
  // Its link opens the reset page, which is closed while password sign-in is off
  if (passwordLogin) {
    void emailPasswordRemoved(user).catch((error: unknown) => {
      logger.warn('auth.password_removed_email_failed', describeMailError(error));
    });
  }
  return true;
}
