import { test, expect, request } from '@playwright/test';
import { login, users, authedContext, trpcMutation, trpcQuery, trpcResult, createTestGroup } from './helpers';

// #426: personal API tokens and the REST API. Runs in the serial project: turning the API off
// is global state.
const BASE = process.env.BASE_URL || 'http://localhost:3001';

type Ctx = Awaited<ReturnType<typeof authedContext>>;

async function createToken(ctx: Ctx, scope: 'READ' | 'WRITE', name = `e2e-${scope}-${Date.now()}`) {
  const res = await trpcMutation(ctx, 'apiTokens.create', { name, scope, expiresInDays: 7 });
  expect(res.ok()).toBe(true);
  return (await res.json()).result.data.json as { id: string; token: string };
}

async function apiContext(token: string) {
  return request.newContext({ baseURL: BASE, extraHTTPHeaders: { authorization: `Bearer ${token}` } });
}

async function setApi(enabled: boolean) {
  const admin = await authedContext(users.alice.email, users.alice.password);
  const res = await trpcMutation(admin, 'admin.setApiEnabled', { enabled });
  expect(res.ok()).toBe(true);
  await admin.dispose();
}

test.describe('REST API with personal tokens', () => {
  test.afterEach(async () => {
    await setApi(true);
  });

  test('a token adds an expense from the API, and is refused once revoked', async () => {
    const { owner, groupId, memberIds, dispose } = await createTestGroup(users.alice.email, users.alice.password, [
      { email: users.bob.email, password: users.bob.password },
    ]);
    const { id, token } = await createToken(owner, 'WRITE');
    const api = await apiContext(token);

    const me = await api.get('/api/v1/me');
    expect(me.status()).toBe(200);
    expect((await me.json()).email).toBe(users.alice.email);

    const groups = await (await api.get('/api/v1/groups')).json();
    expect(groups.groups.some((g: { id: string }) => g.id === groupId)).toBe(true);

    const created = await api.post(`/api/v1/groups/${groupId}/expenses`, {
      data: { title: 'API groceries', amount: 3000, date: '2026-12-30' },
      headers: { 'Idempotency-Key': `e2e-${Date.now()}-groceries` },
    });
    expect(created.status()).toBe(201);
    const expense = await created.json();
    expect(expense.shares).toHaveLength(2);
    expect(expense.paidById).toBe(memberIds[users.alice.email]);

    // The app sees it, with Bob owing half
    const balances = await (await api.get(`/api/v1/groups/${groupId}/balances`)).json();
    const bob = balances.balances.find((b: { userId: string }) => b.userId === memberIds[users.bob.email]);
    expect(bob.net).toBe(-1500);
    const inApp = await trpcResult(await trpcQuery(owner, 'expenses.get', { groupId, expenseId: expense.id }));
    expect(inApp.title).toBe('API groceries');

    // As the group owner, Alice records Bob paying her back
    const paid = await api.post(`/api/v1/groups/${groupId}/payments`, {
      data: { fromId: memberIds[users.bob.email], toId: memberIds[users.alice.email], amount: 1500 },
    });
    expect(paid.status()).toBe(201);

    expect((await trpcMutation(owner, 'apiTokens.revoke', { tokenId: id })).ok()).toBe(true);
    const refused = await api.get('/api/v1/groups');
    expect(refused.status()).toBe(401);

    await api.dispose();
    await dispose();
  });

  test('a retried create with the same Idempotency-Key adds one expense', async () => {
    const { owner, groupId, dispose } = await createTestGroup(users.alice.email, users.alice.password, []);
    const { token } = await createToken(owner, 'WRITE');
    const api = await apiContext(token);
    const send = () =>
      api.post(`/api/v1/groups/${groupId}/expenses`, {
        data: { title: 'Once', amount: 1000 },
        headers: { 'Idempotency-Key': `e2e-${groupId}-once` },
      });

    const first = await send();
    const retry = await send();
    expect(first.status()).toBe(201);
    expect(retry.status()).toBe(201);
    expect(retry.headers()['idempotent-replayed']).toBe('true');
    expect((await retry.json()).id).toBe((await first.json()).id);

    const list = await (await api.get(`/api/v1/groups/${groupId}/expenses`)).json();
    expect(list.expenses).toHaveLength(1);

    await api.dispose();
    await dispose();
  });

  test('a read-only token can read balances but not create anything', async () => {
    const { owner, groupId, dispose } = await createTestGroup(users.alice.email, users.alice.password, []);
    const { token } = await createToken(owner, 'READ');
    const api = await apiContext(token);

    expect((await api.get(`/api/v1/groups/${groupId}/balances`)).status()).toBe(200);
    const refused = await api.post(`/api/v1/groups/${groupId}/expenses`, { data: { title: 'Nope', amount: 100 } });
    expect(refused.status()).toBe(403);
    expect((await refused.json()).error.key).toBe('apiTokenReadOnly');

    await api.dispose();
    await dispose();
  });

  test('a token only reaches its owner’s groups', async () => {
    const { groupId, dispose } = await createTestGroup(users.alice.email, users.alice.password, []);
    const charlie = await authedContext(users.charlie.email, users.charlie.password);
    const { id, token } = await createToken(charlie, 'WRITE');
    const api = await apiContext(token);

    const res = await api.get(`/api/v1/groups/${groupId}/balances`);
    expect(res.status()).toBe(403);
    expect((await res.json()).error.key).toBe('notGroupMember');

    await trpcMutation(charlie, 'apiTokens.revoke', { tokenId: id });
    await api.dispose();
    await charlie.dispose();
    await dispose();
  });

  test('turning the API off refuses every token', async () => {
    const alice = await authedContext(users.alice.email, users.alice.password);
    const { id, token } = await createToken(alice, 'READ');
    const api = await apiContext(token);
    expect((await api.get('/api/v1/me')).status()).toBe(200);

    await setApi(false);
    const off = await api.get('/api/v1/me');
    expect(off.status()).toBe(403);
    expect((await off.json()).error.key).toBe('apiDisabled');

    await setApi(true);
    expect((await api.get('/api/v1/me')).status()).toBe(200);

    await trpcMutation(alice, 'apiTokens.revoke', { tokenId: id });
    await api.dispose();
    await alice.dispose();
  });

  test('a token is created in Settings, shown once, and revoked there', async ({ page }) => {
    await login(page, users.bob.email, users.bob.password);
    await page.goto('/en/settings');

    const name = `UI token ${Date.now()}`;
    await page.getByTestId('api-token-name-input').fill(name);
    await page.getByTestId('api-token-scope-select').selectOption('WRITE');
    await page.getByTestId('api-token-create-btn').click();

    const value = await page.getByTestId('api-token-value').inputValue();
    expect(value).toMatch(/^st_[A-Za-z0-9_-]{43}$/);
    const row = page.getByTestId('api-token-list').locator('li', { hasText: name });
    await expect(row).toContainText(value.slice(0, 11));

    const api = await apiContext(value);
    expect((await api.get('/api/v1/me')).status()).toBe(200);

    await row.getByTestId('api-token-revoke-btn').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click();
    await expect(row).toHaveCount(0);
    expect((await api.get('/api/v1/me')).status()).toBe(401);
    await api.dispose();
  });
});
