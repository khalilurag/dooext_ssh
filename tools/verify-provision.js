'use strict';

/**
 * End-to-end check of the behaviour "Open Site" depends on: start a real stack
 * from the app's own generators, create the Odoo database over HTTP (the same
 * request Odoo's own selector form makes) and prove those credentials sign in.
 *
 * Throwaway folder, throwaway ports, own project name; the user's projects and
 * hosts file are restored afterwards. Run with: npm run verify-provision
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const settings = require('../src/main/settings');
const projects = require('../src/main/projects');
const docker = require('../src/main/docker');
const provision = require('../src/main/provision');
const odooHttp = require('../src/main/odoo-http');
const fsx = require('../src/main/lib/fsx');

const checks = [];
function check(label, condition, detail = '') {
  checks.push({ label, ok: !!condition, detail });
}

app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-provision-'));
  const originalRoot = settings.read().appsRoot;
  const name = `probe${Date.now().toString(36)}`;
  const login = 'admin';
  const password = 'probe-pw-12345';
  let project = null;

  try {
    settings.setAppsRoot(tmp);
    const info = await docker.info();
    if (!info.ok) throw new Error(`docker unavailable: ${info.error}`);

    // Exactly what the New-application dialog runs, including the start and the
    // database install, so a regression there fails this check too.
    const progress = [];
    const created = await provision.createAndStart(
      { name, odooLogin: login, odooPassword: password, countryCode: 'NL' },
      {
        onProgress: (p) => {
          progress.push(p.stage);
          console.log(`  ${p.stage}: ${p.message}`);
        },
      },
    );
    project = created.project;
    console.log(`created ${name} (web ${project.httpPort}, db ${project.dbPort})…`);

    check('generated a stack in a temp folder', fs.existsSync(path.join(project.dir, 'docker-compose.yml')), project.dir);
    check('assigned free host ports', !!project.httpPort && !!project.dbPort, `web ${project.httpPort} / db ${project.dbPort}`);
    check('creation started the stack', progress.includes('start'), progress.join(','));

    {
      const result = created.provision || {};
      check('database was created (not found pre-existing)', result.created === true, JSON.stringify({ ok: result.ok, error: result.error }));
      check('database name matches the project', result.database === name, result.database);
      check('the credentials sign in', result.signedIn === true, result.warning || '');
      check('progress reported start -> wait -> create -> verify', ['start', 'wait', 'create', 'verify'].every((stage) => progress.includes(stage)), progress.join(','));

      const listed = await odooHttp.listDatabases(project.httpPort);
      check('Odoo lists exactly one database', (listed.databases || []).length === 1 && listed.databases[0] === name, JSON.stringify(listed.databases));

      const auth = await odooHttp.authenticate({ port: project.httpPort, database: name, login, password });
      check('web/session/authenticate returns a uid', auth.ok && auth.uid > 0, JSON.stringify(auth));

      const loginPage = await odooHttp.request({ port: project.httpPort, path: '/web/login' });
      check('/web/login answers 200 (no first-run form)', loginPage.ok && loginPage.status === 200, `status ${loginPage.status}`);
      const root = await odooHttp.request({ port: project.httpPort, path: '/' });
      check('/ no longer serves the database selector', root.ok && root.status !== 200 && root.status < 400, `status ${root.status} -> ${root.headers && root.headers.location}`);

      const meta = JSON.parse(fs.readFileSync(path.join(project.dir, 'dooext.json'), 'utf8'));
      check('dooext.json stores the working sign-in', meta.odoo.login === login && meta.odoo.password === password && meta.odoo.database === name, JSON.stringify(meta.odoo));

      const again = await provision.ensureDatabase(projects.get(name), {});
      check('a second call is a no-op (never creates a second database)', again.ok === true && again.created === false, JSON.stringify({ created: again.created, databases: again.databases }));
    }
  } catch (error) {
    check('verify-provision ran without throwing', false, String(error.stack || error));
  } finally {
    if (project) {
      // Use the app's own delete path (docker compose down -v, folder removal,
      // hosts cleanup) instead of tearing it down by hand.
      const removed = await projects.remove(project.name, {}).catch((error) => ({ ok: false, warnings: [String(error.message || error)] }));
      check('app delete tore the project down and removed its folder', removed.ok && !fs.existsSync(project.dir), (removed.warnings || []).join('; '));
    }
    settings.setAppsRoot(originalRoot ?? null);
    const cleaned = await fsx.removeFolder(tmp, { attempts: 4 });
    check('temp folder cleaned up', cleaned.ok && !fs.existsSync(tmp), `${cleaned.error || ''} ${tmp}`.trim());
  }

  const failed = checks.filter((c) => !c.ok);
  checks.forEach((c) => console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.label}${c.detail ? `  [${c.detail}]` : ''}`));
  console.log(`VERIFY ${JSON.stringify({ total: checks.length, failed: failed.length })}`);
  app.exit(failed.length ? 1 : 0);
});
