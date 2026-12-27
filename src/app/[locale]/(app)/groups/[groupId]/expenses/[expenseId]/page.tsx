'use client';

import { use, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Link, useRouter } from '@/i18n/navigation';
import { trpc } from '@/lib/trpc';
import { formatCents, formatRate } from '@/lib/money';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { ArrowLeft, Trash2, Pencil, RotateCcw } from 'lucide-react';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/confirm-dialog';

export default function ExpenseDetailPage({ params }: { params: Promise<{ groupId: string; expenseId: string }> }) {
  const { groupId, expenseId } = use(params);
  const locale = useLocale();
  const router = useRouter();
  const t = useTranslations('expenses');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const expense = trpc.expenses.get.useQuery({ groupId, expenseId });
  const group = trpc.groups.get.useQuery({ groupId });
  const utils = trpc.useUtils();
  const deleteExpense = trpc.expenses.delete.useMutation({
    onSuccess: () => {
      // Its page stays (as deleted, with Restore), and the group's lists change
      void utils.expenses.get.invalidate({ groupId, expenseId });
      void utils.expenses.list.invalidate({ groupId });
      router.push(`/groups/${groupId}`);
    },
    onError: (err) => toast.error(err.message),
  });
  // A deleted expense keeps its page, with Restore (#327)
  const restoreExpense = trpc.expenses.restore.useMutation({
    onSuccess: () => {
      toast.success(t('detail.restored'));
      void utils.expenses.get.invalidate({ groupId, expenseId });
      void utils.expenses.list.invalidate({ groupId });
      void utils.balances.getGroupBalances.invalidate({ groupId });
      void utils.balances.getSimplifiedDebts.invalidate({ groupId });
      void utils.balances.getDashboard.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  if (expense.isLoading) return <LoadingSpinner />;
  if (!expense.data) {
    return (
      <div className="mx-auto max-w-md py-16 text-center">
        <Trash2 className="mx-auto mb-4 h-12 w-12 text-muted-foreground" />
        <h2 className="mb-2 text-lg font-semibold">{t('detail.notFound')}</h2>
        <p className="mb-4 text-sm text-muted-foreground">{t('detail.notFoundDescription')}</p>
        <Button nativeButton={false} render={<Link href={`/groups/${groupId}`} />}>
          {t('detail.backToGroup')}
        </Button>
      </div>
    );
  }

  const e = expense.data;
  const splitModeLabels = {
    EQUAL: t('new.splitEqual'),
    EXACT: t('new.splitExact'),
    PERCENTAGE: t('new.splitPercentage'),
    SHARES: t('new.splitShares'),
    ITEM: t('detail.splitByItem'),
  } satisfies Record<typeof e.splitMode, string>;
  const groupCurrency = group.data?.currency ?? 'USD';
  const isCurrencyConverted = e.baseCurrencyAmount != null && e.currency.toUpperCase() !== groupCurrency.toUpperCase();

  return (
    <div className="mx-auto max-w-lg space-y-6">
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('detail.backToGroup')}
          nativeButton={false}
          render={<Link href={`/groups/${groupId}`} />}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h1 className="text-2xl font-bold">{e.title}</h1>
      </div>

      {e.deletedAt && (
        <div
          data-testid="deleted-notice"
          className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm"
        >
          {e.deletedBy?.name
            ? t('detail.deletedBy', { name: e.deletedBy.name, date: new Date(e.deletedAt).toLocaleDateString(locale) })
            : t('detail.deletedOn', { date: new Date(e.deletedAt).toLocaleDateString(locale) })}
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <div>
              <span>{formatCents(e.amount, e.currency, locale)}</span>
              {isCurrencyConverted && (
                <span className="ml-2 text-sm font-normal text-muted-foreground">
                  ({formatCents(e.baseCurrencyAmount!, groupCurrency, locale)})
                </span>
              )}
            </div>
            <Badge variant="secondary">{splitModeLabels[e.splitMode]}</Badge>
          </CardTitle>
          {isCurrencyConverted && (
            <p className="text-xs text-muted-foreground">
              {t('detail.exchangeRate', {
                rate: formatRate(e.exchangeRate, locale),
                from: e.currency,
                to: groupCurrency,
              })}
            </p>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-muted-foreground">{t('detail.paidBy')}</p>
              <p className="font-medium">{e.paidBy.name ?? t('detail.unknown')}</p>
            </div>
            <div>
              <p className="text-muted-foreground">{t('detail.date')}</p>
              <p className="font-medium">{new Date(e.expenseDate).toLocaleDateString(locale)}</p>
            </div>
            {e.category && (
              <div>
                <p className="text-muted-foreground">{t('detail.category')}</p>
                <p className="font-medium">{e.category}</p>
              </div>
            )}
            <div>
              <p className="text-muted-foreground">{t('detail.addedBy')}</p>
              <p className="font-medium">{e.addedBy.name ?? t('detail.unknown')}</p>
            </div>
          </div>

          {e.description && (
            <>
              <Separator />
              <p className="text-sm">{e.description}</p>
            </>
          )}

          <Separator />

          <div>
            <p className="mb-2 text-sm font-medium text-muted-foreground">{t('detail.split')}</p>
            <div className="space-y-1">
              {e.shares.map((share) => (
                <div key={share.userId} className="flex items-center justify-between text-sm">
                  <span>{share.user.name ?? t('detail.unknown')}</span>
                  <span className="font-medium">{formatCents(share.amount, e.currency, locale)}</span>
                </div>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* An archived group refuses edits, deletes and restores, so offer them only once the group is known to be active */}
      {group.data?.archivedAt && (
        <p className="text-center text-sm text-muted-foreground">
          {e.deletedAt ? t('detail.archivedDeleted') : t('detail.archived')}
        </p>
      )}
      {group.data && !group.data.archivedAt && e.deletedAt && (
        <Button
          className="w-full"
          onClick={() => restoreExpense.mutate({ groupId, expenseId })}
          disabled={restoreExpense.isPending}
        >
          <RotateCcw className="mr-2 h-4 w-4" />
          {restoreExpense.isPending ? t('detail.restoring') : t('detail.restore')}
        </Button>
      )}
      {group.data && !group.data.archivedAt && !e.deletedAt && (
        <div className="flex gap-2">
          <Button
            variant="outline"
            className="flex-1"
            nativeButton={false}
            render={<Link href={`/groups/${groupId}/expenses/${expenseId}/edit`} />}
          >
            <Pencil className="mr-2 h-4 w-4" />
            {t('detail.edit')}
          </Button>
          <Button
            variant="destructive"
            className="flex-1"
            onClick={() => setConfirmDelete(true)}
            disabled={deleteExpense.isPending}
          >
            <Trash2 className="mr-2 h-4 w-4" />
            {deleteExpense.isPending ? t('detail.deleting') : t('detail.delete')}
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('detail.deleteTitle')}
        description={t('detail.deleteDescription', { title: e.title })}
        confirmLabel={t('detail.delete')}
        onConfirm={() => deleteExpense.mutate({ groupId, expenseId })}
      />
    </div>
  );
}
