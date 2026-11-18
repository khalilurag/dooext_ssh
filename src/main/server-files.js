'use strict';

const ssh = require('./ssh');
const { parseListing } = require('./lib/system-parse');

/**
 * The two-panel file manager: any absolute folder on the server, not just a
 * project's. Everything runs over the same ssh connection as the stack actions
 * and nothing goes through SFTP — `ls`, `mkdir`, `mv`, `cp` and `rm` are enough.
 *
 * Paths come from the renderer, so they are all re-checked here: absolute, no
 * `..`, no control characters, and the folders a system needs to boot are
 * refused even for delete and rename. That guard matters because this module is
 * reachable through IPC, not only through the UI.
 */

const MAX_PATH = 4096;
const NAME_RE = /^[^/\0\r\n]{1,255}$/;

/** Folders nobody should be able to rename or delete from a file browser. */
const PROTECTED = new Set([
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib32',
  '/lib64',
  '/media',
  '/mnt',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/snap',
  '/srv',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
]);

/** An absolute POSIX path with no `..`, or null. */
function cleanPath(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text.startsWith('/')) return null;
  if (text.length > MAX_PATH) return null;
  if (/[\0\r\n]/.test(text)) return null;
  const parts = text.split('/').filter((part) => part && part !== '.');
  if (parts.includes('..')) return null;
  if (parts.some((part) => part.length > 255)) return null;
  return `/${parts.join('/')}`;
}

function parentOf(dir) {
  if (!dir || dir === '/') return '/';
  const index = dir.lastIndexOf('/');
  return index <= 0 ? '/' : dir.slice(0, index);
}

function joinPath(dir, name) {
  const text = String(name == null ? '' : name);
  if (!NAME_RE.test(text) || text === '.' || text === '..') return null;
  return dir === '/' ? `/${text}` : `${dir}/${text}`;
}

function firstLine(result) {
  return (
    `${(result && result.stdout) || ''}${(result && result.stderr) || ''}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)[0] || ''
  );
}

async function list(server, dir) {
  const path = cleanPath(dir);
  if (!path) return { ok: false, error: 'Use an absolute folder path on the server.' };

  const result = await ssh.run(server, `ls -la --time-style=long-iso -- ${ssh.shellQuote(path)} 2>&1`, { timeoutMs: 45000 });
  if (result.code !== 0) return { ok: false, path, error: firstLine(result) || ssh.describeFailure(result) };

  return {
    ok: true,
    path,
    parent: parentOf(path),
    entries: parseListing(result.stdout).map((entry) => ({ ...entry, path: joinPath(path, entry.name) })),
  };
}

async function mkdir(server, dir, name) {
  const parent = cleanPath(dir);
  const target = parent ? joinPath(parent, name) : null;
  if (!target) return { ok: false, error: 'That is not a folder name.' };

  const result = await ssh.run(server, `mkdir -- ${ssh.shellQuote(target)} 2>&1`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };
  return { ok: true, path: target, name: String(name) };
}

async function rename(server, from, name) {
  const source = cleanPath(from);
  const target = source ? joinPath(parentOf(source), name) : null;
  if (!source || !target) return { ok: false, error: 'That is not a name this folder can hold.' };
  if (source === '/' || PROTECTED.has(source)) return { ok: false, error: `${source} is a system folder and is not renamed from here.` };

  const result = await ssh.run(server, `mv -- ${ssh.shellQuote(source)} ${ssh.shellQuote(target)} 2>&1`, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };
  return { ok: true, from: source, to: target };
}

async function remove(server, paths) {
  const list_ = (Array.isArray(paths) ? paths : [paths]).map(cleanPath);
  if (!list_.length || list_.some((path) => !path)) return { ok: false, error: 'Nothing to delete, or one path was not absolute.' };
  for (const path of list_) {
    if (path === '/' || PROTECTED.has(path)) return { ok: false, error: `${path} is a system folder and is not deleted from here.` };
  }

  const result = await ssh.run(server, `rm -rf -- ${list_.map((path) => ssh.shellQuote(path)).join(' ')} 2>&1`, {
    timeoutMs: 300000,
  });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };
  return { ok: true, removed: list_.length };
}

async function transfer(server, paths, targetDir, verb) {
  const sources = (Array.isArray(paths) ? paths : [paths]).map(cleanPath);
  const target = cleanPath(targetDir);
  if (!sources.length || sources.some((path) => !path) || !target) {
    return { ok: false, error: 'Pick entries and a destination folder first.' };
  }
  if (sources.some((path) => path === '/')) return { ok: false, error: 'The root folder cannot be copied or moved.' };

  // `cp -a /a /a/b` would recurse into itself and fill the disk.
  if (verb === 'cp' && sources.some((path) => target === path || target.startsWith(`${path}/`))) {
    return { ok: false, error: 'A folder cannot be copied into itself.' };
  }

  const command =
    verb === 'mv'
      ? `mv -- ${sources.map((path) => ssh.shellQuote(path)).join(' ')} ${ssh.shellQuote(target)} 2>&1`
      : `cp -a -- ${sources.map((path) => ssh.shellQuote(path)).join(' ')} ${ssh.shellQuote(target)} 2>&1`;

  const result = await ssh.run(server, command, { timeoutMs: 900000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };
  return { ok: true, verb, target, count: sources.length };
}

const copy = (server, paths, targetDir) => transfer(server, paths, targetDir, 'cp');
const move = (server, paths, targetDir) => transfer(server, paths, targetDir, 'mv');

module.exports = {
  MAX_PATH,
  PROTECTED,
  cleanPath,
  parentOf,
  joinPath,
  list,
  mkdir,
  rename,
  remove,
  copy,
  move,
};
