#!/usr/bin/env node
'use strict';

/**
 * End-to-end check of the Share tab's Open and Copy buttons, driven through the
 * real renderer action → preload bridge → main-process IPC path.
 *
 * `DOOEXT_OPEN_LOG` makes the main process record the URL it would hand to the
 * OS browser instead of launching one, so the assertion is about the URL that
 * actually arrived at the launch step — not about a link that merely looks
 * right in the DOM. Copy is checked against the real clipboard.
 *
 * Needs the live server from this project (srv_odoo_local) with a container
 * published on the network and one published on 127.0.0.1. Run: npm run test:share
 */

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const cwd = path.join(__dirname, '..');
const electron = require('electron');
const PORT = Number(process.env.SHARE_TEST_PORT || 9333);
const logPath = path.join(os.tmpdir(), `dooext-open-${process.pid}.log`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const failures = [];
function check(ok, message) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}`);
  if (!ok) failures.push(message);
}

const get = (suffix) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path: suffix }, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve(body));
      })
      .on('error', reject);
  });

async function connect() {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const targets = JSON.parse(await get('/json/list'));
      const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      if (!page) throw new Error('no page target');
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      const waiting = new Map();
      const exceptions = [];
      let nextId = 0;
      ws.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.method === 'Runtime.exceptionThrown') {
          exceptions.push(String((message.params.exceptionDetails.exception || {}).description || message.params.exceptionDetails.text));
        }
        if (message.id && waiting.has(message.id)) {
          waiting.get(message.id)(message);
          waiting.delete(message.id);
        }
      });
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve);
        ws.addEventListener('error', reject);
      });
      const send = (method, params) =>
        new Promise((resolve) => {
          nextId += 1;
          waiting.set(nextId, resolve);
          ws.send(JSON.stringify({ id: nextId, method, params }));
        });
      await send('Runtime.enable', {});
      return { send, close: () => ws.close(), exceptions };
    } catch (error) {
      await sleep(500);
    }
  }
  throw new Error('the app never exposed a debugging target');
}

function clipboardText() {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8' }).trim();
  } catch (error) {
    return '';
  }
}

const PRELUDE = `
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (find, ms) => {
    const start = performance.now();
    while (performance.now() - start < ms) {
      const value = find();
      if (value) return value;
      await sleep(200);
    }
    return null;
  };
`;

// Phase one: the Share tab under Docker, and the panel it opens.
const driveServer = `(async () => {
  ${PRELUDE}
  const server = await waitFor(() => document.querySelector('#server-list button'), 30000);
  if (!server) throw new Error('no server in the sidebar');
  server.click();
  await sleep(1500);

  const dockerTab = document.querySelector('[data-stab="docker"]');
  if (!dockerTab) throw new Error('no Docker tab');
  dockerTab.click();
  const strip = await waitFor(() => document.querySelector('.subtabs'), 90000);
  if (!strip) throw new Error('the Docker tab never finished reading');

  const shareTab = [...document.querySelectorAll('.subtabs button')].find((button) => /Share/.test(button.textContent));
  if (!shareTab) throw new Error('no Share section');
  shareTab.click();
  await sleep(800);

  const rows = [...document.querySelectorAll('#server-body table tbody tr')];
  const pick = (name) => rows.find((row) => row.textContent.includes(name)) || null;
  const networkRow = pick('testodoo6');
  const loopbackRow = pick('testodoo5');
  if (!networkRow) throw new Error('testodoo6 is not listed in Share');

  const shown = networkRow.children[1].textContent.trim();
  const openButton = networkRow.querySelector('[data-sact="share-open"]');
  const copyButton = networkRow.querySelector('[data-copy]');
  const result = {
    shown,
    openUrl: openButton ? openButton.dataset.url : null,
    copyUrl: copyButton ? copyButton.dataset.copy : null,
    loopback: loopbackRow
      ? {
          text: loopbackRow.children[1].textContent.trim(),
          hasOpen: Boolean(loopbackRow.querySelector('[data-sact="share-open"]')),
        }
      : null,
  };

  if (openButton) {
    openButton.click();
    await sleep(900);
  }
  result.toasts = [...document.querySelectorAll('#toasts *')].map((node) => node.textContent.trim()).filter(Boolean);

  if (copyButton) {
    copyButton.click();
    await sleep(500);
  }

  // The panel's Open button is a second click path into the same handler.
  const manage = networkRow.querySelector('[data-sact="share-panel"]');
  if (manage) {
    manage.click();
    const panel = await waitFor(() => document.querySelector('#panel-root .panel'), 20000);
    if (panel) {
      const panelOpen = panel.querySelector('[data-sact="share-open"]');
      result.panelUrl = panelOpen ? panelOpen.dataset.url : null;
      if (panelOpen) {
        panelOpen.click();
        await sleep(900);
      }
      const closeButton = panel.querySelector('[data-panel-close]');
      if (closeButton) closeButton.click();
      await sleep(300);
    }
  }

  // A link the OS must not be asked to open: the refusal has to come back as a
  // value the renderer can show, not as a silent no-op.
  result.badUrl = await window.dooext.openExternal('not-a-url');
  return result;
})()`;

// Phase two: the Application view's own Share dialog.
const driveLocal = `(async () => {
  ${PRELUDE}
  const app = await waitFor(() => document.querySelector('#project-list button'), 20000);
  if (!app) throw new Error('no application in the sidebar');
  app.click();
  await sleep(1200);
  const shareApp = await waitFor(() => document.querySelector('[data-act="share-app"]'), 20000);
  if (!shareApp) throw new Error('the application view never came back');
  shareApp.click();
  const panel = await waitFor(() => document.querySelector('#panel-root .panel'), 20000);
  if (!panel) throw new Error('the local Share dialog never opened');

  const link = ((panel.querySelector('.share-link') || {}).textContent || '').trim();
  const openLocal = panel.querySelector('[data-local-open]');
  const copyLocal = panel.querySelector('[data-local-copy]');
  const result = { link, opened: openLocal ? openLocal.dataset.localOpen : null, copied: copyLocal ? copyLocal.dataset.localCopy : null };
  if (openLocal) {
    openLocal.click();
    await sleep(900);
    result.toasts = [...document.querySelectorAll('#toasts *')].map((node) => node.textContent.trim()).filter(Boolean);
  }
  if (copyLocal) {
    copyLocal.click();
    await sleep(600);
  }
  const closeButton = panel.querySelector('[data-panel-close]');
  if (closeButton) closeButton.click();
  return result;
})()`;

(async () => {
  fs.writeFileSync(logPath, '');
  const child = spawn(electron, [cwd, `--remote-debugging-port=${PORT}`], {
    cwd,
    env: { ...process.env, DOOEXT_OPEN_LOG: logPath },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk.toString()));

  const stop = () => {
    try {
      child.kill();
    } catch (error) {
      /* already gone */
    }
  };
  const opened = () =>
    fs
      .readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);

  try {
    const { send, close, exceptions } = await connect();
    const evaluate = async (expression) => {
      const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (reply.result.exceptionDetails) {
        throw new Error(`the click path threw: ${reply.result.exceptionDetails.exception.description || reply.result.exceptionDetails.text}`);
      }
      return reply.result.result.value;
    };

    const parsed = await evaluate(driveServer);
    const serverClipboard = clipboardText();
    console.log(`share tab: ${JSON.stringify(parsed)}`);

    check(/^https?:\/\//.test(parsed.shown), `the row shows a real URL (${parsed.shown})`);
    check(parsed.openUrl === parsed.shown, 'the Open button carries the URL the row displays');
    check(parsed.copyUrl === parsed.shown, 'the Copy button carries the URL the row displays');
    check(serverClipboard === parsed.shown, `the clipboard holds ${parsed.shown} (got ${serverClipboard})`);

    await sleep(600);
    let launches = opened();
    check(launches[0] === parsed.shown, `shell.openExternal received the row URL (${JSON.stringify(launches)})`);
    check(parsed.panelUrl == null || parsed.panelUrl === parsed.shown, `the panel's Open carries the same URL (${parsed.panelUrl})`);
    check(
      parsed.panelUrl == null || launches.filter((url) => url === parsed.shown).length >= 2,
      `the panel Open reached the launch step too (${JSON.stringify(launches)})`,
    );
    check(
      parsed.badUrl && parsed.badUrl.ok === false && /http/i.test(parsed.badUrl.error || ''),
      `a non-web link is refused with a reason (${JSON.stringify(parsed.badUrl)})`,
    );
    if (parsed.loopback) {
      check(!parsed.loopback.hasOpen, 'a loopback publish offers no Open button (it could only fail)');
      check(/127\.0\.0\.1:\d+/.test(parsed.loopback.text), `the loopback row shows 127.0.0.1 (${parsed.loopback.text})`);
    }
    check(parsed.toasts.every((text) => !/could not|failed/i.test(text)), `no failure toast after Open (${JSON.stringify(parsed.toasts)})`);

    const local = await evaluate(driveLocal);
    const localClipboard = clipboardText();
    console.log(`application dialog: ${JSON.stringify(local)}`);


    check(/^http:\/\/\d+\.\d+\.\d+\.\d+:\d+/.test(local.link), `the local dialog shows a URL (${local.link})`);
    check(local.opened === local.link, 'the local Open button carries that URL');
    check(local.copied === local.link, 'the local Copy button carries that URL');
    launches = opened();
    check(launches[launches.length - 1] === local.link, `the local Open reached the launch step (${JSON.stringify(launches)})`);
    check(localClipboard === local.link, `the clipboard holds the local URL (got ${localClipboard})`);

    check(exceptions.length === 0, `no renderer exception (${exceptions.slice(0, 2).join(' | ')})`);
    close();
  } catch (error) {
    check(false, `harness error: ${error.message}`);
    if (stderr.trim()) console.error(stderr.trim().slice(0, 1200));
  } finally {
    stop();
  }

  try {
    fs.unlinkSync(logPath);
  } catch (error) {
    /* nothing to clean */
  }

  console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
  process.exit(failures.length ? 1 : 0);
})();
