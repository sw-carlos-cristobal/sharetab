/**
 * The REST API (#426): `/api/v1/…` with `Authorization: Bearer st_…`, for scripts and other
 * self-hosted tools. Each route calls the app's own tRPC procedure as the token's owner
 * (createApiContext), so the API has the same zod checks, permissions and locks as the app; this
 * file only turns REST into procedure calls and their results into a stable JSON shape. Amounts are
 * integer cents, as everywhere in ShareTab. README "REST API" documents the routes.
 */

import { createHash } from 'crypto';
import { TRPCError, getTRPCErrorFromUnknown } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { appRouter } from '@/server/trpc/router';
import { createApiContext } from '@/server/trpc/init';
import { AppError, userErrorMessage } from '@/server/lib/app-error';
import { authenticateApiToken, bearerToken, isApiEnabled, type ApiPrincipal } from '@/server/lib/api-tokens';
import { checkRateLimit, parsePositiveInt, peekRateLimit } from '@/server/lib/rate-limit';
import { getClientIp } from '@/server/lib/client-ip';
import { readBodyUpTo } from '@/server/lib/request-body';
import { logger } from '@/server/lib/logger';
import { LOCALE_HEADER, localeFromHeader } from '@/lib/locale-header';
import { MAX_MONEY_CENTS, currencyStep } from '@/lib/money';
import { equalSplitShares } from '@/lib/expense-split';
import type { Locale } from '@/i18n/routing';

const MAX_BODY_BYTES = 64 * 1024;
const MINUTE_MS = 60 * 1000;
/** Requests one token may make a minute. */
const requestsPerToken = () => parsePositiveInt(process.env.API_RATE_LIMIT_MAX, 120);
/** Requests with a bad or missing token one client IP may make a minute. */
const FAILED_AUTH_PER_IP = 30;
/** How long an Idempotency-Key is remembered. */
const IDEMPOTENCY_TTL_MS = 24 * 60 * MINUTE_MS;

type Caller = ReturnType<typeof appRouter.createCaller>;

type Ctx = {
  caller: Caller;
  principal: ApiPrincipal;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
};

type Result = { status: number; body: unknown };

// ─── Input ─────────────────────────────────────────────────

const id = z.string().min(1).max(100);
const cents = z.number().int().positive().max(MAX_MONEY_CENTS);
const currency = z
  .string()
  .regex(/^[a-zA-Z]{3}$/)
  .transform((c) => c.toUpperCase());
// A day is stored at noon UTC, so it shows as that day in every time zone
const date = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })])
  .transform((value) => (value.length === 10 ? new Date(`${value}T12:00:00.000Z`) : new Date(value)).toISOString());

const split = z.discriminatedUnion('mode', [
  // Equally among these people; when left out, the whole group on create, the expense's people on edit
  z.object({ mode: z.literal('equal'), userIds: z.array(id).min(1).max(200).optional() }),
  z.object({
    mode: z.literal('exact'),
    shares: z
      .array(z.object({ userId: id, amount: z.number().int().nonnegative().max(MAX_MONEY_CENTS) }))
      .min(1)
      .max(200),
  }),
]);

const expenseCreateBody = z.strictObject({
  title: z.string().trim().min(1).max(200),
  amount: cents,
  currency: currency.optional(),
  date: date.optional(),
  description: z.string().max(1000).optional(),
  category: z.string().max(50).optional(),
  paidById: id.optional(),
  split: split.optional(),
});

const expenseUpdateBody = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    amount: cents.optional(),
    currency: currency.optional(),
    date: date.optional(),
    description: z.string().max(1000).optional(),
    category: z.string().max(50).optional(),
    paidById: id.optional(),
    split: split.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');

const paymentCreateBody = z.strictObject({
  toId: id,
  fromId: id.optional(),
  amount: cents,
  currency: currency.optional(),
  note: z.string().max(500).optional(),
});

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(200).optional(),
  search: z.string().trim().min(1).max(200).optional(),
});

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AppError('BAD_REQUEST', 'apiInvalidRequest', { detail: z.prettifyError(parsed.error) });
  }
  return parsed.data;
}

function queryObject(query: URLSearchParams): Record<string, string> {
  return Object.fromEntries(query.entries());
}

// ─── Output ────────────────────────────────────────────────
// Stable shapes, so the procedures' internals (Prisma rows) can change without breaking callers

type Row = Record<string, unknown>;

function member(m: {
  role: string;
  user: { id: string; name: string | null; email: string; isPlaceholder: boolean; placeholderName: string | null };
}) {
  return {
    id: m.user.id,
    name: m.user.placeholderName ?? m.user.name,
    email: m.user.isPlaceholder ? null : m.user.email,
    role: m.role,
    isPlaceholder: m.user.isPlaceholder,
  };
}

function expense(e: Row & { shares: { userId: string; amount: number; shares: number; percentage: number | null }[] }) {
  return {
    id: e.id,
    groupId: e.groupId,
    title: e.title,
    description: e.description ?? null,
    amount: e.amount,
    currency: e.currency,
    exchangeRate: e.exchangeRate,
    baseCurrencyAmount: e.baseCurrencyAmount ?? null,
    category: e.category ?? null,
    date: e.expenseDate,
    splitMode: e.splitMode,
    paidById: e.paidById,
    addedById: e.addedById,
    shares: e.shares.map((s) => ({ userId: s.userId, amount: s.amount, units: s.shares, percentage: s.percentage })),
    deletedAt: e.deletedAt ?? null,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

function payment(p: Row) {
  return {
    id: p.id,
    groupId: p.groupId,
    fromId: p.fromId,
    toId: p.toId,
    amount: p.amount,
    currency: p.currency,
    exchangeRate: p.exchangeRate,
    baseCurrencyAmount: p.baseCurrencyAmount ?? null,
    note: p.note ?? null,
    date: p.settledAt,
  };
}

// ─── Routes ────────────────────────────────────────────────

/** Splits an API split into the procedure's split mode and shares. */
function sharesFor(amount: number, expenseCurrency: string, chosen: z.output<typeof split>, defaultUserIds: string[]) {
  if (chosen.mode === 'exact') {
    return { splitMode: 'EXACT' as const, shares: chosen.shares };
  }
  const userIds = chosen.userIds ?? defaultUserIds;
  return { splitMode: 'EQUAL' as const, shares: equalSplitShares(amount, userIds, currencyStep(expenseCurrency)) };
}

const routes: {
  method: string;
  pattern: string;
  write?: boolean;
  idempotent?: boolean;
  run: (c: Ctx) => Promise<Result>;
}[] = [
  {
    method: 'GET',
    pattern: 'me',
    run: async ({ principal }) => ({
      status: 200,
      body: {
        id: principal.user.id,
        name: principal.user.name,
        email: principal.user.email,
        token: { id: principal.tokenId, scope: principal.scope },
      },
    }),
  },
  {
    method: 'GET',
    pattern: 'groups',
    run: async ({ caller }) => {
      const groups = await caller.groups.list();
      return {
        status: 200,
        body: {
          groups: groups.map((g) => ({
            id: g.id,
            name: g.name,
            emoji: g.emoji,
            currency: g.currency,
            memberCount: g.members.length,
            expenseCount: g._count.expenses,
            updatedAt: g.updatedAt,
          })),
        },
      };
    },
  },
  {
    method: 'GET',
    pattern: 'groups/:groupId',
    run: async ({ caller, params }) => {
      const g = await caller.groups.get({ groupId: params.groupId! });
      return {
        status: 200,
        body: {
          id: g.id,
          name: g.name,
          description: g.description,
          emoji: g.emoji,
          currency: g.currency,
          simplifyDebts: g.simplifyDebts,
          archived: g.archivedAt !== null,
          members: g.members.map(member),
          formerMembers: g.removedMembers.map(member),
          createdAt: g.createdAt,
          updatedAt: g.updatedAt,
        },
      };
    },
  },
  {
    method: 'GET',
    pattern: 'groups/:groupId/balances',
    run: async ({ caller, params }) => {
      const groupId = params.groupId!;
      const [group, { balances }, { debts }] = await Promise.all([
        caller.groups.get({ groupId }),
        caller.balances.getGroupBalances({ groupId }),
        caller.balances.getSimplifiedDebts({ groupId }),
      ]);
      return {
        status: 200,
        body: {
          currency: group.currency,
          balances,
          debts: debts.map((d) => ({ fromId: d.from, toId: d.to, amount: d.amount })),
        },
      };
    },
  },
  {
    method: 'GET',
    pattern: 'groups/:groupId/expenses',
    run: async ({ caller, params, query }) => {
      const q = parse(listQuery, queryObject(query));
      const page = await caller.expenses.list({
        groupId: params.groupId!,
        limit: q.limit,
        ...(q.cursor ? { cursor: q.cursor } : {}),
        ...(q.search ? { search: q.search } : {}),
      });
      return { status: 200, body: { expenses: page.expenses.map(expense), nextCursor: page.nextCursor ?? null } };
    },
  },
  {
    method: 'GET',
    pattern: 'groups/:groupId/expenses/:expenseId',
    run: async ({ caller, params }) => {
      const e = await caller.expenses.get({ groupId: params.groupId!, expenseId: params.expenseId! });
      return { status: 200, body: expense(e) };
    },
  },
  {
    method: 'POST',
    pattern: 'groups/:groupId/expenses',
    write: true,
    idempotent: true,
    run: async ({ caller, params, principal, body }) => {
      const groupId = params.groupId!;
      const input = parse(expenseCreateBody, body);
      const group = await caller.groups.get({ groupId });
      const expenseCurrency = input.currency ?? group.currency;
      const { splitMode, shares } = sharesFor(
        input.amount,
        expenseCurrency,
        input.split ?? { mode: 'equal' },
        group.members.map((m) => m.user.id),
      );
      const created = await caller.expenses.create({
        groupId,
        title: input.title,
        amount: input.amount,
        currency: expenseCurrency,
        paidById: input.paidById ?? principal.user.id,
        splitMode,
        shares,
        ...(input.date ? { expenseDate: input.date } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
      });
      return { status: 201, body: expense({ ...created, deletedAt: null }) };
    },
  },
  {
    method: 'PATCH',
    pattern: 'groups/:groupId/expenses/:expenseId',
    write: true,
    run: async ({ caller, params, body }) => {
      const groupId = params.groupId!;
      const expenseId = params.expenseId!;
      const input = parse(expenseUpdateBody, body);
      let splitFields = {};
      // The procedure needs the shares with a new amount; an amount alone keeps the expense's people, split equally
      if (input.split || input.amount !== undefined) {
        const existing = await caller.expenses.get({ groupId, expenseId });
        const amount = input.amount ?? existing.amount;
        const chosen = input.split ?? { mode: 'equal' as const };
        if (!input.split && existing.splitMode !== 'EQUAL') {
          throw new AppError('BAD_REQUEST', 'apiInvalidRequest', {
            detail: 'This expense is not split equally: send `split` with the new `amount`',
          });
        }
        splitFields = sharesFor(
          amount,
          input.currency ?? existing.currency,
          chosen,
          existing.shares.map((s) => s.userId),
        );
      }
      const updated = await caller.expenses.update({
        groupId,
        expenseId,
        ...splitFields,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.amount !== undefined ? { amount: input.amount } : {}),
        ...(input.currency !== undefined ? { currency: input.currency } : {}),
        ...(input.date !== undefined ? { expenseDate: input.date } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.paidById !== undefined ? { paidById: input.paidById } : {}),
      });
      return { status: 200, body: expense({ ...updated, deletedAt: null }) };
    },
  },
  {
    method: 'DELETE',
    pattern: 'groups/:groupId/expenses/:expenseId',
    write: true,
    run: async ({ caller, params }) => {
      await caller.expenses.delete({ groupId: params.groupId!, expenseId: params.expenseId! });
      return { status: 204, body: null };
    },
  },
  {
    method: 'GET',
    pattern: 'groups/:groupId/payments',
    run: async ({ caller, params, query }) => {
      const q = parse(listQuery.omit({ search: true }), queryObject(query));
      const page = await caller.settlements.list({
        groupId: params.groupId!,
        limit: q.limit,
        ...(q.cursor ? { cursor: q.cursor } : {}),
      });
      return { status: 200, body: { payments: page.items.map(payment), nextCursor: page.nextCursor ?? null } };
    },
  },
  {
    method: 'POST',
    pattern: 'groups/:groupId/payments',
    write: true,
    idempotent: true,
    run: async ({ caller, params, body }) => {
      const groupId = params.groupId!;
      const input = parse(paymentCreateBody, body);
      const paymentCurrency = input.currency ?? (await caller.groups.get({ groupId })).currency;
      const created = await caller.settlements.create({
        groupId,
        toId: input.toId,
        amount: input.amount,
        currency: paymentCurrency,
        ...(input.fromId ? { fromId: input.fromId } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      });
      return { status: 201, body: payment(created) };
    },
  },
];

function match(method: string, path: string[]) {
  let pathMatched = false;
  for (const route of routes) {
    const parts = route.pattern.split('/');
    if (parts.length !== path.length) continue;
    const params: Record<string, string> = {};
    const ok = parts.every((part, i) => {
      if (part.startsWith(':')) {
        params[part.slice(1)] = path[i]!;
        return true;
      }
      return part === path[i];
    });
    if (!ok) continue;
    pathMatched = true;
    if (route.method === method) return { route, params };
  }
  throw pathMatched
    ? new AppError('METHOD_NOT_SUPPORTED', 'apiMethodNotAllowed')
    : new AppError('NOT_FOUND', 'apiNotFound');
}

// ─── Idempotency ───────────────────────────────────────────

/**
 * Runs a create once per Idempotency-Key (#383): the key is reserved before the create, so a retry
 * while the first request runs is refused, and a retry after it gets the first answer. A request
 * that fails frees its key, so it can be retried with the same one.
 */
async function idempotent(tokenId: string, key: string, requestHash: string, run: () => Promise<Result>) {
  await db.apiIdempotencyKey.deleteMany({
    where: { tokenId, createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_TTL_MS) } },
  });
  let reservationId: string;
  try {
    reservationId = (await db.apiIdempotencyKey.create({ data: { tokenId, key, requestHash }, select: { id: true } }))
      .id;
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
    const stored = await db.apiIdempotencyKey.findUnique({ where: { tokenId_key: { tokenId, key } } });
    if (!stored) throw new AppError('CONFLICT', 'idempotencyKeyInProgress');
    if (stored.requestHash !== requestHash) throw new AppError('UNPROCESSABLE_CONTENT', 'idempotencyKeyReused');
    if (stored.status === null) throw new AppError('CONFLICT', 'idempotencyKeyInProgress');
    return { result: { status: stored.status, body: stored.response }, replayed: true };
  }

  try {
    const result = await run();
    // Stored as JSON, so dates read back as the strings they're sent as
    const response = JSON.parse(JSON.stringify(result.body)) as Prisma.InputJsonValue;
    await db.apiIdempotencyKey.update({ where: { id: reservationId }, data: { status: result.status, response } });
    return { result, replayed: false };
  } catch (error) {
    await db.apiIdempotencyKey.delete({ where: { id: reservationId } }).catch(() => undefined);
    throw error;
  }
}

// ─── Handler ───────────────────────────────────────────────

const NO_STORE = { 'Cache-Control': 'no-store' };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  if (status === 204) return new Response(null, { status, headers: { ...NO_STORE, ...headers } });
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function errorResponse(error: TRPCError, locale: Locale, headers: Record<string, string> = {}): Response {
  const status = getHTTPStatusCodeFromError(error);
  // An input the procedure refused that this file's schemas let through: say which field
  const issues =
    error.code === 'BAD_REQUEST' && error.cause instanceof Error && 'issues' in error.cause
      ? (error.cause as { issues: unknown }).issues
      : undefined;
  return json(
    status,
    {
      error: {
        code: error.code,
        key: error instanceof AppError ? error.messageKey : null,
        message: userErrorMessage(error, locale),
        ...(issues ? { issues } : {}),
      },
    },
    headers,
  );
}

function retryAfter(ms: number): Record<string, string> {
  return { 'Retry-After': String(Math.max(1, Math.ceil(ms / 1000))) };
}

export async function handleApiRequest(req: Request, path: string[]): Promise<Response> {
  const start = Date.now();
  const locale = localeFromHeader(req.headers.get(LOCALE_HEADER));
  const method = req.method.toUpperCase();
  let principal: ApiPrincipal | null = null;
  let response: Response;

  try {
    if (!(await isApiEnabled(db))) throw new AppError('FORBIDDEN', 'apiDisabled');

    // Bad tokens use up their IP's budget, so tokens can't be guessed at speed
    const ipKey = `api:auth-ip:${getClientIp(req.headers)}`;
    const ipBudget = peekRateLimit(ipKey, FAILED_AUTH_PER_IP);
    if (!ipBudget.allowed) {
      return errorResponse(new AppError('TOO_MANY_REQUESTS'), locale, retryAfter(ipBudget.retryAfterMs));
    }
    const token = bearerToken(req.headers.get('authorization'));
    principal = token ? await authenticateApiToken(db, token) : null;
    if (!principal) {
      checkRateLimit(ipKey, FAILED_AUTH_PER_IP, MINUTE_MS);
      return errorResponse(new AppError('UNAUTHORIZED', 'apiTokenInvalid'), locale, { 'WWW-Authenticate': 'Bearer' });
    }

    const limit = checkRateLimit(`api:token:${principal.tokenId}`, requestsPerToken(), MINUTE_MS);
    if (!limit.allowed) {
      return errorResponse(new AppError('TOO_MANY_REQUESTS'), locale, retryAfter(limit.retryAfterMs));
    }

    const { route, params } = match(method, path);
    if (route.write && principal.scope !== 'WRITE') throw new AppError('FORBIDDEN', 'apiTokenReadOnly');

    let body: unknown;
    let rawBody = '';
    if (method === 'POST' || method === 'PATCH') {
      const bytes = await readBodyUpTo(req, MAX_BODY_BYTES);
      if (!bytes) throw new AppError('PAYLOAD_TOO_LARGE');
      rawBody = new TextDecoder().decode(bytes);
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new AppError('BAD_REQUEST', 'apiInvalidJson');
      }
    }

    const caller = appRouter.createCaller(createApiContext(principal, req.headers, locale));
    const ctx: Ctx = { caller, principal, params, query: new URL(req.url).searchParams, body };

    const key = route.idempotent ? req.headers.get('idempotency-key') : null;
    if (key !== null) {
      if (key.length < 1 || key.length > 200) throw new AppError('BAD_REQUEST', 'idempotencyKeyInvalid');
      const requestHash = createHash('sha256')
        .update(`${method} ${path.join('/')}\n${rawBody}`)
        .digest('hex');
      const { result, replayed } = await idempotent(principal.tokenId, key, requestHash, () => route.run(ctx));
      response = json(result.status, result.body, replayed ? { 'Idempotent-Replayed': 'true' } : {});
    } else {
      const result = await route.run(ctx);
      response = json(result.status, result.body);
    }
  } catch (cause) {
    const error = getTRPCErrorFromUnknown(cause);
    if (error.code === 'INTERNAL_SERVER_ERROR') {
      logger.error('api.error', {
        method,
        path: path.join('/'),
        error: cause instanceof Error ? cause.message : 'Unknown',
      });
    }
    response = errorResponse(error, locale);
  }

  logger.info('api.request', {
    method,
    path: path.join('/'),
    status: response.status,
    tokenId: principal?.tokenId,
    userId: principal?.user.id,
    durationMs: Date.now() - start,
  });
  return response;
}
