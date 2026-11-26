'use strict';

/**
 * The nav column and the account grid, against a configured server:
 *
 *   DOOEXT_E2E_SERVER_LABEL="odoo.local" npm run test:e2e
 *
 * Reading the Users tab and dragging a column edge change nothing on the host,
 * so this is safe against a real server; it only needs one to talk to.
 */

const path = require('path');
const { test, expect, _electron: electron } = require('@playwright/test');

const ROOT = path.join(__dirname, '..');
const LABEL = process.env.DOOEXT_E2E_SERVER_LABEL;
const NO_SERVER = LABEL ? '' : 'Set DOOEXT_E2E_SERVER_LABEL to the label of a configured server to run these.';

const colWidth = (win, name) =>
  win.evaluate((key) => {
    const col = document.querySelector(`#users-table col[data-col="${key}"]`);
    return col ? Math.round(col.getBoundingClientRect().width) : 0;
  }, name);

test.describe('an open server', () => {
  test.skip(Boolean(NO_SERVER), NO_SERVER);

  let app;
  let win;

  const openServer = async () => {
    await win.locator('#server-list .project-item', { hasText: LABEL }).first().click();
    await win.waitForSelector('.server-side [data-stab="users"]', { timeout: 30000 });
  };

  test.beforeAll(async () => {
    app = await electron.launch({ args: [ROOT], env: { ...process.env, DOOEXT_E2E: '1' } });
    win = await app.firstWindow();
    await win.waitForSelector('#main .header h2', { timeout: 30000 });
    await openServer();
  });

  test.afterAll(async () => {
    await app.close();
  });

  test('the sections get their own column left of the pane, not the rail', async () => {
    const side = win.locator('.server-layout > .server-side');
    await expect(side).toBeVisible();
    // The rail holds servers only; no section row belongs to it.
    await expect(win.locator('#server-list [data-stab]')).toHaveCount(0);
    await expect(side.locator('[data-stab="overview"]')).toHaveCount(1);
    await expect(side.locator('[data-stab="terminal"]')).toHaveCount(1);
    // ...and it really is to the left of the content it drives.
    const sideBox = await side.boundingBox();
    const paneBox = await win.locator('#server-body').boundingBox();
    expect(sideBox.x + sideBox.width).toBeLessThanOrEqual(paneBox.x + 1);
    await expect(win.locator('#server-list .server-ping').first()).toBeVisible();
  });

  test('resizes the account column and keeps the width across a reload', async () => {
    await win.locator('.server-side [data-stab="users"]').click();
    await expect(win.locator('#users-table')).toBeVisible({ timeout: 45000 });

    const handle = win.locator('#users-table .col-resize[data-col="name"]');
    const before = await colWidth(win, 'name');
    expect(before).toBeGreaterThan(0);

    const box = await handle.boundingBox();
    await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await win.mouse.down();
    await win.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 6 });
    await win.mouse.up();

    const after = await colWidth(win, 'name');
    expect(after).toBeGreaterThan(before + 40);
    const saved = await win.evaluate(() => JSON.parse(window.localStorage.getItem('dooext.grid.users') || '{}').name);
    expect(saved).toBe(after);

    // A reload rebuilds the table from the saved widths, not from the default.
    await win.reload();
    await win.waitForSelector('#main .header h2', { timeout: 30000 });
    await openServer();
    await win.locator('.server-side [data-stab="users"]').click();
    await expect(win.locator('#users-table')).toBeVisible({ timeout: 45000 });

    const stored = await win.evaluate(() => document.querySelector('#users-table col[data-col="name"]').style.width);
    expect(stored).toBe(`${saved}px`);
    expect(await colWidth(win, 'name')).toBe(after);

    // Leave no state behind for the next run.
    await handle.dblclick();
    await expect(win.locator('#users-table')).toBeVisible();
  });
});
