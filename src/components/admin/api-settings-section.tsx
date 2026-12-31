'use client';

import { useTranslations } from 'next-intl';
import { trpc } from '@/lib/trpc';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { KeyRound, Loader2 } from 'lucide-react';

/** The admin switch for the REST API and personal API tokens (#426). */
export function ApiSettingsSection() {
  const t = useTranslations('admin');
  const utils = trpc.useUtils();
  const api = trpc.admin.getApiEnabled.useQuery();
  const setApi = trpc.admin.setApiEnabled.useMutation({
    onSuccess: async () => {
      await Promise.all([utils.admin.getApiEnabled.invalidate(), utils.apiTokens.list.invalidate()]);
    },
  });

  const data = api.data;
  // DISABLE_API wins over the saved toggle, so show the effective state.
  const enabled = data ? data.enabled && !data.forcedOffByEnv : false;

  let status = '';
  if (data?.forcedOffByEnv) status = t('api.forcedOffStatus');
  else if (data) status = enabled ? t('api.enabledStatus') : t('api.disabledStatus');

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="h-4 w-4" />
          {t('api.title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">{t('api.description')}</p>
        {data ? (
          <div className="flex items-center gap-3">
            <Button
              variant={enabled ? 'default' : 'outline'}
              size="sm"
              onClick={() => setApi.mutate({ enabled: !data.enabled })}
              disabled={setApi.isPending || data.forcedOffByEnv}
              data-testid="api-toggle-btn"
            >
              {enabled ? t('api.enabled') : t('api.disabled')}
            </Button>
            <span className="text-xs text-muted-foreground">{status}</span>
          </div>
        ) : (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        )}
        {setApi.error && <p className="text-sm text-red-600">{setApi.error.message}</p>}
      </CardContent>
    </Card>
  );
}
