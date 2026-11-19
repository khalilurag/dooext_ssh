'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Menu, screen, shell } = require('electron');

const log = require('./log');
const windowState = require('./window-state');
const updates = require('./updates');
const ipc = require('./ipc');
const tunnel = require('./tunnel');
const terminal = require('./terminal');
const dockerApi = require('./docker-api');
const sshSession = require('./lib/ssh-session');

const isDev = !app.isPackaged;

const logger = log.createLogger({
  fileGetter: () => path.join(app.getPath('userData'), 'logs', 'dooext.log'),
  mirror: isDev,
});

let mainWindow = null;
let ipcRegistered = false;
let stateStore = null;
let saveTimer = null;

function iconPath() {
  const candidate = path.join(__dirname, '..', '..', 'build', 'icon.ico');
  return fs.existsSync(candidate) ? candidate : undefined;
}

function store() {
  if (!stateStore) stateStore = windowState.createStore(path.join(app.getPath('userData'), 'window-state.json'));
  return stateStore;
}

function workAreas() {
  try {
    return screen.getAllDisplays().map((display) => display.workArea);
  } catch {
    return [];
  }
}

/** Bounds as they should be remembered: the normal size even when maximised. */
function currentBounds(win) {
  const maximized = win.isMaximized();
  const bounds = maximized || win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
  return { ...bounds, maximized };
}

function createWindow() {
  const state = store().load(workAreas());

  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    ...(Number.isFinite(state.x) ? { x: state.x, y: state.y } : {}),
    minWidth: windowState.DEFAULTS.minWidth,
    minHeight: windowState.DEFAULTS.minHeight,
    backgroundColor: '#1d0d38',
    title: 'dooext',
    icon: iconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (state.maximized) mainWindow.maximize();

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Anything the renderer tries to open in a new window goes to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // The window only ever shows the app's own file. A link that would navigate
  // the pane itself is handed to the browser instead of replacing the UI.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('file://')) return;
    event.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logger.error('the renderer process went away', details);
  });
  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    logger.error('the preload script failed', { preloadPath, error });
  });
  mainWindow.on('unresponsive', () => logger.warn('the window stopped answering'));

  const remember = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    store().save(currentBounds(mainWindow));
  };
  const rememberSoon = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(remember, 400);
  };
  mainWindow.on('resize', rememberSoon);
  mainWindow.on('move', rememberSoon);
  mainWindow.on('close', () => {
    clearTimeout(saveTimer);
    remember();
  });

  if (isDev && process.env.DOOEXT_OPEN_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  if (!ipcRegistered) {
    ipc.register(mainWindow);
    ipcRegistered = true;
  }
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  updates.init({ logger, window: mainWindow });

  if (process.env.DOOEXT_SMOKE === '1') runSmokeCheck(mainWindow);
}

/**
 * Headless-ish boot check used by `npm run smoke`: loads the window, reports
 * renderer console errors and a small probe of the rendered DOM, then exits.
 * Never runs unless DOOEXT_SMOKE=1.
 */
function runSmokeCheck(win) {
  const messages = [];
  win.webContents.on('console-message', (...args) => {
    const details = args[1] && typeof args[1] === 'object' ? args[1] : { level: args[1], message: args[2] };
    messages.push(`${details.level}: ${details.message}`);
  });
  win.webContents.on('did-fail-load', (_event, code, description) => {
    messages.push(`did-fail-load ${code} ${description}`);
  });
  win.webContents.once('did-finish-load', async () => {
    await new Promise((resolve) => setTimeout(resolve, 3500));
    try {
      const probe = await win.webContents.executeJavaScript(
        `({
          title: document.title,
          hasBridge: typeof window.dooext === 'object',
          listItems: document.querySelectorAll('.project-item').length,
          navLabel: (document.querySelector('.nav-label') || {}).textContent || null,
          newButton: ((document.querySelector('#new-project') || {}).innerText || '').replace(/\\s+/g, ' ').trim(),
          sidebarWidth: Math.round(document.querySelector('.sidebar').getBoundingClientRect().width),
          // Long enough to reach the rows: a Docker error notice alone can run
          // past 400 characters, which used to clip the credentials out of view.
          mainText: (document.getElementById('main').textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
          stylesheets: document.styleSheets.length,
          bodyFont: getComputedStyle(document.body).fontFamily
        })`,
      );
      console.log(`SMOKE ${JSON.stringify({ probe, messages })}`);
    } catch (error) {
      console.log(`SMOKE ${JSON.stringify({ error: String(error.message || error), messages })}`);
    }
    app.exit(messages.some((m) => /^3/.test(m)) ? 1 : 0);
  });
}

function buildMenu() {
  const template = [
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Projects folder',
          click: () => mainWindow?.webContents.send('menu:focus', 'settings'),
        },
        {
          label: 'Check for updates…',
          click: async () => {
            const result = await updates.check({ logger, window: mainWindow });
            if (!result.ok) {
              logger.warn('update check could not run', result.error || result.status);
            }
          },
        },
        { role: 'about' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

log.installCrashHandlers(logger);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    logger.info('dooext starting', { version: app.getVersion(), electron: process.versions.electron, dev: isDev });
    buildMenu();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // SSH tunnels are children of this process; a stray ssh.exe would keep a port
  // bound and confuse the next start, so they go away with the window.
  app.on('before-quit', () => {
    logger.info('dooext stopping');
    tunnel.closeAll();
    terminal.closeAll();
    dockerApi.closeAll();
    sshSession.closeAll();
  });
}
