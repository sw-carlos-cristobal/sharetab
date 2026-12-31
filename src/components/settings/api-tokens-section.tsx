'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Check, Copy, KeyRound, Trash2 } from 'lucide-react';
import { trpc } from '@/lib/trpc';
import { copyToClipboard } from '@/lib/clipboard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ConfirmDialog } from '@/components/confirm-dialog';

const SELECT_CLASS =
  'flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

// The server accepts these (API_TOKEN_EXPIRY_DAYS in src/server/trpc/routers/api-tokens.ts)
const EXPIRY_OPTIONS = ['30', '90', '365', '7', 'never'] as const;

/** Personal API tokens for the REST API (#426): create one (shown once), see when each was used, revoke. */
export function ApiTokensSection() {
  const t = useTranslations('settings.apiTokens');
  const locale = useLocale();
  const utils = trpc.useUtils();
  const tokens = trpc.apiTokens.list.useQuery();

  const [name, setName] = useState('');
  const [scope, setScope] = useState<'READ' | 'WRITE'>('READ');
  const [expiry, setExpiry] = useState<(typeof EXPIRY_OPTIONS)[number]>('90');
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokeFor, setRevokeFor] = useState<{ id: string; name: string } | null>(null);

  const create = trpc.apiTokens.create.useMutation({
    onSuccess: async (token) => {
      setCreated({ name: token.name, token: token.token });
      setCopied(false);
      setName('');
      await utils.apiTokens.list.invalidate();
    },
  });
  const revoke = trpc.apiTokens.revoke.useMutation({
    onSuccess: () => utils.apiTokens.list.invalidate(),
  });

  const formatDate = (value: Date | string | null) => (value ? new Date(value).toLocaleDateString(locale) : null);

  function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    create.mutate({ name: name.trim(), scope, expiresInDays: expiry === 'never' ? null : Number(expiry) });
  }

  async function handleCopy() {
    if (created && (await copyToClipboard(created.token))) setCopied(true);
  }

  const apiEnabled = tokens.data?.apiEnabled !== false;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-4 w-4" />
          {t('title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">{t('description')}</p>
        {!apiEnabled && <p className="text-sm text-amber-600">{t('apiDisabled')}</p>}

        {created && (
          <div
            className="space-y-2 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-3"
            data-testid="api-token-created"
          >
            <p className="text-sm font-medium">{t('createdTitle', { name: created.name })}</p>
            <p className="text-xs text-muted-foreground">{t('createdHint')}</p>
            <div className="flex gap-2">
              <Input readOnly value={created.token} className="font-mono text-xs" data-testid="api-token-value" />
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={handleCopy}
                aria-label={t('copy')}
                title={t('copy')}
              >
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              </Button>
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={() => setCreated(null)}>
              {t('done')}
            </Button>
          </div>
        )}

        {apiEnabled && (
          <form onSubmit={handleCreate} className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="api-token-name">{t('name')}</Label>
              <Input
                id="api-token-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('namePlaceholder')}
                maxLength={100}
                data-testid="api-token-name-input"
              />
            </div>
            <div className="grid gap-3">
              <div className="space-y-2">
                <Label htmlFor="api-token-scope">{t('scope')}</Label>
                <select
                  id="api-token-scope"
                  value={scope}
                  onChange={(e) => setScope(e.target.value as 'READ' | 'WRITE')}
                  className={SELECT_CLASS}
                  data-testid="api-token-scope-select"
                >
                  <option value="READ">{t('scopeRead')}</option>
                  <option value="WRITE">{t('scopeWrite')}</option>
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="api-token-expiry">{t('expiry')}</Label>
                <select
                  id="api-token-expiry"
                  value={expiry}
                  onChange={(e) => setExpiry(e.target.value as (typeof EXPIRY_OPTIONS)[number])}
                  className={SELECT_CLASS}
                >
                  {EXPIRY_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option === 'never' ? t('expiryNever') : t('expiryDays', { count: Number(option) })}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <Button type="submit" disabled={create.isPending || !name.trim()} data-testid="api-token-create-btn">
              {create.isPending ? t('creating') : t('create')}
            </Button>
            {create.error && <p className="text-sm text-red-600">{create.error.message}</p>}
          </form>
        )}

        {tokens.data && tokens.data.tokens.length > 0 && (
          <ul className="divide-y rounded-md border" data-testid="api-token-list">
            {tokens.data.tokens.map((token) => {
              const expired = token.expiresAt !== null && new Date(token.expiresAt) <= new Date();
              return (
                <li key={token.id} className="flex items-start justify-between gap-3 p-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium">{token.name}</span>
                      <Badge variant={token.scope === 'WRITE' ? 'default' : 'secondary'}>
                        {token.scope === 'WRITE' ? t('scopeWriteShort') : t('scopeReadShort')}
                      </Badge>
                      {expired && <Badge variant="destructive">{t('expired')}</Badge>}
                    </div>
                    <p className="font-mono text-xs text-muted-foreground">{token.prefix}…</p>
                    <p className="text-xs text-muted-foreground">
                      {token.lastUsedAt ? t('lastUsed', { date: formatDate(token.lastUsedAt)! }) : t('neverUsed')}
                      {' · '}
                      {token.expiresAt
                        ? t(expired ? 'expiredOn' : 'expiresOn', { date: formatDate(token.expiresAt)! })
                        : t('noExpiry')}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => setRevokeFor({ id: token.id, name: token.name })}
                    disabled={revoke.isPending}
                    aria-label={t('revoke')}
                    title={t('revoke')}
                    data-testid="api-token-revoke-btn"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {revoke.error && <p className="text-sm text-red-600">{revoke.error.message}</p>}

        <ConfirmDialog
          open={revokeFor !== null}
          onOpenChange={(open) => !open && setRevokeFor(null)}
          title={t('revokeTitle')}
          description={t('revokeDescription', { name: revokeFor?.name ?? '' })}
          confirmLabel={t('revoke')}
          onConfirm={() => revokeFor && revoke.mutate({ tokenId: revokeFor.id })}
        />
      </CardContent>
    </Card>
  );
}
