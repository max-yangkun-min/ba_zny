// Real Electron smoke: stalled update requests must not hold local access or exit.
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const http = require('node:http');
const { app, BrowserWindow, ipcMain } = require('electron');
const root = mkdtempSync(join(tmpdir(), 'pa-update-control-'));
app.setPath('appData', root);
const handlers = new Map();
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (name, listener) => { handlers.set(name, listener); return handle(name, listener); };
let fetchStarted;
const started = new Promise(resolve => { fetchStarted = resolve; });
let aborted = false;
let stallPage = false;
let navigationStarted;
const stalledNavigation = new Promise(resolve => { navigationStarted = resolve; });
global.fetch = (_url, options) => new Promise((_resolve, reject) => {
  fetchStarted();
  options.signal.addEventListener('abort', () => {
    aborted = true;
    console.log('update-aborted');
    reject(new DOMException('cancelled', 'AbortError'));
  }, { once: true });
});
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/desktop/config') res.end(JSON.stringify({ baUrl: `http://127.0.0.1:${server.address().port}` }));
  else if (req.url === '/api/auth/me') res.end('{"user":null}');
  else if (stallPage) navigationStarted();
  else { res.setHeader('content-type', 'text/html'); res.end('<h1>PA control fixture</h1>'); }
});
const bounded = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('update blocked local control queue')), 1500))]);
server.listen(0, '127.0.0.1', () => {
  const folder = join(root, 'Blade Personal Agent');
  mkdirSync(folder);
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({ serverUrl: `http://127.0.0.1:${server.address().port}` }));
  require(join(__dirname, '..', 'dist', 'main.cjs'));
  app.whenReady().then(async () => {
    await started;
    const main = BrowserWindow.getAllWindows()[0];
    const eventFor = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
    await bounded(handlers.get('pa:open-settings')(eventFor(main)));
    const settings = BrowserWindow.getAllWindows().find(win => win !== main);
    if (settings.webContents.isLoading()) await new Promise(resolve => settings.webContents.once('did-finish-load', resolve));
    const event = eventFor(settings);
    const check = handlers.get('pa:check-update')(event);
    await bounded(handlers.get('pa:pause')(event));
    await bounded(check);
    console.log('control-responsive');
    stallPage = true;
    const retry = handlers.get('pa:retry')(event);
    void retry.catch(() => undefined);
    await bounded(stalledNavigation);
    app.on('will-quit', () => { assert.ok(aborted, 'quit must cancel pending update'); server.closeAllConnections(); server.close(); console.log('quit-cancel-verified'); });
    app.quit();
    await bounded(retry);
  }).catch(error => { console.error(error.message); app.exit(2); });
});
setTimeout(() => { console.error('smoke deadline exceeded'); app.exit(3); }, 15000).unref();
