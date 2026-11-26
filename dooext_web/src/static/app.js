'use strict';

/**
 * dooext-web browser client. Vanilla DOM, no framework and no inline handlers:
 * everything is built with createElement/textContent so a file name can never
 * become markup.
 */

const state = {
  user: null,
  config: null,
  overview: null,
  view: 'overview',
  files: { path: '.', entries: [], filter: '', loading: false, error: null },
  projects: { list: [], root: '', missingRoot: false, loading: false, error: null },
};

const ICONS = {
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  projects: 'M21 8l-9-5-9 5v8l9 5 9-5V8zM3 8l9 5 9-5M12 13v8',
  files: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  console: 'M4 5h16v14H4zM8 10l3 2-3 2M13 14h4',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4',
  download: 'M12 3v12M7 10l5 5 5-5M5 21h14',
  upload: 'M12 21V9M7 14l5-5 5 5M5 3h14',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  pencil: 'M4 20h4l10-10-4-4L4 16z',
  plus: 'M12 5v14M5 12h14',
  refresh: 'M20 11a8 8 0 1 0-2 6M20 5v6h-6',
  up: 'M12 19V5M6 11l6-6 6 6',
  play: 'M7 4l12 8-12 8z',
  stop: 'M6 6h12v12H6z',
  restart: 'M4 12a8 8 0 1 1 3 6.2M4 6v6h6',
  logs: 'M4 5h16M4 12h16M4 19h10',
  close: 'M6 6l12 12M18 6L6 18',
  save: 'M5 3h11l3 3v15H5zM8 3v5h7V3M8 13h8v8H8z',
};

function icon(name, className = '') {
  const span = document.createElement('span');
  span.className = 'icon-wrap';
  span.innerHTML = `<svg class="icon ${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[name] || ICONS.file}"/></svg>`;
  return span.firstElementChild;
}

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function fmtBytes(value) {
  const n = Number(value) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = n / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function toast(message, kind = 'info') {
  const box = document.getElementById('toasts');
  const node = h('div', { class: `toast ${kind === 'error' ? 'error' : ''}` }, message);
  box.append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 250);
  }, kind === 'error' ? 6500 : 3800);
  return {
    update(text) {
      node.textContent = text;
    },
    remove() {
      node.remove();
    },
  };
}

async function api(path, { method = 'GET', body } = {}) {
  const init = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  let data;
  try {
    data = await response.json();
  } catch {
    data = { ok: false, error: `The server answered ${response.status} without JSON.` };
  }
  if (response.status === 401 && state.user) {
    state.user = null;
    showLogin('Your session ended. Sign in again.');
    throw new Error(data.error || 'Not signed in.');
  }
  if (!response.ok || data.ok === false) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

/* ---------- modal ---------- */

function openModal({ title, subtitle, body, footer = [], small = false, onClose = null }) {
  const root = document.getElementById('modal-root');
  const close = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
    if (onClose) onClose();
  };
  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };

  const panel = h(
    'div',
    { class: `modal ${small ? 'small' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h(
      'div',
      { class: 'modal-head' },
      h('h3', {}, title),
      subtitle ? h('span', { class: 'muted' }, subtitle) : null,
      h('button', { class: 'btn btn-ghost btn-icon', type: 'button', 'aria-label': 'Close', onclick: close }, icon('close')),
    ),
    h('div', { class: 'modal-body' }, body),
    footer.length ? h('div', { class: 'modal-foot' }, ...footer) : null,
  );

  const backdrop = h('div', {
    class: 'modal-backdrop',
    onclick: (event) => {
      if (event.target === backdrop) close();
    },
  }, panel);

  root.append(backdrop);
  document.addEventListener('keydown', onKey);
  const focusable = panel.querySelector('input, textarea, button');
  if (focusable) setTimeout(() => focusable.focus(), 30);
  return { close, panel };
}

function promptDialog({ title, label, value = '', confirmLabel = 'Save', selectBasename = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      modal.close();
      resolve(result);
    };

    const input = h('input', { type: 'text', value });
    const form = h('form', {
      onsubmit: (event) => {
        event.preventDefault();
        const next = input.value.trim();
        if (!next) {
          input.focus();
          return;
        }
        finish(next);
      },
    }, h('label', { class: 'field' }, h('span', {}, label), input));

    const modal = openModal({
      title,
      small: true,
      body: form,
      footer: [
        h('button', { class: 'btn', type: 'button', onclick: () => finish(null) }, 'Cancel'),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => form.requestSubmit() }, confirmLabel),
      ],
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      },
    });

    setTimeout(() => {
      if (!selectBasename) return;
      const dot = value.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 ? dot : value.length);
    }, 60);
  });
}

/* ---------- login ---------- */

function showLogin(message) {
  document.getElementById('app').hidden = true;
  const login = document.getElementById('login');
  login.hidden = false;
  const error = document.getElementById('login-error');
  error.hidden = !message;
  error.textContent = message || '';
  const user = document.getElementById('login-user');
  if (user) setTimeout(() => user.focus(), 50);
}

function showApp() {
  document.getElementById('login').hidden = true;
  document.getElementById('app').hidden = false;
  document.getElementById('user-chip').textContent = state.user ? `${state.user.username} · ${state.user.role}` : '';
  document.getElementById('sidebar-foot').textContent = state.config
    ? `${state.config.projectsRoot}\nport ${state.config.port} · ${state.config.tls}`
    : '';
}

async function login(event) {
  event.preventDefault();
  const button = document.getElementById('login-submit');
  const error = document.getElementById('login-error');
  button.disabled = true;
  error.hidden = true;
  try {
    const username = document.getElementById('login-user').value;
    const password = document.getElementById('login-password').value;
    const data = await api('/api/login', { method: 'POST', body: { username, password } });
    state.user = data.user;
    document.getElementById('login-password').value = '';
    await boot();
  } catch (problem) {
    error.textContent = problem.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
}

async function signOut() {
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } catch {
    /* the session may already be gone */
  }
  state.user = null;
  showLogin();
}

/* ---------- navigation ---------- */

function setView(view) {
  state.view = view;
  for (const button of document.querySelectorAll('.nav-item')) {
    button.classList.toggle('active', button.dataset.view === view);
  }
  renderView();
}

function renderView() {
  const host = document.getElementById('view');
  host.replaceChildren();
  if (state.view === 'overview') renderOverview(host);
  else if (state.view === 'projects') renderProjects(host);
  else if (state.view === 'files') renderFiles(host);
  else if (state.view === 'console') renderConsole(host);
}

function pageHead(title, subtitle, ...actions) {
  return h(
    'div',
    { class: 'page-head' },
    h('div', {}, h('h2', {}, title), subtitle ? h('p', {}, subtitle) : null),
    h('div', { class: 'spacer' }),
    h('div', { class: 'head-actions' }, ...actions),
  );
}

async function loadOverview() {
  state.overview = await api('/api/overview');
  document.getElementById('host-chip').textContent = state.overview.host.hostname;
}

/* ---------- overview ---------- */

function meter(percent, thresholdWarn = 75, thresholdDanger = 90) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  const tone = value >= thresholdDanger ? 'danger' : value >= thresholdWarn ? 'warn' : '';
  const bar = h('i');
  // Set through CSSOM: a style="…" attribute would be blocked by the CSP.
  bar.style.width = `${value}%`;
  return h('div', { class: `meter ${tone}`, role: 'presentation' }, bar);
}

function renderOverview(host) {
  const refresh = h('button', {
    class: 'btn',
    type: 'button',
    onclick: async () => {
      refresh.disabled = true;
      try {
        await loadOverview();
        renderView();
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        refresh.disabled = false;
      }
    },
  }, icon('refresh'), 'Refresh');

  host.append(pageHead('Overview', 'This server, read live from the host', refresh));

  if (!state.overview) {
    host.append(h('div', { class: 'empty' }, 'Loading…'));
    return;
  }

  const data = state.overview;
  const info = data.host;
  const disk = data.disk;
  const docker = data.docker;
  const memoryPercent = info.memory.percent;

  const grid = h('div', { class: 'grid' });

  grid.append(
    h(
      'section',
      { class: 'card' },
      h('h3', {}, 'Host'),
      h(
        'dl',
        { class: 'kv' },
        h('dt', {}, 'Name'), h('dd', {}, info.hostname),
        h('dt', {}, 'System'), h('dd', {}, info.os),
        h('dt', {}, 'Kernel'), h('dd', {}, info.kernel),
        h('dt', {}, 'Arch'), h('dd', {}, `${info.arch} · ${info.cpus} CPU`),
        h('dt', {}, 'Uptime'), h('dd', {}, info.uptime),
      ),
    ),
    h(
      'section',
      { class: 'card' },
      h('h3', {}, 'Memory'),
      h('div', { class: 'big' }, `${memoryPercent}%`, h('small', {}, 'in use')),
      meter(memoryPercent),
      h('div', { class: 'muted mono' }, `${fmtBytes(info.memory.used)} of ${fmtBytes(info.memory.total)} · load ${info.load.join(' / ')}`),
    ),
    h(
      'section',
      { class: 'card' },
      h('h3', {}, 'Disk'),
      disk
        ? h(
            'div',
            {},
            h('div', { class: 'big' }, disk.percent, h('small', {}, 'used')),
            meter(Number(String(disk.percent).replace('%', ''))),
            h('div', { class: 'muted mono' }, `${disk.used} of ${disk.size} · ${disk.available} free on ${disk.mountedOn}`),
          )
        : h('p', { class: 'muted' }, 'Disk usage is not available on this host.'),
    ),
    h(
      'section',
      { class: 'card' },
      h('h3', {}, 'Docker'),
      docker.installed
        ? h(
            'dl',
            { class: 'kv' },
            h('dt', {}, 'Engine'), h('dd', {}, docker.version || 'unknown'),
            h('dt', {}, 'Compose'), h('dd', {}, docker.compose || 'missing'),
            h('dt', {}, 'Containers'), h('dd', {}, `${docker.containers.length} on this server`),
          )
        : h('p', { class: 'muted' }, docker.error || 'Docker is not installed.'),
    ),
  );

  host.append(grid);

  if (!docker.installed) {
    host.append(h('div', { class: 'notice' }, 'Docker is not usable by the service user. Install Docker Engine and add this user to the docker group, then reload.'));
    return;
  }

  if (docker.containers.length) {
    host.append(h('h2', { class: 'section-title' }, 'Containers'));
    const head = h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Image'), h('th', {}, 'State'), h('th', {}, 'Ports'));
    const rows = docker.containers.map((container) =>
      h(
        'tr',
        {},
        h('td', { class: 'mono' }, container.name || container.id || '—'),
        h('td', { class: 'mono muted' }, container.image || '—'),
        h('td', {}, h('span', { class: `pill ${/running|up/i.test(container.state || '') ? 'ok' : 'warn'}` }, h('span', { class: 'dot' }), container.status || container.state || '—')),
        h('td', { class: 'mono muted' }, container.ports || '—'),
      ),
    );
    host.append(h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, head), h('tbody', {}, ...rows))));
  }
}

/* ---------- projects ---------- */

function renderProjects(host) {
  const refresh = h('button', {
    class: 'btn',
    type: 'button',
    onclick: async () => {
      refresh.disabled = true;
      try {
        await loadProjects();
        renderView();
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        refresh.disabled = false;
      }
    },
  }, icon('refresh'), 'Refresh');

  host.append(pageHead('Projects', state.projects.root || 'Odoo test stacks on this server', refresh));

  if (state.projects.loading) {
    host.append(h('div', { class: 'empty' }, 'Reading stacks…'));
    return;
  }
  if (state.projects.error) {
    host.append(h('div', { class: 'notice error' }, state.projects.error));
    return;
  }
  if (state.projects.missingRoot) {
    host.append(h('div', { class: 'notice' }, `The projects folder ${state.projects.root} does not exist yet. Create it, or change projectsRoot in the configuration.`));
    return;
  }
  if (!state.projects.list.length) {
    host.append(
      h('div', { class: 'empty' },
        h('strong', {}, 'No compose stacks here yet'),
        `Folders under ${state.projects.root} with a docker-compose.yml appear here, with their state and logs.`,
      ),
    );
    return;
  }

  const grid = h('div', { class: 'project-grid' });
  for (const project of state.projects.list) {
    const status = project.status || { ok: false, containers: [], running: 0, total: 0, error: 'Unknown state' };
    const running = status.running || 0;
    const total = status.total || 0;
    const pillClass = !status.ok ? 'bad' : running && running >= total ? 'ok' : running ? 'warn' : '';
    const pillText = !status.ok ? 'unavailable' : total ? `${running}/${total} running` : 'no containers';

    const action = (label, name, iconName, tone = '') =>
      h('button', {
        class: `btn btn-sm ${tone}`,
        type: 'button',
        onclick: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          try {
            await api(`/api/projects/${encodeURIComponent(project.name)}/${name}`, { method: 'POST', body: {} });
            toast(`${project.name}: ${label.toLowerCase()} done`);
            await loadProjects();
            renderView();
          } catch (error) {
            toast(error.message, 'error');
            button.disabled = false;
          }
        },
      }, icon(iconName), label);

    const meta = project.meta || {};
    const sitePort = meta.webPort || state.config?.sitePort;
    const siteLink = meta.webPort
      ? h('a', { class: 'btn btn-sm', href: `${location.protocol}//${location.hostname}:${sitePort}`, target: '_blank', rel: 'noopener noreferrer' }, 'Open site')
      : null;

    grid.append(
      h(
        'article',
        { class: 'project' },
        h(
          'div',
          { class: 'project-top' },
          h('span', { class: 'project-name' }, project.name),
          h('span', { class: `pill ${pillClass}` }, h('span', { class: 'dot' }), pillText),
        ),
        h(
          'div',
          { class: 'project-meta' },
          h('span', { class: 'mono' }, project.composeFile),
          meta.database ? h('span', {}, `database: ${meta.database}`) : null,
          meta.login ? h('span', {}, `odoo user: ${meta.login}`) : null,
        ),
        h(
          'div',
          { class: 'project-actions' },
          action('Start', 'up', 'play'),
          action('Stop', 'stop', 'stop'),
          action('Restart', 'restart', 'restart'),
          h('button', {
            class: 'btn btn-sm',
            type: 'button',
            onclick: () => openLogs(project.name),
          }, icon('logs'), 'Logs'),
          siteLink,
        ),
      ),
    );
  }
  host.append(grid);
}

async function loadProjects() {
  state.projects.loading = true;
  state.projects.error = null;
  try {
    const data = await api('/api/projects');
    state.projects.list = data.projects;
    state.projects.root = data.root;
    state.projects.missingRoot = data.missingRoot;
  } catch (error) {
    state.projects.error = error.message;
  } finally {
    state.projects.loading = false;
  }
}

function openLogs(name) {
  const pre = h('pre', { class: 'output' }, 'Loading logs…');
  const subtitle = h('span', { class: 'muted' }, 'last 200 lines');
  const modal = openModal({
    title: `${name} · logs`,
    subtitle: 'docker compose logs',
    body: pre,
    footer: [
      h('div', { class: 'spacer' }, subtitle),
      h('button', {
        class: 'btn',
        type: 'button',
        onclick: async () => {
          await fill();
        },
      }, icon('refresh'), 'Reload'),
      h('button', { class: 'btn', type: 'button', onclick: () => modal.close() }, 'Close'),
    ],
  });

  async function fill() {
    try {
      const data = await api(`/api/projects/${encodeURIComponent(name)}/logs?tail=200`);
      pre.textContent = data.text || 'No log output yet.';
      pre.scrollTop = pre.scrollHeight;
    } catch (error) {
      pre.textContent = error.message;
    }
  }
  fill();
}

/* ---------- files ---------- */

function breadcrumbs(host) {
  const parts = state.files.path === '.' ? [] : state.files.path.split('/');
  const nav = h('div', { class: 'breadcrumbs' });
  nav.append(h('button', {
    type: 'button',
    onclick: () => navigateFiles('.'),
  }, 'root'));
  let accumulated = '';
  for (const part of parts) {
    accumulated = accumulated ? `${accumulated}/${part}` : part;
    nav.append(h('span', { class: 'sep' }, '/'));
    const target = accumulated;
    nav.append(h('button', { type: 'button', onclick: () => navigateFiles(target) }, part));
  }
  host.append(nav);
}

function renderFiles(host) {
  const pathInput = h('input', { type: 'text', value: state.files.path, 'aria-label': 'Folder path', spellcheck: 'false' });
  const pathForm = h('form', {
    class: 'path-form',
    onsubmit: (event) => {
      event.preventDefault();
      navigateFiles(pathInput.value.trim() || '.');
    },
  }, pathInput);

  const fileInput = h('input', {
    type: 'file',
    multiple: true,
    hidden: true,
    onchange: async (event) => {
      const files = [...event.target.files];
      event.target.value = '';
      await uploadFiles(files, state.files.path);
    },
  });

  const toolbar = h(
    'div',
    { class: 'files-toolbar' },
    h('button', {
      class: 'btn btn-icon',
      type: 'button',
      title: 'Up one folder',
      onclick: () => {
        if (state.files.path === '.') return;
        const parts = state.files.path.split('/');
        parts.pop();
        navigateFiles(parts.length ? parts.join('/') : '.');
      },
    }, icon('up')),
    pathForm,
    h('button', {
      class: 'btn',
      type: 'button',
      onclick: async () => {
        try {
          await loadFiles(state.files.path);
          renderView();
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    }, icon('refresh'), 'Refresh'),
    h('button', {
      class: 'btn',
      type: 'button',
      onclick: async () => {
        const name = await promptDialog({ title: 'New folder', label: 'Folder name', confirmLabel: 'Create' });
        if (!name) return;
        try {
          await api('/api/mkdir', { method: 'POST', body: { path: state.files.path === '.' ? name : `${state.files.path}/${name}` } });
          await loadFiles(state.files.path);
          renderView();
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    }, icon('plus'), 'Folder'),
    h('button', {
      class: 'btn',
      type: 'button',
      onclick: () => fileInput.click(),
    }, icon('upload'), 'Upload'),
    fileInput,
  );

  host.append(pageHead('Files', `${state.config?.projectsRoot || ''} · browsed by the service user`, toolbar));
  breadcrumbs(host);

  if (state.files.error) {
    host.append(h('div', { class: 'notice error' }, state.files.error));
    return;
  }
  if (state.files.loading && !state.files.entries.length) {
    host.append(h('div', { class: 'empty' }, 'Reading folder…'));
    return;
  }
  if (!state.files.entries.length) {
    host.append(h('div', { class: 'empty' }, h('strong', {}, 'This folder is empty'), 'Upload a file, or create a folder.'));
    return;
  }

  const filterInput = h('input', {
    type: 'search',
    placeholder: 'Filter by name…',
    value: state.files.filter,
    'aria-label': 'Filter files',
    oninput: (event) => {
      state.files.filter = event.target.value;
      for (const row of host.querySelectorAll('tbody tr[data-name]')) {
        row.hidden = !row.dataset.name.toLowerCase().includes(state.files.filter.toLowerCase());
      }
    },
  });
  host.append(h('div', { class: 'files-toolbar' }, filterInput));

  const head = h('tr', {},
    h('th', {}, 'Name'),
    h('th', { class: 'num' }, 'Size'),
    h('th', {}, 'Modified'),
    h('th', {}, 'Mode'),
    h('th', {}, ''),
  );

  const rows = state.files.entries.map((entry) => {
    const isDir = entry.type === 'dir';
    const open = () => (isDir ? navigateFiles(entry.path) : openEditor(entry.path));
    const row = h(
      'tr',
      { dataset: { name: entry.name } },
      h('td', {},
        h('div', { class: 'cell-name' },
          icon(isDir ? 'folder' : 'file', isDir ? 'dir' : ''),
          h('button', { type: 'button', title: isDir ? 'Open folder' : 'Open in editor', onclick: open }, entry.name),
        ),
      ),
      h('td', { class: 'num' }, isDir ? '—' : fmtBytes(entry.size)),
      h('td', { class: 'mono muted' }, fmtDate(entry.mtime)),
      h('td', { class: 'mono muted' }, entry.mode || '—'),
      h('td', {},
        h('div', { class: 'row-actions' },
          isDir ? null : h('a', { class: 'btn btn-sm btn-ghost', href: `/api/file?path=${encodeURIComponent(entry.path)}&download=1`, title: 'Download' }, icon('download')),
          h('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            title: 'Rename',
            onclick: async () => {
              const name = await promptDialog({ title: 'Rename', label: 'New name', value: entry.name, selectBasename: true });
              if (!name || name === entry.name) return;
              try {
                await api('/api/rename', { method: 'POST', body: { path: entry.path, name } });
                await loadFiles(state.files.path);
                renderView();
              } catch (error) {
                toast(error.message, 'error');
              }
            },
          }, icon('pencil')),
          h('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            title: 'Delete',
            onclick: async () => {
              const message = isDir
                ? `Delete the folder “${entry.name}” and everything inside it? This cannot be undone.`
                : `Delete “${entry.name}”? This cannot be undone.`;
              if (!window.confirm(message)) return;
              try {
                await api('/api/remove', { method: 'POST', body: { paths: [entry.path], recursive: isDir } });
                toast(`Deleted ${entry.name}`);
                await loadFiles(state.files.path);
                renderView();
              } catch (error) {
                toast(error.message, 'error');
              }
            },
          }, icon('trash')),
        ),
      ),
    );
    return row;
  });

  host.append(h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, head), h('tbody', {}, ...rows))));
}

async function loadFiles(target) {
  state.files.loading = true;
  state.files.error = null;
  try {
    const data = await api(`/api/files?path=${encodeURIComponent(target)}`);
    state.files.path = data.path;
    state.files.entries = data.entries;
    state.files.filter = '';
  } catch (error) {
    state.files.error = error.message;
  } finally {
    state.files.loading = false;
  }
}

async function navigateFiles(target) {
  await loadFiles(target);
  renderView();
}

async function uploadFiles(files, dir) {
  if (!files.length) return;
  for (const file of files) {
    const progress = toast(`Uploading ${file.name}…`);
    try {
      await new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('POST', `/api/upload?path=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}`);
        request.withCredentials = true;
        request.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            progress.update(`Uploading ${file.name}… ${Math.round((event.loaded / event.total) * 100)}%`);
          }
        };
        request.onload = () => {
          let body = {};
          try {
            body = JSON.parse(request.responseText || '{}');
          } catch {
            body = {};
          }
          if (request.status >= 200 && request.status < 300 && body.ok) resolve(body);
          else reject(new Error(body.error || `Upload failed (${request.status}).`));
        };
        request.onerror = () => reject(new Error('The upload was interrupted.'));
        request.send(file);
      });
      progress.update(`Uploaded ${file.name}`);
      setTimeout(() => progress.remove(), 2500);
      await loadFiles(dir);
      renderView();
    } catch (error) {
      progress.update(`${file.name}: ${error.message}`);
    }
  }
}

function openEditor(path) {
  const textarea = h('textarea', { spellcheck: 'false', 'aria-label': 'File contents' });
  const hint = h('span', {}, 'Loading…');
  let original = '';
  let dirty = false;

  const save = async () => {
    saveButton.disabled = true;
    try {
      const data = await api('/api/file', { method: 'PUT', body: { path, content: textarea.value } });
      original = textarea.value;
      dirty = false;
      hint.textContent = `Saved · ${fmtBytes(data.size)}`;
      toast(`Saved ${path}`);
    } catch (error) {
      hint.textContent = error.message;
      toast(error.message, 'error');
    } finally {
      saveButton.disabled = false;
    }
  };

  const saveButton = h('button', { class: 'btn btn-primary', type: 'button', onclick: save }, icon('save'), 'Save');

  const modal = openModal({
    title: path,
    subtitle: 'text file',
    body: textarea,
    footer: [
      h('div', { class: 'spacer' }, hint),
      h('button', { class: 'btn', type: 'button', onclick: () => modal.close() }, 'Close'),
      saveButton,
    ],
    onClose: () => {
      document.removeEventListener('keydown', onKey);
      if (dirty && !window.confirm('Discard the changes you have not saved?')) {
        openEditor(path);
      }
    },
  });

  const onKey = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      save();
    }
  };
  document.addEventListener('keydown', onKey);

  textarea.addEventListener('input', () => {
    dirty = textarea.value !== original;
    hint.textContent = dirty ? 'Unsaved changes' : `Saved · ${fmtBytes(byteLength(textarea.value))}`;
  });

  api(`/api/file?path=${encodeURIComponent(path)}`)
    .then((data) => {
      original = data.content;
      textarea.value = data.content;
      hint.textContent = `${fmtBytes(data.size)} · modified ${fmtDate(data.mtime)}`;
    })
    .catch((error) => {
      textarea.disabled = true;
      saveButton.disabled = true;
      hint.textContent = error.message;
    });
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

/* ---------- console ---------- */

function renderConsole(host) {
  const input = h('input', { type: 'text', placeholder: 'systemctl status docker', 'aria-label': 'Command', spellcheck: 'false', autocomplete: 'off' });
  const sudo = h('input', { type: 'checkbox', id: 'console-sudo' });
  const runButton = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Run');
  const output = h('pre', { class: 'output' });
  const meta = h('div', { class: 'output-meta' });
  let history = [];
  let cursor = -1;

  const form = h('form', {
    class: 'console-form',
    onsubmit: async (event) => {
      event.preventDefault();
      const command = input.value.trim();
      if (!command) return;
      history.push(command);
      cursor = history.length;
      runButton.disabled = true;
      meta.textContent = 'Running…';
      output.textContent = '';
      try {
        const data = await api('/api/console', { method: 'POST', body: { command, sudo: sudo.checked } });
        output.textContent = data.output || '(no output)';
        // replaceChildren(null) would print the word "null", so filter first.
        meta.replaceChildren(
          ...[h('span', { class: `pill ${data.ok ? 'ok' : 'bad'}` }, data.ok ? 'exit 0' : `exit ${data.code}`),
            h('span', {}, `${data.durationMs} ms`),
            data.error ? h('span', { class: 'muted' }, data.error) : null].filter(Boolean),
        );
        output.scrollTop = output.scrollHeight;
      } catch (error) {
        output.textContent = error.message;
        meta.textContent = 'Failed';
      } finally {
        runButton.disabled = false;
      }
    },
  }, input, h('label', { class: 'check', for: 'console-sudo' }, sudo, 'sudo'), runButton);

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    if (!history.length) return;
    cursor = event.key === 'ArrowUp' ? Math.max(0, cursor - 1) : Math.min(history.length, cursor + 1);
    input.value = cursor === history.length ? '' : history[cursor];
  });

  host.append(
    pageHead('Console', `Commands run as the service user${state.config?.allowSudo ? ', with the saved sudo password when ticked' : ''}`),
    form,
    state.config && state.config.allowSudo === false
      ? h('div', { class: 'notice' }, 'sudo is not configured on this installation, so the sudo checkbox will be refused.')
      : null,
    meta,
    output,
    h('p', { class: 'muted' }, 'Working folder: ', h('span', { class: 'mono' }, state.config?.projectsRoot || '—')),
  );
}

/* ---------- boot ---------- */

async function boot() {
  try {
    const me = await api('/api/me');
    if (!me.user) {
      state.user = null;
      showLogin();
      return;
    }
    state.user = me.user;
    const [config, overview] = await Promise.all([
      api('/api/config').then((data) => data.config),
      api('/api/overview'),
    ]);
    state.config = config;
    state.overview = overview;
    showApp();
    document.getElementById('host-chip').textContent = overview.host.hostname;
    await loadProjects();
    await loadFiles('.');
    setView('overview');
  } catch (error) {
    showLogin(error.message);
  }
}

document.getElementById('login-form').addEventListener('submit', login);
document.getElementById('sign-out').addEventListener('click', signOut);
document.getElementById('nav').addEventListener('click', (event) => {
  const button = event.target.closest('.nav-item');
  if (!button) return;
  setView(button.dataset.view);
});

boot();
