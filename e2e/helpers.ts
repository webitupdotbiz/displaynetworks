import { expect, type Page, type TestInfo } from '@playwright/test';

export async function login(page: Page, testInfo: TestInfo): Promise<void> {
  await page.goto('/_login');
  await page.getByPlaceholder('Email').fill('admin@example.test');
  await page.getByPlaceholder('Password').fill(testInfo.config.metadata.e2ePassword);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page).toHaveURL(/\/_admin$/);
}
