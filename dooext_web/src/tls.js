'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { dataDir } = require('./config');

/**
 * TLS. "selfsigned" (the default) creates a certificate on first start and
 * reuses it, so the UI is https from the first minute without a CA. An
 * installation with a real certificate switches to tls.mode="files" and points
 * at the existing key/cert (for example Let's Encrypt).
 */

function opensslAvailable() {
  return new Promise((resolve) => {
    const child = spawn('openssl', ['version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

function localHostnames(config) {
  const names = new Set(['localhost', os.hostname(), ...(config.tls.hostnames || [])]);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (!address.internal && address.family === 'IPv4') names.add(address.address);
    }
  }
  return [...names].filter(Boolean);
}

function generate(certFile, keyFile, hostnames) {
  return new Promise((resolve, reject) => {
    const san = hostnames
      .map((name) => (/^\d+\.\d+\.\d+\.\d+$/.test(name) ? `IP:${name}` : `DNS:${name}`))
      .join(',');
    const args = [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyFile,
      '-out', certFile,
      '-days', '825',
      '-subj', '/CN=dooext-web',
      '-addext', `subjectAltName=${san}`,
    ];
    const child = spawn('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`openssl could not create a certificate: ${stderr.trim() || `exit ${code}`}`));
    });
  });
}

/** Returns null for http, or {key, cert} for https. */
async function ensureCertificates(config) {
  if (config.tls.mode === 'none') return null;

  if (config.tls.mode === 'files') {
    const cert = await fsp.readFile(config.tls.certFile);
    const key = await fsp.readFile(config.tls.keyFile);
    return { cert, key };
  }

  const dir = path.join(dataDir(config), 'certs');
  const certFile = path.join(dir, 'dooext-web.crt');
  const keyFile = path.join(dir, 'dooext-web.key');
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });

  const hasPair = fs.existsSync(certFile) && fs.existsSync(keyFile);
  if (!hasPair) {
    if (!(await opensslAvailable())) {
      throw new Error(
        'TLS is set to selfsigned but openssl is not installed. Install it (sudo apt install openssl), or set tls.mode to "files" or "none".',
      );
    }
    await generate(certFile, keyFile, localHostnames(config));
    await fsp.chmod(keyFile, 0o600).catch(() => {});
  }

  return { cert: await fsp.readFile(certFile), key: await fsp.readFile(keyFile) };
}

module.exports = { ensureCertificates, localHostnames };
