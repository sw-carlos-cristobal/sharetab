import { randomBytes } from 'crypto';

/**
 * A token that gives whoever holds it access: a group invite, a registration invite code, a split
 * or claim session's share link, or a guest receipt's id. 256 random bits as 43 URL-safe
 * characters. The schema sets no default for these columns, so a create that forgets one
 * doesn't compile: a cuid, the default elsewhere, is unique but guessable.
 */
export function newShareToken(): string {
  return randomBytes(32).toString('base64url');
}
