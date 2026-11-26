'use strict';

const path = require('path');
const fs = require('fs');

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

const MAX_STAT_BYTES = 262144; // 256 KiB

async function stat(server, filePath) {
  const path = cleanPath(filePath);
  if (!path) return { ok: false, error: 'Use an absolute path on the server.' };

  const result = await ssh.run(server, `stat -c '%s|%A|%U|%G|%Y|%F' -- ${ssh.shellQuote(path)} 2>&1`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };

  const parts = firstLine(result).split('|');
  if (parts.length < 6) return { ok: false, error: 'Unexpected stat output.' };

  const [size, mode, owner, group, mtime, fileType] = parts;
  return {
    ok: true,
    path,
    size: Number(size) || 0,
    mode,
    owner,
    group,
    mtime: Number(mtime) || null,
    type: fileType.trim() || 'file',
  };
}

async function chmod(server, filePath, mode) {
  const path = cleanPath(filePath);
  if (!path) return { ok: false, error: 'Use an absolute path on the server.' };
  if (!/^[0-7]{3,4}$/.test(String(mode))) return { ok: false, error: 'Use a 3- or 4-digit octal mode, like 0755.' };

  const result = await ssh.run(server, `chmod ${mode} -- ${ssh.shellQuote(path)} 2>&1`, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };

  // Verify the change took effect.
  const statResult = await stat(server, path);
  if (!statResult.ok) return statResult;
  return { ok: true, path, mode: statResult.mode, changed: true };
}

async function chown(server, filePath, owner, group) {
  const path = cleanPath(filePath);
  if (!path) return { ok: false, error: 'Use an absolute path on the server.' };
  if (!owner && !group) return { ok: false, error: 'Provide an owner, a group, or both.' };

  const args = [];
  if (owner) args.push(owner);
  if (group) args.push(`:${group}`);
  if (!args.length) return { ok: false, error: 'Nothing to change.' };

  const result = await ssh.run(server, `chown ${args.join(' ')} -- ${ssh.shellQuote(path)} 2>&1`, { timeoutMs: 60000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };

  // Verify the change took effect.
  const statResult = await stat(server, path);
  if (!statResult.ok) return statResult;
  return { ok: true, path, owner: statResult.owner, group: statResult.group, changed: true };
}

/** How many files and bytes a local file or folder holds, for the status line. */
function measureLocal(target) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return { files: 1, bytes: stat.size, isDir: false };
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    // A symlinked folder is uploaded as a link, never walked, so a loop cannot
    // make this hang.
    if (!entry.isDirectory()) {
      files += 1;
      try {
        bytes += fs.statSync(path.join(target, entry.name)).size;
      } catch {
        /* a file that vanished is reported by scp itself */
      }
      continue;
    }
    try {
      const inner = measureLocal(path.join(target, entry.name));
      files += inner.files;
      bytes += inner.bytes;
    } catch {
      /* unreadable children are reported by scp itself */
    }
  }
  return { files, bytes, isDir: true };
}

/**
 * Copy local files (or whole folders) into a folder on the server.
 *
 * `onProgress` is called with a plain object at every step so the renderer can
 * show what is in flight: start (how many items, files and bytes), item (which
 * one is uploading now), item-done (with the bytes moved and the time it took,
 * which is the only speed figure that is actually measured) and done/error.
 */
async function upload(server, dir, localPaths, { onProgress } = {}) {
  const target = cleanPath(dir);
  if (!target) return { ok: false, error: 'Open an absolute folder on the server first.' };
  const sources = (Array.isArray(localPaths) ? localPaths : [localPaths]).filter(Boolean).map(String);
  if (!sources.length) return { ok: false, error: 'Pick at least one file to upload.' };

  const report = (payload) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress(payload);
    } catch {
      // A broken progress listener must never abort a transfer.
    }
  };

  // Measure everything first: the renderer can then say "3 of 7" from the very
  // first event instead of guessing.
  const plan = [];
  let bytesTotal = 0;
  let filesTotal = 0;
  for (const local of sources) {
    let info;
    try {
      info = measureLocal(local);
    } catch {
      return { ok: false, error: `Cannot read ${local}.`, uploaded: [], dir: target };
    }
    plan.push({ local, name: path.basename(local), ...info });
    bytesTotal += info.bytes;
    filesTotal += info.files;
  }

  // The destination has to exist before scp can put anything in it.
  const made = await ssh.run(server, `mkdir -p -- ${ssh.shellQuote(target)}`, { timeoutMs: 30000 });
  if (made.code !== 0) {
    const error = firstLine(made) || ssh.describeFailure(made);
    report({ phase: 'error', dir: target, error, uploaded: [] });
    return { ok: false, error, dir: target };
  }

  report({
    phase: 'start',
    dir: target,
    total: plan.length,
    files: filesTotal,
    bytesTotal,
    names: plan.map((item) => item.name),
  });

  const uploaded = [];
  let bytesDone = 0;
  for (let index = 0; index < plan.length; index += 1) {
    const item = plan[index];
    report({
      phase: 'item',
      dir: target,
      index: index + 1,
      total: plan.length,
      name: item.name,
      files: item.files,
      bytes: item.bytes,
      bytesDone,
      bytesTotal,
    });

    const startedAt = Date.now();
    // One scp per item keeps a failure attributable to a single file.
    const result = await ssh.upload(server, item.local, target, { recursive: item.isDir, timeoutMs: 1800000 });
    if (result.code !== 0) {
      const error = ssh.describeFailure(result);
      report({
        phase: 'error',
        dir: target,
        index: index + 1,
        total: plan.length,
        name: item.name,
        error,
        uploaded,
        bytesDone,
      });
      return { ok: false, error, uploaded, dir: target, failed: item.name };
    }

    bytesDone += item.bytes;
    uploaded.push(item.name);
    report({
      phase: 'item-done',
      dir: target,
      index: index + 1,
      total: plan.length,
      name: item.name,
      files: item.files,
      bytes: item.bytes,
      bytesDone,
      bytesTotal,
      elapsed: Date.now() - startedAt,
      uploaded: uploaded.slice(),
    });
  }

  report({ phase: 'done', dir: target, total: plan.length, files: filesTotal, uploaded, bytesDone, bytesTotal });
  return { ok: true, uploaded, dir: target, bytesTotal, files: filesTotal };
}

async function downloadFile(server, filePath, localPath) {
  const path = cleanPath(filePath);
  if (!path) return { ok: false, error: 'Use an absolute path on the server.' };
  if (!localPath) return { ok: false, error: 'Pick a local save location.' };

  const result = await ssh.run(server, `head -c 512 -- ${ssh.shellQuote(path)} 2>&1 | head -1`, { timeoutMs: 30000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };

  const downloadResult = await ssh.download(server, path, localPath, { timeoutMs: 600000 });
  if (downloadResult.code !== 0) return { ok: false, error: ssh.describeFailure(downloadResult) };

  return { ok: true, path, localPath, size: Number(firstLine(downloadResult.stdout || '')) || 0 };
}

async function compress(server, paths, archivePath) {
  const sources = (Array.isArray(paths) ? paths : [paths]).map(cleanPath);
  const target = cleanPath(archivePath);
  if (!sources.length || sources.some((p) => !p)) return { ok: false, error: 'Pick entries to compress first.' };
  if (!target) return { ok: false, error: 'Pick an archive path first.' };
  if (!target.endsWith('.tar.gz') && !target.endsWith('.tgz')) return { ok: false, error: 'Use a .tar.gz or .tgz archive name.' };

  const parent = parentOf(target);
  if (!parent) return { ok: false, error: 'The archive path is not valid.' };

  // Ensure the parent directory exists.
  const mkdirResult = await ssh.run(server, `mkdir -p -- ${ssh.shellQuote(parent)}`, { timeoutMs: 30000 });
  if (mkdirResult.code !== 0) return { ok: false, error: firstLine(mkdirResult) || ssh.describeFailure(mkdirResult) };

  const command = `tar -czf ${ssh.shellQuote(target)} -- ${sources.map((p) => ssh.shellQuote(p)).join(' ')} 2>&1`;
  const result = await ssh.run(server, command, { timeoutMs: 600000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };

  return { ok: true, archive: target, count: sources.length };
}

async function extract(server, archivePath, targetDir) {
  const archive = cleanPath(archivePath);
  const dest = cleanPath(targetDir);
  if (!archive) return { ok: false, error: 'Pick an archive to extract first.' };
  if (!dest) return { ok: false, error: 'Pick a destination folder first.' };

  // Ensure the destination directory exists.
  const mkdirResult = await ssh.run(server, `mkdir -p -- ${ssh.shellQuote(dest)}`, { timeoutMs: 30000 });
  if (mkdirResult.code !== 0) return { ok: false, error: firstLine(mkdirResult) || ssh.describeFailure(mkdirResult) };

  const command = `tar -xzf ${ssh.shellQuote(archive)} -C ${ssh.shellQuote(dest)} 2>&1`;
  const result = await ssh.run(server, command, { timeoutMs: 600000 });
  if (result.code !== 0) return { ok: false, error: firstLine(result) || ssh.describeFailure(result) };

  return { ok: true, archive, extractedTo: dest };
}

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
  stat,
  chmod,
  chown,
  upload,
  downloadFile,
  compress,
  extract,
};
