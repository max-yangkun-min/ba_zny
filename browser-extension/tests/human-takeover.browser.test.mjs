import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { expectAgentInput } from '../src/bg/control.js';
const require = createRequire(new URL('../../web/e2e-sdk/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const inputSource = await readFile(new URL('../control-input.js', import.meta.url), 'utf8');
const overlaySource = await readFile(new URL('../visual-indicator.js', import.meta.url), 'utf8');

test('real browser input yields control without mistaking CDP or assistant UI for human input', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const messages = [], errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.exposeFunction('recordMessage', (message) => { messages.push(message); return { success: true, paused: true }; });
  await page.addInitScript(() => {
    window.listeners = [];
    window.chrome = {
      runtime: { sendMessage: (m) => window.recordMessage(m), onMessage: { addListener: (fn) => window.listeners.push(fn) } },
      storage: { local: { get: async () => ({}), set: async () => {} } },
    };
    window.receive = (m) => window.listeners.forEach((fn) => fn(m, {}, () => {}));
  });
  await page.addInitScript({ content: inputSource });
  await page.route('http://control.test/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<body style="height:4000px"><input id="field"><button id="page-button">页面按钮</button><iframe src="http://frame.test/" style="display:block;width:500px;height:160px"></iframe></body>' }));
  await page.route('http://frame.test/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<input id="frame-field"><button id="frame-button">子页面按钮</button>' }));
  await page.goto('http://control.test/');
  await page.addScriptTag({ content: overlaySource });
  const send = (m) => page.evaluate((message) => window.receive(message), m);
  const connection = (controlPaused = false) => send({ type: 'BOT_CONNECTION_STATE', hasAuth: true, connected: true, connectable: true, controlPaused, scope: { sessionId: 'original', taskTitle: '核对申请', members: [{ tabId: 1, title: '申请表', url: 'http://example.test', controllable: true }] } });
  const reset = async () => {
    for (const frame of page.frames()) await frame.evaluate(() => window.receive({ type: 'BROWSER_CONTROL_STATE', attached: true, paused: false }));
    messages.length = 0;
  };
  const takeovers = () => messages.filter((m) => m.type === 'HUMAN_TAKEOVER');
  await connection();
  messages.length = 0;
  await page.mouse.move(700, 400); await page.mouse.wheel(0, 50);
  await page.locator('#page-button').click();
  await page.locator('#field').focus(); await page.keyboard.press('a');
  assert.equal(takeovers().length, 0, 'unattached pages must not send takeover IPC');
  await reset();
  await page.evaluate(() => {
    document.querySelector('#field').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    window.scrollBy(0, 100);
  });
  assert.equal(takeovers().length, 0);
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, -80);
  await expect.poll(() => takeovers().length).toBe(1);
  await reset(); await page.locator('#page-button').click();
  await expect.poll(() => takeovers().length).toBe(1);
  await page.locator('#field').focus(); await reset(); await page.keyboard.type('人工');
  // insertText itself has no keydown, so exercise a physical key explicitly.
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => takeovers().length).toBe(1);

  await reset(); await page.frameLocator('iframe').locator('#frame-button').click();
  await expect.poll(() => takeovers().length).toBe(1);

  globalThis.chrome = { scripting: { executeScript: async (options) => {
    return Promise.all(page.frames().map(async (frame) => ({ result: await frame.evaluate(({ source, args }) => (0, eval)('(' + source + ')')(...args), { source: options.func.toString(), args: options.args }) })));
  } } };
  const cdp = await page.context().newCDPSession(page);
  await reset();
  const box = await page.locator('#page-button').boundingBox();
  const click = { type: 'mousePressed', x: box.x + 5, y: box.y + 5, button: 'left', clickCount: 1 };
  const clearClick = await expectAgentInput(1, 'Input.dispatchMouseEvent', click);
  await cdp.send('Input.dispatchMouseEvent', click);
  await cdp.send('Input.dispatchMouseEvent', { ...click, type: 'mouseReleased' });
  await clearClick();
  assert.equal(takeovers().length, 0);
  await page.locator('#field').focus();
  const key = { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 };
  const clearKey = await expectAgentInput(1, 'Input.dispatchKeyEvent', key);
  await cdp.send('Input.dispatchKeyEvent', key);
  await cdp.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
  await clearKey();
  assert.equal(takeovers().length, 0);
  // A user's wheel event during an expected agent click must still yield control.
  const clearPending = await expectAgentInput(1, 'Input.dispatchMouseEvent', click);
  await page.mouse.move(700, 400); await page.mouse.wheel(0, 80);
  await expect.poll(() => takeovers().length).toBe(1);
  await clearPending();
  await reset(); await page.keyboard.press('b');
  await expect.poll(() => takeovers().length).toBe(1);

  await connection(true); await reset();
  await page.locator('#blade-bot-mini-dock').click();
  const panel = page.locator('#blade-bot-console-panel');
  await expect(panel.locator('.blade-bot-toggle-control')).toHaveText('助手继续');
  await expect(panel.locator('.blade-bot-composer')).toBeDisabled();
  assert.equal(takeovers().length, 0);
  if (process.env.TAKEOVER_SCREENSHOT) await page.screenshot({ path: process.env.TAKEOVER_SCREENSHOT, animations: "disabled" });
  await panel.locator('.blade-bot-toggle-control').click();
  await expect.poll(() => messages.some((m) => m.type === 'browser:resumeControl')).toBe(true);
  assert.equal(takeovers().length, 0);
  await connection(false); await send({ type: 'SHOW_AGENT_INDICATORS' });
  await page.locator('#pi-stop-button').click();
  await expect.poll(() => messages.some((m) => m.type === 'STOP_AGENT')).toBe(true);
  assert.equal(takeovers().length, 0);
  assert.deepEqual(errors, []);
});
