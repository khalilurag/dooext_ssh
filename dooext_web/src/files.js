'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path').posix;

const { resolveWithin, relativeTo, validName } = require('./lib/paths');

/** realpath() uses backslashes on Windows; compare everything the same way. */
function slashes(value) {
  return String(value).replace(/\\/g, '/');
}

/**
 * Folder browsing and editing, jailed to the managed projects folder. Symlinks
 * are resolved and re-checked, so a link inside the jail cannot be used to read
 * or write outside it.
 */

async function realRoot(root) {
  try {
    return slashes(await fsp.realpath(root));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('The managed folder does not exist on this server yet.');
    throw error;
  }
}

async function realWithin(root, target) {
  const full = resolveWithin(root, target);
  const base = await realRoot(root);
  let real;
  try {
    real = slashes(await fsp.realpath(full));
  } catch {
    const parent = slashes(await fsp.realpath(path.dirname(full)));
    real = path.join(parent, path.basename(full));
  }
  if (real !== base && !real.startsWith(`${base}/`)) {
    throw new Error('That path resolves outside the folder this app may manage.');
  }
  return { root: base, full, real };
}

function typeOf(stat) {
  if (stat.isDirectory()) return 'dir';
  if (stat.isSymbolicLink()) return 'link';
  return 'file';
}

async function list(root, target) {
  const { full, real } = await realWithin(root, target);
  const dirents = await fsp.readdir(real, { withFileTypes: true });
  const entries = await Promise.all(
    dirents.map(async (dirent) => {
      const entryPath = path.join(real, dirent.name);
      let stat = null;
      try {
        stat = await fsp.lstat(entryPath);
      } catch {
        /* vanished between readdir and lstat */
      }
      return {
        name: dirent.name,
        path: relativeTo(root, path.join(full, dirent.name)),
        type: stat ? typeOf(stat) : 'file',
        size: stat && stat.isFile() ? stat.size : stat ? stat.size : 0,
        mtime: stat ? stat.mtime.toISOString() : null,
        mode: stat ? (stat.mode & 0o777).toString(8).padStart(3, '0') : null,
      };
    }),
  );

  entries.sort((a, b) => {
    if (a.type === 'dir' && b.type !== 'dir') return -1;
    if (b.type === 'dir' && a.type !== 'dir') return 1;
    return a.name.localeCompare(b.name);
  });

  return { path: relativeTo(root, full), absolute: full, entries };
}

async function readText(root, target, maxBytes) {
  const { full, real } = await realWithin(root, target);
  const stat = await fsp.lstat(real);
  if (stat.isDirectory()) throw new Error('That is a folder, not a file.');
  if (!stat.isFile()) throw new Error('That entry cannot be opened as a text file.');
  if (stat.size > maxBytes) {
    throw new Error(`That file is ${stat.size} bytes; the editor opens files up to ${maxBytes} bytes.`);
  }
  const buffer = await fsp.readFile(real);
  if (buffer.includes(0)) throw new Error('That looks like a binary file, so it is not opened as text.');
  return {
    path: relativeTo(root, full),
    size: buffer.length,
    mtime: stat.mtime.toISOString(),
    content: buffer.toString('utf8'),
  };
}

async function writeText(root, target, content, maxBytes) {
  const text = String(content == null ? '' : content);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > maxBytes) throw new Error(`The editor saves files up to ${maxBytes} bytes.`);
  const { full, real } = await realWithin(root, target);
  let mode = 0o644;
  try {
    const stat = await fsp.stat(real);
    if (stat.isDirectory()) throw new Error('That is a folder, not a file.');
    mode = stat.mode & 0o777;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temp = path.join(path.dirname(real), `.dooext-web-${process.pid}-${Date.now()}.tmp`);
  await fsp.writeFile(temp, text, { mode });
  await fsp.rename(temp, real);
  return { path: relativeTo(root, full), size: bytes };
}

async function mkdir(root, target) {
  const { full, real } = await realWithin(root, target);
  await fsp.mkdir(real, { recursive: false });
  return { path: relativeTo(root, full) };
}

async function rename(root, from, toName) {
  const check = validName(toName);
  if (!check.ok) throw new Error(check.error);
  const source = await realWithin(root, from);
  const destination = path.join(path.dirname(source.real), check.name);
  if (destination !== source.real) {
    try {
      await fsp.lstat(destination);
      throw new Error('Something with that name already exists here.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await fsp.rename(source.real, destination);
  }
  return { from: relativeTo(root, from), name: check.name };
}

async function remove(root, target, { recursive = false } = {}) {
  const { real } = await realWithin(root, target);
  const rootReal = await realRoot(root);
  if (real === rootReal) throw new Error('The managed folder itself cannot be deleted.');
  const stat = await fsp.lstat(real);
  if (stat.isDirectory()) {
    const children = await fsp.readdir(real);
    if (children.length && !recursive) {
      throw new Error('That folder is not empty. Confirm removing it with its contents.');
    }
    await fsp.rm(real, { recursive: true, force: false });
  } else {
    await fsp.unlink(real);
  }
  return { path: relativeTo(root, target) };
}

async function exists(fullPath) {
  try {
    await fsp.lstat(fullPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stream an upload into place. The body is counted by the caller (server.js) so
 * a huge request is cut off instead of filling the disk.
 */
async function createUpload(root, dir, name, { overwrite = false } = {}) {
  const check = validName(name);
  if (!check.ok) throw new Error(check.error);
  const target = await realWithin(root, path.join(dir || '.', check.name));
  const stat = await fsp.lstat(target.full).catch(() => null);
  if (stat && stat.isDirectory()) throw new Error('A folder with that name already exists.');
  if (stat && !overwrite) throw new Error('A file with that name already exists.');
  const stream = fs.createWriteStream(target.real, { flags: overwrite ? 'w' : 'wx', mode: 0o644 });
  return { stream, path: relativeTo(root, target.full) };
}

module.exports = { list, readText, writeText, mkdir, rename, remove, createUpload, exists, realWithin };
