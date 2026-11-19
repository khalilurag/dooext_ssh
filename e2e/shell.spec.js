'use strict';

/**
 * The flows that must work on any machine, with no server involved: the app
 * boots, the sidebar and theme switch are there, the command palette opens and
 * closes, and Settings renders.
 */

const path = require('path');
const { test, expect, _electron: electron } = require('@playwright/test');

const ROOT = path.join(__dirname, '..');

test.describe('the application shell', () => {
  let app;
  let win;

  test.beforeAll(async () => {
    app = await electron.launch({ args: [ROOT], env: { ...process.env, DOOEXT_E2E: '1' } });
    win = await app.firstWindow();
    // The sidebar is static markup; boot() wires the shortcuts once app:info
    // answers, so wait for the header it renders before driving the window.
    await win.waitForSelector('.sidebar');
    await win.waitForSelector('#main .header h2', { timeout: 30000 });
  });

  test.afterAll(async () => {
    await app.close();
  });

  test('starts with the sidebar, the three theme buttons and a main pane', async () => {
    await expect(win.locator('.sidebar h1')).toHaveText("Local Odoo's");
    await expect(win.locator('.theme-btn')).toHaveCount(3);
    await expect(win.locator('#main')).toBeVisible();
    await expect(win.locator('#new-project')).toBeVisible();
  });

  test('has no console errors on boot', async () => {
    const errors = [];
    win.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await win.reload();
    await win.waitForSelector('.sidebar');
    await win.waitForSelector('#main .header h2', { timeout: 30000 });
    expect(errors).toEqual([]);
  });

  test('opens the command palette with Ctrl+K and closes it with Escape', async () => {
    await win.locator('body').click();
    await win.keyboard.press('Control+k');
    const palette = win.locator('#palette-root');
    await expect(palette).toBeVisible();
    await expect(palette.locator('input')).toBeFocused();
    await win.keyboard.press('Escape');
    await expect(palette).toBeHidden();
  });

  test('shows the settings screen and comes back from it', async () => {
    await win.locator('#settings-btn').click();
    await expect(win.locator('#main .header h2')).toHaveText('Settings');
    await win.locator('#main [data-set="close"]').click();
    await expect(win.locator('#main .header h2')).not.toHaveText('Settings');
  });
});
