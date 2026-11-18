'use strict';

// Temporary verification driver: connects to the running app over the devtools
// protocol and exercises the new UI (drawer, palette, theme, job strip, ping).
// Deleted once the phase is checked.

const http = require('http');
const fs = require('fs');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      })
      .on('error', reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const targets = await getJson('http://127.0.0.1:9371/json');
  const page = targets.find((target) => target.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });

  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const answer = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    const result = answer.result || {};
    if (result.exceptionDetails) {
      return { error: String(result.exceptionDetails.exception?.description || result.exceptionDetails.text) };
    }
    return result.result ? result.result.value : null;
  };

  const out = {};
  out.servers = await evaluate("document.querySelectorAll('#server-list .project-item').length");
  await evaluate("document.querySelector('#server-list .project-item').click(); true");
  await sleep(12000);
  out.headerTitle = await evaluate("(document.querySelector('#main .header h2')||{}).textContent || ''");
  out.crumbs = await evaluate("(document.querySelector('.crumbs')||{}).textContent || ''");
  out.bodyStart = await evaluate("(document.querySelector('#server-body').textContent||'').trim().slice(0, 70)");
  out.jobStrip = await evaluate("(() => { const n = document.getElementById('job-strip'); return n && !n.hidden ? n.textContent.replace(/\\s+/g,' ').trim().slice(0,120) : 'hidden'; })()");
  out.pings = await evaluate("[...document.querySelectorAll('.server-ping')].map((n) => n.className)");

  // Palette
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })); true");
  await sleep(400);
  out.paletteOpen = await evaluate("!document.getElementById('palette-root').hidden");
  out.paletteRows = await evaluate("document.querySelectorAll('.palette-row').length");
  out.paletteFocused = await evaluate("document.activeElement && document.activeElement.id");
  await evaluate("(() => { const i = document.getElementById('palette-input'); i.value = 'users'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
  await sleep(200);
  out.paletteFiltered = await evaluate("document.querySelectorAll('.palette-row').length");
  out.paletteFirst = await evaluate("(document.querySelector('.palette-row .palette-label')||{}).textContent || ''");
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) fs.writeFileSync('_shot-palette.png', Buffer.from(shot.result.data, 'base64'));
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
  await sleep(200);
  out.paletteClosed = await evaluate("document.getElementById('palette-root').hidden");

  // Drawer: open the Users tab and one account
  await evaluate("document.querySelector('[data-stab=\"users\"]').click(); true");
  await sleep(9000);
  out.usersRows = await evaluate("document.querySelectorAll('#user-rows tr').length");
  await evaluate("document.querySelector('[data-sact=\"user-details\"]').click(); true");
  await sleep(600);
  out.drawerOpen = await evaluate("!document.getElementById('panel-root').hidden");
  out.mainVisible = await evaluate("!document.getElementById('main').hidden");
  out.drawerRole = await evaluate("(document.querySelector('.panel')||{}).getAttribute && document.querySelector('.panel').getAttribute('role')");
  out.focusInDrawer = await evaluate("Boolean(document.getElementById('panel-root').contains(document.activeElement))");
  out.drawerTitle = await evaluate("(document.querySelector('.panel h3')||{}).textContent || ''");
  const shot2 = await send('Page.captureScreenshot', { format: 'png' });
  if (shot2.result && shot2.result.data) fs.writeFileSync('_shot-drawer.png', Buffer.from(shot2.result.data, 'base64'));
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
  await sleep(400);
  out.drawerClosed = await evaluate("document.getElementById('panel-root').hidden");
  out.focusReturned = await evaluate("Boolean(document.querySelector('[data-sact=\"user-details\"]') && document.activeElement === document.querySelector('[data-sact=\"user-details\"]'))");

  // Theme
  await evaluate("document.querySelector('[data-theme-set=\"dark\"]').click(); true");
  await sleep(400);
  out.dark = await evaluate("({ bg: getComputedStyle(document.getElementById('main')).backgroundColor, text: getComputedStyle(document.body).color, table: getComputedStyle(document.querySelector('.table-wrap')||document.body).backgroundColor })");
  const shot3 = await send('Page.captureScreenshot', { format: 'png' });
  if (shot3.result && shot3.result.data) fs.writeFileSync('_shot-dark.png', Buffer.from(shot3.result.data, 'base64'));
  await evaluate("document.querySelector('[data-theme-set=\"system\"]').click(); true");

  console.log(JSON.stringify(out, null, 2));
  ws.close();
}

main().catch((error) => {
  console.log(JSON.stringify({ fatal: String(error && error.message) }));
  process.exit(1);
});
