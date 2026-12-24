import { expect, test } from '@playwright/test';

test('protects management routes and shows unknown management pages', async ({ page }) => {
  for (const route of ['/_channels', '/_rules', '/_admin']) {
    await page.goto(route);
    await expect(page).toHaveURL(/\/_login$/);
    await expect(page.getByRole('heading', { name: 'Please Log In' })).toBeVisible();
  }
  await page.goto('/_does-not-exist');
  await expect(page.getByRole('heading', { name: '404 Not Found' })).toBeVisible();
});
