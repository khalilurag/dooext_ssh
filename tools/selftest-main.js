'use strict';

/**
 * Runs the real main-process modules inside Electron, but pointed at a
 * throwaway projects folder, and exercises create -> describe -> repair ->
 * remove. Real filesystem, real docker CLI; nothing in the user's own
 * projects folder is touched. Run with: npm run selftest
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const settings = require('../src/main/settings');
const projects = require('../src/main/projects');
const compose = require('../src/main/lib/compose');
const odooConf = require('../src/main/lib/odoo-conf');
const projectMeta = require('../src/main/lib/project-meta');
const servers = require('../src/main/servers');
const hosts = require('../src/main/hosts');

const checks = [];
function check(label, condition, detail = '') {
  checks.push({ label, ok: !!condition, detail });
}

function legacyFixture(dir) {
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'docker-compose.yml'),
    [
      "version: '3.3'",
      'services:',
      '  web:',
      '    platform: windows/amd64',
      '    container_name: legacy',
      '    depends_on:',
      '      - db',
      '    environment:',
      '      - HOST=db',
      '    image: odoo:latest',
      '    ports:',
      "      - '9005:8069'",
      '  db:',
      '    image: postgres:latest',
      '    ports:',
      "      - '5439:5432'",
      '    container_name: legacy_db',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'config', 'odoo.conf'), '[options]\r\nadmin_passwd=legacypw\r\nhost=db\r\n', 'utf8');
}

app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-selftest-'));
  const originalRoot = settings.read().appsRoot;
  const notes = [];

  try {
    settings.setAppsRoot(tmp);
    check('apps root points at the temp folder', settings.resolvedRoot() === path.resolve(tmp), settings.resolvedRoot());

    // ---- create a project through the app's own code path ----
    const created = await projects.create({
      name: 'selftest',
      odooImage: 'odoo:17.0',
      dbImage: 'postgres:15',
      odooLogin: 'admin@selftest.local',
      odooPassword: 'selftest-pw',
      countryCode: 'NL',
    });
    const dir = path.join(tmp, 'selftest');
    const composeText = fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8');
    const confText = fs.readFileSync(path.join(dir, 'config', 'odoo.conf'), 'utf8');
    notes.push(...(created.notes || []));

    check('create wrote docker-compose.yml', fs.existsSync(path.join(dir, 'docker-compose.yml')));
    check('create wrote config/odoo.conf', fs.existsSync(path.join(dir, 'config', 'odoo.conf')));
    check('create made addons/, data/odoo/ and volumes/', ['addons', path.join('data', 'odoo'), 'volumes'].every((p) => fs.existsSync(path.join(dir, p))));
    check('compose pins linux/amd64', /^\s*platform: linux\/amd64$/m.test(composeText) && !/windows\/amd64/.test(composeText));
    check('conf binds http_interface=0.0.0.0', /^http_interface=0\.0\.0\.0$/m.test(confText));
    check('conf has a 24-char master password', /^admin_passwd=[A-Za-z0-9]{24}$/m.test(confText));
    check('host ports were assigned from the configured ranges', created.project.httpPort >= 9000 && created.project.dbPort >= 5433, `web ${created.project.httpPort} / db ${created.project.dbPort}`);
    check('descriptor exposes the master password', created.project.masterPassword === odooConf.getMasterPassword(confText));
    check('new project reports no repair needed', !created.project.platformBroken && !created.project.missingHttpInterface);
    check('project appears in list()', projects.list().some((p) => p.name === 'selftest'));

    // ---- the Odoo (not PostgreSQL) credentials the UI shows ----
    check('create wrote dooext.json with the Odoo sign-in', fs.existsSync(path.join(dir, 'dooext.json')));
    check('descriptor exposes the Odoo login and password', created.project.odoo.login === 'admin@selftest.local' && created.project.odoo.password === 'selftest-pw', JSON.stringify(created.project.odoo));
    check('descriptor defaults the Odoo database to the project name', created.project.odoo.database === 'selftest', created.project.odoo.database);
    check('descriptor keeps the chosen country', created.project.odoo.countryCode === 'NL');
    check('PostgreSQL credentials are read from the compose file', created.project.dbCredentials.username === 'admin' && created.project.dbCredentials.password === 'admin');
    check('duplicate names are refused', await projects.create({ name: 'selftest' }).then(() => false, () => true));
    check('bad names are refused', await projects.create({ name: 'Bad Name!' }).then(() => false, () => true));

    // ---- a DevOdoo-era project: detected and repaired ----
    const legacyDir = path.join(tmp, 'legacy');
    legacyFixture(legacyDir);
    const before = projects.describe('legacy');
    check('adopted project gets Odoo sign-in defaults', before.odoo.login === 'admin' && before.odoo.database === 'legacy', JSON.stringify(before.odoo));
    check('legacy project is flagged as broken', before.platformBroken === true && before.missingHttpInterface === true, JSON.stringify({ platformBroken: before.platformBroken, missingHttpInterface: before.missingHttpInterface }));

    const repaired = projects.repair('legacy');
    const legacyCompose = fs.readFileSync(path.join(legacyDir, 'docker-compose.yml'), 'utf8');
    const legacyConf = fs.readFileSync(path.join(legacyDir, 'config', 'odoo.conf'), 'utf8');
    check('repair rewrote the platform pin', !/windows\/amd64/.test(legacyCompose) && /linux\/amd64/.test(legacyCompose), repaired.changes.join('; '));
    check('repair added http_interface', /^http_interface=0\.0\.0\.0$/m.test(legacyConf));
    check('repair kept the existing master password', odooConf.getMasterPassword(legacyConf) === 'legacypw');
    check('repair left the host ports alone', projects.describe('legacy').httpPort === 9005 && projects.describe('legacy').dbPort === 5439);
    check('repair is idempotent', projects.repair('legacy').changes.length === 0, projects.repair('legacy').changes.join('; '));

    const saved = projects.saveOdoo('legacy', { login: 'owner', password: 'pw-after-create', database: 'legacydb' });
    check('saveOdoo persists what was created', saved.odoo.login === 'owner' && saved.odoo.password === 'pw-after-create' && saved.odoo.database === 'legacydb', JSON.stringify(saved.odoo));
    check('saveOdoo keeps the master password untouched', saved.masterPassword === 'legacypw');

    // ---- a remote project: the descriptor is built from disk, no network ----
    const server = servers.save({ label: 'unit-server', host: '10.0.0.5', port: 2222, user: 'dooext', remoteDir: '/srv/dooext' });
    const remoteDir = path.join(tmp, 'remoteone');
    fs.mkdirSync(path.join(remoteDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(remoteDir, 'docker-compose.yml'), compose.generate({ name: 'remoteone', httpPort: 9001, dbPort: 5433, bindHost: '127.0.0.1' }), 'utf8');
    fs.writeFileSync(path.join(remoteDir, 'config', 'odoo.conf'), odooConf.generate({ masterPassword: 'remotepw' }), 'utf8');
    projectMeta.write(remoteDir, {
      version: 1,
      odoo: { database: 'remoteone', login: 'admin', password: 'pw' },
      remote: { serverId: server.id, remoteDir: '/srv/dooext', webPort: 9001, dbPort: 5433, tunnelPort: 18070 },
    });

    const remote = projects.describe('remoteone');
    check('a remote project reports kind remote', remote.kind === 'remote', remote.kind);
    check('a remote project has no domain and no hosts entry', remote.domain === null && remote.hostsEntry === false, JSON.stringify({ domain: remote.domain, hostsEntry: remote.hostsEntry }));
    check('it reports its server and folder', remote.remote.server.host === '10.0.0.5' && remote.remote.path === '/srv/dooext/remoteone', `${remote.remote.server.host} ${remote.remote.path}`);
    check('it reads the loopback-published ports back', remote.httpPort === 9001 && remote.dbPort === 5433, `${remote.httpPort}/${remote.dbPort}`);
    check('its URL is the tunnel, not the server', remote.siteUrl === 'http://localhost:18070', String(remote.siteUrl));
    check('the PostgreSQL row points at the server', remote.dbCredentials.host === '10.0.0.5', remote.dbCredentials.host);

    // ---- a saved sudo password is encrypted at rest and stays in the main process ----
    const sudoSaved = servers.setSudoPassword(server.id, 'sup3r-secret-pw');
    check('a sudo password can be saved', sudoSaved.ok === true, sudoSaved.error || '');
    check('the saved sudo password decrypts for the main process', servers.sudoPassword(server.id) === 'sup3r-secret-pw');
    const rawRecord = servers.get(server.id) || {};
    check('it is stored as ciphertext, not clear text', !!rawRecord.sudoSecret && !String(rawRecord.sudoSecret).includes('sup3r-secret-pw'));
    const shown = servers.list().find((entry) => entry.id === server.id) || {};
    check('the renderer only learns that one is saved', shown.hasSudoPassword === true && shown.sudoSecret === undefined, JSON.stringify({ has: shown.hasSudoPassword }));
    servers.setSudoPassword(server.id, '');
    check('the sudo password can be forgotten', servers.sudoPassword(server.id) === null);

    servers.remove(server.id);
    check('a server that was removed is reported, not thrown', projects.describe('remoteone').remote.missingServer === true);
    fs.rmSync(remoteDir, { recursive: true, force: true });

    // ---- remove tears down and deletes ----
    const removed = await projects.remove('selftest', {});
    check('remove deletes the folder', !fs.existsSync(dir));
    check('remove reports success', removed.ok === true, removed.warnings.join('; '));
    await projects.remove('legacy', {});
    check('remove deletes the repaired folder', !fs.existsSync(legacyDir));
    check('list() is empty again', projects.list().length === 0);

    // ---- hosts helpers behave predictably ----
    check('hosts.has() is false for an unused domain', hosts.has('dooext-selftest-none.invalid') === false);
    check('hosts.lineFor() writes the dooext marker line', hosts.lineFor('demo.local').startsWith('127.0.0.1 demo.local'));
  } catch (error) {
    check('selftest ran without throwing', false, String(error.stack || error));
  } finally {
    settings.setAppsRoot(originalRoot ?? null);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = checks.filter((c) => !c.ok);
  checks.forEach((c) => console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.label}${c.detail ? `  [${c.detail}]` : ''}`));
  if (notes.length) console.log(`notes: ${notes.join(' | ')}`);
  console.log(`SELFTEST ${JSON.stringify({ total: checks.length, failed: failed.length })}`);
  app.exit(failed.length ? 1 : 0);
});
