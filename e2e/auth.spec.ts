import { expect, test } from '@playwright/test';
import { login } from './helpers';

test('rejects invalid credentials and permits a successful login and logout', async ({ page }, testInfo) => {
  await page.goto('/_login');
  const submit = page.getByRole('button', { name: 'Login' });
  await expect(submit).toBeDisabled();
  await page.getByPlaceholder('Email').fill('admin@example.test');
  await page.getByPlaceholder('Password').fill('incorrect-password');
  await submit.click();
  await expect(page.getByRole('alert')).toContainText('Invalid email or password');
  await expect(page).toHaveURL(/\/_login$/);

  await login(page, testInfo);
  await expect(page.getByText('admin@example.test')).toBeVisible();
  await page.reload();
  await expect(page.getByText('admin@example.test')).toBeVisible();
  await page.locator('#userDropdownButton').click();
  await page.getByRole('link', { name: 'Logout' }).click();
  await expect(page).toHaveURL(/\/_login$/);
  await page.goto('/_admin');
  await expect(page).toHaveURL(/\/_login$/);
});

test('switches between login and password recovery', async ({ page }) => {
  await page.goto('/_login');
  await page.getByText('Forgot Password?').click();
  await expect(page.getByRole('heading', { name: 'Forgot Password?' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send Reset Password Link' })).toBeDisabled();
  await page.getByText('Login', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Please Log In' })).toBeVisible();
});
