'use strict';

// Temporary driver for the account data grid: sorting, density, row menu, row click.

const http = require('http');
const fs = require('fs');

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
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
    if (result.exceptionDetails) return { error: String(result.exceptionDetails.exception?.description || result.exceptionDetails.text) };
    return result.result ? result.result.value : null;
  };

  const out = {};
  await evaluate("document.querySelector('#server-list .project-item').click(); true");
  await sleep(11000);
  await evaluate("document.querySelector('[data-stab=\"users\"]').click(); true");
  await sleep(9000);
  out.headers = await evaluate("document.querySelectorAll('#users-table .th-sort').length");
  out.initial = await evaluate("({ sort: document.getElementById('th-uid').getAttribute('aria-sort'), first: document.querySelector('#user-rows tr td .mono').textContent })");
  await evaluate("document.getElementById('th-name').querySelector('button').click(); true");
  await sleep(500);
  out.afterSort = await evaluate("({ sort: document.getElementById('th-name').getAttribute('aria-sort'), first: document.querySelector('#user-rows tr td .mono').textContent })");
  await evaluate("document.querySelector('[data-sact=\"grid-density\"]').click(); true");
  await sleep(400);
  out.density = await evaluate("document.getElementById('users-table').dataset.density");
  await evaluate("document.querySelector('[data-sact=\"user-menu\"]').click(); true");
  await sleep(300);
  out.menu = await evaluate("(() => { const m = document.querySelector('.row-menu'); return { open: m && !m.hidden, items: m ? m.querySelectorAll('button').length : 0, labels: m ? [...m.querySelectorAll('button')].map(b => b.textContent) : [] }; })()");
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) fs.writeFileSync('_shot-grid.png', Buffer.from(shot.result.data, 'base64'));
  await evaluate("document.querySelector('#user-rows tr td .mono').click(); true");
  await sleep(600);
  out.rowOpensDrawer = await evaluate("!document.getElementById('panel-root').hidden");
  out.drawerTitle = await evaluate("(document.querySelector('.panel h3')||{}).textContent || ''");
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
  await sleep(300);
  out.closed = await evaluate("document.getElementById('panel-root').hidden");
  out.jobs = await evaluate("(document.getElementById('job-strip')||{}).textContent || ''");
  console.log(JSON.stringify(out, null, 2));
  ws.close();
}

main().catch((error) => {
  console.log(JSON.stringify({ fatal: String(error && error.message) }));
  process.exit(1);
});
