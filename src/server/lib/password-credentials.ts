/**
 * The Credentials provider's `authorize` as auth.ts registers it: `authorizePasswordLogin`, with a
 * refusal by a login limit turned into a `CredentialsSignin` whose `code` Auth.js hands to the login
 * page's `signIn()` result (#401), so the page says how long to wait rather than that the password
 * is wrong; a suspended account's right password gets a code of its own the same way. Kept out of password-login.ts, which stays free of next-auth: the routers import it, and
 * their tests can't load next-auth's main entry. This module comes in only through auth.ts, which
 * those tests mock.
 */

import { CredentialsSignin } from 'next-auth';
import { ACCOUNT_SUSPENDED_CODE } from '@/lib/account-suspended';
import { rateLimitedSignInCode } from '@/lib/sign-in-rate-limit';
import { AccountSuspended, LoginRateLimited, authorizePasswordLogin } from './password-login';

export class SignInRateLimited extends CredentialsSignin {
  constructor(retryAfterMs: number) {
    super();
    this.code = rateLimitedSignInCode(retryAfterMs);
  }
}

class SignInSuspended extends CredentialsSignin {
  override code = ACCOUNT_SUSPENDED_CODE;
}

export async function authorizeCredentials(credentials: unknown, request: Request) {
  try {
    return await authorizePasswordLogin(credentials, request.headers);
  } catch (error) {
    if (error instanceof LoginRateLimited) throw new SignInRateLimited(error.retryAfterMs);
    if (error instanceof AccountSuspended) throw new SignInSuspended();
    throw error;
  }
}
