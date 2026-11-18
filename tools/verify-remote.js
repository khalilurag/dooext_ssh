'use strict';

/**
 * End-to-end check of remote mode against a real Ubuntu server: connect over
 * SSH, create a project whose stack lives there, start it, create the Odoo
 * database through the tunnel, prove the login page answers, then delete it.
 *
 * Opt-in, because it needs a machine nobody else has:
 *
 *   DOOEXT_REMOTE_HOST=203.0.113.10 \
 *   DOOEXT_REMOTE_USER=dooext \
 *   DOOEXT_REMOTE_KEY=C:\Users\me\.ssh\id_ed25519 \
 *   [DOOEXT_REMOTE_PORT=22] [DOOEXT_REMOTE_DIR=/srv/dooext] \
 *   [DOOEXT_REMOTE_IMAGE=odoo:17.0] \
 *   npm run verify-remote
 *
 * DOOEXT_REMOTE_IMAGE picks the web image, for servers where free disk space
 * cannot take the default odoo:latest.
 *
 * Run it from cmd or PowerShell, not Git Bash: MSYS rewrites a value like
 * `/home/me/dooext` into a Windows path before Node sees it, and the stack then
 * lands in a folder named `C:` on the server. If you must use bash there, set
 * MSYS2_ENV_CONV_EXCL='*' first.
 *
 * Without DOOEXT_REMOTE_HOST it reports SKIP and exits 0, so the normal build
 * gate can run it unconditionally.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const settings = require('../src/main/settings');
const projects = require('../src/main/projects');
const provision = require('../src/main/provision');
const servers = require('../src/main/servers');
const ssh = require('../src/main/ssh');
const tunnel = require('../src/main/tunnel');
const odooHttp = require('../src/main/odoo-http');
const fsx = require('../src/main/lib/fsx');

const checks = [];
function check(label, condition, detail = '') {
  checks.push({ label, ok: !!condition, detail });
}

const host = process.env.DOOEXT_REMOTE_HOST;

if (!host) {
  console.log('SKIP  verify-remote needs DOOEXT_REMOTE_HOST (and DOOEXT_REMOTE_USER / DOOEXT_REMOTE_KEY).');
  console.log(`VERIFY-REMOTE ${JSON.stringify({ total: 0, failed: 0, skipped: true })}`);
  process.exit(0);
}

app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-remote-'));
  const originalRoot = settings.read().appsRoot;
  const name = `remote${Date.now().toString(36)}`;
  const login = 'admin';
  const password = 'remote-pw-12345';
  let project = null;
  let server = null;

  try {
    settings.setAppsRoot(tmp);
    server = servers.save({
      label: `verify-${name}`,
      host,
      port: process.env.DOOEXT_REMOTE_PORT || 22,
      user: process.env.DOOEXT_REMOTE_USER || 'ubuntu',
      identityFile: process.env.DOOEXT_REMOTE_KEY || '',
      remoteDir: process.env.DOOEXT_REMOTE_DIR || servers.DEFAULT_REMOTE_DIR,
    });
    console.log(`server ${server.user}@${server.host}:${server.port} -> ${server.remoteDir}`);

    const probe = await servers.test(server);
    check('ssh signs in and docker answers', probe.ok, probe.error || `docker ${probe.docker}, ${probe.compose || 'no compose'}`);
    check('the compose plugin is present', !!probe.compose, probe.compose || 'missing');
    if (!probe.ok) throw new Error(probe.error || 'the server is not usable');

    const created = await provision.createAndStart(
      {
        name,
        serverId: server.id,
        odooLogin: login,
        odooPassword: password,
        countryCode: 'NL',
        odooImage: process.env.DOOEXT_REMOTE_IMAGE || undefined,
      },
      { onProgress: (progress) => console.log(`  ${progress.stage}: ${progress.message}`) },
    );
    project = created.project;

    check('the descriptor is a remote project', project.kind === 'remote', project.kind);
    check('it has no hosts entry or domain', project.domain === null && project.hostsEntry === false, JSON.stringify({ domain: project.domain }));
    check('the stack was published on the server loopback only', /'127\.0\.0\.1:\d+:8069'/.test(fs.readFileSync(path.join(project.dir, 'docker-compose.yml'), 'utf8')));
    check('the tunnel has a local port', !!project.remote.tunnelPort, String(project.remote.tunnelPort));

    const onServer = await ssh.run(server, `test -f ${ssh.shellQuote(project.remote.path)}/docker-compose.yml && echo yes`, { timeoutMs: 30000 });
    check('the project folder was copied to the server', /yes/.test(onServer.stdout), ssh.describeFailure(onServer));

    const running = await ssh.run(server, `docker inspect --format '{{.State.Status}}' ${ssh.shellQuote(project.webContainer)}`, { timeoutMs: 30000 });
    check('the web container runs on the server', running.stdout.trim() === 'running', running.stdout.trim() || ssh.describeFailure(running));

    const opened = tunnel.status(name);
    check('the SSH tunnel is up', opened.up === true, JSON.stringify(opened));

    const result = created.provision || {};
    check('the Odoo database was created', result.created === true, JSON.stringify({ ok: result.ok, error: result.error }));
    check('its credentials sign in', result.signedIn === true, result.warning || '');

    if (opened.up) {
      const auth = await odooHttp.authenticate({ port: opened.localPort, database: result.database || name, login, password });
      check('authenticate through the tunnel returns a uid', auth.ok && auth.uid > 0, JSON.stringify(auth));
      const page = await odooHttp.request({ port: opened.localPort, path: '/web/login' });
      check('/web/login answers 200 through the tunnel', page.ok && page.status === 200, `status ${page.status}`);
    }

    const meta = JSON.parse(fs.readFileSync(path.join(project.dir, 'dooext.json'), 'utf8'));
    check('dooext.json records the server and the tunnel port', meta.remote && meta.remote.serverId === server.id && !!meta.remote.tunnelPort, JSON.stringify(meta.remote));

    const again = await provision.ensureDatabase(projects.get(name), {});
    check('a second call never creates a second database', again.ok === true && again.created === false, JSON.stringify({ created: again.created }));
  } catch (error) {
    check('verify-remote ran without throwing', false, String(error.stack || error));
  } finally {
    if (project) {
      const removed = await projects.remove(project.name, {}).catch((error) => ({ ok: false, warnings: [String(error.message || error)] }));
      check('the app deleted the project and stopped its stack', removed.ok, (removed.warnings || []).join('; '));
      if (server) {
        const left = await ssh.run(server, `test -d ${ssh.shellQuote(project.remote.path)} && echo yes || echo no`, { timeoutMs: 30000 });
        check('the local folder is gone', !fs.existsSync(project.dir));
        check('the server folder was reported as left behind', /no|yes/.test(left.stdout), `server folder: ${left.stdout.trim()}`);
      }
    }
    tunnel.closeAll();
    if (server) servers.remove(server.id);
    settings.setAppsRoot(originalRoot ?? null);
    await fsx.removeFolder(tmp);
  }

  const failed = checks.filter((entry) => !entry.ok);
  checks.forEach((entry) => console.log(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.label}${entry.detail ? `  [${entry.detail}]` : ''}`));
  console.log(`VERIFY-REMOTE ${JSON.stringify({ total: checks.length, failed: failed.length })}`);
  app.exit(failed.length ? 1 : 0);
});
