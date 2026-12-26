import { z } from 'zod';
import { AppError } from '@/server/lib/app-error';
import { createTRPCRouter, groupMemberProcedure } from '../init';
import { SplitMode, type Expense, type Prisma } from '@/generated/prisma/client';
import { getExchangeRate, convertCents, exchangeRateSchema, requireWholeUnits } from '../../lib/exchange-rates';
import { MAX_MONEY_CENTS, currencyStep } from '@/lib/money';
import { stripUndefined } from '../../lib/strip-undefined';
import { loadGroupBalances, lockActiveGroup } from '../../lib/group-balances';
import { computeBalances, type Expense as BalanceExpense } from '../../lib/balance-calculator';
import { notDeleted, onlyDeleted } from '../../lib/soft-delete';

const expenseShareSchema = z.object({
  userId: z.string(),
  amount: z.number().int().nonnegative().max(MAX_MONEY_CENTS),
  shares: z.number().int().optional(),
  percentage: z.number().int().optional(),
});

const expenseSharesArraySchema = z
  .array(expenseShareSchema)
  .min(1)
  .refine((shares) => new Set(shares.map((s) => s.userId)).size === shares.length, {
    message: 'Duplicate user in shares',
  });

// Prisma's `contains` becomes `ILIKE '%' || term || '%'` with the term as given, so
// escape LIKE's pattern characters for a search to match them literally (#479).
function escapeLikePattern(term: string) {
  return term.replace(/[\\%_]/g, '\\$&');
}

// expenses.list's cursor carries the first unseen expense's sort values rather than its
// id, so the next page doesn't depend on that expense still existing or keeping its date:
// looking it up by id ended the history when it was deleted and skipped expenses when it
// was re-dated (#478).
type ExpenseCursor = { expenseDate: Date; id: string };

const expenseCursorSchema = z.tuple([z.iso.datetime(), z.string().min(1)]);

function encodeExpenseCursor({ expenseDate, id }: ExpenseCursor) {
  return Buffer.from(JSON.stringify([expenseDate.toISOString(), id])).toString('base64url');
}

function decodeExpenseCursor(token: string): ExpenseCursor | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const parsed = expenseCursorSchema.safeParse(value);
  return parsed.success ? { expenseDate: new Date(parsed.data[0]), id: parsed.data[1] } : null;
}

// Who may delete an expense, and so restore it (#327)
function mayRemoveExpense(
  membership: { role: string },
  userId: string,
  expense: Pick<Expense, 'paidById' | 'addedById'>,
) {
  const isOwnerOrAdmin = membership.role === 'OWNER' || membership.role === 'ADMIN';
  return isOwnerOrAdmin || expense.paidById === userId || expense.addedById === userId;
}

/**
 * Refuse restoring a deleted expense that would give someone no longer in the group a
 * balance to settle. Restoring puts its balances back, as creating it would, and a new
 * expense can't name someone removed (#284, #323). But a deletion can leave a removed
 * person with a balance that the restore would settle (they were removed at zero, then an
 * old expense was deleted), so, as with a payment (settlementRemovedMemberOverpaid), it
 * may go ahead when it only moves their balance toward zero without crossing it (someone
 * with no membership row at all counts as former here, where a payment with them is refused
 * outright, as create does). Checked after the group lock, as create checks its people
 * (#279); two such checked writes at once (two restores, or a restore and a payment recorded
 * or restored) can each pass, as two such payments can: each reads the balances under the
 * shared group lock.
 */
async function requireRestorableFor(tx: Prisma.TransactionClient, groupId: string, expense: BalanceExpense) {
  const people = [...new Set([expense.paidById, ...expense.shares.map((s) => s.userId)])];
  const current = await tx.groupMember.findMany({
    where: { groupId, userId: { in: people }, removedAt: null },
    select: { userId: true },
  });
  const currentIds = new Set(current.map((m) => m.userId));
  const former = people.filter((userId) => !currentIds.has(userId));
  if (former.length === 0) {
    return;
  }

  // The group's balances while this expense is still deleted, and what it adds to them
  const balances = await loadGroupBalances(tx, groupId);
  const net = (userId: string) => balances.find((b) => b.userId === userId)?.net ?? 0;
  // Converted in steps of the group's currency, as loadGroupBalances does (#335)
  const group = await tx.group.findUnique({ where: { id: groupId }, select: { currency: true } });
  const added = computeBalances([expense], [], currencyStep(group?.currency));
  const change = (userId: string) => added.find((b) => b.userId === userId)?.net ?? 0;
  const blocked = former.find((userId) => {
    const before = net(userId);
    const after = before + change(userId);
    return Math.abs(after) > Math.abs(before) || Math.sign(after) * Math.sign(before) < 0;
  });
  if (blocked === undefined) {
    return;
  }
  const user = await tx.user.findUnique({ where: { id: blocked }, select: { name: true, placeholderName: true } });
  const name = user?.placeholderName ?? user?.name;
  throw name
    ? new AppError('BAD_REQUEST', 'restoreExpenseFormerMember', { name })
    : new AppError('BAD_REQUEST', 'restoreExpenseFormerMemberUnnamed');
}

export const expensesRouter = createTRPCRouter({
  list: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        cursor: z
          .string()
          .max(200)
          .transform((token, ctx) => {
            const cursor = decodeExpenseCursor(token);
            if (!cursor) {
              ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
              return z.NEVER;
            }
            return cursor;
          })
          .optional(),
        // PostgreSQL text can't hold a NUL byte, so the query would fail with a 500.
        search: z
          .string()
          .trim()
          .max(1000)
          .refine((search) => !search.includes('\0'), 'Search contains a NUL byte')
          .optional(),
        limit: z.number().int().min(1).max(100).default(20),
        // The group page's Deleted section lists only deleted expenses (#327)
        deleted: z.boolean().default(false),
      }),
    )
    .query(async ({ ctx, input }) => {
      const pattern = input.search ? escapeLikePattern(input.search) : undefined;
      const { cursor } = input;
      const filters = [
        ...(pattern
          ? [
              {
                OR: [
                  { title: { contains: pattern, mode: 'insensitive' as const } },
                  { description: { contains: pattern, mode: 'insensitive' as const } },
                ],
              },
            ]
          : []),
        // The cursor's own expense comes first on its page: it wasn't shown yet.
        ...(cursor
          ? [
              {
                OR: [
                  { expenseDate: { lt: cursor.expenseDate } },
                  { expenseDate: cursor.expenseDate, id: { lte: cursor.id } },
                ],
              },
            ]
          : []),
      ];
      const expenses = await ctx.db.expense.findMany({
        where: {
          groupId: input.groupId,
          ...(input.deleted ? onlyDeleted : notDeleted),
          ...(filters.length > 0 ? { AND: filters } : {}),
        },
        take: input.limit + 1,
        orderBy: [{ expenseDate: 'desc' }, { id: 'desc' }],
        include: {
          paidBy: { select: { id: true, name: true, email: true, image: true } },
          deletedBy: { select: { id: true, name: true } },
          shares: {
            include: { user: { select: { id: true, name: true, email: true, image: true } } },
          },
        },
      });

      // The extra row fetched is the first unseen one.
      const next = expenses.length > input.limit ? expenses.pop() : undefined;
      return { expenses, nextCursor: next ? encodeExpenseCursor(next) : undefined };
    }),

  get: groupMemberProcedure
    .input(z.object({ groupId: z.string(), expenseId: z.string() }))
    .query(async ({ ctx, input }) => {
      const expense = await ctx.db.expense.findUnique({
        where: { id: input.expenseId },
        include: {
          paidBy: { select: { id: true, name: true, email: true, image: true } },
          addedBy: { select: { id: true, name: true, email: true, image: true } },
          // A deleted expense is still returned, so its page can say so and offer Restore (#327)
          deletedBy: { select: { id: true, name: true } },
          shares: {
            include: { user: { select: { id: true, name: true, email: true, image: true } } },
          },
        },
      });
      if (!expense || expense.groupId !== input.groupId) {
        throw new AppError('NOT_FOUND');
      }
      return expense;
    }),

  create: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        title: z.string().min(1).max(200),
        description: z.string().max(1000).optional(),
        amount: z.number().int().positive().max(MAX_MONEY_CENTS),
        currency: z
          .string()
          .length(3)
          .regex(/^[a-zA-Z]{3}$/)
          .transform((c) => c.toUpperCase())
          .default('USD'),
        exchangeRate: exchangeRateSchema.optional(), // manual override
        category: z.string().max(50).optional(),
        expenseDate: z.string().datetime().optional(),
        paidById: z.string(),
        splitMode: z.nativeEnum(SplitMode),
        shares: expenseSharesArraySchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Refuse an archived group before the checks and rate lookup below;
      // lockActiveGroup in the transaction is the check that holds (#289)
      const group = await ctx.db.group.findUnique({
        where: { id: input.groupId },
        select: { archivedAt: true, currency: true },
      });
      if (group?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedAddExpense');
      }

      // Validate shares sum equals total (in expense's original currency)
      const sharesSum = input.shares.reduce((sum, s) => sum + s.amount, 0);
      if (sharesSum !== input.amount) {
        throw new AppError('BAD_REQUEST', 'sharesSumMismatch', { sum: sharesSum, amount: input.amount });
      }
      requireWholeUnits(input.currency, [input.amount, ...input.shares.map((s) => s.amount)]);

      // Currency conversion: compute base currency amount if currencies differ
      let exchangeRate: number | null = null;
      let baseCurrencyAmount: number | null = null;

      const groupCurrency = group?.currency ?? 'USD';
      if (input.currency.toUpperCase() !== groupCurrency.toUpperCase()) {
        if (input.exchangeRate) {
          // Manual override
          exchangeRate = input.exchangeRate;
        } else {
          // Auto-fetch from frankfurter.app
          const dateStr = input.expenseDate
            ? input.expenseDate.slice(0, 10) // YYYY-MM-DD from ISO string
            : undefined;
          exchangeRate = await getExchangeRate(input.currency, groupCurrency, dateStr);
        }

        if (exchangeRate === null) {
          throw new AppError('BAD_REQUEST', 'exchangeRateUnavailable');
        }

        baseCurrencyAmount = convertCents(input.amount, exchangeRate, groupCurrency);
      }

      const expense = await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedAddExpense', group?.currency);

        // Validate paidById is a member of the group (after the lock, so someone
        // leaving meanwhile is either gone or waits for this, #279). Someone
        // removed from the group isn't (#284, #323).
        const paidByMember = await tx.groupMember.findFirst({
          where: { groupId: input.groupId, userId: input.paidById, removedAt: null },
        });
        if (!paidByMember) {
          throw new AppError('BAD_REQUEST', 'paidByNotMember');
        }

        // Validate all share userIds are group members
        const shareUserIds = input.shares.map((s) => s.userId);
        const memberCount = await tx.groupMember.count({
          where: { groupId: input.groupId, userId: { in: shareUserIds }, removedAt: null },
        });
        if (memberCount !== new Set(shareUserIds).size) {
          throw new AppError('BAD_REQUEST', 'shareUsersNotMembers');
        }

        const created = await tx.expense.create({
          data: {
            groupId: input.groupId,
            title: input.title,
            ...(input.description !== undefined ? { description: input.description } : {}),
            amount: input.amount,
            currency: input.currency,
            exchangeRate: exchangeRate ?? 1.0,
            baseCurrencyAmount,
            ...(input.category !== undefined ? { category: input.category } : {}),
            expenseDate: input.expenseDate ? new Date(input.expenseDate) : new Date(),
            paidById: input.paidById,
            addedById: ctx.user.id,
            splitMode: input.splitMode,
            shares: {
              create: input.shares.map((s) => ({
                userId: s.userId,
                amount: s.amount,
                shares: s.shares ?? 1,
                ...(s.percentage !== undefined ? { percentage: s.percentage } : {}),
              })),
            },
          },
          include: {
            shares: true,
          },
        });

        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_CREATED',
            entityId: created.id,
            metadata: { title: input.title, amount: input.amount },
          },
        });

        return created;
      });

      return expense;
    }),

  update: groupMemberProcedure
    .input(
      z
        .object({
          groupId: z.string(),
          expenseId: z.string(),
          title: z.string().min(1).max(200).optional(),
          description: z.string().max(1000).optional(),
          amount: z.number().int().positive().max(MAX_MONEY_CENTS).optional(),
          currency: z
            .string()
            .length(3)
            .regex(/^[a-zA-Z]{3}$/)
            .transform((c) => c.toUpperCase())
            .optional(),
          exchangeRate: exchangeRateSchema.optional(), // manual override
          category: z.string().max(50).optional(),
          expenseDate: z.string().datetime().optional(),
          paidById: z.string().optional(),
          splitMode: z.nativeEnum(SplitMode).optional(),
          shares: expenseSharesArraySchema.optional(),
          // The updatedAt of the expense the edit was made from (#413). The edit page sends every
          // field, so a save made from an older expense would undo the changes since; it's refused
          // instead. Not checked when left out.
          expectedUpdatedAt: z.string().datetime().optional(),
        })
        .refine((data) => !data.amount || data.shares, {
          message: 'Shares are required when updating the amount',
          path: ['shares'],
        }),
    )
    .mutation(async ({ ctx, input }) => {
      // Refuse an archived group before the checks and rate lookup below;
      // lockActiveGroup in the transaction is the check that holds (#289)
      const groupCheck = await ctx.db.group.findUnique({
        where: { id: input.groupId },
        select: { archivedAt: true, currency: true },
      });
      if (groupCheck?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedEditExpense');
      }

      const existing = await ctx.db.expense.findUnique({
        where: { id: input.expenseId },
      });
      if (!existing || existing.groupId !== input.groupId) {
        throw new AppError('NOT_FOUND');
      }
      if (existing.deletedAt) {
        throw new AppError('BAD_REQUEST', 'editDeletedExpense');
      }

      const isOwnerOrAdmin = ctx.membership.role === 'OWNER' || ctx.membership.role === 'ADMIN';
      const isCreatorOrPayer = existing.paidById === ctx.user.id || existing.addedById === ctx.user.id;
      if (!isOwnerOrAdmin && !isCreatorOrPayer) {
        throw new AppError('FORBIDDEN', 'onlyCreatorEditsExpense');
      }

      const {
        groupId,
        expenseId,
        shares,
        currency: inputCurrency,
        exchangeRate: inputExchangeRate,
        expectedUpdatedAt,
        ...data
      } = input;

      // Before the checks below, which compare the edit with the expense as it is now;
      // the same check under the row lock is the one that holds (#413)
      const requireUnchanged = (updatedAt: Date) => {
        if (expectedUpdatedAt !== undefined && updatedAt.getTime() !== Date.parse(expectedUpdatedAt)) {
          throw new AppError('CONFLICT', 'expenseChangedElsewhere');
        }
      };
      requireUnchanged(existing.updatedAt);

      if (shares) {
        const expectedAmount = data.amount ?? existing.amount;
        const sharesSum = shares.reduce((sum, s) => sum + s.amount, 0);
        if (sharesSum !== expectedAmount) {
          throw new AppError('BAD_REQUEST', 'sharesSumMismatch', { sum: sharesSum, amount: expectedAmount });
        }
      }

      // Recompute currency conversion if currency or amount changed
      const effectiveCurrency = inputCurrency ?? existing.currency;
      const effectiveAmount = data.amount ?? existing.amount;
      // In the currency the expense will have. An edit that sends no amount, shares or currency
      // doesn't check them, so one saved before #335 keeps them through an edit of its other fields
      // (the edit page always sends the amount and shares, in whole units); a converted one's
      // group-currency amount is still recomputed below, in whole units
      if (data.amount !== undefined || inputCurrency !== undefined || shares) {
        requireWholeUnits(effectiveCurrency, [effectiveAmount, ...(shares ?? []).map((s) => s.amount)]);
      }
      const groupCurrency = groupCheck?.currency ?? 'USD';
      let newExchangeRate: number | null = existing.exchangeRate;
      let newBaseCurrencyAmount: number | null = existing.baseCurrencyAmount;

      if (effectiveCurrency.toUpperCase() !== groupCurrency.toUpperCase()) {
        if (inputExchangeRate) {
          newExchangeRate = inputExchangeRate;
        } else if (inputCurrency || data.amount || data.expenseDate) {
          // Currency, amount, or date changed -- re-fetch rate
          const dateStr = (data.expenseDate ?? existing.expenseDate.toISOString()).slice(0, 10);
          const fetched = await getExchangeRate(effectiveCurrency, groupCurrency, dateStr);
          if (fetched === null) {
            throw new AppError('BAD_REQUEST', 'exchangeRateUnavailable');
          }
          newExchangeRate = fetched;
        }
        newBaseCurrencyAmount = newExchangeRate ? convertCents(effectiveAmount, newExchangeRate, groupCurrency) : null;
      } else {
        // Same currency as group -- clear conversion fields
        newExchangeRate = 1.0;
        newBaseCurrencyAmount = null;
      }

      const expense = await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, groupId, 'archivedEditExpense');

        // Validate a new payer and the shares' people are members (after the lock,
        // so someone leaving meanwhile is either gone or waits for this, #279).
        // Someone removed from the group stays in the part they had in this
        // expense, so editing it keeps that part theirs instead of moving it onto
        // someone else, but isn't put in a part they didn't have (#284, #323). Who has
        // which part is read under the expense's row lock, so two edits at once
        // can't each check against what the other is replacing, and a delete (#327)
        // or an edit (#413) that got in first is seen.
        const [stored] = await tx.$queryRaw<{ paidById: string; deletedAt: Date | null; updatedAt: Date }[]>`
          SELECT "paidById", "deletedAt", "updatedAt" FROM "Expense" WHERE "id" = ${expenseId} FOR NO KEY UPDATE`;
        if (stored?.deletedAt) {
          throw new AppError('BAD_REQUEST', 'editDeletedExpense');
        }
        if (stored) {
          requireUnchanged(stored.updatedAt);
        }
        const storedShareIds = (await tx.expenseShare.findMany({ where: { expenseId }, select: { userId: true } })).map(
          (s) => s.userId,
        );
        if (input.paidById) {
          const paidByMember = await tx.groupMember.findFirst({
            where: {
              groupId,
              userId: input.paidById,
              ...(input.paidById === stored?.paidById ? {} : { removedAt: null }),
            },
          });
          if (!paidByMember) {
            throw new AppError('BAD_REQUEST', 'paidByNotMember');
          }
        }
        if (shares) {
          const shareUserIds = shares.map((s) => s.userId);
          const memberCount = await tx.groupMember.count({
            where: {
              groupId,
              userId: { in: shareUserIds },
              OR: [{ removedAt: null }, { userId: { in: storedShareIds } }],
            },
          });
          if (memberCount !== new Set(shareUserIds).size) {
            throw new AppError('BAD_REQUEST', 'shareUsersNotMembers');
          }
        }

        if (shares) {
          await tx.expenseShare.deleteMany({ where: { expenseId } });
          await tx.expenseShare.createMany({
            data: shares.map((s) => ({
              expenseId,
              userId: s.userId,
              amount: s.amount,
              shares: s.shares ?? 1,
              ...(s.percentage !== undefined ? { percentage: s.percentage } : {}),
            })),
          });
        }

        const updated = await tx.expense.update({
          where: { id: expenseId },
          data: {
            ...stripUndefined(data),
            ...(inputCurrency ? { currency: inputCurrency } : {}),
            exchangeRate: newExchangeRate ?? 1.0,
            baseCurrencyAmount: newBaseCurrencyAmount,
            ...(data.expenseDate ? { expenseDate: new Date(data.expenseDate) } : {}),
          },
          include: { shares: true },
        });

        await tx.activityLog.create({
          data: {
            groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_UPDATED',
            entityId: expenseId,
          },
        });

        return updated;
      });

      return expense;
    }),

  delete: groupMemberProcedure
    .input(z.object({ groupId: z.string(), expenseId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const groupCheck = await ctx.db.group.findUnique({
        where: { id: input.groupId },
        select: { archivedAt: true },
      });
      if (groupCheck?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedDeleteExpense');
      }

      const expense = await ctx.db.expense.findUnique({
        where: { id: input.expenseId },
      });
      if (!expense || expense.groupId !== input.groupId || expense.deletedAt) {
        throw new AppError('NOT_FOUND');
      }

      if (!mayRemoveExpense(ctx.membership, ctx.user.id, expense)) {
        throw new AppError('FORBIDDEN', 'onlyCreatorDeletesExpense');
      }

      await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedDeleteExpense');
        // Marked deleted, not removed, so it can be restored (#327). Only while it isn't
        // already, so one someone else deleted in the meantime is NOT_FOUND.
        const { count } = await tx.expense.updateMany({
          where: { id: input.expenseId, groupId: input.groupId, ...notDeleted },
          data: { deletedAt: new Date(), deletedById: ctx.user.id },
        });
        if (count === 0) {
          throw new AppError('NOT_FOUND');
        }

        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_DELETED',
            entityId: input.expenseId,
            metadata: { title: expense.title, amount: expense.amount },
          },
        });
      });

      return { success: true };
    }),

  // Brings a deleted expense back as it was (#327): its shares and receipt were kept
  restore: groupMemberProcedure
    .input(z.object({ groupId: z.string(), expenseId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const groupCheck = await ctx.db.group.findUnique({
        where: { id: input.groupId },
        select: { archivedAt: true },
      });
      if (groupCheck?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedRestoreExpense');
      }

      const expense = await ctx.db.expense.findUnique({
        where: { id: input.expenseId },
      });
      if (!expense || expense.groupId !== input.groupId) {
        throw new AppError('NOT_FOUND');
      }
      if (!expense.deletedAt) {
        throw new AppError('BAD_REQUEST', 'expenseNotDeleted');
      }
      if (!mayRemoveExpense(ctx.membership, ctx.user.id, expense)) {
        throw new AppError('FORBIDDEN', 'onlyCreatorRestoresExpense');
      }

      await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedRestoreExpense');

        // Under the expense's row lock, so a restore or delete racing this one is seen. A
        // placeholder merge can move who paid or added it, so the permission is checked again.
        const [stored] = await tx.$queryRaw<
          {
            paidById: string;
            addedById: string;
            amount: number;
            baseCurrencyAmount: number | null;
            deletedAt: Date | null;
          }[]
        >`
          SELECT "paidById", "addedById", "amount", "baseCurrencyAmount", "deletedAt" FROM "Expense"
          WHERE "id" = ${input.expenseId} FOR NO KEY UPDATE`;
        if (!stored) {
          throw new AppError('NOT_FOUND');
        }
        if (!stored.deletedAt) {
          throw new AppError('BAD_REQUEST', 'expenseNotDeleted');
        }
        if (!mayRemoveExpense(ctx.membership, ctx.user.id, stored)) {
          throw new AppError('FORBIDDEN', 'onlyCreatorRestoresExpense');
        }
        const shares = await tx.expenseShare.findMany({
          where: { expenseId: input.expenseId },
          select: { userId: true, amount: true },
        });
        await requireRestorableFor(tx, input.groupId, { ...stored, shares });

        await tx.expense.update({
          where: { id: input.expenseId },
          data: { deletedAt: null, deletedById: null },
        });

        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_RESTORED',
            entityId: input.expenseId,
            metadata: { title: expense.title, amount: expense.amount },
          },
        });
      });

      return { success: true };
    }),
});
