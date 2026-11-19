'use strict';

/**
 * Structured logging for the main process.
 *
 * Everything is written as one JSON object per line so a log file can be read
 * by a person or a script. Commands and payloads pass through `redact()` first:
 * this app drives remote servers, so a log line must never become the place a
 * password, a private key or an API token survives in clear text.
 */

const fs = require('fs');
const path = require('path');

const MAX_TEXT = 2000;
const MAX_DEPTH = 6;
const MAX_ARRAY = 50;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const SECRET_KEY = /(pass(word|phrase)?|secret|token|api[-_]?key|private[-_]?key|authorization|cookie|credential)/i;
const PEM = /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g;

/** A single string made safe for a log line. */
function redactText(value) {
  let text = String(value == null ? '' : value);
  text = text.replace(PEM, '-----BEGIN [redacted]-----');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]');
  text = text.replace(/\b(password|passwd|passphrase|secret|token|api[-_]?key|authorization)\b\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, '$1=[redacted]');
  text = text.replace(/(--password[= ])("[^"]*"|'[^']*'|\S+)/gi, '$1[redacted]');
  text = text.replace(/\b(ssh-(?:rsa|ed25519|dss))\s+AAAA[A-Za-z0-9+/=]+/g, '$1 [redacted]');
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

/** A value safe to serialise: keys that look secret are dropped outright. */
function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string') return redactText(value);
  if (type === 'number' || type === 'boolean') return value;
  if (type === 'bigint') return String(value);
  if (type === 'function' || type === 'symbol') return '[unserialisable]';
  if (depth >= MAX_DEPTH) return '[deep]';
  if (value instanceof Error) {
    return { name: value.name, message: redactText(value.message), stack: redactText(value.stack || '') };
  }
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((item) => redact(item, depth + 1));
  const out = {};
  Object.keys(value).forEach((key) => {
    out[key] = SECRET_KEY.test(key) ? '[redacted]' : redact(value[key], depth + 1);
  });
  return out;
}

function rotate(file, maxBytes) {
  try {
    const stat = fs.statSync(file);
    if (stat.size < maxBytes) return;
    const previous = `${file}.1`;
    if (fs.existsSync(previous)) fs.unlinkSync(previous);
    fs.renameSync(file, previous);
  } catch {
    // No file yet (or it cannot be stat'ed): nothing to rotate.
  }
}

/**
 * A logger that never throws. Passing `fileGetter` defers the path until the
 * first line, because `app.getPath()` is not available at require time.
 */
function createLogger(options = {}) {
  const settings = {
    file: options.file || null,
    fileGetter: options.fileGetter || null,
    maxBytes: Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES,
    mirror: options.mirror !== false,
  };

  function target() {
    try {
      return settings.fileGetter ? settings.fileGetter() : settings.file;
    } catch {
      return null;
    }
  }

  function write(level, message, data) {
    const entry = {
      t: new Date().toISOString(),
      level,
      pid: process.pid,
      msg: redactText(message),
    };
    if (data !== undefined) entry.data = redact(data);

    const file = target();
    if (file) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        rotate(file, settings.maxBytes);
        fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        // A logger that breaks the app is worse than no logger.
      }
    }

    if (settings.mirror) {
      const line = `[dooext] ${entry.level} ${entry.msg}`;
      if (level === 'error') console.error(line, entry.data === undefined ? '' : entry.data);
      else if (level === 'warn') console.warn(line, entry.data === undefined ? '' : entry.data);
      else console.log(line, entry.data === undefined ? '' : entry.data);
    }
    return entry;
  }

  return {
    file: target,
    debug: (message, data) => write('debug', message, data),
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
  };
}

/**
 * Keep the process alive after a renderer crash but make sure the reason is on
 * disk. An uncaught main-process exception is logged and also printed, because
 * swallowing it silently would hide a real defect.
 */
function installCrashHandlers(logger, { onFatal } = {}) {
  process.on('uncaughtException', (error) => {
    logger.error('uncaught exception in the main process', error);
    if (onFatal) onFatal(error);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled promise rejection', reason);
  });
}

module.exports = {
  MAX_TEXT,
  DEFAULT_MAX_BYTES,
  redactText,
  redact,
  createLogger,
  installCrashHandlers,
};
