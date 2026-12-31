/**
 * Personal API tokens (#426). A token is `st_` plus 256 random bits (43 URL-safe characters);
 * only its SHA-256 hash is stored, so a database leak gives no working tokens, and it's shown
 * once, when it's made. `prefix` (its first characters) is stored so the owner can tell their
 * tokens apart. A token acts as its owner with their group permissions; a READ token only
 * reaches the API's GET routes (src/server/api/v1.ts).
 */

import { createHash, randomBytes } from 'crypto';
import type { ApiTokenScope, PrismaClient } from '@/generated/prisma/client';
import { parseBooleanValue } from './env';
import { logger } from './logger';

export const API_TOKEN_PREFIX = 'st_';
/** Characters of a token kept in `ApiToken.prefix`: `st_` and 8 more, too few to guess the rest. */
const DISPLAY_PREFIX_LENGTH = API_TOKEN_PREFIX.length + 8;
/** Tokens one account can have at once. */
export const MAX_API_TOKENS_PER_USER = 20;
/** `lastUsedAt` is written at most this often per token, not on every request. */
const LAST_USED_RESOLUTION_MS = 60 * 1000;
const TOKEN_PATTERN = /^st_[A-Za-z0-9_-]{43}$/;

export function newApiToken(): { token: string; tokenHash: string; prefix: string } {
  const token = API_TOKEN_PREFIX + randomBytes(32).toString('base64url');
  return { token, tokenHash: hashApiToken(token), prefix: token.slice(0, DISPLAY_PREFIX_LENGTH) };
}

export function hashApiToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The token in an `Authorization: Bearer …` header, or null when there's none or it can't be one. */
export function bearerToken(authorization: string | null): string | null {
  const match = authorization?.match(/^Bearer\s+(\S+)\s*$/i);
  const token = match?.[1];
  return token && TOKEN_PATTERN.test(token) ? token : null;
}

export type ApiPrincipal = {
  tokenId: string;
  scope: ApiTokenScope;
  user: { id: string; name: string | null; email: string; locale: string };
};

/**
 * The token's owner, or null when the token is unknown, expired, or its owner can't use ShareTab
 * (suspended, deleted, or a placeholder). All of these answer the same, so a caller can't tell
 * a revoked token from one that never existed.
 */
export async function authenticateApiToken(db: PrismaClient, token: string): Promise<ApiPrincipal | null> {
  const row = await db.apiToken.findUnique({
    where: { tokenHash: hashApiToken(token) },
    select: {
      id: true,
      scope: true,
      expiresAt: true,
      lastUsedAt: true,
      user: { select: { id: true, name: true, email: true, locale: true, suspendedAt: true, isPlaceholder: true } },
    },
  });
  if (!row) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return null;
  if (row.user.suspendedAt || row.user.isPlaceholder) return null;

  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS) {
    // Not awaited: a failed write mustn't fail the request it records
    db.apiToken.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } }).catch((error: unknown) => {
      logger.warn('api.token_touch_failed', {
        tokenId: row.id,
        error: error instanceof Error ? error.message : 'Unknown',
      });
    });
  }

  const { id, name, email, locale } = row.user;
  return { tokenId: row.id, scope: row.scope, user: { id, name, email, locale } };
}

// ─── Admin switch ──────────────────────────────────────────

/** SystemSetting key for the admin "API" toggle. */
export const API_SETTING_KEY = 'apiEnabled';
// Checked on every API request, so cached for a few seconds; saving updates the cache at once.
// Kept on globalThis so every route bundle in the process shares one cache.
const CACHE_TTL_MS = 10_000;

interface ApiSettingState {
  cached?: { enabled: boolean; expiresAt: number };
  generation: number;
  warnedInvalidEnv?: boolean;
}

const holder = globalThis as unknown as { apiSettingState?: ApiSettingState };

function state(): ApiSettingState {
  holder.apiSettingState ??= { generation: 0 };
  return holder.apiSettingState;
}

/** DISABLE_API=true turns the API off for the whole deployment, whatever the admin toggle says. */
export function isApiForcedOff(): boolean {
  const raw = process.env.DISABLE_API;
  const parsed = parseBooleanValue(raw);
  const s = state();
  if (parsed === null && raw?.trim() && !s.warnedInvalidEnv) {
    s.warnedInvalidEnv = true;
    logger.warn('api.invalidEnv', {
      message: 'DISABLE_API must be true/false, 1/0, yes/no or on/off; ignoring it, so the admin toggle applies.',
      value: raw,
    });
  }
  return parsed === true;
}

/** The admin toggle's saved value: on unless the stored value is "false". */
export async function readApiSetting(db: PrismaClient): Promise<boolean> {
  const s = state();
  if (s.cached && Date.now() < s.cached.expiresAt) return s.cached.enabled;
  const generation = s.generation;
  const setting = await db.systemSetting.findUnique({ where: { key: API_SETTING_KEY }, select: { value: true } });
  const enabled = setting?.value !== 'false';
  if (s.generation === generation) s.cached = { enabled, expiresAt: Date.now() + CACHE_TTL_MS };
  return enabled;
}

export async function saveApiSetting(db: PrismaClient, enabled: boolean): Promise<void> {
  await db.systemSetting.upsert({
    where: { key: API_SETTING_KEY },
    update: { value: String(enabled) },
    create: { key: API_SETTING_KEY, value: String(enabled) },
  });
  const s = state();
  s.generation += 1;
  s.cached = { enabled, expiresAt: Date.now() + CACHE_TTL_MS };
}

export async function isApiEnabled(db: PrismaClient): Promise<boolean> {
  return !isApiForcedOff() && (await readApiSetting(db));
}

/** Clears the cached setting and warning state — for tests only. */
export function _resetApiSettingCache(): void {
  delete holder.apiSettingState;
}
