'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Menu, shell } = require('electron');

const ipc = require('./ipc');
const tunnel = require('./tunnel');
const terminal = require('./terminal');
const dockerApi = require('./docker-api');
const sshSession = require('./lib/ssh-session');

const isDev = !app.isPackaged;

let mainWindow = null;
let ipcRegistered = false;

function iconPath() {
  const candidate = path.join(__dirname, '..', '..', 'build', 'icon.ico');
  return fs.existsSync(candidate) ? candidate : undefined;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 940,
    minHeight: 620,
    backgroundColor: '#1d0d38',
    title: 'dooext',
    icon: iconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Anything the renderer tries to open in a new window goes to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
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
        { role: 'about' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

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
    tunnel.closeAll();
    terminal.closeAll();
    dockerApi.closeAll();
    sshSession.closeAll();
  });
}
