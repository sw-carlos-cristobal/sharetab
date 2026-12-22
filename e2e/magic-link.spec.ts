import { test, expect } from '@playwright/test';
import {
  authedContext,
  removeTestUser,
  trpcError,
  trpcMutation,
  trpcQuery,
  trpcResult,
  uniqueEmail,
  users,
} from './helpers';
import { mailTo, outbox, readMagicLink } from './mock-smtp-outbox';

const hasEmailConfig = !!process.env.EMAIL_SERVER_HOST;

test.describe('Magic Link Auth', () => {
  test('login page shows magic link option', async ({ page }) => {
    await page.goto('/en/login');
    await expect(page.getByRole('button', { name: 'Sign in with email link' })).toBeVisible();
  });

  test('clicking magic link button switches to email-only mode', async ({ page }) => {
    await page.goto('/en/login');
    await page.getByRole('button', { name: 'Sign in with email link' }).click();

    // Should show magic link form
    await expect(page.getByText("We'll send you a magic link")).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send magic link' })).toBeVisible();

    // Password field should be hidden
    await expect(page.getByLabel('Password')).not.toBeVisible();

    // Should show option to switch back
    await expect(page.getByRole('button', { name: 'Sign in with password' })).toBeVisible();
  });

  test('switching back to password mode restores password field', async ({ page }) => {
    await page.goto('/en/login');

    // Switch to magic link mode
    await page.getByRole('button', { name: 'Sign in with email link' }).click();
    await expect(page.getByLabel('Password')).not.toBeVisible();

    // Switch back to password mode
    await page.getByRole('button', { name: 'Sign in with password' }).click();
    await expect(page.getByLabel('Password')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  });

  test('magic link requires email field', async ({ page }) => {
    await page.goto('/en/login');
    await page.getByRole('button', { name: 'Sign in with email link' }).click();

    // Try to submit without email
    await page.getByRole('button', { name: 'Send magic link' }).click();

    // Should stay on login page (HTML validation prevents submission)
    expect(page.url()).toContain('/login');
  });

  // This test only runs when email is configured — it actually sends an email
  test('sending magic link redirects to verify-request page', async ({ page }) => {
    test.skip(!hasEmailConfig, 'Email server not configured — set EMAIL_SERVER_HOST to enable');

    await page.goto('/en/login');
    await page.getByRole('button', { name: 'Sign in with email link' }).click();
    await page.getByLabel('Email').fill('auth.cristobal@gmail.com');
    await page.getByRole('button', { name: 'Send magic link' }).click();

    // Should redirect to verify-request page
    await page.waitForURL('**/verify-request', { timeout: 15000 });
    await expect(page.getByText('Check your email')).toBeVisible();
    await expect(page.getByText('sign-in link')).toBeVisible();
  });

  test('verify-request page has back to sign in link', async ({ page }) => {
    test.skip(!hasEmailConfig, 'Email server not configured — set EMAIL_SERVER_HOST to enable');

    await page.goto('/en/login');
    await page.getByRole('button', { name: 'Sign in with email link' }).click();
    await page.getByLabel('Email').fill('auth.cristobal@gmail.com');
    await page.getByRole('button', { name: 'Send magic link' }).click();
    await page.waitForURL('**/verify-request', { timeout: 15000 });

    await expect(page.getByText('Back to sign in')).toBeVisible();
  });

  test("an account's first link signs in and removes the password set before it", async ({ page }) => {
    if (process.env.CI) expect(hasEmailConfig && !!outbox, 'EMAIL_SERVER_HOST and MOCK_SMTP_OUTBOX').toBe(true);
    test.skip(!hasEmailConfig || !outbox, 'Needs EMAIL_SERVER_HOST and scripts/mock-smtp.mjs with MOCK_SMTP_OUTBOX');
    const email = uniqueEmail('maglink');
    const password = 'password123';
    const admin = await authedContext(users.alice.email, users.alice.password);
    const registered = await trpcMutation(admin, 'auth.register', { name: 'Link Test', email, password });
    await admin.dispose();
    expect(registered.ok()).toBe(true);
    const earlier = await authedContext(email, password);
    try {
      expect((await trpcResult(await trpcQuery(earlier, 'auth.getProfile')))?.email).toBe(email);

      await page.goto('/en/login');
      await page.getByRole('button', { name: 'Sign in with email link' }).click();
      await page.getByLabel('Email').fill(email);
      await page.getByRole('button', { name: 'Send magic link' }).click();
      await page.waitForURL('**/verify-request', { timeout: 15000 });
      let link: string | null = null;
      await expect.poll(() => (link = readMagicLink(email)), { timeout: 15000 }).not.toBeNull();
      // On this test run's server, whatever host the link was built with (NEXTAUTH_URL)
      const { pathname, search } = new URL(link!);
      await page.goto(`${pathname}${search}`);
      await expect(page).toHaveURL(/\/en\/dashboard$/, { timeout: 15000 });

      // The session signed in with the password ended, and the password no longer signs in
      expect((await trpcError(await trpcQuery(earlier, 'auth.getProfile')))?.data?.code).toBe('UNAUTHORIZED');
      const again = await authedContext(email, password);
      expect((await trpcError(await trpcQuery(again, 'auth.getProfile')))?.data?.code).toBe('UNAUTHORIZED');
      await again.dispose();
      const removedEmails = () =>
        mailTo(email).filter((message) => /^Subject: Your ShareTab password was removed\r?$/m.test(message)).length;
      await expect.poll(removedEmails, { timeout: 15000 }).toBe(1);
    } finally {
      await earlier.dispose();
      await removeTestUser(email);
    }
  });
});
