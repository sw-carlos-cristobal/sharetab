import { test, expect, type Page } from '@playwright/test';
import { createTestGroup, login, trpcQuery, trpcResult, users } from './helpers';

// #569: the server refuses a photo over the limit while the browser is still sending it, and behind
// some proxies (seen with Cloudflare) that answer never arrives, so the pages check the size first
test.describe('A photo over the size limit is refused before it is sent', () => {
  async function chooseTooLarge(page: Page, input: string) {
    const { maxSizeMb } = await trpcResult(await trpcQuery(page.request, 'guest.getUploadStatus'));
    let uploads = 0;
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/upload') uploads++;
    });
    await page.waitForLoadState('networkidle');
    await page.getByTestId(input).setInputFiles({
      name: 'huge.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.alloc(maxSizeMb * 1024 * 1024 + 1),
    });
    await expect(page.getByText(`File too large. Max: ${maxSizeMb}MB`)).toBeVisible();
    expect(uploads).toBe(0);
  }

  test('on Quick Split', async ({ page }) => {
    await page.goto('/en/split');
    await chooseTooLarge(page, 'guest-file-input');
    // Still on the upload step, ready for a smaller photo
    await expect(page.getByTestId('guest-gallery-upload')).toBeVisible();
  });

  test('on the group scan page', async ({ page }) => {
    await login(page, users.alice.email, users.alice.password);
    const { groupId, dispose } = await createTestGroup(users.alice.email, users.alice.password, [], 'Upload Size');
    try {
      await page.goto(`/en/groups/${groupId}/scan`);
      await chooseTooLarge(page, 'scan-file-input');
    } finally {
      await dispose();
    }
  });
});
