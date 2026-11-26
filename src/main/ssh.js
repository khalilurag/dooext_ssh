'use strict';

const { spawn } = require('child_process');
const session = require('./lib/ssh-session');

/**
 * Wrapper around the OpenSSH client Windows 10/11 ships with, in the same
 * spirit as docker.js: an expected failure (no key, host down, wrong user)
 * comes back as a result object instead of a thrown exception, so the UI can
 * show what happened.
 *
 * Everything runs in BatchMode. A password prompt would block the Electron main
 * process with no way for the user to answer it, so a missing key has to become
 * an error message ("check the key file") instead of a hang.
 */

const OPTIONS = [
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=15',
  '-o',
  'StrictHostKeyChecking=accept-new',
  // Suppresses "Warning: Permanently added ... to the list of known hosts" so
  // describeFailure() has nothing but the real error to report.
  '-o',
  'LogLevel=ERROR',
];

// A bare "permission denied" is NOT an ssh key problem: it is also what a
// user who is not in the docker group gets from the docker socket, and blaming
// the key there sends people hunting for a file that was fine all along.
const AUTH_FAILURE = /permission denied \((publickey|password|keyboard-interactive|gssapi)/i;
const KEY_FAILURE = /no such identity|invalid format|too many authentication failures|host key verification failed|load key .* failed/i;
const DOCKER_PERMISSION = /permission denied.*(docker api|docker\.sock)|docker\.sock.*permission denied/i;
const NO_SPACE = /no space left on device/i;
const SUDO_AUTH = /sorry, try again|incorrect password attempt/i;
const RESOLVE_FAILURE = /could not resolve hostname|name or service not known|nodename nor servname/i;
const REACH_FAILURE = /connection refused|connection timed out|no route to host|network is unreachable|operation timed out/i;

function destination(server) {
  const user = server && server.user ? String(server.user).trim() : '';
  const host = String((server && server.host) || '').trim();
  return user ? `${user}@${host}` : host;
}

function portOf(server) {
  const port = Number(server && server.port);
  return Number.isFinite(port) && port > 0 ? port : 22;
}

/** ssh flags that describe *how* to connect (no destination, no command). */
function connectionArgs(server, extra = []) {
  const args = [];
  if (portOf(server) !== 22) args.push('-p', String(portOf(server)));
  args.push(...OPTIONS);
  if (server && server.identityFile) {
    args.push('-i', String(server.identityFile), '-o', 'IdentitiesOnly=yes');
  }
  return args.concat(extra);
}

/** scp's own flags: -P (capital) selects the port, -i the key. */
function copyArgs(server, extra = []) {
  const args = [];
  if (portOf(server) !== 22) args.push('-P', String(portOf(server)));
  args.push(...OPTIONS);
  if (server && server.identityFile) {
    args.push('-i', String(server.identityFile), '-o', 'IdentitiesOnly=yes');
  }
  return args.concat(extra);
}

function spawnResult(binary, args, { timeoutMs = 60000, input = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, args, { windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error.message || error), binary, args });
      return;
    }

    // Writing a file to the server: the payload goes in as stdin so no shell
    // quoting can touch it. A closed stdin (remote command exits early) is not
    // an error worth reporting — the exit code and stderr already say why.
    if (input != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(typeof input === 'string' || Buffer.isBuffer(input) ? input : String(input));
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      resolve({ code: -1, stdout, stderr: `${stderr}\n[timed out after ${timeoutMs}ms]`, timedOut: true, binary, args });
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}`, binary, args });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr, binary, args });
    });
  });
}

/** Run one shell command on the server, over the shared session when it can. */
async function run(server, command, { timeoutMs = 120000 } = {}) {
  const shared = await session.exec(server, command, { timeoutMs });
  if (shared) return shared;
  return spawnResult('ssh', [...connectionArgs(server), destination(server), command], { timeoutMs });
}

/** Run a command and feed it stdin (used to write a file byte for byte). */
async function runInput(server, command, input, { timeoutMs = 120000 } = {}) {
  const shared = await session.exec(server, command, { timeoutMs, input });
  if (shared) return shared;
  return spawnResult('ssh', [...connectionArgs(server), destination(server), command], { timeoutMs, input });
}

/**
 * Run a command as root with a saved sudo password.
 *
 * sudo reads the password from its own stdin, so it appears neither on the
 * command line nor in the output of the command being run.
 */
async function runSudo(server, command, { password, timeoutMs = 120000 } = {}) {
  if (!password) {
    return {
      code: -1,
      stdout: '',
      stderr: 'This action needs root, and no sudo password is saved for this server.',
      needsSudoPassword: true,
    };
  }
  const wrapped = `sudo -S -p '' sh -c ${shellQuote(command)}`;
  const shared = await session.exec(server, wrapped, { timeoutMs, input: `${password}\n` });
  if (shared) return shared;
  return spawnResult('ssh', [...connectionArgs(server), destination(server), wrapped], {
    timeoutMs,
    input: `${password}\n`,
  });
}

/** Copy one file from the server to this machine (used for backups). */
function download(server, remotePath, localPath, { timeoutMs = 600000 } = {}) {
  const args = copyArgs(server, [`${destination(server)}:${remotePath}`, String(localPath)]);
  return spawnResult('scp', args, { timeoutMs });
}

/** Copy a file (or, with recursive, a folder) to the server. */
function upload(server, localPath, remotePath, { recursive = false, timeoutMs = 600000 } = {}) {
  const args = copyArgs(server, [
    ...(recursive ? ['-r'] : []),
    String(localPath),
    `${destination(server)}:${remotePath}`,
  ]);
  return spawnResult('scp', args, { timeoutMs });
}

function lastLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^\[timed out after/.test(line));
  return lines.length ? lines[lines.length - 1] : '';
}

/** Turn ssh/scp output into one sentence the UI can show verbatim. */
function describeFailure(result) {
  if (!result) return 'The SSH command failed.';
  if (result.timedOut) return 'The SSH connection timed out — is the server reachable from this network?';
  const text = `${result.stderr || ''}\n${result.stdout || ''}`.trim();
  if (!text) return 'The SSH command failed without any output.';
  const line = lastLine(text);
  if (SUDO_AUTH.test(text)) {
    return 'sudo refused the saved password. Update it for this server, or add a NOPASSWD sudoers entry.';
  }
  if (NO_SPACE.test(text)) {
    return 'The server ran out of disk space. Free some (docker system df and df -h show what is used) and try again.';
  }
  if (DOCKER_PERMISSION.test(text)) {
    return 'The SSH user is not allowed to use Docker on this server. Add it to the docker group (sudo usermod -aG docker <user>) and reconnect.';
  }
  if (AUTH_FAILURE.test(text) || KEY_FAILURE.test(text)) {
    return `The server refused the SSH key (${line}). Check the user name and the private key file.`;
  }
  if (RESOLVE_FAILURE.test(text)) return `Cannot resolve the server name (${line}).`;
  if (REACH_FAILURE.test(text)) return `Cannot reach the server: ${line}.`;
  if (/command not found|is not recognized/i.test(text)) return `The server rejected a command: ${line}.`;
  return line;
}

/**
 * Quote one word for a POSIX shell. Everything dooext sends to the server is
 * built from paths and container names, so a path with a space or a quote must
 * survive intact.
 */
function shellQuote(value) {
  const text = String(value == null ? '' : value);
  if (text === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Every command dooext sends can be reported to the window, so the tab can show
 * what is actually running on the server and how long it took. A command that
 * carries a secret (a password, a key, an authorized_keys line) is reported as
 * a redacted line rather than copied into the interface or a log.
 */
const jobListeners = new Set();
const SECRET_COMMAND = /chpasswd|authorized_keys|base64 -d|ssh-(ed25519|rsa|dss)/i;

/** One line with secrets replaced, for logs and for matching start against end. */
function redactCommand(command) {
  const text = String(command == null ? '' : command).replace(/\s+/g, ' ').trim();
  const safe = SECRET_COMMAND.test(text) ? text.replace(/[A-Za-z0-9+/=]{32,}/g, '•••') : text;
  return safe.length > 160 ? `${safe.slice(0, 160)}…` : safe;
}

function onJob(listener) {
  jobListeners.add(listener);
  return () => jobListeners.delete(listener);
}

function emitJob(payload) {
  for (const listener of jobListeners) {
    try {
      listener(payload);
    } catch {
      // A reporting listener must never break the command it reports on.
    }
  }
}

function observed(kind, fn) {
  return async (server, command, options = {}) => {
    const quiet = Boolean(options.quiet);
    const startedAt = Date.now();
    const shared = { kind, serverId: server && server.id, host: server && server.host, command: redactCommand(command), startedAt };
    if (!quiet) emitJob({ ...shared, phase: 'start' });
    const result = await fn(server, command, options);
    if (!quiet) emitJob({ ...shared, phase: 'end', endedAt: Date.now(), code: result && result.code });
    return result;
  };
}

module.exports = {
  OPTIONS,
  session,
  destination,
  portOf,
  connectionArgs,
  copyArgs,
  spawnResult,
  run: observed('run', run),
  runInput: observed('runInput', runInput),
  runSudo: observed('runSudo', runSudo),
  upload,
  download,
  describeFailure,
  shellQuote,
  onJob,
  redactCommand,
};
