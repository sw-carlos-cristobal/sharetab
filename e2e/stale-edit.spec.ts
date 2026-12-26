import { test, expect, type Page } from '@playwright/test';
import { authedContext, login, users, createTestGroup, trpcMutation, trpcQuery, trpcResult } from './helpers';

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
  /** Charlie joins, and Bob gives him $20 of the expense, leaving Alice $10 */
  const charlieTakesPart = async () => {
    const invite = await trpcMutation(group.owner, 'groups.createInvite', { groupId: group.groupId });
    const { token } = (await invite.json()).result.data.json;
    const charlie = await authedContext(users.charlie.email, users.charlie.password);
    expect((await trpcMutation(charlie, 'groups.joinByInvite', { token })).ok()).toBe(true);
    await charlie.dispose();
    const { members } = await trpcResult(await trpcQuery(group.owner, 'groups.get', { groupId: group.groupId }));
    const charlieId: string = members.find(
      (m: { user: { id: string; email: string } }) => m.user.email === users.charlie.email,
    ).user.id;
    const res = await trpcMutation(bob, 'expenses.update', {
      groupId: group.groupId,
      expenseId,
      amount: 3000,
      splitMode: 'EXACT',
      shares: [
        { userId: aliceId, amount: 1000 },
        { userId: charlieId, amount: 2000 },
      ],
    });
    expect(res.ok()).toBe(true);
    return charlieId;
  };
  return { ...group, aliceId, bobId, bob, expenseId, read, bobEdits, charlieTakesPart };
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
const staleExpense = (page: Page) => page.getByText('This expense has changed since you opened it');
const loadLatest = (page: Page) => page.getByRole('button', { name: 'Load latest version' }).click();
/** What the exact split editor holds for each person */
const exactAmounts = (page: Page) =>
  page
    .locator('div.rounded-md.border.p-3:has(> input[type="number"])')
    .evaluateAll((rows) =>
      Object.fromEntries(
        rows.map((row) => [row.querySelector('span')!.textContent, row.querySelector('input')!.value]),
      ),
    );
/**
 * Fail one query of the page, leaving the others in its batched request alone, until `recover` is
 * called
 */
async function failQuery(page: Page, query: string) {
  let failing = true;
  let failures = 0;
  const procedures = (url: URL) => decodeURIComponent(url.pathname).split('/').at(-1)!.split(',');
  await page.route(
    (url) => procedures(url).includes(query),
    async (route) => {
      if (!failing) return route.fallback();
      const response = await route.fetch();
      const answers = await response.json();
      answers[procedures(new URL(route.request().url())).indexOf(query)] = {
        error: { json: { message: 'Down', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } } },
      };
      await route.fulfill({ response, json: answers });
      failures += 1;
    },
  );
  return {
    recover: () => {
      failing = false;
    },
    failures: () => failures,
  };
}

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

  // #370 is why the description itself isn't checked: clearing it doesn't stick yet
  test('group details: saving again after clearing the description works', async ({ page }) => {
    const g = await createTestGroup(users.alice.email, users.alice.password, [], 'Cleared Description');
    const read = async () => trpcResult(await trpcQuery(g.owner, 'groups.get', { groupId: g.groupId }));
    try {
      const res = await trpcMutation(g.owner, 'groups.update', { groupId: g.groupId, description: 'Weekly shop' });
      expect(res.ok()).toBe(true);
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`/en/groups/${g.groupId}/settings`);
      await expect(page.getByLabel('Description')).toHaveValue('Weekly shop');

      await page.getByLabel('Description').fill('');
      for (const name of ['Cleared Description A', 'Cleared Description B']) {
        await page.getByLabel('Name').fill(name);
        await page.getByRole('button', { name: 'Save changes' }).click();
        await expect.poll(async () => (await read()).name).toBe(name);
        await expect(page.getByRole('button', { name: 'Save changes' })).toBeEnabled();
      }
    } finally {
      await g.dispose();
    }
  });
});

// #576: what was left after #413
test.describe('Saving a form after the expense was restored or merged', () => {
  test('an expense deleted and restored meanwhile: the save is refused', async ({ page }) => {
    const g = await groceriesGroup('Stale After Restore');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`${expensePath(g.groupId, g.expenseId)}/edit`);
      await expect(page.locator('#amount')).toHaveValue('30.00');

      for (const proc of ['expenses.delete', 'expenses.restore']) {
        const res = await trpcMutation(g.bob, proc, { groupId: g.groupId, expenseId: g.expenseId });
        expect(res.ok()).toBe(true);
      }
      await page.locator('#title').fill('Groceries!');
      await saveExpense(page);
      await expect(staleExpense(page)).toBeVisible();
      expect((await g.read()).title).toBe('Groceries');
    } finally {
      await g.dispose();
    }
  });

  // A merge that only moved a share left the expense's version alone, so the form, which had read
  // the new member list on focus, saved the placeholder's part onto the people it still knew. By
  // shares, since that editor works the split out again for the current members.
  test('a placeholder merged meanwhile who only had a share: the save is refused', async ({ page }) => {
    const g = await groceriesGroup('Stale After Merge');
    try {
      const added = await trpcMutation(g.owner, 'groups.addPlaceholder', { groupId: g.groupId, name: 'Dave' });
      const daveId: string = (await added.json()).result.data.json.id;
      const edited = await trpcMutation(g.owner, 'expenses.update', {
        groupId: g.groupId,
        expenseId: g.expenseId,
        amount: 3000,
        splitMode: 'SHARES',
        shares: [
          { userId: g.aliceId, amount: 1500, shares: 1 },
          { userId: daveId, amount: 1500, shares: 1 },
        ],
      });
      expect(edited.ok()).toBe(true);
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`${expensePath(g.groupId, g.expenseId)}/edit`);
      await expect(page.locator('#amount')).toHaveValue('30.00');

      const merged = await trpcMutation(g.owner, 'groups.mergePlaceholder', {
        groupId: g.groupId,
        placeholderUserId: daveId,
        realUserId: g.bobId,
      });
      expect(merged.ok()).toBe(true);
      await refocus(page, 'expenses.get');
      await expect(page.getByText('Dave')).toHaveCount(0);
      await expect(page.getByText('former group members')).toHaveCount(0);
      await page.locator('#amount').fill('40');
      const saved = page.waitForResponse((r) => r.url().includes('expenses.update'));
      await saveExpense(page);
      await saved;

      const stored = await g.read();
      expect(stored.amount).toBe(3000);
      expect(amounts(stored)).toEqual({ [g.aliceId]: 1500, [g.bobId]: 1500 });
      await expect(staleExpense(page)).toBeVisible();
    } finally {
      await g.dispose();
    }
  });
});

test.describe('A form whose read failed when the page opened (#576)', () => {
  // The form opened on the group an earlier page had loaded, so Charlie, who joined since, looked
  // like a former member and his share went to the payer
  test('an expense: says so instead of using the old member list, and Retry opens the form', async ({ page }) => {
    const g = await groceriesGroup('Old Member List');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`/en/groups/${g.groupId}`);
      await page.locator(`a[href$="/expenses/${g.expenseId}"]`).first().click();
      const edit = page.locator(`a[href$="/expenses/${g.expenseId}/edit"]`);
      await expect(edit).toBeVisible();

      const charlieId = await g.charlieTakesPart();
      const { recover } = await failQuery(page, 'groups.get');
      await edit.click();
      await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 30000 });
      await expect(page.locator('#amount')).toHaveCount(0);

      recover();
      await page.getByRole('button', { name: 'Retry' }).click();
      await expect(page.locator('#amount')).toHaveValue('30.00');
      expect(await exactAmounts(page)).toMatchObject({ 'Alice Johnson': '10.00', 'Charlie Brown': '20.00' });
      await expect(page.getByText('former group members')).toHaveCount(0);

      // A read that fails later, behind the open form, leaves it alone
      const later = await failQuery(page, 'expenses.get');
      await page.locator('#title').fill('Groceries!');
      await refocus(page, 'expenses.get');
      // The read and its three retries
      await expect.poll(later.failures, { timeout: 30000 }).toBe(4);
      later.recover();
      await expect(page.locator('#title')).toHaveValue('Groceries!');
      await saveExpense(page);
      await page.waitForURL((url) => url.pathname === expensePath(g.groupId, g.expenseId));
      const stored = await g.read();
      expect(stored.title).toBe('Groceries!');
      expect(amounts(stored)).toEqual({ [g.aliceId]: 1000, [charlieId]: 2000 });
    } finally {
      await g.dispose();
    }
  });

  // Reading only the expense again would pair it with a member list from before Charlie joined
  test('an expense: Retry reads the member list again too', async ({ page }) => {
    const g = await groceriesGroup('Retry Reads Both');
    try {
      await login(page, users.alice.email, users.alice.password);
      const { recover } = await failQuery(page, 'expenses.get');
      await page.goto(`${expensePath(g.groupId, g.expenseId)}/edit`);
      await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 30000 });

      await g.charlieTakesPart();
      recover();
      await page.getByRole('button', { name: 'Retry' }).click();
      await expect(page.locator('#amount')).toHaveValue('30.00');
      expect(await exactAmounts(page)).toEqual({ 'Alice Johnson': '10.00', 'Bob Smith': '', 'Charlie Brown': '20.00' });
    } finally {
      await g.dispose();
    }
  });

  test('group details: says so instead of showing the old details, and Retry opens the page', async ({ page }) => {
    const g = await groceriesGroup('Old Details');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`/en/groups/${g.groupId}`);
      await expect(page.getByRole('heading', { name: 'Old Details' })).toBeVisible();
      const res = await trpcMutation(g.bob, 'groups.update', { groupId: g.groupId, name: 'Renamed by Bob' });
      expect(res.ok()).toBe(true);

      const { recover } = await failQuery(page, 'groups.get');
      await page.locator(`a[href$="/groups/${g.groupId}/settings"]`).first().click();
      await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 30000 });
      await expect(page.getByLabel('Name')).toHaveCount(0);

      recover();
      await page.getByRole('button', { name: 'Retry' }).click();
      await expect(page.getByLabel('Name')).toHaveValue('Renamed by Bob');
    } finally {
      await g.dispose();
    }
  });
});

test.describe('Reload on a refused save (#576)', () => {
  test('an expense: takes what someone else changed and keeps the rest as typed', async ({ page }) => {
    const g = await groceriesGroup('Reload Expense');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`${expensePath(g.groupId, g.expenseId)}/edit`);
      await expect(page.locator('#amount')).toHaveValue('30.00');

      await g.bobEdits();
      // The page has Bob's version behind the form, which still goes by the one it was filled from
      await refocus(page, 'expenses.get');
      await page.locator('#title').fill('Groceries!');
      await page.locator('#category').fill('Food');
      await page.locator('#amount').fill('31');
      await saveExpense(page);
      await expect(staleExpense(page)).toBeVisible();

      await loadLatest(page);
      await expect(page.locator('#amount')).toHaveValue('45.00');
      expect(await exactAmounts(page)).toEqual({ 'Alice Johnson': '5.00', 'Bob Smith': '40.00' });
      await expect(page.locator('#title')).toHaveValue('Groceries!');
      await expect(page.locator('#category')).toHaveValue('Food');
      await expect(staleExpense(page)).toHaveCount(0);
      // The typed 31 is gone, so the notice says so
      await expect(page.getByText('The amount, currency, exchange rate or split had changed')).toBeVisible();

      await saveExpense(page);
      await page.waitForURL((url) => url.pathname === expensePath(g.groupId, g.expenseId));
      const stored = await g.read();
      expect(stored).toMatchObject({ title: 'Groceries!', category: 'Food', amount: 4500, splitMode: 'EXACT' });
      expect(amounts(stored)).toEqual({ [g.aliceId]: 500, [g.bobId]: 4000 });
    } finally {
      await g.dispose();
    }
  });

  test('an expense: a typed split stays when someone else only changed the title', async ({ page }) => {
    const g = await groceriesGroup('Reload Expense Split');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`${expensePath(g.groupId, g.expenseId)}/edit`);
      await expect(page.locator('#amount')).toHaveValue('30.00');

      const res = await trpcMutation(g.bob, 'expenses.update', {
        groupId: g.groupId,
        expenseId: g.expenseId,
        title: 'Weekly shop',
      });
      expect(res.ok()).toBe(true);
      await page.locator('#amount').fill('50');
      await page.getByRole('button', { name: /^Exact/ }).click();
      const editor = page.locator('div.rounded-md.border.p-3 > input[type="number"]');
      await editor.nth(0).fill('20');
      await editor.nth(1).fill('30');
      const typed = await exactAmounts(page);
      await saveExpense(page);
      await expect(staleExpense(page)).toBeVisible();

      // One that fails says so and can be tried again
      const { recover } = await failQuery(page, 'expenses.get');
      const save = page.getByRole('button', { name: 'Save changes' });
      await loadLatest(page);
      // A save sent now would be refused, and a reload that succeeds would clear the refusal
      await expect(save).toBeDisabled();
      await expect(page.getByText('Something went wrong. Please try again.')).toBeVisible({ timeout: 30000 });
      await expect(save).toBeEnabled();
      recover();
      await loadLatest(page);

      await expect(page.locator('#title')).toHaveValue('Weekly shop');
      await expect(page.locator('#amount')).toHaveValue('50');
      await expect(page.getByText('everything else you typed is still here')).toBeVisible();
      expect(await exactAmounts(page)).toEqual(typed);
      await saveExpense(page);
      await page.waitForURL((url) => url.pathname === expensePath(g.groupId, g.expenseId));
      const stored = await g.read();
      expect(stored).toMatchObject({ title: 'Weekly shop', amount: 5000, splitMode: 'EXACT' });
      expect(Object.values(amounts(stored)).sort()).toEqual([2000, 3000]);
    } finally {
      await g.dispose();
    }
  });

  // The page hears about the new member list from React Query a 0 ms timer after the reads finish.
  // When the form rendered before that, Charlie looked like a former member and his share went to
  // the payer. The longer timer makes sure the form renders first. The split is an exact one before
  // and after, so the same editor has to take the new amounts.
  test('an expense: someone who joined meanwhile keeps their share', async ({ page }) => {
    const g = await groceriesGroup('Reload New Member');
    try {
      const exact = await trpcMutation(g.owner, 'expenses.update', {
        groupId: g.groupId,
        expenseId: g.expenseId,
        amount: 3000,
        splitMode: 'EXACT',
        shares: [
          { userId: g.aliceId, amount: 1500 },
          { userId: g.bobId, amount: 1500 },
        ],
      });
      expect(exact.ok()).toBe(true);
      await login(page, users.alice.email, users.alice.password);
      await page.addInitScript(() => {
        const setTimeoutNow = window.setTimeout.bind(window);
        window.setTimeout = ((run: TimerHandler, ms?: number, ...args: unknown[]) =>
          setTimeoutNow(run, ms || 20, ...args)) as typeof window.setTimeout;
      });
      await page.goto(`${expensePath(g.groupId, g.expenseId)}/edit`);
      await expect(page.locator('#amount')).toHaveValue('30.00');

      const charlieId = await g.charlieTakesPart();
      await page.locator('#title').fill('Groceries!');
      await saveExpense(page);
      await expect(staleExpense(page)).toBeVisible();
      await loadLatest(page);
      await expect(page.getByText('This is the latest version now')).toBeVisible();
      await expect(page.getByText('Charlie Brown').last()).toBeVisible();
      expect(await exactAmounts(page)).toEqual({ 'Alice Johnson': '10.00', 'Bob Smith': '', 'Charlie Brown': '20.00' });

      await saveExpense(page);
      await page.waitForURL((url) => url.pathname === expensePath(g.groupId, g.expenseId));
      const stored = await g.read();
      expect(stored.title).toBe('Groceries!');
      expect(amounts(stored)).toEqual({ [g.aliceId]: 1000, [charlieId]: 2000 });
    } finally {
      await g.dispose();
    }
  });

  test('group details: takes what someone else changed and keeps the rest as typed', async ({ page }) => {
    const g = await groceriesGroup('Reload Details');
    try {
      await login(page, users.alice.email, users.alice.password);
      await page.goto(`/en/groups/${g.groupId}/settings`);
      await expect(page.getByLabel('Name')).toHaveValue('Reload Details');

      const res = await trpcMutation(g.bob, 'groups.update', { groupId: g.groupId, name: 'Renamed by Bob' });
      expect(res.ok()).toBe(true);
      await page.getByLabel('Description').fill('Weekly shop');
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByText("This group's details have changed since you opened this page")).toBeVisible();

      await loadLatest(page);
      await expect(page.getByLabel('Name')).toHaveValue('Renamed by Bob');
      await expect(page.getByLabel('Description')).toHaveValue('Weekly shop');
      await expect(page.getByText("This group's details have changed since you opened this page")).toHaveCount(0);

      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByText('Saved!')).toBeVisible();
      const stored = await trpcResult(await trpcQuery(g.owner, 'groups.get', { groupId: g.groupId }));
      expect(stored).toMatchObject({ name: 'Renamed by Bob', description: 'Weekly shop' });
    } finally {
      await g.dispose();
    }
  });
});
