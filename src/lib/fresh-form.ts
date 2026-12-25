/** What `formReads` looks at of a React Query result */
type Read = {
  isSuccess: boolean;
  isError: boolean;
  isFetching: boolean;
  isPaused: boolean;
  isFetchedAfterMount: boolean;
  error: { data?: { code?: string } | null | undefined } | null;
};

/**
 * Whether a page can open its form from what it reads (#413, #576): `ready` once each query's last
 * read finished after the page opened and succeeded, and none is being read again or waiting to be
 * (a retry waits while the tab is hidden or offline). Until then the cache may hold what an earlier
 * page loaded, and a form filled from an old expense or an old member list would write it back. So
 * a Retry that reads all of them doesn't open the form on an answer from before it, though the
 * answers can still be seconds apart: React Query's own retries read only the query that failed.
 * `isFetchedAfterMount` alone doesn't tell, since a failed read sets it too; a query whose last read
 * failed isn't `isSuccess`, even with an older copy cached. `failed` calls for an error with Retry,
 * `missing` for the page's "not found". A read that fails later, behind the open form, is `failed`
 * too: the page keeps a form it has opened.
 */
export function formReads(reads: Read[]): 'loading' | 'failed' | 'missing' | 'ready' {
  const failed = reads.filter((r) => r.isError && !r.isFetching);
  if (failed.some((r) => r.error?.data?.code === 'NOT_FOUND' || r.error?.data?.code === 'FORBIDDEN')) {
    return 'missing';
  }
  if (failed.length > 0) return 'failed';
  return reads.every((r) => r.isSuccess && r.isFetchedAfterMount && !r.isFetching && !r.isPaused) ? 'ready' : 'loading';
}

type ExpenseParts = {
  title: string;
  category: string | null;
  paidById: string;
  amount: number;
  currency: string;
  exchangeRate: number | null;
  splitMode: string;
  shares: { userId: string; amount: number; shares: number | null; percentage: number | null }[];
};

const splitOf = (e: ExpenseParts) =>
  JSON.stringify([
    e.amount,
    e.currency,
    e.exchangeRate,
    e.splitMode,
    e.shares.map((s) => [s.userId, s.amount, s.shares, s.percentage]).sort(([a], [b]) => (a! < b! ? -1 : 1)),
  ]);

/**
 * The parts of the edit form someone else changed since it was filled, which Reload after a refused
 * save replaces, leaving what was typed in the rest (#576). The amount, currency, rate and split are
 * one part: a typed amount kept next to someone else's new split would undo half of their change.
 */
export function changedParts(loaded: ExpenseParts, latest: ExpenseParts) {
  return {
    title: latest.title !== loaded.title,
    category: latest.category !== loaded.category,
    paidById: latest.paidById !== loaded.paidById,
    split: splitOf(latest) !== splitOf(loaded),
  };
}
