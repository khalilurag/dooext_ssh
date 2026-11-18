#!/usr/bin/env node
'use strict';

/**
 * Boots the real Electron app with DOOEXT_SMOKE=1, waits for the renderer to
 * load, and prints a JSON line describing what it found (console errors, DOM
 * probe). Exits non-zero if the renderer logged an error. Useful in CI or
 * before an installer build.
 */

const { spawn } = require('child_process');
const path = require('path');

const electron = require('electron'); // resolves to the electron binary path in Node

const cwd = path.join(__dirname, '..');
const child = spawn(electron, [cwd], {
  cwd,
  env: { ...process.env, DOOEXT_SMOKE: '1' },
  windowsHide: true,
});

let stdout = '';
let stderr = '';
child.stdout.on('data', (d) => {
  stdout += d.toString();
  process.stdout.write(d);
});
child.stderr.on('data', (d) => {
  stderr += d.toString();
});

const timer = setTimeout(() => {
  console.error('[smoke] timed out after 90s; killing electron');
  child.kill();
}, 90000);

child.on('close', (code) => {
  clearTimeout(timer);
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('SMOKE '));
  if (!line) {
    console.error('[smoke] no SMOKE line produced');
    console.error(stderr.trim());
    process.exit(1);
  }
  const payload = JSON.parse(line.slice('SMOKE '.length));
  console.log(`[smoke] probe: ${JSON.stringify(payload.probe || payload.error)}`);
  const errors = (payload.messages || []).filter((m) => !/^info|^log|^warning/.test(m));
  if (errors.length) {
    console.error(`[smoke] renderer reported: ${errors.join(' | ')}`);
    process.exit(1);
  }
  process.exit(code === 0 ? 0 : 1);
});
