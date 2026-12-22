import type { GoogleSignInError } from '@/server/lib/google-sign-in';
import type { OidcSignInError } from '@/server/lib/oidc-sign-in';

/** Translation keys under `auth.login.errors`. */
export type SignInErrorKey =
  | 'sessionActive'
  | 'emailMissing'
  | 'accountNotLinked'
  | 'accountExists'
  | 'emailUnverified'
  | 'adminEmailNotHosted'
  | 'registrationDisabled'
  | 'linkExpired'
  | 'accountSuspended'
  | 'tooManyLinks'
  | 'generic';

const OIDC_ERROR_KEYS: Record<OidcSignInError, SignInErrorKey> = {
  OidcSessionActive: 'sessionActive',
  OidcEmailMissing: 'emailMissing',
  OidcAccountNotLinked: 'accountNotLinked',
  OidcRegistrationDisabled: 'registrationDisabled',
};

const GOOGLE_ERROR_KEYS: Record<GoogleSignInError, SignInErrorKey> = {
  GoogleSessionActive: 'sessionActive',
  GoogleAccountExists: 'accountExists',
  GoogleRegistrationDisabled: 'registrationDisabled',
  // Trying again can't help with either, so neither gets the generic message.
  // Decided before the account-exists check, so it says nothing about which accounts exist.
  GoogleEmailUnverified: 'emailUnverified',
  // The message doesn't mention the admin rule (the code in the URL does,
  // only until the admin account exists); the README explains it.
  GoogleAdminEmailNotHosted: 'adminEmailNotHosted',
};

// A Map, not an object lookup: the code comes from the URL, and keys like
// `constructor` must not resolve to Object.prototype members.
const ERROR_KEYS = new Map<string, SignInErrorKey>([
  ...Object.entries(OIDC_ERROR_KEYS),
  ...Object.entries(GOOGLE_ERROR_KEYS),
  // Auth.js' own client-safe error codes
  ['OAuthAccountNotLinked', 'accountNotLinked'],
  ['Verification', 'linkExpired'],
  // Ours, for any provider (suspended-sign-in.ts) and for magic links (magic-link-sign-in.ts)
  ['AccountSuspended', 'accountSuspended'],
  ['MagicLinkRateLimited', 'tooManyLinks'],
]);

/**
 * Maps the `?error=` code on the login page (ours from the OIDC or Google
 * signIn callback, or Auth.js' own) to a translation key.
 */
export function getSignInErrorKey(code: string | null): SignInErrorKey | null {
  if (!code) return null;
  return ERROR_KEYS.get(code) ?? 'generic';
}
