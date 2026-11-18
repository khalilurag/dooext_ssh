'use strict';

const fs = require('fs');
const path = require('path');

const ssh = require('./ssh');
const servers = require('./servers');
const remotePath = require('./lib/remote-path');
const { sections, parseListing } = require('./lib/system-parse');

/**
 * The file manager: everything under a remote project's folder on the server,
 * reached with the same ssh connection the rest of the app uses. No SFTP
 * library — `ls`, `head | base64`, `tail` and `scp` cover browsing, reading,
 * writing, tailing and uploading, and keep the app dependency-free.
 *
 * Writes go through stdin as base64, so a file containing quotes, `$`, CRLF or
 * anything else arrives byte for byte instead of being mangled by a shell.
 */

const MAX_VIEW_BYTES = 262144; // 256 KiB in the editor
const MAX_TAIL_LINES = 2000;

function serverFor(project) {
  const server = project && project.remote ? servers.get(project.remote.serverId) : null;
  if (!server) throw new Error('Its server is no longer configured (Settings → Servers).');
  return server;
}

function rootFor(project) {
  if (!project || project.kind !== 'remote' || !project.remote) return null;
  return String(project.remote.path || '').replace(/\/+$/, '');
}

function ensureRemote(project) {
  const root = rootFor(project);
  if (!root) throw new Error('This application does not run on a server.');
  return root;
}

async function list(project, relative = '') {
  const server = serverFor(project);
  const root = ensureRemote(project);
  const clean = remotePath.normalize(relative);
  const dir = remotePath.join(root, clean);

  const result = await ssh.run(server, `ls -la --time-style=long-iso -- ${ssh.shellQuote(dir)} 2>&1`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };

  return { ok: true, root, path: clean, entries: parseListing(result.stdout) };
}

async function read(project, relative) {
  const server = serverFor(project);
  const root = ensureRemote(project);
  const clean = remotePath.normalize(relative);
  if (!clean) return { ok: false, error: 'Pick a file first.' };
  const file = remotePath.join(root, clean);

  const command = [
    "echo '##size'",
    `stat -c %s -- ${ssh.shellQuote(file)} 2>&1`,
    "echo '##content'",
    `head -c ${MAX_VIEW_BYTES} -- ${ssh.shellQuote(file)} 2>/dev/null | base64 -w 0`,
    "echo '##end'",
  ].join('\n');

  const result = await ssh.run(server, command, { timeoutMs: 45000 });
  const parts = sections(result.stdout);
  const size = Number((parts.size || '').trim());
  if (!Number.isFinite(size)) {
    return { ok: false, error: (parts.size || '').split(/\r?\n/)[0] || 'Could not read that file.' };
  }

  const buffer = Buffer.from((parts.content || '').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  const binary = buffer.includes(0);
  return {
    ok: true,
    path: clean,
    size,
    truncated: size > MAX_VIEW_BYTES,
    binary,
    text: binary ? '' : buffer.toString('utf8'),
  };
}

async function write(project, relative, text) {
  const server = serverFor(project);
  const root = ensureRemote(project);
  const clean = remotePath.normalize(relative);
  if (!clean) return { ok: false, error: 'Open a file first.' };

  const file = remotePath.join(root, clean);
  const dir = remotePath.dirname(clean);
  const payload = Buffer.from(String(text == null ? '' : text), 'utf8').toString('base64');
  const target = dir ? remotePath.join(root, dir) : root;
  const command = `mkdir -p -- ${ssh.shellQuote(target)} && base64 -d > ${ssh.shellQuote(file)}`;

  const result = await ssh.runInput(server, command, `${payload}\n`, { timeoutMs: 120000 });
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
  return { ok: true, path: clean, size: Buffer.byteLength(String(text || ''), 'utf8') };
}

/** Copy local files (or a whole folder) into the current remote directory. */
async function upload(project, relative, localPaths = []) {
  const server = serverFor(project);
  const root = ensureRemote(project);
  const clean = remotePath.normalize(relative);
  const dir = remotePath.join(root, clean);

  const made = await ssh.run(server, `mkdir -p -- ${ssh.shellQuote(dir)}`, { timeoutMs: 30000 });
  if (made.code !== 0) return { ok: false, error: ssh.describeFailure(made) };

  const uploaded = [];
  for (const local of localPaths) {
    let isDir = false;
    try {
      isDir = fs.statSync(local).isDirectory();
    } catch {
      return { ok: false, error: `Cannot read ${local}.`, uploaded };
    }
    // eslint-disable-next-line no-await-in-loop
    const result = await ssh.upload(server, local, dir, { recursive: isDir, timeoutMs: 1800000 });
    if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result), uploaded };
    uploaded.push(path.basename(local));
  }
  return { ok: true, uploaded, path: clean };
}

async function remove(project, relative) {
  const server = serverFor(project);
  const root = ensureRemote(project);
  const clean = remotePath.normalize(relative);
  if (!clean) return { ok: false, error: 'That is the project folder itself — refusing to delete it.' };

  const result = await ssh.run(server, `rm -rf -- ${ssh.shellQuote(remotePath.join(root, clean))}`, { timeoutMs: 120000 });
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
  return { ok: true, path: clean };
}

async function tail(project, relative, lines = 200) {
  const server = serverFor(project);
  const root = ensureRemote(project);
  const clean = remotePath.normalize(relative);
  if (!clean) return { ok: false, error: 'Pick a file first.' };
  const count = Math.min(MAX_TAIL_LINES, Math.max(1, Number(lines) || 200));

  const result = await ssh.run(server, `tail -n ${count} -- ${ssh.shellQuote(remotePath.join(root, clean))} 2>&1`, { timeoutMs: 45000 });
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
  return { ok: true, path: clean, text: result.stdout.replace(/\s+$/, '') };
}

module.exports = { MAX_VIEW_BYTES, MAX_TAIL_LINES, list, read, write, upload, remove, tail, parseListing };
