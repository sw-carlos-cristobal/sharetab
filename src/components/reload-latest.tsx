'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

/**
 * Next to the refusal of a save made from an old copy: brings the form up to date, where a browser
 * reload would lose everything typed (#576). `onReload` answers whether the latest version could be
 * read.
 */
export function ReloadLatest({ onReload }: { onReload: () => Promise<boolean> }) {
  const t = useTranslations('common');
  const [state, setState] = useState<'idle' | 'reloading' | 'failed'>('idle');

  async function reload() {
    setState('reloading');
    setState((await onReload()) ? 'idle' : 'failed');
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
      <Button type="button" variant="outline" size="sm" disabled={state === 'reloading'} onClick={() => void reload()}>
        {t('actions.loadLatest')}
      </Button>
      {state === 'failed' && (
        <p role="alert" className="text-destructive">
          {t('errors.generic')}
        </p>
      )}
    </div>
  );
}
