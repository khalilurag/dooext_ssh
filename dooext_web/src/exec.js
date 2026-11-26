'use strict';

const { spawn } = require('child_process');

/**
 * Commands run on this machine, as the service user. Nothing is polled and
 * nothing is thrown at the caller: a failure comes back as a result object, so
 * the UI can show what happened.
 */

const MAX_OUTPUT = 2 * 1024 * 1024;

function runFile(file, args, { cwd, timeoutMs = 120000, input = null, env = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { cwd: cwd || undefined, env: env ? { ...process.env, ...env } : undefined });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error.message || error), timedOut: false });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    if (input != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    } else {
      child.stdin.on('error', () => {});
      child.stdin.end();
    }

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, 3000).unref();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString();
    });

    const finish = (code, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr, timedOut: false, ...extra });
    };

    child.on('error', (error) => finish(-1, { stderr: `${stderr}${error.message}` }));
    child.on('close', (code, signal) => {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        finish(-1, { timedOut: true, stderr: `${stderr}\n[timed out after ${timeoutMs} ms]` });
        return;
      }
      finish(code);
    });
  });
}

/** A shell command exactly as the user typed it (used by the Console tab). */
function runShell(command, options = {}) {
  return runFile('/bin/sh', ['-c', String(command)], options);
}

/** A sudo command fed the saved password on stdin — never on a command line. */
function runSudo(command, password, options = {}) {
  if (!password) {
    return Promise.resolve({
      code: -1,
      stdout: '',
      stderr: 'This action needs root, and no sudo password is saved in the configuration.',
      needsSudoPassword: true,
    });
  }
  const wrapped = `sudo -S -p '' /bin/sh -c ${quote(command)}`;
  return runFile('/bin/sh', ['-c', wrapped], { ...options, input: `${password}\n` });
}

function quote(value) {
  const text = String(value == null ? '' : value);
  if (text === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function lastLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^\[timed out after/.test(line));
  return lines.length ? lines[lines.length - 1] : '';
}

/** One sentence for a toast, instead of a raw stderr dump. */
function describe(result) {
  if (!result) return 'The command failed.';
  if (result.timedOut) return 'The command took too long and was stopped.';
  if (result.code === 0) return null;
  const text = `${result.stderr || ''}\n${result.stdout || ''}`.trim();
  if (!text) return `The command failed with exit code ${result.code}.`;
  if (/permission denied/i.test(text)) {
    return 'Permission denied. The service user needs access to that folder, or a saved sudo password.';
  }
  if (/command not found/i.test(text)) return `Not installed on this server: ${lastLine(text)}.`;
  if (/daemon is not running|cannot connect to the docker/i.test(text)) {
    return 'Docker is not running on this server. Start it with: sudo systemctl start docker.';
  }
  return lastLine(text);
}

module.exports = { runFile, runShell, runSudo, quote, describe, lastLine };
