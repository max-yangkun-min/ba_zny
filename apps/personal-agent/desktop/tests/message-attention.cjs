// Real Windows Electron + PA HTTP fixture. The fixture owns a separate SQLite
// database and publishes messages through the real snapshot/SSE paths.
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, Tray, ipcMain, session } = require('electron');
let base = process.argv.find(arg => arg.startsWith('--fixture-url='))?.slice('--fixture-url='.length) || process.env.PA_ATTENTION_FIXTURE_URL;
assert.equal(process.platform, 'win32', 'native taskbar verification requires Windows');
const root = mkdtempSync(join(tmpdir(), 'pa-message-attention-'));
let fixture;
process.on('exit', () => fixture?.kill());
app.setPath('appData', root);
process.argv.push('--background');
const handlers = new Map();
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (name, listener) => { handlers.set(name, listener); return handle(name, listener); };
const calls = { flashes: [], overlays: [], trayImages: [] };
for (const [prototype, name, key] of [[BrowserWindow.prototype, 'flashFrame', 'flashes'], [BrowserWindow.prototype, 'setOverlayIcon', 'overlays'], [Tray.prototype, 'setImage', 'trayImages']]) {
  const original = prototype[name];
  prototype[name] = function(value, ...args) {
    if (name === 'flashFrame' && value) assert.equal(this.isFocused(), false, 'must never flash a focused window');
    calls[key].push(value?.toPNG ? value.toPNG().toString('base64') : value);
    return original.call(this, value, ...args);
  };
}
const wait = async (condition, label) => {
  for (let i = 0; i < 120; i++) { if (await condition()) return; await new Promise(r => setTimeout(r, 100)); }
  throw new Error('Timed out: ' + label);
};
const post = async (route, body) => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
  assert.equal(r.status, 200, await r.text());
};
const settle = () => new Promise(r => setTimeout(r, 700));
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  if (!base) {
    const appRoot = join(__dirname, '..', '..');
    const readyFile = join(root, 'host-ready.json');
    const loader = require.resolve('tsx', { paths: [appRoot] });
    fixture = spawn('node', ['--import', pathToFileURL(loader).href, join(appRoot, 'tests', 'message-attention-host.ts'), readyFile, '--no-listen'], { cwd: appRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = ''; fixture.stderr.on('data', bytes => { errors = (errors + bytes).slice(-2000); });
    fixture.stdout.on('data', () => {});
    await wait(() => { if (fixture.exitCode !== null) throw new Error(errors); return existsSync(readyFile); }, 'isolated PA host');
    base = JSON.parse(readFileSync(readyFile, 'utf8')).url;
  }
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const ready = await (await fetch(base + '/_test/ready')).json();
  const folder = join(root, 'Blade Personal Agent'); mkdirSync(folder);
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({ serverUrl: base, autoConnect: false, autoUpdate: false, autoStartConfigured: true }));
  await session.fromPartition('persist:personal-agent').cookies.set({ url: base, name: 'pa_session', value: ready.cookie, path: '/' });
  require(join(__dirname, '..', 'dist', 'main.cjs'));
  await wait(() => BrowserWindow.getAllWindows().length > 0, 'main window');
  const main = BrowserWindow.getAllWindows()[0];
  const eventFor = (win, frame = win.webContents.mainFrame) => ({ sender: win.webContents, senderFrame: frame });
  await wait(() => main.webContents.executeJavaScript(`!!document.querySelector('.message-list')`), 'PA initial snapshot');
  await settle(); assert.equal(calls.flashes.filter(Boolean).length, 0, 'history must not flash');
  await post('/_test/message', { role: 'user', content: 'attention-test-own-message' });
  await settle(); assert.equal(calls.flashes.filter(Boolean).length, 0, 'own message must not flash');
  await post('/_test/message', { role: 'assistant', content: 'attention-test-assistant-message' });
  await wait(() => calls.flashes.includes(true), 'background assistant message flashes');
  await wait(() => calls.trayImages.length >= 3, 'tray keeps blinking');
  const blankIcon = calls.trayImages[0];
  const normalIcon = calls.trayImages[1];
  assert.notEqual(normalIcon, blankIcon, 'visible and transparent phases differ');
  assert.equal(calls.trayImages[2], blankIcon, 'tray alternates instead of showing a badge');
  assert.equal(calls.overlays.length, 0, 'no taskbar badge');
  writeFileSync(join(root, 'normal-tray.png'), Buffer.from(normalIcon, 'base64'));
  writeFileSync(join(root, 'blank-tray.png'), Buffer.from(blankIcon, 'base64'));
  await post('/_test/state-event', {}); await settle();
  assert.equal(calls.flashes.filter(Boolean).length, 1, 'refresh must not flash twice');
  main.show(); main.focus(); await wait(() => main.isFocused(), 'foreground focus');
  await wait(() => calls.flashes.at(-1) === false && calls.trayImages.at(-1) === normalIcon, 'focus restores normal icon');
  assert.equal(calls.flashes.at(-1), false, 'focus stops flashing');
  const focusImageCount = calls.trayImages.length;
  await settle(); assert.equal(calls.trayImages.length, focusImageCount, 'focus stops the tray timer');
  const beforeFocusedNotify = calls.flashes.filter(Boolean).length;
  handlers.get('pa:notify-new-message')(eventFor(main));
  assert.equal(calls.flashes.filter(Boolean).length, beforeFocusedNotify, 'focused IPC must not flash');
  await post('/_test/message', { role: 'assistant', content: 'attention-test-foreground-message' });
  await settle();
  // The user may switch applications during this real desktop test. Check the
  // native focus at delivery, then acknowledge before testing the next message.
  main.show(); main.focus(); await wait(() => main.isFocused(), 'focus after live message');
  await wait(() => calls.flashes.at(-1) === false && calls.trayImages.at(-1) === normalIcon, 'acknowledge live message');
  const foregroundCount = calls.flashes.filter(Boolean).length;
  main.hide();
  await post('/_test/disconnect', {});
  await settle();
  await post('/_test/message', { role: 'assistant', content: 'attention-test-hidden-again' });
  await wait(() => calls.flashes.filter(Boolean).length === foregroundCount + 1, 'tray-only notification with SSE unavailable');
  await post('/_test/reconnect', {});
  await handlers.get('pa:open-settings')(eventFor(main));
  const settings = BrowserWindow.getAllWindows().find(w => w !== main);
  await wait(() => !settings.webContents.isLoading(), 'settings loaded');
  assert.throws(() => handlers.get('pa:notify-new-message')(eventFor(settings)), /无权/);
  await main.webContents.executeJavaScript(`{const f=document.createElement('iframe');f.src='about:blank';document.body.append(f)}`);
  await wait(() => main.webContents.mainFrame.frames.length > 0, 'child frame');
  assert.throws(() => handlers.get('pa:notify-new-message')(eventFor(main, main.webContents.mainFrame.frames[0])), /无权/);
  await handlers.get('pa:auth-changed')(eventFor(main));
  assert.equal(calls.trayImages.at(-1), normalIcon, 'identity refresh restores original icon');
  const identityImageCount = calls.trayImages.length;
  await settle(); assert.equal(calls.trayImages.length, identityImageCount, 'identity refresh stops blinking');
  handlers.get('pa:notify-new-message')(eventFor(main));
  assert.equal(calls.trayImages.at(-1), blankIcon, 'next message restarts blinking');
  const beforeReload = calls.flashes.filter(Boolean).length;
  main.webContents.reload(); await wait(() => main.webContents.executeJavaScript(`!!document.querySelector('.message-list')`), 'reloaded snapshot');
  await settle(); assert.equal(calls.flashes.filter(Boolean).length, beforeReload, 'reload history must not notify');
  assert.equal(calls.trayImages.at(-1), normalIcon, 'navigation restores normal icon');
  main.hide(); handlers.get('pa:notify-new-message')(eventFor(main));
  main.destroy();
  const closedImageCount = calls.trayImages.length;
  await settle(); assert.equal(calls.trayImages.length, closedImageCount, 'window destruction stops blinking');
  assert.equal(calls.trayImages.at(-1), normalIcon, 'window destruction restores normal icon');
  assert.equal(calls.overlays.length, 0, 'no taskbar badges throughout');
  assert.ok(calls.trayImages.every(image => image === blankIcon || image === normalIcon), 'only the original and transparent icons are used');
  const report = { result: 'passed', fixture: base, backgroundFlashes: beforeReload, checked: ['initial history', 'own message', 'new assistant via SSE', 'duplicate snapshot', 'focus clear', 'foreground quiet', 'tray-only receive via snapshot during SSE outage', 'settings IPC denied', 'child-frame IPC denied', 'identity clear', 'reload history', 'tray alternates without badges', 'destroy stops timer'], icons: [join(root, 'normal-tray.png'), join(root, 'blank-tray.png')] };
  writeFileSync(join(root, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report)); app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
setTimeout(() => { console.error('attention smoke deadline exceeded'); app.exit(2); }, 60000).unref();
