import { defineConfig, devices } from '@playwright/test';
import { randomBytes } from 'node:crypto';

const password = randomBytes(24).toString('hex');

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  expect: { timeout: 5000 },
  workers: 1,
  metadata: { e2ePassword: password },
  use: {
    baseURL: 'http://127.0.0.1:4310',
    headless: true,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } }
  ],
  webServer: [
    {
      command: 'node e2e/server.mjs',
      url: 'http://127.0.0.1:4311/_api/users',
      reuseExistingServer: false,
      timeout: 120_000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
      env: {
        APP_ADMIN_LOGIN_EMAIL: 'admin@example.test',
        APP_ADMIN_LOGIN_PASSWORD: password,
        TOKEN_SECRET: randomBytes(32).toString('hex'),
        REFRESH_TOKEN_SECRET: randomBytes(32).toString('hex'),
      },
    },
    {
      command: 'npx ng serve --host 127.0.0.1 --port 4310 --proxy-config e2e/proxy.conf.json',
      url: 'http://127.0.0.1:4310',
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
