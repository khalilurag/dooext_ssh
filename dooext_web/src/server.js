'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const https = require('https');
const path = require('path');

const api = require('./api');
const configModule = require('./config');
const sessions = require('./sessions');
const tls = require('./tls');

/**
 * dooext-web: a single-process web UI for the Odoo test stacks on this machine.
 * No SSH, no build step, no dependencies — Node's own http(s) server plus the
 * docker and coreutils binaries that are already on the host.
 */

const STATIC_DIR = path.join(__dirname, 'static');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || (req.socket && req.socket.remoteAddress) || '';
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('The request body is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed.');
    return;
  }
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
  const file = path.resolve(STATIC_DIR, relative);
  if (file !== STATIC_DIR && !file.startsWith(STATIC_DIR + path.sep)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found.');
    return;
  }
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found.');
    return;
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    'content-length': stat.size,
    'cache-control': 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file).pipe(res);
}

function handlerFor({ config, store, secure }) {
  return async function handler(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', CSP);
    if (secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }

    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad request.');
      return;
    }

    if (!url.pathname.startsWith('/api/')) {
      await serveStatic(req, res, url.pathname);
      return;
    }

    const cookies = sessions.parseCookies(req.headers.cookie);
    const token = cookies[sessions.COOKIE] || '';
    const session = store.get(token);

    const json = (status, payload) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(payload));
    };

    const setCookie = (name, value, seconds) => {
      res.setHeader('Set-Cookie', sessions.serializeCookie(name, value, { maxAgeSeconds: seconds, secure }));
    };

    const ctx = {
      req,
      res,
      url,
      config,
      store,
      sessions: store,
      session,
      token,
      ip: clientIp(req),
      body: {},
      json,
      setCookie,
      clearCookie: (name) => setCookie(name, '', 0),
      error(status, message) {
        return Object.assign(new Error(message), { status });
      },
      requireAdmin() {
        if (!session) throw Object.assign(new Error('Sign in first.'), { status: 401 });
        if (session.role !== 'admin') throw Object.assign(new Error('This account is read-only.'), { status: 403 });
      },
    };

    // Cross-site request protection: SameSite=Strict plus an Origin check.
    const origin = req.headers.origin;
    if (origin && req.method !== 'GET' && req.method !== 'HEAD') {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = '';
      }
      if (originHost !== req.headers.host) {
        json(403, { ok: false, error: 'Cross-origin request refused.' });
        return;
      }
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] || '')) &&
          url.pathname !== '/api/upload') {
        json(415, { ok: false, error: 'Send JSON with content-type: application/json.' });
        return;
      }
    }

    try {
      const isUpload = url.pathname === '/api/upload' && req.method === 'POST';
      if (!isUpload && (req.method === 'POST' || req.method === 'PUT')) {
        const raw = await readBody(req, 4 * 1024 * 1024);
        if (raw) {
          try {
            ctx.body = JSON.parse(raw);
          } catch {
            json(400, { ok: false, error: 'The request body is not valid JSON.' });
            return;
          }
        }
      }

      // Every API route except sign-in needs a session.
      const publicRoutes = new Set(['/api/login', '/api/logout', '/api/me']);
      if (!session && !publicRoutes.has(url.pathname)) {
        json(401, { ok: false, error: 'Sign in first.' });
        return;
      }

      const handled = await api.handle(ctx);
      if (!handled) json(404, { ok: false, error: 'Unknown endpoint.' });
    } catch (error) {
      const status = error.status || (error.code === 'ENOENT' ? 404 : 400);
      const message = error.status ? error.message : error.message || 'The request failed.';
      if (!res.headersSent) json(status, { ok: false, error: message });
      else res.end();
    }
  };
}

async function start() {
  const config = configModule.load();
  const store = sessions.createStore({ ttlMs: Math.max(1, config.sessionTtlHours) * 3600 * 1000 });
  const credentials = await tls.ensureCertificates(config);
  const secure = !!credentials;

  const server = secure
    ? https.createServer({ cert: credentials.cert, key: credentials.key, minVersion: 'TLSv1.2' }, handlerFor({ config, store, secure }))
    : http.createServer(handlerFor({ config, store, secure }));

  server.on('error', (error) => {
    if (error.code === 'EACCES') {
      console.error(`Cannot listen on port ${config.port}: permission denied. Ports below 1024 need root or CAP_NET_BIND_SERVICE (the systemd unit in deploy/ sets that).`);
    } else if (error.code === 'EADDRINUSE') {
      console.error(`Port ${config.port} is already in use. Change "port" in the configuration file.`);
    } else {
      console.error(`Server error: ${error.message}`);
    }
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    const scheme = secure ? 'https' : 'http';
    console.log(`dooext-web listening on ${scheme}://${config.host}:${config.port}`);
    console.log(`Projects folder: ${config.projectsRoot}`);
    if (!secure) console.log('TLS is off — do not expose this port to the internet in this mode.');
    if (!config.users.length) console.log('No users yet. Create one with: node tools/adduser.js <name>');
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  return server;
}

if (require.main === module) {
  start().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { start, handlerFor, CSP };
