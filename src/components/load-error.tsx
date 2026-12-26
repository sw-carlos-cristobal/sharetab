import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

/** In place of a page whose data couldn't be read: what went wrong, and Retry (#576) */
export function LoadError({
  error,
  onRetry,
}: {
  /**
   * A tRPC error; one with no `data` isn't an answer from the API (no connection, or a proxy's error
   * page), and its message isn't translated
   */
  error: { message: string; data?: unknown } | null | undefined;
  onRetry: () => void;
}) {
  const t = useTranslations('common');
  return (
    <div role="alert" className="mx-auto flex max-w-md flex-col items-center gap-4 py-16 text-center">
      <p className="text-sm text-destructive">{error?.data ? error.message : t('errors.generic')}</p>
      <Button variant="outline" onClick={onRetry}>
        {t('actions.retry')}
      </Button>
    </div>
  );
}
