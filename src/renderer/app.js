'use strict';

// Terminal rendering for the Terminal tab. These are ES modules shipped by the
// packages themselves, loaded straight from node_modules: the app has no
// bundler, and both files are plain ES modules under a path Electron keeps
// inside the packaged asar.
import { Terminal } from '../../node_modules/@xterm/xterm/lib/xterm.mjs';
import { FitAddon } from '../../node_modules/@xterm/addon-fit/lib/addon-fit.mjs';

// Shared building blocks. The shell keeps the state and the wiring; the pieces
// that are only about markup live in lib/, components/, views/ and actions/.
import { esc, renderRegion, wireRovingNav } from './lib/dom.js';
import { createToaster } from './components/toast.js';
import { icon } from './components/icons.js';
import { registerActions, runAction } from './actions.js';
import { registerNavigationActions } from './actions/navigation.js';
import { registerGridActions } from './actions/grid.js';
import { consoleBody } from './views/console.js';
import { createDrawer } from './panels/drawer.js';
import { mountPalette } from './components/palette.js';
import { duration, ago } from './lib/format.js';
// The theme is applied from the token sheet, before anything is painted.
import { initTheme, applyTheme } from './lib/theme.js';
import { readCollapsed, saveCollapsed } from './lib/sidebar.js';
import { initGridResizing, gridColgroup } from './lib/grid.js';

/**
 * Renderer. Talks to the main process only through window.dooext (preload).
 * State is intentionally small: the selected project plus the last status,
 * site and logs payloads for it.
 */

const api = window.dooext;

const state = {
  info: null,
  // Whether the Docker disk table was unfolded: a refresh must not close it.
  dockerDiskOpen: false,
  projects: [],
  servers: [],
  selected: null,
  tab: 'overview',
  // Server management view: which server, which tab, and the last payload per
  // tab. Nothing here is polled — reading a server costs an ssh round trip.
  server: null,
  serverTab: 'overview',
  serverData: {},
  serverBusy: new Set(),
  // When each tab last read from the server, and which tabs re-read on a timer.
  serverReadAt: {},
  serverAuto: new Set(),
  serverTicker: null,
  // The last `true` each server answered, for the sidebar dot and latency, and
  // the commands this window has sent, for the job strip.
  serverPing: {},
  jobs: [],
  jobTab: null,
  // The horizontal third level inside a tab: which strip is showing. Kept for
  // the life of the window, so leaving a tab and coming back lands where you left.
  subnav: { docker: 'containers', network: 'firewall', backups: 'databases', storage: 'filesystems' },
  // Tabs whose filters changed while a read was already running: re-read once
  // it finishes instead of dropping the change on the floor.
  serverDirty: new Set(),
  serviceFilter: '',
  // 'all' | 'running' | 'failed', the quick filters above the service table.
  serviceState: 'all',
  processFilter: '',
  processSort: 'cpu',
  userFilter: '',
  // Table view state: which column the account list is sorted by, and whether
  // rows are comfortable or compact. Both survive a refresh of the tab.
  userSort: { key: 'uid', dir: 'asc' },
  density: (() => {
    try {
      return window.localStorage.getItem('dooext.density') === 'comfortable' ? 'comfortable' : 'compact';
    } catch {
      return 'compact';
    }
  })(),
  storagePath: '/var',
  storageUsage: null,
  // Logs tab filters. They are preferences, so they survive switching servers.
  journal: {
    priority: 'info',
    unit: '',
    boot: '0',
    lines: 300,
    filter: '',
    since: '',
    follow: false,
    paused: false,
  },
  // Two-panel server file manager: each pane has its own folder, listing and
  // selection; the two are independent so a copy has somewhere to land.
  serverFiles: freshServerFiles(),
  // The live shell: one xterm instance and one ssh session per open Terminal tab.
  terminal: { sessionId: null, term: null, fit: null, opening: false, subscribed: false },
  // The open container detail: its log stream, the text so far, and whether the
  // two push channels are already subscribed.
  containerDetail: { sessionId: null, buffer: '', subscribed: false, statsTimer: null },
  // 'app' is the project/server view; 'settings' is the screen of the same name.
  view: 'app',
  settingsServer: null,
  settingsFacts: null,
  // The add/edit server form, inline in the Settings screen: { id } or null.
  serverForm: null,
  // Which netplan file the Network tab's editor shows.
  netplanFile: null,
  console: { command: '', sudo: false, output: '', busy: false },
  status: null,
  // Container names docker reports as running, for every project (not just the
  // selected one); null means "unknown" while docker is unreachable.
  runningContainers: null,
  site: null,
  logs: { which: 'web', text: '', auto: true, busy: false },
  // Remote file manager: the current directory, its listing, and the open
  // file (null = showing the listing).
  files: { root: '', path: '', entries: null, error: null, loading: false, viewer: null },
  progress: null,
  busy: new Set(),
  // The single nav column folds to an icon rail; the choice is remembered.
  sidebarCollapsed: readCollapsed(),
};

const els = {
  app: document.getElementById('app'),
  alerts: document.getElementById('alerts'),
  sidebarToggle: document.getElementById('sidebar-toggle'),
  list: document.getElementById('project-list'),
  serverList: document.getElementById('server-list'),
  serversLabel: document.getElementById('servers-label'),
  main: document.getElementById('main'),
  panel: document.getElementById('panel-root'),
  toasts: document.getElementById('toasts'),
  rootHint: document.getElementById('root-hint'),
  newProject: document.getElementById('new-project'),
  settings: document.getElementById('settings-btn'),
  openRoot: document.getElementById('open-root'),
};

/* ---------------- feedback ---------------- */

// Two live regions instead of one silent box: routine answers are polite,
// refusals are assertive, and both are announced with their severity.
const toast = createToaster({ polite: els.toasts, assertive: els.alerts });

/**
 * What the action modules are given: the state, the painters, and the few
 * operations that belong to the shell rather than to a tab.
 */
const serverApp = {
  state,
  renderMain,
  renderServers,
  loadServerTab,
  openSettings,
  stopJournalFollow,
  stopServerTicker,
  toast,
};

registerNavigationActions(serverApp);
registerGridActions(serverApp);

/** The one nav column folds to a rail: the marks stay, the names go, the tooltips keep them findable. */
function applySidebar() {
  const collapsed = Boolean(state.sidebarCollapsed);
  els.app.classList.toggle('collapsed', collapsed);
  els.sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
  els.sidebarToggle.innerHTML = icon(collapsed ? 'chevron-right' : 'chevron-left', { size: 14 });
  els.sidebarToggle.title = collapsed ? 'Expand the sidebar' : 'Collapse the sidebar';
  els.sidebarToggle.setAttribute('aria-label', els.sidebarToggle.title);
  saveCollapsed(collapsed);
}

/**
 * A panel is a drawer on the right now, not a page swap: the list you opened it
 * from stays visible, Escape or a click outside closes it, Tab stays inside,
 * and focus goes back to the control that opened it.
 */
const drawer = createDrawer({
  root: els.panel,
  onClose: () => {
    // A container detail owns a live log stream and a stats poll; closing ends both.
    stopContainerLogs();
    stopContainerStats();
  },
});

function modal(spec) {
  return drawer.open(spec);
}

function closeModal() {
  drawer.close();
}

/* ---------------- job strip ---------------- */

/**
 * What the server is being asked right now, in the exact words sent to it.
 * A command that carries a secret arrives already redacted from the main
 * process, so this strip is safe to show and safe to screenshot.
 */
function renderJobStrip() {
  const node = document.getElementById('job-strip');
  if (!node) return;
  const job = state.jobs.find((entry) => entry.tab === state.serverTab);
  if (!job) {
    node.hidden = true;
    node.innerHTML = '';
    return;
  }
  const running = !job.endedAt;
  node.hidden = false;
  node.innerHTML = `<span class="job-state ${running ? 'running' : job.code === 0 ? 'ok' : 'bad'}">${
    running ? '<span class="spinner"></span> Running' : job.code === 0 ? 'Done' : 'Failed'
  }</span>
    <code class="job-command" title="${esc(job.command)}">${esc(job.command)}</code>
    <span class="job-time">${running ? '…' : duration(job.endedAt - job.startedAt)}</span>`;
}

function recordJob(job) {
  const tab = state.jobTab || state.serverTab;
  if (job.phase === 'start') {
    state.jobs.unshift({ ...job, tab });
    if (state.jobs.length > 20) state.jobs.pop();
  } else {
    const running = state.jobs.find(
      (entry) => !entry.endedAt && entry.command === job.command && entry.startedAt === job.startedAt,
    );
    if (running) Object.assign(running, { endedAt: job.endedAt, code: job.code });
  }
  renderJobStrip();
}

/* ---------------- command palette ---------------- */

let paletteHandle = null;

function paletteItems() {
  const items = [];
  (state.servers || []).forEach((server) => {
    items.push({
      group: 'Servers',
      label: server.label,
      hint: `${server.user}@${server.host}:${server.port}`,
      run: () => selectServer(server.id),
    });
  });

  if (state.server) {
    SERVER_TABS.forEach((tab) => {
      items.push({
        group: 'Tabs',
        label: SERVER_TAB_LABELS[tab] || tab,
        hint: tab === state.serverTab ? 'current' : '',
        run: () => {
          if (state.serverTab === 'terminal' && tab !== 'terminal') closeTerminal();
          state.serverTab = tab;
          stopJournalFollow();
          renderMain();
          loadServerTab();
        },
      });
    });

    const accounts = (state.serverData.users && state.serverData.users.users) || [];
    accounts.slice(0, 60).forEach((user) => {
      items.push({
        group: 'Accounts',
        label: user.name,
        hint: user.sudo ? 'administrator' : user.gecos || '',
        run: () => openUserPanel(selectedServer(), user.name),
      });
    });

    items.push({ group: 'Actions', label: 'Refresh this tab', hint: 'read again from the server', run: () => loadServerTab() });
    items.push({ group: 'Actions', label: 'Change the account type…', hint: 'open the Users tab', run: () => { state.serverTab = 'users'; renderMain(); loadServerTab(); } });
    items.push({ group: 'Actions', label: 'Close this server', run: () => onServerAction('close', { dataset: {} }) });
  }

  items.push({ group: 'Actions', label: 'Settings', hint: 'servers, folders, facts', run: () => openSettings() });
  ['light', 'system', 'dark'].forEach((theme) => {
    items.push({ group: 'Theme', label: `${theme[0].toUpperCase()}${theme.slice(1)} theme`, run: () => applyTheme(theme) });
  });
  return items;
}

function openPalette() {
  if (paletteHandle) {
    paletteHandle.close();
    paletteHandle = null;
    return;
  }
  const root = document.getElementById('palette-root');
  paletteHandle = mountPalette({
    root,
    items: paletteItems(),
    onClose: () => {
      paletteHandle = null;
    },
  });
}

/* ---------------- data ---------------- */

function project(name) {
  return state.projects.find((p) => p.name === name) || null;
}

function setBusy(key, value) {
  if (value) state.busy.add(key);
  else state.busy.delete(key);
  renderMain();
}

async function refreshProjects(keepSelection = true) {
  const result = await api.listProjects();
  if (!result.ok) {
    toast(result.error, 'bad');
    return;
  }
  state.projects = result.projects;
  state.info = { ...(state.info || {}), settings: result.settings };
  if (!keepSelection || !project(state.selected)) {
    state.selected = state.projects.length ? state.projects[0].name : null;
  }
  renderList();
  renderMain();
  await refreshStatus();
}

async function refreshStatus() {
  if (!state.selected || !project(state.selected)) return;
  const [result, running] = await Promise.all([api.projectStatus(state.selected), api.runningContainers()]);
  if (result.ok) state.status = result.status;
  if (running.ok) state.runningContainers = new Set(running.containers || []);
  renderList();
  repaint();
}

async function refreshSite() {
  if (!state.selected) return;
  const result = await api.projectSite(state.selected);
  if (result.ok) {
    state.site = result;
    repaint();
  }
}

async function refreshLogs() {
  if (!state.selected || state.tab !== 'logs') return;
  const result = await api.projectLogs(state.selected, state.logs.which, 300);
  if (result.ok) {
    state.logs.text = result.text;
    const pre = els.main.querySelector('pre');
    if (pre) pre.textContent = state.logs.text || '(no output)';
  }
}

/* ---------------- rendering ---------------- */

function renderList() {
  const root = state.info?.settings?.appsRoot;
  els.rootHint.textContent = root ? `Projects in ${root}` : '';
  // The line is truncated in the sidebar, so keep the full path reachable.
  els.rootHint.title = root || '';
  els.list.innerHTML = '';
  if (!state.projects.length) {
    els.list.innerHTML = '<p class="root-hint">No applications yet. Use + to create one.</p>';
    return;
  }
  state.projects.forEach((item) => {
    const isSelected = item.name === state.selected && !state.server;
    const isRemote = item.kind === 'remote';
    // Use every running container's name, so a project that is not selected
    // still shows the truth instead of always looking stopped. A remote
    // project's containers are not in the local `docker ps`, so only the
    // selected one can show a real state.
    const running = isRemote
      ? isSelected && state.status
        ? !!state.status.running
        : null
      : state.runningContainers
        ? state.runningContainers.has(item.webContainer)
        : null;
    const dotClass = item.hasCompose === false ? 'missing' : running === null ? 'unknown' : running ? 'running' : 'stopped';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `project-item${isSelected ? ' active' : ''}`;
    button.title = item.name;
    button.innerHTML = `<span class="dot ${dotClass}"></span><span class="label">${esc(item.name)}</span>${isRemote ? '<span class="badge">ssh</span>' : ''}`;
    button.addEventListener('click', () => select(item.name));

    // An old application has to be deletable from the list itself, not only
    // after opening it and finding the button in its header.
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'project-remove';
    remove.textContent = '✕';
    remove.title = `Delete ${item.name}`;
    remove.setAttribute('aria-label', `Delete ${item.name}`);
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      const target = project(item.name);
      if (target) confirmRemove(target);
    });

    const row = document.createElement('div');
    row.className = 'project-row';
    row.append(button, remove);
    els.list.append(row);
  });
}

function renderMain() {
  if (state.view === 'settings') {
    renderSettingsMain();
    return;
  }
  if (state.server) {
    renderServerMain();
    return;
  }
  const current = project(state.selected);
  if (!current) {
    els.main.innerHTML = `
      <div class="empty">
        <span class="brand-mark" aria-hidden="true"></span>
        <h2>No application selected</h2>
        <p>Create an Odoo environment with the + button. dooext writes docker-compose.yml and config/odoo.conf,<br />picks free ports, adds a hosts entry and can create the Odoo database for you.</p>
      </div>`;
    return;
  }

  const status = state.status || {};
  const running = !!status.running;
  const busy = (key) => state.busy.has(key);

  els.main.innerHTML = `
    <div class="header">
      <h2>${esc(current.name)}</h2>
      ${current.kind === 'remote' && current.remote && current.remote.server ? `<span class="chip">${esc(current.remote.server.host)}</span>` : ''}
      <span class="status-pill ${running ? 'running' : 'stopped'}" data-live="pill">${running ? '● Running' : '○ Stopped'}</span>
      <button class="btn primary" data-act="open-site" ${busy('open-site') ? 'disabled' : ''}>${busy('open-site') ? '<span class="spinner"></span> Preparing' : 'Open Site'}</button>
      <button class="btn" data-act="share-app" title="Get the address other people on this network can open">Share</button>
      ${busy('open-site') ? `<span class="busy" data-progress>${esc(state.progress?.message || 'Preparing the database…')}</span>` : ''}
      <button class="btn icon-only" data-act="restart" title="Restart containers" aria-label="Restart containers" ${busy('restart') ? 'disabled' : ''}>${busy('restart') ? '<span class="spinner"></span>' : icon('refresh')}</button>
      <button class="btn" data-act="start" ${running || busy('start') ? 'disabled' : ''}>${busy('start') ? '<span class="spinner"></span> Starting' : 'Start'}</button>
      <button class="btn stop" data-act="stop" ${running || busy('stop') ? 'disabled' : ''}>${icon('stop', { size: 12 })} Stop</button>
      <span class="spacer"></span>
      <button class="btn" data-act="vscode">Open in VS Code</button>
      <button class="btn danger" data-act="remove" title="Delete this application">Delete</button>
    </div>

    <div class="tabs">
      ${tab('overview', 'Overview')}
      ${tab('database', 'Database')}
      ${tab('files', 'Files')}
      ${tab('logs', 'Logs')}
    </div>

    <div id="tab-body">${renderTab(current, status)}</div>`;

  els.main.querySelectorAll('.tab').forEach((node) => node.addEventListener('click', () => selectTab(node.dataset.tab)));
  // Actions are delegated (bound once in boot): repaint() replaces the notice
  // fragment every few seconds, and per-node listeners would die with it.
  wireTabHandlers(current);
}

/**
 * Status polling must not throw away what the user is typing, so live data is
 * painted into marked fragments instead of re-rendering the whole view.
 */
function repaint() {
  // The server view has its own header and no live fragments.
  if (state.server) return;
  if (!els.main.querySelector('[data-live="pill"]')) {
    renderMain();
    return;
  }
  const current = project(state.selected);
  if (!current) return;
  const status = state.status || {};
  const running = !!status.running;

  const pill = els.main.querySelector('[data-live="pill"]');
  pill.className = `status-pill ${running ? 'running' : 'stopped'}`;
  pill.textContent = running ? '● Running' : '○ Stopped';

  const containers = els.main.querySelector('[data-live="containers"]');
  if (containers) containers.innerHTML = containerChips(current, status);

  // A tunnel can be opened or lost while the tab stays open.
  const tunnelNode = els.main.querySelector('[data-live="tunnel"]');
  if (tunnelNode) tunnelNode.innerHTML = tunnelChipHtml(state.site?.tunnel);

  const databases = state.site?.databases || [];
  els.main.querySelectorAll('[data-live="databases"]').forEach((node) => {
    node.innerHTML = databaseChips(databases, !!state.site?.up);
  });

  const notices = els.main.querySelector('[data-live="notices"]');
  if (notices) notices.innerHTML = renderNotices(current);

  const start = els.main.querySelector('[data-act="start"]');
  if (start) start.disabled = running || state.busy.has('start');
  const stop = els.main.querySelector('[data-act="stop"]');
  if (stop) stop.disabled = !running || state.busy.has('stop');
}

function fieldValue(selector) {
  const node = els.main.querySelector(selector);
  return node ? node.value.trim() : '';
}

function tab(id, label) {
  return `<button class="tab${state.tab === id ? ' active' : ''}" data-tab="${id}" type="button">${label}</button>`;
}

function renderTab(current, status) {
  if (state.tab === 'database') return renderDatabaseTab(current);
  if (state.tab === 'files') return renderFilesTab(current);
  if (state.tab === 'logs') return renderLogsTab(current);
  return renderOverviewTab(current, status);
}

function renderNotices(current) {
  const blocks = [];
  const isRemote = current.kind === 'remote';

  if (isRemote && current.remote && current.remote.missingServer) {
    blocks.push(`
      <div class="notice bad">
        <h3>Its server is not configured any more</h3>
        <p>This application runs on a machine that was removed from Settings, so dooext can no longer reach it. Add the server again under <em>Settings → Servers</em>.</p>
        <div class="actions"><button class="btn" data-act="settings-servers">Open settings</button></div>
      </div>`);
  }

  if (isRemote && state.site && state.site.tunnel && !state.site.tunnel.up) {
    blocks.push(`
      <div class="notice warn">
        <h3>The SSH tunnel is closed</h3>
        <p>${esc(state.site.tunnel.error || 'This instance listens on the server’s loopback only, so dooext reaches it through an SSH tunnel. Open Site, or open the tunnel here.')}</p>
        <div class="actions"><button class="btn primary" data-act="reconnect">Open tunnel</button></div>
      </div>`);
  }

  // The local Docker engine says nothing about a stack that runs on a server.
  if (!isRemote && state.info && state.info.docker && !state.info.docker.ok) {
    blocks.push(`
      <div class="notice bad">
        <h3>Docker is not available</h3>
        <p>${esc(state.info.docker.error || 'Docker Desktop is not running.')} Start Docker Desktop, then press Refresh.</p>
        <div class="actions"><button class="btn" data-act="recheck-docker">Check again</button></div>
      </div>`);
  }

  if (current.platformBroken || current.missingHttpInterface) {
    blocks.push(`
      <div class="notice warn">
        <h3>This project was created by DevOdoo and needs a repair</h3>
        <p>${current.platformBroken ? 'It pins <code>platform: windows/amd64</code>, so the Linux odoo/postgres images refuse to start. ' : ''}${current.missingHttpInterface ? 'Its <code>odoo.conf</code> has no <code>http_interface=0.0.0.0</code>, so Odoo 19+ binds to 127.0.0.1 inside the container and the site is unreachable. ' : ''}Repair rewrites those two values (the rest of the files are untouched).</p>
        <div class="actions"><button class="btn primary" data-act="repair">Repair project</button></div>
      </div>`);
  }

  if (state.site && state.site.up && (state.site.databases || []).length === 0) {
    blocks.push(`
      <div class="notice">
        <h3>No Odoo database in this instance yet</h3>
        <p>Odoo answers on this port but has nothing to sign in to, so the site shows its "create your first database" form. dooext can create it for you with the master password from <code>config/odoo.conf</code>.</p>
        <div class="actions">
          <button class="btn primary" data-act="create-db">Create database</button>
          <button class="btn" data-act="open-site">Open Site</button>
        </div>
      </div>`);
  }

  if (!blocks.length && (!isRemote || (state.site && state.site.tunnel && state.site.tunnel.up)) && state.site && !state.site.up && state.status && state.status.running) {
    blocks.push(`
      <div class="notice warn">
        <h3>Odoo is still starting</h3>
        <p>The container is running but the web service has not answered yet. This is normal for the first start of a new project (it loads images and initialises PostgreSQL).</p>
        <div class="actions"><button class="btn" data-act="recheck-site">Check again</button></div>
      </div>`);
  }

  return blocks.join('');
}

/** The folder a remote application lives in on its server, or null for a local one. */
function remotePathOf(current) {
  return current && current.kind === 'remote' && current.remote && current.remote.path ? current.remote.path : null;
}

function renderOverviewTab(current, status) {
  const databases = state.site?.databases || [];
  const isRemote = current.kind === 'remote';
  const remote = current.remote || null;
  const tunnel = state.site?.tunnel || null;
  const hostsChip = current.hostsEntry
    ? '<span class="chip ok">hosts entry present</span>'
    : '<span class="chip warn">no hosts entry</span><button class="btn" data-act="add-hosts">Add hosts entry</button>';


  // A remote application has no domain and no hosts entry: what matters is
  // which machine it lives on, where its folder is and whether the tunnel that
  // makes it reachable from this PC is up.
  const targetRows = isRemote
    ? `
      <div class="label">Server</div>
      <div class="value">${
        remote && remote.server
          ? `<span class="text mono">${esc(remote.server.user)}@${esc(remote.server.host)}:${esc(remote.server.port)}</span>${copyBtn(`${remote.server.user}@${remote.server.host}`)}<span class="chip">${esc(remote.server.label)}</span>`
          : '<span class="chip bad">not configured</span>'
      }</div>

      <div class="label">Remote folder</div>
      <div class="value"><span class="text mono">${esc(remote ? remote.path : '—')}</span>${remote && remote.path ? copyBtn(remote.path) : ''}${
        current.dir ? '<button class="btn" data-act="sync">Copy files to server</button>' : '<span class="chip ok">source of truth</span>'
      }</div>

      <div class="label">SSH tunnel</div>
      <div class="value" data-live="tunnel">${tunnelChipHtml(tunnel)}</div>`
    : `
      <div class="label">Site Domain</div>
      <div class="value"><span class="text mono">${esc(current.domain)}</span>${copyBtn(current.domain)}${hostsChip}</div>`;

  return `
    <div data-live="notices">${renderNotices(current)}</div>
    <div class="rows">
      ${targetRows}

      <div class="label">Odoo Version</div>
      <div class="value"><span class="text mono">${esc(current.odooImage || '—')}</span></div>

      <div class="label">Master password</div>
      <div class="value"><span class="text mono">${esc(current.masterPassword || '—')}</span>${current.masterPassword ? copyBtn(current.masterPassword) : ''}</div>

      <div class="label">Odoo login</div>
      <div class="value"><span class="text mono">${esc(current.odoo?.login || 'admin')}</span>${copyBtn(current.odoo?.login || 'admin')}<span class="chip">what the site asks for</span></div>

      <div class="label">Odoo password</div>
      <div class="value"><span class="text mono">${esc(current.odoo?.password || 'admin')}</span>${copyBtn(current.odoo?.password || 'admin')}</div>

      <div class="label">Database</div>
      <div class="value" data-live="databases">${databaseChips(databases, !!state.site?.up)}</div>

      <div class="label">Ports</div>
      <div class="value"><span class="text mono">web ${esc(current.httpPort ?? '—')}${isRemote ? ' on the server' : ''} · postgres ${esc(current.dbPort ?? '—')}</span></div>

      <div class="label">Containers</div>
      <div class="value" data-live="containers">${containerChips(current, status)}</div>

      <div class="label">Created at</div>
      <div class="value"><span class="text">${esc(new Date(current.createdAt).toLocaleString())}</span></div>

      <div class="label">Plugin Folder</div>
      <div class="value"><button class="btn" data-act="open-addons">${isRemote ? 'Open in VS Code' : 'Open Folder'}</button><span class="text mono">${esc(remotePathOf(current) ? `${remotePathOf(current)}/addons` : `${current.dir}\\addons`)}</span></div>

      <div class="label">App Location</div>
      <div class="value"><button class="btn" data-act="open-location">${isRemote ? 'Open in VS Code' : 'Open Location'}</button><span class="text mono">${esc(remotePathOf(current) || current.dir)}</span></div>

      <div class="label">CLI</div>
      <div class="value"><button class="btn" data-act="open-shell">Open Shell</button></div>

      <div class="label">Export application</div>
      <div class="value"><button class="btn" data-act="export">${isRemote ? 'Export tar.gz' : 'Export zip'}</button></div>
    </div>`;
}

function renderDatabaseTab(current) {
  const creds = current.dbCredentials;
  const odoo = current.odoo || {};
  const login = odoo.login || 'admin';
  const password = odoo.password || 'admin';
  // A remote instance is only reachable through its tunnel, so the tunnel's
  // current local port wins over the one stored in dooext.json.
  const tunnelPort = state.site && state.site.tunnel && state.site.tunnel.up ? state.site.tunnel.localPort : null;
  const siteBase =
    current.kind === 'remote' ? (tunnelPort ? `http://localhost:${tunnelPort}` : '') : current.siteUrl || current.localUrl || '';
  return `
    <h3>Odoo sign-in</h3>
    <p class="busy measure">This is the account dooext created <em>inside Odoo</em> — the one the site asks for. The PostgreSQL user further down is a different thing and cannot sign in to Odoo.</p>
    <div class="rows">
      <div class="label">Login</div>
      <div class="value"><span class="text mono">${esc(login)}</span>${copyBtn(login)}</div>

      <div class="label">Password</div>
      <div class="value"><span class="text mono">${esc(password)}</span>${copyBtn(password)}<span class="chip">initial — change it in Odoo</span></div>

      <div class="label">Odoo databases</div>
      <div class="value" data-live="databases">${databaseChips(state.site?.databases || [], !!state.site?.up)}</div>

      <div class="label">Sign-in page</div>
      <div class="value">${siteBase ? `<span class="text mono">${esc(siteBase)}/web/login</span>${copyBtn(`${siteBase}/web/login`)}<button class="btn" data-act="open-site">Open Site</button>` : '<span class="text">—</span>'}</div>

      <div class="label">CLI</div>
      <div class="value"><button class="btn" data-act="open-shell">Open Shell</button><button class="btn" data-act="recheck-site">Refresh</button></div>
    </div>

    <h3 class="mt-28">PostgreSQL</h3>
    <p class="busy measure">The database server behind Odoo, for psql/DBeaver/pgAdmin. Odoo itself created the database listed above with these credentials.</p>
    <div class="rows">
      <div class="label">Image</div>
      <div class="value"><span class="text mono">${esc(current.dbImage || 'postgres:latest')}</span></div>

      <div class="label">Username</div>
      <div class="value"><span class="text mono">${esc(creds.username)}</span>${copyBtn(creds.username)}</div>

      <div class="label">Password</div>
      <div class="value"><span class="text mono">${esc(creds.password)}</span>${copyBtn(creds.password)}</div>

      <div class="label">Host</div>
      <div class="value"><span class="text mono">${esc(creds.host)}</span>${copyBtn(creds.host)}${current.kind === 'remote' ? '<span class="chip warn">bound to the server’s loopback — reach it over SSH</span>' : ''}</div>

      <div class="label">Port</div>
      <div class="value"><span class="text mono">${esc(creds.port ?? '—')}</span>${copyBtn(creds.port)}</div>

      <div class="label">Connection string</div>
      <div class="value"><span class="text mono">${esc(creds.dsn)}</span>${copyBtn(creds.dsn)}</div>
    </div>

    <h3 class="mt-28">Create the Odoo database</h3>
    <p class="busy measure">Same form Odoo shows on the site, but filled in from this project — the master password comes from <code>config/odoo.conf</code>. dooext does this automatically when you create a project; use it here to add a database to an imported project or to reinstall a dropped one.</p>
    <div class="form-grid max-640">
      <div class="field"><label for="db-name">Database name</label><input id="db-name" value="${esc(odoo.database || current.name)}" /></div>
      <div class="field"><label for="db-login">Admin email / login</label><input id="db-login" value="${esc(login)}" /></div>
      <div class="field"><label for="db-password">Admin password</label><input id="db-password" type="text" value="${esc(password)}" /><span class="hint">Change it after signing in.</span></div>
      <div class="field"><label for="db-country">Country</label><select id="db-country">${countryOptions(odoo.countryCode || 'US')}</select><span class="hint">Required by Odoo.</span></div>
    </div>
    <label class="checkbox"><input type="checkbox" id="db-demo" /> Install demo data (products, customers, sample records)</label>
    <div class="row-center-40">
      <button class="btn primary" data-act="submit-db" ${state.busy.has('create-db') ? 'disabled' : ''}>${state.busy.has('create-db') ? '<span class="spinner"></span> Creating… (this takes 30-90s)' : 'Create database'}</button>
      <span class="busy" id="db-status"></span>
    </div>`;
}

function countryOptions(selected = 'US') {
  const countries = state.info?.versions?.countries || [];
  return countries.map((c) => `<option value="${esc(c.code)}"${c.code === selected ? ' selected' : ''}>${esc(c.label)} (${esc(c.code)})</option>`).join('');
}

function renderLogsTab(current) {
  return `
    <div class="logs-bar">
      <select id="logs-which">
        <option value="web"${state.logs.which === 'web' ? ' selected' : ''}>web (${esc(current.webContainer)})</option>
        <option value="db"${state.logs.which === 'db' ? ' selected' : ''}>db (${esc(current.dbContainer)})</option>
      </select>
      <label class="checkbox m-0"><input type="checkbox" id="logs-auto" ${state.logs.auto ? 'checked' : ''} /> Auto refresh</label>
      <button class="btn" data-act="reload-logs">Reload</button>
      <span class="busy">${esc((state.logs.text || '').split('\n').length ? `${(state.logs.text || '').split('\n').length} lines` : '')}</span>
    </div>
    <div class="logs"><pre>${esc(state.logs.text || '(no output)')}</pre></div>`;
}

function tunnelChipHtml(tunnel) {
  if (tunnel && tunnel.up) {
    return `<span class="chip ok">127.0.0.1:${esc(tunnel.localPort)} → :${esc(tunnel.remotePort)} on the server</span><button class="btn" data-act="reconnect">Restart tunnel</button>`;
  }
  return '<span class="chip bad">down</span><button class="btn primary" data-act="reconnect">Open tunnel</button>';
}

function databaseChips(databases, up = true) {
  if (databases && databases.length) return databases.map((name) => `<span class="chip ok">${esc(name)}</span>`).join(' ');
  return up ? '<span class="chip warn">none yet</span>' : '<span class="chip">not reachable</span>';
}

function containerChips(current, status = {}) {
  const chip = (name, state) => `<span class="chip ${state === 'running' ? 'ok' : ''}">${esc(name)}: ${esc(state || 'unknown')}</span>`;
  return chip(current.webContainer, status.web) + chip(current.dbContainer, status.db);
}

function copyBtn(text) {
  return `<button class="copy" data-copy="${esc(text)}" title="Copy">Copy</button>`;
}

function wireTabHandlers(current) {
  els.main.querySelectorAll('[data-copy]').forEach((node) =>
    node.addEventListener('click', async () => {
      await api.copy(node.dataset.copy);
      toast('Copied to clipboard');
    }),
  );

  if (state.tab === 'logs') {
    els.main.querySelector('#logs-which')?.addEventListener('change', (event) => {
      state.logs.which = event.target.value;
      state.logs.text = '';
      renderMain();
      refreshLogs();
    });
    els.main.querySelector('#logs-auto')?.addEventListener('change', (event) => {
      state.logs.auto = event.target.checked;
    });
    if (!state.logs.text) refreshLogs();
    if (!current) return;
  }

  if (state.tab === 'files') {
    const editor = els.main.querySelector('#file-editor');
    if (editor) {
      editor.addEventListener('input', () => {
        if (!state.files.viewer) return;
        state.files.viewer.text = editor.value;
        state.files.viewer.dirty = true;
      });
    }
  }
}

/* ---------------- actions ---------------- */

async function select(name) {
  state.view = 'app';
  // renderMain paints the server while one is selected, so leaving that view has
  // to drop the selection — otherwise every application click after the first
  // server visit is swallowed.
  if (state.server) {
    state.server = null;
    stopServerTicker();
    renderServers();
  }
  if (state.selected === name) {
    renderMain();
    return;
  }
  state.selected = name;
  state.status = null;
  state.site = null;
  state.logs.text = '';
  state.files = { root: '', path: '', entries: null, error: null, loading: false, viewer: null };
  state.tab = state.tab === 'logs' || state.tab === 'files' ? 'overview' : state.tab;
  renderList();
  renderMain();
  await refreshStatus();
  await refreshSite();
}

function selectTab(id) {
  state.tab = id;
  state.logs.text = id === 'logs' ? '' : state.logs.text;
  renderMain();
  if (id !== 'logs') refreshSite();
  const current = project(state.selected);
  if (id === 'files' && current && current.kind === 'remote' && !state.files.entries && !state.files.loading) {
    loadFiles(state.files.path || '');
  }
}

async function onAction(action) {
  const current = project(state.selected);
  if (!current) return;

  switch (action) {
    case 'share-app':
      return openProjectShare(current);

    case 'open-site': {
      if (state.busy.has('open-site')) return undefined;
      // Creating the database takes 30-90 s on a fresh project, so the button
      // has to say what is happening instead of looking frozen.
      state.busy.add('open-site');
      renderMain();
      const result = await api.openSite(current.name);
      state.busy.delete('open-site');
      if (!result.ok) {
        state.progress = null;
        renderMain();
        return toast(result.error, 'bad');
      }
      state.progress = null;
      state.site = { ...(state.site || {}), ...result, databases: result.databases || [] };
      if (result.created) toast(`Created the Odoo database "${result.databases[0]}". Sign in as ${result.odoo.login} / ${result.odoo.password}.`, 'ok');
      else if (result.error) toast(`Opened the site, but creating a database failed: ${result.error}`, 'warn');
      else if (result.warning) toast(result.warning, 'warn');
      else if (!result.databases.length) toast('Opened the site. Odoo has no database yet, so it shows its first-run form.', 'warn');
      else if (!result.up) toast('Opened the site. Odoo is not answering yet, so the page may be empty.', 'warn');
      else toast(`Opened ${result.url} — sign in as ${result.odoo?.login || 'admin'}.`);
      await refreshProjects();
      return undefined;
    }

    case 'start':
      setBusy('start', true);
      await run(api.startProject(current.name), 'Containers started.');
      setBusy('start', false);
      await refreshStatus();
      return refreshSite();

    case 'stop':
      setBusy('stop', true);
      await run(api.stopProject(current.name), 'Containers stopped.');
      setBusy('stop', false);
      return refreshStatus();

    case 'restart':
      setBusy('restart', true);
      await run(api.restartProject(current.name), 'Containers restarted.');
      setBusy('restart', false);
      await refreshStatus();
      return refreshSite();

    case 'repair': {
      const result = await api.repairProject(current.name);
      if (!result.ok) return toast(result.error, 'bad');
      toast(result.changes.length ? `Repaired: ${result.changes.join('; ')}` : 'Nothing to repair.', 'ok');
      return refreshProjects();
    }

    case 'add-hosts': {
      const result = await api.addHostsEntry(current.name);
      if (result.ok) toast(result.already ? 'Hosts entry already present.' : `Added ${current.domain} to the hosts file.`, 'ok');
      else if (result.needsElevation) toast('Approve the Windows administrator prompt, then press Refresh.', 'warn');
      else toast(result.error, 'bad');
      return refreshProjects();
    }

    case 'reload-logs':
      return refreshLogs();

    case 'create-db':
      state.tab = 'database';
      return renderMain();

    case 'submit-db': {
      const button = els.main.querySelector('[data-act="submit-db"]');
      const progress = els.main.querySelector('#db-status');
      const body = {
        name: current.name,
        database: fieldValue('#db-name'),
        login: fieldValue('#db-login'),
        password: fieldValue('#db-password'),
        countryCode: fieldValue('#db-country'),
        demo: els.main.querySelector('#db-demo')?.checked || false,
      };
      if (!body.database || !body.login || !body.password) return toast('Database name, login and password are required.', 'bad');

      button.disabled = true;
      button.innerHTML = '<span class="spinner"></span> Creating… (30-90s)';
      if (progress) progress.textContent = 'Odoo is installing its base modules. Keep dooext open.';

      const result = await api.createDatabase(body);
      if (!result.ok) {
        button.disabled = false;
        button.textContent = 'Create database';
        if (progress) progress.textContent = '';
        return toast(result.error, 'bad');
      }
      toast(`Database "${result.database}" created. Sign in at ${current.siteUrl || current.localUrl}/web/login`, 'ok');
      state.tab = 'overview';
      await refreshSite();
      return renderMain();
    }

    case 'reconnect': {
      const result = await api.tunnel(current.name, 'open');
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Tunnel open on 127.0.0.1:${result.localPort}.`, 'ok');
      await refreshSite();
      return undefined;
    }

    case 'sync': {
      const result = await api.syncProject(current.name);
      if (!result.ok) return toast(result.error, 'bad');
      if (result.skipped) return toast('This application is local — there is nothing to copy.', 'warn');
      return toast(`Copied to ${result.host}:${result.path}`, 'ok');
    }

    case 'settings-servers':
      return openSettings();

    case 'recheck-site':
      await refreshSite();
      if (state.site && !state.site.up) toast('Still no answer from Odoo.', 'warn');
      return undefined;

    case 'recheck-docker': {
      const result = await api.dockerInfo();
      if (result.ok) state.info = { ...(state.info || {}), docker: result.docker };
      return renderMain();
    }

    case 'export': {
      const result = await api.exportProject(current.name);
      if (!result.ok) return toast(result.error, 'bad');
      if (result.canceled) return undefined;
      toast(`Exported to ${result.path}`, 'ok');
      return undefined;
    }

    case 'open-addons':
    case 'open-location':
    case 'open-shell':
    case 'vscode': {
      const kind = action === 'vscode' ? 'vscode' : action.replace('open-', '');
      const result = await api.openPath(current.name, kind);
      if (!result.ok) toast(result.error, 'bad');
      return undefined;
    }

    case 'remove':
      return confirmRemove(current);

    default:
      return undefined;
  }
}

async function run(promise, successMessage, progressMessage) {
  const result = await promise;
  if (!result) return null;
  if (result.ok === false) {
    const detail = result.error || (result.log || '').trim().split('\n').slice(-3).join(' ');
    toast(detail || 'The operation failed.', 'bad');
    return result;
  }
  if (successMessage) toast(`${successMessage}${result.up === false ? ' (Odoo has not answered yet)' : ''}`, result.up === false ? 'warn' : 'ok');
  else if (progressMessage) toast(progressMessage);
  return result;
}

function confirmRemove(current) {
  modal({
    title: `Delete ${current.name}?`,
    description: `Runs <code>docker compose down -v</code> (removes the containers and its PostgreSQL data), deletes the project folder and removes the hosts entry.`,
    body: `<label class="checkbox"><input type="checkbox" id="keep-files" /> Keep the project folder on disk</label>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-remove">Delete</button>`,
  });
  document.querySelector('.panel footer [data-close]').addEventListener('click', closeModal);
  document.getElementById('do-remove').addEventListener('click', async () => {
    const keepFiles = document.getElementById('keep-files').checked;
    closeModal();
    const result = await api.removeProject(current.name, keepFiles);
    if (!result.ok) return toast(result.error, 'bad');
    toast(result.warnings.length ? `Deleted with warnings: ${result.warnings.join('; ')}` : 'Application deleted.', result.warnings.length ? 'warn' : 'ok');
    state.selected = null;
    state.status = null;
    state.site = null;
    return refreshProjects(false);
  });
}

function newProjectModal() {
  const versions = state.info?.versions || { odoo: ['odoo:latest'], db: ['postgres:latest'] };
  const options = (list) => list.map((image) => `<option value="${esc(image)}">${esc(image)}</option>`).join('');
  modal({
    title: 'New application',
    description: 'Creates a folder with docker-compose.yml, config/odoo.conf, addons/ and data/, picks free ports and — for a server — copies the stack there over SSH.',
    body: `
      <div class="field">
        <label for="new-target">Where should it run?</label>
        <select id="new-target">
          <option value="">This PC (local Docker)</option>
          ${(state.servers || []).map((server) => `<option value="${esc(server.id)}">${esc(server.label)} — ${esc(server.user)}@${esc(server.host)}</option>`).join('')}
        </select>
        <span class="hint">A server gets the same docker-compose stack, started over SSH; Odoo is then reached through a tunnel.</span>
      </div>
      <div class="field" id="new-remote-dir-field" hidden>
        <label for="new-remote-dir">Folder on the server</label>
        <input id="new-remote-dir" placeholder="/srv/dooext" autocomplete="off" />
        <span class="hint">Defaults to the folder configured on the server. It must be writable by that SSH user.</span>
      </div>
      <div class="field">
        <label for="new-name">Name</label>
        <input id="new-name" placeholder="myproject" autocomplete="off" />
        <span class="hint">Lowercase letters, digits, "-" and "_". Also the container name and the domain &lt;name&gt;.local.</span>
      </div>
      <div class="form-grid">
        <div class="field"><label for="new-odoo">Odoo image</label><select id="new-odoo">${options(versions.odoo)}</select></div>
        <div class="field"><label for="new-db">PostgreSQL image</label><select id="new-db">${options(versions.db)}</select></div>
      </div>

      <h4 class="stack-20">Odoo database</h4>
      <p class="hint stack-12 measure-narrow">dooext starts the stack and installs this database for you, so "Open Site" lands on a login page. These are the credentials you sign in with. Country is required by Odoo.</p>
      <div class="form-grid">
        <div class="field"><label for="new-login">Admin login</label><input id="new-login" value="admin" autocomplete="off" /></div>
        <div class="field"><label for="new-password">Admin password</label><input id="new-password" type="text" value="admin" autocomplete="off" /></div>
        <div class="field"><label for="new-country">Country</label><select id="new-country">${countryOptions()}</select></div>
        <div class="field"><label for="new-dbname">Database name</label><input id="new-dbname" placeholder="same as the project name" autocomplete="off" /></div>
      </div>
      <label class="checkbox"><input type="checkbox" id="new-start" checked /> Start it and create the database now (1-2 min the first time)</label>
      <span class="hint" id="new-progress" data-progress></span>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="do-create">Create</button>`,
  });
  const input = document.getElementById('new-name');
  const targetSelect = document.getElementById('new-target');
  const remoteDirField = document.getElementById('new-remote-dir-field');
  targetSelect.addEventListener('change', () => {
    remoteDirField.hidden = !targetSelect.value;
    // Use the folder that server was configured with: /srv/dooext is only a
    // guess, and on most Ubuntu images /srv belongs to root.
    const chosen = (state.servers || []).find((entry) => entry.id === targetSelect.value);
    document.getElementById('new-remote-dir').value = chosen ? chosen.remoteDir : '';
  });
  input.focus();
  document.querySelector('.panel footer [data-close]').addEventListener('click', closeModal);
  const submit = async () => {
    const button = document.getElementById('do-create');
    const progress = document.getElementById('new-progress');
    const name = input.value.trim();
    const odooLogin = document.getElementById('new-login').value.trim() || 'admin';
    const odooPassword = document.getElementById('new-password').value || 'admin';
    const countryCode = document.getElementById('new-country').value;
    const start = document.getElementById('new-start').checked;
    if (button.disabled) return undefined;

    button.disabled = true;
    button.innerHTML = `<span class="spinner"></span> ${start ? 'Creating and starting…' : 'Creating…'}`;
    if (progress && start) progress.textContent = 'Starting the containers…';

    const result = await api.createProject({
      name,
      odooImage: document.getElementById('new-odoo').value,
      dbImage: document.getElementById('new-db').value,
      odooLogin,
      odooPassword,
      countryCode,
      odooDatabase: document.getElementById('new-dbname').value.trim() || undefined,
      serverId: targetSelect.value || undefined,
      remoteDir: targetSelect.value ? document.getElementById('new-remote-dir').value.trim() : undefined,
      start,
    });
    if (!result.ok) {
      button.disabled = false;
      button.textContent = 'Create';
      if (progress) progress.textContent = '';
      return toast(result.error, 'bad');
    }
    closeModal();
    state.selected = result.project.name;
    state.tab = 'overview';
    state.progress = null;
    toast(`Created ${result.project.name} on port ${result.project.httpPort}.`, 'ok');
    if (result.provision && result.provision.ok) {
      toast(`Database "${result.provision.database}" is ready — sign in as ${odooLogin} / ${odooPassword}.`, 'ok');
    } else if (result.provision && result.provision.error) {
      toast(`Project created, but the Odoo database could not be set up: ${result.provision.error} Use the Database tab to retry.`, 'warn');
    }
    (result.notes || []).forEach((note) => toast(note, 'info'));
    await refreshProjects();
    await refreshSite();
    return undefined;
  };
  document.getElementById('do-create').addEventListener('click', submit);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submit();
  });
}

/* ---------------- settings ---------------- */

/** The server whose facts the Settings screen shows: the chosen one, else the open one. */
function settingsServer() {
  const servers = state.servers || [];
  const wanted = state.settingsServer || state.server;
  return servers.find((server) => server.id === wanted) || servers[0] || null;
}

/**
 * One screen for the three kinds of setting there are: how the app behaves,
 * which servers it may drive, and what those servers actually are. Everything
 * that used to be a dialog inside a dialog now lives here in order.
 */
function openSettings(options = {}) {
  if (options.server) state.settingsServer = options.server;
  state.view = 'settings';
  renderMain();
  loadSettingsFacts();
}

function renderSettingsMain() {
  const settings = (state.info && state.info.settings) || {};
  const docker = (state.info && state.info.docker) || {};
  const servers = state.servers || [];
  const chosen = settingsServer();
  const facts = state.settingsFacts && state.settingsFacts.serverId === (chosen && chosen.id) ? state.settingsFacts : null;

  const serverTable = servers.length
    ? `<div class="table-wrap"><table class="grid" id="settings-servers">
        <thead><tr><th>Server</th><th>SSH</th><th>Stacks folder</th><th>Sudo</th><th></th></tr></thead>
        <tbody>${servers
          .map(
            (server) => `
          <tr>
            <td><span class="mono">${esc(server.label)}</span>${server.id === state.server ? '<span class="chip ok">open</span>' : ''}</td>
            <td><span class="text mono">${esc(server.user)}@${esc(server.host)}:${esc(server.port)}</span><span class="row-note">${esc(server.identityFile ? server.identityFile.split(/[\\/]/).pop() : 'ssh default key')}</span></td>
            <td><span class="text mono">${esc(server.remoteDir || '—')}</span></td>
            <td>${server.hasSudoPassword ? '<span class="chip ok">saved</span>' : '<span class="chip warn">none</span>'}</td>
            <td class="row-actions">
              <button class="btn" data-set="open-server" data-id="${esc(server.id)}">Open</button>
              <button class="btn" data-set="test-server" data-id="${esc(server.id)}">Test</button>
              <button class="btn" data-set="edit-server" data-id="${esc(server.id)}">Edit</button>
              <button class="btn danger" data-set="remove-server" data-id="${esc(server.id)}">Remove</button>
            </td>
          </tr>`,
          )
          .join('')}</tbody>
      </table></div>`
    : '<p class="busy">No servers yet. Add the Ubuntu machine that runs your Odoo stacks.</p>';

  els.main.innerHTML = `
    <div class="header">
      <h2>Settings</h2>
      <span class="chip">${servers.length} server${servers.length === 1 ? '' : 's'}</span>
      <span class="spacer"></span>
      <button class="btn" data-set="close">Close</button>
    </div>

    <h3 class="section-title">Application</h3>
    <div class="rows">
      <div class="label">Projects folder</div>
      <div class="value"><span class="text mono">${esc(settings.appsRoot || '—')}</span><span class="row-actions"><button class="btn" data-set="change-root">Change…</button><button class="btn" data-set="open-root">Open folder</button></span></div>
      <div class="label">Settings file</div>
      <div class="value"><span class="text mono">${esc(settings.configPath || '—')}</span></div>
      <div class="label">Local Docker</div>
      <div class="value"><span class="chip ${docker.ok ? 'ok' : 'bad'}" title="${esc(docker.ok ? `server ${docker.serverVersion}` : docker.error || 'unavailable')}">${esc(docker.ok ? `server ${docker.serverVersion}` : 'not reachable')}</span><span class="chip">${esc(docker.compose || 'compose not found')}</span>${docker.ok ? '' : `<span class="row-note">${esc((docker.error || '').split('.')[0])}</span>`}</div>
    </div>

    <h3 class="section-title">Servers <span class="chip">${servers.length}</span></h3>
    <p class="busy stack-10">Remote applications run on these machines through the OpenSSH client that ships with Windows. Sign-in is by key; a sudo password, if you save one, is encrypted by Windows.</p>
    ${state.serverForm ? serverFormBody(serverFormExisting()) : ''}
    ${serverTable}
    ${
      state.serverForm
        ? ''
        : '<div class="logs-bar mt-12"><button class="btn primary" data-set="add-server">Add server</button></div>'
    }

    <h3 class="section-title">Server facts</h3>
    ${
      chosen
        ? `<div class="logs-bar">
            <select id="settings-server">${servers.map((server) => `<option value="${esc(server.id)}"${server.id === chosen.id ? ' selected' : ''}>${esc(server.label)} — ${esc(server.user)}@${esc(server.host)}</option>`).join('')}</select>
            <button class="btn" data-set="facts-refresh">Refresh</button>
            <button class="btn" data-set="open-server" data-id="${esc(chosen.id)}">Open this server</button>
            <span class="busy">${facts && facts.pending ? 'Reading…' : ''}</span>
          </div>
          ${settingsFactsBody(facts)}`
        : '<p class="busy">Add a server and its facts show up here.</p>'
    }`;

  wireSettings();
}

/** The read-only half of the System tab: what this machine is, not what it does. */
function settingsFactsBody(result) {
  if (!result) return '<p class="busy"><span class="spinner"></span> Asking the server…</p>';
  if (result.pending) return '<p class="busy"><span class="spinner"></span> Asking the server…</p>';
  if (!result.ok) return `<div class="notice bad"><p>${esc(result.error || 'The server did not answer.')}</p></div>`;

  const facts = result.facts || {};
  const memory = facts.memory || {};
  const used = Math.max(0, (memory.total || 0) - (memory.available || 0));
  const uptime = facts.uptimeSeconds
    ? `${Math.floor(facts.uptimeSeconds / 86400)}d ${Math.floor((facts.uptimeSeconds % 86400) / 3600)}h ${Math.floor((facts.uptimeSeconds % 3600) / 60)}m`
    : '—';

  return `
    <div class="rows">
      <div class="label">Hostname</div>
      <div class="value"><span class="text mono">${esc(facts.hostname || '—')}</span>${facts.fqdn && facts.fqdn !== facts.hostname ? `<span class="chip">${esc(facts.fqdn)}</span>` : ''}</div>
      <div class="label">System</div>
      <div class="value"><span class="text">${esc((facts.os && facts.os.name) || '—')}</span><span class="chip">${esc(facts.arch || '')}</span></div>
      <div class="label">Kernel</div>
      <div class="value"><span class="text mono">${esc(facts.kernel || '—')}</span></div>
      <div class="label">Hardware</div>
      <div class="value"><span class="text">${esc(facts.hardware || '—')}</span></div>
      <div class="label">CPU</div>
      <div class="value"><span class="text">${esc((facts.cpu && facts.cpu.model) || '—')}</span><span class="chip">${esc(String((facts.cpu && facts.cpu.cores) || '?'))} cores</span>${(facts.load || []).length ? `<span class="chip">load ${esc(facts.load.join(' '))}</span>` : ''}</div>
      <div class="label">Memory</div>
      <div class="value"><span class="text mono">${used ? `${humanBytes(used)} used of ${humanBytes(memory.total)}` : '—'}</span></div>
      <div class="label">Time zone</div>
      <div class="value"><span class="text mono">${esc(facts.timezone || '—')}</span><span class="chip ${facts.ntp ? 'ok' : 'warn'}">${facts.ntp ? 'clock synced' : 'no NTP'}</span></div>
      <div class="label">Uptime</div>
      <div class="value"><span class="text">${esc(uptime)}</span>${facts.bootedAt ? `<span class="row-note">booted ${esc(facts.bootedAt)}</span>` : ''}</div>
    </div>`;
}

function wireSettings() {
  els.main.querySelectorAll('[data-set]').forEach((node) => node.addEventListener('click', () => onSettingsAction(node.dataset.set, node)));
  const picker = els.main.querySelector('#settings-server');
  if (picker) {
    picker.addEventListener('change', () => {
      state.settingsServer = picker.value;
      state.settingsFacts = null;
      renderMain();
      loadSettingsFacts();
    });
  }
}

async function loadSettingsFacts() {
  const server = settingsServer();
  if (!server) {
    state.settingsFacts = null;
    renderMain();
    return;
  }
  state.settingsFacts = { serverId: server.id, pending: true };
  renderMain();
  const result = await api.serverSystemFacts(server.id);
  // The user may have left the screen while this was in flight.
  if (state.view !== 'settings') return;
  state.settingsFacts = { serverId: server.id, ...result };
  renderMain();
}

async function onSettingsAction(action, trigger) {
  const id = trigger && trigger.dataset.id;

  if (action === 'close') {
    state.view = 'app';
    state.serverForm = null;
    renderMain();
    return;
  }

  if (action === 'change-root') {
    const result = await api.chooseAppsRoot();
    if (result.canceled) return;
    if (!result.ok) return toast(result.error, 'bad');
    state.info = { ...(state.info || {}), settings: { ...((state.info && state.info.settings) || {}), ...result.settings } };
    await refreshProjects(false);
    renderMain();
    return;
  }

  if (action === 'open-root') {
    const result = await api.openRoot();
    if (!result.ok) toast(result.error, 'bad');
    return;
  }

  if (action === 'add-server') return openServerForm(null);
  if (action === 'edit-server') return openServerForm(id);
  if (action === 'server-cancel') {
    state.serverForm = null;
    renderMain();
    return;
  }
  if (action === 'server-test') return testServerForm(trigger);
  if (action === 'server-save') return saveServerForm();
  if (action === 'server-forget-sudo') return forgetServerSudo(serverFormExisting());
  if (action === 'server-browse') {
    const root = els.main.querySelector('#server-form');
    const result = await api.browseKey();
    if (result.ok && result.path && root) root.querySelector('#srv-key').value = result.path;
    return;
  }
  if (action === 'test-server') return testServer(id, trigger);
  if (action === 'remove-server') return removeServer(id);
  if (action === 'open-server') return selectServer(id || (settingsServer() && settingsServer().id));

  if (action === 'facts-refresh') {
    state.settingsFacts = null;
    return loadSettingsFacts();
  }
  return undefined;
}

/** The netplan editor's text, with the file it belongs to. */
function netplanDraft(file) {
  const path = String(file || '');
  const area = els.main.querySelector('#netplan-text');
  if (!path || !area) return null;
  return { file: path, content: area.value };
}

/* ---------------- servers ---------------- */

async function testServer(id, node) {
  const label = node.textContent;
  node.disabled = true;
  node.textContent = 'Testing…';
  const result = await api.testServer(id);
  node.disabled = false;
  node.textContent = label;
  if (!result.ok) return toast(result.error, 'bad');
  if (!result.compose) return toast(`Signed in as ${result.user}, but the docker-compose plugin is missing on that server.`, 'warn');
  return toast(`Signed in as ${result.user}. Docker ${result.docker || 'ok'}, ${result.compose}.`, 'ok');
}

async function removeServer(id) {
  const result = await api.removeServer(id);
  if (!result.ok) return toast(result.error, 'bad');
  state.servers = result.servers || [];
  if (state.server === id) state.server = null;
  renderServers();
  toast('Server removed.', 'ok');
  return openSettings();
}

/** The add/edit server form, rendered in the page instead of in a dialog. */
function serverFormBody(existing) {
  return `
    <div class="server-form" id="server-form">
      <div class="server-form-head">
        <strong>${existing ? `Edit ${esc(existing.label)}` : 'Add a server'}</strong>
        <span class="row-note">Sign-in is by key: a password typed here is used once to install that key, and a saved sudo password is encrypted by Windows.</span>
      </div>
      <div class="form-grid">
        <div class="field"><label for="srv-label">Name</label><input id="srv-label" value="${esc(existing ? existing.label : '')}" placeholder="ubuntu-odoo" autocomplete="off" /></div>
        <div class="field"><label for="srv-host">Host or IP</label><input id="srv-host" value="${esc(existing ? existing.host : '')}" placeholder="203.0.113.10" autocomplete="off" /></div>
        <div class="field"><label for="srv-port">SSH port</label><input id="srv-port" value="${esc(existing ? existing.port : 22)}" autocomplete="off" /></div>
        <div class="field"><label for="srv-user">User</label><input id="srv-user" value="${esc(existing ? existing.user : 'ubuntu')}" autocomplete="off" /></div>
        <div class="field"><label for="srv-dir">Folder for stacks</label><input id="srv-dir" value="${esc(existing ? existing.remoteDir : '/srv/dooext')}" autocomplete="off" /></div>
        <div class="field">
          <label for="srv-key">Private key file</label>
          <div class="field-row">
            <input id="srv-key" value="${esc(existing ? existing.identityFile : '')}" placeholder="%USERPROFILE%\\.ssh\\id_ed25519" autocomplete="off" />
            <button class="btn" data-set="server-browse">Browse…</button>
          </div>
          <span class="hint">Leave empty to use the key ssh.exe finds on its own.</span>
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="srv-password">Or the password (used once)</label>
          <input id="srv-password" type="password" placeholder="install a key instead of typing it every time" autocomplete="new-password" />
          <span class="hint">dooext signs in once, adds its own public key to ~/.ssh/authorized_keys, then forgets the password.</span>
        </div>
        <div class="field">
          <label for="srv-sudo">Sudo password (saved, encrypted)</label>
          <input id="srv-sudo" type="password" placeholder="${existing && existing.hasSudoPassword ? 'a password is saved — type a new one to replace it' : 'for services, firewall, packages and the console'}" autocomplete="new-password" />
          <span class="hint">Encrypted by Windows in dooext's settings, used only for sudo on this server. Leave empty to keep a saved one.</span>
          ${existing && existing.hasSudoPassword ? '<button class="btn" data-set="server-forget-sudo">Forget saved sudo password</button>' : ''}
        </div>
      </div>
      <div class="server-form-foot">
        <span class="busy" id="srv-status"></span>
        <span class="spacer"></span>
        <button class="btn" data-set="server-test">Test</button>
        <button class="btn" data-set="server-cancel">Cancel</button>
        <button class="btn primary" data-set="server-save">Save</button>
      </div>
    </div>`;
}

function openServerForm(id) {
  state.serverForm = { id: id || null };
  state.view = 'settings';
  renderMain();
  const first = els.main.querySelector('#srv-label');
  if (first) first.focus();
}

/** The server being edited, or null while adding a new one. */
function serverFormExisting() {
  if (!state.serverForm || !state.serverForm.id) return null;
  return (state.servers || []).find((server) => server.id === state.serverForm.id) || null;
}

function serverFormFields(root) {
  const read = (selector) => {
    const node = root.querySelector(selector);
    return node ? node.value.trim() : '';
  };
  return {
    id: state.serverForm && state.serverForm.id ? state.serverForm.id : undefined,
    label: read('#srv-label'),
    host: read('#srv-host'),
    port: Number(read('#srv-port') || 22),
    user: read('#srv-user'),
    remoteDir: read('#srv-dir'),
    identityFile: read('#srv-key'),
  };
}

/** Closing the form re-reads the facts, since the server it describes may have changed. */
function closeServerForm() {
  state.serverForm = null;
  state.settingsFacts = null;
  renderMain();
  loadSettingsFacts();
}

async function testServerForm(trigger) {
  const root = els.main.querySelector('#server-form');
  if (!root) return undefined;
  const status = root.querySelector('#srv-status');
  trigger.disabled = true;
  status.textContent = 'Connecting…';
  const result = await api.testServer(serverFormFields(root));
  trigger.disabled = false;
  status.textContent = '';
  if (!result.ok) return toast(result.error, 'bad');
  return toast(`Signed in as ${result.user}. Docker ${result.docker || 'found'}${result.compose ? `, ${result.compose}` : ' (compose plugin missing)'}.`, result.compose ? 'ok' : 'warn');
}

async function saveServerForm() {
  const root = els.main.querySelector('#server-form');
  if (!root) return undefined;
  const button = root.querySelector('[data-set="server-save"]');
  const status = root.querySelector('#srv-status');
  const payload = serverFormFields(root);
  const password = root.querySelector('#srv-password').value;

  button.disabled = true;
  let saved = null;

  if (password) {
    status.textContent = 'Signing in with the password to install a key…';
    const installed = await api.installServerKey({ ...payload, password });
    status.textContent = '';
    button.disabled = false;
    if (!installed.ok) return toast(installed.error, 'bad');
    saved = installed.server;
    state.servers = installed.servers || [];
    toast(`Installed a key on ${payload.host} — the password was not stored.`, 'ok');
  } else {
    const result = await api.saveServer(payload);
    button.disabled = false;
    if (!result.ok) return toast(result.error, 'bad');
    saved = result.server;
    state.servers = result.servers || [];
  }

  const sudoPassword = root.querySelector('#srv-sudo').value;
  if (saved && sudoPassword) {
    const stored = await api.setSudoPassword({ id: saved.id, password: sudoPassword });
    if (!stored.ok) toast(stored.error, 'bad');
    else {
      state.servers = stored.servers || state.servers;
      toast('Saved the sudo password for this server.', 'ok');
    }
  }

  renderServers();
  closeServerForm();
  if (saved) return toast(`Saved ${saved.label}.`, 'ok');
  return undefined;
}

async function forgetServerSudo(existing) {
  if (!existing) return undefined;
  const result = await api.setSudoPassword({ id: existing.id, password: '' });
  if (!result.ok) return toast(result.error, 'bad');
  state.servers = result.servers || state.servers;
  renderServers();
  toast('Forgot the saved sudo password.', 'ok');
  return closeServerForm();
}

/* ---------------- server management ---------------- */

const SERVER_TABS = ['overview', 'system', 'services', 'processes', 'users', 'docker', 'network', 'storage', 'packages', 'backups', 'logs', 'files', 'terminal', 'console'];

// The sub-sidebar is narrow, so the few labels the ids get wrong are spelled out.
const SERVER_TAB_LABELS = { overview: 'Overview', system: 'System', services: 'Services', processes: 'Processes', users: 'Users', docker: 'Docker', network: 'Network', storage: 'Storage', packages: 'Packages', backups: 'Backups', logs: 'Logs', files: 'Files', terminal: 'Terminal', console: 'Console' };

// Fourteen items in one list is a wall; the groups say what kind of work each is.
const SERVER_TAB_GROUPS = [
  { label: 'This server', tabs: ['overview', 'system'] },
  { label: 'Running here', tabs: ['services', 'processes', 'users', 'docker'] },
  { label: 'Network and data', tabs: ['network', 'storage'] },
  { label: 'Maintenance', tabs: ['packages', 'backups', 'logs'] },
  { label: 'Hands on', tabs: ['files', 'terminal', 'console'] },
];

function humanBytes(bytes) {
  const value = Number(bytes) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${index === 0 || size >= 10 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}

function humanDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function selectedServer() {
  return (state.servers || []).find((server) => server.id === state.server) || null;
}

function renderServers() {
  const servers = state.servers || [];
  els.serversLabel.hidden = !servers.length;
  els.serverList.innerHTML = '';
  servers.forEach((server) => {
    const button = document.createElement('button');
    button.type = 'button';
    const active = state.server === server.id;
    button.className = `project-item${active ? ' active' : ''}`;
    button.title = `${server.user}@${server.host}:${server.port}`;
    if (active) button.setAttribute('aria-current', 'true');
    // The rail has no room for names, so the initial stands in for one. The
    // ping mark answers "is it reachable and how fast" without opening it.
    const ping = state.serverPing[server.id];
    button.innerHTML = `<span class="rail-mark">${esc(server.label.slice(0, 1).toUpperCase())}</span><span class="label">${esc(server.label)}</span><span class="server-ping ${
      !ping ? 'unknown' : ping.ok ? 'on' : 'off'
    }" data-ping="${esc(server.id)}" title="${
      !ping ? 'Not checked yet' : ping.ok ? `Answers in ${ping.ms} ms` : esc(ping.error || 'Not reachable')
    }" aria-label="${
      !ping ? 'Not checked yet' : ping.ok ? `Answers in ${ping.ms} milliseconds` : 'Not reachable'
    }"></span><span class="badge">ssh</span>`;
    button.addEventListener('click', () => selectServer(server.id));
    // One column holds every nav row: the server is a row, and its sections
    // sit indented under it while it is the one on screen.
    const group = document.createElement('div');
    group.className = 'server-group';
    group.append(button);
    if (active) group.append(serverSections());
    els.serverList.append(group);
  });
}

/** The open server's sections, in the same column as every other nav row. */
function serverSections() {
  const list = document.createElement('div');
  list.className = 'server-sections';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'Sections of this server');
  SERVER_TAB_GROUPS.forEach((group) => {
    const caption = document.createElement('p');
    caption.className = 'server-sub-label';
    caption.textContent = group.label;
    list.append(caption);
    group.tabs.forEach((id) => {
      const label = SERVER_TAB_LABELS[id] || id.charAt(0).toUpperCase() + id.slice(1);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `server-tab${state.serverTab === id ? ' active' : ''}`;
      button.dataset.stab = id;
      button.title = label;
      button.textContent = label;
      if (state.serverTab === id) button.setAttribute('aria-current', 'page');
      list.append(button);
    });
  });
  return list;
}

/**
 * One cheap `true` per server, so the sidebar can show a dot and a latency
 * instead of a status that only exists after a manual read. Never blocks the
 * interface: the marks fill in as the answers arrive.
 */
async function pingServers() {
  const servers = state.servers || [];
  await Promise.all(
    servers.map(async (server) => {
      const result = await api.serverPing(server.id);
      state.serverPing[server.id] = result.ok ? { ok: true, ms: result.ms, at: Date.now() } : { ok: false, error: result.error, at: Date.now() };
      const mark = els.serverList.querySelector(`[data-ping="${server.id}"]`);
      if (!mark) return;
      mark.className = `server-ping ${result.ok ? 'on' : 'off'}`;
      mark.title = result.ok ? `Answers in ${result.ms} ms` : result.error || 'Not reachable';
      mark.setAttribute('aria-label', result.ok ? `Answers in ${result.ms} milliseconds` : 'Not reachable');
    }),
  );
}

async function selectServer(id) {
  state.view = 'app';
  const changed = state.server !== id;
  state.server = id;
  renderServers();
  startServerTicker();
  if (changed) {
    stopJournalFollow();
    closeTerminal();
    state.serverTab = 'overview';
    state.serverData = {};
    state.serviceFilter = '';
    state.processFilter = '';
    state.userFilter = '';
    state.storageUsage = null;
    state.serverFiles = freshServerFiles();
    state.console = { command: '', sudo: false, output: '', busy: false };
  }
  renderMain();
  await loadServerTab();
}

/**
 * The journal is a snapshot, so "following" it means asking again every few
 * seconds and repainting only the text: the rest of the pane keeps its scroll
 * position and its filters. Pausing stops the asking, which is cheaper than
 * freezing a stream and is what "pause" means when you are reading it.
 */
// How old a tab's answer is, in the words a person would use.
function staleCaption(tab) {
  const at = state.serverReadAt[tab];
  if (!at) return '';
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 5) return 'Read just now';
  if (seconds < 90) return `Read ${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `Read ${minutes} min ago`;
  return `Read ${Math.round(minutes / 60)}h ago`;
}

/** Tabs that hold a live process (a shell, a log tail, a file browser) never auto-read. */
function autoEligible(tab) {
  return !['terminal', 'console', 'files'].includes(tab);
}

const SERVER_AUTO_MS = 15000;

function stopServerTicker() {
  if (state.serverTicker) {
    clearInterval(state.serverTicker);
    state.serverTicker = null;
  }
}

/**
 * One five-second ticker per open server view: it keeps the "Read 20s ago"
 * caption honest, and re-reads the tab when the user turned Auto on. Refreshing
 * silently on a timer is opt-in, because every read is a login on the server.
 */
function startServerTicker() {
  stopServerTicker();
  state.serverTicker = setInterval(() => {
    if (!state.server) {
      stopServerTicker();
      return;
    }
    const tab = state.serverTab;
    const caption = els.main.querySelector('#tab-read-at');
    if (caption) caption.textContent = staleCaption(tab);

    if (!state.serverAuto.has(tab) || !els.panel.hidden) return;
    if (state.serverBusy.has(`${tab}:pending`)) return;
    const at = state.serverReadAt[tab] || 0;
    if (Date.now() - at < SERVER_AUTO_MS) return;
    loadServerTab();
  }, 5000);
}

function stopJournalFollow() {
  if (state.journalTimer) {
    clearTimeout(state.journalTimer);
    state.journalTimer = null;
  }
}

function startJournalFollow() {
  stopJournalFollow();
  if (!state.journal.follow || state.journal.paused) return;
  state.journalTimer = setTimeout(async () => {
    state.journalTimer = null;
    if (!state.journal.follow || state.journal.paused) return;
    if (!state.server || state.serverTab !== 'logs') {
      state.journal.follow = false;
      return;
    }
    await refreshJournal();
    startJournalFollow();
  }, 4000);
}

async function refreshJournal() {
  const server = selectedServer();
  if (!server || state.serverTab !== 'logs') return;
  const result = await api.serverLogs(server.id, {
    priority: state.journal.priority,
    unit: state.journal.unit,
    boot: state.journal.boot,
    lines: state.journal.lines,
    since: state.journal.since,
  });
  if (!result || !result.ok) return;
  state.serverData.logs = result;

  const box = els.main.querySelector('.logs');
  const pre = els.main.querySelector('#log-text');
  const caption = els.main.querySelector('#log-caption');
  if (!pre) return;
  const shown = journalLines(result.text, state.journal.filter) || 'The journal has no lines for this filter.';
  if (pre.textContent !== shown) {
    const atBottom = !box || box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
    pre.textContent = shown;
    if (atBottom && box) box.scrollTop = box.scrollHeight;
  }
  if (caption) {
    caption.textContent = journalCaption(state.journal, result, shown.split(/\r?\n/).length, false);
  }
}

async function loadServerTab() {
  const server = selectedServer();
  if (!server) return;
  const tab = state.serverTab;
  if (tab === 'console') return;
  // The terminal opens its own ssh channel when it is mounted, not on a read.
  if (tab === 'terminal') return;
  if (tab === 'files') {
    await loadServerFiles(server);
    return;
  }

  const key = `${tab}:pending`;
  if (state.serverBusy.has(key)) {
    state.serverDirty.add(tab);
    return;
  }
  state.serverBusy.add(key);
  state.jobTab = tab;
  delete state.serverData[`${tab}:error`];
  renderMain();

  let result = { ok: false, error: 'Unknown tab.' };
  try {
    if (tab === 'overview') {
      result = await api.serverOverview(server.id);
    } else if (tab === 'system') {
      result = await api.serverSystemFacts(server.id);
    } else if (tab === 'processes') {
      result = await api.serverProcesses(server.id);
    } else if (tab === 'users') {
      result = await api.serverAccounts(server.id);
    } else if (tab === 'services') {
      result = await api.serverServices(server.id);
    } else if (tab === 'docker') {
      const [info, list, store] = await Promise.all([
        api.serverOverview(server.id),
        api.serverContainers(server.id),
        api.serverDockerStore(server.id),
      ]);
      result = info.ok
        ? {
            ok: true,
            ...info,
            containers: list.ok ? list.containers : null,
            containerError: list.ok ? null : list.error,
            store: store.ok ? store : null,
            storeError: store.ok ? null : store.error,
          }
        : info;
    } else if (tab === 'backups') {
      const [sources, list] = await Promise.all([api.serverBackupSources(server.id), api.serverBackupList(server.id)]);
      // A Docker that is down must not hide backup files that already exist.
      result = {
        ok: true,
        sources: sources.ok ? sources : { ok: false, error: sources.error, databases: [], folders: [] },
        list: list.ok ? list : { ok: false, error: list.error, entries: [], totalSize: '0B' },
      };
    } else if (tab === 'network') {
      result = await api.serverNetwork(server.id);
    } else if (tab === 'storage') {
      result = await api.serverStorage(server.id);
    } else if (tab === 'logs') {
      result = await api.serverLogs(server.id, {
        priority: state.journal.priority,
        unit: state.journal.unit,
        boot: state.journal.boot,
        lines: state.journal.lines,
        since: state.journal.since,
      });
    } else if (tab === 'packages') {
      result = await api.serverPackages(server.id);
    }
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }

  state.serverBusy.delete(key);
  if (result && result.ok) state.serverReadAt[tab] = Date.now();
  if (tab === 'logs' && state.journal.follow) startJournalFollow();
  // A filter changed while this read was in flight: run it again with the new
  // one rather than leaving the tab showing the old answer.
  if (state.serverDirty.delete(tab) && state.server && state.serverTab === tab) {
    loadServerTab();
    return;
  }
  if (result && result.ok) state.serverData[tab] = result;
  else state.serverData[`${tab}:error`] = (result && result.error) || 'The server did not answer.';
  if (state.server && state.serverTab === tab) renderMain();
}

/**
 * Switch the open server's section. The section rows live in the single nav
 * column now, so this repaints the column as well as the pane.
 */
function selectServerTab(id) {
  if (!id) return;
  if (state.serverTab === 'terminal' && id !== 'terminal') closeTerminal();
  state.serverTab = id;
  // A follow loop belongs to the tab that started it, never to the next one.
  stopJournalFollow();
  renderServers();
  renderMain();
  loadServerTab();
}

function renderServerMain() {
  const server = selectedServer();
  if (!server) {
    state.server = null;
    renderMain();
    return;
  }
  const tab = state.serverTab;
  const pending = state.serverBusy.has(`${tab}:pending`);

  renderRegion(
    els.main,
    `
    <div class="header">
      <div class="title-block">
        <nav class="crumbs" aria-label="Breadcrumb">
          <button type="button" class="crumb" data-sact="close">Servers</button>
          <span class="sep" aria-hidden="true">/</span>
          <span class="crumb current" aria-current="page">${esc(SERVER_TAB_LABELS[tab] || tab)}</span>
        </nav>
        <h2>${esc(server.label)}</h2>
      </div>
      <span class="chip">${esc(server.user)}@${esc(server.host)}:${esc(server.port)}</span>
      <span class="spacer"></span>
      <span class="busy" id="tab-read-at" title="When this tab last read from the server">${esc(staleCaption(tab))}</span>
      <span class="busy" data-progress></span>
      ${
        autoEligible(tab)
          ? `<button class="btn${state.serverAuto.has(tab) ? ' primary' : ''}" data-sact="tab-auto" title="Read this tab again every 15 seconds">${
              state.serverAuto.has(tab) ? 'Auto on' : 'Auto'
            }</button>`
          : ''
      }
      <button class="btn" data-sact="refresh" ${pending ? 'disabled' : ''}>${pending ? '<span class="spinner"></span> Reading' : `${icon('refresh')} Refresh`}</button>
      <button class="btn" data-sact="close">Close</button>
    </div>

    <div class="job-strip" id="job-strip" hidden></div>

    <div class="server-pane${pending && state.serverData[tab] ? ' is-refreshing' : ''}" id="server-body">${renderServerBody(server, tab)}</div>`,
  );

  wireServerInputs();
  renderJobStrip();
}

function renderServerBody(server, tab) {
  if (tab === 'console') return serverConsoleBody(server);
  if (tab === 'files') return serverFilesBody(server);
  if (tab === 'terminal') return serverTerminalBody(server);

  const data = state.serverData || {};
  const error = data[`${tab}:error`];
  if (error) {
    return `
      <div class="notice bad">
        <h3>${esc(server.label)} did not answer</h3>
        <p>${esc(error)}</p>
        <div class="actions"><button class="btn" data-sact="refresh">Try again</button><button class="btn" data-sact="settings-servers">Edit the server</button></div>
      </div>`;
  }
  if (!data[tab]) {
    // A skeleton in the shape of what is coming, instead of one line that
    // leaves the pane looking empty while the server answers.
    return `<div class="skeleton" aria-busy="true">
      <span class="sr-only">Reading from ${esc(server.host)}</span>
      <span class="skeleton-row w-70"></span><span class="skeleton-row w-92"></span>
      <span class="skeleton-row w-84"></span><span class="skeleton-row w-60"></span>
      <p class="busy row-center"><span class="spinner"></span> Asking ${esc(server.host)}…</p>
    </div>`;
  }
  if (tab === 'overview') return serverOverviewBody(data.overview);
  if (tab === 'system') return serverSystemBody(data.system);
  if (tab === 'processes') return serverProcessesBody(data.processes);
  if (tab === 'users') return serverUsersBody(data.users);
  if (tab === 'services') return serverServicesBody(data.services);
  if (tab === 'docker') return serverDockerBody(data.docker);
  if (tab === 'backups') return serverBackupsBody(data.backups);
  if (tab === 'network') return serverNetworkBody(data.network, server);
  if (tab === 'storage') return serverStorageBody(data.storage);
  if (tab === 'logs') return serverJournalBody(data.logs);
  return serverPackagesBody(data.packages);
}

function dockerRow(docker, compose) {
  if (!docker || !docker.installed) {
    return '<span class="chip bad">not installed</span><button class="btn primary" data-sact="install-docker">Install Docker Engine</button>';
  }
  // The daemon reports these under short keys; a chip nobody can read is worse
  // than no chip, so they are spelled out.
  const label = String(docker.clientLabel || 'client');
  const parts = [`<span class="chip ok">${esc(/^api$/i.test(label) ? 'API' : label)} ${esc(docker.client || '?')}</span>`];
  parts.push(docker.daemon ? `<span class="chip ok">daemon ${esc(docker.daemon)}</span>` : '<span class="chip bad">daemon not answering</span>');
  parts.push(
    compose && compose.installed
      ? `<span class="chip ok">compose ${esc(String(compose.version || '').replace(/^v/i, '') || 'installed')}</span>`
      : '<span class="chip warn">no compose plugin</span>',
  );
  if (!compose || !compose.installed) parts.push('<button class="btn" data-sact="install-docker">Add compose plugin</button>');

  // "Installed but the socket says permission denied" is a group problem, and
  // saying so saves a long hunt for a broken daemon.
  const note = !docker.daemon && docker.permissionDenied
    ? '<span class="row-note">This user is not in the docker group, so docker refuses it. On the server run <code>sudo usermod -aG docker &lt;user&gt;</code> and reconnect.</span>'
    : '';
  return parts.join(' ') + note;
}

function serverOverviewBody(result) {
  const o = (result && result.overview) || {};
  const memory = o.memory || { total: 0, used: 0 };
  const disk = o.disk;
  const firewall = o.firewall || { active: false, installed: false, rules: [] };
  const listeners = o.listeners || [];
  const memoryPercent = memory.total ? Math.round((memory.used / memory.total) * 100) : 0;
  const diskPercent = disk ? Number(String(disk.percent).replace('%', '')) || 0 : 0;

  return `
    <div class="rows">
      <div class="label">System</div>
      <div class="value">
        <span class="text">${esc(o.os ? o.os.pretty : '—')}</span>
        <span class="chip">kernel ${esc(o.kernel || '—')}</span>
        ${o.cpus ? `<span class="chip">${esc(o.cpus)} CPUs</span>` : ''}
        ${o.hostname ? `<span class="chip">${esc(o.hostname)}</span>` : ''}
      </div>

      <div class="label">Uptime</div>
      <div class="value">
        <span class="text">${esc(humanDuration(o.uptimeSeconds))}</span>
        ${o.load && o.load.length ? `<span class="chip">load ${esc(o.load.join(' / '))}</span>` : ''}
      </div>

      <div class="label">Memory</div>
      <div class="value">
        <span class="text">${esc(humanBytes(memory.used))} used of ${esc(humanBytes(memory.total))}</span>
        <span class="chip ${memoryPercent > 90 ? 'warn' : ''}">${memoryPercent}%</span>
      </div>

      <div class="label">Disk ${esc(disk ? disk.mount : '/')}</div>
      <div class="value">
        ${disk ? `<span class="text">${esc(humanBytes(disk.used))} used of ${esc(humanBytes(disk.total))}</span><span class="chip ${diskPercent > 85 ? 'warn' : ''}">${esc(disk.percent)}</span>` : '<span class="chip">not reported</span>'}
      </div>

      <div class="label">Docker</div>
      <div class="value">${dockerRow(o.docker, o.compose)}</div>

      <div class="label">Root access</div>
      <div class="value">
        ${o.sudo
          ? `<span class="chip ok">${o.sudoMode === 'password' ? 'using the saved sudo password' : 'password-less sudo'}</span><span class="busy">services, firewall and packages can be changed here</span>`
          : `<span class="chip warn">sudo wants a password</span><span class="busy">read-only until you save the sudo password in Settings → Servers${o.sudoError ? ` — ${esc(o.sudoError)}` : ''}</span>`}
      </div>

      <div class="label">Firewall</div>
      <div class="value">
        ${firewall.installed ? `<span class="chip ${firewall.active ? 'ok' : 'warn'}">ufw ${firewall.active ? 'active' : 'inactive'}</span><span class="chip">${firewall.rules.length} rules</span>` : '<span class="chip">ufw not installed</span>'}
      </div>

      <div class="label">Listening ports</div>
      <div class="value">
        ${listeners.length ? listeners.slice(0, 14).map((entry) => `<span class="chip">${esc(entry.port)}</span>`).join(' ') + (listeners.length > 14 ? ` <span class="chip">+${listeners.length - 14}</span>` : '') : '<span class="chip">none</span>'}
      </div>
    </div>`;
}

function serverSystemBody(result) {
  const facts = (result && result.facts) || {};
  const mem = facts.memory || {};
  const usedBytes = Math.max(0, (mem.total || 0) - (mem.available || 0));
  const uptime = facts.uptimeSeconds
    ? `${Math.floor(facts.uptimeSeconds / 86400)}d ${Math.floor((facts.uptimeSeconds % 86400) / 3600)}h ${Math.floor((facts.uptimeSeconds % 3600) / 60)}m`
    : '—';
  const zones = (facts.timezones || [])
    .map((zone) => `<option value="${esc(zone)}"${zone === facts.timezone ? ' selected' : ''}>${esc(zone)}</option>`)
    .join('');

  return `
    <div class="rows">
      <div class="label">Hostname</div>
      <div class="value"><span class="text mono">${esc(facts.hostname || '—')}</span>${
        facts.fqdn && facts.fqdn !== facts.hostname ? `<span class="chip">${esc(facts.fqdn)}</span>` : ''
      }</div>

      <div class="label">Change hostname</div>
      <div class="value">
        <input class="text-input" id="system-hostname" value="${esc(facts.hostname || '')}" autocomplete="off" spellcheck="false" />
        <button class="btn" data-sact="system-hostname">Apply</button>
      </div>

      <div class="label">Ubuntu version</div>
      <div class="value"><span class="text">${esc((facts.os && facts.os.name) || '—')}</span></div>

      <div class="label">Kernel</div>
      <div class="value"><span class="text mono">${esc(facts.kernel || '—')}</span><span class="chip">${esc(facts.arch || '')}</span></div>

      <div class="label">Hardware</div>
      <div class="value"><span class="text">${esc(facts.hardware || '—')}</span></div>

      <div class="label">CPU</div>
      <div class="value"><span class="text">${esc((facts.cpu && facts.cpu.model) || '—')}</span><span class="chip">${esc(String((facts.cpu && facts.cpu.cores) || '?'))} cores</span>${
        (facts.load || []).length ? `<span class="chip">load ${esc(facts.load.join(' '))}</span>` : ''
      }</div>

      <div class="label">Memory</div>
      <div class="value"><span class="text mono">${usedBytes ? `${humanBytes(usedBytes)} used of ${humanBytes(mem.total)}` : '—'}</span>${
        mem.available ? `<span class="chip">${humanBytes(mem.available)} available</span>` : ''
      }</div>

      <div class="label">Time zone</div>
      <div class="value">
        <select id="system-timezone">${zones || `<option value="${esc(facts.timezone || '')}">${esc(facts.timezone || '—')}</option>`}</select>
        <button class="btn" data-sact="system-timezone">Apply</button>
        <span class="chip${facts.ntp ? ' ok' : ' warn'}">${facts.ntp ? 'NTP on' : 'NTP off'}</span>
      </div>

      <div class="label">Local time</div>
      <div class="value"><span class="text mono">${esc(facts.localTime || '—')}</span></div>

      <div class="label">Uptime</div>
      <div class="value"><span class="text">${esc(uptime)}</span>${facts.bootedAt ? `<span class="chip">booted ${esc(facts.bootedAt)}</span>` : ''}</div>
    </div>

    <h3 class="mt-28">Power</h3>
    <p class="busy measure">Both actions stop every container and service on this server, and the connection drops immediately. dooext cannot tell you when the machine is back.</p>
    <div class="actions">
      <button class="btn" data-sact="power" data-do="reboot">Reboot server</button>
      <button class="btn danger" data-sact="power" data-do="shutdown">Shut down server</button>
    </div>`;
}

function serverProcessesBody(result) {
  const list = (result && result.processes) || [];
  return `
    <div class="logs-bar">
      <input class="text-input" id="process-filter" aria-label="Filter processes" placeholder="Filter by process name, user or command…" value="${esc(state.processFilter)}" autocomplete="off" spellcheck="false" />
      <button class="btn${state.processSort === 'cpu' ? ' primary' : ''}" data-sact="process-sort" data-sort="cpu">Sort by CPU</button>
      <button class="btn${state.processSort === 'mem' ? ' primary' : ''}" data-sact="process-sort" data-sort="mem">Sort by RAM</button>
      <span class="busy">${list.length}${result && result.total && result.total > list.length ? ` of ${result.total}` : ''} processes${
        result && result.load && result.load.length ? ` · load ${esc(result.load.join(' '))}` : ''
      }</span>
    </div>
    <div class="table-wrap">
      <table class="grid" id="process-table">
        <thead><tr><th>PID</th><th>Process</th><th>User</th><th>CPU</th><th>RAM</th><th>State / up</th><th></th></tr></thead>
        <tbody id="process-rows">${processRows(list, state.processFilter, state.processSort)}</tbody>
      </table>
    </div>`;
}

function processRows(list, filter, sort) {
  const needle = String(filter || '').trim().toLowerCase();
  const shown = (list || [])
    .filter(
      (proc) =>
        !needle ||
        proc.name.toLowerCase().includes(needle) ||
        proc.user.toLowerCase().includes(needle) ||
        (proc.command || '').toLowerCase().includes(needle),
    )
    .sort((a, b) => (sort === 'mem' ? b.rssKb - a.rssKb : b.cpu - a.cpu));
  if (!shown.length) return '<tr><td colspan="7" class="busy">No process matches that filter.</td></tr>';
  return shown
    .slice(0, 300)
    .map(
      (proc) => `
        <tr>
          <td class="mono">${proc.pid}</td>
          <td><span class="mono">${esc(proc.name)}</span><span class="row-note">${esc((proc.command || '').slice(0, 90))}</span></td>
          <td>${esc(proc.user)}</td>
          <td>${proc.cpu.toFixed(1)}%</td>
          <td>${humanBytes(proc.rssKb * 1024)}</td>
          <td><span class="chip${proc.state.startsWith('R') ? ' ok' : ''}">${esc(proc.state)}</span><span class="row-note">${esc(proc.elapsed)}</span></td>
          <td class="row-actions">
            <button class="btn" data-sact="process-signal" data-pid="${proc.pid}" data-signal="TERM">Stop</button>
            <button class="btn danger" data-sact="process-signal" data-pid="${proc.pid}" data-signal="KILL">Kill</button>
          </td>
        </tr>`,
    )
    .join('');
}

/* ---------------- accounts, groups and sudo ---------------- */

/** The account table's columns, each sortable by clicking its heading. */
const USER_COLUMNS = [
  ['name', 'Account', 24],
  ['uid', 'UID', 6],
  ['type', 'Type', 10],
  ['group', 'Primary group', 12],
  ['shell', 'Shell', 15],
  ['status', 'Status', 11],
];
const USER_ACTIONS_WIDTH = 22;

function sortHeader(key, label) {
  const active = state.userSort.key === key;
  const dir = state.userSort.dir;
  return `<th id="th-${key}" scope="col" aria-sort="${active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}"><button type="button" class="th-sort${
    active ? ' active' : ''
  }" data-sact="user-sort" data-key="${key}">${esc(label)}${
    active ? icon(dir === 'asc' ? 'arrow-up' : 'arrow-down', { size: 11 }) : ''
  }</button><span class="col-resize" role="separator" aria-orientation="vertical" tabindex="0" data-col="${key}" aria-label="Resize the ${esc(
    label,
  )} column" title="Drag to resize, double-click to reset"></span></th>`;
}

function serverUsersBody(result) {
  const data = result || {};
  const users = data.users || [];
  const groups = data.groups || [];
  const sudo = data.sudo || {};
  const validate = sudo.validate || {};
  const admins = users.filter((user) => user.sudo).length;

  // Accounts, groups and administrators were three long lists on one page; each
  // gets its own strip entry now, so the screen answers one question at a time.
  const panels = {
    users: `
      <div class="logs-bar">
        <input class="text-input" id="user-filter" aria-label="Filter accounts" placeholder="Filter accounts by name, uid, group or shell…" value="${esc(
          state.userFilter,
        )}" autocomplete="off" spellcheck="false" />
        <button class="btn primary" data-sact="user-create">Create user</button>
        <span class="spacer"></span>
        <button class="btn icon-only" data-sact="grid-density" title="${
          state.density === 'compact' ? 'Use comfortable rows' : 'Use compact rows'
        }" aria-label="${
          state.density === 'compact' ? 'Use comfortable rows' : 'Use compact rows'
        }" aria-pressed="${state.density === 'compact'}">${icon('menu')}</button>
        <span class="busy">Click a row for its full name, account type, groups and login details.</span>
      </div>
      <div class="table-wrap">
        <table class="grid" id="users-table" data-grid="users" data-density="${state.density}">
          ${gridColgroup('users', USER_COLUMNS, USER_ACTIONS_WIDTH)}
          <thead><tr>${USER_COLUMNS.map(([key, label]) =>
            sortHeader(key, label),
          ).join('')}<th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
          <tbody id="user-rows">${userRows(users, state.userFilter, data.whoami)}</tbody>
        </table>
      </div>`,
    groups: `
      <div class="logs-bar">
        <button class="btn primary" data-sact="group-create">Create group</button>
        <span class="busy">A group is a set of accounts that can share access to a file or a socket.</span>
      </div>
      <div class="table-wrap">
        <table class="grid" id="group-list">
          <thead><tr><th>Group</th><th>GID</th><th>Members</th><th></th></tr></thead>
          <tbody>${groupRows(groups)}</tbody>
        </table>
      </div>`,
    sudo: `
      <div class="logs-bar">
        <span class="chip ${validate.ok ? 'ok' : 'bad'}">${validate.ok ? 'sudoers valid' : 'sudoers problem'}</span>
        <button class="btn primary" data-sact="sudo-grant">Make an administrator</button>
        <button class="btn" data-sact="sudo-validate">Validate sudoers</button>
        <span class="busy">${(sudo.nopasswd || []).length ? `NOPASSWD: ${esc(sudo.nopasswd.join(', '))}` : 'no NOPASSWD rules'}</span>
      </div>
      <p class="busy stack-10 measure-wide">An administrator is an account in the ${esc(
        sudo.group || 'sudo',
      )} group, or one with its own entry in /etc/sudoers.d — which is why an account can be listed here without the group.</p>
      <div class="table-wrap">
        <table class="grid" id="sudo-list">
          <thead><tr><th>Account</th><th>Access</th><th></th></tr></thead>
          <tbody>${sudoRows(sudo.members || [], data.whoami)}</tbody>
        </table>
      </div>`,
  };

  const strip = subTabs('account', 'Accounts', [
    { id: 'users', label: 'Users', count: users.length },
    { id: 'groups', label: 'Groups', count: groups.length },
    { id: 'sudo', label: 'Administrators', count: (sudo.members || []).length },
  ]);

  return `
    <div class="logs-bar mb-2">
      <span class="busy">Accounts</span>
      <span class="chip">connected as ${esc(data.whoami || '?')}</span>
      <span class="chip ${data.sudoAvailable ? 'ok' : 'warn'}">${data.sudoAvailable ? 'root available' : 'no root — read only'}</span>
      <span class="chip">${admins} administrator${admins === 1 ? '' : 's'}</span>
      <span class="spacer"></span>
      ${data.sudoAvailable ? '' : '<span class="busy">Accounts cannot be changed without root.</span>'}
    </div>
    ${
      data.sudoAvailable
        ? ''
        : `<div class="notice warn"><h3>Changing accounts needs root</h3><p>${esc(data.sudoError || 'Save the sudo password for this server to enable it.')}</p></div>`
    }
    ${strip}
    ${panels[state.subnav.account] || panels.users}`;
}

/**
 * One account's own screen, laid out like Ubuntu's Settings → Users: the name
 * people see, whether the account is an administrator, the groups and login
 * details, and the actions that change them.
 *
 * Type changes reuse the membership the server already reports, so what the pane
 * shows is what a privilege check would answer, not a separate idea of
 * "administrator" invented here.
 */
function openUserPanel(server, name) {
  const data = state.serverData.users || {};
  const user = (data.users || []).find((item) => item.name === name);
  if (!user) return toast('That account is gone — refresh.', 'bad');

  const whoami = data.whoami || '';
  const self = name === whoami;
  const privileged = (data.sudo && data.sudo.members) || [];
  const isAdmin = Boolean(user.sudo) || privileged.includes(name);
  const locked = Boolean(user.locked) || user.status === 'locked';
  // The root account and the one this app dials with are not re-typed from
  // here: the first is the server's own business, the second would cut us off.
  const typeBlocked = self
    ? `This app is connected as ${name}; changing its type could cut that connection. Use another administrator account.`
    : name === 'root'
      ? 'The root account is managed on the server itself.'
      : user.system
        ? 'System accounts do not sign in, so they are never administrators.'
        : '';

  const groups = (data.groups || [])
    .filter((group) => group.name === user.primaryGroup || (group.members || []).includes(name))
    .map((group) => group.name);

  const dialog = modal({
    wide: true,
    title: user.gecos ? `${user.gecos}` : name,
    description: `${user.name} · uid ${user.uid} · ${user.home}`,
    body: `
      <div class="form-grid">
        <div class="field">
          <label for="user-gecos">Full name</label>
          <div class="field-row">
            <input id="user-gecos" value="${esc(user.gecos || '')}" placeholder="Shown at the login screen" autocomplete="off" spellcheck="false" />
            <button class="btn" id="user-save-gecos">Save</button>
          </div>
          <span class="hint">The name people see, not the login name.</span>
        </div>
        <div class="field">
          <label>Account type</label>
          <div class="segmented" role="group" aria-label="Account type">
            <button type="button" class="seg${isAdmin ? '' : ' active'}" data-user-type="standard"${typeBlocked ? ' disabled' : ''}>Standard</button>
            <button type="button" class="seg${isAdmin ? ' active' : ''}" data-user-type="admin"${typeBlocked ? ' disabled' : ''}>Administrator</button>
          </div>
          <span class="hint">${esc(
            typeBlocked || (isAdmin ? 'Can run commands as root.' : 'Cannot run commands as root.'),
          )}</span>
        </div>
      </div>

      <div class="rows mt-8">
        <div class="label">Username</div>
        <div class="value"><span class="mono">${esc(user.name)}</span>${self ? '<span class="chip">this app</span>' : ''}${
          user.system ? '<span class="chip">system account</span>' : ''
        }</div>

        <div class="label">Password</div>
        <div class="value"><span class="chip ${locked ? 'bad' : user.status === 'password set' ? 'ok' : ''}">${esc(
          user.status || 'unknown',
        )}</span>${locked ? '<span class="chip bad">locked</span>' : ''}</div>

        <div class="label">Groups</div>
        <div class="value">${
          groups.length
            ? groups.map((group) => `<span class="chip">${esc(group)}</span>`).join(' ')
            : '<span class="row-note">primary group only</span>'
        }</div>

        <div class="label">Home folder</div>
        <div class="value"><span class="mono">${esc(user.home || '—')}</span></div>

        <div class="label">Login shell</div>
        <div class="value"><span class="mono">${esc(user.shell || '—')}</span></div>

        <div class="label">Last login</div>
        <div class="value"><span>${esc(user.lastLogin || 'never')}</span></div>
      </div>
      <p class="busy stack-top-14">Password, SSH keys, locking and deleting live on their own screens, so a wrong click is hard to make.</p>
    `,
    footer: `<button class="btn" data-close>Close</button>
      <button class="btn" id="user-do-password">Change password…</button>
      <button class="btn" id="user-do-keys">SSH keys…</button>
      <button class="btn" id="user-do-lock">${locked ? 'Unlock account' : 'Lock account'}</button>
      <button class="btn danger" id="user-do-delete">Delete…</button>`,
  });

  dialog.querySelector('[data-close]').addEventListener('click', closeModal);

  dialog.querySelector('#user-save-gecos').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const input = dialog.querySelector('#user-gecos');
    const gecos = String((input && input.value) || '').trim();
    if (gecos === (user.gecos || '')) return toast('The name is unchanged.', 'warn');
    button.disabled = true;
    button.innerHTML = '<span class="spinner"></span> Saving';
    const result = await api.serverUpdateUser(server.id, { name, gecos });
    button.disabled = false;
    button.textContent = 'Save';
    if (!result.ok) return toast(result.error, 'bad');
    toast(`The full name is now ${gecos || name}.`, 'ok');
    closeModal();
    await loadServerTab();
    return undefined;
  });

  dialog.querySelectorAll('[data-user-type]').forEach((button) => {
    button.addEventListener('click', async () => {
      const wantsAdmin = button.dataset.userType === 'admin';
      if (wantsAdmin === isAdmin) return undefined;
      const confirm = modal({
        title: wantsAdmin ? `Make ${name} an administrator?` : `Make ${name} a standard account?`,
        description: wantsAdmin
          ? `${name} joins the administrator group and can run any command as root, including removing this account's own access.`
          : `${name} leaves the administrator group, and any /etc/sudoers.d/${name} file is removed, so it can no longer run commands as root.`,
        footer: `<button class="btn" data-close>Cancel</button><button class="btn ${
          wantsAdmin ? 'primary' : 'danger'
        }" id="do-user-type">${wantsAdmin ? 'Make administrator' : 'Make standard'}</button>`,
      });
      confirm.querySelector('[data-close]').addEventListener('click', () => {
        closeModal();
        openUserPanel(server, name);
      });
      confirm.querySelector('#do-user-type').addEventListener('click', async (event) => {
        const action = event.currentTarget;
        action.disabled = true;
        action.innerHTML = '<span class="spinner"></span> Applying';
        const result = wantsAdmin ? await api.serverGrantSudo(server.id, name) : await api.serverRevokeSudo(server.id, name);
        if (!result.ok) {
          action.disabled = false;
          action.textContent = wantsAdmin ? 'Make administrator' : 'Make standard';
          return toast(result.error, 'bad');
        }
        closeModal();
        await loadServerTab();
        // The reloaded list is the answer, not the reply: a change that did not
        // land used to close this panel with a cheerful toast while the account
        // could still run commands as root.
        const fresh = accountByName(name);
        if (fresh && Boolean(fresh.sudo) !== wantsAdmin) {
          return toast(
            `The server still reports ${name} as ${fresh.sudo ? 'an administrator' : 'a standard account'}. Check /etc/group on the server.`,
            'bad',
          );
        }
        if (result.already) {
          return toast(
            wantsAdmin ? `${name} already was an administrator.` : `${name} already had no administrator access.`,
            'ok',
          );
        }
        return toast(wantsAdmin ? `${name} is now an administrator.` : `${name} is now a standard account.`, 'ok');
      });
      return undefined;
    });
  });

  dialog
    .querySelector('#user-do-password')
    .addEventListener('click', () => onServerAction('user-password', { dataset: { name } }));
  dialog.querySelector('#user-do-keys').addEventListener('click', () => openKeysModal(server, name));
  dialog
    .querySelector('#user-do-lock')
    .addEventListener('click', () => onServerAction('user-lock', { dataset: { name, locked: locked ? '1' : '0' } }));
  dialog
    .querySelector('#user-do-delete')
    .addEventListener('click', () => onServerAction('user-delete', { dataset: { name } }));

  return undefined;
}

function accountByName(name) {
  const data = state.serverData.users;
  const users = (data && data.users) || [];
  return users.find((user) => user.name === name) || null;
}

/** How each sortable column reads a value out of an account. */
const USER_SORT_KEYS = {
  name: (user) => user.name,
  uid: (user) => user.uid,
  type: (user) => (user.sudo ? 0 : user.system ? 2 : 1),
  group: (user) => user.primaryGroup || '',
  shell: (user) => user.shell || '',
  status: (user) => user.status || '',
};

function sortUsers(users) {
  const { key, dir } = state.userSort;
  const read = USER_SORT_KEYS[key] || USER_SORT_KEYS.uid;
  const factor = dir === 'desc' ? -1 : 1;
  return [...users].sort((a, b) => {
    const left = read(a);
    const right = read(b);
    const order = left < right ? -1 : left > right ? 1 : 0;
    return order * factor || a.name.localeCompare(b.name);
  });
}

/** The secondary row actions, which now live behind one menu button. */
function userActions(user, self, locked) {
  const name = esc(user.name);
  const items = [
    `<button class="btn" role="menuitem" data-sact="user-edit" data-name="${name}">Edit details</button>`,
    `<button class="btn" role="menuitem" data-sact="user-password" data-name="${name}">Change password…</button>`,
    `<button class="btn" role="menuitem" data-sact="user-keys" data-name="${name}">SSH keys…</button>`,
  ];
  if (!self && !user.system) {
    items.push(
      `<button class="btn" role="menuitem" data-sact="user-lock" data-name="${name}" data-locked="${
        locked ? '1' : '0'
      }">${locked ? 'Unlock account' : 'Lock account'}</button>`,
    );
    items.push(`<button class="btn danger" role="menuitem" data-sact="user-delete" data-name="${name}">Delete account…</button>`);
  }
  return items.join('');
}

function userRows(users, filter, whoami) {
  const needle = String(filter || '').trim().toLowerCase();
  const shown = sortUsers(
    (users || []).filter(
      (user) =>
        !needle ||
        user.name.toLowerCase().includes(needle) ||
        String(user.uid).includes(needle) ||
        (user.primaryGroup || '').toLowerCase().includes(needle) ||
        (user.shell || '').toLowerCase().includes(needle),
    ),
  );
  if (!shown.length) return '<tr><td colspan="7" class="busy">No account matches that filter.</td></tr>';

  return shown
    .map((user) => {
      const self = user.name === whoami;
      const locked = user.locked || user.status === 'locked';
      const name = esc(user.name);
      return `
        <tr class="row-link" data-user="${name}" tabindex="0">
          <td><span class="mono">${name}</span>${
            user.gecos ? `<span class="row-note">${esc(user.gecos)}</span>` : ''
          }<span class="row-note">${esc(user.home || '')} · last login ${esc(user.lastLogin || 'never')}</span></td>
          <td class="mono">${user.uid}</td>
          <td>${
            user.sudo
              ? '<span class="chip ok">Administrator</span>'
              : user.system
                ? '<span class="chip">system</span>'
                : '<span class="chip">Standard</span>'
          }</td>
          <td>${esc(user.primaryGroup)}</td>
          <td class="mono">${esc(user.shell)}</td>
          <td><span class="chip ${locked ? 'bad' : user.status === 'password set' ? 'ok' : ''}">${esc(user.status)}</span>${
            user.sudo ? '<span class="chip">sudo</span>' : ''
          }</td>
          <td class="row-actions">
            <span class="actions-inline">
              <button class="btn" data-sact="user-details" data-name="${name}" aria-label="Details for ${name}">Details</button>
              <span class="menu-wrap">
                <button class="btn icon-only" data-sact="user-menu" data-name="${name}" aria-haspopup="menu" aria-expanded="false" title="More actions" aria-label="More actions for ${name}">${icon('more')}</button>
                <span class="row-menu" role="menu" hidden>${userActions(user, self, locked)}</span>
              </span>
            </span>
          </td>
        </tr>`;
    })
    .join('');
}

function groupRows(groups) {
  if (!(groups || []).length) return '<tr><td colspan="4" class="busy">No groups.</td></tr>';
  return groups
    .map(
      (group) => `
        <tr>
          <td class="mono">${esc(group.name)}</td>
          <td class="mono">${group.gid}</td>
          <td class="busy">${group.members.length ? esc(group.members.join(', ')) : '—'}</td>
          <td class="row-actions">
            <button class="btn" data-sact="group-members" data-group="${esc(group.name)}">Members</button>
            ${
              group.system
                ? '<span class="chip">system group</span>'
                : `<button class="btn" data-sact="group-rename" data-group="${esc(group.name)}">Rename</button>
                   <button class="btn danger" data-sact="group-delete" data-group="${esc(group.name)}">Delete</button>`
            }
          </td>
        </tr>`,
    )
    .join('');
}

function sudoRows(members, whoami) {
  if (!(members || []).length) return '<tr><td colspan="3" class="busy">Nobody has sudo access.</td></tr>';
  return members
    .map(
      (name) => `
        <tr>
          <td class="mono">${esc(name)}</td>
          <td><span class="chip ok">sudo${name === whoami ? ' · this app' : ''}</span></td>
          <td class="row-actions">${
            name === whoami || name === 'root'
              ? ''
              : `<button class="btn danger" data-sact="sudo-revoke" data-name="${esc(name)}">Revoke</button>`
          }</td>
        </tr>`,
    )
    .join('');
}

/** One dialog shape for the simple forms, so they cannot drift apart. */
function formModal({ title, description, fields, confirm = 'Save', danger = false, onConfirm }) {
  const body = fields
    .map((field) => {
      if (field.type === 'select') {
        const options = (field.options || [])
          .map((option) => `<option value="${esc(option.value)}"${option.value === field.value ? ' selected' : ''}>${esc(option.label)}</option>`)
          .join('');
        return `<div class="field"><label for="${field.id}">${esc(field.label)}</label><select id="${field.id}"${
          field.hint ? ` aria-describedby="${field.id}-hint"` : ''
        }>${options}</select>${field.hint ? `<span class="hint" id="${field.id}-hint">${esc(field.hint)}</span>` : ''}</div>`;
      }
      if (field.type === 'textarea') {
        return `<div class="field"><label for="${field.id}">${esc(field.label)}</label><textarea class="text-input" id="${field.id}" rows="3" spellcheck="false" placeholder="${esc(
          field.placeholder || '',
        )}">${esc(field.value || '')}</textarea></div>`;
      }
      return `<div class="field"><label for="${field.id}">${esc(field.label)}</label><input class="text-input" id="${field.id}" type="${
        field.type || 'text'
      }" value="${esc(field.value || '')}" placeholder="${esc(field.placeholder || '')}" autocomplete="off" spellcheck="false"${
        field.hint ? ` aria-describedby="${field.id}-hint"` : ''
      } />${field.hint ? `<span class="hint" id="${field.id}-hint">${esc(field.hint)}</span>` : ''}</div>`;
    })
    .join('');

  const dialog = modal({
    title,
    description,
    body,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" id="do-form">${esc(confirm)}</button>`,
  });
  dialog.querySelector('[data-close]').addEventListener('click', closeModal);
  dialog.querySelector('#do-form').addEventListener('click', async () => {
    const values = {};
    fields.forEach((field) => {
      const node = dialog.querySelector(`#${field.id}`);
      values[field.key || field.id] = node ? node.value : '';
    });
    const result = await onConfirm(values);
    if (!result) return;
    if (!result.ok) return toast(result.error || 'That did not work.', 'bad');
    closeModal();
    toast(result.message || 'Done.', 'ok');
    await loadServerTab();
  });
  return dialog;
}

async function openKeysModal(server, name) {
  closeModal();
  const result = await api.serverUserKeys(server.id, name);
  if (!result.ok) return toast(result.error, 'bad');
  const rows = result.keys.length
    ? result.keys
        .map(
          (key, index) => `
        <tr>
          <td><span class="mono">${esc(key.type)}</span><span class="row-note">${esc(key.comment || '')}</span></td>
          <td class="mono">${esc(key.fingerprint)}</td>
          <td class="row-actions"><button class="btn danger" data-key-index="${index}">Remove</button></td>
        </tr>`,
        )
        .join('')
    : '<tr><td colspan="3" class="busy">No keys on this account.</td></tr>';

  const dialog = modal({
    title: `SSH keys — ${name}`,
    description: 'Public keys in this account\u2019s ~/.ssh/authorized_keys on the server.',
    body: `<div class="table-wrap"><table class="grid"><thead><tr><th>Key</th><th>Fingerprint</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="field mt-16"><label for="new-key">Add a public key</label><textarea class="text-input" id="new-key" rows="3" spellcheck="false" placeholder="ssh-ed25519 AAAA… user@host"></textarea></div>`,
    footer: '<button class="btn" data-close>Close</button><button class="btn primary" id="do-add-key">Add key</button>',
    wide: true,
  });
  dialog.querySelector('[data-close]').addEventListener('click', closeModal);
  dialog.querySelector('#do-add-key').addEventListener('click', async () => {
    const textarea = dialog.querySelector('#new-key');
    const added = await api.serverAddKey(server.id, name, (textarea && textarea.value) || '');
    if (!added.ok) return toast(added.error, 'bad');
    toast(`Key added to ${name}.`, 'ok');
    await openKeysModal(server, name);
    return undefined;
  });
  dialog.querySelectorAll('[data-key-index]').forEach((node) =>
    node.addEventListener('click', async () => {
      const key = result.keys[Number(node.dataset.keyIndex)];
      if (!key) return undefined;
      const removed = await api.serverRemoveKey(server.id, name, key.line);
      if (!removed.ok) return toast(removed.error, 'bad');
      toast('Key removed.', 'ok');
      await openKeysModal(server, name);
      return undefined;
    }),
  );
  return undefined;
}

async function openGroupModal(server, groupName) {
  closeModal();
  const data = state.serverData.users || {};
  const group = (data.groups || []).find((item) => item.name === groupName);
  if (!group) return toast('That group is gone — refresh.', 'bad');

  const members =
    group.members
      .map(
        (name) =>
          `<tr><td class="mono">${esc(name)}</td><td class="row-actions"><button class="btn danger" data-member-remove="${esc(name)}">Remove</button></td></tr>`,
      )
      .join('') || '<tr><td colspan="2" class="busy">No members.</td></tr>';
  const candidates = (data.users || [])
    .filter((user) => !group.members.includes(user.name))
    .map((user) => `<option value="${esc(user.name)}">${esc(user.name)}</option>`)
    .join('');

  const dialog = modal({
    title: `Members of ${groupName}`,
    description: 'Group membership on the server (usermod -aG / gpasswd -d).',
    body: `<div class="table-wrap"><table class="grid"><thead><tr><th>Account</th><th></th></tr></thead><tbody>${members}</tbody></table></div>
      <div class="field mt-16"><label for="member-add">Add a member</label><select id="member-add">${
        candidates || '<option value="">Everyone is already a member</option>'
      }</select></div>`,
    footer: '<button class="btn" data-close>Close</button><button class="btn primary" id="do-add-member">Add member</button>',
  });
  dialog.querySelector('[data-close]').addEventListener('click', closeModal);
  dialog.querySelector('#do-add-member').addEventListener('click', async () => {
    const select = dialog.querySelector('#member-add');
    const name = ((select && select.value) || '').trim();
    if (!name) return toast('Pick an account first.', 'bad');
    const result = await api.serverGroupMember(server.id, groupName, name, 'add');
    if (!result.ok) return toast(result.error, 'bad');
    toast(`${name} joined ${groupName}.`, 'ok');
    await loadServerTab();
    await openGroupModal(server, groupName);
    return undefined;
  });
  dialog.querySelectorAll('[data-member-remove]').forEach((node) =>
    node.addEventListener('click', async () => {
      const result = await api.serverGroupMember(server.id, groupName, node.dataset.memberRemove, 'remove');
      if (!result.ok) return toast(result.error, 'bad');
      toast(`${node.dataset.memberRemove} left ${groupName}.`, 'ok');
      await loadServerTab();
      await openGroupModal(server, groupName);
      return undefined;
    }),
  );
  return undefined;
}

function serverServicesBody(result) {
  const units = (result && result.units) || [];
  const failed = units.filter((unit) => unit.active === 'failed' || unit.sub === 'failed').length;
  const running = units.filter((unit) => unit.active === 'active').length;
  const chip = (id, label, count) =>
        `<button class="btn${state.serviceState === id ? ' primary' : ''}" data-sact="service-state" data-state="${id}">${label} <span class="tally">${count}</span></button>`;

  return `
    <div class="logs-bar">
              <input class="text-input" id="service-filter" aria-label="Filter services" placeholder="Filter services by name or description…" value="${esc(state.serviceFilter)}" autocomplete="off" spellcheck="false" />
      ${chip('all', 'All', units.length)}${chip('running', 'Running', running)}${chip('failed', 'Failed', failed)}
      <span class="spacer"></span>
      <span class="busy">${units.length} services</span>
    </div>
    <div class="table-wrap">
      <table class="grid" id="service-table">
        <thead><tr><th>Service</th><th>Running</th><th>At boot</th><th></th></tr></thead>
        <tbody id="service-rows">${serviceRows(units, state.serviceFilter, state.serviceState)}</tbody>
      </table>
    </div>`;
}

function serviceRows(units, filter, which) {
  const needle = String(filter || '').trim().toLowerCase();
  const shown = (units || []).filter((unit) => {
    if (which === 'running' && unit.active !== 'active') return false;
    if (which === 'failed' && unit.active !== 'failed' && unit.sub !== 'failed') return false;
    return !needle || unit.unit.toLowerCase().includes(needle) || (unit.description || '').toLowerCase().includes(needle);
  });
  if (!shown.length)
    return `<tr><td colspan="4" class="busy">${which === 'failed' ? 'No unit has failed.' : 'No service matches that filter.'}</td></tr>`;
  return shown
    .slice(0, 400)
    .map((unit) => {
      const running = unit.active === 'active';
      const pill = `<span class="chip ${running ? 'ok' : unit.active === 'failed' ? 'bad' : ''}">${esc(unit.active)}${unit.sub && unit.sub !== unit.active ? ` / ${esc(unit.sub)}` : ''}</span>`;
      return `
        <tr>
          <td><span class="mono">${esc(unit.unit)}</span><span class="row-note">${esc(unit.description || '')}</span></td>
          <td>${pill}</td>
          <td><span class="chip">${esc(unit.enabled)}</span></td>
          <td class="row-actions">
            ${
              running
                ? `<button class="btn" data-sact="service" data-unit="${esc(unit.unit)}" data-do="restart">Restart</button><button class="btn stop" data-sact="service" data-unit="${esc(unit.unit)}" data-do="stop">Stop</button>`
                : `<button class="btn" data-sact="service" data-unit="${esc(unit.unit)}" data-do="start">Start</button>`
            }
            <button class="btn" data-sact="service-logs" data-unit="${esc(unit.unit)}">Logs</button>
          </td>
        </tr>`;
    })
    .join('');
}

/**
 * The addresses other people could open. A container published on 127.0.0.1 is
 * reachable only through this app, which is the safe default — a link is only
 * worth copying once the port is published on the network, and Share does that.
 */
const WEB_LINK_PORTS = new Set([80, 443, 3000, 8000, 8069, 8072, 8080, 8443, 9000]);

function shareSection(containers, options = {}) {
  const server = selectedServer();
  if (!server) return '';
  // Inside the Docker strip the tab already says "Share", so no heading again.
  const heading = options.heading === false ? '' : '<h3 class="section-title">Share with other people</h3>';
  const rows = [];
  const seen = new Set();
  (containers || []).forEach((container) => {
    const name = String(container.names || '').split(',')[0].trim();
    // Docker reports one publish twice (0.0.0.0 and ::): one row per container
    // and port pair, the IPv4 binding first.
    (container.published || [])
      .filter((port) => port.type === 'tcp' && WEB_LINK_PORTS.has(port.containerPort))
      .sort((a, b) => (a.hostIp === '::' ? 1 : 0) - (b.hostIp === '::' ? 1 : 0))
      .forEach((port) => {
        const key = `${name}|${port.hostPort}|${port.containerPort}`;
        if (seen.has(key)) return;
        seen.add(key);
        // A loopback publish answers on the server itself: no browser here can
        // open it, so the row offers Share instead of a link that fails.
        const loopback = port.hostIp === '127.0.0.1' || port.hostIp === '::1';
        const url = `http://${server.host}:${port.hostPort}`;
        const address = loopback ? `127.0.0.1:${port.hostPort}` : url;
        const reach = loopback ? '<span class="chip warn">server only</span>' : '<span class="chip ok">on the network</span>';
        rows.push(`
        <tr>
          <td><span class="mono">${esc(name)}</span><span class="row-note">${esc(port.hostIp)}:${esc(String(port.hostPort))} → ${esc(String(port.containerPort))}</span></td>
          <td><span class="mono">${esc(address)}</span>${loopback ? '<span class="row-note">inside the server</span>' : ''}</td>
          <td>${reach}</td>
          <td class="row-actions">
            ${
              loopback
                ? ''
                : `<button class="btn" data-copy="${esc(url)}">Copy link</button><button class="btn" data-sact="share-open" data-url="${esc(url)}">Open</button>`
            }
            <button class="btn${loopback ? ' primary' : ''}" data-sact="share-panel" data-container="${esc(name)}">${loopback ? 'Share…' : 'Manage…'}</button>
          </td>
        </tr>`);
      });
  });

  if (!rows.length) {
    return `
    ${heading}
    <p class="busy">No container publishes a web port yet, so there is no address to hand out.</p>`;
  }

  return `
    ${heading}
    <p class="busy stack-10">Anyone on this network can open the addresses marked “on the network”. “Server only” means the port is published on the server’s own 127.0.0.1: nothing outside that machine can open it — press Share to publish it properly.</p>
    <div class="table-wrap"><table class="grid"><thead><tr><th>Container</th><th>Address</th><th>Reachable from</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

/**
 * The share panel for one container: the link to hand out, why it may not work
 * yet, and the one action that changes it (publish, or stop publishing).
 */
/**
 * Share from the application view. A server-hosted application shares like any
 * container on that server; one that runs on this PC is already published by
 * Docker on every interface, so its link is this machine's address.
 */
/**
 * Which address of this PC to hand out. `Ethernet 4`, `vEthernet (WSL)` and the
 * like are switches only this machine can use, so an address on the same /16 as
 * a server this app talks to wins first, then whatever the main process ranked
 * as a real adapter.
 */
function shareAddressFor(addresses, primary) {
  const prefixOf = (value) => String(value || '').split('.').slice(0, 2).join('.');
  const prefixes = new Set(
    (state.servers || []).map((server) => prefixOf(server.host)).filter((value) => /^\d+\.\d+$/.test(value)),
  );
  const sameSide = addresses.find((address) => prefixes.has(prefixOf(address)));
  if (sameSide) return sameSide;
  if (primary && addresses.includes(primary)) return primary;
  return addresses[0] || '';
}

async function openProjectShare(current) {
  if (current.kind === 'remote' && current.remote && current.remote.serverId) {
    const server = (state.servers || []).find((entry) => entry.id === current.remote.serverId);
    if (!server) return toast('The server this application runs on is no longer in Settings.', 'bad');
    return openSharePanel(server, current.webContainer);
  }

  const result = await api.localAddresses();
  const addresses = (result && result.addresses) || [];
  const port = current.httpPort;
  const host = shareAddressFor(addresses, result && result.primary);
  const url = host && port ? `http://${host}:${port}` : '';
  const dockerDown = Boolean(state.info && state.info.docker && state.info.docker.ok === false);
  // Virtual switches (WSL, Hyper-V, VirtualBox) answer nobody else, so they are
  // not offered as alternatives unless they are all this PC has.
  const virtual = (result && result.virtual) || [];
  const realOnes = addresses.filter((address) => !virtual.includes(address));
  const alternative = realOnes.length ? realOnes.slice(1) : addresses;

  const dialog = modal({
    title: `Share ${current.name}`,
    description: 'This application runs on this PC, so other people open it through this machine’s address.',
    body: `
      ${url ? `<p class="share-link"><span class="mono">${esc(url)}</span></p>` : '<p class="notice warn">This PC has no network address right now — connect to the network and open this again.</p>'}
      ${port ? '' : '<p class="busy">This application publishes no HTTP port yet, so there is nothing to share.</p>'}
      ${
        dockerDown
          ? '<p class="notice warn">Docker on this PC is not running, so this address answers nothing yet. Start Docker Desktop and the project, then the link works.</p>'
          : ''
      }
      ${
        alternative.length
          ? `<p class="busy stack-14">Other real addresses on this PC:</p><div class="logs-bar">${alternative
              .map((address) => `<button class="btn" data-local-copy="${esc(`http://${address}:${port}`)}">${esc(address)}</button>`)
              .join(' ')}</div>`
          : ''
      }
      <p class="busy mt-14">Docker publishes this port on every interface of this PC, so the link works as soon as Windows Firewall allows Docker on your private network. The stack keeps running while this app is open; closing it does not stop the containers.</p>`,
    footer: `${url ? `<button class="btn" data-local-copy="${esc(url)}">Copy link</button><button class="btn primary" data-local-open="${esc(url)}">Open in browser</button>` : ''}<span class="spacer"></span><button class="btn" data-close>Close</button>`,
  });

  dialog.querySelector('[data-close]').addEventListener('click', closeModal);
  dialog.querySelectorAll('[data-local-copy]').forEach((node) =>
    node.addEventListener('click', async () => {
      await api.copy(node.dataset.localCopy);
      toast('Copied to clipboard');
    }),
  );
  dialog.querySelectorAll('[data-local-open]').forEach((node) =>
    node.addEventListener('click', async () => {
      const opened = await api.openExternal(node.dataset.localOpen);
      if (!opened.ok) return toast(opened.error || 'That link could not be opened.', 'bad');
      // The browser will open, but the page cannot answer while the stack is
      // down — say so here instead of leaving a refused tab as the only clue.
      if (dockerDown) return toast('Opened — but Docker on this PC is not running, so that page will not answer yet.', 'warn');
      return undefined;
    }),
  );
  return undefined;
}

async function openSharePanel(server, container) {
  const result = await api.serverShare(server.id, container);
  if (!result.ok) return toast(result.error, 'bad');
  const share = result.share;

  const firewallNote = !share.firewall.readable
    ? '<span class="chip warn">the firewall cannot be read</span>'
    : !share.firewall.installed
      ? '<span class="chip">no firewall installed</span>'
      : !share.firewall.active
        ? '<span class="chip">ufw inactive</span>'
        : share.firewall.allowed
          ? '<span class="chip ok">ufw allows it</span>'
          : '<span class="chip warn">ufw blocks it</span>';

  const actions = [
    share.shared ? `<button class="btn" data-copy="${esc(share.url)}">Copy link</button>` : '',
    share.shared ? `<button class="btn" data-sact="share-open" data-url="${esc(share.url)}">Open in browser</button>` : '',
    share.shared
      ? share.canUnshare
        ? '<button class="btn danger" data-sact="share-stop" data-container="' + esc(share.container) + '">Stop sharing</button>'
        : ''
      : share.composeReady
        ? '<button class="btn primary" data-sact="share-start" data-container="' + esc(share.container) + '">Publish on the network</button>'
        : '',
    share.firewall.readable && share.firewall.active && !share.firewall.allowed
      ? `<button class="btn" data-sact="share-allow" data-port="${esc(String(share.hostPort))}">Allow port ${esc(String(share.hostPort))}</button>`
      : '',
  ]
    .filter(Boolean)
    .join('');

  const others = share.addresses.filter((address) => address !== share.host).slice(0, 6);

  const dialog = modal({
    title: `Share ${share.container}`,
    description: `Odoo answers on port ${share.containerPort} inside the container, published on ${share.hostIp}:${share.hostPort}.`,
    body: `
      <p class="share-link"><span class="mono" id="share-url">${esc(share.shared ? share.url : `127.0.0.1:${share.hostPort}`)}</span></p>
      ${
        share.shared
          ? ''
          : '<p class="busy stack-12">That address answers on the server itself: nothing outside the machine can open the site until the port is published on the network.</p>'
      }
      <div class="logs-bar">
        ${
          share.shared
            ? '<span class="chip ok">published on the network</span>'
            : '<span class="chip warn">server only (127.0.0.1)</span>'
        }
        ${firewallNote}
        <span class="chip">restart policy ${esc(share.restartPolicy || 'no')}</span>
      </div>
      ${
        share.shared && others.length
          ? `<p class="busy stack-14">Other addresses on this machine, if your colleagues reach it by one of them:</p><div class="logs-bar">${others
              .map((address) => `<button class="btn" data-copy="http://${esc(address)}:${esc(String(share.hostPort))}">${esc(address)}</button>`)
              .join(' ')}</div>`
          : ''
      }
      ${
        share.shared
          ? '<p class="busy mt-14">The container is published on every interface, so the link above works from any machine on this network. It keeps running after this app closes; a reboot brings it back only if the restart policy is <span class="mono">always</span> or <span class="mono">unless-stopped</span>.</p>'
          : '<p class="busy mt-14">Publishing changes the port mapping in this project’s <span class="mono">' +
            esc(share.composeFile || 'docker-compose.yml') +
            '</span> and restarts the web container (a few seconds of downtime; the database keeps running). A backup of the file is written first, and Stop sharing puts it back.</p>'
      }`,
    footer: `${actions}<span class="spacer"></span><button class="btn" data-close>Close</button>`,
  });

  dialog.querySelector('[data-close]').addEventListener('click', closeModal);
  dialog.querySelectorAll('[data-copy]').forEach((node) =>
    node.addEventListener('click', async () => {
      await api.copy(node.dataset.copy);
      toast('Copied to clipboard');
    }),
  );
  dialog.querySelectorAll('[data-sact]').forEach((node) =>
    node.addEventListener('click', async () => {
      const action = node.dataset.sact;
      if (action === 'share-open') {
        const opened = await api.openExternal(node.dataset.url);
        if (!opened.ok) toast(opened.error || 'That link could not be opened.', 'bad');
        return;
      }
      if (action === 'share-allow') {
        const allowed = await api.serverShareAllowPort(server.id, node.dataset.port);
        if (!allowed.ok) return toast(allowed.error, 'bad');
        toast(`ufw now allows ${node.dataset.port}/tcp.`, 'ok');
        closeModal();
        return openSharePanel(server, container);
      }

      node.disabled = true;
      const message = action === 'share-start' ? 'Publishing on the network…' : 'Putting 127.0.0.1 back…';
      node.textContent = message;
      const done =
        action === 'share-start'
          ? await api.serverSharePublish(server.id, container)
          : await api.serverShareUnpublish(server.id, container);
      if (!done.ok) {
        node.disabled = false;
        node.textContent = action === 'share-start' ? 'Publish on the network' : 'Stop sharing';
        return toast(done.error, 'bad');
      }
      closeModal();
      (done.notes || []).forEach((note) => toast(note));
      toast(done.share.shared ? `${done.share.url} is live for the network.` : 'Sharing stopped.', 'ok');
      await loadServerTab();
      return openSharePanel(server, container);
    }),
  );
}

/**
 * The third level of the server sidebar: a horizontal strip of sections inside
 * one vertical tab, the way Docker Desktop does it. Choosing a section only
 * re-renders what was already read, so switching costs no SSH call and the
 * "read Ns ago" caption stays put.
 */
function subTabs(group, title, items) {
  const current = state.subnav[group];
  const active = items.some((item) => item.id === current) ? current : items[0].id;
  state.subnav[group] = active;

  return `<nav class="subtabs" aria-label="${esc(title)} sections">${items
    .map(
      (item) => `<button type="button" class="${item.id === active ? 'active' : ''}" data-sact="subnav" data-group="${esc(group)}" data-view="${esc(
        item.id,
      )}"${item.id === active ? ' aria-current="page"' : ''}>${esc(item.label)}${
        item.count == null ? '' : ` <span class="count">${item.count}</span>`
      }</button>`,
    )
    .join('')}</nav>`;
}

/** `3.426GB` as a number, so the four rows of `docker system df` can add up. */
function bytesFromDockerSize(value) {
  const match = /^([\d.]+)\s*(B|kB|MB|GB|TB|PB)$/.exec(String(value || '').trim());
  if (!match) return 0;
  return Number(match[1]) * 1000 ** ['B', 'kB', 'MB', 'GB', 'TB', 'PB'].indexOf(match[2]);
}

/** A size the way a person reads it: 3.426 GB, not 3.426GB. */
function spacedDockerSize(value) {
  return String(value || '0B').replace(/^([\d.]+)\s*([A-Za-z]+)$/, '$1 $2');
}

/** Bytes written the way the daemon writes them, with decimal units. */
function dockerSize(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '0 B';
  if (value < 1000) return `${Math.round(value)} B`;
  const units = ['kB', 'MB', 'GB', 'TB', 'PB'];
  let size = value / 1000;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000;
    unit += 1;
  }
  const scaled = size >= 100 ? size.toFixed(1) : size >= 10 ? size.toFixed(2) : size.toFixed(3);
  return `${Number(scaled)} ${units[unit]}`;
}

/**
 * `docker system df` as a small table: what holds the space, how many objects,
 * how big they are and how much of that nothing references. A dash for the zero
 * rows keeps the reclaimable column readable, and the total answers the question
 * the four rows are asked for.
 */
function dockerUsageTable(usage) {
  if (!usage.length) return '<p class="busy m-0">The daemon did not report its disk usage.</p>';

  const rows = usage
    .map((entry) => {
      const free = bytesFromDockerSize(entry.reclaimable) > 0;
      return `<tr>
        <td>${esc(String(entry.type))}</td>
        <td class="num">${entry.count == null ? '—' : esc(String(entry.count))}</td>
        <td class="num mono">${esc(spacedDockerSize(entry.size))}</td>
        <td class="num">${free ? `<span class="chip ok">${esc(spacedDockerSize(entry.reclaimable))}</span>` : '<span class="row-note">nothing</span>'}</td>
      </tr>`;
    })
    .join('');

  const total = usage.reduce((sum, entry) => sum + bytesFromDockerSize(entry.size), 0);
  const totalFree = usage.reduce((sum, entry) => sum + bytesFromDockerSize(entry.reclaimable), 0);

  return `
    <p class="busy stack-6">Reclaimable is what nothing references, so it can be pruned.</p>
    <div class="table-wrap"><table class="grid" id="docker-usage">
      <thead><tr><th>Object</th><th class="num">Count</th><th class="num">Size</th><th class="num">Reclaimable</th></tr></thead>
      <tbody>${rows}
        <tr class="total">
          <td>Total</td>
          <td></td>
          <td class="num mono">${esc(dockerSize(total))}</td>
          <td class="num">${totalFree > 0 ? `<span class="chip ok">${esc(dockerSize(totalFree))}</span>` : '<span class="row-note">nothing</span>'}</td>
        </tr>
      </tbody>
    </table></div>`;
}

function serverDockerBody(result) {
  const info = (result && result.overview) || {};
  const containers = result && result.containers;
  const store = (result && result.store) || null;
  const storeError = result && result.storeError;

  const usage = (store && store.usage) || [];

  const images = (store && store.images) || [];
  const imageRows = images
    .map((image) => {
      const ref = image.dangling ? image.id : `${image.repository}:${image.tag}`;
      return `
        <tr>
          <td><span class="mono">${esc(image.repository)}${image.dangling ? '' : `:${esc(image.tag)}`}</span><span class="row-note">${esc(image.id)}${image.dangling ? ' · unused' : ''}</span></td>
          <td><span class="text mono">${esc(image.size)}</span><span class="row-note">${esc(image.created)}</span></td>
          <td class="row-actions"><button class="btn danger" data-sact="docker-remove" data-kind="image" data-ref="${esc(ref)}">Remove</button></td>
        </tr>`;
    })
    .join('');

  const volumes = (store && store.volumes) || [];
  const volumeRows = volumes
    .map(
      (volume) => `
        <tr>
          <td><span class="mono">${esc(volume.name)}</span><span class="row-note">${esc(volume.driver)} · ${esc(volume.scope)}</span></td>
          <td>${volume.unused ? '<span class="chip warn">unused</span>' : '<span class="chip ok">in use</span>'}</td>
          <td class="row-actions"><button class="btn danger" data-sact="docker-remove" data-kind="volume" data-ref="${esc(volume.name)}">Remove</button></td>
        </tr>`,
    )
    .join('');

  const networks = (store && store.networks) || [];
  const builtinNetworks = new Set(['bridge', 'host', 'none']);
  const networkRows = networks
    .map(
      (network) => `
        <tr>
          <td><span class="mono">${esc(network.name)}</span><span class="row-note">${esc(network.driver)} · ${esc(network.scope)}</span></td>
          <td class="row-actions">${
            builtinNetworks.has(network.name)
              ? '<span class="chip">built in</span>'
              : `<button class="btn danger" data-sact="docker-remove" data-kind="network" data-ref="${esc(network.name)}">Remove</button>`
          }</td>
        </tr>`,
    )
    .join('');

  const rows = (containers || [])
    .map((container) => {
      const name = container.names || container.id;
      const running = /^Up\b/i.test(container.status);
      return `
        <tr>
          <td><span class="mono">${esc(name)}</span><span class="row-note">${esc(container.image)}</span></td>
          <td><span class="chip ${running ? 'ok' : ''}">${esc(container.status || 'unknown')}</span><span class="row-note">${esc(container.ports || '')}</span></td>
          <td class="row-actions">
            <button class="btn" data-sact="container-detail" data-container="${esc(name)}">Details</button>
            ${
              running
                ? `<button class="btn" data-sact="container" data-container="${esc(name)}" data-do="restart">Restart</button><button class="btn stop" data-sact="container" data-container="${esc(name)}" data-do="stop">Stop</button>`
                : `<button class="btn" data-sact="container" data-container="${esc(name)}" data-do="start">Start</button>`
            }
            <button class="btn danger" data-sact="container-remove" data-container="${esc(name)}">Remove</button>
          </td>
        </tr>`;
    })
    .join('');

  // Docker Desktop puts its sections on a horizontal strip; so does this, one
  // thing at a time instead of six tables in a column.
  const storeErrorText = (result && result.storeError) || (store && store.error) || 'The Docker daemon did not answer.';

  const panels = {
    containers: `${
      result && result.containerError ? `<div class="notice warn"><p>${esc(result.containerError)}</p></div>` : ''
    }${
      !containers
        ? '<p class="busy">Reading containers…</p>'
        : containers.length
          ? `<div class="table-wrap"><table class="grid" id="docker-containers"><thead><tr><th>Container</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
          : '<p class="busy">No containers on this server yet.</p>'
    }`,
    images: !store
      ? `<p class="busy">${esc(storeErrorText)}</p>`
      : images.length
        ? `<div class="table-wrap"><table class="grid"><thead><tr><th>Image</th><th>Size</th><th></th></tr></thead><tbody>${imageRows}</tbody></table></div>`
        : '<p class="busy">No images on this server.</p>',
    volumes: !store
      ? `<p class="busy">${esc(storeErrorText)}</p>`
      : volumes.length
        ? `<div class="table-wrap"><table class="grid"><thead><tr><th>Volume</th><th>Used</th><th></th></tr></thead><tbody>${volumeRows}</tbody></table></div>`
        : '<p class="busy">No volumes on this server.</p>',
    networks: !store
      ? `<p class="busy">${esc(storeErrorText)}</p>`
      : networks.length
        ? `<div class="table-wrap"><table class="grid"><thead><tr><th>Network</th><th></th></tr></thead><tbody>${networkRows}</tbody></table></div>`
        : '<p class="busy">No networks on this server.</p>',
    share: shareSection(containers, { heading: false }),
    cleanup: `
      <div class="logs-bar">
        <button class="btn" data-sact="docker-prune" data-target="containers">Stopped containers</button>
        <button class="btn" data-sact="docker-prune" data-target="images">Unused images</button>
        <button class="btn danger" data-sact="docker-prune" data-target="images-all">All unused images</button>
        <button class="btn" data-sact="docker-prune" data-target="volumes">Unused volumes</button>
        <button class="btn" data-sact="docker-prune" data-target="networks">Unused networks</button>
        <button class="btn" data-sact="docker-prune" data-target="builder">Build cache</button>
      </div>
      <p class="busy stack-top-8">${
        storeError || (store && store.error)
          ? esc(storeError || store.error)
          : 'Only unused objects are removed — running containers and the images they use are kept.'
      }</p>`,
  };

  const strip = subTabs('docker', 'Docker', [
    { id: 'containers', label: 'Containers', count: containers ? containers.length : null },
    { id: 'images', label: 'Images', count: store ? images.length : null },
    { id: 'volumes', label: 'Volumes', count: store ? volumes.length : null },
    { id: 'networks', label: 'Networks', count: store ? networks.length : null },
    { id: 'share', label: 'Share' },
    { id: 'cleanup', label: 'Clean up' },
  ]);
  const view = state.subnav.docker;

  // Four rows of sizes take up room on every Docker view, so they fold away.
  // The summary keeps the number people come for, and the fold remembers being
  // opened across a refresh.
  const totalBytes = usage.reduce((sum, entry) => sum + bytesFromDockerSize(entry.size), 0);
  const reclaimableBytes = usage.reduce((sum, entry) => sum + bytesFromDockerSize(entry.reclaimable), 0);
  const disk = usage.length
    ? `<details class="fold" id="docker-disk"${state.dockerDiskOpen ? ' open' : ''}>
        <summary>
          <span>Disk used by Docker</span>
          <span class="chip">${esc(dockerSize(totalBytes))}</span>
          <span class="row-note">${reclaimableBytes > 0 ? `${esc(dockerSize(reclaimableBytes))} reclaimable` : 'nothing reclaimable'}</span>
        </summary>
        ${dockerUsageTable(usage)}
      </details>`
    : '<p class="busy stack-12">Disk use: the daemon did not report it.</p>';

  return `
    <div class="rows mb-12">
      <div class="label">Engine</div>
      <div class="value">${dockerRow((store && store.engine) || info.docker, info.compose)}</div>
    </div>
    ${disk}
    <div class="h-12"></div>
    ${strip}

    ${panels[view] || ''}`;
}


/**
 * The daily backup card: what a timer on the server is doing, and the form that
 * replaces it. A schedule that keeps running with the window closed is the whole
 * point, so this writes a systemd unit rather than a timer in the renderer.
 */
function scheduleSection(result, sources) {
  const planned = (result && result.list && result.list.schedule) || null;
  const databases = (sources && sources.databases) || [];
  const installed = Boolean(planned && planned.installed);
  const status = installed
    ? `<div class="logs-bar">
        <span class="chip ${planned.enabled ? 'ok' : 'warn'}">${planned.enabled ? 'daily' : 'disabled'}</span>
        <span class="chip">${esc(planned.database || 'database')} · ${esc(planned.container || '')}</span>
        ${planned.keepDays ? `<span class="chip">keeps ${planned.keepDays} days</span>` : ''}
        ${planned.next ? `<span class="busy">Next run ${esc(planned.next)}</span>` : '<span class="busy">Not scheduled to run</span>'}
        <span class="spacer"></span>
        <button class="btn danger" data-sact="backup-schedule-clear">Remove schedule</button>
      </div>`
    : '<p class="busy stack-10">No scheduled backup: nothing is dumped while this window is closed.</p>';

  if (!databases.length) return `${status}<p class="busy">A schedule needs a database to dump, and none is reachable right now.</p>`;

  const chosen = (planned && planned.database) || '';
  const options = databases
    .map(
      (database) => `<option value="${esc(database.name)}" data-container="${esc(database.container)}" data-user="${esc(
        database.user || 'postgres',
      )}"${database.name === chosen ? ' selected' : ''}>${esc(database.name)} · ${esc(database.container)}</option>`,
    )
    .join('');
  const hours = Array.from({ length: 24 }, (_, hour) => {
    const label = `${String(hour).padStart(2, '0')}:15`;
    return `<option value="${hour}">${label}</option>`;
  }).join('');
  const keep = [3, 7, 14, 30, 90]
    .map((days) => `<option value="${days}"${days === (planned && planned.keepDays) ? ' selected' : ''}>keep ${days} days</option>`)
    .join('');

  return `
    ${status}
    <div class="logs-bar">
      <select id="schedule-database">${options}</select>
      <select id="schedule-hour">${hours}</select>
      <select id="schedule-keep">${keep}</select>
      <button class="btn primary" data-sact="backup-schedule-set">${installed ? 'Change schedule' : 'Schedule a daily backup'}</button>
    </div>
    <p class="busy m-0">Runs pg_dump inside the container, gzips the dump into the backup folder and deletes scheduled dumps older than the kept days. Manual backups are never deleted. Needs root on the server.</p>`;
}

function serverBackupsBody(result) {
  const sources = (result && result.sources) || { databases: [], folders: [], error: null };
  const list = (result && result.list) || { entries: [], totalSize: '0B' };
  const entries = list.entries || [];
  const location = list.location || '~/dooext/backups';
  const planned = list.schedule || null;

  const databaseRows = (sources.databases || [])
    .map(
      (database) => `
        <tr>
          <td><span class="mono">${esc(database.name)}</span><span class="row-note">${esc(database.container)} · ${esc(database.user || '')}</span></td>
          <td><span class="text mono">${esc(database.size || '')}</span></td>
          <td class="row-actions"><button class="btn" data-sact="backup-create" data-kind="database" data-container="${esc(database.container)}" data-database="${esc(database.name)}" data-user="${esc(database.user || '')}">Back up</button></td>
        </tr>`,
    )
    .join('');

  const folderChips = (sources.folders || [])
    .map((folder) => `<button class="btn" data-sact="backup-create" data-kind="folder" data-path="${esc(folder.path)}" title="mounted by ${esc(folder.container)}">${esc(folder.path)}</button>`)
    .join(' ');

  const backupRows = entries
    .map(
      (entry) => `
        <tr>
          <td><span class="mono">${esc(entry.label)}</span><span class="row-note">${esc(entry.name)}</span></td>
          <td><span class="chip">${esc(entry.kind)}</span>${entry.container ? `<span class="row-note">${esc(entry.container)}</span>` : ''}</td>
          <td><span class="text mono">${esc(entry.size)}</span><span class="row-note">${esc(entry.created || '')}</span></td>
          <td class="row-actions">
            <button class="btn" data-sact="backup-restore" data-name="${esc(entry.name)}" data-kind="${esc(entry.kind)}" data-label="${esc(entry.label)}">Restore</button>
            <button class="btn" data-sact="backup-download" data-name="${esc(entry.name)}">Download</button>
            <button class="btn danger" data-sact="backup-delete" data-name="${esc(entry.name)}">Delete</button>
          </td>
        </tr>`,
    )
    .join('');

  const scheduleChip = planned && planned.installed
    ? `<span class="chip ${planned.enabled ? 'ok' : 'warn'}">${planned.enabled ? 'daily schedule' : 'schedule off'}</span>`
    : '<span class="chip">no schedule</span>';

  const panels = {
    databases: `${
      sources.error ? `<div class="notice warn"><p>${esc(sources.error)}</p></div>` : ''
    }${
      (sources.databases || []).length
        ? `<div class="table-wrap"><table class="grid" id="backup-databases"><thead><tr><th>Database</th><th>Size</th><th></th></tr></thead><tbody>${databaseRows}</tbody></table></div>`
        : '<p class="busy">No running PostgreSQL container answered, so there is no database to dump.</p>'
    }`,
    schedule: scheduleSection(result, sources),
    folders: `
      <div class="logs-bar">
        <input class="text-input min-340" id="backup-path" placeholder="/home/unfadmin/dooext/testodoo6/addons" autocomplete="off" spellcheck="false" />
        <button class="btn" data-sact="backup-create" data-kind="folder-path">Back up this folder</button>
      </div>
      <p class="busy stack-8">Folders the containers mount — where Odoo's filestore, config and addons live:</p>
      <div class="logs-bar">${folderChips || '<span class="busy">No bind mounts reported by the containers.</span>'}</div>`,
    backups: `${list.error ? `<div class="notice bad"><p>${esc(list.error)}</p></div>` : ''}${
      entries.length
        ? `<div class="table-wrap"><table class="grid" id="backup-list"><thead><tr><th>Backup</th><th>Kind</th><th>Size</th><th></th></tr></thead><tbody>${backupRows}</tbody></table></div>`
        : '<p class="busy">No backups yet — dump a database or archive a folder from the other tabs.</p>'
    }`,
  };

  const strip = subTabs('backups', 'Backups', [
    { id: 'databases', label: 'Databases', count: (sources.databases || []).length },
    { id: 'schedule', label: 'Schedule' },
    { id: 'folders', label: 'Folders', count: (sources.folders || []).length },
    { id: 'backups', label: 'Backups', count: entries.length },
  ]);
  const view = state.subnav.backups;

  return `
    <div class="logs-bar mb-2">
      <span class="busy">Written on the server, in</span>
      <span class="mono">${esc(location)}</span>
      <span class="spacer"></span>
      ${scheduleChip}
      <span class="chip">${esc(list.totalSize || '0B')} in total</span>
    </div>
    ${strip}
    ${panels[view] || panels.databases}`;
}

/* ---------------- one container in detail ---------------- */

function containerDetailBody(detail) {
  const chips = (list) => (list.length ? list.map((chip) => `<span class="chip">${esc(chip)}</span>`).join(' ') : '<span class="busy">none</span>');

  const mounts = detail.mounts.length
    ? detail.mounts
        .map((mount) => `<div class="row-note mono">${esc(mount.source)} → ${esc(mount.destination)}${mount.readOnly ? ' (read-only)' : ''}</div>`)
        .join('')
    : '<span class="busy">none</span>';

  const ports = chips(detail.ports.map((port) => (port.host ? `${port.host} → ${port.container}` : port.container)));
  const networks = chips(detail.networks.map((network) => (network.ip ? `${network.name} · ${network.ip}` : network.name)));
  const state = detail.running ? `up${detail.started ? ` · started ${detail.started}` : ''}` : `stopped${detail.finished ? ` · ${detail.finished}` : ''}`;

  return `
    <div class="logs-bar">
      <h3 class="m-0">Logs</h3>
      <span class="chip" id="detail-log-state">connecting…</span>
      <span class="spacer"></span>
      <span class="busy">last 200 lines, following</span>
    </div>
    <div class="logs"><pre id="detail-logs">(waiting for the daemon…)</pre></div>

    <div class="rows mt-20">
      <div class="label">State</div>
      <div class="value"><span class="chip ${detail.running ? 'ok' : ''}">${esc(detail.status)}</span> <span class="row-note">${esc(state)} · pid ${esc(String(detail.pid || '—'))}</span></div>
      <div class="label">Container</div>
      <div class="value"><span class="mono">${esc(detail.name)}</span><span class="row-note">${esc(detail.id)} · created ${esc(detail.created || 'unknown')}</span></div>
      <div class="label">Image</div>
      <div class="value"><span class="mono">${esc(detail.image)}</span><span class="row-note">${esc(detail.imageId)}</span></div>
      <div class="label">Command</div>
      <div class="value"><span class="mono">${esc(detail.command || '(image default)')}</span></div>
      <div class="label">Restarts</div>
      <div class="value">${detail.restarts} · policy ${esc(detail.restartPolicy)}${detail.exitCode != null && !detail.running ? ` · last exit code ${detail.exitCode}` : ''}</div>
      ${detail.health ? `<div class="label">Health</div><div class="value"><span class="chip ${detail.health.status === 'healthy' ? 'ok' : 'warn'}">${esc(detail.health.status)}</span>${detail.health.failing ? ` <span class="row-note">${detail.health.failing} failed checks</span>` : ''}</div>` : ''}
      <div class="label">Network</div>
      <div class="value">${networks}<span class="row-note">mode ${esc(detail.networkMode)}${detail.autoRemove ? ' · removes itself when stopped' : ''}</span></div>
      <div class="label">Ports</div>
      <div class="value">${ports}</div>
      <div class="label">Mounts</div>
      <div class="value">${mounts}</div>
      <div class="label">Environment</div>
      <div class="value">${detail.envCount} variables${detail.tty ? ' · tty' : ''}</div>
    </div>

    <h3 class="section-title">Resource use</h3>
    <div class="logs-bar" id="detail-stats"><span class="busy"><span class="spinner"></span> Reading</span></div>

    <h3 class="section-title">Run a command</h3>
    ${
      detail.running
        ? `<div class="logs-bar">
      <input class="text-input" id="detail-exec-cmd" placeholder="e.g. odoo --version" autocomplete="off" spellcheck="false" />
      <button class="btn primary" id="detail-exec-run">Run</button>
      <span class="busy" id="detail-exec-state">/bin/sh -lc, as the container's user</span>
    </div>
    <div class="logs max-h-200"><pre id="detail-exec-out">(no command run yet)</pre></div>`
        : '<p class="busy">Start the container to run commands in it.</p>'
    }`;
}

/** One line of chips describing what the container is using right now. */
function containerStatsChips(stats) {
  const s = stats || {};
  return [
    `<span class="chip">${Number(s.cpuPercent || 0)}% CPU</span>`,
    `<span class="chip${Number(s.memoryPercent) > 85 ? ' warn' : ''}">${humanBytes(s.memoryUsed || 0)} of ${humanBytes(
      s.memoryLimit || 0,
    )}</span>`,
    `<span class="chip">↓ ${humanBytes(s.networkRx || 0)} ↑ ${humanBytes(s.networkTx || 0)}</span>`,
    `<span class="chip">disk ${humanBytes(s.blockRead || 0)} read · ${humanBytes(s.blockWrite || 0)} written</span>`,
    `<span class="chip">${Number(s.pids || 0)} processes</span>`,
  ].join(' ');
}

function stopContainerStats() {
  if (state.containerDetail.statsTimer) {
    clearInterval(state.containerDetail.statsTimer);
    state.containerDetail.statsTimer = null;
  }
}

async function refreshContainerStats(server, container) {
  const node = document.querySelector('#detail-stats');
  if (!node) return;
  const result = await api.serverContainerStats(server.id, container);
  const again = document.querySelector('#detail-stats');
  if (!again) return;
  again.innerHTML = result.ok ? containerStatsChips(result.stats) : `<span class="chip warn">${esc(result.error)}</span>`;
}

function startContainerStats(server, container) {
  stopContainerStats();
  refreshContainerStats(server, container);
  state.containerDetail.statsTimer = setInterval(() => {
    if (!document.querySelector('#detail-stats')) return stopContainerStats();
    return refreshContainerStats(server, container);
  }, 4000);
}

function setContainerLogState(text, kind = '') {
  const chip = document.querySelector('#detail-log-state');
  if (!chip) return;
  chip.className = `chip${kind ? ` ${kind}` : ''}`;
  chip.textContent = text;
}

function appendContainerLog(text) {
  state.containerDetail.buffer += text;
  const buffer = state.containerDetail.buffer;
  // A chatty container must not grow the renderer without limit.
  if (buffer.length > 300000) state.containerDetail.buffer = buffer.slice(buffer.length - 300000);

  const pre = document.querySelector('#detail-logs');
  if (!pre) return;
  const pinned = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 40;
  pre.textContent = state.containerDetail.buffer;
  if (pinned) pre.scrollTop = pre.scrollHeight;
}

function ensureContainerLogSubscriptions() {
  if (state.containerDetail.subscribed) return;
  state.containerDetail.subscribed = true;
  api.onContainerLogsData(({ sessionId, data }) => {
    if (sessionId !== state.containerDetail.sessionId) return;
    appendContainerLog(data);
  });
  api.onContainerLogsEnd(({ sessionId }) => {
    if (sessionId !== state.containerDetail.sessionId) return;
    state.containerDetail.sessionId = null;
    setContainerLogState('stream ended');
  });
}

function stopContainerLogs() {
  const { sessionId } = state.containerDetail;
  state.containerDetail.sessionId = null;
  if (sessionId) api.serverContainerLogsClose(sessionId);
}

async function openContainerDetail(server, container) {
  stopContainerLogs();
  state.containerDetail.buffer = '';

  const result = await api.serverContainerInspect(server.id, container);
  if (!result.ok) return toast(result.error, 'bad');

  const detail = result.detail;
  // A running container is stopped or restarted; a stopped one is started.
  const lifecycle = detail.running
    ? '<button class="btn" data-detail-act="restart">Restart</button><button class="btn stop" data-detail-act="stop">Stop</button>'
    : '<button class="btn primary" data-detail-act="start">Start</button>';
  const dialog = modal({
    wide: true,
    title: detail.name,
    description: `${esc(detail.image)} · ${esc(detail.status)}${detail.composeProject ? ` · compose project ${esc(detail.composeProject)}` : ''}`,
    body: containerDetailBody(detail),
    footer: `${lifecycle}<button class="btn danger" data-detail-act="remove">Remove</button><span class="grow"></span><button class="btn" data-close>Close</button>`,
  });
  dialog.querySelector('[data-close]').addEventListener('click', closeModal);
  dialog.querySelectorAll('[data-detail-act]').forEach((node) =>
    node.addEventListener('click', () => containerDetailAction(server, detail, node.dataset.detailAct, node)),
  );

  // Exec and resource use belong to this container, so they are wired here and
  // die with the panel like the log stream does.
  startContainerStats(server, detail.name);
  const execRun = dialog.querySelector('#detail-exec-run');
  if (execRun) {
    const cmdInput = dialog.querySelector('#detail-exec-cmd');
    const out = dialog.querySelector('#detail-exec-out');
    const chip = dialog.querySelector('#detail-exec-state');
    const run = async () => {
      const command = (cmdInput.value || '').trim();
      if (!command) return cmdInput.focus();
      execRun.disabled = true;
      chip.innerHTML = '<span class="spinner"></span> Running';
      out.textContent = '';
      const result = await api.serverContainerExec({ id: server.id, container: detail.name, command });
      execRun.disabled = false;
      if (!result.ok) {
        chip.innerHTML = '<span class="chip bad">refused</span>';
        out.textContent = result.error;
        return undefined;
      }
      const code = result.code == null ? 'unknown' : result.code;
      chip.innerHTML = `<span class="chip ${result.code === 0 ? 'ok' : 'warn'}">exit ${esc(String(code))}</span>${
        result.timedOut ? ' <span class="chip warn">stopped at the time limit</span>' : ''
      }`;
      out.textContent = result.text || '(no output)';
      out.parentElement.scrollTop = 0;
      return undefined;
    };
    execRun.addEventListener('click', run);
    cmdInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') run();
    });
  }

  ensureContainerLogSubscriptions();
  const logs = await api.serverContainerLogsOpen({ id: server.id, container: detail.name, tail: 200 });
  if (!logs.ok) {
    setContainerLogState('unavailable', 'bad');
    appendContainerLog(`${logs.error}\n`);
    return undefined;
  }
  state.containerDetail.sessionId = logs.sessionId;
  setContainerLogState('following', 'ok');
  return undefined;
}

/**
 * Act on the container the dialog is showing, then show it again as it is now:
 * a restarted container has a new uptime and a new log stream, so the dialog is
 * rebuilt from a fresh inspect instead of being patched by hand.
 */
async function containerDetailAction(server, detail, action, trigger) {
  const name = detail.name;

  if (action === 'remove') {
    stopContainerLogs();
    const dialog = modal({
      title: `Remove ${name}?`,
      description: `Removes the container on ${esc(server.host)} even if it is running. Volumes stay on the server.`,
      body: '',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-detail-remove">Remove</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-detail-remove').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverContainerAction(server.id, name, 'rm');
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Removed ${name}`, 'ok');
      await loadServerTab();
      return undefined;
    });
    return;
  }

  if (trigger) trigger.disabled = true;
  const result = await api.serverContainerAction(server.id, name, action);
  if (!result.ok) {
    if (trigger) trigger.disabled = false;
    return toast(result.error, 'bad');
  }
  toast(`${action === 'start' ? 'Started' : action === 'stop' ? 'Stopped' : 'Restarted'} ${name}`, 'ok');
  // The dialog is two requests away; the tab behind it needs six, so rebuilding
  // the dialog first is what makes the button feel like it did something.
  await openContainerDetail(server, name);
  await loadServerTab();
}

function serverNetworkBody(result, server) {
  const firewall = (result && result.firewall) || { active: false, installed: false, readable: false, rules: [] };
  const listeners = (result && result.listeners) || [];
  const interfaces = (result && result.interfaces) || [];
  const readable = firewall.readable !== false;
  const plan = (result && result.netplan) || null;
  const addresses = (plan && plan.addresses) || [];

  const firewallChip = !firewall.installed
    ? '<span class="chip">ufw not installed</span>'
    : !readable
      ? '<span class="chip warn">cannot read — root needed</span>'
      : `<span class="chip ${firewall.active ? 'ok' : 'warn'}">${firewall.active ? 'active' : 'inactive'}</span>${
          firewall.rules.length ? `<span class="chip">${firewall.rules.length} rule${firewall.rules.length === 1 ? '' : 's'}</span>` : ''
        }`;
  const toggle =
    firewall.installed && readable
      ? `<button class="btn ${firewall.active ? 'danger' : 'primary'}" data-sact="firewall-toggle" data-on="${firewall.active ? '0' : '1'}">${firewall.active ? 'Disable firewall' : 'Enable firewall'}</button>`
      : '';

  const rules = !readable
    ? `<p class="busy">Not readable without root — ${esc((firewall.raw || '').split(/\r?\n/)[0] || 'no answer from ufw')}.</p>`
    : firewall.rules.length
      ? `<div class="table-wrap"><table class="grid" id="fw-rules"><thead><tr><th>To</th><th>Action</th><th>From</th></tr></thead><tbody>${firewall.rules
          .map((rule) => `<tr><td><span class="mono">${esc(rule.to)}</span></td><td><span class="chip ${rule.action.startsWith('allow') ? 'ok' : 'bad'}">${esc(rule.action)}</span></td><td><span class="mono">${esc(rule.from)}</span></td></tr>`)
          .join('')}</tbody></table></div>`
      : `<p class="busy">${
          firewall.active
            ? 'No rules yet.'
            : 'ufw is installed but not active, so it filters nothing and keeps no visible rules: what you add here is stored and takes effect when it is enabled.'
        }</p>`;

  const panels = {
    firewall: `${
      readable
        ? ''
        : `<div class="notice warn"><p>The rule list needs root. Save the sudo password for this server in Settings → Servers, or add a NOPASSWD sudoers entry; until then the ports below are all this tab can read.</p></div>`
    }
    <div class="logs-bar">
      <input class="text-input" id="fw-port" placeholder="8069 or 53/udp" autocomplete="off" />
      <button class="btn" data-sact="firewall" data-do="allow">Allow</button>
      <button class="btn" data-sact="firewall" data-do="deny">Deny</button>
      <button class="btn danger" data-sact="firewall" data-do="delete">Remove allow</button>
      <span class="spacer"></span>
      <span class="busy">A rule written here survives a reboot.</span>
    </div>
    ${rules}`,
    interfaces: (() => {
      if (!interfaces.length) return '<p class="busy">The `ip` command is not available on this server.</p>';
      const configs = ((plan && plan.config && plan.config.ethernets) || {});
      const editable = interfaces.filter((item) => item.physical);
      return `${
        editable.length
          ? `<p class="busy stack-10">A card is configured the way Ubuntu’s Settings does it: DHCP or a manual address, gateway, DNS, MTU, a new name. Every apply reverts by itself after three minutes unless you keep it.</p>`
          : ''
      }<div class="table-wrap"><table class="grid" id="net-interfaces"><thead><tr><th>Interface</th><th>Address</th><th>Method</th><th>State</th><th>Receive</th><th>Send</th><th></th></tr></thead><tbody>${interfaces
        .map((item) => {
          const config = configs[item.name] || null;
          const method = interfaceMethod(item, config);
          return `<tr><td><span class="mono">${esc(item.name)}</span>${
            item.mac ? `<span class="hint mono block">${esc(item.mac)}</span>` : ''
          }</td><td><span class="mono">${esc(
            item.addresses.join(', ') || '—',
          )}</span></td><td><span class="chip">${esc(method)}</span>${
            config && config.source ? `<span class="hint block">${esc(config.source.split('/').pop())}</span>` : ''
          }</td><td><span class="chip ${item.state === 'up' ? 'ok' : ''}">${esc(item.state || 'unknown')}</span></td><td class="mono">${humanBytes(
            item.rxRate || 0,
          )}/s</td><td class="mono">${humanBytes(item.txRate || 0)}/s</td><td class="row-actions">${
            item.physical
              ? `<button class="btn" data-sact="iface-configure" data-iface="${esc(item.name)}">Configure</button><button class="btn" data-sact="iface-link" data-iface="${esc(item.name)}" data-up="${item.state === 'up' ? '0' : '1'}">${item.state === 'up' ? 'Down' : 'Up'}</button>`
              : `<span class="hint">${esc(interfaceOwner(item.name))}</span>`
          }</td></tr>`;
        })
        .join('')}</tbody></table></div>`;
    })(),
    ports: listeners.length
      ? `<div class="table-wrap"><table class="grid" id="net-ports"><thead><tr><th>Port</th><th>Addresses</th></tr></thead><tbody>${listeners
          .map((entry) => `<tr><td><span class="mono">${esc(entry.port)}</span></td><td><span class="mono">${esc(entry.addresses.join(', '))}</span></td></tr>`)
          .join('')}</tbody></table></div>`
      : '<p class="busy">Nothing is listening.</p>',
    addresses: addressesPanel(result, server),
    netplan: netplanPanel(result),
  };

  const strip = subTabs('network', 'Network', [
    { id: 'firewall', label: 'Firewall', count: firewall.installed && readable ? firewall.rules.length : null },
    { id: 'interfaces', label: 'Interfaces', count: interfaces.length },
    { id: 'ports', label: 'Ports', count: listeners.length },
    { id: 'addresses', label: 'Addresses', count: addresses.length },
    { id: 'netplan', label: 'netplan' },
  ]);
  const view = state.subnav.network;

  return `
    <div class="logs-bar mb-2">
      <span class="busy">Firewall</span>
      ${firewallChip}
      ${toggle}
      <span class="spacer"></span>
      ${server && server.host ? `<span class="chip mono">${esc(server.host)}</span>` : ''}
      ${plan && plan.route && plan.route.gateway ? `<span class="chip">gateway ${esc(plan.route.gateway)}</span>` : ''}
      ${plan && plan.revertPending ? '<span class="chip bad">a network change reverts by itself — open netplan to keep it</span>' : ''}
    </div>
    ${strip}
    ${panels[view] || panels.firewall}`;
}

/** Why a row cannot be configured here: it is not a card netplan owns. */
function interfaceOwner(name) {
  if (name === 'lo') return 'loopback';
  if (/^(docker|br-|veth|virbr|vnet)/.test(name)) return 'Docker’s';
  return 'managed elsewhere';
}

/** How an interface gets its address, in the words Ubuntu’s Settings uses. */
function interfaceMethod(item, config) {
  if (!config) return 'not in netplan';
  if (config.dhcp4 === true) return 'Automatic (DHCP)';
  const addresses = Array.isArray(config.addresses) ? config.addresses.map(String) : [];
  if (addresses.some((value) => !value.includes(':'))) return 'Manual';
  if (config.dhcp4 === false) return 'Disabled';
  return item.addresses.length ? 'dynamic' : 'unmanaged';
}

/** The form’s opening values, read back out of what netplan already holds. */
function interfaceForm(name, entry, live) {
  const data = entry || {};
  const split = (value) => {
    const [address, prefix] = String(value).split('/');
    return { address, prefix: prefix || '' };
  };
  const addresses = Array.isArray(data.addresses) ? data.addresses.map(split) : [];
  const v4 = addresses.filter((item) => !item.address.includes(':'));
  const v6 = addresses.filter((item) => item.address.includes(':'));
  const routes = Array.isArray(data.routes) ? data.routes : [];
  const gateways = routes
    .map((route) => (route && typeof route === 'object' ? String(route.via || '') : ''))
    .filter(Boolean);
  const nameservers = (data.nameservers && data.nameservers.addresses) || [];
  const search = (data.nameservers && data.nameservers.search) || [];
  return {
    iface: name,
    mac: String((data.match && data.match.macaddress) || (live && live.mac) || '').toLowerCase(),
    renameTo: String(data['set-name'] || ''),
    ipv4: data.dhcp4 === true ? 'dhcp' : v4.length ? 'static' : data.dhcp4 === false ? 'off' : 'dhcp',
    address4: v4.length ? v4[0].address : '',
    prefix4: v4.length ? v4[0].prefix : '',
    gateway4: gateways.find((value) => !value.includes(':')) || '',
    ipv6: data.dhcp6 === true || data['accept-ra'] === true ? 'auto' : v6.length ? 'static' : 'off',
    address6: v6.length ? v6[0].address : '',
    prefix6: v6.length ? v6[0].prefix : '',
    gateway6: gateways.find((value) => value.includes(':')) || '',
    dns: Array.isArray(nameservers) ? nameservers.join(', ') : '',
    search: Array.isArray(search) ? search.join(', ') : '',
    mtu: data.mtu ? String(data.mtu) : '',
  };
}

/**
 * One card’s own screen: addressing, gateway, DNS, MTU and a new name.
 *
 * What it writes is a netplan file of its own and an apply that comes back by
 * itself after three minutes, so a configuration that cuts the link does not
 * need anybody to reach a console to undo it.
 */
function openInterfacePanel(server, name) {
  const result = (state.serverData && state.serverData.network) || {};
  const interfaces = result.interfaces || [];
  const live = interfaces.find((item) => item.name === name) || { name, addresses: [], mac: '', state: '', mtu: null };
  const entry = (((result.netplan || {}).config || {}).ethernets || {})[name] || null;
  const form = interfaceForm(name, entry, live);
  const isUp = (live.state || '') === 'up';

  // What the card is using right now. A DHCP lease lives nowhere in netplan, so
  // this is the only place a switch to manual addressing can start from.
  const liveAddress = (family) => {
    const prefix = family === 'inet' ? 'inet ' : 'inet6 ';
    const line = (live.addresses || []).map(String).find((item) => item.startsWith(prefix));
    if (!line) return null;
    const value = line.slice(prefix.length).split(/\s/)[0];
    if (family === 'inet6' && /^fe80:/i.test(value)) return null;
    const [address, size] = value.split('/');
    return { address, prefix: size || '' };
  };
  const liveV4 = liveAddress('inet');
  const liveV6 = liveAddress('inet6');
  const route = (result.netplan || {}).route;
  const liveGateway = route && route.iface === name ? route.gateway || '' : '';
  const liveDns = Array.isArray(live.dns) ? live.dns.join(', ') : '';

  const dialog = modal({
    wide: true,
    title: `Configure ${name}`,
    description: `Saving writes /etc/netplan/90-dooext-${name}.yaml and applies it. The change reverts by itself after three minutes unless you keep it.`,
    body: `
      <div class="form-grid">
        <div class="field"><label>Interface</label><div class="mono">${esc(name)}${form.mac ? ` · ${esc(form.mac)}` : ''}</div><span class="hint">${esc(
          live.state || 'unknown',
        )}${live.mtu ? ` · MTU ${esc(String(live.mtu))}` : ''}${entry && entry.source ? ` · ${esc(entry.source)}` : ' · not configured by netplan yet'}</span></div>
        <div class="field"><label for="iface-rename">Rename to</label><input id="iface-rename" value="${esc(
          form.renameTo,
        )}" placeholder="keep ${esc(name)}" autocomplete="off" /><span class="hint">15 characters or fewer. Anything naming ${esc(
          name,
        )} does not follow the card.</span></div>
      </div>

      <p class="busy stack-16">IPv4</p>
      <div class="form-grid">
        <div class="field"><label for="iface-method4">Method</label><select id="iface-method4">
          <option value="dhcp"${form.ipv4 === 'dhcp' ? ' selected' : ''}>Automatic (DHCP)</option>
          <option value="static"${form.ipv4 === 'static' ? ' selected' : ''}>Manual</option>
          <option value="off"${form.ipv4 === 'off' ? ' selected' : ''}>Disabled</option>
        </select><span class="hint">Manual starts from the address the card has now — edit it before applying.</span></div>
      </div>
      <div class="form-grid" id="iface-v4-static"${form.ipv4 === 'static' ? '' : ' hidden'}>
        <div class="field"><label for="iface-address4">Address</label><input id="iface-address4" value="${esc(
          form.address4,
        )}" placeholder="192.168.1.20" autocomplete="off" /></div>
        <div class="field"><label for="iface-prefix4">Prefix</label><input id="iface-prefix4" value="${esc(
          form.prefix4,
        )}" placeholder="24" autocomplete="off" /></div>
        <div class="field"><label for="iface-gateway4">Gateway</label><input id="iface-gateway4" value="${esc(
          form.gateway4,
        )}" placeholder="192.168.1.1" autocomplete="off" /></div>
      </div>

      <p class="busy stack-16">IPv6</p>
      <div class="form-grid">
        <div class="field"><label for="iface-method6">Method</label><select id="iface-method6">
          <option value="auto"${form.ipv6 === 'auto' ? ' selected' : ''}>Automatic</option>
          <option value="static"${form.ipv6 === 'static' ? ' selected' : ''}>Manual</option>
          <option value="off"${form.ipv6 === 'off' ? ' selected' : ''}>Disabled</option>
        </select></div>
      </div>
      <div class="form-grid" id="iface-v6-static"${form.ipv6 === 'static' ? '' : ' hidden'}>
        <div class="field"><label for="iface-address6">Address</label><input id="iface-address6" value="${esc(
          form.address6,
        )}" placeholder="fd00::20" autocomplete="off" /></div>
        <div class="field"><label for="iface-prefix6">Prefix</label><input id="iface-prefix6" value="${esc(
          form.prefix6,
        )}" placeholder="64" autocomplete="off" /></div>
        <div class="field"><label for="iface-gateway6">Gateway</label><input id="iface-gateway6" value="${esc(
          form.gateway6,
        )}" placeholder="fd00::1" autocomplete="off" /></div>
      </div>

      <div class="form-grid">
        <div class="field"><label for="iface-dns">DNS servers</label><input id="iface-dns" value="${esc(
          form.dns,
        )}" placeholder="1.1.1.1, 8.8.8.8" autocomplete="off" /><span class="hint">Separated by commas or spaces.</span></div>
        <div class="field"><label for="iface-search">Search domains</label><input id="iface-search" value="${esc(
          form.search,
        )}" placeholder="lan" autocomplete="off" /></div>
        <div class="field"><label for="iface-mtu">MTU</label><input id="iface-mtu" value="${esc(
          form.mtu,
        )}" placeholder="leave empty to keep" autocomplete="off" /></div>
      </div>
      <p class="busy stack-top-14">A change that cuts this connection comes back by itself in three minutes. Keep it from the netplan tab once you are sure the server still answers.</p>
    `,
    footer: `<button class="btn" data-close>Close</button><button class="btn" id="iface-link">Bring ${
      isUp ? 'down' : 'up'
    }</button><button class="btn primary" id="iface-apply">Apply</button>`,
  });

  const field = (id) => {
    const node = dialog.querySelector(`#${id}`);
    return node ? node.value.trim() : '';
  };
  // Only an empty box is filled: a value the person typed is never replaced by
  // the lease the server happens to hold.
  const seed = (id, value) => {
    const node = dialog.querySelector(`#${id}`);
    if (node && value && !node.value.trim()) node.value = value;
  };
  const sync = () => {
    const manual = field('iface-method4') === 'static';
    dialog.querySelector('#iface-v4-static').hidden = !manual;
    if (manual && liveV4) {
      seed('iface-address4', liveV4.address);
      seed('iface-prefix4', liveV4.prefix);
      seed('iface-gateway4', liveGateway);
    }
    if (manual) seed('iface-dns', liveDns);

    const manual6 = field('iface-method6') === 'static';
    dialog.querySelector('#iface-v6-static').hidden = !manual6;
    if (manual6 && liveV6) {
      seed('iface-address6', liveV6.address);
      seed('iface-prefix6', liveV6.prefix);
    }
  };
  dialog.querySelector('#iface-method4').addEventListener('change', sync);
  dialog.querySelector('#iface-method6').addEventListener('change', sync);
  dialog.querySelector('[data-close]').addEventListener('click', closeModal);

  dialog.querySelector('#iface-link').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.innerHTML = `<span class="spinner"></span> ${isUp ? 'Down' : 'Up'}`;
    const answer = await api.serverNetworkLink({ id: server.id, iface: name, up: !isUp });
    button.disabled = false;
    button.textContent = `Bring ${isUp ? 'down' : 'up'}`;
    if (!answer.ok) return toast(answer.error, 'bad');
    closeModal();
    toast(answer.message, 'ok');
    await loadServerTab();
    return undefined;
  });

  dialog.querySelector('#iface-apply').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.innerHTML = '<span class="spinner"></span> Applying';
    const answer = await api.serverNetworkApply({
      id: server.id,
      iface: name,
      form: {
        iface: name,
        mac: form.mac,
        renameTo: field('iface-rename'),
        ipv4: field('iface-method4'),
        address4: field('iface-address4'),
        prefix4: field('iface-prefix4'),
        gateway4: field('iface-gateway4'),
        ipv6: field('iface-method6'),
        address6: field('iface-address6'),
        prefix6: field('iface-prefix6'),
        gateway6: field('iface-gateway6'),
        dns: field('iface-dns'),
        search: field('iface-search'),
        mtu: field('iface-mtu'),
      },
    });
    button.disabled = false;
    button.textContent = 'Apply';
    if (!answer.ok) return toast(answer.error, 'bad');
    // The revert banner then names the file this apply wrote, not whichever
    // netplan file happens to sort first.
    state.netplanFile = answer.file || state.netplanFile;
    closeModal();
    toast(answer.message, 'ok');
    await loadServerTab();
    return undefined;
  });

  return undefined;
}

/** Where the machine is, where dooext looks for it, and the netplan behind both. */
function netplanInfo(result) {
  const plan = (result && result.netplan) || null;
  const addresses = (plan && plan.addresses) || [];
  const files = (plan && plan.files) || [];
  // The file the pending revert belongs to wins over whatever the editor last
  // showed: a revert that puts back the wrong file is worse than none.
  const chosen =
    files.find((file) => file.path === state.netplanFile) ||
    files.find((file) => plan && plan.pendingFile && file.path === plan.pendingFile) ||
    files[0] ||
    null;
  const route = plan && plan.route;
  const minutes = Math.max(1, Math.round(((plan && plan.revertSeconds) || 180) / 60));
  return { plan, addresses, files, chosen, route, minutes };
}

/** What the machine has, and the address this app should dial for it. */
function addressesPanel(result, server) {
  const { addresses, route } = netplanInfo(result);

  const list = addresses.length
    ? `<div class="table-wrap"><table class="grid" id="net-addresses"><thead><tr><th>Interface</th><th>Address</th><th>Assignment</th><th></th></tr></thead><tbody>${addresses
        .map(
          (entry) => `
        <tr>
          <td><span class="mono">${esc(entry.iface)}</span></td>
          <td><span class="mono">${esc(entry.cidr)}</span></td>
          <td><span class="chip">${entry.dynamic ? 'dhcp' : 'static'}</span></td>
          <td class="row-actions"><button class="btn" data-sact="net-use-address" data-address="${esc(entry.address)}">Use in dooext</button></td>
        </tr>`,
        )
        .join('')}</tbody></table></div>`
    : '<p class="busy">No addresses reported.</p>';

  return `
    ${list}
    ${route ? `<p class="busy stack-top-8">Gateway ${esc(route.gateway)}${route.iface ? ` on ${esc(route.iface)}` : ''}.</p>` : ''}

    <div class="logs-bar mt-14">
      <span class="busy">Address dooext dials</span>
      <input class="text-input" id="net-host" value="${esc(server.host)}" placeholder="192.168.1.10" autocomplete="off" />
      <input class="text-input max-96" id="net-port" value="${esc(server.port)}" autocomplete="off" />
      <button class="btn" data-sact="net-test">Test</button>
      <button class="btn primary" data-sact="net-save-address">Test &amp; save</button>
    </div>
    <p class="busy m-0">Saving changes only what this app dials. It signs in to the new address first and keeps the old one if that fails.</p>`;
}

/** The file that decides how the machine addresses itself at boot. */
function netplanPanel(result) {
  const { plan, files, chosen, minutes } = netplanInfo(result);

  const banner =
    plan && plan.revertPending
      ? `<div class="notice warn">
        <p>A network change to ${esc((chosen && chosen.path.split('/').pop()) || 'netplan')} was applied and reverts by itself in ${minutes} minute${minutes === 1 ? '' : 's'} unless you keep it. The connection you are using survives only if the new configuration still reaches this address.</p>
        <div class="actions"><button class="btn primary" data-sact="netplan-keep">Keep the change</button><button class="btn danger" data-sact="netplan-revert" data-file="${esc(chosen ? chosen.path : '')}">Revert now</button></div>
      </div>`
      : '';

  const backups = (plan && plan.backups) || [];
  const hasBackup = chosen && backups.some((entry) => entry.endsWith(`/${chosen.path.split('/').pop()}.bak`));

  const editor = chosen
    ? `<div class="logs-bar">
        ${
          files.length > 1
            ? `<select id="netplan-file">${files.map((file) => `<option value="${esc(file.path)}"${file.path === chosen.path ? ' selected' : ''}>${esc(file.path)}</option>`).join('')}</select>`
            : `<span class="mono">${esc(chosen.path)}</span>`
        }
        <span class="spacer"></span>
        <button class="btn" data-sact="netplan-check" data-file="${esc(chosen.path)}">Check</button>
        ${hasBackup ? `<button class="btn" data-sact="netplan-revert" data-file="${esc(chosen.path)}">Restore the file dooext saved</button>` : ''}
        <button class="btn danger" data-sact="netplan-apply" data-file="${esc(chosen.path)}">Apply with ${minutes}-minute revert</button>
      </div>
      <textarea id="netplan-text" class="code-area" spellcheck="false">${esc(chosen.content)}</textarea>
      <p class="busy stack-top-6">This file decides how the machine addresses itself at boot. Apply backs it up, writes it, runs netplan and arms an automatic revert — keep the change only once SSH works at the new address, or the server is left alone when the timer fires.</p>`
    : '<p class="busy">No netplan files in /etc/netplan.</p>';

  return `${banner}
    ${editor}`;
}

function meterClass(percent) {
  const value = Number(percent) || 0;
  if (value >= 90) return 'bad';
  if (value >= 75) return 'warn';
  return '';
}

/* ---------------- interactive shell ---------------- */

function serverTerminalBody(server) {
  return `
    <div class="logs-bar">
      <span class="busy">A login shell on ${esc(server.host)} as ${esc(server.user)}, over its own SSH channel. Leaving this tab closes it.</span>
      <span class="spacer"></span>
      <button class="btn" data-sact="terminal-reset">Restart shell</button>
    </div>
    <div class="terminal-host" id="terminal-host"></div>`;
}

function ensureTerminalSubscriptions() {
  if (state.terminal.subscribed) return;
  state.terminal.subscribed = true;
  api.onTerminalData(({ sessionId, data }) => {
    if (sessionId !== state.terminal.sessionId) return;
    if (state.terminal.term) state.terminal.term.write(data);
  });
  api.onTerminalClose(({ sessionId }) => {
    if (sessionId !== state.terminal.sessionId) return;
    state.terminal.sessionId = null;
    if (state.terminal.term) state.terminal.term.write('\r\n\x1b[90m[the session ended]\x1b[0m\r\n');
  });
}

async function mountTerminal(server) {
  const host = els.main.querySelector('#terminal-host');
  if (!host || !server) return;
  ensureTerminalSubscriptions();

  if (!state.terminal.term) {
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
      fontSize: 12.5,
      cursorBlink: true,
      scrollback: 5000,
      theme: {
        background: '#120827',
        foreground: '#e9e3ff',
        cursor: '#ff4fa3',
        selectionBackground: '#4a2a86',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    state.terminal.term = term;
    state.terminal.fit = fit;
    term.onData((data) => {
      const sessionId = state.terminal.sessionId;
      if (sessionId) api.serverTerminalInput(sessionId, data);
    });
    term.onResize(({ cols, rows }) => {
      const sessionId = state.terminal.sessionId;
      if (sessionId) api.serverTerminalResize(sessionId, cols, rows);
    });
    fit.fit();
  } else {
    // A re-render replaces the tab body: re-attach the live terminal instead of
    // dropping a session behind a blank panel.
    if (state.terminal.term.element && state.terminal.term.element.parentElement !== host) {
      host.appendChild(state.terminal.term.element);
    }
    state.terminal.fit.fit();
  }

  if (state.terminal.sessionId || state.terminal.opening) {
    state.terminal.term.focus();
    return;
  }

  const term = state.terminal.term;
  state.terminal.opening = true;
  const result = await api.serverTerminalOpen(server.id, { cols: term.cols, rows: term.rows });
  state.terminal.opening = false;
  if (state.terminal.term !== term) return;
  if (!result.ok) {
    term.write(`\r\n\x1b[31m${result.error}\x1b[0m\r\n`);
  } else {
    state.terminal.sessionId = result.sessionId;
    term.write(`\x1b[90mdooext · ${server.user}@${server.host} · ${term.cols}x${term.rows}\x1b[0m\r\n`);
  }
  term.focus();
}

function closeTerminal() {
  const { sessionId, term, subscribed } = state.terminal;
  if (sessionId) api.serverTerminalClose(sessionId);
  if (term) term.dispose();
  state.terminal = { sessionId: null, term: null, fit: null, opening: false, subscribed };
}

function freshServerFiles() {
  const pane = () => ({ path: null, parent: null, entries: [], selected: [], error: null });
  return { left: pane(), right: pane(), loading: false, error: null };
}

function absolutePath(dir, name) {
  return !dir || dir === '/' ? `/${name}` : `${dir}/${name}`;
}

async function loadServerFiles(server) {
  const files = state.serverFiles;
  const leftPath = files.left.path || `/home/${server.user || ''}`;
  const rightPath = files.right.path || '/';
  files.loading = true;
  if (state.server && state.serverTab === 'files') renderMain();

  const [left, right] = await Promise.all([api.serverFiles(server.id, leftPath), api.serverFiles(server.id, rightPath)]);
  state.serverFiles.loading = false;
  state.serverFiles.left = left.ok
    ? { ...left, selected: [] }
    : { path: leftPath, parent: null, entries: [], selected: [], error: left.error || 'That folder could not be read.' };
  state.serverFiles.right = right.ok
    ? { ...right, selected: [] }
    : { path: rightPath, parent: null, entries: [], selected: [], error: right.error || 'That folder could not be read.' };
  if (state.server && state.serverTab === 'files') renderMain();
}

async function openServerPane(server, side, path) {
  if (!path) return;
  const result = await api.serverFiles(server.id, path);
  if (!result.ok) return toast(result.error || 'That folder could not be read.', 'bad');
  state.serverFiles[side] = { ...result, selected: [], error: null };
  if (state.server && state.serverTab === 'files') renderMain();
  return undefined;
}

function filesPane(side) {
  const pane = state.serverFiles[side];
  const count = pane.selected.length;
  const arrow = side === 'left' ? '→' : '←';

  const rows = pane.entries
    .map((entry) => {
      const selected = pane.selected.includes(entry.name);
      const name =
        entry.kind === 'dir'
          ? `<button class="btn" data-sact="files-enter" data-pane="${side}" data-name="${esc(entry.name)}">${esc(entry.name)}/</button>`
          : `<span class="mono">${esc(entry.name)}</span>`;
      const target = entry.kind === 'link' && entry.target ? `<span class="row-note">→ ${esc(entry.target)}</span>` : '';
      return `
        <tr class="${selected ? 'selected' : ''}">
          <td><input type="checkbox" data-sact="files-select" data-pane="${side}" data-name="${esc(entry.name)}"${selected ? ' checked' : ''} /></td>
          <td>${name}${target}<span class="row-note">${esc(entry.modified)}</span></td>
          <td class="mono">${entry.kind === 'dir' ? '—' : humanBytes(entry.size)}</td>
        </tr>`;
    })
    .join('');

  return `
    <section class="pane">
      <div class="pane-head">
        <input class="text-input pane-input" id="pane-path-${side}" value="${esc(pane.path || '')}" placeholder="/var/log" autocomplete="off" spellcheck="false" />
        <span class="spacer"></span>
        <button class="btn" data-sact="files-up" data-pane="${side}"${pane.parent && pane.parent !== pane.path ? '' : ' disabled'}>Up</button>
        <button class="btn" data-sact="files-mkdir" data-pane="${side}">New folder</button>
        <button class="btn icon-only" data-sact="files-refresh-pane" data-pane="${side}" title="Read this folder again" aria-label="Read this folder again">${icon('refresh')}</button>
      </div>
      ${pane.error ? `<div class="notice bad"><p>${esc(pane.error)}</p></div>` : ''}
      ${
        pane.entries.length
          ? `<div class="table-wrap"><table class="grid"><thead><tr><th></th><th>Name</th><th>Size</th></tr></thead><tbody>${rows}</tbody></table></div>`
          : '<p class="busy pad-10">Nothing here.</p>'
      }
      <div class="pane-foot">
        <span class="busy">${count ? `${count} selected` : `${pane.entries.length} entries`}</span>
        <span class="spacer"></span>
        <button class="btn primary" data-sact="files-copy" data-pane="${side}"${count ? '' : ' disabled'}>Copy ${arrow}</button>
        <button class="btn" data-sact="files-move" data-pane="${side}"${count ? '' : ' disabled'}>Move ${arrow}</button>
        <button class="btn" data-sact="files-rename" data-pane="${side}"${count === 1 ? '' : ' disabled'}>Rename</button>
        <button class="btn danger" data-sact="files-delete" data-pane="${side}"${count ? '' : ' disabled'}>Delete</button>
      </div>
    </section>`;
}

function serverFilesBody(server) {
  const files = state.serverFiles;
  return `
    <div class="logs-bar">
      <span class="busy">Two folders on ${esc(server.host)}. Tick entries in one pane, then copy or move them into the other. A folder opens when you click it.</span>
      <span class="spacer"></span>
      <button class="btn" data-sact="files-refresh"${files.loading ? ' disabled' : ''}>${files.loading ? '<span class="spinner"></span> Reading' : `${icon('refresh')} Refresh both`}</button>
    </div>
    <div class="panes">${filesPane('left')}${filesPane('right')}</div>`;
}

/** SMART says three useful things, "no idea" and "cannot ask" — none of them mean healthy. */
function deviceHealthChip(health) {
  if (!health) return '<span class="busy">—</span>';
  if (health.status === 'pass') return `<span class="chip ok">healthy</span>`;
  if (health.status === 'fail') return `<span class="chip bad">failing</span>`;
  if (health.status === 'unsupported' || health.status === 'unavailable') {
    return `<span class="chip">${esc(health.detail || 'not reported')}</span>`;
  }
  return `<span class="chip warn">unknown</span>${health.detail ? `<span class="row-note">${esc(health.detail)}</span>` : ''}`;
}

function serverStorageBody(result) {
  const data = result || {};
  const filesystems = data.filesystems || [];
  const virtual = data.virtual || [];
  const inodes = data.inodes || [];
  const devices = data.devices || [];
  const warnings = data.warnings || [];
  const usage = state.storageUsage;

  const diskRows = filesystems.length
    ? filesystems
        .map(
          (disk) => `
        <tr>
          <td><span class="mono">${esc(disk.mount)}</span><span class="row-note">${esc(disk.filesystem)}</span></td>
          <td><span class="chip">${esc(disk.type)}</span></td>
          <td class="mono">${humanBytes(disk.sizeKb * 1024)}</td>
          <td class="mono">${humanBytes(disk.usedKb * 1024)}</td>
          <td class="mono">${humanBytes(disk.availKb * 1024)}</td>
          <td>
            <span class="mono">${disk.percent}%</span>
            <span class="meter"><span class="${meterClass(disk.percent)}" style="--w:${Math.min(100, Math.max(0, disk.percent))}%"></span></span>
          </td>
        </tr>`,
        )
        .join('')
    : '<tr><td colspan="6" class="busy">No filesystem reported itself.</td></tr>';

  const inodeRows = inodes.length
    ? inodes
        .map(
          (entry) => `
        <tr>
          <td><span class="mono">${esc(entry.mount)}</span><span class="row-note">${esc(entry.filesystem)}</span></td>
          <td class="mono">${entry.used.toLocaleString()} of ${entry.total.toLocaleString()}</td>
          <td>
            <span class="mono">${entry.percent}%</span>
            <span class="meter"><span class="${meterClass(entry.percent)}" style="--w:${Math.min(100, Math.max(0, entry.percent))}%"></span></span>
          </td>
        </tr>`,
        )
        .join('')
    : '<tr><td colspan="3" class="busy">No inode numbers to report.</td></tr>';

  const deviceRows = devices.length
    ? devices
        .map(
          (device) => `
        <tr>
          <td><span class="mono">${esc(device.name)}</span>${device.model ? `<span class="row-note">${esc(device.model)}</span>` : ''}</td>
          <td><span class="chip">${esc(device.type)}</span></td>
          <td class="mono">${device.size ? humanBytes(device.size) : '—'}</td>
          <td class="mono">${esc(device.mount || '—')}</td>
          <td><span class="chip">${device.rotational ? 'spinning' : 'solid state'}</span></td>
          <td>${deviceHealthChip(device.health)}</td>
        </tr>`,
        )
        .join('')
    : '<tr><td colspan="6" class="busy">lsblk is not available on this server.</td></tr>';

  const usageBody = !usage
    ? '<p class="busy">Measure a folder to see what takes the space.</p>'
    : usage.loading
      ? '<p class="busy row-center"><span class="spinner"></span> Measuring the folders…</p>'
      : usage.error
        ? `<div class="notice bad"><p>${esc(usage.error)}</p></div>`
        : `<p class="busy stack-10">${esc(usage.path)} holds ${humanBytes((usage.totalKb || 0) * 1024)} across ${usage.entries.length} entr${usage.entries.length === 1 ? 'y' : 'ies'} this user can read.</p>
           <div class="table-wrap"><table class="grid" id="storage-usage"><thead><tr><th>Folder</th><th>Size</th></tr></thead><tbody>${usage.entries
             .map((entry) => `<tr><td><span class="mono">${esc(entry.path)}</span></td><td class="mono">${humanBytes(entry.kb * 1024)}</td></tr>`)
             .join('')}</tbody></table></div>`;

  const panels = {
    // Warnings travel with the table they are about, so a disk at 96% is still
    // the first thing the tab says.
    filesystems: `${
      warnings.length
        ? `<div class="notice warn"><h3>Running out of room</h3><ul>${warnings.map((line) => `<li>${esc(line)}</li>`).join('')}</ul></div>`
        : ''
    }
    <div class="table-wrap">
      <table class="grid" id="storage-filesystems">
        <thead><tr><th>Mount</th><th>Type</th><th>Size</th><th>Used</th><th>Free</th><th>Full</th></tr></thead>
        <tbody>${diskRows}</tbody>
      </table>
    </div>`,
    inodes: `<p class="busy stack-10">A filesystem can refuse new files while it still has free space: that is inodes running out.</p>
    <div class="table-wrap">
      <table class="grid" id="storage-inodes">
        <thead><tr><th>Mount</th><th>Used</th><th>Full</th></tr></thead>
        <tbody>${inodeRows}</tbody>
      </table>
    </div>`,
    devices: `<div class="table-wrap">
      <table class="grid" id="storage-devices">
        <thead><tr><th>Device</th><th>Type</th><th>Size</th><th>Mounted at</th><th>Media</th><th>Health</th></tr></thead>
        <tbody>${deviceRows}</tbody>
      </table>
    </div>`,
    space: `<div class="logs-bar">
      <input class="text-input" id="storage-path" placeholder="/var" value="${esc(state.storagePath)}" autocomplete="off" spellcheck="false" />
      <button class="btn primary" data-sact="storage-scan">Measure folder</button>
      <span class="busy">One level deep, staying on that filesystem. Docker volumes live under /var/lib/docker.</span>
    </div>
    ${usageBody}`,
  };

  const strip = subTabs('storage', 'Storage', [
    { id: 'filesystems', label: 'Filesystems', count: filesystems.length },
    { id: 'inodes', label: 'Inodes', count: inodes.length },
    { id: 'devices', label: 'Devices', count: devices.length },
    { id: 'space', label: 'Space used' },
  ]);
  const view = state.subnav.storage;

  return `
    <div class="logs-bar mb-2">
      <span class="chip">${humanBytes((data.totalKb || 0) * 1024)} across ${filesystems.length} filesystem${filesystems.length === 1 ? '' : 's'}</span>
      <span class="chip">${humanBytes((data.usedKb || 0) * 1024)} used</span>
      <span class="chip ok">${humanBytes((data.availKb || 0) * 1024)} free</span>
      <span class="busy">${data.mountPoints || 0} mounts, ${virtual.length} temporary</span>
    </div>
    ${strip}
    ${panels[view] || panels.filesystems}`;
}

const JOURNAL_PRIORITIES = [
  { value: '', label: 'Everything' },
  { value: 'err', label: 'Errors and worse' },
  { value: 'warning', label: 'Warnings and worse' },
  { value: 'notice', label: 'Notices and worse' },
  { value: 'info', label: 'Info and worse' },
];

function journalLines(text, needle) {
  const source = String(text || '');
  if (!source) return '';
  const search = String(needle || '').trim().toLowerCase();
  if (!search) return source;
  return source
    .split(/\r?\n/)
    .filter((line) => line.toLowerCase().includes(search))
    .join('\n');
}

const JOURNAL_RANGES = [
  { value: '', label: 'Any time' },
  { value: '15 min ago', label: 'Last 15 minutes' },
  { value: '1 hour ago', label: 'Last hour' },
  { value: '6 hours ago', label: 'Last 6 hours' },
  { value: '24 hours ago', label: 'Last 24 hours' },
  { value: '7 days ago', label: 'Last 7 days' },
];

function serverJournalBody(result) {
  const data = result || {};
  const boots = data.boots || [];
  const journal = state.journal;
  const shown = journalLines(data.text, journal.filter);
  const lineCount = shown ? shown.split(/\r?\n/).length : 0;
  // A reload keeps the old lines on screen; say so instead of letting the new
  // filter caption sit over text it did not produce.
  const pending = state.serverBusy.has('logs:pending');

  const bootOptions = [
    { value: '0', label: 'This boot' },
    ...boots
      .filter((entry) => entry.index !== '0')
      .slice(0, 12)
      .map((entry) => ({ value: entry.index, label: `${entry.label}${entry.from ? ` · ${entry.from}` : ''}` })),
  ];

  return `
    <div class="logs-bar">
      <select id="log-priority">
        ${JOURNAL_PRIORITIES.map(
          (option) => `<option value="${esc(option.value)}"${option.value === journal.priority ? ' selected' : ''}>${esc(option.label)}</option>`,
        ).join('')}
      </select>
      <select id="log-boot">
        ${bootOptions
          .map((option) => `<option value="${esc(option.value)}"${option.value === journal.boot ? ' selected' : ''}>${esc(option.label)}</option>`)
          .join('')}
      </select>
      <input class="text-input" id="log-unit" placeholder="Unit, e.g. docker or ssh.service" value="${esc(journal.unit)}" autocomplete="off" spellcheck="false" />
      <select id="log-lines">
        ${[100, 300, 500, 1000, 2000]
          .map((count) => `<option value="${count}"${count === journal.lines ? ' selected' : ''}>${count} lines</option>`)
          .join('')}
      </select>
      <select id="log-since">
        ${JOURNAL_RANGES.map(
          (option) => `<option value="${esc(option.value)}"${option.value === journal.since ? ' selected' : ''}>${esc(option.label)}</option>`,
        ).join('')}
      </select>
      <button class="btn primary" data-sact="refresh">Apply</button>
    </div>
    <div class="logs-bar">
      <input class="text-input" id="log-filter" aria-label="Filter these log lines" placeholder="Filter these lines…" value="${esc(journal.filter)}" autocomplete="off" spellcheck="false" />
      <button class="btn${journal.follow ? ' primary' : ''}" data-sact="journal-follow">${journal.follow ? 'Following' : 'Follow'}</button>
      <button class="btn${journal.paused ? ' primary' : ''}" data-sact="journal-pause"${journal.follow ? '' : ' disabled'}>${journal.paused ? 'Resume' : 'Pause'}</button>
      <span class="chip ${data.root ? 'ok' : ''}">${data.root ? 'read as root' : 'read as this user'}</span>
      <span class="busy" id="log-caption">${journalCaption(journal, data, lineCount, pending)}</span>
    </div>
    <div class="logs"><pre id="log-text">${esc(shown || 'The journal has no lines for this filter.')}</pre></div>`;
}

function journalCaption(journal, data, lineCount, pending) {
  if (pending) return '<span class="spinner"></span> Reading';
  if (journal.paused) return `Paused · ${lineCount} line${lineCount === 1 ? '' : 's'} on screen`;
  const range = journal.since ? (JOURNAL_RANGES.find((option) => option.value === journal.since) || {}).label : '';
  return `${lineCount} line${lineCount === 1 ? '' : 's'}${journal.unit ? ` · unit ${esc(journal.unit)}` : ''}${
    range ? ` · ${esc(range)}` : ''
  }${journal.follow ? ' · following' : ''}`;
}

function serverPackagesBody(result) {
  const upgradable = (result && result.upgradable) || [];
  return `
    <div class="logs-bar">
      <input class="text-input" id="pkg-name" placeholder="Package to install, e.g. htop" autocomplete="off" spellcheck="false" />
      <button class="btn" data-sact="install-package">Install</button>
      <span class="spacer"></span>
      <button class="btn primary" data-sact="update-all">Update all packages</button>
    </div>
    <p class="busy stack-12">${upgradable.length ? `${upgradable.length} package${upgradable.length === 1 ? '' : 's'} can be upgraded.` : 'Everything installed is up to date.'}</p>
    ${
      upgradable.length
        ? `<div class="table-wrap"><table class="grid"><thead><tr><th>Package</th><th>Available</th><th>Repository</th><th></th></tr></thead><tbody>${upgradable
            .map((pkg) => `<tr><td><span class="mono">${esc(pkg.name)}</span></td><td><span class="mono">${esc(pkg.version)}</span></td><td><span class="chip">${esc(pkg.repo)}</span></td><td class="row-actions"><button class="btn" data-sact="upgrade-package" data-package="${esc(pkg.name)}">Update</button></td></tr>`)
            .join('')}</tbody></table></div>`
        : ''
    }`;
}

/** The Console tab lives in views/console.js; the shell only passes the state. */
function serverConsoleBody(server) {
  return consoleBody(server, state.console);
}

function wireServerInputs() {
  // A folded section re-renders closed unless the choice is remembered.
  const disk = els.main.querySelector('#docker-disk');
  if (disk) disk.addEventListener('toggle', () => { state.dockerDiskOpen = disk.open; });

  const filter = els.main.querySelector('#service-filter');
  if (filter) {
    filter.addEventListener('input', () => {
      state.serviceFilter = filter.value;
      const rows = els.main.querySelector('#service-rows');
      const services = state.serverData.services;
      if (rows && services) rows.innerHTML = serviceRows(services.units, state.serviceFilter, state.serviceState);
    });
  }

  const userFilter = els.main.querySelector('#user-filter');
  if (userFilter) {
    userFilter.addEventListener('input', () => {
      state.userFilter = userFilter.value;
      const rows = els.main.querySelector('#user-rows');
      const data = state.serverData.users;
      if (rows && data) rows.innerHTML = userRows(data.users, state.userFilter, data.whoami);
    });
  }

  const logPriority = els.main.querySelector('#log-priority');
  if (logPriority) {
    logPriority.addEventListener('change', () => {
      state.journal.priority = logPriority.value;
      loadServerTab();
    });
  }

  const logBoot = els.main.querySelector('#log-boot');
  if (logBoot) {
    logBoot.addEventListener('change', () => {
      state.journal.boot = logBoot.value;
      loadServerTab();
    });
  }

  const logLines = els.main.querySelector('#log-lines');
  if (logLines) {
    logLines.addEventListener('change', () => {
      state.journal.lines = Number(logLines.value) || 300;
      loadServerTab();
    });
  }

  // Copy buttons in the server panes (share links, addresses) use the same
  // data-copy contract the project tabs do.
  els.main.querySelectorAll('[data-copy]').forEach((node) =>
    node.addEventListener('click', async () => {
      await api.copy(node.dataset.copy);
      toast('Copied to clipboard');
    }),
  );

  const logSince = els.main.querySelector('#log-since');
  if (logSince) {
    logSince.addEventListener('change', () => {
      state.journal.since = logSince.value;
      loadServerTab();
    });
  }

  const logUnit = els.main.querySelector('#log-unit');
  if (logUnit) {
    const applyUnit = () => {
      const value = logUnit.value.trim();
      if (value === state.journal.unit) return;
      state.journal.unit = value;
      loadServerTab();
    };
    logUnit.addEventListener('change', applyUnit);
    logUnit.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') applyUnit();
    });
  }

  const logFilter = els.main.querySelector('#log-filter');
  if (logFilter) {
    logFilter.addEventListener('input', () => {
      state.journal.filter = logFilter.value;
      const pre = els.main.querySelector('#log-text');
      const data = state.serverData.logs;
      if (pre && data) {
        pre.textContent = journalLines(data.text, state.journal.filter) || 'The journal has no lines for this filter.';
      }
    });
  }

  ['left', 'right'].forEach((side) => {
    const input = els.main.querySelector(`#pane-path-${side}`);
    if (!input) return;
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const value = input.value.trim();
      const server = selectedServer();
      if (value && server) openServerPane(server, side, value);
    });
  });

  const netplanFile = els.main.querySelector('#netplan-file');
  if (netplanFile) {
    netplanFile.addEventListener('change', () => {
      state.netplanFile = netplanFile.value;
      renderMain();
    });
  }

  if (state.serverTab === 'terminal') {
    const server = selectedServer();
    if (server) mountTerminal(server);
  }

  const processFilter = els.main.querySelector('#process-filter');
  if (processFilter) {
    processFilter.addEventListener('input', () => {
      state.processFilter = processFilter.value;
      const rows = els.main.querySelector('#process-rows');
      const data = state.serverData.processes;
      if (rows && data) rows.innerHTML = processRows(data.processes, state.processFilter, state.processSort);
    });
  }

  const command = els.main.querySelector('#console-command');
  if (command) {
    command.addEventListener('input', () => {
      state.console.command = command.value;
    });
    command.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        runConsoleCommand();
      }
    });
  }

  const sudo = els.main.querySelector('#console-sudo');
  if (sudo) {
    sudo.addEventListener('change', () => {
      state.console.sudo = sudo.checked;
    });
  }
}

async function runConsoleCommand() {
  const server = selectedServer();
  if (!server || state.console.busy) return;
  const input = els.main.querySelector('#console-command');
  const command = ((input ? input.value : state.console.command) || '').trim();
  if (!command) return toast('Type a command first.', 'bad');

  state.console.command = command;
  state.console.busy = true;
  state.console.output = `$ ${command}\n\nrunning…`;
  renderMain();

  const result = await api.serverRun(server.id, command, state.console.sudo);
  state.console.busy = false;
  state.console.output = `$ ${command}\n\n${result.output || result.error || '(no output)'}`;
  renderMain();
  return undefined;
}

/**
 * Every action the server pane can dispatch.
 *
 * This used to be a single switch of sixty-odd cases. Each case is a named
 * handler in this table now, registered with the action registry below, so
 * `onServerAction` only decides *who* handles an action and a handler stays
 * next to the views it drives. Cases that shared a body delegate to the
 * handler that owns it, exactly as `case a: case b:` used to fall through.
 */
const SERVER_ACTIONS = {
  'system-hostname': async ({ server }) => {
    const input = els.main.querySelector('#system-hostname');
    const value = ((input && input.value) || '').trim();
    if (!value) return toast('Type a hostname first.', 'bad');
    const result = await api.serverSetHostname(server.id, value);
    if (!result.ok) return toast(result.error, 'bad');
    toast(`The hostname is now ${result.hostname}.`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'system-timezone': async ({ server }) => {
    const select = els.main.querySelector('#system-timezone');
    const zone = ((select && select.value) || '').trim();
    if (!zone) return toast('Pick a time zone first.', 'bad');
    const result = await api.serverSetTimezone(server.id, zone);
    if (!result.ok) return toast(result.error, 'bad');
    toast(`The time zone is now ${result.timezone}.`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'power': async ({ server, trigger }) => {
    const action = trigger.dataset.do;
    const stopping = action === 'shutdown';
    const dialog = modal({
      title: stopping ? `Shut down ${server.label}?` : `Reboot ${server.label}?`,
      description: stopping
        ? 'Every container and service on this server stops, and it stays off until somebody starts it again.'
        : 'Every container and service on this server restarts. The connection drops immediately and dooext cannot tell when the machine is back.',
      footer: `<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-power">${stopping ? 'Shut down' : 'Reboot'}</button>`,
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-power').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverPower(server.id, action);
      if (!result.ok) return toast(result.error, 'bad');
      toast(stopping ? `${server.label} is shutting down.` : `${server.label} is rebooting.`, 'ok');
      state.serverData = {};
      return undefined;
    });
    return undefined;
  },
  'terminal-reset': async () => {
    closeTerminal();
    renderMain();
    return undefined;
  },
  'files-refresh': async ({ server }) => {
    await loadServerFiles(server);
    return undefined;
  },
  'files-refresh-pane': (ctx) => runAction('files-enter', ctx),
  'files-up': (ctx) => runAction('files-enter', ctx),
  'files-enter': async ({ server, trigger, act }) => {
    const side = trigger.dataset.pane === 'right' ? 'right' : 'left';
    const pane = state.serverFiles[side];
    if (act === 'files-refresh-pane') return openServerPane(server, side, pane.path);
    if (act === 'files-up') return openServerPane(server, side, pane.parent || pane.path);
    return openServerPane(server, side, absolutePath(pane.path, trigger.dataset.name));
  },
  'files-select': async ({ trigger }) => {
    const side = trigger.dataset.pane === 'right' ? 'right' : 'left';
    const pane = state.serverFiles[side];
    const name = trigger.dataset.name;
    pane.selected = pane.selected.includes(name)
      ? pane.selected.filter((item) => item !== name)
      : [...pane.selected, name];
    renderMain();
    return undefined;
  },
  'files-mkdir': async ({ server, trigger }) => {
    const side = trigger.dataset.pane === 'right' ? 'right' : 'left';
    const pane = state.serverFiles[side];
    return formModal({
      title: `New folder in ${pane.path}`,
      description: 'mkdir in that folder on the server.',
      fields: [{ id: 'name', label: 'Folder name', placeholder: 'backup' }],
      confirm: 'Create',
      onConfirm: async (values) => {
        const result = await api.serverFilesMkdir(server.id, pane.path, values.name);
        return { ...result, message: `Created ${values.name}.` };
      },
    });
  },
  'files-rename': async ({ server, trigger }) => {
    const side = trigger.dataset.pane === 'right' ? 'right' : 'left';
    const pane = state.serverFiles[side];
    const name = pane.selected[0];
    if (!name) return toast('Tick exactly one entry to rename it.', 'warn');
    return formModal({
      title: `Rename ${name}`,
      description: 'mv inside that folder on the server.',
      fields: [{ id: 'name', label: 'New name', value: name }],
      confirm: 'Rename',
      onConfirm: async (values) => {
        const result = await api.serverFilesRename(server.id, absolutePath(pane.path, name), values.name);
        return { ...result, message: `Renamed ${name} to ${values.name}.` };
      },
    });
  },
  'files-delete': async ({ server, trigger }) => {
    const side = trigger.dataset.pane === 'right' ? 'right' : 'left';
    const pane = state.serverFiles[side];
    const names = pane.selected.slice();
    if (!names.length) return toast('Tick what to delete first.', 'warn');
    const dialog = modal({
      title: `Delete ${names.length} entr${names.length === 1 ? 'y' : 'ies'}?`,
      description: `rm -rf inside ${pane.path} on the server. This cannot be undone.`,
      body: `<ul class="busy ml-18">${names.map((name) => `<li class="mono">${esc(name)}</li>`).join('')}</ul>`,
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-files-delete">Delete</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-files-delete').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverFilesDelete(
        server.id,
        names.map((name) => absolutePath(pane.path, name)),
      );
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Deleted ${names.length} entr${names.length === 1 ? 'y' : 'ies'}.`, 'ok');
      await loadServerFiles(server);
      return undefined;
    });
    return undefined;
  },
  'files-copy': (ctx) => runAction('files-move', ctx),
  'files-move': async ({ server, trigger, act }) => {
    const side = trigger.dataset.pane === 'right' ? 'right' : 'left';
    const pane = state.serverFiles[side];
    const target = state.serverFiles[side === 'left' ? 'right' : 'left'];
    const names = pane.selected.slice();
    if (!names.length) return toast('Tick what to copy or move first.', 'warn');
    if (!target.path) return toast('The other pane has no folder open yet.', 'bad');

    const paths = names.map((name) => absolutePath(pane.path, name));
    const result =
      act === 'files-copy'
        ? await api.serverFilesCopy(server.id, paths, target.path)
        : await api.serverFilesMove(server.id, paths, target.path);
    if (!result.ok) return toast(result.error, 'bad');
    toast(
      `${act === 'files-copy' ? 'Copied' : 'Moved'} ${names.length} entr${names.length === 1 ? 'y' : 'ies'} to ${target.path}.`,
      'ok',
    );
    await loadServerFiles(server);
    return undefined;
  },
  'storage-scan': async ({ server }) => {
    const input = els.main.querySelector('#storage-path');
    const path = ((input && input.value) || state.storagePath || '').trim();
    if (!path) return toast('Type an absolute folder path first.', 'bad');
    state.storagePath = path;
    state.storageUsage = { loading: true, path };
    renderMain();
    const result = await api.serverStorageUsage(server.id, path);
    state.storageUsage = result.ok ? result : { error: result.error || 'That folder could not be read.', path };
    renderMain();
    if (!result.ok) toast(result.error, 'bad');
    return undefined;
  },
  'process-sort': async ({ trigger }) => {
    state.processSort = trigger.dataset.sort === 'mem' ? 'mem' : 'cpu';
    const data = state.serverData.processes;
    if (data) {
      const rows = els.main.querySelector('#process-rows');
      if (rows) rows.innerHTML = processRows(data.processes, state.processFilter, state.processSort);
    }
    renderMain();
    return undefined;
  },
  'process-signal': async ({ server, trigger }) => {
    const pid = Number(trigger.dataset.pid);
    const signal = trigger.dataset.signal;
    const send = async () => {
      const result = await api.serverSignalProcess(server.id, pid, signal);
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Sent SIG${signal} to ${pid}.`, 'ok');
      await loadServerTab();
      return undefined;
    };
    // SIGTERM lets the process shut down cleanly, so it needs no interrogation.
    if (signal !== 'KILL') return send();
    const dialog = modal({
      title: `Kill process ${pid}?`,
      description:
        'SIGKILL cannot be caught or ignored: the process dies immediately and saves nothing it has open. Data loss is possible.',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-kill">Send SIGKILL</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-kill').addEventListener('click', () => {
      closeModal();
      send();
    });
    return undefined;
  },
  'user-create': async ({ server }) => {
    const data = state.serverData.users || {};
    const shells = (data.shells || ['/bin/bash']).map((path) => ({ value: path, label: path }));
    return formModal({
      title: 'Create a Linux account',
      description: 'Runs useradd on the server. The password travels as chpasswd data, never on a command line.',
      fields: [
        { id: 'name', label: 'Username', placeholder: 'deploy', hint: 'Lowercase letters, digits, - and _' },
        { id: 'gecos', label: 'Full name', placeholder: 'Deploy user' },
        { id: 'shell', label: 'Login shell', type: 'select', options: shells, value: shells[0] && shells[0].value },
        { id: 'home', label: 'Home directory', placeholder: '/home/deploy' },
        { id: 'password', label: 'Password (optional)', type: 'password' },
        { id: 'expiryDays', label: 'Password expiry in days (optional)', placeholder: '90' },
      ],
      confirm: 'Create',
      onConfirm: async (values) => {
        const result = await api.serverCreateUser(server.id, values);
        return { ...result, message: `Created ${values.name}.` };
      },
    });
  },
  'user-details': async ({ server, trigger }) => {
    return openUserPanel(server, trigger.dataset.name);
  },
  'user-edit': async ({ server, trigger }) => {
    const user = accountByName(trigger.dataset.name);
    if (!user) return toast('That account is gone — refresh.', 'bad');
    const data = state.serverData.users || {};
    const shells = (data.shells || [user.shell]).map((path) => ({ value: path, label: path }));
    return formModal({
      title: `Edit ${user.name}`,
      description: 'Changes the full name, home directory or login shell with usermod. The username itself is not renamed.',
      fields: [
        { id: 'gecos', label: 'Full name', value: user.gecos || '' },
        { id: 'home', label: 'Home directory', value: user.home || '' },
        { id: 'shell', label: 'Login shell', type: 'select', options: shells, value: user.shell },
      ],
      onConfirm: async (values) => {
        const result = await api.serverUpdateUser(server.id, { name: user.name, ...values });
        return { ...result, message: `Updated ${user.name}.` };
      },
    });
  },
  'user-lock': async ({ server, trigger }) => {
    const name = trigger.dataset.name;
    const lock = trigger.dataset.locked !== '1';
    trigger.disabled = true;
    const result = await api.serverLockUser(server.id, name, lock);
    trigger.disabled = false;
    if (!result.ok) return toast(result.error, 'bad');
    toast(`${lock ? 'Locked' : 'Unlocked'} ${name}.`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'user-password': async ({ server, trigger }) => {
    const name = trigger.dataset.name;
    return formModal({
      title: `Password for ${name}`,
      description: 'Sent to chpasswd as base64 over stdin, so it never appears in a command line or in this app\u2019s output.',
      fields: [
        { id: 'password', label: 'New password', type: 'password' },
        { id: 'expiryDays', label: 'Password expiry in days (optional)', placeholder: '90' },
      ],
      confirm: 'Set password',
      onConfirm: async (values) => {
        const result = await api.serverUserPassword(server.id, name, values.password);
        if (!result.ok) return result;
        if (values.expiryDays) await api.serverUserExpiry(server.id, name, values.expiryDays);
        return { ...result, message: `Password changed for ${name}.` };
      },
    });
  },
  'user-expiry': async ({ server, trigger }) => {
    const name = trigger.dataset.name;
    return formModal({
      title: `Password expiry for ${name}`,
      description: 'chage -M: how many days a password may be used before it must be changed.',
      fields: [{ id: 'days', label: 'Days', placeholder: '90' }],
      confirm: 'Apply',
      onConfirm: async (values) => {
        const result = await api.serverUserExpiry(server.id, name, values.days);
        return { ...result, message: `${name} must change the password every ${values.days} days.` };
      },
    });
  },
  'user-keys': async ({ server, trigger }) => {
    return openKeysModal(server, trigger.dataset.name);
  },
  'user-delete': async ({ server, trigger }) => {
    const name = trigger.dataset.name;
    const dialog = modal({
      title: `Delete ${name}?`,
      description: 'Runs userdel on the server. The account this app is connected as, root, and system accounts cannot be deleted.',
      body: '<label class="checkbox"><input type="checkbox" id="delete-home" /> Also delete the home directory and mail spool (-r)</label>',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-delete-user">Delete</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-delete-user').addEventListener('click', async () => {
      const checkbox = dialog.querySelector('#delete-home');
      closeModal();
      const result = await api.serverDeleteUser(server.id, { name, removeHome: !!(checkbox && checkbox.checked) });
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Deleted ${name}.`, 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'group-create': async ({ server }) => {
    return formModal({
      title: 'Create a group',
      description: 'Runs groupadd on the server.',
      fields: [{ id: 'name', label: 'Group name', placeholder: 'deploy' }],
      confirm: 'Create',
      onConfirm: async (values) => {
        const result = await api.serverCreateGroup(server.id, values.name);
        return { ...result, message: `Created group ${values.name}.` };
      },
    });
  },
  'group-rename': async ({ server, trigger }) => {
    const name = trigger.dataset.group;
    return formModal({
      title: `Rename ${name}`,
      description: 'groupmod -n. sudo, admin and root cannot be renamed.',
      fields: [{ id: 'newName', label: 'New group name', value: name }],
      confirm: 'Rename',
      onConfirm: async (values) => {
        const result = await api.serverRenameGroup(server.id, name, values.newName);
        return { ...result, message: `${name} is now ${values.newName}.` };
      },
    });
  },
  'group-delete': async ({ server, trigger }) => {
    const name = trigger.dataset.group;
    const dialog = modal({
      title: `Delete group ${name}?`,
      description: 'groupdel refuses while the group is somebody\u2019s primary group, and the app refuses when it still has members.',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-delete-group">Delete group</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-delete-group').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverDeleteGroup(server.id, name);
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Deleted group ${name}.`, 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'group-members': async ({ server, trigger }) => {
    return openGroupModal(server, trigger.dataset.group);
  },
  'sudo-grant': async ({ server }) => {
    const data = state.serverData.users || {};
    const sudoMembers = (data.sudo && data.sudo.members) || [];
    const candidates = (data.users || [])
      // nobody (uid 65534) and service accounts with nologin shells are not
      // people, and adding them to sudo would only be a way to lose the box.
      .filter(
        (user) =>
          !sudoMembers.includes(user.name) &&
          !user.system &&
          user.uid < 60000 &&
          !/(nologin|false|sync|shutdown|halt)$/.test(user.shell || ''),
      )
      .map((user) => ({ value: user.name, label: user.name }));
    if (!candidates.length) return toast('Every regular account already has sudo.', 'warn');
    return formModal({
      title: 'Grant sudo access',
      description: 'Adds the account to the sudo group on the server.',
      fields: [{ id: 'name', label: 'Account', type: 'select', options: candidates, value: candidates[0].value }],
      confirm: 'Grant sudo',
      onConfirm: async (values) => {
        const result = await api.serverGrantSudo(server.id, values.name);
        return { ...result, message: `${values.name} has sudo access.` };
      },
    });
  },
  'sudo-revoke': async ({ server, trigger }) => {
    const name = trigger.dataset.name;
    const dialog = modal({
      title: `Remove sudo from ${name}?`,
      description: 'Leaves the sudo group and removes /etc/sudoers.d/<name> if it exists. The last sudo account cannot be removed.',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-revoke">Revoke sudo</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-revoke').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverRevokeSudo(server.id, name);
      if (!result.ok) return toast(result.error, 'bad');
      toast(`${name} no longer has sudo.`, 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'sudo-validate': async ({ server }) => {
    const result = await api.serverValidateSudoers(server.id);
    if (!result.ok) return toast(`sudoers: ${result.error}`, 'bad');
    toast('sudoers is valid.', 'ok');
    await loadServerTab();
    return undefined;
  },
  'share-open': async ({ trigger }) => {
    const opened = await api.openExternal(trigger.dataset.url);
    if (!opened.ok) return toast(opened.error || 'That link could not be opened.', 'bad');
    return undefined;
  },
  'share-panel': async ({ server, trigger }) => {
    try {
      return await openSharePanel(server, trigger.dataset.container);
    } catch (error) {
      return toast(`The share panel failed: ${String((error && error.message) || error)}`, 'bad');
    }
  },
  'install-docker': async ({ server }) => {
    toast('Installing Docker Engine on the server — this takes a minute.');
    const result = await api.serverDockerInstall(server.id);
    if (!result.ok) return toast(result.error, 'bad');
    toast(`Docker ${result.version} is running on ${server.host}.`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'service': async ({ server, trigger }) => {
    const unit = trigger.dataset.unit;
    const action = trigger.dataset.do;
    trigger.disabled = true;
    const result = await api.serverServiceAction(server.id, unit, action);
    trigger.disabled = false;
    if (!result.ok) return toast(result.error, 'bad');
    toast(`${action} ${unit}`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'journal-follow': async () => {
    state.journal.follow = !state.journal.follow;
    if (state.journal.follow) state.journal.paused = false;
    renderMain();
    if (state.journal.follow) {
      await refreshJournal();
      startJournalFollow();
    } else {
      stopJournalFollow();
    }
    return undefined;
  },
  'journal-pause': async () => {
    state.journal.paused = !state.journal.paused;
    renderMain();
    if (state.journal.paused) stopJournalFollow();
    else {
      await refreshJournal();
      startJournalFollow();
    }
    return undefined;
  },
  'service-state': async ({ trigger }) => {
    state.serviceState = trigger.dataset.state || 'all';
    const units = (state.serverData.services || {}).units || [];
    els.main.querySelectorAll('[data-sact="service-state"]').forEach((node) => {
      node.classList.toggle('primary', node.dataset.state === state.serviceState);
    });
    const rows = els.main.querySelector('#service-rows');
    if (rows) rows.innerHTML = serviceRows(units, state.serviceFilter, state.serviceState);
    return undefined;
  },
  'service-logs': async ({ server, trigger }) => {
    const unit = trigger.dataset.unit;
    const result = await api.serverServiceLogs(server.id, unit, 200);
    const dialog = modal({
      title: `Logs — ${unit}`,
      description: `Last 200 lines from journalctl on ${esc(server.host)}.`,
      body: `<div class="logs"><pre>${esc(result.text || result.error || '(no output)')}</pre></div>`,
      footer: '<button class="btn primary" data-close>Close</button>',
      wide: true,
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    return undefined;
  },
  'container': async ({ server, trigger }) => {
    const container = trigger.dataset.container;
    const action = trigger.dataset.do;
    trigger.disabled = true;
    const result = await api.serverContainerAction(server.id, container, action);
    trigger.disabled = false;
    if (!result.ok) return toast(result.error, 'bad');
    toast(`${action} ${container}`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'container-detail': async ({ server, trigger }) => {
    await openContainerDetail(server, trigger.dataset.container);
    return undefined;
  },
  'container-remove': async ({ server, trigger }) => {
    const container = trigger.dataset.container;
    const dialog = modal({
      title: `Remove ${container}?`,
      description: `Removes the container on ${esc(server.host)} even if it is running. Volumes stay on the server.`,
      body: '',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-container-remove">Remove</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-container-remove').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverContainerAction(server.id, container, 'rm');
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Removed ${container}`, 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'docker-remove': async ({ server, trigger }) => {
    const kind = trigger.dataset.kind;
    const ref = trigger.dataset.ref;
    // A volume can hold a database, so nothing is deleted on a single click.
    const dialog = modal({
      title: `Remove ${kind} ${ref}?`,
      description: `Runs <code>docker ${kind === 'image' ? 'rmi' : 'rm'}</code> on ${esc(server.host)}. ${
        kind === 'volume' ? 'Anything stored in this volume is lost for good.' : 'Docker refuses while something still uses it.'
      }`,
      body: '',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-docker-remove">Remove</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-docker-remove').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverDockerRemove({ id: server.id, kind, ref });
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Removed ${ref}.`, 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'docker-prune': async ({ server, trigger }) => {
    const target = trigger.dataset.target;
    const labels = {
      containers: 'remove every stopped container',
      images: 'remove the unused images',
      'images-all': 'remove every image no container uses',
      volumes: 'remove the unused volumes',
      networks: 'remove the unused networks',
      builder: 'clear the build cache',
    };
    const dialog = modal({
      title: 'Clean up docker?',
      description: `This will ${esc(labels[target] || target)} on ${esc(server.host)}. Data in use is never touched.`,
      body: '',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-prune">Clean up</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-prune').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverDockerPrune({ id: server.id, target });
      if (!result.ok) return toast(result.error, 'bad');
      toast(result.reclaimed ? `Reclaimed ${result.reclaimed}.` : 'Cleaned up — nothing to reclaim.', 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'backup-create': async ({ server, trigger }) => {
    const kind = trigger.dataset.kind;
    let payload = { id: server.id };
    if (kind === 'database') {
      payload = { ...payload, kind: 'database', container: trigger.dataset.container, database: trigger.dataset.database, user: trigger.dataset.user };
    } else {
      const input = els.main.querySelector('#backup-path');
      const path = kind === 'folder' ? trigger.dataset.path : input ? input.value.trim() : '';
      if (!path) return toast('Type the folder to archive first.', 'bad');
      payload = { ...payload, kind: 'folder', path };
    }

    // A dump can take minutes, so the button says so instead of looking dead.
    const label = trigger.textContent;
    trigger.disabled = true;
    trigger.innerHTML = '<span class="spinner"></span> Working';
    const result = await api.serverBackupCreate(payload);
    if (!result.ok) {
      trigger.disabled = false;
      trigger.textContent = label;
      return toast(result.error, 'bad');
    }
    toast(`Wrote ${result.name}`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'backup-restore': async ({ server, trigger }) => {
    const name = trigger.dataset.name;
    const isDatabase = trigger.dataset.kind === 'database';
    const label = trigger.dataset.label || 'restore';
    const suggested = `${label.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}_restore`;
    formModal({
      title: isDatabase ? 'Restore a database dump' : 'Extract a folder archive',
      description: isDatabase
        ? 'The dump is restored into a new database, so the original is left exactly as it is.'
        : 'The archive is extracted into a folder that does not exist yet, or is empty.',
      fields: isDatabase
        ? [{ id: 'restore-db', key: 'database', label: 'New database name', value: suggested, hint: 'Lowercase letters, digits and underscores.' }]
        : [
            {
              id: 'restore-target',
              key: 'target',
              label: 'Folder to extract into',
              placeholder: `/home/${server.user}/restores/${label}`,
              hint: 'Absolute path, no spaces. It must not exist yet, or must be empty.',
            },
          ],
      confirm: 'Restore',
      onConfirm: async (values) => {
        const result = isDatabase
          ? await api.serverBackupRestore({ id: server.id, name, database: values.database })
          : await api.serverBackupRestore({ id: server.id, name, target: values.target });
        if (!result.ok) return result;
        return { ok: true, message: isDatabase ? `Restored into ${result.database}` : `Extracted into ${result.target}` };
      },
    });
    return undefined;
  },
  'backup-download': async ({ server, trigger }) => {
    trigger.disabled = true;
    const result = await api.serverBackupDownload({ id: server.id, name: trigger.dataset.name });
    trigger.disabled = false;
    if (result.canceled) return undefined;
    if (!result.ok) return toast(result.error, 'bad');
    toast(`Saved to ${result.path}`, 'ok');
    return undefined;
  },
  'backup-delete': async ({ server, trigger }) => {
    const name = trigger.dataset.name;
    const dialog = modal({
      title: 'Delete this backup?',
      description: `${esc(name)} is removed from ${esc(server.host)}. This cannot be undone.`,
      body: '',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-backup-delete">Delete</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-backup-delete').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverBackupDelete({ id: server.id, name });
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Deleted ${name}`, 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'backup-schedule-set': async ({ server, trigger }) => {
    const dbSelect = els.main.querySelector('#schedule-database');
    const option = dbSelect && dbSelect.selectedOptions[0];
    if (!dbSelect || !option) return toast('Pick the database to dump.', 'warn');
    const hour = Number((els.main.querySelector('#schedule-hour') || {}).value);
    const keepDays = Number((els.main.querySelector('#schedule-keep') || {}).value);
    trigger.disabled = true;
    const result = await api.serverBackupScheduleSet({
      id: server.id,
      database: dbSelect.value,
      container: option.dataset.container,
      user: option.dataset.user,
      hour,
      keepDays,
    });
    trigger.disabled = false;
    if (!result.ok) return toast(result.error, 'bad');
    toast(`Daily backup of ${dbSelect.value} at ${String(hour).padStart(2, '0')}:15.`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'backup-schedule-clear': async ({ server }) => {
    const dialog = modal({
      title: 'Remove the scheduled backup?',
      description: `The timer stops and its files are deleted from ${esc(server.host)}. Backups already written stay in the backup folder.`,
      body: '',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-schedule-clear">Remove</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-schedule-clear').addEventListener('click', async () => {
      closeModal();
      const result = await api.serverBackupScheduleClear(server.id);
      if (!result.ok) return toast(result.error, 'bad');
      toast('Scheduled backup removed.', 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'firewall': async ({ server, trigger }) => {
    const input = els.main.querySelector('#fw-port');
    const port = input ? input.value.trim() : '';
    if (!port) return toast('Type a port first.', 'bad');
    trigger.disabled = true;
    const result = await api.serverFirewallRule(server.id, port, trigger.dataset.do);
    trigger.disabled = false;
    if (!result.ok) return toast(result.error, 'bad');
    const done = (result.message || '').split(/\r?\n/).filter(Boolean).pop();
    toast(done || `ufw ${trigger.dataset.do} ${port}`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'firewall-toggle': async ({ server, trigger }) => {
    const enable = trigger.dataset.on === '1';
    const port = Number(server.port) || 22;
    const dialog = modal({
      title: enable ? 'Enable the firewall?' : 'Disable the firewall?',
      description: enable
        ? `ufw starts filtering at once and on every boot. dooext allows SSH on ${port}/tcp first, so this connection stays open.`
        : 'ufw stops filtering at once and stays off after a reboot: every port on this server becomes reachable unless something else is blocking it.',
      body: enable
        ? '<p class="busy m-0">Add the ports this server really needs (8069 for Odoo, 80/443 for a web front end) on this tab before relying on it.</p>'
        : '<p class="busy m-0">Its rules are kept, so enabling it again puts them back.</p>',
      footer: `<button class="btn" data-close>Cancel</button><button class="btn ${enable ? 'primary' : 'danger'}" id="do-firewall-toggle">${enable ? 'Enable ufw' : 'Disable ufw'}</button>`,
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-firewall-toggle').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.innerHTML = '<span class="spinner"></span> Working';
      const result = await api.serverFirewallToggle(server.id, enable);
      closeModal();
      if (!result.ok) return toast(result.error, 'bad');
      toast(result.message || (enable ? 'The firewall is on.' : 'The firewall is off.'), 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'net-use-address': async ({ trigger }) => {
    const hostInput = els.main.querySelector('#net-host');
    if (hostInput && trigger.dataset.address) {
      hostInput.value = trigger.dataset.address;
      hostInput.focus();
    }
    return undefined;
  },
  'net-test': (ctx) => runAction('net-save-address', ctx),
  'net-save-address': async ({ server, trigger, act }) => {
    const hostInput = els.main.querySelector('#net-host');
    const portInput = els.main.querySelector('#net-port');
    const host = ((hostInput && hostInput.value) || '').trim();
    const port = Number((portInput && portInput.value) || server.port) || 22;
    if (!host) return toast('Type the address dooext should dial.', 'bad');
    if (!Number.isInteger(port) || port < 1 || port > 65535) return toast('Ports run from 1 to 65535.', 'bad');

    const payload = { ...server, host, port };
    trigger.disabled = true;
    const tested = await api.testServer(payload);
    trigger.disabled = false;
    if (!tested.ok) return toast(`No answer at ${host}:${port} — ${tested.error}`, 'bad');
    if (act === 'net-test') return toast(`Signed in as ${tested.user} at ${host}:${port}.`, 'ok');

    const saved = await api.saveServer(payload);
    if (!saved.ok) return toast(saved.error, 'bad');
    state.servers = saved.servers || state.servers;
    renderServers();
    toast(`dooext now dials ${host}:${port}.`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'netplan-check': async ({ server, trigger }) => {
    const payload = netplanDraft(trigger.dataset.file);
    if (!payload) return toast('No netplan file is open.', 'bad');
    trigger.disabled = true;
    const result = await api.serverNetplanCheck({ id: server.id, ...payload });
    trigger.disabled = false;
    return toast(result.ok ? result.message : result.error, result.ok ? 'ok' : 'bad');
  },
  'netplan-apply': async ({ server, trigger }) => {
    const payload = netplanDraft(trigger.dataset.file);
    if (!payload) return toast('No netplan file is open.', 'bad');
    const minutes = 3;
    const dialog = modal({
      title: `Apply ${payload.file.split('/').pop()}?`,
      description: `dooext backs the file up, writes this text, runs netplan generate and, if that is accepted, applies it. The change reverts by itself in ${minutes} minutes unless you keep it.`,
      body: '<p class="busy m-0">If the new configuration drops this SSH session, nothing is lost: the timer puts the previous file back and applies it again.</p>',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-netplan-apply">Apply</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-netplan-apply').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.innerHTML = '<span class="spinner"></span> Applying';
      const result = await api.serverNetplanApply({ id: server.id, ...payload });
      closeModal();
      if (!result.ok) return toast(result.error, 'bad');
      toast(result.message, 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'iface-configure': async ({ server, trigger }) => {
    return openInterfacePanel(server, trigger.dataset.iface);
  },
  'iface-link': async ({ server, trigger }) => {
    const iface = trigger.dataset.iface;
    const up = trigger.dataset.up === '1';
    const result = await api.serverNetworkLink({ id: server.id, iface, up });
    if (!result.ok) return toast(result.error, 'bad');
    toast(result.message, 'ok');
    await loadServerTab();
    return undefined;
  },
  'netplan-keep': async ({ server }) => {
    const result = await api.serverNetplanKeep(server.id);
    if (!result.ok) return toast(result.error, 'bad');
    toast(result.message, 'ok');
    await loadServerTab();
    return undefined;
  },
  'netplan-revert': async ({ server, trigger }) => {
    const file = trigger.dataset.file;
    const dialog = modal({
      title: 'Restore the netplan file dooext saved?',
      description: 'The copy taken before the last apply is written back and applied immediately, without waiting for any timer.',
      body: `<p class="busy m-0">${esc(file || 'the netplan file')} goes back to the copy dooext saved before the last apply.</p>`,
      footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-netplan-revert">Revert</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-netplan-revert').addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.innerHTML = '<span class="spinner"></span> Reverting';
      const result = await api.serverNetplanRevert({ id: server.id, file });
      closeModal();
      if (!result.ok) return toast(result.error, 'bad');
      toast(result.message, 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'upgrade-package': async ({ server, trigger }) => {
    const name = trigger.dataset.package;
    const label = trigger.textContent;
    trigger.disabled = true;
    trigger.innerHTML = '<span class="spinner"></span> Updating';
    const result = await api.serverInstallPackage(server.id, name);
    trigger.disabled = false;
    trigger.textContent = label;
    if (!result.ok) return toast(result.error, 'bad');
    toast(`Updated ${name}.`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'install-package': async ({ server }) => {
    const input = els.main.querySelector('#pkg-name');
    const name = input ? input.value.trim() : '';
    if (!name) return toast('Type a package name first.', 'bad');
    const result = await api.serverInstallPackage(server.id, name);
    if (!result.ok) return toast(result.error, 'bad');
    toast(`Installed ${result.name}.`, 'ok');
    await loadServerTab();
    return undefined;
  },
  'update-all': async ({ server }) => {
    const dialog = modal({
      title: 'Update all packages?',
      description: `Runs <code>apt-get update</code> then <code>apt-get upgrade</code> on ${esc(server.host)}. Services may restart while it runs.`,
      body: '',
      footer: '<button class="btn" data-close>Cancel</button><button class="btn primary" id="do-update">Update</button>',
    });
    dialog.querySelector('[data-close]').addEventListener('click', closeModal);
    dialog.querySelector('#do-update').addEventListener('click', async () => {
      closeModal();
      toast('Upgrading packages — this can take several minutes.');
      const result = await api.serverUpdateAll(server.id);
      if (!result.ok) return toast(result.error, 'bad');
      toast('Packages are up to date.', 'ok');
      await loadServerTab();
      return undefined;
    });
    return undefined;
  },
  'quick': async ({ trigger }) => {
    state.console.command = trigger.dataset.cmd;
    const input = els.main.querySelector('#console-command');
    if (input) input.value = state.console.command;
    return runConsoleCommand();
  },
  'run': async () => {
    return runConsoleCommand();
  },
};

registerActions(SERVER_ACTIONS);

async function onServerAction(act, trigger) {
  const server = selectedServer();
  if (!server) return;
  // Anything an action asks the server belongs to the tab that is open: the
  // job strip groups by tab from this mark.
  state.jobTab = state.serverTab;

  // One registry for every server action — see src/renderer/actions.js. An
  // unknown name is a no-op, which is what the old switch did as well.
  return runAction(act, { server, trigger, app: serverApp });
}

/* ---------------- remote file manager ---------------- */

async function loadFiles(relative) {
  const current = project(state.selected);
  if (!current || current.kind !== 'remote') return;

  state.files.loading = true;
  state.files.error = null;
  renderMain();

  const result = await api.filesList(current.name, relative || '');
  state.files.loading = false;
  if (!result.ok) {
    state.files.entries = null;
    state.files.error = result.error;
  } else {
    state.files.root = result.root || '';
    state.files.path = result.path || '';
    state.files.entries = result.entries || [];
    state.files.viewer = null;
  }
  renderMain();
}

async function openFile(relative) {
  const current = project(state.selected);
  if (!current) return;
  const result = await api.filesRead(current.name, relative);
  if (!result.ok) return toast(result.error, 'bad');

  state.files.viewer = {
    path: relative,
    mode: 'edit',
    text: result.text,
    size: result.size,
    truncated: !!result.truncated,
    binary: !!result.binary,
    editable: !result.binary && !result.truncated,
    dirty: false,
  };
  renderMain();
  return undefined;
}

async function tailFile(relative) {
  const current = project(state.selected);
  if (!current) return;
  const result = await api.filesTail(current.name, relative, 200);
  if (!result.ok) return toast(result.error, 'bad');

  state.files.viewer = { path: relative, mode: 'tail', text: result.text, editable: false, dirty: false };
  renderMain();
  return undefined;
}

async function refreshTail() {
  const current = project(state.selected);
  const viewer = state.files.viewer;
  if (!current || !viewer || viewer.mode !== 'tail') return;
  const result = await api.filesTail(current.name, viewer.path, 200);
  if (!result.ok) return;
  viewer.text = result.text;
  const pre = els.main.querySelector('#file-tail');
  if (pre) pre.textContent = viewer.text || '(empty)';
}

async function saveFile() {
  const current = project(state.selected);
  const viewer = state.files.viewer;
  if (!current || !viewer) return;
  const result = await api.filesWrite(current.name, viewer.path, viewer.text);
  if (!result.ok) return toast(result.error, 'bad');
  viewer.dirty = false;
  toast(`Saved ${viewer.path}.`, 'ok');
  renderMain();
  return undefined;
}

function confirmDeleteEntry(relative) {
  const current = project(state.selected);
  const dialog = modal({
    title: `Delete ${relative}?`,
    description: 'Runs <code>rm -rf</code> on the server copy. The project folder on this PC is untouched.',
    body: '',
    footer: '<button class="btn" data-close>Cancel</button><button class="btn danger" id="do-file-delete">Delete</button>',
  });
  dialog.querySelector('[data-close]').addEventListener('click', closeModal);
  dialog.querySelector('#do-file-delete').addEventListener('click', async () => {
    closeModal();
    const result = await api.filesDelete(current.name, relative);
    if (!result.ok) return toast(result.error, 'bad');
    toast(`Deleted ${relative}.`, 'ok');
    state.files.viewer = null;
    await loadFiles(state.files.path);
    return undefined;
  });
}

async function onFileAction(act, trigger) {
  const current = project(state.selected);
  if (!current) return;

  switch (act) {
    case 'go':
      return loadFiles(trigger.dataset.path || '');

    case 'refresh':
      return loadFiles(state.files.path);

    case 'upload': {
      const result = await api.filesUpload(current.name, state.files.path);
      if (result.canceled) return undefined;
      if (!result.ok) return toast(result.error, 'bad');
      toast(`Uploaded ${result.uploaded.length} item${result.uploaded.length === 1 ? '' : 's'}.`, 'ok');
      return loadFiles(state.files.path);
    }

    case 'open-file':
      return openFile(trigger.dataset.path);

    case 'tail':
      return tailFile(trigger.dataset.path);

    case 'delete':
      return confirmDeleteEntry(trigger.dataset.path);

    case 'file-save':
      return saveFile();

    case 'file-close':
      state.files.viewer = null;
      return renderMain();

    case 'tail-refresh':
      return refreshTail();

    case 'logs':
      return selectTab('logs');

    default:
      return undefined;
  }
}

function renderCrumbs(root) {
  const parts = (state.files.path || '').split('/').filter(Boolean);
  const crumbs = [`<button class="crumb" data-fact="go" data-path="">${esc(root || 'project folder')}</button>`];
  let walked = '';
  parts.forEach((part) => {
    walked = walked ? `${walked}/${part}` : part;
    crumbs.push(`<button class="crumb" data-fact="go" data-path="${esc(walked)}">${esc(part)}</button>`);
  });
  return crumbs.join(' <span class="sep">/</span> ');
}

function renderFilesTab(current) {
  if (current.kind !== 'remote') {
    return `
      <div class="notice">
        <h3>This application runs on this PC</h3>
        <p>Its files are already local, so Explorer and VS Code are the better tool. The file manager is for a stack whose folder lives on a server.</p>
        <div class="actions"><button class="btn" data-act="open-location">Open Location</button><button class="btn" data-act="vscode">Open in VS Code</button></div>
      </div>`;
  }

  const files = state.files;
  if (files.viewer) return renderFileViewer(files.viewer);

  return `
    <div class="logs-bar">
      <div class="crumbs">${renderCrumbs(files.root || (current.remote ? current.remote.path : ''))}</div>
      <span class="spacer"></span>
      <button class="btn" data-fact="upload" ${files.loading ? 'disabled' : ''}>Upload…</button>
      <button class="btn" data-fact="refresh" ${files.loading ? 'disabled' : ''}>${files.loading ? '<span class="spinner"></span> Reading' : `${icon('refresh')} Refresh`}</button>
      <button class="btn" data-fact="logs">Container logs</button>
    </div>
    ${files.error ? `<div class="notice bad"><h3>Could not read that folder</h3><p>${esc(files.error)}</p></div>` : ''}
    ${
      !files.entries
        ? '<p class="busy">Loading…</p>'
        : files.entries.length
          ? `<div class="table-wrap"><table class="grid"><thead><tr><th>Name</th><th>Size</th><th>Modified</th><th></th></tr></thead><tbody>${files.entries
              .map((entry) => fileRow(entry))
              .join('')}</tbody></table></div>`
          : '<p class="busy">This folder is empty.</p>'
    }
    <p class="busy mt-14">Edits and deletes act on the copy on the server. Odoo itself logs to the container — use <em>Container logs</em> for that.</p>`;
}

function fileRow(entry) {
  const isDir = entry.kind === 'dir';
  const relative = state.files.path ? `${state.files.path}/${entry.name}` : entry.name;
  return `
    <tr>
      <td>
        <span class="mono">${esc(entry.name)}</span>${isDir ? ' <span class="chip">dir</span>' : ''}
        ${entry.kind === 'link' ? `<span class="row-note">link${entry.target ? ` → ${esc(entry.target)}` : ''}</span>` : ''}
      </td>
      <td><span class="mono">${isDir ? '—' : esc(humanBytes(entry.size))}</span></td>
      <td><span class="busy">${esc(entry.modified || '')}</span></td>
      <td class="row-actions">
        ${
          isDir
            ? `<button class="btn" data-fact="go" data-path="${esc(relative)}">Open</button>`
            : `<button class="btn" data-fact="open-file" data-path="${esc(relative)}">Edit</button><button class="btn" data-fact="tail" data-path="${esc(relative)}">Tail</button>`
        }
        <button class="btn danger" data-fact="delete" data-path="${esc(relative)}">Delete</button>
      </td>
    </tr>`;
}

function renderFileViewer(viewer) {
  const editable = viewer.mode === 'edit' && viewer.editable;
  const notes = [];
  if (viewer.binary) notes.push('binary file — not shown');
  if (viewer.truncated) notes.push('too large to edit here — showing the first part');

  return `
    <div class="logs-bar">
      <span class="mono">${esc(viewer.path)}</span>
      ${viewer.size != null ? `<span class="chip">${esc(humanBytes(viewer.size))}</span>` : ''}
      ${viewer.mode === 'tail' ? '<span class="chip">last 200 lines</span>' : ''}
      ${viewer.dirty ? '<span class="chip warn">unsaved changes</span>' : ''}
      ${notes.map((note) => `<span class="chip warn">${esc(note)}</span>`).join(' ')}
      <span class="spacer"></span>
      ${
        viewer.mode === 'tail'
          ? '<button class="btn" data-fact="tail-refresh">Refresh</button>'
          : `<button class="btn primary" data-fact="file-save" ${editable ? '' : 'disabled'}>Save</button>`
      }
      <button class="btn" data-fact="file-close">Back to files</button>
    </div>
    ${
      viewer.mode === 'tail'
        ? `<div class="logs"><pre id="file-tail">${esc(viewer.text || '(empty)')}</pre></div>`
        : `<textarea class="file-editor" id="file-editor" spellcheck="false" ${editable ? '' : 'readonly'}>${esc(viewer.text || '')}</textarea>`
    }`;
}

/* ---------------- boot ---------------- */

async function boot() {
  // Light / Dark / System: one attribute on <html>, remembered per profile.
  initTheme();
  const info = await api.info();
  if (!info.ok) {
    toast(info.error, 'bad');
    return;
  }
  state.info = info;
  state.servers = info.servers || [];
  renderServers();
  // The two sidebar columns are list boxes to the keyboard: one tab stop each.
  wireRovingNav(els.list);
  wireRovingNav(els.serverList);

  // The nav column outlives every repaint, so its section rows are handled by
  // one listener here instead of one per row.
  els.serverList.addEventListener('click', (event) => {
    const section = event.target.closest('[data-stab]');
    if (section) selectServerTab(section.dataset.stab);
  });
  // Column edges on any data grid: drag or arrow keys, widths remembered.
  initGridResizing(els.main, { onReset: () => renderMain() });

  els.newProject.addEventListener('click', newProjectModal);
  els.settings.addEventListener('click', () => openSettings());
  els.sidebarToggle.addEventListener('click', () => {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    applySidebar();
  });
  applySidebar();
  els.main.addEventListener('click', (event) => {
    // A row is a link to its own drawer; its buttons still do their own thing.
    const row = event.target.closest('tr[data-user]');
    if (row && !event.target.closest('button, a, input, select, label')) {
      onServerAction('user-details', { dataset: { name: row.dataset.user } });
      return;
    }
    const trigger = event.target.closest('[data-act]');
    if (trigger && !trigger.disabled) {
      onAction(trigger.dataset.act);
      return;
    }
    const serverTrigger = event.target.closest('[data-sact]');
    if (serverTrigger && !serverTrigger.disabled) {
      onServerAction(serverTrigger.dataset.sact, serverTrigger);
      return;
    }
    const fileTrigger = event.target.closest('[data-fact]');
    if (fileTrigger && !fileTrigger.disabled) onFileAction(fileTrigger.dataset.fact, fileTrigger);
  });
  els.openRoot.addEventListener('click', async () => {
    // shell.openPath is the supported way to open a folder; a file:// URL is a
    // browser-style request and can be ignored by the shell.
    const result = await api.openRoot();
    if (!result.ok) toast(result.error, 'bad');
  });
  // A row that opens a drawer must be reachable from the keyboard too.
  els.main.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const row = event.target.closest && event.target.closest('tr[data-user]');
    if (!row || event.target !== row) return;
    event.preventDefault();
    onServerAction('user-details', { dataset: { name: row.dataset.user } });
  });

  // A row menu closes as soon as the click lands anywhere else.
  document.addEventListener('click', (event) => {
    if (event.target.closest('.menu-wrap')) return;
    document.querySelectorAll('.row-menu').forEach((node) => {
      node.hidden = true;
    });
    document.querySelectorAll('[data-sact="user-menu"]').forEach((node) => node.setAttribute('aria-expanded', 'false'));
  });

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      openPalette();
      return;
    }
    if (event.key === 'Escape' && !els.panel.hidden) closeModal();
  });

  // The job strip is fed by the main process as each command starts and ends.
  api.onJob((job) => recordJob(job));
  pingServers();
  window.setInterval(pingServers, 60000);
  window.addEventListener('resize', () => {
    if (state.serverTab === 'terminal' && state.terminal.term && state.terminal.fit) state.terminal.fit.fit();
  });
  api.onMenu((target) => {
    if (target === 'settings') openSettings();
  });

  // Long operations (starting a stack, installing Odoo's base modules) report
  // what they are doing; paint it into whichever progress slot is on screen.
  api.onProgress((payload) => {
    state.progress = payload;
    document.querySelectorAll('[data-progress]').forEach((node) => {
      node.textContent = payload.message || '';
    });
  });

  await refreshProjects(false);
  await refreshSite();

  // Light polling: container state every tick, site/database state every third
  // tick, logs only while that tab is open. Skipped while a dialog is open.
  let tick = 0;
  setInterval(async () => {
    if (state.busy.size || !els.panel.hidden || state.server) return;
    tick += 1;
    await refreshStatus();
    if (tick % 3 === 0) await refreshSite();
    if (state.tab === 'logs' && state.logs.auto) await refreshLogs();
    if (state.tab === 'files' && state.files.viewer && state.files.viewer.mode === 'tail') await refreshTail();
  }, 5000);
}

boot();
