// Real Electron IPC/quit integration; installer launching and dialogs are mocked.
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const http = require('node:http');
const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const logPath = join(__dirname, '..', 'release', `confirmation-${process.argv.includes('--install') ? 'install' : 'later'}.log`);
const log = text => { writeFileSync(logPath, String(text) + '\n', { flag: 'a' }); console.log(text); };
writeFileSync(logPath, 'START\n');
process.on('uncaughtException', error => { log(error.stack); app.exit(2); });
const root = mkdtempSync(join(tmpdir(), 'pa-confirmation-'));
const confirmInstall = process.argv.includes('--install');
app.setPath('appData', root);
Object.defineProperty(app, 'isPackaged', { value: true });
process.argv.push('--background');
BrowserWindow.prototype.show = () => {};
BrowserWindow.prototype.focus = () => {};
const handlers = new Map(), prompts = [];
const register = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (name, listener) => { handlers.set(name, listener); return register(name, listener); };
let ready;
const downloaded = new Promise(resolve => { ready = resolve; });
let launches = 0;
dialog.showMessageBox = async options => {
  assert.equal(options.defaultId, 1); assert.equal(options.cancelId, 1);
  assert.match(options.message, /已下载完成/);
  assert.match(options.detail, /助手、聊天记录和已有工作都会原样保留/);
  assert.match(options.detail, /本机连接会短暂断开/);
  prompts.push(options);
  return { response: confirmInstall && prompts.length === 2 ? 0 : 1 };
};
shell.openPath = async file => {
  launches++;
  assert.equal(readFileSync(file, 'utf8'), 'installer-bytes');
  return '';
};
let requests = 0;
global.fetch = async url => {
  requests++;
  if (String(url).endsWith('/latest.json')) return new Response(JSON.stringify({ product: 'pa', platform: 'windows-x64', version: '99.0.0', url: 'https://dl.bladeai.com.cn/pa-test.exe', size: 15, sha256: createHash('sha256').update('installer-bytes').digest('hex') }));
  ready(); return new Response('installer-bytes');
};
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/desktop/config') res.end(JSON.stringify({ baUrl: `http://127.0.0.1:${server.address().port}` }));
  else if (req.url === '/api/auth/me') res.end('{"user":null}');
  else { res.setHeader('content-type', 'text/html'); res.end('<h1>Confirmation fixture</h1>'); }
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const bounded = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Error('Native confirmation/quit queue stalled')), 3000))]);
server.listen(0, '127.0.0.1', () => {
  const folder = join(root, 'Blade Personal Agent'); mkdirSync(folder);
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({ serverUrl: `http://127.0.0.1:${server.address().port}`, autoStartConfigured: true }));
  const retained = JSON.stringify({ assistant: { id: 'same-bot' }, messages: ['existing conversation'], work: { id: 'same-work', progress: 3 } });
  writeFileSync(join(folder, 'retained-work.json'), retained);
  require(join(__dirname, '..', 'dist', 'main.cjs'));
  app.whenReady().then(async () => {
    await bounded(downloaded); await delay(100);
    assert.equal(requests, 2, 'download starts automatically before confirmation');
    assert.equal(prompts.length, 0, 'background download must not interrupt the user with a dialog');
    assert.equal(launches, 0, 'postponing must keep the client open');
    const main = BrowserWindow.getAllWindows()[0];
    if (main.webContents.isLoading()) await new Promise(resolve => main.webContents.once('did-finish-load', resolve));
    const eventFor = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
    for (let i = 0; i < 40; i++) {
      if (handlers.get('pa:status')(eventFor(main)).updates.state === 'ready') break;
      await delay(50);
    }
    assert.equal(handlers.get('pa:status')(eventFor(main)).updates.state, 'ready');
    assert.throws(() => handlers.get('pa:request-update')({ sender: main.webContents, senderFrame: {} }), /无权执行/);
    await bounded(handlers.get('pa:open-settings')(eventFor(main)));
    const settings = BrowserWindow.getAllWindows().find(win => win !== main);
    if (settings.webContents.isLoading()) await new Promise(resolve => settings.webContents.once('did-finish-load', resolve));
    const event = eventFor(settings);
    await bounded(handlers.get('pa:install-update')(event));
    assert.equal(launches, 0, 'settings install must also ask for confirmation');
    assert.equal(prompts.length, 1);
    app.on('will-quit', () => {
      assert.equal(launches, confirmInstall ? 1 : 0, 'ordinary quit must not install');
      assert.equal(readFileSync(join(folder, 'retained-work.json'), 'utf8'), retained, 'update must retain existing assistant and work data');
      assert.equal(JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8')).serverUrl, `http://127.0.0.1:${server.address().port}`);
      const installerConfig = readFileSync(join(__dirname, '..', 'electron-builder.yml'), 'utf8');
      assert.match(installerConfig, /deleteAppDataOnUninstall: false/);
      assert.match(installerConfig, /appId: com\.bladeai\.personal-agent/);
      server.closeAllConnections(); server.close();
      log(confirmInstall ? 'PASS: rail IPC confirms once, preserves data and launches without deadlock' : 'PASS: quiet automatic download, postponement/ordinary quit do not install; data retained');
    });
    await bounded(handlers.get('pa:request-update')(eventFor(main)));
    if (!confirmInstall) { assert.equal(prompts.length, 2); app.quit(); }
  }).catch(error => { log(error.stack); app.exit(2); });
});
setTimeout(() => { log('Confirmation test timed out'); app.exit(3); }, 15000).unref();
