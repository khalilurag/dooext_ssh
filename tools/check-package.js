#!/usr/bin/env node
'use strict';

/**
 * Inspects the built bundle: every source file the app needs must be inside
 * resources/app.asar, and the packaged app must boot with no renderer errors
 * and render the Odoo credentials. Run after `npm run pack` / `npm run dist`.
 */

const fs = require('fs');
const path = require('path');
const asar = require('@electron/asar');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const archive = path.join(root, 'dist', 'win-unpacked', 'resources', 'app.asar');
const exe = path.join(root, 'dist', 'win-unpacked', 'dooext.exe');

if (!fs.existsSync(archive)) {
  console.error(`[check-package] missing ${archive}; run "npm run pack" first`);
  process.exit(1);
}

const entries = asar.listPackage(archive).map((entry) => entry.replace(/\\/g, '/'));
const required = [
  '/package.json',
  '/build/icon.ico',
  '/src/main/main.js',
  '/src/main/ipc.js',
  '/src/main/projects.js',
  '/src/main/provision.js',
  '/src/main/docker.js',
  '/src/main/ssh.js',
  '/src/main/servers.js',
  '/src/main/system.js',
  '/src/main/files.js',
  '/src/main/lib/system-parse.js',
  '/src/main/lib/remote-path.js',
  '/src/main/tunnel.js',
  '/src/main/odoo-http.js',
  '/src/main/lib/project-meta.js',
  '/src/main/lib/fsx.js',
  '/src/preload/preload.js',
  '/src/renderer/index.html',
  '/src/renderer/styles.css',
  '/src/renderer/app.js',
];

let failed = 0;
required.forEach((entry) => {
  const present = entries.includes(entry);
  if (!present) failed += 1;
  console.log(`${present ? 'PASS' : 'FAIL'}  asar contains ${entry}`);
});

// asar addresses entries with the platform separator, not forward slashes.
const provisionSource = asar.extractFile(archive, path.join('src', 'main', 'provision.js')).toString();
const hasCreate = /createAndStart/.test(provisionSource);
if (!hasCreate) failed += 1;
console.log(`${hasCreate ? 'PASS' : 'FAIL'}  packaged provision.js has createAndStart`);

if (!fs.existsSync(exe)) {
  console.error(`[check-package] missing ${exe}`);
  process.exit(1);
}

const userData = path.join(require('os').tmpdir(), 'dooext-pkgcheck');
fs.rmSync(userData, { recursive: true, force: true });
// The "=" form matters: Chromium ignores a space-separated value here, which
// sends the app to the default profile and into the running copy's single
// instance lock (it then exits silently, with no SMOKE line).
const child = spawn(exe, [`--user-data-dir=${userData}`], {
  env: { ...process.env, DOOEXT_SMOKE: '1' },
  windowsHide: true,
});

let out = '';
child.stdout.on('data', (d) => {
  out += d.toString();
});
const timer = setTimeout(() => child.kill(), 60000);

child.on('close', () => {
  clearTimeout(timer);
  const line = out.split(/\r?\n/).find((l) => l.startsWith('SMOKE '));
  fs.rmSync(userData, { recursive: true, force: true });
  if (!line) {
    console.error('[check-package] the packaged app produced no SMOKE line');
    process.exit(1);
  }
  const payload = JSON.parse(line.slice('SMOKE '.length));
  const probe = payload.probe || {};
  const errors = payload.messages || [];
  const checks = [
    ['renderer loaded with the preload bridge', probe.hasBridge === true],
    ['renderer reported no console messages', errors.length === 0],
    ['project list rendered', typeof probe.listItems === 'number'],
    ['Overview shows the Odoo login row', /Odoo login/.test(probe.mainText || '')],
    ['Overview shows the Odoo password row', /Odoo password/.test(probe.mainText || '')],
    ['sidebar shows its section label', probe.navLabel === 'Applications'],
    ['sidebar has the labelled new-application button', /New application/.test(probe.newButton || '')],
  ];
  checks.forEach(([label, ok]) => {
    if (!ok) failed += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  [${JSON.stringify(payload)}]`}`);
  });
  console.log(`CHECK-PACKAGE ${JSON.stringify({ failed })}`);
  process.exit(failed ? 1 : 0);
});
