/**
 * Suspended accounts at sign-in. The jwt callback in auth.ts is what keeps them out: it ends any
 * session of a suspended account, one just being made included. This says so on the login page
 * for a Google or OIDC sign-in; the password and magic-link checks do it in their own files.
 */

import type { PrismaClient } from '@/generated/prisma/client';
import { findLinkedUserId } from './sign-in-identity';
import { findUserByEmail } from './user-email';

/** Where a refused sign-in goes; `src/lib/sign-in-errors.ts` has the message. */
export const ACCOUNT_SUSPENDED_URL = '/login?error=AccountSuspended';

/** Whether the account this identity signs in to (the linked one, else the one with its email) is suspended. */
export async function isSuspendedSignIn(
  db: PrismaClient,
  identity: { provider: string; providerAccountId: string; email: string | null },
): Promise<boolean> {
  const linkedUserId = await findLinkedUserId(db, identity.provider, identity.providerAccountId);
  if (linkedUserId) {
    const user = await db.user.findUnique({ where: { id: linkedUserId }, select: { suspendedAt: true } });
    return user !== null && user.suspendedAt !== null;
  }
  if (!identity.email) return false;
  const user = await findUserByEmail(db, identity.email);
  return user !== null && user.suspendedAt !== null;
}
