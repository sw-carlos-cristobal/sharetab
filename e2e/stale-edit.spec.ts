import { test, expect, type Page } from '@playwright/test';
import { login, users, createTestGroup, trpcMutation, trpcQuery, trpcResult } from './helpers';

type Group = Awaited<ReturnType<typeof createTestGroup>>;
type Context = Group['owner'];

/** Alice's group with Bob, and her $30 expense split evenly between them */
async function groceriesGroup(name: string) {
  const group = await createTestGroup(
    users.alice.email,
    users.alice.password,
    [{ email: users.bob.email, password: users.bob.password }],
    name,
  );
  const aliceId = group.memberIds[users.alice.email]!;
  const bobId = group.memberIds[users.bob.email]!;
  const created = await trpcMutation(group.owner, 'expenses.create', {
    groupId: group.groupId,
    title: 'Groceries',
    amount: 3000,
    paidById: aliceId,
    splitMode: 'EQUAL',
    shares: [
      { userId: aliceId, amount: 1500 },
      { userId: bobId, amount: 1500 },
    ],
  });
  const expenseId: string = (await created.json()).result.data.json.id;
  const read = async () =>
    trpcResult(await trpcQuery(group.owner, 'expenses.get', { groupId: group.groupId, expenseId }));
  // An admin, so he can edit Alice's expense and the group's details
  const [bob] = group.memberContexts as [Context];
  await trpcMutation(group.owner, 'groups.setRole', { groupId: group.groupId, userId: bobId, role: 'ADMIN' });
  const bobEdits = async () => {
    const res = await trpcMutation(bob, 'expenses.update', {
      groupId: group.groupId,
      expenseId,
      amount: 4500,
      splitMode: 'EXACT',
      shares: [
        { userId: aliceId, amount: 500 },
        { userId: bobId, amount: 4000 },
      ],
    });
    expect(res.ok()).toBe(true);
  };
  return { ...group, aliceId, bobId, bob, expenseId, read, bobEdits };
}

const expensePath = (groupId: string, expenseId: string) => `/en/groups/${groupId}/expenses/${expenseId}`;
const amounts = (expense: { shares: { userId: string; amount: number }[] }) =>
  Object.fromEntries(expense.shares.map((s) => [s.userId, s.amount]));
/** Come back to the tab, which reads the page's data again, and wait for that read */
async function refocus(page: Page, query: string) {
  const reread = page.waitForResponse((r) => r.url().includes(query));
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await reread;
}
const saveExpense = (page: Page) => page.getByRole('button', { name: 'Save changes' }).click();

// #413: the edit form sends every field, so one opened before someone else's edit put the old
// amount and split back, and told nobody
test.describe('Saving a form opened before someone else changed it', () => {
  test('an expense: the save is refused, the other edit stays, and reloading shows it', async ({ page }) => {
    const g = await groceriesGroup('Stale Expense Edit');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`${expensePath(g.groupId, g.expenseId)}/edit`);
      await expect(page.locator('#amount')).toHaveValue('30.00');

      await g.bobEdits();
      // The tab reads the expense again behind the form, which still shows the old one
      await refocus(page, 'expenses.get');
      await page.locator('#title').fill('Groceries!');
      await saveExpense(page);

      await expect(page.getByText('This expense has changed since you opened it')).toBeVisible();
      let stored = await g.read();
      expect(stored).toMatchObject({ title: 'Groceries', amount: 4500, splitMode: 'EXACT' });
      expect(amounts(stored)).toEqual({ [g.aliceId]: 500, [g.bobId]: 4000 });

      await page.reload();
      await expect(page.locator('#amount')).toHaveValue('45.00');
      await page.locator('#title').fill('Groceries!');
      await saveExpense(page);
      await page.waitForURL((url) => url.pathname === expensePath(g.groupId, g.expenseId));
      stored = await g.read();
      expect(stored).toMatchObject({ title: 'Groceries!', amount: 4500, splitMode: 'EXACT' });
      expect(amounts(stored)).toEqual({ [g.aliceId]: 500, [g.bobId]: 4000 });
    } finally {
      await g.dispose();
    }
  });

  test('an expense: a form opened after the change starts from it, whatever the page before showed', async ({
    page,
  }) => {
    const g = await groceriesGroup('Fresh Expense Edit');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(expensePath(g.groupId, g.expenseId));
      await expect(page.getByText('$30.00').first()).toBeVisible();

      await g.bobEdits();
      await page.locator(`a[href$="/expenses/${g.expenseId}/edit"]`).click();
      await expect(page.locator('#amount')).toHaveValue('45.00');

      // Twice in a row: the second form starts from the first save
      for (const title of ['Groceries!', 'Groceries!!']) {
        await page.locator('#title').fill(title);
        await saveExpense(page);
        await page.waitForURL((url) => url.pathname === expensePath(g.groupId, g.expenseId));
        expect(await g.read()).toMatchObject({ title, amount: 4500 });
        await page.locator(`a[href$="/expenses/${g.expenseId}/edit"]`).click();
        await expect(page.locator('#title')).toHaveValue(title);
      }
    } finally {
      await g.dispose();
    }
  });

  test('group details: the save is refused, and the other change stays', async ({ page }) => {
    const g = await groceriesGroup('Stale Group Details');
    const read = async () => trpcResult(await trpcQuery(g.owner, 'groups.get', { groupId: g.groupId }));
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`/en/groups/${g.groupId}/settings`);
      await expect(page.getByLabel('Name')).toHaveValue('Stale Group Details');

      const res = await trpcMutation(g.bob, 'groups.update', { groupId: g.groupId, name: 'Renamed by Bob' });
      expect(res.ok()).toBe(true);
      await refocus(page, 'groups.get');
      await page.getByLabel('Description').fill('Weekly shop');
      await page.getByRole('button', { name: 'Save changes' }).click();

      await expect(page.getByText("This group's details have changed since you opened this page")).toBeVisible();
      expect(await read()).toMatchObject({ name: 'Renamed by Bob', description: null });

      await page.reload();
      await expect(page.getByLabel('Name')).toHaveValue('Renamed by Bob');
      await page.getByLabel('Description').fill('Weekly shop');
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByText('Saved!')).toBeVisible();
      expect(await read()).toMatchObject({ name: 'Renamed by Bob', description: 'Weekly shop' });
    } finally {
      await g.dispose();
    }
  });

  test('group details: a form opened after the change starts from it, whatever the page before showed', async ({
    page,
  }) => {
    const g = await groceriesGroup('Fresh Group Details');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`/en/groups/${g.groupId}`);
      await expect(page.getByRole('heading', { name: 'Fresh Group Details' })).toBeVisible();

      const res = await trpcMutation(g.bob, 'groups.update', { groupId: g.groupId, name: 'Renamed by Bob' });
      expect(res.ok()).toBe(true);
      await page.locator(`a[href$="/groups/${g.groupId}/settings"]`).first().click();
      await expect(page.getByLabel('Name')).toHaveValue('Renamed by Bob');

      await page.getByLabel('Description').fill('Weekly shop');
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByText('Saved!')).toBeVisible();
      const stored = await trpcResult(await trpcQuery(g.owner, 'groups.get', { groupId: g.groupId }));
      expect(stored).toMatchObject({ name: 'Renamed by Bob', description: 'Weekly shop' });
    } finally {
      await g.dispose();
    }
  });

  test('group details: saving again on the same page works, also after unarchiving there', async ({ page }) => {
    const g = await createTestGroup(users.alice.email, users.alice.password, [], 'Group Details Twice');
    const read = async () => trpcResult(await trpcQuery(g.owner, 'groups.get', { groupId: g.groupId }));
    try {
      expect((await trpcMutation(g.owner, 'groups.archive', { groupId: g.groupId })).ok()).toBe(true);
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`/en/groups/${g.groupId}/settings`);
      await page.getByRole('button', { name: 'Unarchive' }).click();
      await expect(page.getByRole('button', { name: 'Unarchive' })).toHaveCount(0);

      for (const name of ['Group Details Twice A', 'Group Details Twice B']) {
        await page.getByLabel('Name').fill(name);
        await page.getByRole('button', { name: 'Save changes' }).click();
        await expect.poll(async () => (await read()).name).toBe(name);
        await expect(page.getByRole('button', { name: 'Save changes' })).toBeEnabled();
      }
    } finally {
      await g.dispose();
    }
  });

  test('of two saves sent at once from the same version, one is refused', async () => {
    const g = await groceriesGroup('Stale Race');
    try {
      const { updatedAt } = await g.read();
      const saves = await Promise.all(
        [g.owner, g.bob].map((ctx, i) =>
          trpcMutation(ctx, 'expenses.update', {
            groupId: g.groupId,
            expenseId: g.expenseId,
            title: `Groceries ${i}`,
            expectedUpdatedAt: updatedAt,
          }),
        ),
      );
      expect(saves.map((res) => res.status()).sort()).toEqual([200, 409]);
      expect((await g.read()).title).toBe(`Groceries ${saves.findIndex((res) => res.ok())}`);

      const expected = { name: 'Stale Race', description: null, currency: 'USD' };
      const renames = await Promise.all(
        [g.owner, g.bob].map((ctx, i) =>
          trpcMutation(ctx, 'groups.update', { groupId: g.groupId, name: `Stale Race ${i}`, expected }),
        ),
      );
      expect(renames.map((res) => res.status()).sort()).toEqual([200, 409]);
    } finally {
      await g.dispose();
    }
  });
});
