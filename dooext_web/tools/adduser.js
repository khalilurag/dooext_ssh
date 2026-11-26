#!/usr/bin/env node
'use strict';

/**
 * Manage the accounts that may sign in to dooext-web.
 *
 *   node tools/adduser.js <name>                 prompt for a password (twice)
 *   node tools/adduser.js <name> --role viewer    read-only account
 *   node tools/adduser.js <name> --password-stdin < password.txt
 *   node tools/adduser.js --list
 *   node tools/adduser.js <name> --delete
 *   node tools/adduser.js <name> --config /etc/dooext-web/config.json
 *
 * Passwords are hashed with scrypt before they touch the file, and are never
 * accepted on the command line (they would end up in shell history).
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const args = process.argv.slice(2);

function takeFlag(name) {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function takeOption(name) {
  const index = args.indexOf(name);
  if (index < 0 || index === args.length - 1) return null;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
}

const configArg = takeOption('--config');
if (configArg) process.env.DOOEXT_WEB_CONFIG = path.resolve(configArg);

const configModule = require('../src/config');
const auth = require('../src/auth');

const asJson = takeFlag('--json');
const passwordStdin = takeFlag('--password-stdin');
const remove = takeFlag('--delete');
const list = takeFlag('--list');
const roleArg = takeOption('--role');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function hidden(query) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => {
        data += chunk;
      });
      stdin.on('end', () => resolve(data.split(/\r?\n/)[0] || ''));
      return;
    }
    process.stdout.write(query);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    const onData = (chunk) => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (character === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          reject(new Error('Cancelled.'));
          return;
        }
        if (character === '\u007f' || character === '\b') {
          if (value) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        value += character;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

function readStdinLine() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data.split(/\r?\n/)[0] || ''));
    process.stdin.resume();
  });
}

function loadOrCreate() {
  const file = configModule.configPath();
  if (fs.existsSync(file)) return configModule.load();
  const config = configModule.merge({});
  configModule.save(config);
  return configModule.load();
}

async function main() {
  const username = args.find((value) => !value.startsWith('-'));
  if (list) {
    const config = loadOrCreate();
    if (!config.users.length) {
      console.log('No users yet.');
      return;
    }
    for (const user of config.users) console.log(`${user.username}\t${user.role || 'admin'}`);
    return;
  }
  if (!username) {
    fail('Usage: node tools/adduser.js <name> [--role viewer] [--config /etc/dooext-web/config.json]');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(username)) {
    fail('A user name may contain letters, digits, dot, dash and underscore (max 32 characters).');
  }

  const config = loadOrCreate();
  const existing = auth.findUser(config.users, username);

  if (remove) {
    if (!existing) fail(`No user called ${username}.`);
    const users = config.users.filter((user) => user.username.toLowerCase() !== username.toLowerCase());
    configModule.save({ ...config, users });
    console.log(`Removed ${existing.username}.`);
    return;
  }

  let password;
  if (passwordStdin) {
    password = await readStdinLine();
  } else {
    password = await hidden(`Password for ${username}: `);
    const again = await hidden('Repeat the password: ');
    if (password !== again) fail('The two passwords do not match.');
  }
  if (!password || password.length < 8) fail('The password must be at least 8 characters long.');

  const role = roleArg === 'viewer' ? 'viewer' : roleArg === 'admin' ? 'admin' : (existing && existing.role) || 'admin';
  const record = { username: existing ? existing.username : username, role, passwordHash: auth.hashPassword(password) };
  const users = existing
    ? config.users.map((user) => (user.username.toLowerCase() === username.toLowerCase() ? record : user))
    : [...config.users, record];

  configModule.save({ ...config, users });
  if (asJson) console.log(JSON.stringify({ ok: true, username: record.username, role }));
  else console.log(`${existing ? 'Updated' : 'Created'} ${record.username} (${role}).`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
