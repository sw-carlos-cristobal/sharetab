'use client';

import { useState } from 'react';
import { getProviders, signIn, useSession } from 'next-auth/react';
import { useTranslations } from 'next-intl';
import { Link, useRouter } from '@/i18n/navigation';
import { trpc } from '@/lib/trpc';
import { MAX_PASSWORD_BYTES, passwordTooLong } from '@/lib/password-length';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiTokensSection } from '@/components/settings/api-tokens-section';

// Rendered only once the profile has loaded, so all fields can be
// initialized directly from the data (no sync-from-query effects that
// could clobber in-progress edits).
function ProfileForm({
  email,
  initialName,
  initialVenmoUsername,
}: {
  email: string;
  initialName: string;
  initialVenmoUsername: string;
}) {
  const t = useTranslations('settings');
  const { update } = useSession();
  const router = useRouter();
  const [name, setName] = useState(initialName);
  const [venmoUsername, setVenmoUsername] = useState(initialVenmoUsername);

  const updateProfile = trpc.auth.updateProfile.useMutation({
    onSuccess: async () => {
      await update();
      router.refresh();
    },
  });

  function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    updateProfile.mutate({
      name: name.trim(),
      venmoUsername: venmoUsername.trim() || null,
    });
  }

  return (
    <form onSubmit={handleSave} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="email">{t('profile.email')}</Label>
        <Input id="email" value={email} disabled />
      </div>
      <div className="space-y-2">
        <Label htmlFor="name">{t('profile.name')}</Label>
        <Input id="name" value={name} onChange={(e) => setName(e.target.value)} required />
      </div>
      <div className="space-y-2">
        <Label htmlFor="venmo">{t('profile.venmo')}</Label>
        <Input
          id="venmo"
          value={venmoUsername}
          onChange={(e) => setVenmoUsername(e.target.value)}
          placeholder={t('profile.venmoPlaceholder')}
          data-testid="venmo-username-input"
        />
      </div>
      <Button type="submit" disabled={updateProfile.isPending} data-testid="save-profile-btn">
        {updateProfile.isPending ? t('profile.saving') : t('profile.save')}
      </Button>
      {updateProfile.isSuccess && <p className="text-sm text-green-600">{t('profile.saved')}</p>}
      {updateProfile.error && <p className="text-sm text-red-600">{updateProfile.error.message}</p>}
    </form>
  );
}

export default function SettingsPage() {
  const t = useTranslations('settings');
  const tLogin = useTranslations('auth.login');
  const tPassword = useTranslations('auth.newPassword');
  const { data: session } = useSession();

  const profile = trpc.auth.getProfile.useQuery();
  const loginOptions = trpc.auth.getLoginOptions.useQuery();
  // SSO, Google and magic-link-only accounts have no password to change, and with
  // password login disabled a password would be useless anyway. Hidden while
  // the options load (no flash); shown if they fail to load, since the server
  // still enforces the setting.
  const passwordLoginEnabled = loginOptions.isSuccess ? loginOptions.data.passwordLogin : loginOptions.isError;
  const showPasswordCard = profile.data?.hasPassword === true && passwordLoginEnabled;

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [signInAgainFailed, setSignInAgainFailed] = useState(false);
  // bcrypt reads only the first 72 bytes (#456): said as it's typed, and not sent
  const newPasswordTooLong = passwordTooLong(newPassword);

  const changePassword = trpc.auth.changePassword.useMutation({
    onSuccess: async ({ signInAs }, variables) => {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setSignInAgainFailed(false);
      // The change ends every session signed in under the old password, this one too (#397):
      // sign in again with the new one so this device stays signed in. The server says as whom:
      // no one while an admin impersonates, whose own session the change doesn't touch
      if (signInAs === null) return;
      try {
        // signIn leaves the page, even with redirect: false, when it can't load the providers or
        // finds no password provider; checked first, so the page says to sign in again instead
        const providers = await getProviders();
        if (!providers?.credentials) {
          setSignInAgainFailed(true);
          return;
        }
        const result = await signIn('credentials', {
          email: signInAs,
          password: variables.newPassword,
          redirect: false,
        });
        if (!result || result.error) setSignInAgainFailed(true);
      } catch {
        // The password did change; only the sign-in failed
        setSignInAgainFailed(true);
      }
    },
  });

  function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    if (newPassword !== confirmPassword || newPasswordTooLong) return;
    changePassword.mutate({ currentPassword, newPassword });
  }

  return (
    <div className="mx-auto max-w-lg space-y-6">
      <h1 className="text-2xl font-bold">{t('title')}</h1>

      <Card>
        <CardHeader>
          <CardTitle>{t('profile.title')}</CardTitle>
        </CardHeader>
        <CardContent>
          {profile.data ? (
            <ProfileForm
              email={profile.data.email ?? session?.user?.email ?? ''}
              initialName={profile.data.name ?? session?.user?.name ?? ''}
              initialVenmoUsername={profile.data.venmoUsername ?? ''}
            />
          ) : (
            <div className="space-y-4">
              {[0, 1, 2].map((i) => (
                <div key={i} className="space-y-2">
                  <div className="h-4 w-24 animate-pulse rounded bg-muted" />
                  <div className="h-9 w-full animate-pulse rounded bg-muted" />
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {showPasswordCard && (
        <Card>
          <CardHeader>
            <CardTitle>{t('password.title')}</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleChangePassword} className="space-y-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="currentPassword">{t('password.current')}</Label>
                  <Link
                    href="/forgot-password"
                    className="text-xs text-primary hover:text-primary/80 transition-colors"
                  >
                    {t('password.forgot')}
                  </Link>
                </div>
                <Input
                  id="currentPassword"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  required
                  minLength={1}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="newPassword">{t('password.new')}</Label>
                <Input
                  id="newPassword"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                  minLength={8}
                  aria-invalid={newPasswordTooLong ? true : undefined}
                  aria-describedby={newPasswordTooLong ? 'newPassword-error' : undefined}
                />
                {newPasswordTooLong && (
                  <p id="newPassword-error" className="text-sm text-red-600">
                    {tPassword('tooLong', { max: MAX_PASSWORD_BYTES })}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="confirmPassword">{t('password.confirm')}</Label>
                <Input
                  id="confirmPassword"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                  minLength={8}
                />
                {confirmPassword && newPassword !== confirmPassword && (
                  <p className="text-sm text-red-600">{t('password.mismatch')}</p>
                )}
              </div>
              <Button
                type="submit"
                disabled={
                  changePassword.isPending ||
                  newPassword !== confirmPassword ||
                  !currentPassword ||
                  !newPassword ||
                  newPasswordTooLong
                }
              >
                {changePassword.isPending ? t('password.submitting') : t('password.submit')}
              </Button>
              {changePassword.isSuccess && (
                <p data-testid="password-changed" className="text-sm text-green-600">
                  {t('password.success')}
                </p>
              )}
              {changePassword.isSuccess && signInAgainFailed && (
                <p
                  role="alert"
                  data-testid="password-sign-in-again"
                  className="text-sm text-amber-700 dark:text-amber-400"
                >
                  {t('password.signInAgain')}{' '}
                  <Link href="/login" className="font-medium underline">
                    {tLogin('submit')}
                  </Link>
                </p>
              )}
              {changePassword.error && <p className="text-sm text-red-600">{changePassword.error.message}</p>}
            </form>
          </CardContent>
        </Card>
      )}

      <ApiTokensSection />
    </div>
  );
}
