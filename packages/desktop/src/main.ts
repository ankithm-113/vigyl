/**
 * Vigyl desktop: a window around the daemon's own local dashboard, and a
 * tray icon that starts, stops and shows the daemon through the installed CLI.
 *
 * What it deliberately does not have (the Month 8 guide's version did):
 *   - no shell or node-pty in this process: commands go through the dashboard
 *     terminal, which keeps the daemon's approval rules;
 *   - no preload and no IPC: the renderer is a sandboxed web page with no
 *     Node, and there is nothing in this process for it to call;
 *   - no vigyl://command or vigyl://connect links: a link only picks a page;
 *   - no settings store the page can read, no licence key anywhere;
 *   - no auto-update: "Check for updates" opens the releases page.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  session,
  shell,
  Tray,
  type MenuItemConstructorOptions,
  type NativeImage,
  type WebContents,
} from 'electron';
import { realCliDeps, INSTALL_HINT } from './cli';
import { Controller, type Status } from './controller';
import { deepLinkFromArgv, describeRefusedLink, parseDeepLink, targetPath, type DeepLinkTarget } from './deep-link';
import { allowedExternalUrl, dashboardOrigin, isAllowedNavigation, maskToken, RELEASES_URL, samlIdpOrigin } from './navigation';
import { loadSettings, saveSettings, settingsPath, type Settings } from './settings';
import { CONFIG_FILENAME, daemonPidAlive, logsDir, readWorkspace } from './workspace';

const NL = String.fromCharCode(10);
const POLL_MS = 10_000;

// Every renderer sandboxed, whatever a BrowserWindow below says.
app.enableSandbox();

let settingsFile = '';
let settings: Settings = { version: 1 };
let controller: Controller | undefined;
let tray: Tray | undefined;
let win: BrowserWindow | undefined;
/** The only port the window may visit; set from the workspace before any load. */
let allowedPort: number | undefined;
/** The IdP's https origin while the workspace has saml.enabled; the one other place the window may go. */
let allowedIdpOrigin: string | undefined;
/** A page to go to once the login redirect lands on /. */
let pendingPath: string | undefined;
let lastStatus: Status = { state: 'not-set-up', detail: 'Checking...' };
let pollTimer: NodeJS.Timeout | undefined;
let quitting = false;
let ready = false;
const queuedLinks: string[] = [];

function logLine(message: string): void {
  const line = new Date().toISOString() + ' ' + message;
  console.log(line);
  try {
    const dir = app.getPath('logs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'desktop.log'), line + NL, { mode: 0o600 });
  } catch {
    // Logging must never take the app down.
  }
}

function navigationAllowed(url: string): boolean {
  return allowedPort !== undefined && isAllowedNavigation(url, allowedPort, allowedIdpOrigin);
}

/** saml.enabled and the IdP origin, read from the workspace's config each time the window opens. */
function readIdpOrigin(configDir: string): string | undefined {
  try {
    const config: unknown = JSON.parse(fs.readFileSync(path.join(configDir, CONFIG_FILENAME), 'utf-8'));
    return samlIdpOrigin(config, (file) => fs.readFileSync(file, 'utf-8'));
  } catch {
    return undefined;
  }
}

function openExternal(url: string): void {
  const safe = allowedExternalUrl(url);
  if (safe === undefined) {
    logLine('Refused to open an external link (not on the allow-list)');
    return;
  }
  void shell.openExternal(safe);
}

/** Locks down every web contents the app ever creates. */
function harden(contents: WebContents): void {
  contents.on('will-navigate', (event) => {
    if (navigationAllowed(event.url)) return;
    event.preventDefault();
    logLine('Blocked a navigation away from the dashboard');
    openExternal(event.url);
  });
  contents.on('will-frame-navigate', (event) => {
    if (navigationAllowed(event.url)) return;
    event.preventDefault();
    logLine('Blocked a frame navigation away from the dashboard');
  });
  contents.on('will-redirect', (event) => {
    if (navigationAllowed(event.url)) return;
    event.preventDefault();
    logLine('Blocked a redirect away from the dashboard');
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  if (app.isPackaged) {
    contents.on('devtools-opened', () => contents.closeDevTools());
  }
}

function lockDownSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1100,
    height: 760,
    show: false,
    title: 'Vigyl',
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      devTools: !app.isPackaged,
    },
  });
  window.on('close', (event) => {
    // Closing the window keeps the tray; Quit is in the tray and app menu.
    if (!quitting) {
      event.preventDefault();
      window.hide();
    }
  });
  window.webContents.on('did-navigate', (_event, url) => {
    logLine('Window at ' + maskToken(url));
    if (pendingPath !== undefined && allowedPort !== undefined && url === dashboardOrigin(allowedPort) + '/') {
      const next = pendingPath;
      pendingPath = undefined;
      if (next !== '/') void window.loadURL(dashboardOrigin(allowedPort) + next);
    }
  });
  return window;
}

async function message(text: string, detail?: string, buttons: string[] = ['OK']): Promise<number> {
  const options = { type: 'info' as const, message: text, buttons, ...(detail !== undefined ? { detail } : {}) };
  const result = win !== undefined && win.isVisible() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return result.response;
}

async function openDashboard(target: DeepLinkTarget): Promise<void> {
  if (controller === undefined) return;
  const status = await refreshStatus();
  if (status.state === 'not-set-up') {
    await message('Vigyl is not set up yet.', status.detail);
    return;
  }
  if (status.state === 'stopped') {
    const choice = await message('Vigyl is not running.', 'Start it now?', ['Start', 'Cancel']);
    if (choice !== 0) return;
    const started = await startDaemon();
    if (!started) return;
  }
  const login = await controller.login();
  if (!login.ok) {
    await message('Could not open the dashboard.', login.message);
    return;
  }
  if (target === 'terminal' && !login.workspace.dashboard.terminal) {
    await message(
      'The dashboard terminal is off.',
      'It runs commands, so it is off until you turn it on. In vigyl.config.json set' + NL +
        '  "dashboard": { "terminal": true }' + NL +
        'then restart Vigyl (Stop, then Start).',
    );
    return;
  }
  if (win === undefined || win.isDestroyed()) win = createWindow();
  allowedPort = login.target.port;
  allowedIdpOrigin = readIdpOrigin(login.workspace.configDir);
  if (allowedIdpOrigin !== undefined) logLine('SAML on: the window may also visit ' + allowedIdpOrigin);
  pendingPath = targetPath(target);
  logLine('Opening dashboard: ' + maskToken(login.target.url));
  try {
    // The one place the token goes: the dashboard trades it for an HttpOnly
    // session cookie and redirects to /, exactly as in a browser.
    await win.loadURL(login.target.url);
  } catch (err) {
    logLine('Dashboard load failed: ' + (err instanceof Error ? err.message.split('?')[0] : 'unknown'));
  }
  win.show();
  win.focus();
}

function handleLink(raw: string): void {
  if (!ready) {
    queuedLinks.push(raw);
    return;
  }
  const target = parseDeepLink(raw);
  if (target === undefined) {
    logLine('Ignored a vigyl:// link: ' + describeRefusedLink(raw));
    return;
  }
  logLine('Opening from link: ' + target);
  void openDashboard(target);
}

async function startDaemon(): Promise<boolean> {
  if (controller === undefined) return false;
  const result = await controller.start();
  logLine('vigyl start: ' + (result.ok ? 'ok' : 'failed'));
  await refreshStatus();
  if (!result.ok) await message('Vigyl did not start.', result.message);
  return result.ok;
}

async function stopDaemon(): Promise<void> {
  if (controller === undefined) return;
  const result = await controller.stop();
  logLine('vigyl stop: ' + (result.ok ? 'ok' : 'failed'));
  await refreshStatus();
  if (!result.ok) await message('Vigyl did not stop.', result.message);
}

function persist(next: Settings): boolean {
  try {
    saveSettings(settingsFile, next);
    settings = next;
    controller?.update(next);
    return true;
  } catch (err) {
    void message('Could not save settings.', err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function chooseWorkspace(): Promise<void> {
  const result = await dialog.showOpenDialog({
    title: 'Choose the folder where you ran vigyl init',
    properties: ['openDirectory', 'dontAddToRecent'],
  });
  const picked = result.filePaths[0];
  if (result.canceled || picked === undefined) return;
  const ws = readWorkspace(picked);
  if (!ws.ok) {
    await message('That folder is not a Vigyl workspace.', ws.reason);
    return;
  }
  if (persist({ ...settings, workspace: picked })) logLine('Workspace set');
  await refreshStatus();
}

async function chooseCli(): Promise<void> {
  const result = await dialog.showOpenDialog({
    title: 'Choose the vigyl program (or the CLI dist/index.js)',
    properties: ['openFile', 'dontAddToRecent', 'showHiddenFiles'],
  });
  const picked = result.filePaths[0];
  if (result.canceled || picked === undefined) return;
  if (persist({ ...settings, cliPath: picked })) logLine('CLI path set');
  await refreshStatus();
}

async function resetCli(): Promise<void> {
  const next: Settings = { ...settings };
  delete next.cliPath;
  delete next.nodePath;
  persist(next);
  await refreshStatus();
}

async function openLogs(): Promise<void> {
  if (settings.workspace === undefined) {
    await message('Choose a workspace first.');
    return;
  }
  const dir = logsDir(settings.workspace);
  if (!fs.existsSync(dir)) {
    await message('No logs yet.', 'Vigyl writes them to ' + dir + ' once it has run.');
    return;
  }
  const error = await shell.openPath(dir);
  if (error !== '') await message('Could not open the logs folder.', error);
}

async function about(): Promise<void> {
  const cli = lastStatus.cli;
  await message(
    'Vigyl desktop ' + app.getVersion(),
    [
      'Electron ' + process.versions.electron,
      'CLI: ' + (cli !== undefined ? cli.command + ' (' + cli.source + ')' : 'not found (' + INSTALL_HINT + ')'),
      'Workspace: ' + (settings.workspace ?? 'not chosen'),
      'Unsigned build. No auto-update: use Check for updates.',
    ].join(NL),
  );
}

function stateLabel(status: Status): string {
  if (status.state === 'running') return 'Vigyl: running';
  if (status.state === 'stopped') return 'Vigyl: stopped';
  return 'Vigyl: not set up';
}

function trayMenu(): Menu {
  const s = lastStatus;
  const items: MenuItemConstructorOptions[] = [
    { label: stateLabel(s), enabled: false },
    ...(s.state === 'not-set-up' ? [{ label: s.detail.slice(0, 120), enabled: false }] : []),
    { type: 'separator' },
    { label: 'Open Vigyl', click: () => void openDashboard('home') },
    { label: 'Open terminal', click: () => void openDashboard('terminal') },
    { type: 'separator' },
    { label: 'Start', enabled: s.state === 'stopped', click: () => void startDaemon() },
    { label: 'Stop', enabled: s.state === 'running', click: () => void stopDaemon() },
    { type: 'separator' },
    { label: 'Choose workspace...', click: () => void chooseWorkspace() },
    { label: 'Choose vigyl CLI...', click: () => void chooseCli() },
    ...(settings.cliPath !== undefined ? [{ label: 'Find vigyl CLI automatically', click: () => void resetCli() }] : []),
    { label: 'Open logs folder', click: () => void openLogs() },
    { type: 'separator' },
    { label: 'Check for updates', click: () => openExternal(RELEASES_URL) },
    { label: 'About Vigyl', click: () => void about() },
    { label: 'Quit', click: () => quit() },
  ];
  return Menu.buildFromTemplate(items);
}

function appMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Vigyl',
      submenu: [
        { label: 'About Vigyl', click: () => void about() },
        { label: 'Check for updates', click: () => openExternal(RELEASES_URL) },
        { type: 'separator' },
        { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => quit() },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }])],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function setPolling(on: boolean): void {
  if (on && pollTimer === undefined) {
    // Cheap: reads the PID file. The CLI is asked only when the answer changes.
    pollTimer = setInterval(() => {
      const ws = settings.workspace;
      if (ws === undefined) return;
      if (!daemonPidAlive(ws)) void refreshStatus();
    }, POLL_MS);
  } else if (!on && pollTimer !== undefined) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

async function refreshStatus(): Promise<Status> {
  if (controller === undefined) return lastStatus;
  lastStatus = await controller.status();
  setPolling(lastStatus.state === 'running');
  if (tray !== undefined && !tray.isDestroyed()) {
    tray.setToolTip(stateLabel(lastStatus));
    tray.setContextMenu(trayMenu());
  }
  return lastStatus;
}

function trayIcon(): NativeImage {
  const file = path.join(__dirname, '..', 'assets', process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png');
  const image = nativeImage.createFromPath(file);
  if (process.platform === 'darwin') image.setTemplateImage(true);
  return image;
}

function quit(): void {
  quitting = true;
  setPolling(false);
  app.quit();
}

function registerProtocol(): void {
  // Only a packaged app registers itself: a dev run would point the OS at
  // the bare electron binary. The packaged registration also comes from the
  // installer (Info.plist / .desktop / registry), this keeps it current.
  if (!app.isPackaged) {
    logLine('Development run: vigyl:// is not registered with the OS');
    return;
  }
  if (!app.setAsDefaultProtocolClient('vigyl')) logLine('Could not register vigyl:// with the OS');
}

function start(): void {
  // macOS hands links over before ready; queue them.
  app.on('will-finish-launching', () => {
    app.on('open-url', (event, url) => {
      event.preventDefault();
      handleLink(url);
    });
  });
  app.on('second-instance', (_event, argv) => {
    const link = deepLinkFromArgv(argv);
    if (link !== undefined) handleLink(link);
    else void openDashboard('home');
  });
  app.on('web-contents-created', (_event, contents) => harden(contents));
  app.on('window-all-closed', () => {
    // A tray app keeps running with no window.
  });
  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('activate', () => void openDashboard('home'));

  void app.whenReady().then(async () => {
    settingsFile = settingsPath(app.getPath('userData'));
    const loaded = loadSettings(settingsFile);
    settings = loaded.settings;
    if (loaded.problem !== undefined) logLine('Settings ignored: ' + loaded.problem);
    controller = new Controller(settings, { cli: realCliDeps(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });

    lockDownSession();
    appMenu();
    registerProtocol();
    tray = new Tray(trayIcon());
    tray.setToolTip('Vigyl');
    tray.setContextMenu(trayMenu());
    win = createWindow();

    ready = true;
    const first = deepLinkFromArgv(process.argv);
    if (first !== undefined) queuedLinks.push(first);
    await refreshStatus();
    logLine('Ready: ' + stateLabel(lastStatus));
    for (const link of queuedLinks.splice(0)) handleLink(link);
    if (lastStatus.state === 'not-set-up') {
      await message('Welcome to Vigyl.', lastStatus.detail + NL + NL + 'Everything is in the Vigyl icon in the menu bar or tray.');
    }
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  start();
}
