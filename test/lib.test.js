'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const compose = require('../src/main/lib/compose');
const odooConf = require('../src/main/lib/odoo-conf');
const ports = require('../src/main/lib/ports');
const names = require('../src/main/lib/names');
const projectMeta = require('../src/main/lib/project-meta');
const fsx = require('../src/main/lib/fsx');
const hosts = require('../src/main/hosts');
const ssh = require('../src/main/ssh');
const systemParse = require('../src/main/lib/system-parse');
const remotePath = require('../src/main/lib/remote-path');
const accountsParse = require('../src/main/lib/accounts-parse');
const serverFiles = require('../src/main/server-files');
const terminal = require('../src/main/terminal');
const dockerApi = require('../src/main/docker-api');
const backupParse = require('../src/main/lib/backup-parse');
const storageParse = require('../src/main/lib/storage-parse');
const netplanParse = require('../src/main/lib/netplan-parse');
const networkConfigLib = require('../src/main/lib/network-config');
const storage = require('../src/main/storage');
const { COUNTRIES } = require('../src/main/lib/countries');

test('generated compose file is Linux-pinned and round-trips', () => {
  const text = compose.generate({ name: 'demo', httpPort: 9012, dbPort: 5445 });
  assert.match(text, /^\s*platform: linux\/amd64$/m);
  assert.doesNotMatch(text, /windows\/amd64/);

  const parsed = compose.parse(text, 'demo');
  assert.deepEqual(parsed, {
    name: 'demo',
    httpPort: 9012,
    dbPort: 5445,
    odooImage: 'odoo:latest',
    dbImage: 'postgres:latest',
    webContainer: 'demo',
    dbContainer: 'demo_db',
    platform: 'linux/amd64',
    dbUser: 'admin',
    dbPassword: 'admin',
  });
});

test('compose parser reads the PostgreSQL credentials it wrote', () => {
  const text = compose.generate({ name: 'demo', httpPort: 9000, dbPort: 5433 });
  const parsed = compose.parse(text, 'demo');
  assert.equal(parsed.dbUser, 'admin');
  assert.equal(parsed.dbPassword, 'admin');
  const legacy = 'services:\n  db:\n    image: postgres:latest\n    environment:\n      - POSTGRES_PASSWORD=s3cret\n      - POSTGRES_USER=odoo\n';
  assert.equal(compose.parse(legacy, 'x').dbPassword, 's3cret');
  assert.equal(compose.parse(legacy, 'x').dbUser, 'odoo');
});

test('custom image tags are honoured', () => {
  const text = compose.generate({ name: 'demo', httpPort: 9000, dbPort: 5433, odooImage: 'odoo:17.0', dbImage: 'postgres:15' });
  assert.match(text, /image: odoo:17\.0/);
  assert.match(text, /image: postgres:15/);
  assert.equal(compose.parse(text, 'demo').odooImage, 'odoo:17.0');
});

test('compose parser reads a DevOdoo-written file (with version line)', () => {
  const legacy = [
    "version: '3.3'",
    'services:',
    '  web:',
    '    platform: windows/amd64',
    '    container_name: test5',
    '    image: odoo:latest',
    '    ports:',
    "      - '9002:8069'",
    '  db:',
    '    image: postgres:latest',
    '    ports:',
    "      - '5435:5432'",
    '    container_name: test5_db',
    '',
  ].join('\n');
  const parsed = compose.parse(legacy, 'test5');
  assert.equal(parsed.httpPort, 9002);
  assert.equal(parsed.dbPort, 5435);
  assert.equal(parsed.platform, 'windows/amd64');
  assert.equal(parsed.webContainer, 'test5');
  assert.equal(parsed.dbContainer, 'test5_db');
});

test('odoo.conf always binds 0.0.0.0 and uses the container port', () => {
  const text = odooConf.generate({ masterPassword: 'secret' });
  assert.match(text, /^\[options\]$/m);
  assert.match(text, /^http_interface=0\.0\.0\.0$/m);
  assert.match(text, /^admin_passwd=secret$/m);
  assert.match(text, /^port=5432$/m);
  assert.equal(odooConf.getMasterPassword(text), 'secret');
});

test('odoo.conf parser handles CRLF, comments and blank lines', () => {
  const text = '; a comment\r\n\r\n[options]\r\nadmin_passwd = abc \r\nhttp_interface=0.0.0.0\r\n';
  const options = odooConf.parse(text);
  assert.equal(options.admin_passwd, 'abc');
  assert.equal(options.http_interface, '0.0.0.0');
});

test('random master passwords are 24 chars and unique', () => {
  const a = odooConf.randomPassword();
  const b = odooConf.randomPassword();
  assert.equal(a.length, 24);
  assert.match(a, /^[A-Za-z0-9]{24}$/);
  assert.notEqual(a, b);
});

test('port helpers pick the first unclaimed port', () => {
  assert.equal(ports.pickFreePort({ claimed: [], start: 9000, end: 9010 }), 9000);
  assert.equal(ports.pickFreePort({ claimed: [9000, 9001], start: 9000, end: 9010 }), 9002);
  assert.equal(ports.pickFreePort({ claimed: [], start: 9000, end: 9000, isFree: () => false }), null);
  assert.equal(ports.hostPortFor("    - '9001:8069'", 8069), 9001);
});

test('docker ps port output is parsed into claimed host ports', () => {
  const text = '0.0.0.0:9000->8069/tcp, [::]:9000->8069/tcp\n0.0.0.0:5433->5432/tcp\n';
  assert.deepEqual(ports.parsePublishedPorts(text).sort((a, b) => a - b), [5433, 9000]);
  assert.deepEqual(ports.parsePublishedPorts(''), []);
  assert.deepEqual(ports.parsePublishedPorts('no ports here'), []);
  // the same port published on IPv4 and IPv6 is only claimed once
  assert.deepEqual(ports.parsePublishedPorts('[::]:9100->8069/tcp, 0.0.0.0:9100->8069/tcp'), [9100]);
});

test('a bound port is reported as taken', async () => {
  const net = require('node:net');
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  const taken = server.address().port;
  assert.equal(await ports.probeFree(taken), false);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await ports.probeFree(taken), true);
});

test('project names are validated and normalised', () => {
  assert.deepEqual(names.validate('shop-dev'), { ok: true, name: 'shop-dev' });
  assert.deepEqual(names.validate('shop_dev2'), { ok: true, name: 'shop_dev2' });
  assert.equal(names.validate('db').ok, false);
  assert.equal(names.validate('').ok, false);
  const bad = names.validate('My Shop!');
  assert.equal(bad.ok, false);
  assert.equal(names.normalize('My Shop!'), 'my-shop');
  assert.equal(names.domain('shop'), 'shop.local');
});

test('isInside rejects paths outside the apps root', () => {
  const root = path.join(os.tmpdir(), 'dooext-root');
  assert.equal(names.isInside(root, path.join(root, 'proj')), true);
  assert.equal(names.isInside(root, path.join(root, '..', 'other')), false);
  assert.equal(names.isInside(root, root), false);
});

test('country list is non-empty, unique and uppercase', () => {
  assert.ok(COUNTRIES.length > 20);
  const codes = COUNTRIES.map((c) => c.code);
  assert.equal(new Set(codes).size, codes.length);
  codes.forEach((code) => assert.match(code, /^[A-Z]{2}$/));
});

test('project metadata records the Odoo sign-in and survives edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-meta-'));
  assert.equal(projectMeta.read(dir), null);

  // An adopted project (DevOdoo folder) has no dooext.json: derive defaults.
  const fallback = projectMeta.odooFor(dir, { name: 'legacy', dbPassword: 'pw' });
  assert.equal(fallback.database, 'legacy');
  assert.equal(fallback.login, 'admin');
  assert.equal(fallback.password, 'pw');
  assert.equal(fallback.countryCode, 'US');

  projectMeta.update(dir, { database: 'shop', login: 'owner', password: 'hunter2', countryCode: 'NL' }, { name: 'legacy' });
  const saved = projectMeta.read(dir);
  assert.equal(saved.odoo.database, 'shop');
  assert.equal(saved.odoo.login, 'owner');
  assert.equal(saved.version, 1);

  // A later partial update must not drop the other keys.
  projectMeta.update(dir, { password: 'changed' });
  const after = projectMeta.odooFor(dir, { name: 'legacy' });
  assert.equal(after.login, 'owner');
  assert.equal(after.password, 'changed');
  assert.equal(after.database, 'shop');

  // Corrupt files fall back to defaults instead of throwing.
  fs.writeFileSync(path.join(dir, projectMeta.FILE), 'not json', 'utf8');
  assert.equal(projectMeta.read(dir), null);
  assert.equal(projectMeta.odooFor(dir, { name: 'legacy' }).login, 'admin');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('only dooext-marked hosts entries are removed', () => {
  const text = ['127.0.0.1 demo.local # dooext', '127.0.0.1 mine.local', '10.0.0.5 demo.local'].join('\r\n');
  const parts = hosts.partitionForRemoval('demo.local', text);
  assert.equal(parts.removed, 1, 'the marked line is dooext\'s');
  assert.equal(parts.foreign, 1, 'a hand-written entry for the same domain is reported, not deleted');
  assert.deepEqual(parts.kept, ['127.0.0.1 mine.local', '10.0.0.5 demo.local']);

  const none = hosts.partitionForRemoval('other.local', text);
  assert.equal(none.removed, 0);
  assert.equal(none.foreign, 0);
  assert.equal(none.kept.length, 3);
});

test('the elevated hosts launcher quotes a path that contains spaces', () => {
  const script = 'C:\\Users\\Some User\\AppData\\Local\\Temp\\dooext-hosts-123.ps1';
  const command = hosts.elevatedCommand(script);
  const match = /-File','(.+?)'\s*$/.exec(command);
  assert.ok(match, command);
  assert.equal(match[1], `"${script}"`, 'the -File value must arrive at Start-Process pre-quoted');
  assert.match(command, /-Verb RunAs/);
});

test('removeFolder deletes files Docker marked read-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-fsx-'));
  const deep = path.join(dir, 'data', 'odoo', 'filestore', 'db', '0a');
  fs.mkdirSync(deep, { recursive: true });
  const locked = path.join(deep, '0a1b2c');
  fs.writeFileSync(locked, 'odoo attachment');
  fs.chmodSync(locked, 0o444); // what a container-written 0444 file looks like on Windows

  const result = await fsx.removeFolder(dir);
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(dir), false);

  // Removing an already-missing folder is a success, not an error.
  assert.equal((await fsx.removeFolder(dir)).ok, true);
});

test('generated files land where the app expects them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-proj-'));
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), compose.generate({ name: 'x', httpPort: 9100, dbPort: 5500 }));
  fs.writeFileSync(path.join(dir, 'config', 'odoo.conf'), odooConf.generate({ masterPassword: 'pw' }));
  assert.ok(fs.existsSync(path.join(dir, 'docker-compose.yml')));
  assert.equal(odooConf.getMasterPassword(fs.readFileSync(path.join(dir, 'config', 'odoo.conf'), 'utf8')), 'pw');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a remote stack publishes only on the server loopback', () => {
  const remote = compose.generate({ name: 'demo', httpPort: 9012, dbPort: 5445, bindHost: '127.0.0.1' });
  assert.match(remote, /^\s+- '127\.0\.0\.1:9012:8069'$/m);
  assert.match(remote, /^\s+- '127\.0\.0\.1:5445:5432'$/m);
  // The parser still finds the host ports, so the UI shows the same rows.
  const parsed = compose.parse(remote, 'demo');
  assert.equal(parsed.httpPort, 9012);
  assert.equal(parsed.dbPort, 5445);
  // A local project keeps publishing on every interface.
  const local = compose.generate({ name: 'demo', httpPort: 9012, dbPort: 5445 });
  assert.match(local, /^\s+- '9012:8069'$/m);
  assert.doesNotMatch(local, /127\.0\.0\.1:/);
});

test('ss listeners are parsed into claimed ports', () => {
  const text = [
    'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port',
    'LISTEN 0      4096   0.0.0.0:9000        0.0.0.0:*',
    'LISTEN 0      4096   127.0.0.1:631       0.0.0.0:*',
    'LISTEN 0      4096   [::]:5433           [::]:*',
    'ESTAB  0      0      10.0.0.5:22         10.0.0.9:51515',
  ].join('\n');
  assert.deepEqual(ports.parseSsListeners(text).sort((a, b) => a - b), [631, 5433, 9000]);
  assert.deepEqual(ports.parseSsListeners(''), []);
  assert.deepEqual(ports.parseSsListeners('State Recv-Q Send-Q\n'), []);
});

test('canConnect sees a listener and its absence', async () => {
  const net = require('node:net');
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await ports.canConnect(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await ports.canConnect(port, { timeoutMs: 250 }), false);
});

test('remote metadata round-trips without losing the Odoo sign-in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dooext-remote-meta-'));
  assert.equal(projectMeta.remoteFor(dir), null, 'a fresh folder is a local project');

  projectMeta.update(dir, { database: 'shop', login: 'owner', password: 'pw' }, { name: 'shop' });
  projectMeta.update(dir, {
    remote: { serverId: 'srv_1', remoteDir: '/srv/dooext', webPort: 9001, dbPort: 5434, tunnelPort: 18070 },
  });

  const remote = projectMeta.remoteFor(dir);
  assert.equal(remote.serverId, 'srv_1');
  assert.equal(remote.webPort, 9001);
  assert.equal(remote.tunnelPort, 18070);
  assert.equal(projectMeta.odooFor(dir, { name: 'shop' }).login, 'owner');

  // A later Odoo-only update must not drop the remote block.
  projectMeta.update(dir, { password: 'changed' });
  assert.equal(projectMeta.remoteFor(dir).serverId, 'srv_1');
  assert.equal(projectMeta.odooFor(dir, { name: 'shop' }).password, 'changed');

  // remote: null turns it back into a local project.
  projectMeta.update(dir, { remote: null });
  assert.equal(projectMeta.remoteFor(dir), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ssh arguments are batch mode, key-driven and never interactive', () => {
  const server = { host: '10.0.0.5', port: 2222, user: 'dooext', identityFile: 'C:\\Users\\me\\.ssh\\id_ed25519' };
  const args = ssh.connectionArgs(server);
  assert.deepEqual(args.slice(0, 2), ['-p', '2222']);
  assert.ok(args.includes('BatchMode=yes'), 'a password prompt would hang the app');
  assert.ok(args.includes('ConnectTimeout=15'));
  assert.ok(args.includes('IdentitiesOnly=yes'));
  assert.ok(args.includes(server.identityFile));

  // scp selects the port with -P, ssh with -p.
  assert.deepEqual(ssh.copyArgs(server).slice(0, 2), ['-P', '2222']);

  // The default port stays implicit, and no key means no -i.
  const plain = ssh.connectionArgs({ host: 'example.test', user: 'ubuntu' });
  assert.ok(!plain.includes('-p'));
  assert.ok(!plain.includes('-i'));

  assert.equal(ssh.destination(server), 'dooext@10.0.0.5');
  assert.equal(ssh.portOf({ host: 'x' }), 22);
});

test('shell quoting survives paths with spaces and quotes', () => {
  assert.equal(ssh.shellQuote('/srv/dooext/shop'), '/srv/dooext/shop');
  assert.equal(ssh.shellQuote('/srv/my apps/shop'), "'/srv/my apps/shop'");
  assert.equal(ssh.shellQuote("it's"), `'it'\\''s'`);
  assert.equal(ssh.shellQuote(''), "''");
});

test('a server report is split into its marked sections', () => {
  const text = ['##os', 'NAME="Ubuntu"', '##hostname', 'odoo-prod', '##cpus', '4', ''].join('\n');
  const parts = systemParse.sections(text);
  assert.equal(parts.os, 'NAME="Ubuntu"');
  assert.equal(parts.hostname, 'odoo-prod');
  assert.equal(parts.cpus, '4');
  assert.deepEqual(systemParse.sections(''), {});
});

test('the server overview is decoded into facts the UI can print', () => {
  const report = [
    '##os',
    'PRETTY_NAME="Ubuntu 24.04.1 LTS"',
    'NAME="Ubuntu"',
    'VERSION_ID="24.04"',
    'VERSION_CODENAME=noble',
    '##hostname',
    'odoo-prod',
    '##kernel',
    '6.8.0-45-generic',
    '##cpus',
    '4',
    '##uptime',
    '93784.12 351122.44',
    '##load',
    '0.08 0.03 0.01 1/210 987',
    '##mem',
    'MemTotal:        4015620 kB',
    'MemFree:          201140 kB',
    'MemAvailable:    2811330 kB',
    '##disk',
    'Filesystem     1024-blocks    Used Available Capacity Mounted on',
    '/dev/sda1        41152736 8123456  30912345      21% /',
    '##dockerclient',
    'Docker version 24.0.7, build afdd53b',
    '##docker',
    '24.0.7',
    '##compose',
    'Docker Compose version v2.24.0',
    '##sudo',
    'yes',
    '##ufw',
    'Status: active',
    '',
    'To                         Action      From',
    '--                         ------      ----',
    '22/tcp                     ALLOW       Anywhere',
    '8069                       ALLOW       127.0.0.1',
    '##listeners',
    'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port',
    'LISTEN 0      4096   127.0.0.1:8069      0.0.0.0:*',
    'LISTEN 0      4096   0.0.0.0:22          0.0.0.0:*',
    '',
  ].join('\n');

  const overview = systemParse.parseOverview(report);
  assert.equal(overview.os.pretty, 'Ubuntu 24.04.1 LTS');
  assert.equal(overview.os.codename, 'noble');
  assert.equal(overview.hostname, 'odoo-prod');
  assert.equal(overview.kernel, '6.8.0-45-generic');
  assert.equal(overview.cpus, 4);
  assert.equal(overview.uptimeSeconds, 93784);
  assert.deepEqual(overview.load, [0.08, 0.03, 0.01]);
  assert.equal(overview.memory.total, 4015620 * 1024);
  assert.equal(overview.memory.used, (4015620 - 2811330) * 1024);
  assert.equal(overview.disk.percent, '21%');
  assert.equal(overview.disk.used, 8123456 * 1024);
  assert.equal(overview.docker.installed, true);
  assert.equal(overview.docker.client, '24.0.7');
  assert.equal(overview.docker.daemon, '24.0.7');
  assert.equal(overview.compose.installed, true);
  assert.equal(overview.compose.version, 'v2.24.0');
  assert.equal(overview.sudo, true);
  assert.equal(overview.firewall.active, true);
  assert.equal(overview.firewall.readable, true);
  assert.equal(overview.firewall.rules.length, 2);
  assert.deepEqual(overview.firewall.rules[1], { to: '8069', action: 'allow', from: '127.0.0.1' });
  assert.deepEqual(overview.listeners.map((entry) => entry.port), [22, 8069]);
});

test('a server without docker is reported as such, not as a crash', () => {
  const report = [
    '##os',
    'PRETTY_NAME="Ubuntu 22.04.4 LTS"',
    '##dockerclient',
    'Command \'docker\' not found, but can be installed with:',
    '##docker',
    'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.',
    '##compose',
    'docker: unknown command: docker compose',
    '##sudo',
    'no',
    '##ufw',
    'sudo: a password is required',
  ].join('\n');

  const overview = systemParse.parseOverview(report);
  assert.equal(overview.docker.installed, false);
  assert.equal(overview.docker.daemon, null);
  assert.equal(overview.compose.installed, false);
  assert.equal(overview.sudo, false);
  assert.equal(overview.firewall.active, false);
  // "a password is required" is not a firewall state: the tab must say unknown.
  assert.equal(overview.firewall.readable, false);
  assert.equal(overview.firewall.rules.length, 0);
  assert.equal(overview.memory.total, 0);
  assert.equal(overview.disk, null);
});

test('systemd units merge what runs with what starts at boot', () => {
  const units = [
    '  UNIT                     LOAD   ACTIVE SUB     DESCRIPTION',
    '  ssh.service              loaded active running OpenBSD Secure Shell server',
    '  docker.service           loaded active running Docker Application Container Engine',
    '  bot.service              loaded failed failed  Nightly bot',
    '',
    'LOAD   = Reflects whether the unit definition was properly loaded.',
    '3 loaded units listed.',
  ].join('\n');
  const files = ['UNIT FILE                STATE    PRESET', 'ssh.service              enabled  enabled', 'docker.service           enabled  enabled', 'bot.service              disabled disabled'].join('\n');

  const parsed = systemParse.parseUnits(units, files);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    unit: 'ssh.service',
    load: 'loaded',
    active: 'active',
    sub: 'running',
    description: 'OpenBSD Secure Shell server',
    enabled: 'enabled',
  });
  assert.equal(parsed[2].active, 'failed');
  assert.equal(parsed[2].enabled, 'disabled');
  assert.equal(parsed[1].description, 'Docker Application Container Engine');
});

test('a remote stack keeps its Odoo data in a named volume', () => {
  const remote = compose.generate({ name: 'demo', httpPort: 9002, dbPort: 5435, bindHost: '127.0.0.1' });
  // A bind mount from the SSH user's home is not writable by the image's own
  // user, which made every remote Odoo answer 500 on /var/lib/odoo/sessions.
  assert.match(remote, /- demo_odoo:\/var\/lib\/odoo/);
  assert.doesNotMatch(remote, /\.\/data\/odoo/);
  assert.match(remote, /^volumes:\n  demo_odoo:$/m);

  const local = compose.generate({ name: 'demo', httpPort: 9002, dbPort: 5435 });
  assert.match(local, /- \.\/data\/odoo:\/var\/lib\/odoo/);
  assert.doesNotMatch(local, /^volumes:$/m);
});

test('remote paths stay inside the project folder', () => {
  assert.equal(remotePath.normalize(''), '');
  assert.equal(remotePath.normalize('.'), '');
  assert.equal(remotePath.normalize('/config/odoo.conf'), 'config/odoo.conf');
  assert.equal(remotePath.normalize('addons///my_module/'), 'addons/my_module');
  assert.equal(remotePath.normalize('addons\\my_module'), 'addons/my_module');
  assert.throws(() => remotePath.normalize('../outside'), /leaves the project folder/);
  assert.throws(() => remotePath.normalize('addons/../../etc'), /leaves the project folder/);
  assert.equal(remotePath.join('/srv/dooext/shop', 'config/odoo.conf'), '/srv/dooext/shop/config/odoo.conf');
  assert.equal(remotePath.join('/srv/dooext/shop/', ''), '/srv/dooext/shop');
  assert.equal(remotePath.dirname('config/odoo.conf'), 'config');
  assert.equal(remotePath.dirname('docker-compose.yml'), '');
  assert.equal(remotePath.isInside('../x'), false);
  assert.equal(remotePath.isInside('addons/x'), true);
});

test('ls output is parsed into entries with folders first', () => {
  const text = [
    'total 24',
    'drwxr-xr-x 4 odoo odoo 4096 2026-05-01 10:12 config',
    '-rw-r--r-- 1 odoo odoo 1234 2026-05-01 10:12 docker-compose.yml',
    'drwxr-xr-x 2 odoo odoo 4096 2026-05-02 08:00 addons',
    'lrwxrwxrwx 1 odoo odoo    9 2026-05-01 09:00 current -> releases/1',
    '.rw-r--r-- 1 odoo odoo    3 2026-05-01 09:00 broken',
  ].join('\n');

  const entries = systemParse.parseListing(text);
  assert.deepEqual(entries.map((entry) => entry.name), ['addons', 'config', 'current', 'docker-compose.yml']);
  assert.equal(entries[0].kind, 'dir');
  assert.equal(entries[2].kind, 'link');
  assert.equal(entries[2].target, 'releases/1');
  assert.equal(entries[3].kind, 'file');
  assert.equal(entries[3].size, 1234);
  assert.equal(entries[3].modified, '2026-05-01 10:12');
  assert.deepEqual(systemParse.parseListing(''), []);
});

test('apt upgradable output is parsed', () => {
  const text = ['Listing...', 'docker-ce/noble 5:27.0.3-1~ubuntu.24.04~noble amd64 [upgradable from: 5:27.0.2-1~ubuntu.24.04~noble]', 'curl/noble-updates 8.5.0-2ubuntu10.6 amd64 [upgradable from: 8.5.0-2ubuntu10.1]'].join('\n');
  const packages = systemParse.parseUpgradable(text);
  assert.equal(packages.length, 2);
  assert.deepEqual(packages[0], { name: 'docker-ce', repo: 'noble', version: '5:27.0.3-1~ubuntu.24.04~noble', arch: 'amd64' });
  assert.deepEqual(systemParse.parseUpgradable('Listing...\n'), []);
});

test('a refused sudo password is explained', () => {
  const message = ssh.describeFailure({ stderr: '[sudo] password for unfadmin: Sorry, try again.' });
  assert.match(message, /refused the saved password/);
});

test('a full disk is reported as a full disk', () => {
  const message = ssh.describeFailure({ stderr: 'failed to extract layer: write /var/lib/docker/tmp/x: no space left on device' });
  assert.match(message, /ran out of disk space/);
  assert.doesNotMatch(message, /SSH key/);
});

test('a docker socket permission error is not blamed on the ssh key', () => {
  const docker = "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock";
  const message = ssh.describeFailure({ stderr: docker });
  assert.match(message, /docker group/);
  assert.doesNotMatch(message, /SSH key/);
  assert.match(ssh.describeFailure({ stderr: "unfadmin@10.0.0.5: Permission denied (publickey,password)." }), /refused the SSH key/);
});

test('an unreachable docker socket is reported as a permission problem', () => {
  const report = [
    '##os',
    'PRETTY_NAME="Ubuntu 22.04.5 LTS"',
    '##dockerclient',
    'Docker version 29.9.3, build 5457199',
    '##docker',
    'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock',
    '##compose',
    'Docker Compose version v5.7.1',
  ].join('\n');
  const overview = systemParse.parseOverview(report);
  assert.equal(overview.docker.installed, true);
  assert.equal(overview.docker.daemon, null);
  assert.equal(overview.docker.permissionDenied, true);
});

test('df -PkT is read per filesystem and marks the temporary ones', () => {
  const text = [
    'Filesystem     Type     1024-blocks    Used Available Capacity Mounted on',
    'udev           devtmpfs      982312       0    982312       0% /dev',
    'tmpfs          tmpfs         201104    1104    200000       1% /run',
    '/dev/sda1      ext4       102556208 84203004  13084024      87% /',
    '/dev/sdb1      ext4        20511312  1025564  18441092       6% /srv',
  ].join('\n');
  const parsed = storageParse.parseFilesystems(text);
  assert.equal(parsed.length, 4);
  assert.deepEqual(
    parsed.map((entry) => entry.mount),
    ['/', '/dev', '/run', '/srv'],
  );
  const root = parsed.find((entry) => entry.mount === '/');
  assert.equal(root.type, 'ext4');
  assert.equal(root.percent, 87);
  assert.equal(root.virtual, false);
  assert.equal(parsed.find((entry) => entry.mount === '/run').virtual, true);
});

test('a mount point with a space survives the df columns', () => {
  const text = [
    'Filesystem Type 1024-blocks Used Available Capacity Mounted on',
    '/dev/sdc1 ext4 1024 512 512 50% /mnt/my disk',
  ].join('\n');
  const parsed = storageParse.parseFilesystems(text);
  assert.equal(parsed[0].mount, '/mnt/my disk');
});

test('df -Pi inodes are read and sorted by pressure', () => {
  const text = [
    'Filesystem      Inodes  IUsed   IFree IUse% Mounted on',
    '/dev/sda1      6553600 120000 6433600    2% /',
    '/dev/sdb1      1310720 1245184   65536   95% /srv',
    'tmpfs           502760    800  501960    1% /run',
    '/dev/sdc1            0      0       0     - /proc/thing',
  ].join('\n');
  const parsed = storageParse.parseInodes(text);
  assert.equal(parsed[0].mount, '/srv');
  assert.equal(parsed[0].percent, 95);
  assert.equal(parsed[0].used, 1245184);
  // A filesystem reporting no inodes is not a problem to report.
  assert.equal(
    parsed.some((entry) => entry.mount === '/proc/thing'),
    false,
  );
});

test('lsblk pair output keeps a model name with spaces together', () => {
  const text = [
    'NAME="sda" SIZE="21474836480" TYPE="disk" MOUNTPOINT="" ROTA="1" MODEL="QEMU HARDDISK"',
    'NAME="sda1" SIZE="21474836480" TYPE="part" MOUNTPOINT="/" ROTA="1" MODEL=""',
  ].join('\n');
  const parsed = storageParse.parseBlockDevices(text);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].model, 'QEMU HARDDISK');
  assert.equal(parsed[0].rotational, true);
  assert.equal(parsed[1].mount, '/');
  assert.equal(parsed[1].size, 21474836480);
});

test('du output is read largest first and keeps the folder itself', () => {
  const text = ['512\t/var', '409600\t/var/lib', '1024\t/var/log', '2048\t/var/cache'].join('\n');
  const parsed = storageParse.parseDu(text);
  assert.deepEqual(
    parsed.map((entry) => entry.kb),
    [409600, 2048, 1024, 512],
  );
  assert.equal(parsed[0].path, '/var/lib');
});

test('account, group, status and sudoers output is parsed', () => {
  const users = accountsParse.parsePasswd('unfadmin:x:1000:1000:Unf Admin,,,:/home/unfadmin:/bin/bash\nroot:x:0:0:root:/root:/bin/bash');
  assert.deepEqual(
    users.map((user) => [user.name, user.uid, user.shell]),
    [
      ['unfadmin', 1000, '/bin/bash'],
      ['root', 0, '/bin/bash'],
    ],
  );

  const groups = accountsParse.parseGroupFile('sudo:x:27:unfadmin,deploy\nunfadmin:x:1000:');
  assert.deepEqual(groups[0], { name: 'sudo', gid: 27, members: ['unfadmin', 'deploy'] });

  // This parser used to reference an undefined helper and threw on every call.
  const status = accountsParse.parsePasswdStatus('unfadmin P 11/13/2026 0 99999 7 -1\nroot L 01/01/2024 0 99999 7 -1');
  assert.deepEqual(status, { unfadmin: 'P', root: 'L' });
  assert.equal(accountsParse.describeStatus('P'), 'password set');
  assert.equal(accountsParse.describeStatus('L'), 'locked');

  const sudoers = accountsParse.parseSudoers('%sudo ALL=(ALL:ALL) ALL\nunfadmin ALL=(ALL) NOPASSWD: ALL\n# comment');
  assert.deepEqual(sudoers, { users: ['unfadmin'], groups: ['sudo'], nopasswd: ['unfadmin'] });
});

test('server file paths are absolute and cannot climb out', () => {
  assert.equal(serverFiles.cleanPath('/var/log/'), '/var/log');
  assert.equal(serverFiles.cleanPath('/'), '/');
  assert.equal(serverFiles.cleanPath('var/log'), null);
  assert.equal(serverFiles.cleanPath('/etc/../root'), null);
  assert.equal(serverFiles.cleanPath('/var/log\u0000x'), null);
  assert.equal(serverFiles.parentOf('/var/log/nginx'), '/var/log');
  assert.equal(serverFiles.parentOf('/var'), '/');
  assert.equal(serverFiles.parentOf('/'), '/');
  assert.equal(serverFiles.joinPath('/', 'etc'), '/etc');
  assert.equal(serverFiles.joinPath('/var', 'a/b'), null);
  assert.equal(serverFiles.joinPath('/var', '..'), null);
  // The folders a system needs are refused even if a request asks for them.
  assert.equal(serverFiles.PROTECTED.has('/etc'), true);
  assert.equal(serverFiles.PROTECTED.has('/home'), true);
});

test('docker sizes are written the way the daemon writes them', () => {
  assert.equal(dockerApi.formatSize(0), '0B');
  assert.equal(dockerApi.formatSize(999), '999B');
  assert.equal(dockerApi.formatSize(1000), '1kB');
  assert.equal(dockerApi.formatSize(44630000), '44.63MB');
  assert.equal(dockerApi.formatSize(620700000), '620.7MB');
  assert.equal(dockerApi.formatSize(1234000000), '1.234GB');
  assert.equal(dockerApi.formatSize(undefined), '0B');
});

test('docker timestamps read as time ago', () => {
  assert.equal(dockerApi.timeAgo(30), '30 seconds ago');
  assert.equal(dockerApi.timeAgo(3600), '1 hour ago');
  assert.equal(dockerApi.timeAgo(86400), '1 day ago');
  assert.equal(dockerApi.timeAgo(86400 * 20), '3 weeks ago');
  assert.equal(dockerApi.timeAgo(0), '1 second ago');
});

test('docker containers and their ports come from the API json', () => {
  const list = dockerApi.containersFromApi([
    {
      Id: 'abcdef0123456789',
      Image: 'odoo:latest',
      Names: ['/servicedesk_web', '/servicedesk_web_1'],
      Status: 'Up 3 hours',
      Ports: [
        { IP: '0.0.0.0', PrivatePort: 8069, PublicPort: 9000, Type: 'tcp' },
        { PrivatePort: 5432, Type: 'tcp' },
      ],
    },
  ]);
  assert.deepEqual(list, [
    {
      id: 'abcdef012345',
      image: 'odoo:latest',
      names: 'servicedesk_web, servicedesk_web_1',
      status: 'Up 3 hours',
      ports: '0.0.0.0:9000->8069/tcp, 5432/tcp',
      published: [{ hostIp: '0.0.0.0', hostPort: 9000, containerPort: 8069, type: 'tcp' }],
    },
  ]);
});

test('docker images separate a repository from its tag and spot unused ones', () => {
  const now = 1700000000;
  const images = dockerApi.imagesFromApi(
    [
      { Id: 'sha256:111111111111aaaa', RepoTags: ['registry.local:5000/odoo:latest'], Size: 620700000, Created: now - 3600 },
      { Id: 'sha256:222222222222bbbb', RepoTags: [], Size: 1000, Created: now - 90 },
    ],
    now,
  );
  assert.deepEqual(images[0], {
    id: '111111111111',
    repository: 'registry.local:5000/odoo',
    tag: 'latest',
    size: '620.7MB',
    created: '1 hour ago',
    dangling: false,
  });
  assert.equal(images[1].repository, '<none>');
  assert.equal(images[1].dangling, true);
  assert.equal(images[0].dangling, false);
});

test('docker volumes are unused only when the daemon says so', () => {
  const volumes = dockerApi.volumesFromApi({ Volumes: [{ Name: 'data', Driver: 'local', Scope: 'local' }, { Name: 'old', Driver: 'local', Scope: 'local' }] }, new Set(['old']));
  assert.deepEqual(
    volumes.map((volume) => [volume.name, volume.unused]),
    [
      ['data', false],
      ['old', true],
    ],
  );
  // Without the daemon's filter nothing is claimed to be removable.
  assert.equal(dockerApi.volumesFromApi({ Volumes: [{ Name: 'data' }] })[0].unused, false);
});

test('docker disk usage counts only what nothing references as reusable', () => {
  const usage = dockerApi.usageFromApi(
    {
      Images: [
        { Id: 'sha256:a', RepoTags: ['odoo:latest'], Size: 2000 },
        { Id: 'sha256:b', RepoTags: [], Size: 500 },
        { Id: 'sha256:c', RepoTags: [], Size: 300 },
      ],
      Containers: [
        { ImageID: 'sha256:a', State: 'running', SizeRw: 100 },
        { ImageID: 'sha256:c', State: 'exited', SizeRw: 400 },
      ],
      Volumes: [
        { Name: 'data', UsageData: { Size: 1000 } },
        { Name: 'old', UsageData: { Size: 200 } },
      ],
      BuildCache: [
        { Size: 700, InUse: false },
        { Size: 900, InUse: true },
      ],
    },
    new Set(['old']),
  );

  assert.deepEqual(
    usage.map((row) => [row.type, row.count, row.size, row.reclaimable]),
    [
      ['Images', 3, '2.8kB', '500B'],
      ['Containers', 2, '500B', '400B'],
      ['Local Volumes', 2, '1.2kB', '200B'],
      ['Build Cache', 2, '1.6kB', '700B'],
    ],
  );
});

test('docker http answers are read whole, chunked or not', () => {
  const plain = dockerApi.parseHttpResponse(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"Version":"29.9.3"}'));
  assert.equal(plain.status, 200);
  assert.equal(plain.body.toString(), '{"Version":"29.9.3"}');

  const chunked = dockerApi.parseHttpResponse(
    Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n'),
  );
  assert.equal(chunked.body.toString(), 'hello world');

  const refused = dockerApi.parseHttpResponse(Buffer.from('HTTP/1.1 404 Not Found\r\n\r\n{"message":"No such container"}'));
  assert.equal(refused.status, 404);
  assert.equal(dockerApi.parseHttpResponse(Buffer.from('nonsense')), null);
});

test('backup names carry what a restore needs to know', () => {
  const dump = backupParse.nameFor({ kind: 'database', container: 'shop_db', label: 'shop', stamp: '20261114-101500' });
  assert.equal(dump, 'database__shop_db__shop__20261114-101500.dump.gz');
  assert.deepEqual(backupParse.describeName(dump), {
    name: dump,
    kind: 'database',
    container: 'shop_db',
    label: 'shop',
    created: '2026-11-14 10:15',
  });

  const archive = backupParse.nameFor({ kind: 'folder', label: 'addons', stamp: '20261114-101500' });
  assert.equal(archive, 'folder__addons__20261114-101500.tar.gz');
  assert.deepEqual(backupParse.describeName(archive), {
    name: archive,
    kind: 'folder',
    container: null,
    label: 'addons',
    created: '2026-11-14 10:15',
  });

  // Anything that could name another folder, or reach a shell, is refused.
  assert.equal(backupParse.describeName('../etc/x.dump.gz'), null);
  assert.equal(backupParse.describeName('a/b.tar.gz'), null);
  assert.equal(backupParse.describeName('.hidden.dump.gz'), null);
  assert.equal(backupParse.describeName('notes.sql'), null);
  assert.equal(backupParse.describeName('my file.tar.gz'), null);
});

test('backup listings skip names the app did not write', () => {
  const text = [
    '1763123456.5|1048576|database__shop_db__shop__20261114-101500.dump.gz',
    '1763023456.5|2048|folder__addons__20261113-101500.tar.gz',
    '1763023456.5|9|notes.txt',
  ].join('\n');
  const entries = backupParse.parseListing(text);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].label, 'shop');
  assert.equal(entries[0].size, '1MB');
  assert.equal(entries[1].kind, 'folder');
  assert.deepEqual(backupParse.parseListing(''), []);
});

test('backup database lists and sizes are read', () => {
  assert.deepEqual(backupParse.parseDatabases('postgres|8.1 MB\nshop|23 MB\n'), [
    { name: 'postgres', size: '8.1 MB' },
    { name: 'shop', size: '23 MB' },
  ]);
  assert.equal(backupParse.parseWrittenSize('garbage\nSIZE=2048\n'), 2048);
  assert.equal(backupParse.parseWrittenSize('nothing'), null);
});

test('restore targets may not be system folders or escape', () => {
  assert.equal(backupParse.checkRestoreTarget('/home/unfadmin/restores/filestore'), null);
  assert.ok(backupParse.checkRestoreTarget('/etc'));
  assert.ok(backupParse.checkRestoreTarget('/'));
  assert.ok(backupParse.checkRestoreTarget('relative/path'));
  assert.ok(backupParse.checkRestoreTarget('/home/u/../../etc/shadow'));
  assert.ok(backupParse.checkRestoreTarget(''));
  assert.ok(backupParse.isDatabaseName('shop_restore'));
  assert.ok(!backupParse.isDatabaseName('Shop-Restore'));
});

test('docker inspect is reduced to the facts the dialog shows', () => {
  const detail = dockerApi.inspectFromApi(
    {
      Id: 'abcdef0123456789',
      Name: '/shop_web',
      Created: '2026-11-13T10:00:00Z',
      Image: 'sha256:1111111111112222',
      Config: {
        Image: 'odoo:17.0',
        Cmd: ['odoo', '--db_host=db'],
        Entrypoint: ['/entrypoint.sh'],
        Tty: false,
        Env: ['A=1', 'B=2'],
        Labels: { 'com.docker.compose.project': 'shop' },
      },
      HostConfig: { RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, NetworkMode: 'shop_default' },
      State: {
        Status: 'running',
        Running: true,
        ExitCode: 0,
        StartedAt: '2026-11-13T10:00:05Z',
        FinishedAt: '0001-01-01T00:00:00Z',
        RestartCount: 2,
        Pid: 3456,
        Health: { Status: 'healthy', FailingStreak: 0, Log: [] },
      },
      Mounts: [
        { Type: 'volume', Source: 'shop_data', Destination: '/var/lib/odoo', RW: true },
        { Type: 'bind', Source: '/srv/addons', Destination: '/mnt/addons', RW: false },
      ],
      NetworkSettings: {
        Ports: { '8069/tcp': [{ HostIp: '127.0.0.1', HostPort: '9000' }], '8072/tcp': null },
        Networks: { shop_default: { IPAddress: '172.18.0.2', Gateway: '172.18.0.1' } },
      },
    },
    Math.floor(Date.parse('2026-11-13T10:05:00Z') / 1000),
  );

  assert.equal(detail.name, 'shop_web');
  assert.equal(detail.command, '/entrypoint.sh odoo --db_host=db');
  assert.equal(detail.restartPolicy, 'unless-stopped');
  assert.equal(detail.envCount, 2);
  assert.equal(detail.composeProject, 'shop');
  assert.equal(detail.restarts, 2);
  assert.equal(detail.created, '5 minutes ago');
  assert.equal(detail.started, '5 minutes ago');
  // Never-finished containers carry Docker's zero time, which is not a date.
  assert.equal(detail.finished, null);
  assert.deepEqual(detail.mounts[1], { type: 'bind', source: '/srv/addons', destination: '/mnt/addons', readOnly: true });
  assert.deepEqual(detail.ports[0], { container: '8069/tcp', host: '127.0.0.1:9000' });
  assert.deepEqual(detail.ports[1], { container: '8072/tcp', host: null });
  assert.deepEqual(detail.networks[0], { name: 'shop_default', ip: '172.18.0.2', gateway: '172.18.0.1' });
  assert.equal(detail.health.status, 'healthy');
  assert.equal(detail.tty, false);
});

test('docker log frames are decoded with and without a tty', () => {
  const frame = (stream, text) => {
    const payload = Buffer.from(text);
    const head = Buffer.alloc(8);
    head[0] = stream;
    head.writeUInt32BE(payload.length, 4);
    return Buffer.concat([head, payload]);
  };
  const out = [];
  const decode = dockerApi.createFrameDecode(false, (text) => out.push(text));
  const data = Buffer.concat([frame(1, 'hello '), frame(2, 'world')]);
  // Frames split across reads must still come out whole.
  decode(data.slice(0, 11));
  decode(data.slice(11));
  assert.equal(out.join(''), 'hello world');

  const raw = [];
  dockerApi.createFrameDecode(true, (text) => raw.push(text))(Buffer.from('raw text'));
  assert.equal(raw.join(''), 'raw text');
});

test('docker chunked streams are decoded as the chunks arrive', () => {
  const out = [];
  const decode = dockerApi.createChunkedDecode((buffer) => out.push(buffer.toString()));
  decode(Buffer.from('5\r\nhello\r\n'));
  decode(Buffer.from('6\r\n world\r\n0\r\n\r\n'));
  assert.equal(out.join(''), 'hello world');
});

test('terminal sizes are clamped to something a server can honour', () => {
  assert.deepEqual(terminal.clampSize(120, 40), { cols: 120, rows: 40 });
  assert.deepEqual(terminal.clampSize(2, 1), { cols: 20, rows: 5 });
  assert.deepEqual(terminal.clampSize(9999, 9999), { cols: 500, rows: 300 });
  // A missing or nonsense size still produces a usable terminal.
  assert.deepEqual(terminal.clampSize(undefined, undefined), { cols: 100, rows: 30 });
  assert.deepEqual(terminal.clampSize('abc', null), { cols: 100, rows: 30 });
});

test('journal boots are read with their ranges', () => {
  const text = [
    '-1 0f3d2a1b4c5d6e7f8091a2b3c4d5e6f7 Fri 2026-11-13 09:40:00 UTC—Fri 2026-11-13 09:47:02 UTC',
    ' 0 aabbccddeeff00112233445566778899 Fri 2026-11-13 09:47:30 UTC—Fri 2026-11-13 10:02:11 UTC',
  ].join('\n');
  const parsed = systemParse.parseJournalBoots(text);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].index, '-1');
  assert.equal(parsed[0].label, 'Previous boot');
  assert.equal(parsed[0].from, 'Fri 2026-11-13 09:40:00 UTC');
  assert.equal(parsed[0].to, 'Fri 2026-11-13 09:47:02 UTC');
  assert.equal(parsed[1].label, 'This boot');
  // A build that prints only the index and the id is still readable.
  assert.equal(systemParse.parseJournalBoots('0 aabbccddeeff00112233445566778899')[0].from, null);
});

test('a folder measurement refuses to climb out of its path', () => {
  assert.equal(storage.safePath('/var/lib/docker/'), '/var/lib/docker');
  assert.equal(storage.safePath('/'), '/');
  assert.equal(storage.safePath('var/log'), null);
  assert.equal(storage.safePath('/var/../../etc'), null);
  assert.equal(storage.safePath('/var/$(id)'), null);
});

test('ssh failures become sentences, not stack traces', () => {
  assert.match(ssh.describeFailure({ stderr: 'dooext@10.0.0.5: Permission denied (publickey).' }), /refused the SSH key/);
  assert.match(ssh.describeFailure({ stderr: 'ssh: Could not resolve hostname nope.test' }), /Cannot resolve/);
  assert.match(ssh.describeFailure({ stderr: 'ssh: connect to host 10.0.0.5 port 22: Connection refused' }), /Cannot reach the server/);
  assert.match(ssh.describeFailure({ timedOut: true }), /timed out/);
  assert.equal(ssh.describeFailure({ stderr: 'docker: command not found' }), 'The server rejected a command: docker: command not found.');
});

test('the machine’s own addresses are read from ip, docker bridges left out', () => {
  const text = [
    '1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever',
    '2: ens18    inet 192.168.101.133/23 metric 100 brd 192.168.101.255 scope global dynamic ens18\\       valid_lft 75099sec preferred_lft 75099sec',
    '3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever',
    '4: br-c6877e4159f3    inet 172.18.0.1/16 brd 172.18.255.255 scope global br-c6877e4159f3\\       valid_lft forever preferred_lft forever',
    '5: eth1@if3    inet 10.0.0.9/24 scope global eth1',
  ].join('\n');

  const addresses = netplanParse.parseAddresses(text);
  assert.deepEqual(
    addresses.map((entry) => [entry.iface, entry.cidr, entry.dynamic]),
    [
      ['ens18', '192.168.101.133/23', true],
      ['eth1', '10.0.0.9/24', false],
    ],
  );
  assert.equal(addresses[1].address, '10.0.0.9');
  assert.equal(addresses[1].prefix, 24);
  assert.deepEqual(netplanParse.parseDefaultRoute('default via 192.168.101.254 dev ens18 proto dhcp src 192.168.101.133 metric 100'), {
    gateway: '192.168.101.254',
    iface: 'ens18',
  });
  assert.equal(netplanParse.parseDefaultRoute(''), null);
});

test('a netplan file is refused before it can reach the disk', () => {
  assert.deepEqual(netplanParse.validateConfig('network:\n  version: 2\n  ethernets:\n    ens18:\n      dhcp4: true'), { ok: true });
  assert.match(netplanParse.validateConfig('').error, /empty/i);
  assert.match(netplanParse.validateConfig('ethernets:\n  ens18: {}').error, /network:/);
  assert.match(netplanParse.validateConfig('network:\n  ethernets: {}').error, /version/);
  assert.match(netplanParse.validateConfig('network:\n\tversion: 2').error, /tabs/);
  assert.match(netplanParse.validateConfig(`network:\n  version: 2\n#${'x'.repeat(20000)}`).error, /too long/i);
});

test('SMART health is read the way smartctl says it, not guessed', () => {
  assert.deepEqual(storageParse.parseSmart('SMART overall-health self-assessment test result: PASSED'), {
    status: 'pass',
    detail: 'PASSED',
  });
  assert.deepEqual(storageParse.parseSmart('SMART Health Status: OK'), { status: 'pass', detail: 'OK' });
  assert.equal(storageParse.parseSmart('SMART overall-health self-assessment test result: FAILED!').status, 'fail');
  assert.equal(storageParse.parseSmart('/bin/sh: 1: smartctl: not found').status, 'unavailable');
  assert.equal(storageParse.parseSmart('Smartctl open device: /dev/sda failed: Permission denied').status, 'unavailable');
  assert.equal(storageParse.parseSmart('Device does not support SMART').status, 'unsupported');
  assert.equal(storageParse.parseSmart('').status, 'unknown');
  assert.match(storageParse.parseSmart('something else entirely').detail, /something else/);
});

test('interfaces and their traffic come from ip and /proc/net/dev', () => {
  const addr = [
    '1: lo    inet 127.0.0.1/8 scope host lo\       valid_lft forever preferred_lft forever',
    '2: ens18    inet 192.168.101.133/23 brd 192.168.101.255 scope global ens18\       valid_lft forever',
    '2: ens18    inet6 fe80::1c/64 scope link\       valid_lft forever',
  ].join('\n');
  const link = [
    '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT',
    '2: ens18: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc fq_codel state UP mode DEFAULT',
  ].join('\n');
  const interfaces = systemParse.parseInterfaces(addr, link);
  assert.deepEqual(
    interfaces.map((item) => [item.name, item.state, item.addresses.length]),
    [
      ['ens18', 'up', 2],
      ['lo', 'up', 1],
    ],
  );
  assert.equal(interfaces[0].addresses[0], 'inet 192.168.101.133/23');

  const before = systemParse.parseNetDev(
    ['Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0',
      ' ens18: 2000 5 0 0 0 0 0 0 4000 6 0 0 0 0 0 0'].join('\n'),
  );
  const after = systemParse.parseNetDev(
    ['    lo: 300 2 0 0 0 0 0 0 400 2 0 0 0 0 0 0',
      ' ens18: 6000 9 0 0 0 0 0 0 12000 9 0 0 0 0 0 0'].join('\n'),
  );
  assert.deepEqual(before.ens18, { rxBytes: 2000, txBytes: 4000 });
  assert.deepEqual(systemParse.netRates(before, after, 0.5), {
    lo: { rxRate: 400, txRate: 600 },
    ens18: { rxRate: 8000, txRate: 16000 },
  });
  // A counter that reset is not a negative rate.
  assert.deepEqual(systemParse.netRates(after, before, 1).ens18, { rxRate: 0, txRate: 0 });
});

test('container stats do the same arithmetic as docker stats', () => {
  const sample = {
    cpu_stats: {
      cpu_usage: { total_usage: 300000000 },
      system_cpu_usage: 10000000000,
      online_cpus: 2,
    },
    precpu_stats: { cpu_usage: { total_usage: 100000000 }, system_cpu_usage: 9000000000 },
    memory_stats: { usage: 300 * 1024 * 1024, limit: 1024 * 1024 * 1024, stats: { inactive_file: 50 * 1024 * 1024 } },
    networks: { eth0: { rx_bytes: 1500, tx_bytes: 2500 }, eth1: { rx_bytes: 500, tx_bytes: 0 } },
    blkio_stats: { io_service_bytes_recursive: [{ op: 'Read', value: 4096 }, { op: 'Write', value: 8192 }] },
    pids_stats: { current: 7 },
  };
  const stats = dockerApi.statsFromApi(sample);
  assert.equal(stats.cpuPercent, 40); // 200ms of 1000ms across 2 cores
  assert.equal(stats.memoryUsed, 250 * 1024 * 1024); // page cache subtracted
  assert.equal(stats.memoryPercent, 24.4);
  assert.equal(stats.networkRx, 2000);
  assert.equal(stats.networkTx, 2500);
  assert.equal(stats.blockRead, 4096);
  assert.equal(stats.blockWrite, 8192);
  assert.equal(stats.pids, 7);
  // A first sample has no previous counters: 0%, not NaN.
  assert.equal(dockerApi.statsFromApi({ cpu_stats: { cpu_usage: { total_usage: 5 } } }).cpuPercent, 0);
});

test('the shared ssh session only claims servers it can actually reach that way', () => {
  const key = ssh.session.keyOf({ id: 'srv_1', host: '10.0.0.5', user: 'u', port: 22, identityFile: __filename });
  assert.equal(key, ssh.session.keyOf({ id: 'srv_1', host: '10.0.0.5', user: 'u', port: 22, identityFile: __filename }));
  assert.notEqual(key, ssh.session.keyOf({ id: 'srv_1', host: '10.0.0.6', user: 'u', port: 22, identityFile: __filename }));
  // No key file means ssh.exe (password or agent auth) stays in charge.
  assert.equal(ssh.session.keyOf({ id: 'srv_2', host: '10.0.0.5', user: 'u' }), null);
  assert.equal(ssh.session.keyOf({ id: 'srv_3', host: '10.0.0.5', user: 'u', identityFile: 'C:/no/such/key' }), null);
});

test('a shareable link can be built from a container’s published ports', () => {
  const containers = dockerApi.containersFromApi([
    {
      Id: 'abcdef1234567890',
      Image: 'odoo:17.0',
      Names: ['/testodoo6'],
      Status: 'Up 3 days',
      Ports: [
        { IP: '127.0.0.1', PrivatePort: 8069, PublicPort: 9000, Type: 'tcp' },
        { PrivatePort: 8071, Type: 'tcp' },
      ],
    },
  ]);
  // Only the published side is linkable, and it says which interface answers.
  assert.deepEqual(containers[0].published, [{ hostIp: '127.0.0.1', hostPort: 9000, containerPort: 8069, type: 'tcp' }]);
  assert.equal(containers[0].ports, '127.0.0.1:9000->8069/tcp, 8071/tcp');
  assert.deepEqual(dockerApi.publishedFromApi(undefined), []);
  assert.deepEqual(dockerApi.publishedFromApi([{ PrivatePort: 80, Type: 'tcp' }]), []);
});

/* ---------------- interface configuration ---------------- */

test('a DHCP interface writes only what this app owns', () => {
  const built = networkConfigLib.buildInterfaceConfig({ iface: 'ens18', mac: 'AA:BB:CC:DD:EE:FF', ipv4: 'dhcp', ipv6: 'off' });
  assert.equal(built.ok, true);
  assert.equal(built.file, '/etc/netplan/90-dooext-ens18.yaml');
  assert.match(built.content, /^ {4}ens18:$/m);
  assert.match(built.content, /macaddress: "aa:bb:cc:dd:ee:ff"/);
  assert.match(built.content, /dhcp4: true/);
  assert.match(built.content, /dhcp6: false/);
  assert.doesNotMatch(built.content, /addresses:/);
  assert.doesNotMatch(built.content, /routes:/);
});

test('manual addressing writes both families, the default routes and DNS', () => {
  const built = networkConfigLib.buildInterfaceConfig({
    iface: 'ens18',
    mac: 'aa:bb:cc:dd:ee:ff',
    ipv4: 'static',
    address4: '192.168.101.50',
    prefix4: '23',
    gateway4: '192.168.101.254',
    ipv6: 'static',
    address6: 'fd00::50',
    prefix6: '64',
    gateway6: 'fd00::1',
    dns: ['1.1.1.1', '8.8.8.8'],
    search: ['lan'],
    mtu: '1500',
  });
  assert.equal(built.ok, true);
  assert.match(built.content, /dhcp4: false/);
  assert.match(built.content, /- "192\.168\.101\.50\/23"/);
  assert.match(built.content, /- "fd00::50\/64"/);
  assert.match(built.content, /- to: default\n {10}via: "192\.168\.101\.254"/);
  assert.match(built.content, /- to: default\n {10}via: "fd00::1"/);
  assert.match(built.content, /nameservers:\n {8}addresses:\n {10}- "1\.1\.1\.1"\n {10}- "8\.8\.8\.8"\n {8}search:\n {10}- "lan"/);
  assert.match(built.content, /mtu: 1500/);
});

test('a rename matches the MAC and appoints the new name', () => {
  const built = networkConfigLib.buildInterfaceConfig({ iface: 'ens18', mac: 'aa:bb:cc:dd:ee:ff', renameTo: 'uplink', ipv4: 'dhcp' });
  assert.equal(built.ok, true);
  assert.match(built.content, /set-name: "uplink"/);
  assert.match(built.content, /macaddress: "aa:bb:cc:dd:ee:ff"/);
  assert.equal(built.file, '/etc/netplan/90-dooext-ens18.yaml');
  assert.match(built.notes.join(' '), /ens18 becomes uplink/);
});

test('the builder refuses what netplan could not apply', () => {
  const cases = [
    [{ iface: 'ens18', ipv4: 'static', address4: '999.1.1.1', prefix4: '24' }, /not an IPv4 address/],
    [{ iface: 'ens18', ipv4: 'static', address4: '10.0.0.5', prefix4: '33' }, /1 to 32/],
    [{ iface: 'ens18', ipv4: 'static', address4: '10.0.0.5', prefix4: '24', gateway4: 'fd00::1' }, /not an IPv4 gateway/],
    [{ iface: 'ens18', ipv6: 'static', address6: 'fd00::zz', prefix6: '64' }, /not an IPv6 address/],
    [{ iface: 'ens18', ipv6: 'off', gateway6: 'fd00::1' }, /IPv6 turned on/],
    [{ iface: 'ens18', dns: ['not-an-ip'] }, /not a DNS server/],
    [{ iface: 'ens18', search: ['bad domain'] }, /not a search domain/],
    [{ iface: 'ens18', mtu: '20' }, /68 to 9000/],
    [{ iface: 'ens18', renameTo: 'a-name-far-too-long' }, /1–15/],
    [{ iface: '../etc/passwd', ipv4: 'dhcp' }, /not a network interface name/],
  ];
  cases.forEach(([form, pattern]) => {
    const built = networkConfigLib.buildInterfaceConfig(form);
    assert.equal(built.ok, false, JSON.stringify(form));
    assert.match(built.error, pattern);
  });
  assert.equal(networkConfigLib.buildInterfaceConfig({ iface: 'ens18', renameTo: 'ens18' }).ok, false);
});

test('netplan files layer the way netplan layers them', () => {
  const merged = netplanParse.mergeNetplan([
    {
      path: '/etc/netplan/50-cloud-init.yaml',
      data: { network: { version: 2, ethernets: { ens18: { dhcp4: true, mtu: 1500, nameservers: { addresses: ['192.168.10.31'] } } } } },
    },
    {
      path: '/etc/netplan/90-dooext-ens18.yaml',
      data: { network: { version: 2, ethernets: { ens18: { dhcp4: false, addresses: ['192.168.101.50/23'], nameservers: { search: ['lan'] } } } } },
    },
  ]);
  const entry = merged.ethernets.ens18;
  assert.equal(entry.dhcp4, false);
  assert.equal(entry.mtu, 1500);
  assert.deepEqual(entry.addresses, ['192.168.101.50/23']);
  assert.deepEqual(entry.nameservers, { addresses: ['192.168.10.31'], search: ['lan'] });
  assert.equal(entry.source, '/etc/netplan/90-dooext-ens18.yaml');
  assert.deepEqual(netplanParse.mergeNetplan([{ path: '/etc/netplan/x.yaml', error: 'Permission denied' }]).errors, [
    '/etc/netplan/x.yaml: Permission denied',
  ]);
});

test('the default route names the card a connection leaves through', () => {
  assert.equal(
    networkConfigLib.defaultRouteInterface('default via 192.168.101.254 dev ens18 proto dhcp src 192.168.101.133 metric 100\n'),
    'ens18',
  );
  assert.equal(networkConfigLib.defaultRouteInterface(''), null);
});

test('the form opens on what netplan already says', () => {
  const form = networkConfigLib.formFromConfig(
    'ens18',
    { ethernets: { ens18: { dhcp4: true, 'set-name': 'uplink', nameservers: { addresses: ['1.1.1.1'], search: ['lan'] } } } },
    { mac: 'AA:BB:CC:DD:EE:FF' },
  );
  assert.equal(form.ipv4, 'dhcp');
  assert.equal(form.ipv6, 'off');
  assert.equal(form.renameTo, 'uplink');
  assert.equal(form.mac, 'aa:bb:cc:dd:ee:ff');
  assert.deepEqual(form.dns, ['1.1.1.1']);
  assert.deepEqual(form.search, ['lan']);
  assert.equal(form.mtu, '');
});

test('the DNS each card is using is read from resolvectl', () => {
  const dns = systemParse.parseResolveDns(
    ['Global: 9.9.9.9', 'Link 2 (ens18): 192.168.10.31 192.168.10.41', 'Link 3 (docker0):', 'Link 4 (eth1): fe80::1%eth1 1.1.1.1#lan'].join('\n'),
  );
  assert.deepEqual(dns.ens18, ['192.168.10.31', '192.168.10.41']);
  assert.deepEqual(dns.docker0, []);
  assert.deepEqual(dns.eth1, ['fe80::1', '1.1.1.1']);
  assert.equal(dns.Global, undefined);
});
