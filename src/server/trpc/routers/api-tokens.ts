import { z } from 'zod';
import { AppError } from '@/server/lib/app-error';
import { createTRPCRouter, protectedProcedure } from '../init';
import { isApiEnabled, MAX_API_TOKENS_PER_USER, newApiToken } from '../../lib/api-tokens';

/** The expiry choices Settings offers, in days; null never expires. */
export const API_TOKEN_EXPIRY_DAYS = [7, 30, 90, 365] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

const tokenFields = {
  id: true,
  name: true,
  prefix: true,
  scope: true,
  expiresAt: true,
  lastUsedAt: true,
  createdAt: true,
} as const;

/** The signed-in person's personal API tokens (#426), managed in Settings. */
export const apiTokensRouter = createTRPCRouter({
  list: protectedProcedure.query(async ({ ctx }) => {
    const tokens = await ctx.db.apiToken.findMany({
      where: { userId: ctx.user.id },
      orderBy: { createdAt: 'desc' },
      select: tokenFields,
    });
    return { tokens, apiEnabled: await isApiEnabled(ctx.db) };
  }),

  /** Makes a token and returns it, the only time it can be read. */
  create: protectedProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(100),
        scope: z.enum(['READ', 'WRITE']),
        expiresInDays: z
          .number()
          .int()
          .refine((days) => (API_TOKEN_EXPIRY_DAYS as readonly number[]).includes(days))
          .nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // An admin viewing as someone mustn't leave with a key to their account
      if (ctx.impersonating) {
        throw new AppError('FORBIDDEN', 'apiTokenImpersonating');
      }
      if (!(await isApiEnabled(ctx.db))) {
        throw new AppError('PRECONDITION_FAILED', 'apiDisabled');
      }
      const count = await ctx.db.apiToken.count({ where: { userId: ctx.user.id } });
      if (count >= MAX_API_TOKENS_PER_USER) {
        throw new AppError('BAD_REQUEST', 'apiTokenLimit', { max: MAX_API_TOKENS_PER_USER });
      }

      const { token, tokenHash, prefix } = newApiToken();
      const created = await ctx.db.apiToken.create({
        data: {
          userId: ctx.user.id,
          name: input.name,
          tokenHash,
          prefix,
          scope: input.scope,
          expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * DAY_MS) : null,
        },
        select: tokenFields,
      });
      return { ...created, token };
    }),

  revoke: protectedProcedure.input(z.object({ tokenId: z.string() })).mutation(async ({ ctx, input }) => {
    const { count } = await ctx.db.apiToken.deleteMany({ where: { id: input.tokenId, userId: ctx.user.id } });
    if (count === 0) {
      throw new AppError('NOT_FOUND');
    }
    return { revoked: true };
  }),
});
