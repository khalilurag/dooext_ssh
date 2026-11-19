'use strict';

/**
 * Playwright drives the real Electron app (not a mocked renderer), so the
 * fixtures are the app's own config: no dev server, no second copy of the UI.
 * Electron allows one instance at a time, hence `workers: 1`.
 */

const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './e2e',
  timeout: 60000,
  expect: { timeout: 15000 },
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
});
