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

  test('the one nav column collapses and remembers it across a reload', async () => {
    await win.locator('#sidebar-toggle').click();
    await expect(win.locator('#app')).toHaveClass(/collapsed/);
    await expect(win.locator('#sidebar-toggle')).toHaveAttribute('aria-expanded', 'false');

    await win.reload();
    await win.waitForSelector('#main .header h2', { timeout: 30000 });
    await expect(win.locator('#app')).toHaveClass(/collapsed/);
    await expect(win.locator('#sidebar-toggle')).toHaveAttribute('aria-expanded', 'false');

    // Leave the next tests an expanded column, the way a fresh profile looks.
    await win.locator('#sidebar-toggle').click();
    await expect(win.locator('#app')).not.toHaveClass(/collapsed/);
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

  test('keeps one nav surface and one tab stop for it', async () => {
    const columns = win.locator('aside .projects');
    await expect(columns).toHaveCount(2); // applications and servers, one column each
    const stops = await win.evaluate(() =>
      [...document.querySelectorAll('#server-list button')].filter((node) => node.tabIndex === 0).length,
    );
    expect(stops).toBeLessThanOrEqual(1);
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
