'use strict';

/**
 * The renderer is sandboxed and context-isolated, so this is the only door into
 * the main process. Every message is checked twice before a handler runs:
 *
 *   1. the sender must be this app's own `file://` page, so a page loaded from
 *      elsewhere (or a stray popup) cannot drive a root shell;
 *   2. the arguments must be plain, bounded JSON with no prototype keys, and the
 *      channels that take a path or a command get stricter, per-channel checks.
 *
 * Handlers still validate their own domain rules; this gate exists so a handler
 * can never be reached with a type it does not expect.
 */

const MAX_STRING = 512 * 1024;
const MAX_KEYS = 200;
const MAX_ARRAY = 5000;
const MAX_DEPTH = 6;
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

class IpcInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IpcInputError';
  }
}

function copy(value, depth = 0) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string') {
    if (value.length > MAX_STRING) throw new IpcInputError('That value is too large to send.');
    return value;
  }
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new IpcInputError('Numbers sent to the app must be finite.');
    return value;
  }
  if (type === 'boolean') return value;
  if (type !== 'object') throw new IpcInputError(`A ${type} cannot be sent to the app.`);
  if (depth >= MAX_DEPTH) throw new IpcInputError('That value is nested too deeply.');
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY) throw new IpcInputError('That list is too long to send.');
    return value.map((item) => copy(item, depth + 1));
  }
  const keys = Object.keys(value);
  if (keys.length > MAX_KEYS) throw new IpcInputError('That object has too many fields.');
  const out = {};
  keys.forEach((key) => {
    if (FORBIDDEN.has(key)) throw new IpcInputError(`"${key}" is not an allowed field.`);
    out[key] = copy(value[key], depth + 1);
  });
  return out;
}

function asObject(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IpcInputError(`${what} must be an object.`);
  return value;
}

function asText(value, field, max = 2048, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return value;
    throw new IpcInputError(`${field} is required.`);
  }
  if (typeof value !== 'string') throw new IpcInputError(`${field} must be text.`);
  if (value.length > max) throw new IpcInputError(`${field} is too long (max ${max}).`);
  return value;
}

function asId(value) {
  const id = asText(value, 'The identifier', 200);
  if (!id.trim()) throw new IpcInputError('The identifier cannot be empty.');
  return id;
}

function asCount(value, field, { min = 1, max = 1000000 } = {}) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new IpcInputError(`${field} must be a whole number between ${min} and ${max}.`);
  return number;
}

/** Channels whose single argument is just the id of a server or application. */
const ID_CHANNELS = new Set([
  'server:ping',
  'server:overview',
  'server:systemFacts',
  'server:processes',
  'server:accounts',
  'server:services',
  'server:network',
  'server:storage',
  'server:packages',
  'server:containers',
  'server:dockerStore',
  'server:dockerInstall',
  'server:validateSudoers',
  'server:backupSources',
  'server:backupList',
  'server:backupScheduleClear',
  'servers:remove',
  'projects:start',
  'projects:stop',
  'projects:restart',
  'projects:status',
  'projects:site',
  'projects:openSite',
  'projects:sync',
  'projects:repair',
  'hosts:add',
]);

const CHECKS = {
  'servers:save': (payload) => {
    asObject(payload, 'The server');
    asText(payload.host, 'The server address', 255);
  },
  'servers:test': (payload) => asObject(payload, 'The server'),
  'servers:installKey': (payload) => {
    asObject(payload, 'The server');
    asText(payload.host, 'The server address', 255);
    asText(payload.password, 'The password', 512, { optional: true });
  },
  'servers:setSudoPassword': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asText(payload.password, 'The password', 512, { optional: true });
  },
  'server:run': (payload) => {
    asObject(payload, 'The request');
    const command = asText(payload.command, 'The command', 8000);
    if (!command.trim()) throw new IpcInputError('There is no command to run.');
  },
  'server:terminalOpen': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    if (payload.cols !== undefined) asCount(payload.cols, 'The columns', { min: 2, max: 2000 });
    if (payload.rows !== undefined) asCount(payload.rows, 'The rows', { min: 2, max: 2000 });
  },
  'server:terminalInput': (payload) => {
    asObject(payload, 'The request');
    asId(payload.sessionId);
    asText(payload.data, 'Terminal input', 128 * 1024);
  },
  'server:terminalResize': (payload) => {
    asObject(payload, 'The request');
    asId(payload.sessionId);
    asCount(payload.cols, 'The columns', { min: 2, max: 2000 });
    asCount(payload.rows, 'The rows', { min: 2, max: 2000 });
  },
  'server:terminalClose': (payload) => {
    asObject(payload, 'The request');
    asId(payload.sessionId);
  },
  'server:userPassword': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asText(payload.name, 'The account name', 64);
    asText(payload.password, 'The password', 1024);
  },
  'server:createUser': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asObject(payload.user, 'The account');
    asText(payload.user.name, 'The account name', 64);
  },
  'server:updateUser': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asObject(payload.user, 'The account');
    asText(payload.user.name, 'The account name', 64);
  },
  'server:deleteUser': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asObject(payload.user, 'The account');
    asText(payload.user.name, 'The account name', 64);
  },
  'server:lockUser': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asText(payload.name, 'The account name', 64);
  },
  'server:grantSudo': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asText(payload.name, 'The account name', 64);
  },
  'server:revokeSudo': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asText(payload.name, 'The account name', 64);
  },
  'server:signalProcess': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asCount(payload.pid, 'The process id');
    asText(payload.signal, 'The signal', 16);
  },
  'server:serviceAction': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asText(payload.unit, 'The service', 256);
    if (!['start', 'stop', 'restart', 'reload', 'enable', 'disable'].includes(payload.action)) {
      throw new IpcInputError('That service action is not supported.');
    }
  },
  'server:groupMember': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    if (!['add', 'remove'].includes(payload.action)) throw new IpcInputError('That group action is not supported.');
  },
  'server:containerAction': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    if (!['start', 'stop', 'restart', 'pause', 'unpause', 'kill', 'remove'].includes(payload.action)) {
      throw new IpcInputError('That container action is not supported.');
    }
  },
  'server:firewallToggle': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    if (typeof payload.enabled !== 'boolean') throw new IpcInputError('The firewall state must be true or false.');
  },
  'server:files': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    asText(payload.path, 'The path', 4096, { optional: true });
  },
  'server:filesDelete': (payload) => {
    asObject(payload, 'The request');
    asId(payload.id);
    if (!Array.isArray(payload.paths) || !payload.paths.length) throw new IpcInputError('Choose at least one item.');
  },
  'files:write': (payload) => {
    asObject(payload, 'The request');
    asText(payload.name, 'The application', 200);
    asText(payload.path, 'The path', 4096);
    asText(payload.text, 'The contents', 400 * 1024);
  },
  'shell:openExternal': (url) => {
    const text = asText(url, 'The link', 2048);
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      throw new IpcInputError('That is not a link.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new IpcInputError('Only http and https links can be opened.');
    }
  },
  'clipboard:write': (text) => {
    if (text !== undefined && text !== null && typeof text !== 'string') throw new IpcInputError('Only text can be copied.');
    asText(text, 'The text', MAX_STRING, { optional: true });
  },
};

/** True only for a page this app loaded itself. */
function isTrustedUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || ''));
  } catch {
    return false;
  }
  return parsed.protocol === 'file:';
}

function isTrustedSender(event) {
  try {
    const frame = event && event.senderFrame;
    const url = (frame && frame.url) || (event && event.sender && event.sender.getURL && event.sender.getURL()) || '';
    return isTrustedUrl(url);
  } catch {
    return false;
  }
}

/**
 * Validate the raw argument list of one channel. Returns the sanitised copy the
 * handler receives; throws `IpcInputError` with a sentence the UI can show.
 */
function checkArguments(channel, args) {
  const list = Array.isArray(args) ? args : [];
  if (list.length > 2) throw new IpcInputError('Too many arguments were sent.');
  const checked = list.map((value) => copy(value));
  if (ID_CHANNELS.has(channel) && checked.length) asId(checked[0]);
  const rule = CHECKS[channel];
  if (rule) rule(...checked);
  return checked;
}

module.exports = {
  IpcInputError,
  ID_CHANNELS,
  CHECKS,
  checkArguments,
  isTrustedUrl,
  isTrustedSender,
  asText,
  asCount,
};
