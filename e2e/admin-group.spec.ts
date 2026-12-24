import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { login } from './helpers';

test('admin can access its channels, rules, users, and group admins', async ({ page }, testInfo) => {
  const suffix = randomUUID();
  await login(page, testInfo);

  await page.locator('#userDropdownButton').click();
  for (const label of ['Channels', 'Rules', 'Users', 'Group Admins']) {
    await expect(page.getByRole('link', { name: label })).toBeVisible();
  }
  await page.getByRole('link', { name: 'Channels' }).click();
  await page.getByTitle('Add Channel').click();
  await page.getByPlaceholder('Name', { exact: true }).fill(`admin-${suffix}`);
  await page.getByPlaceholder('Content URL').fill('https://example.com/content');
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByText(`admin-${suffix}`, { exact: true })).toBeVisible();

  await page.locator('#userDropdownButton').click();
  await page.getByRole('link', { name: 'Rules' }).click();
  await page.getByTitle('Add Rule').click();
  await page.getByPlaceholder('Rule Name').fill(`Rule ${suffix}`);
  await page.getByPlaceholder('Content URL').fill('https://example.com/override');
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByText(`Rule ${suffix}`, { exact: true })).toBeVisible();

  await page.locator('#userDropdownButton').click();
  await page.getByRole('link', { name: 'Users' }).click();
  await expect(page.getByTitle('Add User')).toBeVisible();
  await page.getByTitle('Add User').click();
  await expect(page).toHaveURL(/\/_users\/new$/);
  await page.getByPlaceholder('Email').fill('member@example.test');
  const create = page.waitForRequest(request => request.url().endsWith('/_api/user') && request.method() === 'POST');
  await page.route('**/_api/user', route => route.fulfill({
    status: 201,
    json: { _id: 'member', email: 'member@example.test', role: 'admin-id', active: false, tags: [], notes: '', search: '' }
  }));
  await page.locator('form button[type="submit"]').click();
  expect((await create).postDataJSON().scope).toBe('members');
  await expect(page).toHaveURL(/\/_users$/);

  await page.locator('#userDropdownButton').click();
  await page.getByRole('link', { name: 'Group Admins' }).click();
  await expect(page.getByTitle('Add Group Admin')).toBeVisible();
});
