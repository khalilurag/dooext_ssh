'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const auth = require('./auth');
const docker = require('./docker');
const exec = require('./exec');
const files = require('./files');
const sessions = require('./sessions');

/**
 * JSON API. Every answer is {ok:true,...} or {ok:false,error}, so the browser
 * never has to guess what a failure looked like. Mutating routes require the
 * admin role; viewers get read-only access.
 */

const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX = 8;

function throttled(ip) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > LOGIN_MAX;
}

function clearThrottle(ip) {
  loginAttempts.delete(String(ip || 'unknown'));
}

async function readOsRelease() {
  try {
    const text = await fsp.readFile('/etc/os-release', 'utf8');
    const values = {};
    for (const line of text.split(/\r?\n/)) {
      const index = line.indexOf('=');
      if (index <= 0) continue;
      values[line.slice(0, index)] = line.slice(index + 1).replace(/^"|"$/g, '');
    }
    return values.PRETTY_NAME || values.NAME || null;
  } catch {
    return null;
  }
}

async function diskUsage(folder) {
  const result = await exec.runFile('df', ['-P', '-h', folder], { timeoutMs: 10000 });
  if (result.code !== 0) return null;
  const lines = result.stdout.trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const columns = lines[1].trim().split(/\s+/);
  if (columns.length < 6) return null;
  return { filesystem: columns[0], size: columns[1], used: columns[2], available: columns[3], percent: columns[4], mountedOn: columns.slice(5).join(' ') };
}

function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days}d ${hours}h ${minutes}m`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

async function overview(config) {
  const [osName, disk, dockerInfo] = await Promise.all([
    readOsRelease(),
    diskUsage(config.projectsRoot),
    docker.cachedInfo(),
  ]);
  const memoryTotal = os.totalmem();
  const memoryFree = os.freemem();
  return {
    host: {
      hostname: os.hostname(),
      os: osName || `${os.type()} ${os.release()}`,
      kernel: os.release(),
      arch: os.arch(),
      cpus: os.cpus().length,
      uptimeSeconds: os.uptime(),
      uptime: formatUptime(os.uptime()),
      load: os.loadavg().map((value) => Math.round(value * 100) / 100),
      memory: {
        total: memoryTotal,
        used: memoryTotal - memoryFree,
        free: memoryFree,
        percent: Math.round(((memoryTotal - memoryFree) / memoryTotal) * 100),
      },
      node: process.version,
    },
    disk,
    docker: dockerInfo,
    app: {
      port: config.port,
      projectsRoot: config.projectsRoot,
      sitePort: config.sitePort,
      tls: config.tls.mode,
    },
  };
}

const ROUTES = [
  ['POST', /^\/api\/login$/, login],
  ['POST', /^\/api\/logout$/, logout],
  ['GET', /^\/api\/me$/, me],
  ['GET', /^\/api\/config$/, configView],
  ['GET', /^\/api\/overview$/, async (ctx) => ctx.json(200, { ok: true, ...(await overview(ctx.config)) })],
  ['GET', /^\/api\/containers$/, async (ctx) => {
    const info = await docker.cachedInfo(0);
    ctx.json(200, { ok: true, containers: info.containers, docker: { installed: info.installed, version: info.version, compose: info.compose, error: info.error } });
  }],
  ['GET', /^\/api\/projects$/, listProjects],
  ['GET', /^\/api\/projects\/([^/]+)\/status$/, projectStatus],
  ['GET', /^\/api\/projects\/([^/]+)\/logs$/, projectLogs],
  ['POST', /^\/api\/projects\/([^/]+)\/(up|start|stop|restart)$/, projectAction],
  ['GET', /^\/api\/files$/, listFiles],
  ['GET', /^\/api\/file$/, readFile],
  ['PUT', /^\/api\/file$/, writeFile],
  ['POST', /^\/api\/mkdir$/, makeFolder],
  ['POST', /^\/api\/rename$/, renameEntry],
  ['POST', /^\/api\/remove$/, removeEntries],
  ['POST', /^\/api\/console$/, consoleCommand],
];

async function login(ctx) {
  const body = ctx.body || {};
  const ip = ctx.ip;
  if (throttled(ip)) {
    ctx.json(429, { ok: false, error: 'Too many sign-in attempts. Wait five minutes and try again.' });
    return;
  }
  const user = auth.authenticate(ctx.config.users, body.username, body.password);
  if (!user) {
    ctx.json(401, { ok: false, error: 'Wrong user name or password.' });
    return;
  }
  clearThrottle(ip);
  const token = ctx.sessions.create(user, ip);
  ctx.setCookie(sessions.COOKIE, token, Math.floor(ctx.sessions.ttlMs / 1000));
  ctx.json(200, { ok: true, user });
}

async function logout(ctx) {
  if (ctx.token) ctx.sessions.destroy(ctx.token);
  ctx.clearCookie(sessions.COOKIE);
  ctx.json(200, { ok: true });
}

async function me(ctx) {
  ctx.json(200, { ok: true, user: ctx.session ? { username: ctx.session.username, role: ctx.session.role } : null });
}

async function configView(ctx) {
  ctx.json(200, {
    ok: true,
    config: {
      port: ctx.config.port,
      projectsRoot: ctx.config.projectsRoot,
      sitePort: ctx.config.sitePort,
      tls: ctx.config.tls.mode,
      consoleEnabled: !!ctx.config.console.enabled,
      allowSudo: !!ctx.config.console.allowSudo && !!ctx.config.console.sudoPassword,
    },
  });
}

async function listProjects(ctx) {
  const scan = await docker.scan(ctx.config.projectsRoot);
  const projects = await Promise.all(
    scan.projects.map(async (project) => {
      const state = await docker.status(project);
      return { ...project, status: state };
    }),
  );
  ctx.json(200, { ok: true, root: scan.root, missingRoot: scan.missingRoot, projects });
}

async function projectStatus(ctx, params) {
  const project = await docker.findProject(ctx.config.projectsRoot, params[0]);
  ctx.json(200, { ok: true, project: project.name, status: await docker.status(project) });
}

async function projectLogs(ctx, params) {
  const tail = Number(ctx.url.searchParams.get('tail')) || 200;
  const result = await docker.logs(ctx.config.projectsRoot, params[0], tail);
  ctx.json(200, result);
}

async function projectAction(ctx, params) {
  ctx.requireAdmin();
  const result = await docker.act(ctx.config.projectsRoot, params[0], params[1]);
  ctx.json(result.ok ? 200 : 400, { ...result });
}

async function listFiles(ctx) {
  const target = ctx.url.searchParams.get('path') || '.';
  const data = await files.list(ctx.config.projectsRoot, target);
  ctx.json(200, { ok: true, ...data });
}

async function readFile(ctx) {
  const target = ctx.url.searchParams.get('path');
  if (!target) throw ctx.error(400, 'A path is required.');
  if (ctx.url.searchParams.get('download') === '1') {
    const { full, real } = await files.realWithin(ctx.config.projectsRoot, target);
    const stat = await fsp.stat(real);
    if (!stat.isFile()) throw ctx.error(400, 'Only files can be downloaded.');
    const name = path.basename(full).replace(/["\\\r\n]/g, '_');
    ctx.res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': stat.size,
      'content-disposition': `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'no-store',
    });
    fs.createReadStream(real).pipe(ctx.res);
    return;
  }
  const data = await files.readText(ctx.config.projectsRoot, target, ctx.config.limits.textBytes);
  ctx.json(200, { ok: true, ...data });
}

async function writeFile(ctx) {
  ctx.requireAdmin();
  const body = ctx.body || {};
  if (!body.path) throw ctx.error(400, 'A path is required.');
  const data = await files.writeText(ctx.config.projectsRoot, body.path, body.content, ctx.config.limits.textBytes);
  ctx.json(200, { ok: true, ...data });
}

async function makeFolder(ctx) {
  ctx.requireAdmin();
  const body = ctx.body || {};
  if (!body.path) throw ctx.error(400, 'A folder name is required.');
  const data = await files.mkdir(ctx.config.projectsRoot, body.path);
  ctx.json(200, { ok: true, ...data });
}

async function renameEntry(ctx) {
  ctx.requireAdmin();
  const body = ctx.body || {};
  if (!body.path) throw ctx.error(400, 'A path is required.');
  const data = await files.rename(ctx.config.projectsRoot, body.path, body.name);
  ctx.json(200, { ok: true, ...data });
}

async function removeEntries(ctx) {
  ctx.requireAdmin();
  const body = ctx.body || {};
  const targets = Array.isArray(body.paths) ? body.paths : body.path ? [body.path] : [];
  if (!targets.length) throw ctx.error(400, 'Select at least one entry.');
  const removed = [];
  for (const target of targets) {
    removed.push(await files.remove(ctx.config.projectsRoot, target, { recursive: !!body.recursive }));
  }
  ctx.json(200, { ok: true, removed });
}

async function consoleCommand(ctx) {
  ctx.requireAdmin();
  if (!ctx.config.console.enabled) throw ctx.error(403, 'The console is disabled in the configuration.');
  const body = ctx.body || {};
  const command = String(body.command || '').trim();
  if (!command) throw ctx.error(400, 'Type a command first.');
  if (command.length > 4000) throw ctx.error(400, 'That command is too long.');

  const startedAt = Date.now();
  const options = { cwd: ctx.config.projectsRoot, timeoutMs: ctx.config.limits.commandTimeoutMs };
  const result = body.sudo
    ? await exec.runSudo(command, ctx.config.console.allowSudo ? ctx.config.console.sudoPassword : '', options)
    : await exec.runShell(command, options);

  ctx.json(200, {
    ok: result.code === 0,
    code: result.code,
    command,
    sudo: !!body.sudo,
    output: `${result.stdout || ''}${result.stderr ? `\n${result.stderr}` : ''}`.trim(),
    error: result.code === 0 ? null : exec.describe(result),
    durationMs: Date.now() - startedAt,
  });
}

/** Raw-body upload: POST /api/upload?path=<dir>&name=<file>&overwrite=1 */
async function upload(ctx) {
  ctx.requireAdmin();
  const dir = ctx.url.searchParams.get('path') || '.';
  const name = ctx.url.searchParams.get('name') || '';
  const overwrite = ctx.url.searchParams.get('overwrite') === '1';
  const limit = ctx.config.limits.uploadBytes;

  const declared = Number(ctx.req.headers['content-length'] || 0);
  if (declared && declared > limit) {
    throw ctx.error(413, `That file is larger than the ${Math.round(limit / (1024 * 1024))} MB upload limit.`);
  }

  const { stream, path: savedPath } = await files.createUpload(ctx.config.projectsRoot, dir, name, { overwrite });

  await new Promise((resolve, reject) => {
    let received = 0;
    let failed = null;
    ctx.req.on('data', (chunk) => {
      received += chunk.length;
      if (received > limit) {
        failed = ctx.error(413, `That file is larger than the ${Math.round(limit / (1024 * 1024))} MB upload limit.`);
        ctx.req.destroy();
        stream.destroy();
        return;
      }
      if (!stream.write(chunk)) ctx.req.pause();
    });
    stream.on('drain', () => ctx.req.resume());
    ctx.req.on('end', () => {
      if (failed) {
        reject(failed);
        return;
      }
      stream.end(resolve);
    });
    ctx.req.on('error', reject);
    stream.on('error', reject);
  });

  ctx.json(200, { ok: true, path: savedPath });
}

async function handle(ctx) {
  if (ctx.url.pathname === '/api/upload' && ctx.req.method === 'POST') {
    if (!ctx.session) throw ctx.error(401, 'Sign in first.');
    await upload(ctx);
    return true;
  }

  for (const [method, pattern, handler] of ROUTES) {
    if (ctx.req.method !== method) continue;
    const match = pattern.exec(ctx.url.pathname);
    if (!match) continue;
    await handler(ctx, match.slice(1));
    return true;
  }
  return false;
}

module.exports = { handle, overview, formatUptime, diskUsage, ROUTES };
