'use strict';

const fs = require('fs');
const path = require('path');

/**
 * The site domain (name.local) needs a hosts entry. Writing to the hosts file
 * requires administrator rights, so dooext treats the entry as optional:
 * without it the site is still reachable on http://localhost:<port>, and the UI
 * offers an explicit "add hosts entry" action that triggers a UAC prompt.
 */

const MARKER = '# dooext';

function hostsPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', 'drivers', 'etc', 'hosts');
}

function read() {
  try {
    return fs.readFileSync(hostsPath(), 'utf8');
  } catch {
    return '';
  }
}

function escapeDomain(domain) {
  return domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a plain entry (`127.0.0.1 demo.local`, with an optional trailing
 * comment) without matching a longer name that merely starts with ours
 * (demo.localhost.dev).
 */
function has(domain) {
  const re = new RegExp(`^\\s*[\\d.a-fA-F:]+\\s+${escapeDomain(domain)}(\\s*#.*)?\\s*$`, 'm');
  return re.test(read());
}

function lineFor(domain) {
  return `127.0.0.1 ${domain} ${MARKER}`;
}

/** Direct write; throws a tagged error when Windows denies access. */
function add(domain) {
  if (has(domain)) return { ok: true, already: true, path: hostsPath() };
  const file = hostsPath();
  let current = '';
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    current = '';
  }
  const needsNewline = current.length > 0 && !current.endsWith('\n');
  const body = `${current}${needsNewline ? '\r\n' : ''}${lineFor(domain)}\r\n`;
  try {
    fs.writeFileSync(file, body, 'utf8');
    return { ok: true, already: false, path: file };
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      const denied = new Error(`Administrator rights are needed to edit ${file}`);
      denied.code = 'HOSTS_PERMISSION';
      throw denied;
    }
    throw error;
  }
}

/**
 * Split a hosts file into the lines to keep and the entries that belong to
 * dooext. Only a line carrying dooext's marker is ever deleted: an entry the
 * user wrote by hand (or that another tool added) must survive a project
 * deletion, even when it names the same domain.
 */
function partitionForRemoval(domain, text) {
  const marked = new RegExp(`^\\s*[\\d.a-fA-F:]+\\s+${escapeDomain(domain)}\\s+${escapeDomain(MARKER)}\\s*$`, 'm');
  const anyEntry = new RegExp(`^\\s*[\\d.a-fA-F:]+\\s+${escapeDomain(domain)}(\\s|$)`);
  const kept = [];
  let removed = 0;
  let foreign = 0;
  String(text || '')
    .split(/\r?\n/)
    .forEach((line) => {
      if (marked.test(line)) {
        removed += 1;
        return;
      }
      if (anyEntry.test(line)) {
        foreign += 1;
        kept.push(line);
        return;
      }
      kept.push(line);
    });
  return { kept, removed, foreign };
}

/** Removes dooext's own entry; reports the ones it deliberately leaves. */
function remove(domain) {
  const file = hostsPath();
  const current = read();
  if (!current) return { ok: true, removed: 0, foreign: 0 };

  const parts = partitionForRemoval(domain, current);
  if (!parts.removed) return { ok: true, removed: 0, foreign: parts.foreign };

  try {
    fs.writeFileSync(file, parts.kept.join('\r\n'), 'utf8');
    return { ok: true, removed: parts.removed, foreign: parts.foreign };
  } catch {
    return { ok: false, removed: 0, foreign: parts.foreign, error: 'hosts file is not writable without administrator rights' };
  }
}

/**
 * The -Command that launches a script elevated. Pure, so the quoting can be
 * asserted: Start-Process's -ArgumentList splits on spaces unless the path
 * carries its own quotes.
 */
function elevatedCommand(scriptPath) {
  const fileArg = `"${String(scriptPath).replace(/"/g, '')}"`;
  return `Start-Process -FilePath powershell -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${fileArg}'`;
}

/**
 * Elevated add: writes a small PowerShell script and launches it through
 * Start-Process -Verb RunAs, which shows the Windows UAC prompt. Using a
 * script file avoids fragile nested quoting.
 */
function addElevated(domain) {
  const { spawn } = require('child_process');
  const os = require('os');
  const file = hostsPath();
  const scriptPath = path.join(os.tmpdir(), `dooext-hosts-${process.pid}.ps1`);
  const script = [
    `$file = '${file.replace(/'/g, "''")}'`,
    `$entry = '${lineFor(domain)}'`,
    '$content = Get-Content -LiteralPath $file -Raw',
    `$pattern = '(?m)^\\s*[\\d.a-fA-F:]+\\s+' + [regex]::Escape('${domain}') + '(\\s*#.*)?\\s*$'`,
    'if ($content -notmatch $pattern) { Add-Content -LiteralPath $file -Value $entry -Encoding ascii }',
    'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
    '',
  ].join('\r\n');
  fs.writeFileSync(scriptPath, script, 'utf8');

  const powerShell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  spawn(powerShell, ['-NoProfile', '-Command', elevatedCommand(scriptPath)], {
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
  }).unref();
  return { ok: true, pending: true, message: 'Approve the Windows prompt to add the hosts entry.', scriptPath };
}

module.exports = { hostsPath, read, has, add, addElevated, remove, partitionForRemoval, elevatedCommand, lineFor, escapeDomain, MARKER };
