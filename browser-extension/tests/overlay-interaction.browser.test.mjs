import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
const require = createRequire(new URL('../../web/e2e-sdk/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const source = await readFile(new URL('../visual-indicator.js', import.meta.url), 'utf8');

test('page overlays remain movable, quiet and usable across state changes', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce', hasTouch: true });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const storage = {};
  await page.exposeFunction('overlayGet', (key) => ({ [key]: storage[key] }));
  await page.exposeFunction('overlaySet', (values) => Object.assign(storage, values));
  await page.route('http://overlay.test/**', (route) => route.fulfill({ contentType: 'text/html', body: `
    <html><head><meta charset="utf-8"><style>body{margin:0;background:#f8fafc;color:#263047;font:16px system-ui}main{max-width:960px;margin:64px auto}h1{font-size:28px}article{padding:28px;background:white;border:1px solid #e2e8f0;border-radius:12px;line-height:1.9}button{font:inherit}</style></head>
    <body><main><small>工作空间 / 项目资料</small><h1>季度项目进展</h1><article><h2>把注意力留给正在阅读的内容</h2><p>项目按计划推进。浏览器助手在需要时提供帮助，页面里的内容和操作应当始终可以访问。</p><p>本周重点：核对进展、整理文档、确认下一阶段安排。</p><button id="page-action">查看项目详情</button></article></main></body></html>` }));
  await page.addInitScript(() => {
    window.sent = [];
    window.reply = { success: true };
    window.chrome = {
      storage: { local: { get: (key) => window.overlayGet(key), set: (values) => window.overlaySet(values) } },
      runtime: {
        onMessage: { addListener: (fn) => { window.extensionMessage = (message) => fn(message, {}, () => {}); } },
        sendMessage: async (message) => { window.sent.push(message); return window.reply; },
      },
    };
  });
  const send = (message) => page.evaluate((msg) => window.extensionMessage(msg), message);
  const connect = (connected = true) => send({ type: 'BOT_CONNECTION_STATE', hasAuth: true, connectable: true, connected });
  const load = async () => { await page.goto('http://overlay.test/'); await page.addScriptTag({ content: source }); await connect(); };
  const dock = page.locator('#blade-bot-mini-dock');
  const panel = page.locator('#blade-bot-console-panel');
  const ask = page.locator('#blade-bot-askuser');
  const visible = async (locator) => assert.equal(await locator.isVisible(), true);
  const hidden = async (locator) => assert.equal(await locator.isVisible(), false);
  const within = async (locator) => {
    await expect.poll(async () => {
      const r = await locator.boundingBox(); const v = page.viewportSize();
      return r && r.x >= 7 && r.y >= 7 && r.x + r.width <= v.width - 7 && r.y + r.height <= v.height - 7;
    }).toBe(true);
  };
  const drag = async (locator, dx, dy) => {
    const r = await locator.boundingBox();
    await page.mouse.move(r.x + 16, r.y + 16); await page.mouse.down();
    await page.mouse.move(r.x + 16 + dx, r.y + 16 + dy, { steps: 6 }); await page.mouse.up();
  };
  const screenshot = async (name) => {
    if (!process.env.OVERLAY_SCREENSHOT_DIR) return;
    await mkdir(process.env.OVERLAY_SCREENSHOT_DIR, { recursive: true });
    await page.mouse.move(600, 50);
    await page.screenshot({ path: path.join(process.env.OVERLAY_SCREENSHOT_DIR, name + '.png') });
  };
  await load();

  await t.test('connection pushes stay collapsed, dock drags without connecting and restores after reload', async () => {
    await visible(dock); await hidden(panel); await hidden(page.locator('#blade-bot-robot'));
    await screenshot('browser-assistant-collapsed');
    await connect(false);
    await drag(dock, -1050, 170);
    assert.ok((await dock.boundingBox()).x < 10);
    assert.equal(await page.evaluate(() => window.sent.some((m) => m.type === 'bot:connectCurrentTab')), false);
    await hidden(panel);
    const before = await dock.boundingBox();
    await load();
    await page.waitForFunction(() => parseFloat(document.querySelector('#blade-bot-mini-dock').style.left) < 10);
    assert.ok(Math.abs((await dock.boundingBox()).y - before.y) <= 1);
    await connect(); await hidden(panel);
    await dock.focus(); await page.keyboard.press('ArrowRight');
    assert.ok((await dock.boundingBox()).x > 1100);
    await dock.click(); await visible(panel);
  });

  await t.test('touch dragging and cancellation release capture without opening the assistant', async () => {
    await panel.locator('.blade-bot-collapse').click();
    const cdp = await page.context().newCDPSession(page);
    const rect = await dock.boundingBox();
    const touch = (x, y) => [{ x, y, id: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(rect.x + 16, rect.y + 20) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touch(rect.x - 150, rect.y - 80) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await hidden(panel);
    assert.equal(await dock.getAttribute('data-dragging'), null);
    await dock.click(); await visible(panel);
    const header = await panel.locator('.blade-bot-drag-handle').boundingBox();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(header.x + 16, header.y + 20) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touch(header.x - 100, header.y - 60) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await panel.locator('.blade-bot-collapse').click(); await hidden(panel);
    await cdp.detach();
    await dock.click(); await visible(panel);
  });

  await t.test('panel drags by header, controls remain clickable, Escape and sidebar collapse it', async () => {
    const header = panel.locator('.blade-bot-drag-handle');
    const before = await panel.boundingBox();
    await drag(header, -440, -240);
    assert.ok((await panel.boundingBox()).x < before.x - 300);
    await panel.locator('input').fill('请整理当前页面');
    await page.keyboard.press('ArrowLeft');
    assert.ok((await panel.boundingBox()).x < before.x - 300);
    await screenshot('browser-assistant-panel');
    await panel.locator('.blade-bot-collapse').click(); await hidden(panel); await visible(dock);
    await connect(); await hidden(panel);
    await dock.click(); await visible(panel);
    await page.keyboard.press('Escape'); await hidden(panel);
    await dock.click();
    await panel.locator('.blade-bot-open-full').click(); await hidden(panel);
    assert.equal(await page.evaluate(() => window.sent.at(-1).type), 'bot:openFullAssistant');
    await dock.click();
    await page.evaluate(() => { window.reply = { success: false, error: '暂时无法发送' }; });
    await panel.locator('.blade-bot-open-full').click(); await visible(panel);
    assert.match(await panel.locator('.blade-bot-status').innerText(), /打不开完整助手/);
    assert.equal(await panel.locator('input').inputValue(), '请整理当前页面');
    await panel.locator('.blade-bot-send').click();
    assert.equal(await panel.locator('input').inputValue(), '请整理当前页面');
    assert.match(await panel.locator('.blade-bot-status').innerText(), /暂时无法发送/);
    await page.evaluate(() => { window.reply = { success: true }; });
    await send({ type: 'BOT_TASK_UPDATE', phase: 'pending_check' });
    await expect(panel.locator('.blade-bot-result-title')).toHaveText('待核对');
    await expect(panel.locator('.blade-bot-result-text')).toHaveText('仍在等待任务结果。');
    await send({ type: 'BOT_TASK_UPDATE', phase: 'done', text: '无需浏览器操作即可完成' });
    await hidden(panel); await visible(dock);
    await dock.click();
    await send({ type: 'BOT_TASK_UPDATE', phase: 'failed', text: '浏览器操作前失败' });
    await hidden(panel); await visible(dock);
  });

  const questions = [{ question: '是否继续提交？', options: [{ label: '继续' }, { label: '暂不提交' }] }];
  await t.test('confirmation moves without answering; narrow viewport keeps actions reachable', async () => {
    await send({ type: 'BOT_TASK_UPDATE', phase: 'askuser', toolCallId: 'ask-1', questions });
    await visible(ask); await hidden(panel);
    await drag(ask.locator('.blade-bot-drag-handle'), -500, -300);
    assert.equal(await page.evaluate(() => window.sent.some((m) => m.type === 'bot:answerTask')), false);
    await screenshot('browser-assistant-confirmation');
    await page.setViewportSize({ width: 360, height: 360 });
    await within(ask);
    await ask.locator('.blade-bot-drag-handle').focus(); await page.keyboard.press('ArrowDown'); await within(ask);
    await page.keyboard.press('Escape'); await visible(ask);
    await send({ type: 'HIDE_CONTROL_LAYER' }); await hidden(ask);
    await send({ type: 'SHOW_CONTROL_LAYER' }); await visible(ask); await within(ask);
    await page.evaluate(() => { window.reply = { success: false, error: '回答暂时无法提交' }; });
    await ask.locator('.blade-bot-ask-body button').first().click();
    await ask.locator('.blade-bot-ask-confirm').click();
    await visible(ask); await visible(ask.locator('.blade-bot-ask-error'));
    await page.evaluate(() => { window.reply = { success: true }; });
    await ask.locator('.blade-bot-ask-body button').first().click();
    await ask.locator('.blade-bot-ask-confirm').click(); await hidden(ask);
    assert.deepEqual(await page.evaluate(() => window.sent.find((m) => m.type === 'bot:answerTask').selections), { 0: [0] });
    await send({ type: 'BOT_TASK_UPDATE', phase: 'askuser', toolCallId: 'ask-2', questions: Array.from({ length: 5 }, () => questions[0]) });
    await within(ask); await visible(ask.locator('.blade-bot-ask-cancel'));
    await hidden(ask.locator('.blade-bot-ask-error'));
    await send({ type: 'BOT_TASK_UPDATE', phase: 'answer_accepted', toolCallId: 'different-question' });
    await visible(ask);
    await send({ type: 'BOT_TASK_UPDATE', phase: 'answer_accepted', toolCallId: 'ask-2' });
    await hidden(ask);
    await connect(false); await hidden(ask);
  });

  await t.test('working robot can be moved; completion and failure return to compact results', async () => {
    await page.setViewportSize({ width: 1200, height: 800 }); await connect();
    await send({ type: 'SHOW_AGENT_INDICATORS' });
    await send({ type: 'UPDATE_PHANTOM_CURSOR', x: 450, y: 300 });
    const robot = page.locator('#blade-bot-robot');
    await visible(robot); await hidden(dock);
    await robot.locator('.blade-bot-robot-body').focus();
    await page.keyboard.press('Enter'); await visible(panel);
    await page.keyboard.press('Escape'); await hidden(panel);
    await expect(robot.locator('.blade-bot-robot-body')).toBeFocused();
    await page.keyboard.press('Enter'); await visible(panel);
    await panel.locator('.blade-bot-collapse').click(); await hidden(panel);
    await expect(robot.locator('.blade-bot-robot-body')).toBeFocused();
    await drag(robot.locator('.blade-bot-robot-body'), -180, 160);
    const moved = await robot.boundingBox();
    await send({ type: 'SHOW_AGENT_INDICATORS' });
    await send({ type: 'UPDATE_PHANTOM_CURSOR', x: 700, y: 400 });
    assert.equal((await robot.boundingBox()).x, moved.x);
    await hidden(panel);
    await send({ type: 'SET_AGENT_INTENT', text: '核对当前页面的项目进展与下一步安排。' });
    await drag(robot.locator('.blade-bot-robot-body'), 1050, -700);
    await within(robot.locator('.blade-bot-robot-bubble'));
    assert.equal(await robot.locator('.blade-bot-robot-bubble').evaluate((node) => node.style.right), '100%');
    await drag(robot.locator('.blade-bot-robot-body'), -1100, 500);
    await within(robot.locator('.blade-bot-robot-bubble'));
    assert.equal(await robot.locator('.blade-bot-robot-bubble').evaluate((node) => node.style.left), '100%');
    await send({ type: 'BOT_TASK_UPDATE', phase: 'done', text: '已整理本页项目进展。' });
    await hidden(robot); await visible(dock); await hidden(panel);
    assert.match(await dock.getAttribute('aria-label'), /已完成/);
    await dock.click(); assert.match(await panel.locator('.blade-bot-result-text').innerText(), /项目进展/);
    await page.keyboard.press('Escape');
    await send({ type: 'BOT_TASK_UPDATE', phase: 'failed', text: '操作未完成' });
    assert.match(await dock.getAttribute('aria-label'), /未完成/);
  });

  await t.test('tool passthrough, screenshot restoration and sign-out preserve visibility semantics', async () => {
    await dock.click();
    await send({ type: 'HIDE_FOR_TOOL_USE' });
    const box = await panel.boundingBox();
    assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x + 20, y + 20)?.closest('#blade-bot-console-panel') !== null, box), false);
    await send({ type: 'SHOW_AFTER_TOOL_USE' });
    await send({ type: 'HIDE_CONTROL_LAYER' }); await hidden(panel); await hidden(dock);
    await send({ type: 'SHOW_CONTROL_LAYER' }); await visible(panel); await hidden(dock);
    await send({ type: 'BOT_CONNECTION_STATE', hasAuth: false, connectable: true, connected: false });
    await hidden(panel); await hidden(dock);
    await send({ type: 'SHOW_CONTROL_LAYER' }); await hidden(panel); await hidden(dock);
  });
  await t.test('late connection sync restores an already active working overlay', async () => {
    await page.goto('http://overlay.test/');
    await page.addScriptTag({ content: source });
    await send({ type: 'SHOW_AGENT_INDICATORS' });
    await hidden(page.locator('#blade-bot-robot'));
    await connect();
    await visible(page.locator('#blade-bot-robot')); await hidden(dock); await hidden(panel);
    await send({ type: 'BOT_TASK_UPDATE', phase: 'done', text: '新页面任务已完成' });
    await hidden(page.locator('#blade-bot-robot')); await visible(dock);
  });
  await t.test('reopening an untouched panel with animations enabled does not drift', async () => {
    delete storage['blade.overlay.position.blade-bot-console-panel'];
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await load(); await dock.click();
    const initial = await panel.boundingBox();
    for (let i = 0; i < 4; i++) {
      await panel.locator('.blade-bot-collapse').click();
      await dock.click();
      assert.equal((await panel.boundingBox()).y, initial.y);
    }
  });
  assert.deepEqual(errors, []);
});
