'use client';

import { use, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Link, useRouter } from '@/i18n/navigation';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/trpc/router';
import { trpc } from '@/lib/trpc';
import { amountInputStep, centsToDecimal, convertAmount, currencyStep, formatCents, parseToCents } from '@/lib/money';
import { COMMON_CURRENCIES } from '@/lib/currencies';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ArrowLeft } from 'lucide-react';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { EqualSplit } from '@/components/expenses/equal-split';
import { ExactSplit } from '@/components/expenses/exact-split';
import { PercentageSplit } from '@/components/expenses/percentage-split';
import { SharesSplit } from '@/components/expenses/shares-split';
import { ArchivedGroupNotice } from '@/components/groups/archived-group-notice';
import { LoadError } from '@/components/load-error';
import { ReloadLatest } from '@/components/reload-latest';
import { changedParts, formReads } from '@/lib/fresh-form';
import { splitEditorSeed, type EditableSplitMode as SplitMode } from '@/lib/split-editor-seed';

type RouterOutputs = inferRouterOutputs<AppRouter>;
type ExpenseData = RouterOutputs['expenses']['get'];
type GroupData = NonNullable<RouterOutputs['groups']['get']>;

type MemberInfo = {
  id: string;
  name: string | null;
};

type ShareEntry = {
  userId: string;
  amount: number;
  shares?: number;
  percentage?: number;
};

export default function EditExpensePage({ params }: { params: Promise<{ groupId: string; expenseId: string }> }) {
  const { groupId, expenseId } = use(params);
  const t = useTranslations('expenses');
  const group = trpc.groups.get.useQuery({ groupId });
  const expense = trpc.expenses.get.useQuery({ groupId, expenseId });

  // Both reads have to finish after this page opened, so the form doesn't start from the copy an
  // earlier page loaded (#413): with an old member list, the share of someone who joined since would
  // look like a former member's and go to someone else (#576). Once the form is open, a later read
  // that fails leaves it, and what's typed in it, alone.
  const reads = formReads([expense, group]);
  const [opened, setOpened] = useState(false);
  if (reads === 'ready' && !opened) setOpened(true);
  if (!opened && reads === 'failed') {
    // Both again, whichever failed, so no answer that came before the Retry is kept
    return (
      <LoadError
        error={expense.error ?? group.error}
        onRetry={() => {
          void expense.refetch();
          void group.refetch();
        }}
      />
    );
  }
  if (!opened && reads !== 'missing') {
    return <LoadingSpinner />;
  }
  // A deleted expense can't be edited until it's restored (#327)
  if (!opened || !expense.data || !group.data || expense.data.deletedAt) {
    return (
      <div className="mx-auto max-w-md py-16 text-center">
        <ArrowLeft className="mx-auto mb-4 h-12 w-12 text-muted-foreground" />
        <h2 className="mb-2 text-lg font-semibold">{t('detail.notFound')}</h2>
        <p className="mb-4 text-sm text-muted-foreground">{t('detail.notFoundDescription')}</p>
        <Button nativeButton={false} render={<Link href={`/groups/${groupId}`} />}>
          {t('detail.backToGroup')}
        </Button>
      </div>
    );
  }
  if (group.data.archivedAt) return <ArchivedGroupNotice groupId={groupId} />;

  const readLatest = async () => {
    const [latestExpense, latestGroup] = await Promise.all([expense.refetch(), group.refetch()]);
    if (!latestExpense.isSuccess || !latestGroup.isSuccess || !latestGroup.data) return null;
    return { expense: latestExpense.data, group: latestGroup.data };
  };

  return (
    <EditExpenseForm
      groupId={groupId}
      expenseId={expenseId}
      openedWith={expense.data}
      latestGroup={group.data}
      readLatest={readLatest}
    />
  );
}

// Someone removed from the group keeps the part they had in this
// expense, the payment or a share, so editing it doesn't move that part onto
// someone else; the server refuses them anywhere else (#284, #323).
const payersFor = (group: GroupData, expense: ExpenseData) => [
  ...group.members,
  ...group.removedMembers.filter((m) => m.user.id === expense.paidById),
];

// A saved payer who left or was deleted before #323 has no membership row, so isn't among
// the choices (someone removed since keeps theirs). Server-side membership
// validation would reject that id, so start empty and force the user to
// pick a current member.
const savedPayer = (group: GroupData, expense: ExpenseData) =>
  payersFor(group, expense).some((m) => m.user.id === expense.paidById) ? expense.paidById : '';

/** The rate a converted expense was saved with, as the manual rate field shows it */
const savedRate = (group: GroupData, expense: ExpenseData) =>
  expense.currency.toUpperCase() !== group.currency.toUpperCase() && expense.exchangeRate
    ? String(expense.exchangeRate)
    : '';

// Rendered only once expense + group data is available, so all form state can
// be initialized directly from the loaded data (no sync-from-query effects).
function EditExpenseForm({
  groupId,
  expenseId,
  openedWith,
  latestGroup,
  readLatest,
}: {
  groupId: string;
  expenseId: string;
  openedWith: ExpenseData;
  latestGroup: GroupData;
  /** Reads the expense and group again; null when that fails */
  readLatest: () => Promise<{ expense: ExpenseData; group: GroupData } | null>;
}) {
  const router = useRouter();
  const locale = useLocale();
  const t = useTranslations('expenses');
  const tCommon = useTranslations('common');

  const splitModes = useMemo(
    () => [
      { value: 'EQUAL' as SplitMode, label: t('new.splitEqual'), description: t('new.splitEqualDescription') },
      { value: 'EXACT' as SplitMode, label: t('new.splitExact'), description: t('new.splitExactDescription') },
      {
        value: 'PERCENTAGE' as SplitMode,
        label: t('new.splitPercentage'),
        description: t('new.splitPercentageDescription'),
      },
      { value: 'SHARES' as SplitMode, label: t('new.splitShares'), description: t('new.splitSharesDescription') },
    ],
    [t],
  );

  // The expense this form was filled from. The page reads it again when the tab gets focus, which
  // doesn't refill the fields already shown, so everything here goes by this one (#413, #576).
  const [expense, setExpense] = useState(openedWith);
  // The page's latest member list, in state so that loading the latest version (`reload`) can set it
  // together with the expense: the page only hears about it a moment later, and the split editors
  // would open with the new shares and the old members (#576).
  const [group, setGroup] = useState(latestGroup);
  const [groupFromPage, setGroupFromPage] = useState(latestGroup);
  if (latestGroup !== groupFromPage) {
    setGroupFromPage(latestGroup);
    setGroup(latestGroup);
  }
  // The member list read together with `expense`. The split editors' opening values and the warning
  // about former members come from this pair: a placeholder merged since is in neither list of the
  // page's latest one, and would look like a former member whose share went to the payer.
  const [groupLoadedWith, setGroupLoadedWith] = useState(latestGroup);
  const isItemSplit = expense.splitMode === 'ITEM';

  const [title, setTitle] = useState(expense.title);
  const [amountStr, setAmountStr] = useState(() => centsToDecimal(expense.amount, expense.currency));
  const [category, setCategory] = useState(expense.category ?? '');
  const payerChoices = useMemo(() => payersFor(group, expense), [group, expense]);
  const shareChoices = useMemo(
    () => [...group.members, ...group.removedMembers.filter((m) => expense.shares.some((s) => s.userId === m.user.id))],
    [group, expense],
  );

  const [paidById, setPaidById] = useState(() => savedPayer(group, expense));
  const [shares, setShares] = useState<ShareEntry[]>([]);
  const [currency, setCurrency] = useState<string>(expense.currency);
  const [manualRate, setManualRate] = useState<string>(() => savedRate(group, expense));
  const [useManualRate, setUseManualRate] = useState(manualRate !== '');

  // Seed the split editors with the saved shares (splitEditorSeed) so editing
  // doesn't silently rewrite the split (see splitEditorSeed for when saving a
  // SHARES or PERCENTAGE split from before #331 can move its leftover cents).
  // Saved shares can reference users who left or were deleted before #323 and have
  // no membership row (someone removed since keeps theirs, and stays among the
  // choices). The editors only render those choices, so a hidden ex-member id
  // would be unremovable and make every
  // save fail server-side membership validation. The ex-member portion is
  // reassigned to the payer when they're still a member (creating an entry
  // for them if needed), otherwise to the first remaining share-holder, or
  // the first current member when no saved shares survive at all — so EXACT
  // amounts still sum to the total and PERCENTAGE still sums to 100, keeping
  // the expense saveable — and a warning banner tells the user to review it.
  const { savedShares, hasFormerMemberShares } = useMemo(() => {
    const currentMemberIds = new Set(groupLoadedWith.members.map((m) => m.user.id));
    const keptIds = new Set([...groupLoadedWith.members, ...groupLoadedWith.removedMembers].map((m) => m.user.id));
    const toSeed = (s: ExpenseData['shares'][number]): ShareEntry => ({
      userId: s.userId,
      amount: s.amount,
      ...(s.percentage != null ? { percentage: s.percentage } : {}),
      ...(s.shares != null ? { shares: s.shares } : {}),
    });
    const kept = expense.shares.filter((s) => keptIds.has(s.userId)).map(toSeed);
    const dropped = expense.shares.filter((s) => !keptIds.has(s.userId));
    if (dropped.length === 0) {
      return { savedShares: kept, hasFormerMemberShares: false };
    }
    const droppedAmount = dropped.reduce((sum, s) => sum + s.amount, 0);
    const droppedPct = dropped.reduce((sum, s) => sum + (s.percentage ?? 0), 0);
    const droppedUnits = dropped.reduce((sum, s) => sum + (s.shares ?? 0), 0);
    const targetId = currentMemberIds.has(expense.paidById)
      ? expense.paidById
      : (kept.find((s) => currentMemberIds.has(s.userId))?.userId ?? groupLoadedWith.members[0]?.user.id);
    if (!targetId) {
      return { savedShares: kept, hasFormerMemberShares: true };
    }
    const target = kept.find((s) => s.userId === targetId);
    if (!target) {
      return {
        savedShares: [
          ...kept,
          {
            userId: targetId,
            amount: droppedAmount,
            // Keyed on field presence (not summed value) so explicit zeros
            // survive, matching toSeed's != null convention.
            ...(dropped.some((s) => s.percentage != null) ? { percentage: droppedPct } : {}),
            ...(dropped.some((s) => s.shares != null) ? { shares: droppedUnits } : {}),
          },
        ],
        hasFormerMemberShares: true,
      };
    }
    return {
      savedShares: kept.map((s) =>
        s === target
          ? {
              ...s,
              amount: s.amount + droppedAmount,
              percentage: s.percentage != null || droppedPct > 0 ? (s.percentage ?? 0) + droppedPct : s.percentage,
              // Keyed on field presence like toSeed and the new-entry
              // branch — don't invent shares for non-SHARES splits.
              shares:
                s.shares != null || dropped.some((d) => d.shares != null) ? (s.shares ?? 1) + droppedUnits : s.shares,
            }
          : s,
      ),
      hasFormerMemberShares: true,
    };
  }, [expense, groupLoadedWith]);
  const {
    mode: initialSplitMode,
    initialSelected,
    initialAmounts,
    initialPercentages,
    initialShareUnits,
  } = useMemo(
    () => splitEditorSeed(expense.splitMode, savedShares, expense.currency),
    [expense.splitMode, savedShares, expense.currency],
  );
  const [splitMode, setSplitMode] = useState<SplitMode>(initialSplitMode);
  // The split editors read their opening values once, so a reload that replaces the split
  // mounts them again
  const [splitEditorKey, setSplitEditorKey] = useState(0);
  const [reloaded, setReloaded] = useState<'split' | 'other' | null>(null);
  // Save is off while the latest version is read: one sent then would be refused, and `reset` below
  // would clear the refusal
  const [reloading, setReloading] = useState(false);

  const updateExpense = trpc.expenses.update.useMutation({
    onSuccess: () => {
      router.push(`/groups/${groupId}/expenses/${expenseId}`);
    },
  });

  // After a refused save: the parts someone else changed show their version, the amount, currency,
  // rate and split all together, and the others stay as typed
  async function reload() {
    setReloading(true);
    const latest = await readLatest().finally(() => setReloading(false));
    if (!latest) return false;
    const changed = changedParts(expense, latest.expense);
    if (changed.title) setTitle(latest.expense.title);
    if (changed.category) setCategory(latest.expense.category ?? '');
    if (changed.paidById) setPaidById(savedPayer(latest.group, latest.expense));
    if (changed.split) {
      const rate = savedRate(latest.group, latest.expense);
      setAmountStr(centsToDecimal(latest.expense.amount, latest.expense.currency));
      setCurrency(latest.expense.currency);
      setManualRate(rate);
      setUseManualRate(rate !== '');
      setSplitMode(splitEditorSeed(latest.expense.splitMode, []).mode);
      setSplitEditorKey((key) => key + 1);
      // Save stays off until the editor, mounted again, reports its shares: the old ones would be
      // sent with the new version
      setShares([]);
    }
    setExpense(latest.expense);
    setGroupLoadedWith(latest.group);
    setGroup(latest.group);
    updateExpense.reset();
    setReloaded(changed.split ? 'split' : 'other');
    return true;
  }

  const toMemberInfo = (m: GroupData['members'][number]): MemberInfo => ({
    id: m.user.id,
    name: m.user.placeholderName ?? m.user.name ?? m.user.email,
  });
  const members = shareChoices.map(toMemberInfo);
  const payers = payerChoices.map(toMemberInfo);

  const groupCurrency = group.currency;
  const effectiveCurrency = currency || groupCurrency;
  // An amount with decimals in a currency that has none (¥1000.50) reads as 0, so it can't be
  // submitted, and the field says why (#335)
  const wholeUnits = currencyStep(effectiveCurrency) === 100;
  const amountCents = parseToCents(amountStr, effectiveCurrency);
  const amountHasDecimals = wholeUnits && parseToCents(amountStr) % 100 !== 0;
  const isDifferentCurrency = effectiveCurrency.toUpperCase() !== groupCurrency.toUpperCase();
  const parsedManualRate = parseFloat(manualRate);
  const manualRateValid = useManualRate && !isNaN(parsedManualRate) && parsedManualRate > 0;
  const currencyChanged = effectiveCurrency.toUpperCase() !== expense.currency.toUpperCase();

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!paidById || amountCents <= 0 || shares.length === 0) return;

    setReloaded(null);
    updateExpense.mutate({
      groupId,
      expenseId,
      title,
      amount: amountCents,
      ...(currencyChanged ? { currency: effectiveCurrency } : {}),
      ...(isDifferentCurrency && manualRateValid ? { exchangeRate: parsedManualRate } : {}),
      category: category || undefined,
      paidById,
      splitMode,
      shares,
      expectedUpdatedAt: expense.updatedAt.toISOString(),
    });
  }

  return (
    <div className="mx-auto max-w-lg space-y-6">
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('edit.backToExpense')}
          nativeButton={false}
          render={<Link href={`/groups/${groupId}/expenses/${expenseId}`} />}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h1 className="text-2xl font-bold">{t('edit.title')}</h1>
      </div>

      {isItemSplit && (
        <Card className="border-amber-300">
          <CardContent className="py-4 text-sm text-amber-700">{t('edit.itemSplitWarning')}</CardContent>
        </Card>
      )}

      {hasFormerMemberShares && (
        <Card className="border-amber-300">
          <CardContent className="py-4 text-sm text-amber-700">{t('edit.formerMemberSharesWarning')}</CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{t('new.expenseDetails')}</CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="title">{t('new.description')}</Label>
              <Input
                id="title"
                placeholder={t('new.descriptionPlaceholder')}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>

            <div className="grid grid-cols-[1fr_auto] gap-2">
              <div className="space-y-2">
                <Label htmlFor="amount">{t('new.amount')}</Label>
                <Input
                  id="amount"
                  type="number"
                  step={amountInputStep(effectiveCurrency)}
                  min={amountInputStep(effectiveCurrency)}
                  placeholder={wholeUnits ? '0' : t('new.amountPlaceholder')}
                  value={amountStr}
                  onChange={(e) => setAmountStr(e.target.value)}
                  required
                />
                {amountHasDecimals && (
                  <p className="text-sm text-destructive" data-testid="amount-whole-units">
                    {t('new.wholeUnitsOnly', { currency: effectiveCurrency })}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="currency">{t('new.currency')}</Label>
                <select
                  id="currency"
                  value={effectiveCurrency}
                  onChange={(e) => {
                    setCurrency(e.target.value);
                    setManualRate('');
                    setUseManualRate(false);
                  }}
                  className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {COMMON_CURRENCIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {isDifferentCurrency && (
              <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm dark:border-blue-800 dark:bg-blue-950/50">
                <p className="text-blue-800 dark:text-blue-200">
                  {t('new.differentCurrencyNote', {
                    expenseCurrency: effectiveCurrency,
                    groupCurrency,
                  })}
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <label className="flex items-center gap-1.5 text-xs text-blue-700 dark:text-blue-300">
                    <input
                      type="checkbox"
                      checked={useManualRate}
                      onChange={(e) => setUseManualRate(e.target.checked)}
                      className="rounded"
                    />
                    {t('new.manualRateOverride')}
                  </label>
                </div>
                {useManualRate && (
                  <div className="mt-2">
                    <Input
                      type="number"
                      step="any"
                      min="0.000001"
                      placeholder={t('new.exchangeRatePlaceholder', {
                        from: effectiveCurrency,
                        to: groupCurrency,
                      })}
                      value={manualRate}
                      onChange={(e) => setManualRate(e.target.value)}
                    />
                    {manualRateValid && amountCents > 0 && (
                      <p className="mt-1 text-xs text-blue-700 dark:text-blue-300">
                        {t('new.convertedAmount', {
                          amount: formatCents(
                            convertAmount(amountCents, parsedManualRate, groupCurrency),
                            groupCurrency,
                            locale,
                          ),
                        })}
                      </p>
                    )}
                  </div>
                )}
                {!useManualRate && (
                  <p className="mt-1 text-xs text-blue-600 dark:text-blue-400">{t('new.autoRateNote')}</p>
                )}
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="category">{t('new.category')}</Label>
              <Input
                id="category"
                placeholder={t('new.categoryPlaceholder')}
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="paidBy">{t('new.paidBy')}</Label>
              <select
                id="paidBy"
                value={paidById}
                onChange={(e) => setPaidById(e.target.value)}
                required
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="">{t('new.selectMember')}</option>
                {payers.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name ?? t('new.unnamed')}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-2">
              <Label>{t('new.splitType')}</Label>
              <div className="grid grid-cols-2 gap-2">
                {splitModes.map((mode) => (
                  <button
                    key={mode.value}
                    type="button"
                    onClick={() => setSplitMode(mode.value)}
                    className={`rounded-md border p-2 text-left text-sm transition-colors ${
                      splitMode === mode.value ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted'
                    }`}
                  >
                    <div className="font-medium">{mode.label}</div>
                    <div className="text-xs text-muted-foreground">{mode.description}</div>
                  </button>
                ))}
              </div>
            </div>

            <div key={splitEditorKey} className="space-y-2">
              <Label>{t('new.splitBetween')}</Label>
              {splitMode === 'EQUAL' && (
                <EqualSplit
                  members={members}
                  totalCents={amountCents}
                  onChange={setShares}
                  locale={locale}
                  currency={effectiveCurrency}
                  {...(initialSelected !== undefined ? { initialSelected } : {})}
                />
              )}
              {splitMode === 'EXACT' && (
                <ExactSplit
                  members={members}
                  totalCents={amountCents}
                  onChange={setShares}
                  locale={locale}
                  currency={effectiveCurrency}
                  {...(initialAmounts !== undefined ? { initialAmounts } : {})}
                />
              )}
              {splitMode === 'PERCENTAGE' && (
                <PercentageSplit
                  members={members}
                  totalCents={amountCents}
                  onChange={setShares}
                  locale={locale}
                  currency={effectiveCurrency}
                  {...(initialPercentages !== undefined ? { initialPercentages } : {})}
                />
              )}
              {splitMode === 'SHARES' && (
                <SharesSplit
                  members={members}
                  totalCents={amountCents}
                  onChange={setShares}
                  locale={locale}
                  currency={effectiveCurrency}
                  {...(initialShareUnits !== undefined ? { initialShareUnits } : {})}
                />
              )}
            </div>

            {updateExpense.error && (
              <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
                {updateExpense.error.message}
                {updateExpense.error.data?.messageKey === 'expenseChangedElsewhere' && (
                  <ReloadLatest onReload={reload} />
                )}
              </div>
            )}
            {reloaded && (
              <p role="status" className="text-sm text-muted-foreground">
                {reloaded === 'split' ? t('edit.latestSplitLoaded') : tCommon('actions.latestLoaded')}
              </p>
            )}

            <Button
              type="submit"
              className="w-full"
              // After a save too, until the expense's page opens: a second one would be refused, since
              // the first changed the expense (#413)
              disabled={
                reloading ||
                updateExpense.isPending ||
                updateExpense.isSuccess ||
                amountCents <= 0 ||
                shares.length === 0
              }
            >
              {updateExpense.isPending ? t('edit.submitting') : t('edit.submit')}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
