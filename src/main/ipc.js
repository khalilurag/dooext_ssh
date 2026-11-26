'use strict';

const { ipcMain, shell, clipboard, dialog, app, BrowserWindow } = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { openExternal } = require('./open-external');
const settings = require('./settings');
const projects = require('./projects');
const docker = require('./docker');
const files = require('./files');
const hosts = require('./hosts');
const keyInstall = require('./key-install');
const odooHttp = require('./odoo-http');
const provision = require('./provision');
const servers = require('./servers');
const ssh = require('./ssh');
const system = require('./system');
const accounts = require('./accounts');
const storage = require('./storage');
const serverFiles = require('./server-files');
const terminal = require('./terminal');
const dockerApi = require('./docker-api');
const share = require('./share');
const backups = require('./backups');
const netplan = require('./netplan');
const networkConfig = require('./network-config');
const tunnel = require('./tunnel');
const ipcGuard = require('./lib/ipc-guard');
const log = require('./log');
const { COUNTRIES } = require('./lib/countries');

const logger = log.createLogger({
  fileGetter: () => path.join(app.getPath('userData'), 'logs', 'dooext.log'),
  mirror: !app.isPackaged,
});

/**
 * Every channel returns a plain serialisable object: {ok, ...} or {ok:false,
 * error}. The renderer never sees raw exceptions.
 */

function fail(error) {
  return { ok: false, error: String((error && error.message) || error) };
}

async function guard(fn) {
  try {
    return await fn();
  } catch (error) {
    return fail(error);
  }
}

/**
 * Where this project's Odoo answers *from this PC*: its own host port when it
 * runs locally, the tunnel's local port when it runs on a server.
 *
 * `openTunnel` is only true for actions the user asked for. Polling must not
 * spawn ssh processes, so the read-only path just reports the tunnel's state.
 */
async function siteInfo(project, { openTunnel = false } = {}) {
  let port = project.httpPort;
  let tunnelState = null;

  if (project.kind === 'remote') {
    if (openTunnel) {
      const opened = await tunnel.open(project);
      tunnelState = opened.ok
        ? { up: true, localPort: opened.localPort, remotePort: opened.remotePort }
        : { up: false, localPort: null, remotePort: null, error: opened.error };
      port = opened.ok ? opened.localPort : null;
    } else {
      const current = tunnel.status(project.name);
      tunnelState = { up: current.up, localPort: current.localPort, remotePort: current.remotePort, error: current.error };
      port = current.up ? current.localPort : null;
    }
  }

  const up = port ? await odooHttp.serverUp(port) : false;
  const databases = up
    ? await odooHttp.listDatabases(port)
    : { ok: false, databases: [], error: 'Odoo is not answering yet' };
  return { up, port, databases: databases.databases || [], hostsEntry: !!project.hostsEntry, tunnel: tunnelState };
}

/** The URL a browser on this PC should open for this project. */
function siteBase(project, port) {
  if (project.kind === 'remote' || !project.hostsEntry) return `http://localhost:${port}`;
  return `http://${project.domain}:${port}`;
}

async function waitForSite(project) {
  if (project.kind === 'remote') {
    const opened = await tunnel.open(project);
    if (!opened.ok) return false;
    return odooHttp.waitForServer(opened.localPort, { attempts: 20, delayMs: 1500 });
  }
  return odooHttp.waitForServer(project.httpPort, { attempts: 20, delayMs: 1500 });
}

/**
 * Every channel goes through one door. A message from anything other than this
 * app's own page is refused, its arguments are reduced to bounded plain JSON,
 * and an unexpected throw still comes back as {ok:false} instead of escaping.
 */
function handle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!ipcGuard.isTrustedSender(event)) {
      logger.warn('refused an IPC message from an untrusted page', { channel });
      return { ok: false, error: 'This request did not come from the dooext window.' };
    }
    let checked;
    try {
      checked = ipcGuard.checkArguments(channel, args);
    } catch (error) {
      logger.warn('refused an invalid IPC message', { channel, error });
      return fail(error);
    }
    try {
      return await handler(event, ...checked);
    } catch (error) {
      logger.error(`unhandled error in ${channel}`, error);
      return fail(error);
    }
  });
}

function register(mainWindow) {
  const send = (channel, payload) => {
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };

  // What is running on the server, as it happens: the job strip reads this.
  ssh.onJob((job) => send('server:job', job));

  handle('server:ping', (_event, id) =>
    guard(async () => {
      const server = serverById(id);
      if (!server) return { ok: false, error: 'That server is not configured any more.' };
      const started = Date.now();
      const result = await ssh.run(server, 'true', { timeoutMs: 8000, quiet: true });
      if (result.code !== 0) return { ok: false, error: ssh.describeFailure(result) };
      return { ok: true, ms: Date.now() - started };
    }),
  );

  handle('app:info', () =>
    guard(async () => {
      const dockerInfo = await docker.info();
      return {
        ok: true,
        app: { name: 'dooext', version: app.getVersion() },
        settings: settings.all(),
        servers: servers.list(),
        docker: dockerInfo,
        versions: { odoo: projects.ODOO_IMAGES, db: projects.DB_IMAGES, countries: COUNTRIES },
      };
    }),
  );

  handle('app:openRoot', () =>
    guard(async () => {
      const root = settings.resolvedRoot();
      const error = await shell.openPath(root);
      return error ? { ok: false, error } : { ok: true, path: root };
    }),
  );

  handle('app:setAppsRoot', (_event, dir) =>
    guard(async () => {
      // null resets to auto-detection; undefined (no argument) opens the picker.
      if (dir === null) return { ok: true, settings: settings.setAppsRoot(null) && settings.all() };
      const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'], defaultPath: dir || settings.resolvedRoot() });
      if (result.canceled || !result.filePaths.length) return { ok: true, canceled: true, settings: settings.all() };
      return { ok: true, settings: settings.setAppsRoot(result.filePaths[0]), projects: projects.list() };
    }),
  );

  /* ---------------- servers ---------------- */

  handle('servers:list', () => guard(async () => ({ ok: true, servers: servers.list() })));

  handle('servers:save', (_event, payload) =>
    guard(async () => {
      const server = servers.save(payload || {});
      return { ok: true, server, servers: servers.list() };
    }),
  );

  handle('servers:remove', (_event, id) =>
    guard(async () => {
      const using = projects
        .list()
        .filter((project) => project.kind === 'remote' && project.remote && project.remote.serverId === id)
        .map((project) => project.name);
      if (using.length) {
        return { ok: false, error: `${using.join(', ')} still runs on this server. Delete ${using.length > 1 ? 'those applications' : 'that application'} first.` };
      }
      servers.remove(id);
      tunnel.closeAll();
      return { ok: true, servers: servers.list() };
    }),
  );

  handle('servers:test', (_event, payload) => guard(async () => servers.test(payload)));

  // The sudo password is encrypted in the app's settings and never returned:
  // the renderer only learns whether one is saved.
  handle('servers:setSudoPassword', (_event, payload) =>
    guard(async () => {
      const { id, password } = payload || {};
      const result = servers.setSudoPassword(id, password);
      if (!result.ok) return result;
      return { ...result, servers: servers.list() };
    }),
  );

  // A password is used once: it installs this app's public key, then the server
  // is saved with the key and the password is gone.
  handle('servers:installKey', (_event, payload) =>
    guard(async () => {
      const { password, ...rest } = payload || {};
      const keyDir = path.join(app.getPath('userData'), 'keys');
      const result = await keyInstall.install(rest, password, { keyDir });
      if (!result.ok) return result;
      const server = servers.save({ ...rest, identityFile: result.identityFile });
      return { ...result, server, servers: servers.list() };
    }),
  );

  handle('servers:browseKey', () =>
    guard(async () => {
      const chosen = await dialog.showOpenDialog(mainWindow, {
        title: 'Choose the private key',
        defaultPath: path.join(os.homedir(), '.ssh'),
        properties: ['openFile', 'showHiddenFiles'],
      });
      if (chosen.canceled || !chosen.filePaths.length) return { ok: true, canceled: true };
      return { ok: true, path: chosen.filePaths[0] };
    }),
  );

  /* ---------------- server management ---------------- */

  const serverById = (id) => {
    const server = servers.get(id);
    if (!server) throw new Error('That server is not configured any more.');
    return server;
  };
  // Long apt/docker jobs report into the same progress line the UI already
  // paints ("Installing Docker Engine…", "apt-get upgrade…").
  const serverProgress = (payload) => send('projects:progress', { stage: 'server', message: payload.message });

  handle('server:overview', (_event, id) => guard(async () => system.overview(serverById(id))));
  handle('server:systemFacts', (_event, id) => guard(async () => system.systemFacts(serverById(id))));
  handle('server:setHostname', (_event, payload) =>
    guard(async () => system.setHostname(serverById(payload && payload.id), payload && payload.hostname)),
  );
  handle('server:setTimezone', (_event, payload) =>
    guard(async () => system.setTimezone(serverById(payload && payload.id), payload && payload.timezone)),
  );
  handle('server:power', (_event, payload) =>
    guard(async () => system.power(serverById(payload && payload.id), payload && payload.action)),
  );
  handle('server:processes', (_event, id) => guard(async () => system.processes(serverById(id))));

  // Accounts, groups and sudo. Every action validates its own input and the
  // admin-protection rules live in accounts.js, not only in this UI.
  handle('server:accounts', (_event, id) => guard(async () => accounts.accounts(serverById(id))));
  handle('server:createUser', (_event, payload) => guard(async () => accounts.createUser(serverById(payload.id), payload.user || {})));
  handle('server:updateUser', (_event, payload) => guard(async () => accounts.updateUser(serverById(payload.id), payload.user || {})));
  handle('server:deleteUser', (_event, payload) => guard(async () => accounts.deleteUser(serverById(payload.id), payload.user || {})));
  handle('server:lockUser', (_event, payload) =>
    guard(async () => accounts.setLocked(serverById(payload.id), payload.name, !!payload.locked)),
  );
  handle('server:userPassword', (_event, payload) =>
    guard(async () => accounts.setPassword(serverById(payload.id), payload.name, payload.password)),
  );
  handle('server:userExpiry', (_event, payload) =>
    guard(async () => accounts.setExpiry(serverById(payload.id), payload.name, payload.days)),
  );
  handle('server:userKeys', (_event, payload) => guard(async () => accounts.sshKeys(serverById(payload.id), payload.name)));
  handle('server:addKey', (_event, payload) =>
    guard(async () => accounts.addSshKey(serverById(payload.id), payload.name, payload.key)),
  );
  handle('server:removeKey', (_event, payload) =>
    guard(async () => accounts.removeSshKey(serverById(payload.id), payload.name, payload.key)),
  );
  handle('server:createGroup', (_event, payload) => guard(async () => accounts.createGroup(serverById(payload.id), payload)));
  handle('server:renameGroup', (_event, payload) => guard(async () => accounts.renameGroup(serverById(payload.id), payload)));
  handle('server:deleteGroup', (_event, payload) => guard(async () => accounts.deleteGroup(serverById(payload.id), payload)));
  handle('server:groupMember', (_event, payload) =>
    guard(async () =>
      payload.action === 'remove'
        ? accounts.removeMember(serverById(payload.id), payload)
        : accounts.addMember(serverById(payload.id), payload),
    ),
  );
  handle('server:grantSudo', (_event, payload) => guard(async () => accounts.grantSudo(serverById(payload.id), payload.name)));
  handle('server:revokeSudo', (_event, payload) => guard(async () => accounts.revokeSudo(serverById(payload.id), payload.name)));
  handle('server:validateSudoers', (_event, id) => guard(async () => accounts.validateSudoers(serverById(id))));
  handle('server:signalProcess', (_event, payload) =>
    guard(async () => system.signalProcess(serverById(payload && payload.id), payload && payload.pid, payload && payload.signal)),
  );
  handle('server:services', (_event, id) => guard(async () => system.services(serverById(id))));

  handle('server:serviceAction', (_event, payload) =>
    guard(async () => {
      const { id, unit, action } = payload || {};
      return system.serviceAction(serverById(id), unit, action);
    }),
  );

  handle('server:serviceLogs', (_event, payload) =>
    guard(async () => {
      const { id, unit, lines } = payload || {};
      return system.serviceLogs(serverById(id), unit, lines);
    }),
  );

  handle('server:logs', (_event, payload) =>
    guard(async () => system.journal(serverById(payload && payload.id), payload || {})),
  );

  handle('server:files', (_event, payload) =>
    guard(async () => serverFiles.list(serverById(payload && payload.id), payload && payload.path)),
  );
  handle('server:filesMkdir', (_event, payload) =>
    guard(async () => serverFiles.mkdir(serverById(payload && payload.id), payload && payload.dir, payload && payload.name)),
  );
  handle('server:filesRename', (_event, payload) =>
    guard(async () => serverFiles.rename(serverById(payload && payload.id), payload && payload.path, payload && payload.name)),
  );
  handle('server:filesDelete', (_event, payload) =>
    guard(async () => serverFiles.remove(serverById(payload && payload.id), payload && payload.paths)),
  );
  handle('server:filesCopy', (_event, payload) =>
    guard(async () => serverFiles.copy(serverById(payload && payload.id), payload && payload.paths, payload && payload.target)),
  );
  handle('server:filesMove', (_event, payload) =>
    guard(async () => serverFiles.move(serverById(payload && payload.id), payload && payload.paths, payload && payload.target)),
  );
  handle('server:filesStat', (_event, payload) =>
    guard(async () => serverFiles.stat(serverById(payload && payload.id), payload && payload.path)),
  );
  handle('server:filesChmod', (_event, payload) =>
    guard(async () => serverFiles.chmod(serverById(payload && payload.id), payload && payload.path, payload && payload.mode)),
  );
  handle('server:filesChown', (_event, payload) =>
    guard(async () => serverFiles.chown(serverById(payload && payload.id), payload && payload.path, payload && payload.owner, payload && payload.group)),
  );
  handle('server:filesUpload', (event, payload) =>
    guard(async () => {
      const server = serverById(payload && payload.id);
      const window = BrowserWindow.fromWebContents(event.sender);
      const chosen = await dialog.showOpenDialog(window, {
        title: `Upload to ${server.label || server.host}`,
        defaultPath: os.homedir(),
        buttonLabel: 'Upload',
        properties: ['openFile', 'openDirectory', 'multiSelections'],
      });
      if (chosen.canceled || !chosen.filePaths.length) return { ok: true, canceled: true };
      // Every step of the upload goes back to the window that asked for it, so
      // the transfer panel can show what is queued, what is moving and what is
      // done. The channel is per-window, so a second window never sees it.
      const sender = event.sender;
      const send = (step) => {
        if (sender.isDestroyed()) return;
        sender.send('server:filesUploadProgress', step);
      };
      send({
        phase: 'chosen',
        dir: payload && payload.dir,
        total: chosen.filePaths.length,
        names: chosen.filePaths.map((file) => path.basename(file)),
      });
      return serverFiles.upload(server, payload && payload.dir, chosen.filePaths, { onProgress: send });
    }),
  );
  handle('server:filesDownload', (event, payload) =>
    guard(async () => {
      const server = serverById(payload && payload.id);
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!payload || !payload.path) return { ok: false, error: 'No path.' };
      const chosen = await dialog.showSaveDialog(window, { title: 'Download file', defaultPath: String(path.basename(payload.path || '')) });
      if (chosen.canceled || !chosen.filePath) return { ok: true, canceled: true };
      return serverFiles.downloadFile(server, payload.path, chosen.filePath);
    }),
  );
  handle('server:filesCompress', (_event, payload) =>
    guard(async () => serverFiles.compress(serverById(payload && payload.id), payload && payload.paths, payload && payload.archivePath)),
  );
  handle('server:filesExtract', (_event, payload) =>
    guard(async () => serverFiles.extract(serverById(payload && payload.id), payload && payload.archivePath, payload && payload.targetDir)),
  );

  // The terminal streams the other way: output arrives as webContents events,
  // keyed by session id, so a second tab cannot read the first one's shell.
  handle('server:terminalOpen', (_event, payload) =>
    guard(async () =>
      terminal.open(
        payload && payload.id,
        { cols: payload && payload.cols, rows: payload && payload.rows },
        {
          onData: (sessionId, data) => send('server:terminalData', { sessionId, data }),
          onClose: (sessionId) => send('server:terminalClose', { sessionId }),
        },
      ),
    ),
  );
  handle('server:terminalInput', (_event, payload) =>
    guard(async () => terminal.write(payload && payload.sessionId, payload && payload.data)),
  );
  handle('server:terminalResize', (_event, payload) =>
    guard(async () => terminal.resize(payload && payload.sessionId, payload && payload.cols, payload && payload.rows)),
  );
  handle('server:terminalClose', (_event, payload) =>
    guard(async () => terminal.close(payload && payload.sessionId)),
  );

  // The Docker tab talks to the Engine API through a forwarded docker.sock
  // rather than running the docker CLI, so its answers are JSON, not terminal text.
  handle('server:containers', (_event, id) => guard(async () => dockerApi.containers(serverById(id))));

  handle('server:dockerStore', (_event, id) => guard(async () => dockerApi.store(serverById(id))));

  handle('server:dockerRemove', (_event, payload) =>
    guard(async () => {
      const { id, kind, ref } = payload || {};
      return dockerApi.removeFromStore(serverById(id), kind, ref);
    }),
  );

  handle('server:dockerPrune', (_event, payload) =>
    guard(async () => {
      const { id, target } = payload || {};
      return dockerApi.prune(serverById(id), target);
    }),
  );

  handle('server:containerAction', (_event, payload) =>
    guard(async () => {
      const { id, container, action } = payload || {};
      return dockerApi.containerAction(serverById(id), container, action);
    }),
  );

  handle('server:containerInspect', (_event, payload) =>
    guard(async () => {
      const { id, container } = payload || {};
      return dockerApi.inspect(serverById(id), container);
    }),
  );

  handle('server:containerLogsOpen', (_event, payload) =>
    guard(async () => {
      const { id, container, tail } = payload || {};
      return dockerApi.openLogs(serverById(id), container, { tail }, {
        onData: (sessionId, data) => send('server:containerLogsData', { sessionId, data }),
        onEnd: (sessionId) => send('server:containerLogsEnd', { sessionId }),
      });
    }),
  );

  handle('server:containerLogsClose', (_event, payload) =>
    guard(async () => dockerApi.closeLogs(payload && payload.sessionId)),
  );

  handle('server:share', (_event, payload) =>
    guard(async () => {
      const { id, container } = payload || {};
      return share.info(serverById(id), container);
    }),
  );

  handle('server:sharePublish', (_event, payload) =>
    guard(async () => {
      const { id, container } = payload || {};
      return share.publish(serverById(id), container);
    }),
  );

  handle('server:shareUnpublish', (_event, payload) =>
    guard(async () => {
      const { id, container } = payload || {};
      return share.unshare(serverById(id), container);
    }),
  );

  handle('server:containerExec', (_event, payload) =>
    guard(async () => {
      const { id, container, command, timeoutMs } = payload || {};
      return dockerApi.execIn(serverById(id), container, command, { timeoutMs });
    }),
  );

  handle('server:containerStats', (_event, payload) =>
    guard(async () => {
      const { id, container } = payload || {};
      return dockerApi.stats(serverById(id), container);
    }),
  );

  handle('server:dockerInstall', (_event, id) =>
    guard(async () => system.installDocker(serverById(id), { onProgress: serverProgress })),
  );

  // Backups: the dump itself is produced on the server; only a download moves
  // bytes to this machine.
  handle('server:backupSources', (_event, id) => guard(async () => backups.sources(serverById(id))));

  handle('server:backupList', (_event, id) =>
    guard(async () => {
      const server = serverById(id);
      const [listing, location, scheduled] = await Promise.all([
        backups.list(server),
        backups.location(server),
        backups.schedule(server),
      ]);
      return { ...listing, location, schedule: scheduled.ok ? scheduled.schedule : null };
    }),
  );

  handle('server:backupScheduleSet', (_event, payload) =>
    guard(async () => {
      const { id, ...request } = payload || {};
      return backups.setSchedule(serverById(id), request);
    }),
  );

  handle('server:backupScheduleClear', (_event, id) => guard(async () => backups.clearSchedule(serverById(id))));

  handle('server:backupCreate', (_event, payload) =>
    guard(async () => {
      const { id, ...request } = payload || {};
      return backups.create(serverById(id), request);
    }),
  );

  handle('server:backupRestore', (_event, payload) =>
    guard(async () => {
      const { id, ...request } = payload || {};
      return backups.restore(serverById(id), request);
    }),
  );

  handle('server:backupDelete', (_event, payload) =>
    guard(async () => {
      const { id, name } = payload || {};
      return backups.remove(serverById(id), name);
    }),
  );

  handle('server:backupDownload', async (event, payload) => {
    const { id, name } = payload || {};
    try {
      const server = serverById(id);
      const window = BrowserWindow.fromWebContents(event.sender);
      const chosen = await dialog.showSaveDialog(window, { title: 'Save backup', defaultPath: String(name || 'backup') });
      if (chosen.canceled || !chosen.filePath) return { ok: false, canceled: true };
      return await backups.download(server, name, chosen.filePath);
    } catch (error) {
      return fail(error);
    }
  });

  handle('server:network', (_event, id) => guard(async () => system.network(serverById(id))));

  handle('server:storage', (_event, id) => guard(async () => storage.storage(serverById(id))));

  handle('server:storageUsage', (_event, payload) =>
    guard(async () => {
      const { id, path } = payload || {};
      return storage.directoryUsage(serverById(id), path);
    }),
  );

  handle('server:firewallRule', (_event, payload) =>
    guard(async () => {
      const { id, port, action } = payload || {};
      return system.firewallRule(serverById(id), port, action);
    }),
  );

  handle('server:firewallToggle', (_event, payload) =>
    guard(async () => {
      const { id, enabled } = payload || {};
      return system.firewallToggle(serverById(id), enabled);
    }),
  );

  handle('server:netplanCheck', (_event, payload) =>
    guard(async () => {
      const { id, file, content } = payload || {};
      return netplan.check(serverById(id), { file, content });
    }),
  );

  handle('server:netplanApply', (_event, payload) =>
    guard(async () => {
      const { id, file, content } = payload || {};
      return netplan.apply(serverById(id), { file, content });
    }),
  );

  handle('server:netplanKeep', (_event, id) => guard(async () => netplan.keep(serverById(id))));

  handle('server:netplanRevert', (_event, payload) =>
    guard(async () => {
      const { id, file } = payload || {};
      return netplan.revert(serverById(id), { file });
    }),
  );

  // One interface at a time: the file this writes is the interface's own, and
  // the apply arms the same revert timer as the netplan editor.
  handle('server:networkApply', (_event, payload) =>
    guard(async () => {
      const { id, iface, form } = payload || {};
      return networkConfig.apply(serverById(id), { iface, form });
    }),
  );

  handle('server:networkLink', (_event, payload) =>
    guard(async () => {
      const { id, iface, up } = payload || {};
      return networkConfig.setLink(serverById(id), { iface, up });
    }),
  );

  handle('server:packages', (_event, id) => guard(async () => system.packages(serverById(id))));

  handle('server:installPackage', (_event, payload) =>
    guard(async () => {
      const { id, name } = payload || {};
      return system.installPackage(serverById(id), name, { onProgress: serverProgress });
    }),
  );

  handle('server:updateAll', (_event, id) =>
    guard(async () => system.updateAll(serverById(id), { onProgress: serverProgress })),
  );

  handle('server:run', (_event, payload) =>
    guard(async () => {
      const { id, command, sudo } = payload || {};
      return system.run(serverById(id), command, { sudo: !!sudo });
    }),
  );

  /* ---------------- projects ---------------- */

  handle('projects:list', () => guard(async () => ({ ok: true, projects: projects.list(), settings: settings.all() })));

  handle('projects:create', (_event, payload) =>
    guard(async () => {
      // A brand-new stack is an empty PostgreSQL server: Odoo would answer with
      // its "create your first database" form. createAndStart() starts it and
      // creates the database, so "Open Site" reaches a login page instead.
      const result = await provision.createAndStart(payload || {}, {
        onProgress: (progress) => send('projects:progress', progress),
      });
      return { ok: true, ...result, projects: projects.list() };
    }),
  );

  handle('projects:remove', (_event, payload) =>
    guard(async () => {
      const { name, keepFiles = false } = payload || {};
      const result = await projects.remove(name, { keepFiles });
      tunnel.close(name);
      return { ok: true, ...result, projects: projects.list() };
    }),
  );

  handle('projects:repair', (_event, name) =>
    guard(async () => {
      const result = projects.repair(name);
      const project = projects.describe(name);
      // A remote stack reads its compose file and odoo.conf from the server, so
      // a repaired file only matters once it has been copied there.
      if (project.kind === 'remote' && result.changes.length) {
        const copied = await docker.syncFiles(project, ['docker-compose.yml', 'config/odoo.conf']);
        if (!copied.ok) result.changes.push(`copying the repaired files to the server failed: ${copied.error}`);
      }
      return { ok: true, ...result, projects: projects.list() };
    }),
  );

  handle('projects:export', (_event, payload) =>
    guard(async () => {
      const { name } = payload || {};
      const project = projects.describe(name);
      const remote = project.kind === 'remote';
      const suggested = path.join(app.getPath('downloads'), `${name}-export.${remote ? 'tar.gz' : 'zip'}`);
      const chosen = await dialog.showSaveDialog(mainWindow, {
        title: `Export ${name}`,
        defaultPath: suggested,
        filters: [remote ? { name: 'Tar archive', extensions: ['tar.gz', 'tgz'] } : { name: 'Zip archive', extensions: ['zip'] }],
      });
      if (chosen.canceled || !chosen.filePath) return { ok: true, canceled: true };
      const result = await projects.exportArchive(name, chosen.filePath);
      return { ok: true, ...result };
    }),
  );

  handle('projects:start', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      // The server only has what was copied there, so push the folder first.
      if (project.kind === 'remote') {
        const copied = await docker.sync(project);
        if (!copied.ok) return { ok: false, error: `Could not copy the project to the server: ${copied.error}` };
      }
      const result = await docker.up(project);
      const up = await waitForSite(project);
      return { ok: result.code === 0, log: `${result.stdout}${result.stderr}`, up, project: projects.describe(name) };
    }),
  );

  handle('projects:stop', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const result = await docker.stop(project);
      if (project.kind === 'remote') tunnel.close(name);
      return { ok: result.code === 0, log: `${result.stdout}${result.stderr}` };
    }),
  );

  handle('projects:restart', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const result = await docker.restart(project);
      const up = await waitForSite(project);
      return { ok: result.code === 0, log: `${result.stdout}${result.stderr}`, up };
    }),
  );

  handle('projects:running', () => guard(async () => ({ ok: true, containers: await docker.runningContainers() })));

  handle('projects:status', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const status = await docker.status(project);
      return { ok: true, status };
    }),
  );

  handle('projects:logs', (_event, payload) =>
    guard(async () => {
      const { name, which = 'web', tail = 300 } = payload || {};
      const project = projects.get(name);
      const container = which === 'db' ? project.dbContainer : project.webContainer;
      const result = await docker.logs(container, { tail, project });
      return { ok: true, container, ...result };
    }),
  );

  handle('projects:site', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const info = await siteInfo(project);
      const url = info.port ? siteBase(project, info.port) : null;
      return {
        ok: true,
        ...info,
        url,
        fallbackUrl: info.port ? `http://localhost:${info.port}` : null,
      };
    }),
  );

  handle('projects:openSite', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      // Opening a site is an explicit action, so this is where a remote
      // project's tunnel is opened for it.
      const info = await siteInfo(project, { openTunnel: true });

      if (!info.port) {
        const error = (info.tunnel && info.tunnel.error) || `This application has no reachable web port${project.kind === 'remote' ? ' — the SSH tunnel is not up' : ''}.`;
        return { ok: false, error, up: false, databases: [], project: projects.describe(name), tunnel: info.tunnel };
      }

      // Opening a stopped stack only produces an unloadable tab, so say so.
      if (!info.up) {
        const state = await docker.status(project);
        const error = state.running
          ? `${name} is still starting — Odoo has not answered yet. Try again in a few seconds (Logs shows its progress).`
          : `${name} is not running. Press Start, then Open Site.`;
        return { ok: false, error, up: false, databases: [], project: projects.describe(name), tunnel: info.tunnel };
      }

      // Opening the root of an instance without a database drops the user on
      // Odoo's first-run form. Create it first, then open the login page.
      let done = null;
      if (!info.databases.length) {
        done = await provision.ensureDatabase(project, { onProgress: (progress) => send('projects:progress', progress) });
      }

      const databases = (done && done.databases && done.databases.length ? done.databases : info.databases) || [];
      const url = databases.length ? `${siteBase(project, info.port)}/web/login` : siteBase(project, info.port);
      const opened = await openExternal(url);
      if (!opened.ok) return { ok: false, error: opened.error, url, ...info, project: projects.describe(name) };
      const fresh = projects.describe(name);
      return {
        ok: true,
        url,
        ...info,
        databases,
        hostsEntry: !!fresh.hostsEntry,
        created: !!(done && done.created),
        odoo: fresh.odoo,
        project: fresh,
        error: done && !done.ok ? done.error : null,
        warning: done && done.ok ? done.warning || null : null,
      };
    }),
  );

  handle('projects:sync', (_event, name) =>
    guard(async () => {
      const project = projects.get(name);
      const result = await docker.sync(project);
      return { ...result };
    }),
  );

  handle('projects:tunnel', (_event, payload) =>
    guard(async () => {
      const { name, action = 'open' } = payload || {};
      const project = projects.get(name);
      if (action === 'close') return { ok: true, ...tunnel.close(name) };
      return { ...(await tunnel.open(project)) };
    }),
  );

  handle('odoo:createDatabase', (_event, payload) =>
    guard(async () => {
      const { name, database, login, password, countryCode, phone, lang, demo, masterPassword } = payload || {};
      const project = projects.get(name);
      const master = masterPassword || project.masterPassword;
      if (!master) return { ok: false, error: 'No master password in config/odoo.conf' };

      let port = project.httpPort;
      if (project.kind === 'remote') {
        const opened = await tunnel.open(project);
        if (!opened.ok) return { ok: false, error: opened.error, databases: [] };
        port = opened.localPort;
      }

      const result = await odooHttp.createDatabase({
        port,
        masterPassword: master,
        name: database || name,
        login,
        password,
        countryCode,
        phone,
        lang,
        demo,
      });
      if (result.ok) {
        projects.saveOdoo(name, {
          database: database || name,
          login,
          password,
          countryCode,
          lang,
          demo: !!demo,
        });
      }
      const listed = result.database ? await odooHttp.listDatabases(port) : { databases: [] };
      return { ...result, project: projects.describe(name), databases: listed.databases || [] };
    }),
  );

  /* ---------------- remote file manager ---------------- */

  handle('files:list', (_event, payload) =>
    guard(async () => {
      const { name, path: relative } = payload || {};
      return files.list(projects.get(name), relative || '');
    }),
  );

  handle('files:read', (_event, payload) =>
    guard(async () => {
      const { name, path: relative } = payload || {};
      return files.read(projects.get(name), relative);
    }),
  );

  handle('files:write', (_event, payload) =>
    guard(async () => {
      const { name, path: relative, text } = payload || {};
      return files.write(projects.get(name), relative, text);
    }),
  );

  handle('files:tail', (_event, payload) =>
    guard(async () => {
      const { name, path: relative, lines } = payload || {};
      return files.tail(projects.get(name), relative, lines);
    }),
  );

  handle('files:delete', (_event, payload) =>
    guard(async () => {
      const { name, path: relative } = payload || {};
      return files.remove(projects.get(name), relative);
    }),
  );

  handle('files:upload', (_event, payload) =>
    guard(async () => {
      const { name, path: relative } = payload || {};
      const project = projects.get(name);
      if (project.kind !== 'remote') return { ok: false, error: 'Only an application that runs on a server has remote files.' };
      const chosen = await dialog.showOpenDialog(mainWindow, {
        title: `Upload to ${project.name}`,
        defaultPath: os.homedir(),
        properties: ['openFile', 'openDirectory', 'multiSelections'],
      });
      if (chosen.canceled || !chosen.filePaths.length) return { ok: true, canceled: true };
      return files.upload(project, relative || '', chosen.filePaths);
    }),
  );

  handle('files:download', (_event, payload) =>
    guard(async () => {
      const { name, path: relative } = payload || {};
      const project = projects.get(name);
      if (project.kind !== 'remote') return { ok: false, error: 'Only an application that runs on a server has remote files.' };
      const chosen = await dialog.showSaveDialog(mainWindow, { title: 'Download file', defaultPath: String(path.basename(relative || '')) });
      if (chosen.canceled || !chosen.filePath) return { ok: true, canceled: true };
      return files.downloadFile(project, relative, chosen.filePath);
    }),
  );

  handle('files:compress', (_event, payload) =>
    guard(async () => {
      const { name, paths, archiveName } = payload || {};
      const project = projects.get(name);
      if (project.kind !== 'remote') return { ok: false, error: 'Only an application that runs on a server has remote files.' };
      if (!paths || !paths.length) return { ok: false, error: 'Pick entries to compress first.' };
      return files.compressFiles(project, paths, archiveName || 'archive.tar.gz');
    }),
  );

  handle('files:extract', (_event, payload) =>
    guard(async () => {
      const { name, archive, targetDir } = payload || {};
      const project = projects.get(name);
      if (project.kind !== 'remote') return { ok: false, error: 'Only an application that runs on a server has remote files.' };
      if (!archive) return { ok: false, error: 'Pick an archive to extract first.' };
      return files.extractArchive(project, archive, targetDir || '.');
    }),
  );

  handle('hosts:add', (_event, name) =>
    guard(async () => {
      const project = projects.describe(name);
      if (project.kind === 'remote') {
        return { ok: false, error: 'A remote application needs no hosts entry — it is reached through its SSH tunnel.' };
      }
      try {
        const result = hosts.add(project.domain);
        return { ok: true, ...result, hostsEntry: hosts.has(project.domain) };
      } catch (error) {
        if (error.code === 'HOSTS_PERMISSION') {
          const elevated = hosts.addElevated(project.domain);
          return { ok: false, needsElevation: true, ...elevated, error: error.message };
        }
        throw error;
      }
    }),
  );

  handle('projects:openPath', (_event, payload) =>
    guard(async () => {
      const { name, kind = 'folder' } = payload || {};
      const project = projects.describe(name);
      const server = project.kind === 'remote' ? servers.get(project.remote.serverId) : null;

      if (kind === 'vscode') {
        const { spawn, execFile } = require('child_process');
        const editor = settings.read().editorCommand || 'code';
        // `code` is often missing from PATH (the shell launcher lives in a
        // folder Windows only adds when the terminal is restarted). Ask first,
        // instead of failing silently.
        const available = await new Promise((resolve) => execFile('where.exe', [editor], { windowsHide: true }, (error) => resolve(!error)));
        if (!available) {
          return {
            ok: false,
            error: `"${editor}" was not found on PATH, so ${project.name} could not be opened in an editor. Install Visual Studio Code, or change "editorCommand" in ${path.join(app.getPath('userData'), 'config.json')}.`,
          };
        }
        // A single command string, quoted by us: Node does not quote array args
        // for shell:true, so a folder with a space in its path broke this.
        // For a remote project this uses VS Code's own SSH remote instead of a
        // local folder.
        const target = server ? `--remote ssh-remote+${server.host} "${project.remote.path}"` : `"${project.dir}"`;
        spawn(`${editor} ${target}`, { windowsHide: true, detached: true, stdio: 'ignore', shell: true }).unref();
        return { ok: true, editor };
      }

      // A remote application lives on the server, so "open the folder" has to
      // mean that folder on the server. The local copy is only the source of the
      // files dooext uploads, never the place the stack actually runs from.
      if (server && (kind === 'addons' || kind === 'config' || kind === 'location' || kind === 'folder')) {
        const { spawn, execFile } = require('child_process');
        const base = (project.remote && project.remote.path) || '';
        const target = kind === 'addons' ? `${base}/addons` : kind === 'config' ? `${base}/config` : base;
        const editor = settings.read().editorCommand || 'code';
        const available = await new Promise((resolve) =>
          execFile('where.exe', [editor], { windowsHide: true }, (error) => resolve(!error)),
        );
        if (available) {
          spawn(`${editor} --remote ssh-remote+${server.host} "${target}"`, {
            windowsHide: true,
            detached: true,
            stdio: 'ignore',
            shell: true,
          }).unref();
          return { ok: true, editor, path: target, remote: true };
        }
        // No editor: a shell in that folder on the server is still useful.
        spawn(
          'cmd.exe',
          ['/c', 'start', 'dooext', 'ssh', ...ssh.connectionArgs(server), '-t', ssh.destination(server), `cd ${ssh.shellQuote(target)} && exec bash -l`],
          { windowsHide: true, detached: true, stdio: 'ignore' },
        ).unref();
        return { ok: true, remote: true, host: server.host, path: target };
      }

      if (kind === 'shell') {
        if (server) {
          const { spawn } = require('child_process');
          const command = `cd ${ssh.shellQuote(project.remote.path)} && exec bash -l`;
          const args = [...ssh.connectionArgs(server), '-t', ssh.destination(server), command];
          // `start` gives ssh.exe a real console, which -t needs: spawning a
          // detached console process would leave it without one and ssh would
          // refuse to allocate a TTY.
          spawn('cmd.exe', ['/c', 'start', 'dooext', 'ssh', ...args], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
          return { ok: true, remote: true, host: server.host };
        }
        const { spawn } = require('child_process');
        // Do not build `cd /d "<dir>"` as an argument: cmd.exe receives
        // `"cd /d "C:\path""` through Node's quoting and refuses it. Start the
        // shell in the folder instead.
        spawn('cmd.exe', ['/k'], { cwd: project.dir, windowsHide: false, detached: true, stdio: 'ignore' }).unref();
        return { ok: true };
      }

      const target = kind === 'addons' ? path.join(project.dir, 'addons') : kind === 'config' ? path.join(project.dir, 'config') : project.dir;
      if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
      const error = await shell.openPath(target);
      return error ? { ok: false, error } : { ok: true, path: target };
    }),
  );

  handle('shell:openExternal', (_event, url) => guard(() => openExternal(String(url))));

  handle('clipboard:write', (_event, text) => {
    clipboard.writeText(String(text == null ? '' : text));
    return { ok: true };
  });

  // The terminal's paste shortcut reads the clipboard here: xterm keeps its
  // selection outside the DOM, so the browser's own paste never reaches it.
  handle('clipboard:read', () => {
    try {
      return { ok: true, text: String(clipboard.readText() || '').slice(0, 512 * 1024) };
    } catch (error) {
      return fail(error);
    }
  });

  // An application that runs on this PC is shared with this machine's own
  // address. Loopback and the virtual switches Docker, WSL, Hyper-V and
  // VirtualBox install answer nobody else on the network, so they sort last and
  // the first real adapter becomes the address the app hands out.
  handle('net:localAddresses', () => {
    const virtualName = /(vethernet|virtual ?box|vmware|hyper-v|wsl|loopback|tap|docker|veth|utun|hamachi|zerotier)/i;
    // Host-only defaults nobody else can reach.
    const hostOnly = /^192\.168\.(56|99)\./;
    const found = [];
    Object.entries(os.networkInterfaces()).forEach(([name, list]) => {
      (list || []).forEach((entry) => {
        if (entry.family !== 'IPv4' || entry.internal) return;
        if (found.some((item) => item.address === entry.address)) return;
        found.push({
          name,
          address: entry.address,
          rank: virtualName.test(name) ? 0 : hostOnly.test(entry.address) ? 1 : 2,
        });
      });
    });
    const ordered = found.slice().sort((a, b) => b.rank - a.rank);
    return {
      ok: true,
      addresses: ordered.map((item) => item.address),
      primary: (ordered[0] && ordered[0].address) || '',
      virtual: ordered.filter((item) => item.rank < 2).map((item) => item.address),
    };
  });

  handle('docker:info', () => guard(async () => ({ ok: true, docker: await docker.info() })));

  handle('window:minimizeMaximize', (_event) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'No window.' };
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      return { ok: true };
    }
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return { ok: true };
    }
    mainWindow.minimize();
    return { ok: true };
  });

  return { send };
}

module.exports = { register };
