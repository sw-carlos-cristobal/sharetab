import { z } from 'zod';
import { AppError } from '@/server/lib/app-error';
import { Prisma } from '@/generated/prisma/client';
import type { PrismaClient } from '@/generated/prisma/client';
import { createTRPCRouter, protectedProcedure, groupMemberProcedure } from '../init';
import { processReceiptImage } from '../../lib/receipt-processor';
import { logger } from '../../lib/logger';
import { parseExtractedData, receiptCurrency } from '../../lib/json-schemas';
import { DEFAULT_CURRENCY } from '@/lib/currencies';
import { MAX_MONEY_CENTS, currencyStep } from '@/lib/money';
import { getExchangeRate, convertCents, exchangeRateSchema, requireWholeUnits } from '../../lib/exchange-rates';
import { receiptExpenseDate } from '../../lib/normalize-date';
import { stripUndefined } from '../../lib/strip-undefined';
import { lockActiveGroup } from '../../lib/group-balances';
import { deleteUnusedSplitReceipts, removeReceiptFiles } from '../../lib/receipt-cleanup';
import { calculateReceiptSplitTotals } from '@/lib/split-calculator';
import { spendBudget, userScanQuotas } from '../../lib/receipt-limits';

const uniqueIds = (ids: string[]) => new Set(ids).size === ids.length;

// An ISO 4217-shaped code, uppercased, as the expense form takes it
const currencyCodeSchema = z
  .string()
  .regex(/^[a-zA-Z]{3}$/)
  .transform((c) => c.toUpperCase());

type ReceiptSummary = {
  merchantName?: string;
  date?: string;
  subtotal: number;
  tax: number;
  tip: number;
  total: number;
  currency: string;
};

/**
 * A receipt's extracted data as the pages show it, in its own currency or, when it has none, its
 * group's (`fallback`; USD outside a group), so a page never formats an amount without one (#361)
 */
function withCurrency(extractedData: unknown, fallback: string): ReceiptSummary | null {
  if (!extractedData || typeof extractedData !== 'object') return null;
  return { ...(extractedData as ReceiptSummary), currency: receiptCurrency(extractedData, fallback) };
}

const sameShares = (totals: { userId: string; total: number }[], expected: { userId: string; amount: number }[]) => {
  const expectedByUser = new Map(expected.map((share) => [share.userId, share.amount]));
  return totals.length === expected.length && totals.every(({ userId, total }) => expectedByUser.get(userId) === total);
};

/**
 * Verify that a receipt exists and the user has access to it (via group membership).
 * When additional `include` fields are passed, the return type is widened since
 * Prisma cannot statically infer dynamic includes -- callers should cast as needed.
 */
async function verifyReceiptAccess(
  db: PrismaClient | Prisma.TransactionClient,
  receiptId: string,
  userId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  include?: Record<string, any>,
) {
  const receipt = await db.receipt.findUnique({
    where: { id: receiptId },
    // Someone removed from the group keeps their row (#284, #323), which isn't membership
    include: { group: { include: { members: { where: { removedAt: null } } } }, ...include },
  });
  if (!receipt) throw new AppError('NOT_FOUND');
  if (receipt.group) {
    const isMember = receipt.group.members.some((m: { userId: string }) => m.userId === userId);
    if (!isMember) throw new AppError('FORBIDDEN');
  } else {
    // Ungrouped receipt: only the uploader can access it
    if (receipt.uploadedById !== userId) {
      throw new AppError('FORBIDDEN');
    }
  }
  return receipt;
}

export const receiptsRouter = createTRPCRouter({
  processReceipt: protectedProcedure
    .input(
      z.object({
        receiptId: z.string(),
        groupId: z.string().optional(),
        correctionHint: z.string().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const receipt = await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id);
      if (!receipt) {
        throw new AppError('NOT_FOUND', 'receiptNotFound');
      }

      if (input.groupId) {
        const membership = await ctx.db.groupMember.findUnique({
          where: {
            userId_groupId: {
              userId: ctx.user.id,
              groupId: input.groupId,
            },
          },
        });
        if (!membership || membership.removedAt) {
          throw new AppError('FORBIDDEN', 'notGroupMember');
        }
      }

      // When the scan can't tell which currency the receipt is in, it's in its group's (USD outside a
      // group) (#361). Looked up before the claim below: once the receipt is PROCESSING, only the
      // scan's own try marks it FAILED
      const groupId = input.groupId ?? receipt.groupId;
      const group = groupId
        ? await ctx.db.group.findUnique({ where: { id: groupId }, select: { currency: true } })
        : null;

      // Note: old items are NOT deleted here — processReceiptImage handles
      // delete + recreate atomically, so if the AI provider fails the old items remain.

      // The caller's and the instance's AI scan limits (#434), spent only once the caller may scan
      // this receipt, and given back if it's already being scanned
      const refundScan = spendBudget(userScanQuotas(ctx.user.id));
      if (!refundScan) {
        throw new AppError('TOO_MANY_REQUESTS', 'processingRateLimited');
      }

      // Conditional update doubles as a mutex: a receipt already PROCESSING
      // is rejected so concurrent calls can't interleave delete/recreate.
      // A PROCESSING receipt untouched for 15+ minutes is considered stale
      // (crashed run) and may be re-claimed. The threshold deliberately
      // exceeds the worst-case provider pipeline (2 passes x per-provider
      // timeouts of 30-120s) so a slow-but-live run is never re-claimed.
      // It also claims it only while it's still in the group the access check above found it
      // in: deleting it from the pending list takes it off the group and keeps it while a
      // claim session uses it (#318), and this update, queued behind that delete's row lock,
      // would otherwise put it back
      const claimed = await ctx.db.receipt.updateMany({
        where: {
          id: input.receiptId,
          groupId: receipt.groupId,
          OR: [{ status: { not: 'PROCESSING' } }, { updatedAt: { lt: new Date(Date.now() - 15 * 60 * 1000) } }],
        },
        data: {
          status: 'PROCESSING',
          ...(input.groupId ? { groupId: input.groupId, savedById: ctx.user.id } : {}),
        },
      });
      if (claimed.count === 0) {
        refundScan();
        const now = await ctx.db.receipt.findUnique({ where: { id: input.receiptId }, select: { groupId: true } });
        throw new AppError(
          'CONFLICT',
          now?.groupId === receipt.groupId ? 'receiptBeingProcessed' : 'receiptRemovedFromGroup',
        );
      }

      try {
        return await processReceiptImage({
          db: ctx.db,
          receiptId: input.receiptId,
          receipt,
          ...(input.correctionHint !== undefined ? { correctionHint: input.correctionHint } : {}),
          fallbackCurrency: group?.currency ?? DEFAULT_CURRENCY,
          logPrefix: 'receipt',
        });
      } catch (error) {
        logger.error('receipt.failed', {
          receiptId: input.receiptId,
          error: error instanceof Error ? error.message : 'Unknown',
        });
        await ctx.db.receipt.update({
          where: { id: input.receiptId },
          data: {
            status: 'FAILED',
            rawResponse: {
              error: error instanceof Error ? error.message : 'Unknown error',
            } as unknown as Prisma.InputJsonValue,
          },
        });

        // Details are logged and stored in rawResponse; don't echo raw
        // provider/internal errors to the client.
        throw new AppError('INTERNAL_SERVER_ERROR', 'receiptProcessingFailed');
      }
    }),

  getReceiptItems: protectedProcedure.input(z.object({ receiptId: z.string() })).query(async ({ ctx, input }) => {
    const receipt = await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id, {
      items: {
        orderBy: { sortOrder: 'asc' },
        include: { assignments: true },
      },
    });

    type ReceiptItem = {
      id: string;
      name: string;
      quantity: number;
      unitPrice: number;
      totalPrice: number;
      sortOrder: number;
      assignments: { id: string; receiptItemId: string; userId: string; shareOfItem: number }[];
    };

    const receiptWithItems = receipt as typeof receipt & { items: ReceiptItem[] };

    return {
      receipt: {
        id: receiptWithItems.id,
        status: receiptWithItems.status,
        imagePath: receiptWithItems.imagePath,
        paidById: receiptWithItems.paidById,
        // What Save for later kept (#412)
        title: receiptWithItems.title,
        tipOverride: receiptWithItems.tipOverride,
        extractedData: withCurrency(receiptWithItems.extractedData, receipt.group?.currency ?? DEFAULT_CURRENCY),
      },
      items: receiptWithItems.items as ReceiptItem[],
    };
  }),

  updateItem: protectedProcedure
    .input(
      z.object({
        itemId: z.string(),
        name: z.string().trim().min(1).max(200).optional(),
        quantity: z.number().int().min(1).optional(),
        unitPrice: z.number().int().min(0).optional(),
        totalPrice: z.number().int().min(0).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const item = await ctx.db.receiptItem.findUnique({
        where: { id: input.itemId },
      });
      if (!item) throw new AppError('NOT_FOUND');
      await verifyReceiptAccess(ctx.db, item.receiptId, ctx.user.id);

      const { itemId, ...data } = input;
      return ctx.db.receiptItem.update({
        where: { id: itemId },
        data: stripUndefined(data),
      });
    }),

  addItem: protectedProcedure
    .input(
      z.object({
        receiptId: z.string(),
        name: z.string().trim().min(1).max(200),
        quantity: z.number().int().min(1).default(1),
        unitPrice: z.number().int().min(0),
        totalPrice: z.number().int().min(0),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id);

      const maxSort = await ctx.db.receiptItem.findFirst({
        where: { receiptId: input.receiptId },
        orderBy: { sortOrder: 'desc' },
        select: { sortOrder: true },
      });
      return ctx.db.receiptItem.create({
        data: {
          receiptId: input.receiptId,
          name: input.name,
          quantity: input.quantity,
          unitPrice: input.unitPrice,
          totalPrice: input.totalPrice,
          sortOrder: (maxSort?.sortOrder ?? 0) + 1,
        },
      });
    }),

  deleteItem: protectedProcedure.input(z.object({ itemId: z.string() })).mutation(async ({ ctx, input }) => {
    const item = await ctx.db.receiptItem.findUnique({
      where: { id: input.itemId },
    });
    if (!item) throw new AppError('NOT_FOUND');
    await verifyReceiptAccess(ctx.db, item.receiptId, ctx.user.id);

    await ctx.db.receiptItemAssignment.deleteMany({
      where: { receiptItemId: input.itemId },
    });
    await ctx.db.receiptItem.delete({ where: { id: input.itemId } });
    return { success: true };
  }),

  splitItem: protectedProcedure
    .input(
      z.object({
        itemId: z.string(),
        splitQuantity: z.number().int().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const item = await ctx.db.receiptItem.findUnique({
        where: { id: input.itemId },
      });
      if (!item) throw new AppError('NOT_FOUND');
      await verifyReceiptAccess(ctx.db, item.receiptId, ctx.user.id);

      if (input.splitQuantity >= item.quantity) {
        throw new AppError('BAD_REQUEST', 'splitQuantityOverTotal');
      }

      return ctx.db.$transaction(async (tx) => {
        const current = await tx.receiptItem.findUniqueOrThrow({
          where: { id: input.itemId },
        });

        if (input.splitQuantity >= current.quantity) {
          throw new AppError('BAD_REQUEST', 'splitQuantityOverTotal');
        }

        const maxNewTotal = current.totalPrice - 1;
        if (maxNewTotal <= 0) {
          throw new AppError('BAD_REQUEST', 'itemPriceTooLowToSplit');
        }

        const newTotalPrice = Math.min(current.unitPrice * input.splitQuantity, maxNewTotal);
        const remainingQuantity = current.quantity - input.splitQuantity;
        const remainingTotalPrice = current.totalPrice - newTotalPrice;

        if (newTotalPrice <= 0 || remainingTotalPrice <= 0) {
          throw new AppError('BAD_REQUEST', 'splitPriceInvalid');
        }

        await tx.receiptItem.updateMany({
          where: {
            receiptId: current.receiptId,
            sortOrder: { gt: current.sortOrder },
          },
          data: { sortOrder: { increment: 1 } },
        });

        await tx.receiptItem.update({
          where: { id: input.itemId },
          data: {
            quantity: remainingQuantity,
            totalPrice: remainingTotalPrice,
          },
        });

        return tx.receiptItem.create({
          data: {
            receiptId: current.receiptId,
            name: current.name,
            quantity: input.splitQuantity,
            unitPrice: current.unitPrice,
            totalPrice: newTotalPrice,
            sortOrder: current.sortOrder + 1,
          },
        });
      });
    }),

  updateExtractedData: protectedProcedure
    .input(
      z.object({
        receiptId: z.string(),
        tax: z.number().int().min(0).optional(),
        tip: z.number().int().min(0).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const receipt = await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id);

      const current = (receipt.extractedData ?? {}) as Record<string, unknown>;
      const updated = {
        ...current,
        ...(input.tax !== undefined ? { tax: input.tax } : {}),
        ...(input.tip !== undefined ? { tip: input.tip } : {}),
      };

      await ctx.db.receipt.update({
        where: { id: input.receiptId },
        data: { extractedData: updated as unknown as Prisma.InputJsonValue },
      });
      return { success: true };
    }),

  // The receipt page's currency selector (#361). Saved on the receipt when chosen, so it's kept
  // through Save for later and used by the group's saved receipts and the expense made from it
  setCurrency: protectedProcedure
    .input(z.object({ receiptId: z.string(), currency: currencyCodeSchema }))
    .mutation(async ({ ctx, input }) => {
      await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id);

      await ctx.db.$transaction(async (tx) => {
        // An expense being made from it holds this row FOR SHARE and checks the currency it used
        // under it, so either this waits for that expense (and is refused below) or that expense
        // sees the change. A scan starting again marks it PROCESSING under the same lock, so either
        // this is refused below or the scan waits and then saves its own read of the currency
        await tx.$queryRaw`SELECT 1 FROM "Receipt" WHERE "id" = ${input.receiptId} FOR NO KEY UPDATE`;
        const receipt = await verifyReceiptAccess(tx, input.receiptId, ctx.user.id);
        if (receipt.status !== 'COMPLETED') {
          throw new AppError('BAD_REQUEST', 'receiptNotProcessed');
        }
        const existing = await tx.expense.findUnique({ where: { receiptId: input.receiptId } });
        if (existing) {
          throw new AppError('BAD_REQUEST', 'receiptAlreadyHasExpense');
        }
        const extractedData = (receipt.extractedData ?? {}) as Record<string, unknown>;
        await tx.receipt.update({
          where: { id: input.receiptId },
          data: { extractedData: { ...extractedData, currency: input.currency } as Prisma.InputJsonValue },
        });
      });
      return { currency: input.currency };
    }),

  retryProcessing: protectedProcedure.input(z.object({ receiptId: z.string() })).mutation(async ({ ctx, input }) => {
    const receipt = await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id);

    // The same AI scan limits as processReceipt (#434)
    const refundScan = spendBudget(userScanQuotas(ctx.user.id));
    if (!refundScan) {
      throw new AppError('TOO_MANY_REQUESTS', 'processingRateLimited');
    }

    // Reset status to PROCESSING and re-run extraction; conditional update
    // rejects concurrent reprocessing of the same receipt. A PROCESSING
    // receipt untouched for 15+ minutes is stale and may be re-claimed
    // (threshold exceeds the worst-case provider pipeline duration).
    const claimed = await ctx.db.receipt.updateMany({
      where: {
        id: input.receiptId,
        OR: [{ status: { not: 'PROCESSING' } }, { updatedAt: { lt: new Date(Date.now() - 15 * 60 * 1000) } }],
      },
      data: { status: 'PROCESSING' },
    });
    if (claimed.count === 0) {
      refundScan();
      throw new AppError('CONFLICT', 'receiptBeingProcessed');
    }

    try {
      return await processReceiptImage({
        db: ctx.db,
        receiptId: input.receiptId,
        receipt: { imagePath: receipt.imagePath, mimeType: receipt.mimeType },
        fallbackCurrency: receipt.group?.currency ?? DEFAULT_CURRENCY,
        logPrefix: 'receipt.retry',
      });
    } catch (error) {
      await ctx.db.receipt.update({
        where: { id: input.receiptId },
        data: {
          status: 'FAILED',
          rawResponse: {
            error: error instanceof Error ? error.message : 'Unknown error',
          } as unknown as Prisma.InputJsonValue,
        },
      });
      throw new AppError('INTERNAL_SERVER_ERROR', 'reprocessingFailed');
    }
  }),

  assignItemsAndCreateExpense: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        receiptId: z.string(),
        title: z.string().min(1).max(200),
        paidById: z.string(),
        tipOverride: z.number().int().min(0).optional(),
        // Each item once, each with someone, each person once on it: a repeated item would count
        // its price twice, and a repeated person would take two shares of it. The order is the
        // receipt page's, which decides who takes a tied leftover cent, as in its preview
        assignments: z
          .array(
            z.object({
              receiptItemId: z.string(),
              userIds: z.array(z.string()).min(1).refine(uniqueIds),
            }),
          )
          .refine((assignments) => uniqueIds(assignments.map((a) => a.receiptItemId))),
        // Each person's total as the receipt page showed it; when it's sent, the expense is saved
        // only if it's the same split (#364). The page always sends it; API callers, which showed
        // no split, may leave it out
        expectedShares: z.array(z.object({ userId: z.string(), amount: z.number().int() })).optional(),
        // The receipt's currency as the page showed it; when it's sent, the expense is saved only
        // in that currency (#361), since it can be changed on another device. The page always sends it
        expectedCurrency: currencyCodeSchema.optional(),
        // A rate entered by hand, used when the receipt isn't in the group's currency in place of
        // looking one up (#361): Frankfurter has none for some currencies
        exchangeRate: exchangeRateSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Refuse an archived group before the checks and rate lookup below;
      // lockActiveGroup in the transaction is the check that holds (#289)
      const group = await ctx.db.group.findUnique({ where: { id: input.groupId } });
      if (group?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedCreateExpense');
      }

      const receipt = await ctx.db.receipt.findUnique({ where: { id: input.receiptId } });
      if (!receipt || receipt.status !== 'COMPLETED') {
        throw new AppError('BAD_REQUEST', 'receiptNotReady');
      }

      // Verify the caller has access to this receipt
      if (receipt.groupId) {
        // If already assigned to a group, it must match the target group
        if (receipt.groupId !== input.groupId) {
          throw new AppError('FORBIDDEN', 'receiptInOtherGroup');
        }
      } else {
        // Ungrouped receipt: only the uploader can use it
        if (receipt.uploadedById !== ctx.user.id) {
          throw new AppError('FORBIDDEN');
        }
      }

      const extractedData = parseExtractedData(receipt.extractedData);

      const tax = extractedData.tax;
      const tip = input.tipOverride ?? extractedData.tip;

      // Save assignments in a single batch (replaces N×M individual upserts)
      const assignmentData = input.assignments.flatMap((a) =>
        a.userIds.map((userId) => ({
          receiptItemId: a.receiptItemId,
          userId,
        })),
      );

      // Currency conversion for receipt expenses. A receipt with no currency is in the group's (#361)
      const groupCurrency = group!.currency.toUpperCase();
      const currency = receiptCurrency(receipt.extractedData, groupCurrency);
      if (input.expectedCurrency !== undefined && input.expectedCurrency !== currency) {
        throw new AppError('CONFLICT', 'receiptChangedElsewhere');
      }
      // Dated the receipt's day, and converted at its rate (#362). With no date, one after today, or
      // one that isn't a calendar day, it's dated now at the latest rate
      const { expenseDate, rateDate } = receiptExpenseDate(extractedData.date, new Date());
      let exchangeRate: number | null = null;

      if (currency !== groupCurrency) {
        exchangeRate = input.exchangeRate ?? (await getExchangeRate(currency, groupCurrency, rateDate));
        if (exchangeRate === null) {
          // The expense form's message, which asks for a rate; the receipt page opens its rate field on it
          throw new AppError('BAD_REQUEST', 'exchangeRateUnavailable');
        }
      }

      // All writes in a single transaction for atomicity
      const expense = await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedCreateExpense', group!.currency);

        // Deleting the receipt from the pending list takes it off the group, and keeps it while
        // a claim session uses it (#318). Under its lock, that either waits for this expense
        // (and is refused) or finished first and is seen here. A scan starting again, which
        // replaces the items, marks the receipt PROCESSING under the same lock, so it's either
        // seen here or waits for this expense
        const [current] = await tx.$queryRaw<{ groupId: string | null; status: string; extractedData: unknown }[]>`
          SELECT "groupId", "status", "extractedData" FROM "Receipt" WHERE "id" = ${input.receiptId} FOR SHARE`;
        if (!current || current.groupId !== receipt.groupId) {
          throw new AppError('CONFLICT', 'receiptRemovedFromGroup');
        }
        if (current.status !== 'COMPLETED') {
          throw new AppError('BAD_REQUEST', 'receiptNotReady');
        }
        // The currency changed on another device since the read the rate was found for (#361).
        // setCurrency changes it under the same lock, so a later change waits for this expense
        if (receiptCurrency(current.extractedData, groupCurrency) !== currency) {
          throw new AppError('CONFLICT', 'receiptChangedElsewhere');
        }

        // The items as they are now, which the receipt page may have added to, deleted from or
        // repriced since the scan. A new price or a new item committed after this read isn't in the
        // expense, which is still the split checked below; an item deleted before its assignments
        // are written fails them (see there), and one deleted later waits for the expense. Every item must be in the request: the expense's tax and tip
        // are the whole receipt's, so an item left out would drop its price from the expense but
        // not its share of them, which the split would spread over everyone else
        const items = await tx.receiptItem.findMany({
          where: { receiptId: input.receiptId },
          select: { id: true, totalPrice: true },
        });
        // The page sends only the items it shows, each with someone: an item it sends that the
        // receipt no longer has was deleted, and one it left out was added, since it loaded it
        const fromPage = input.expectedShares !== undefined;
        const itemIds = new Set(items.map((item) => item.id));
        if (input.assignments.some((a) => !itemIds.has(a.receiptItemId))) {
          throw fromPage
            ? new AppError('CONFLICT', 'receiptChangedElsewhere')
            : new AppError('BAD_REQUEST', 'itemNotOnReceipt');
        }
        const assigned = new Set(input.assignments.map((a) => a.receiptItemId));
        if (items.length === 0 || items.some((item) => !assigned.has(item.id))) {
          throw fromPage
            ? new AppError('CONFLICT', 'receiptChangedElsewhere')
            : new AppError('PRECONDITION_FAILED', 'receiptItemsUnassigned');
        }

        // The receipt page previews these totals with the same function and the same list (#364).
        // It sends the totals it showed: when they differ, the receipt changed since the page
        // loaded it (an item repriced, say), and the person didn't confirm this split
        const userTotals = calculateReceiptSplitTotals({
          items,
          assignments: input.assignments,
          tax,
          tip,
          step: currencyStep(currency),
        });
        if (input.expectedShares && !sameShares(userTotals, input.expectedShares)) {
          throw new AppError('CONFLICT', 'receiptChangedElsewhere');
        }
        const totalAmount = userTotals.reduce((sum, user) => sum + user.total, 0);
        // Whole units in a currency with no decimals, as for any expense (#335). The total only:
        // an item price the scan's discount folding or an item split left with hundredths keeps the
        // total whole but not each share
        requireWholeUnits(currency, [totalAmount]);
        const baseCurrencyAmount =
          exchangeRate === null ? null : convertCents(totalAmount, exchangeRate, groupCurrency);

        // Verify paidBy and all assignees are members of this group (after the lock,
        // so someone leaving meanwhile is either gone or waits for this, #279).
        // Someone removed from the group isn't (#284, #323).
        const groupMembers = await tx.groupMember.findMany({
          where: { groupId: input.groupId, removedAt: null },
          select: { userId: true },
        });
        const memberIds = new Set(groupMembers.map((m) => m.userId));
        if (!memberIds.has(input.paidById)) {
          throw new AppError('BAD_REQUEST', 'payerNotMember');
        }
        for (const a of input.assignments) {
          for (const uid of a.userIds) {
            if (!memberIds.has(uid)) {
              throw new AppError('BAD_REQUEST', 'assigneeNotMember');
            }
          }
        }

        const exp = await tx.expense.create({
          data: {
            groupId: input.groupId,
            title: input.title,
            amount: totalAmount,
            currency,
            exchangeRate: exchangeRate ?? 1.0,
            baseCurrencyAmount,
            expenseDate,
            splitMode: 'ITEM',
            paidById: input.paidById,
            addedById: ctx.user.id,
            receiptId: input.receiptId,
            shares: {
              create: userTotals.map(({ userId, total }) => ({
                userId,
                amount: total,
              })),
            },
          },
        });

        await tx.receiptItemAssignment.deleteMany({
          where: { receiptItemId: { in: [...itemIds] } },
        });
        try {
          await tx.receiptItemAssignment.createMany({
            data: assignmentData,
            skipDuplicates: true,
          });
        } catch (error) {
          // An item deleted on another device after the items were read: its assignments can't
          // be written, and the expense rolls back with them
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
            throw new AppError('CONFLICT', 'receiptChangedElsewhere', undefined, { cause: error });
          }
          throw error;
        }

        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_CREATED',
            entityId: exp.id,
            metadata: { title: input.title, amount: totalAmount, fromReceipt: true },
          },
        });

        return exp;
      });

      return expense;
    }),

  saveForLater: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        receiptId: z.string(),
        paidById: z.string().nullable().optional(),
        // The page's title and tip override (#412), within what Create Expense takes. Like the
        // payer, null clears one and leaving it out keeps what was saved; a blank title is none, so
        // the receipt reopens with the merchant's name, if the scan read one
        title: z
          .string()
          .trim()
          .max(200)
          .transform((title) => title || null)
          .nullable()
          .optional(),
        tipOverride: z.number().int().min(0).max(MAX_MONEY_CENTS).nullable().optional(),
        assignments: z
          .array(
            z.object({
              receiptItemId: z.string(),
              userIds: z.array(z.string()).max(100),
            }),
          )
          .max(200)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id);

      await ctx.db.$transaction(async (tx) => {
        // Someone leaving or removed takes the group's row (lockGroupMembers) and then comes off
        // its receipts saved for later (#414). Holding it FOR SHARE, this save either waits for
        // that and finds them gone below, or finishes first and they're taken off what it saved.
        // Before the receipt's lock, as in Create Expense: a removal holding the group's row
        // updates receipts, so the other order could deadlock with it
        await tx.$queryRaw`SELECT 1 FROM "Group" WHERE "id" = ${input.groupId} FOR SHARE`;
        // Deleting it from the pending list takes it off the group and keeps it while a claim
        // session uses it (#318). Under its lock, that either waits for this save or is seen
        // here, and the access check above runs again on what the delete left
        await tx.$queryRaw`SELECT 1 FROM "Receipt" WHERE "id" = ${input.receiptId} FOR NO KEY UPDATE`;
        const receipt = await verifyReceiptAccess(tx, input.receiptId, ctx.user.id);
        if (receipt.status !== 'COMPLETED') {
          throw new AppError('BAD_REQUEST', 'receiptNotProcessed');
        }
        // Check it's not already linked to an expense
        const existing = await tx.expense.findUnique({
          where: { receiptId: input.receiptId },
        });
        if (existing) {
          throw new AppError('BAD_REQUEST', 'receiptAlreadyHasExpense');
        }

        const userIdsToValidate = new Set<string>();
        if (input.paidById) {
          userIdsToValidate.add(input.paidById);
        }
        for (const assignment of input.assignments ?? []) {
          for (const userId of assignment.userIds) {
            userIdsToValidate.add(userId);
          }
        }

        if (userIdsToValidate.size > 0) {
          const validMembers = await tx.groupMember.findMany({
            where: {
              groupId: input.groupId,
              userId: { in: Array.from(userIdsToValidate) },
              removedAt: null,
            },
            select: { userId: true },
          });
          const validMemberIds = new Set(validMembers.map((member) => member.userId));
          // The messages Create Expense gives, which don't show the person's raw id (#414)
          if (input.paidById && !validMemberIds.has(input.paidById)) {
            throw new AppError('BAD_REQUEST', 'payerNotMember');
          }
          for (const userId of userIdsToValidate) {
            if (!validMemberIds.has(userId)) {
              throw new AppError('BAD_REQUEST', 'assigneeNotMember');
            }
          }
        }

        await tx.receipt.update({
          where: { id: input.receiptId },
          data: {
            groupId: input.groupId,
            savedById: ctx.user.id,
            ...(input.paidById !== undefined ? { paidById: input.paidById } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.tipOverride !== undefined ? { tipOverride: input.tipOverride } : {}),
          },
        });

        // Save partial assignments if provided (empty array clears existing)
        if (input.assignments) {
          // Validate that all receiptItemIds belong to this receipt
          if (input.assignments.length > 0) {
            const itemIds = input.assignments.map((a) => a.receiptItemId);
            const validItems = await tx.receiptItem.findMany({
              where: { id: { in: itemIds }, receiptId: input.receiptId },
              select: { id: true },
            });
            const validIds = new Set(validItems.map((i) => i.id));
            for (const id of itemIds) {
              if (!validIds.has(id)) {
                throw new AppError('BAD_REQUEST', 'itemNotOnReceipt');
              }
            }
          }

          // Clear any existing assignments first
          await tx.receiptItemAssignment.deleteMany({
            where: {
              receiptItem: { receiptId: input.receiptId },
            },
          });

          // Create new assignments
          const seenAssignments = new Set<string>();
          const assignmentData: { receiptItemId: string; userId: string }[] = [];
          for (const assignment of input.assignments) {
            for (const userId of assignment.userIds) {
              const key = `${assignment.receiptItemId}\u0000${userId}`;
              if (seenAssignments.has(key)) {
                continue;
              }
              seenAssignments.add(key);
              assignmentData.push({
                receiptItemId: assignment.receiptItemId,
                userId,
              });
            }
          }
          if (assignmentData.length > 0) {
            await tx.receiptItemAssignment.createMany({
              data: assignmentData,
            });
          }
        }
      });

      return { success: true };
    }),

  listPending: groupMemberProcedure.input(z.object({ groupId: z.string() })).query(async ({ ctx, input }) => {
    const group = await ctx.db.group.findUnique({ where: { id: input.groupId }, select: { currency: true } });
    const receipts = await ctx.db.receipt.findMany({
      where: {
        groupId: input.groupId,
        status: 'COMPLETED',
        expense: null,
      },
      take: 200,
      orderBy: { createdAt: 'desc' },
    });

    return receipts.map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      extractedData: withCurrency(r.extractedData, group?.currency ?? DEFAULT_CURRENCY),
    }));
  }),

  deletePending: protectedProcedure.input(z.object({ receiptId: z.string() })).mutation(async ({ ctx, input }) => {
    const receipt = await ctx.db.receipt.findUnique({
      where: { id: input.receiptId },
    });
    if (!receipt) {
      throw new AppError('NOT_FOUND');
    }
    // Only the uploader or the person who saved it can delete it
    const isUploader = receipt.uploadedById === ctx.user.id;
    const isSaver = receipt.savedById && receipt.savedById === ctx.user.id;
    if (!isUploader && !isSaver) {
      throw new AppError('FORBIDDEN');
    }

    // It leaves the group's pending list either way. A claim session made from it (the group
    // scan page's Share Link) still shows its image, so then it stays until no split uses it
    // and deleteUnusedSplitReceipts deletes it (#318); otherwise it's deleted now. The row
    // lock comes first, so an expense or a split being made from it meanwhile is seen.
    const imagePaths = await ctx.db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Receipt" WHERE "id" = ${input.receiptId} FOR UPDATE`;
      if (locked.length === 0) {
        throw new AppError('NOT_FOUND');
      }
      // Can't delete if already linked to expense
      const expense = await tx.expense.findUnique({ where: { receiptId: input.receiptId } });
      if (expense) {
        throw new AppError('BAD_REQUEST', 'receiptHasExpense');
      }
      await tx.receipt.update({ where: { id: input.receiptId }, data: { groupId: null } });
      return deleteUnusedSplitReceipts(tx, [input.receiptId]);
    });
    await removeReceiptFiles(imagePaths);

    return { success: true };
  }),
});
