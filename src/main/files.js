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

async function downloadFile(project, relative, localPath) {
  const root = ensureRemote(project);
  const clean = remotePath.normalize(relative);
  if (!clean) return { ok: false, error: 'Pick a file first.' };
  const file = remotePath.join(root, clean);

  if (!localPath) return { ok: false, error: 'Pick a local save location.' };

  const server = serverFor(project);
  const downloadResult = await ssh.download(server, file, localPath, { timeoutMs: 600000 });
  if (downloadResult.code !== 0) return { ok: false, error: ssh.describeFailure(downloadResult) };

  return { ok: true, path: clean, localPath };
}

async function compressFiles(project, paths, archiveName) {
  const root = ensureRemote(project);
  const server = serverFor(project);
  const sources = paths.map((p) => remotePath.join(root, remotePath.normalize(p)));
  const archive = remotePath.join(root, archiveName);

  if (!archiveName.endsWith('.tar.gz') && !archiveName.endsWith('.tgz')) {
    return { ok: false, error: 'Use a .tar.gz or .tgz archive name.' };
  }

  const parent = remotePath.dirname(archive);
  const mkdirResult = await ssh.run(server, `mkdir -p -- ${ssh.shellQuote(parent)}`, { timeoutMs: 30000 });
  if (mkdirResult.code !== 0) return { ok: false, error: ssh.describeFailure(mkdirResult) };

  const command = `tar -czf ${ssh.shellQuote(archive)} -- ${sources.map((p) => ssh.shellQuote(p)).join(' ')} 2>&1`;
  const result = await ssh.run(server, command, { timeoutMs: 600000 });
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };

  return { ok: true, archive: remotePath.normalize(archiveName), count: paths.length };
}

async function extractArchive(project, archiveRelative, targetDir) {
  const root = ensureRemote(project);
  const server = serverFor(project);
  const archive = remotePath.join(root, remotePath.normalize(archiveRelative));
  const dest = remotePath.join(root, remotePath.normalize(targetDir));

  const mkdirResult = await ssh.run(server, `mkdir -p -- ${ssh.shellQuote(dest)}`, { timeoutMs: 30000 });
  if (mkdirResult.code !== 0) return { ok: false, error: ssh.describeFailure(mkdirResult) };

  const command = `tar -xzf ${ssh.shellQuote(archive)} -C ${ssh.shellQuote(dest)} 2>&1`;
  const result = await ssh.run(server, command, { timeoutMs: 600000 });
  if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };

  return { ok: true, archive: archiveRelative, extractedTo: targetDir };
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

async function statLocal(project, relative) {
  const dir = project.dir;
  if (!dir) return { ok: false, error: 'This project has no local folder.' };
  const clean = relative == null ? '' : String(relative).replace(/\\/g, '/').replace(/\/+$/, '');
  const file = path.join(dir, clean);

  try {
    const stat = fs.statSync(file);
    const mode = '0' + stat.mode.toString(8).slice(-3);
    return {
      ok: true,
      path: clean,
      size: stat.size,
      mode,
      owner: '',
      group: '',
      mtime: Math.floor(stat.mtimeMs / 1000),
      type: stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file',
    };
  } catch (error) {
    return { ok: false, error: error.message || 'Could not stat that file.' };
  }
}

async function chmodLocal(project, relative, mode) {
  const dir = project.dir;
  if (!dir) return { ok: false, error: 'This project has no local folder.' };
  const clean = relative == null ? '' : String(relative).replace(/\\/g, '/').replace(/\/+$/, '');
  const file = path.join(dir, clean);
  if (!/^[0-7]{3,4}$/.test(String(mode))) return { ok: false, error: 'Use a 3- or 4-digit octal mode, like 0755.' };

  try {
    fs.chmodSync(file, parseInt(mode, 8));
    const stat = fs.statSync(file);
    return { ok: true, path: clean, mode: '0' + stat.mode.toString(8).slice(-3), changed: true };
  } catch (error) {
    return { ok: false, error: error.message || 'Could not change permissions.' };
  }
}

async function chownLocal(project, relative, owner, group) {
  // chown on Windows is not generally available; return a clear response.
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    return { ok: false, error: 'chown is only supported on Linux and macOS.' };
  }
  const dir = project.dir;
  if (!dir) return { ok: false, error: 'This project has no local folder.' };
  const clean = relative == null ? '' : String(relative).replace(/\\/g, '/').replace(/\/+$/, '');
  const file = path.join(dir, clean);
  if (!owner && !group) return { ok: false, error: 'Provide an owner, a group, or both.' };

  try {
    const args = [];
    if (owner) args.push(owner);
    if (group) args.push(`:${group}`);
    require('child_process').execSync(`chown ${args.join(' ')} "${file.replace(/"/g, '\\"')}"`, { windowsHide: true });
    return { ok: true, path: clean, changed: true };
  } catch (error) {
    return { ok: false, error: error.message || 'Could not change ownership.' };
  }
}

function humanBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${bytes / Math.pow(1024, i).toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
}

module.exports = {
  MAX_VIEW_BYTES,
  MAX_TAIL_LINES,
  list,
  read,
  write,
  upload,
  remove,
  tail,
  downloadFile,
  compressFiles,
  extractArchive,
  stat: statLocal,
  chmod: chmodLocal,
  chown: chownLocal,
  humanBytes,
  parseListing,
};
