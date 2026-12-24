import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { login } from './helpers';

test('creates, searches, edits, and deletes a persisted channel', async ({ page }, testInfo) => {
  const name = `e2e-${randomUUID()}`;
  const updatedName = `${name}-updated`;
  await login(page, testInfo);
  await page.goto('/_channels');
  await page.getByTitle('Add Channel').click();
  await page.getByPlaceholder('Name', { exact: true }).fill(name);
  await page.getByPlaceholder('Content URL').fill('https://example.com/initial');
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/_channels$/);
  await expect(page.getByText(name, { exact: true })).toBeVisible();

  await page.reload();
  await page.locator('#search-input').pressSequentially('no-such-channel');
  await expect(page.getByText('There are no entries')).toBeVisible();
  await page.locator('#search-input').fill('');
  await page.locator('#search-input').pressSequentially(name);
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await page.getByRole('row').filter({ hasText: name }).getByTitle('Edit').click();
  await expect(page.getByPlaceholder('Content URL')).toHaveValue('https://example.com/initial');
  await page.getByPlaceholder('Name', { exact: true }).fill(updatedName);
  await page.getByPlaceholder('Content URL').fill('https://example.com/updated');
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/_channels$/);
  await expect(page.getByText(updatedName, { exact: true })).toBeVisible();

  await page.reload();
  await page.getByRole('row').filter({ hasText: updatedName }).getByTitle('Edit').click();
  await expect(page.getByPlaceholder('Content URL')).toHaveValue('https://example.com/updated');
  await page.getByTitle('Delete').click();
  await page.locator('#confirmEntryModal').getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(/\/_channels$/);
  await page.reload();
  await page.locator('#search-input').pressSequentially(updatedName);
  await expect(page.getByText('There are no entries')).toBeVisible();
  await expect(page.getByText(updatedName, { exact: true })).toHaveCount(0);
});
