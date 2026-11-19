'use strict';

/**
 * The flows that need a real host: reading a server, opening its terminal and
 * moving an account between standard and administrator.
 *
 * These are skipped unless the machine running them says which configured
 * server to use:
 *
 *   DOOEXT_E2E_SERVER_LABEL="Odoo local" npm run test:e2e
 *   DOOEXT_E2E_SERVER_LABEL="Odoo local" DOOEXT_E2E_ALLOW_MUTATIONS=1 npm run test:e2e
 *
 * Point it at a disposable machine. The account tests create a throwaway user,
 * promote it, demote it and delete it again, exactly what a person would do.
 */

const path = require('path');
const { test, expect, _electron: electron } = require('@playwright/test');

const ROOT = path.join(__dirname, '..');
const LABEL = process.env.DOOEXT_E2E_SERVER_LABEL;
const MUTATIONS = process.env.DOOEXT_E2E_ALLOW_MUTATIONS === '1';
const NO_SERVER = LABEL ? '' : 'Set DOOEXT_E2E_SERVER_LABEL to the label of a configured server to run these.';

test.describe('a configured server', () => {
  test.skip(Boolean(NO_SERVER), NO_SERVER);

  let app;
  let win;

  test.beforeAll(async () => {
    app = await electron.launch({ args: [ROOT], env: { ...process.env, DOOEXT_E2E: '1' } });
    win = await app.firstWindow();
    await win.waitForSelector('#server-list');
    const row = win.locator('#server-list .project-item', { hasText: LABEL }).first();
    await row.click();
    await win.waitForSelector('.server-side');
  });

  test.afterAll(async () => {
    await app.close();
  });

  test('reads the account list and opens an account in the drawer', async () => {
    await win.locator('.server-side').getByRole('button', { name: 'Users' }).click();
    await expect(win.locator('#users-table')).toBeVisible({ timeout: 45000 });
    const firstRow = win.locator('tr[data-user]').first();
    await expect(firstRow).toBeVisible();
    await firstRow.click();
    const drawer = win.locator('[role="dialog"]');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('[data-user-type="admin"]')).toBeVisible();
    await win.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  });

  test('opens a terminal on the host', async () => {
    await win.locator('.server-side').getByRole('button', { name: 'Terminal' }).click();
    await expect(win.locator('.xterm')).toBeVisible({ timeout: 30000 });
  });

  test('creates, promotes, demotes and deletes an account', async () => {
    test.skip(!MUTATIONS, 'Set DOOEXT_E2E_ALLOW_MUTATIONS=1 on a disposable server to run this.');
    const name = `dooext-e2e-${Date.now().toString().slice(-6)}`;

    await win.locator('.server-side').getByRole('button', { name: 'Users' }).click();
    await win.locator('[data-sact="user-create"]').click();
    await win.getByLabel('Username').fill(name);
    await win.locator('.panel button.btn.primary').last().click();

    const row = win.locator(`tr[data-user="${name}"]`);
    await expect(row).toBeVisible({ timeout: 45000 });

    await row.click();
    await win.locator('[data-user-type="admin"]').click();
    await expect(win.locator('[data-user-type="admin"]')).toHaveClass(/active/, { timeout: 30000 });

    await win.locator('[data-user-type="standard"]').click();
    await expect(win.locator('[data-user-type="standard"]')).toHaveClass(/active/, { timeout: 30000 });
    await win.keyboard.press('Escape');

    await win.locator(`[data-sact="user-menu"][data-name="${name}"]`).click();
    await win.locator(`[data-sact="user-delete"][data-name="${name}"]`).click();
    await win.locator('.panel button.btn.danger').last().click();
    await expect(win.locator(`tr[data-user="${name}"]`)).toHaveCount(0, { timeout: 45000 });
  });
});
