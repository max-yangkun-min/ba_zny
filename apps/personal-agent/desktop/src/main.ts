import { BrowserLogin } from '@agent/desktop/browser-login';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, session, shell, Tray } from 'electron';
import { join } from 'node:path';
import { currentDevice } from './device';
import { mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DaemonManager } from '@agent/desktop/daemon-manager';
import { ExtensionManager } from '@agent/desktop/extension-manager';
import { Updates } from './updates';
import { UpdateConfirmation } from './update-confirmation';
import { createMessageAttention, TRAY_TOOLTIP } from './message-attention';
import { Connection, type Pairing } from './connection';
import { Navigation } from './navigation';
import { defaults, readSettings, serverOrigin, writeSettings, type Settings } from './settings';

const appId = 'com.bladeai.personal-agent';
app.setName('Personal Agent');
// Do not share cookies, settings or the single-instance lock with Blade.
const userData = join(app.getPath('appData'), 'Blade Personal Agent');
mkdirSync(userData, { recursive: true });
app.setPath('userData', userData);
app.setAppUserModelId(appId);
const localPage = join(__dirname, 'renderer', 'settings.html');
const preload = join(__dirname, 'preload.cjs');
const icon = join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const loginOptions = { path: process.execPath, args: ['--background'] };
let main: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayIcon: Electron.NativeImage | null = null;
let messageAttention: ReturnType<typeof createMessageAttention> | undefined;
let quitting = false;
let stopped = false;
let timer: ReturnType<typeof setInterval>;
let updateTimer: ReturnType<typeof setInterval>;
let settings: Settings = { ...defaults };
let connection: Connection;
let navigation = new Navigation('');
let error = '';
let queue: Promise<unknown> = Promise.resolve();
const daemon = new DaemonManager();
const extension = new ExtensionManager(join(userData, 'browser-extension'));
const browserLogin = new BrowserLogin();
const shutdownAbort = new AbortController();
// Keep a running Windows client reasonably close to the download feed. The
// update is still downloaded quietly and only the visible update action asks
// the user to install it.
const UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
let updates: Updates;
const updateConfirmation = new UpdateConfirmation({
  status: () => updates.status(),
  active: () => !quitting,
  confirm: version => dialog.showMessageBox({
    type: 'info', title: '更新已就绪',
    message: `Personal Agent ${version} 已下载完成`,
    detail: '你的助手、聊天记录和已有工作都会原样保留，不会因本次更新丢失。\n\n更新会重启客户端，本机连接会短暂断开。选择“稍后”可继续使用当前版本，正常退出也不会自动安装。',
    buttons: ['立即更新', '稍后'], defaultId: 1, cancelId: 1, noLink: true,
  }),
  install: () => { void quit(false, true); },
});

// Tray, cookie notifications, polling and renderer actions share one operation queue.
function run<T>(action: () => Promise<T>): Promise<T> {
  const result = queue.then(action);
  queue = result.catch(() => undefined);
  return result;
}
function report(action: () => Promise<unknown>) {
  void run(async () => { error = ''; await action(); }).catch(e => { error = e instanceof Error ? e.message : '操作未完成，请重试'; });
}
function external(value: string) {
  try { if (['http:', 'https:'].includes(new URL(value).protocol)) void shell.openExternal(value); } catch { /* Ignore unsupported links. */ }
}
function trusted(event: Electron.IpcMainInvokeEvent, localOnly = false) {
  const owner = BrowserWindow.fromWebContents(event.sender);
  if ((owner !== main && owner !== settingsWindow) || event.senderFrame !== event.sender.mainFrame) return false;
  const url = event.senderFrame?.url;
  if (url === pathToFileURL(localPage).href) return true;
  if (localOnly || !url) return false;
  try { return new URL(url).origin === settings.serverUrl; } catch { return false; }
}
async function request<T>(path: string, method = 'GET'): Promise<T> {
  if (!settings.serverUrl) throw new Error('请先设置 Personal Agent 服务地址');
  const response = await session.fromPartition('persist:personal-agent').fetch(settings.serverUrl + path, {
    method, credentials: 'include', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(15000), shutdownAbort.signal]),
    headers: method === 'POST' ? { Origin: settings.serverUrl, 'Content-Type': 'application/json' } : {},
    ...(method === 'POST' ? { body: '{}' } : {}),
  });
  if (!response.ok) throw new Error(response.status === 401 ? '请先在主窗口登录' : '服务暂时不可用，请重试');
  return response.json() as Promise<T>;
}
function status() {
  const updateStatus = updates?.status() ?? {
    state: 'unavailable' as const,
    version: app.getVersion(),
    enabled: settings.autoUpdate,
    available: false,
  };
  let autoStart = false;
  if (process.platform === 'win32' && app.isPackaged) {
    try { autoStart = app.getLoginItemSettings(loginOptions).executableWillLaunchAtLogin; } catch { /* Keep the default off state. */ }
  }
  return {
    ...connection.status(),
    device: currentDevice(),
    autoStart,
    autoStartAvailable: process.platform === 'win32' && app.isPackaged,
    updates: updateStatus,
    ...(error ? { detail: error } : {}),
  };
}
function attachGuards(contents: Electron.WebContents) {
  const guard = (event: Electron.Event, url: string) => {
    if (navigation.allows(url) || url === pathToFileURL(localPage).href) return;
    event.preventDefault(); external(url);
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (navigation.allows(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: {
        preload: undefined, nodeIntegration: false, contextIsolation: true, sandbox: true,
        partition: 'persist:personal-agent',
      } } };
    }
    external(url); return { action: 'deny' };
  });
}
function createWindow(isSettings = false) {
  const windowsChrome = process.platform === 'win32' && !isSettings ? {
    // Keep the native window controls, but let the dark app surface own the
    // title area instead of rendering a second light Windows title bar.
    titleBarStyle: 'hidden' as const,
    titleBarOverlay: { color: '#111213', symbolColor: '#dedee2', height: 36 },
    autoHideMenuBar: true,
    backgroundColor: '#111213',
  } : {};
  const win = new BrowserWindow({
    title: isSettings ? 'Personal Agent · 连接与设置' : 'Personal Agent',
    width: isSettings ? 600 : 1280, height: isSettings ? 810 : 820,
    minWidth: isSettings ? 500 : 700, minHeight: 600, icon,
    show: false,
    ...windowsChrome,
    webPreferences: { preload, partition: 'persist:personal-agent', nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false },
  });
  win.once('ready-to-show', () => {
    if (isSettings || !process.argv.includes('--background')) win.show();
  });
  if (!isSettings) win.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) browserLogin.cancel()
  })

  win.on('page-title-updated', event => event.preventDefault());
  if (!isSettings) {
    win.on('close', event => { if (!quitting) { event.preventDefault(); browserLogin.cancel(); win.hide(); } });
    win.webContents.on('did-fail-load', (_event, code, _description, _url, top) => {
      if (top && code !== -3) {
        error = '暂时无法打开服务，请检查地址和网络后重新连接';
      }
    });
  } else win.on('closed', () => { settingsWindow = null; });
  return win;
}
function showMain() { if (!quitting) { main?.show(); main?.focus(); } }
function showSettings() {
  if (!settingsWindow) { settingsWindow = createWindow(true); void settingsWindow.loadFile(localPage); }
  settingsWindow.show(); settingsWindow.focus();
}
function createTray() {
  try {
    const image = nativeImage.createFromPath(icon);
    const trayImage = image.isEmpty() ? nativeImage.createFromPath(join(__dirname, 'icon.png')) : image;
    if (trayImage.isEmpty()) throw new Error('图标资源不可用');
    trayIcon = trayImage.resize({ width: 16, height: 16 });
    tray = new Tray(trayIcon);
    tray.setToolTip(TRAY_TOOLTIP);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 Personal Agent', click: showMain },
      { label: '连接与设置', click: showSettings },
      { type: 'separator' },
      { label: '暂停本机连接', click: () => report(() => connection.pause()) },
      { label: '恢复本机连接', click: () => report(async () => { if (!settings.pairedUserId) { showSettings(); return; } await connection.pair(); }) },
      { type: 'separator' },
      { label: '退出', click: () => { void quit(); } },
    ]));
    tray.on('click', showMain);
  } catch (cause) {
    tray = null;
    error = cause instanceof Error ? `托盘初始化失败：${cause.message}` : '托盘初始化失败，请从窗口菜单退出客户端';
  }
}
async function loadMain() {
  if (!settings.serverUrl) return;
  navigation = new Navigation(settings.serverUrl);
  const window = main;
  const timeout = setTimeout(() => window?.webContents.stop(), 15000);
  try { await window?.loadURL(settings.serverUrl); }
  catch { error = '暂时无法打开服务，请检查地址和网络后重试'; }
  finally { clearTimeout(timeout); }
}
async function quit(uninstall = false, installUpdate = false) {
  if (quitting) return;
  browserLogin.cancel();
  quitting = true; clearInterval(timer); clearInterval(updateTimer); shutdownAbort.abort();
  messageAttention?.clear();
  // A queued retry may be awaiting loadURL on a server that never responds.
  main?.webContents.stop();
  if (!installUpdate) updates?.stop();
  // Remove autostart even if this is a running instance receiving an uninstall request.
  if (uninstall && process.platform === 'win32') app.setLoginItemSettings({ ...loginOptions, openAtLogin: false });
  await queue;
  await extension.invalidatePreparation();
  await daemon.shutdown(); stopped = true;
  if (installUpdate) {
    const installer = updates.install();
    // Launch through Windows before exiting so launch failures can be shown.
    const launchError = await shell.openPath(installer);
    if (launchError) await dialog.showMessageBox({ type: 'error', message: '无法启动更新安装程序', detail: launchError });
    app.quit();
  } else app.quit();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, args) => {
    if (args.includes('--prepare-uninstall')) void quit(true); else showMain();
  });
  app.on('before-quit', event => { if (!stopped) { event.preventDefault(); void quit(); } });
  app.on('web-contents-created', (_event, contents) => attachGuards(contents));
  void app.whenReady().then(async () => {
    const path = join(app.getPath('userData'), 'settings.json');
    try { settings = readSettings(path); } catch { error = '设置文件无法读取，请重新设置服务并配对'; }
    await extension.restoreStatus();
    connection = new Connection(settings, daemon,
      async () => (await request<{ user: { id: string } | null }>('/api/auth/me')).user?.id ?? null,
      () => request<Pairing>('/api/desktop/pair', 'POST'),
      () => writeSettings(path, settings));
    if (process.argv.includes('--prepare-uninstall')) { await quit(true); return; }
    try {
      updates = new Updates(app.getVersion(), {
        product: 'pa',
        downloadDir: process.platform === 'win32' && app.isPackaged ? join(app.getPath('userData'), 'updates') : undefined,
      });
      updates.configure(settings.autoUpdate);
    } catch {
      // A missing or invalid updater feed must not prevent the PA page and
      // status IPC from starting.
      updates = new Updates(app.getVersion(), { product: 'pa' });
      error = '自动更新暂不可用，个人助手仍可正常使用';
    }
    if (process.platform === 'win32' && app.isPackaged && !settings.autoStartConfigured) {
      try {
        app.setLoginItemSettings({ ...loginOptions, openAtLogin: true, enabled: true });
        settings.autoStartConfigured = true;
        writeSettings(path, settings);
      } catch {
        error = '开机启动设置暂不可用，个人助手仍可正常使用';
      }
    }

    const handle = (name: string, action: (...args: unknown[]) => Promise<unknown> | unknown, localOnly = false) => {
      ipcMain.handle(`pa:${name}`, (event, ...args: unknown[]) => {
        if (!trusted(event, localOnly) || quitting) throw new Error('无权执行此操作');
        return run(async () => {
          if (!trusted(event, localOnly) || quitting) throw new Error('页面已变化，请重新操作');
          try { error = ''; return await action(...args); }
          catch (e) { error = e instanceof Error ? e.message : '操作未完成，请重试'; throw new Error(error); }
        });
      });
    };
    // Status is read-only and must not clear an action's failure message.
    ipcMain.handle('pa:status', event => { if (!trusted(event)) throw new Error('无权执行此操作'); return status(); });
    ipcMain.handle('pa:notify-new-message', event => {
      if (!trusted(event) || event.sender !== main?.webContents || quitting) throw new Error('无权执行此操作');
      messageAttention?.notify();
    });
    ipcMain.handle('pa:start-login', async event => {
      if (!trusted(event) || event.sender !== main?.webContents || quitting) throw new Error('无权执行此操作');
      const serverUrl = settings.serverUrl;
      await browserLogin.start({ product: 'pa', serverUrl, open: url => shell.openExternal(url),
        request: async (path, body, signal) => {
          const response = await session.fromPartition('persist:personal-agent').fetch(serverUrl + path, {
            method: 'POST', credentials: 'include', redirect: 'error', signal,
            headers: { Origin: serverUrl, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || '登录未完成，请重试');
          return result;
        },
      });
      if (settings.serverUrl === serverUrl && !quitting) {
        await run(() => connection.refresh());
        if (settings.serverUrl !== serverUrl || quitting) return;
        await main?.loadURL(serverUrl); showMain();
      }
    });
    ipcMain.handle('pa:cancel-login', event => {
      if (!trusted(event) || event.sender !== main?.webContents) throw new Error('无权执行此操作');
      browserLogin.cancel();
    });
    handle('pair', () => connection.pair());
    handle('pause', () => connection.pause());
    handle('set-auto-connect', (enabled: unknown) => {
      if (typeof enabled !== 'boolean') throw new Error('请选择是否自动连接');
      return connection.setAutoConnect(enabled);
    }, true);
    handle('forget', () => connection.forget());
    handle('auth-changed', () => { messageAttention?.clear(); return connection.refresh(); });
    handle('open-settings', () => showSettings());
    // Package preparation must not block login, daemon reconnect or logout.
    ipcMain.handle('pa:prepare-extension', async event => {
      if (!trusted(event)) throw new Error('无权执行此操作');
      const serverUrl = settings.serverUrl;
      const response = await session.fromPartition('persist:personal-agent').fetch(serverUrl + '/api/desktop/browser-extension.zip', {
        credentials: 'include', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(60000), shutdownAbort.signal]),
      });
      if (!response.ok) throw new Error('插件暂时无法下载，请稍后重试');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > 20 * 1024 * 1024) throw new Error('插件安装包大小异常，请联系管理员');
      if (serverUrl !== settings.serverUrl) throw new Error('服务地址已变化，请重试');
      const config = await request<{ baUrl: string }>('/api/desktop/config');
      if (serverUrl !== settings.serverUrl) throw new Error('服务地址已变化，请重试');
      await extension.prepareFromZip(bytes, config.baUrl);
      const status = extension.getStatus();
      if (status.state !== 'prepared') throw new Error(status.detail || '插件准备未完成，请重试');
      return { ...status, folder: extension.getFolder() };
    });
    ipcMain.handle('pa:extension-status', event => {
      if (!trusted(event)) throw new Error('无权执行此操作');
      return { ...extension.getStatus(), folder: extension.getFolder() };
    });
    handle('copy-extension-folder', () => extension.copyFolder());
    handle('open-extension-folder', () => extension.openFolder());
    handle('open-extension-browser', (browser: unknown) => {
      if (browser !== 'chrome' && browser !== 'edge') throw new Error('请选择 Chrome 或 Edge');
      extension.copyFolder();
      return extension.openBrowser(browser);
    });
    handle('set-server', async (value: unknown) => {
      browserLogin.cancel();
      const next = serverOrigin(value);
      if (next !== settings.serverUrl) {
        await extension.invalidatePreparation();
        await connection.changeServer(next);
        updates.configure(settings.autoUpdate);
        void updates.check();
        // Close previous server's auth popups before admitting the new server.
        for (const win of BrowserWindow.getAllWindows()) if (win !== main && win !== settingsWindow) win.destroy();
        browserLogin.cancel();
        navigation = new Navigation('');
      }
      await loadMain(); showMain();
    }, true);
    handle('set-autostart', (enabled: unknown) => {
      if (typeof enabled !== 'boolean' || process.platform !== 'win32' || !app.isPackaged) throw new Error('请在安装后的 Windows 客户端中设置开机启动');
      app.setLoginItemSettings({ ...loginOptions, openAtLogin: enabled, enabled });
      settings.autoStartConfigured = true;
      writeSettings(path, settings);
    }, true);
    handle('set-auto-update', (enabled: unknown) => {
      if (typeof enabled !== 'boolean') throw new Error('请选择是否自动更新');
      settings.autoUpdate = enabled;
      writeSettings(path, settings);
      updates.configure(enabled);
      if (enabled) void updates.check();
    }, true);
    // Downloads must not hold identity and local-access operations.
    handle('check-update', () => { void updates.check(true); }, true);
    // Download quietly; only a click on an update entry may ask to install.
    // Do not hold the local operation queue while downloading or awaiting a dialog.
    ipcMain.handle('pa:request-update', event => {
      if (!trusted(event) || quitting) throw new Error('无权执行此操作');
      if (updates.status().state === 'ready') return updateConfirmation.request();
      void updates.check(true);
    });
    handle('install-update', () => {
      if (updates.status().state !== 'ready') throw new Error('请先检查并下载更新');
      return updateConfirmation.request();
    }, true);
    handle('open-assistant', () => showMain(), true);
    handle('retry', async () => { await loadMain(); showMain(); }, true);

    const ses = session.fromPartition('persist:personal-agent');
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.cookies.on('changed', (_event, cookie) => {
      if (cookie.name === 'pa_session' && !quitting) report(() => connection.refresh());
    });
    createTray();
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'Personal Agent', submenu: [
      { label: '连接与设置', click: showSettings }, { role: 'reload', label: '刷新页面' },
      { type: 'separator' }, { label: '退出', click: () => { void quit(); } },
    ] }, { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }]));
    main = createWindow();
    messageAttention = createMessageAttention(main, tray, trayIcon);
    await loadMain();
    if (quitting) return;
    report(() => connection.refresh());
    timer = setInterval(() => { if (!quitting && settings.serverUrl) report(() => connection.refresh()); }, 60000);
    void updates.check();
    updateTimer = setInterval(() => { if (!quitting) void updates.check(); }, UPDATE_CHECK_INTERVAL_MS);
    app.on('activate', showMain);
  }).catch(cause => {
    error = cause instanceof Error ? `客户端启动失败：${cause.message}` : '客户端启动失败，请重试';
    if (quitting || !app.isReady()) return;
    try {
      if (!main && !settingsWindow) {
        settingsWindow = createWindow(true);
        void settingsWindow.loadFile(localPage);
      }
      settingsWindow?.show();
      settingsWindow?.focus();
    } catch {
      app.quit();
    }
  });
}
