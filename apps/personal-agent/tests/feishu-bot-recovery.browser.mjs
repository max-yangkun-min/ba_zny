// Run after workspace install: node apps/personal-agent/tests/feishu-bot-recovery.browser.mjs
// Uses the real component and tRPC client; only the remote authorization service is mocked.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const require = createRequire(new URL('../package.json', import.meta.url));
const { build } = require('esbuild');
const { chromium, expect } = createRequire(new URL('../../../web/e2e-sdk/package.json', import.meta.url))('@playwright/test');
const directory = mkdtempSync(join(tmpdir(), 'pa-bot-recovery-'));
const root = resolve(new URL('..', import.meta.url).pathname);
await build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {QueryClient,QueryClientProvider} from '@tanstack/react-query'; import {FeishuBot} from './web/FeishuBot'; createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient()}><FeishuBot userId="fixture-user" assistant={{id:'fixture-assistant',title:'测试助理'}} onClose={()=>{}}/></QueryClientProvider>);`, resolveDir: root, loader: 'tsx' }, bundle: true, alias: { react: resolve(root, 'node_modules/react'), 'react-dom': resolve(root, 'node_modules/react-dom') }, outfile: join(directory, 'test.js'), platform: 'browser', jsx: 'automatic' });
const server = createServer((req, res) => { res.setHeader('Content-Type', req.url === '/test.js' ? 'text/javascript' : 'text/html'); res.end(req.url === '/test.js' ? readFileSync(join(directory, 'test.js')) : '<div id="root"></div><script src="/test.js"></script>'); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
try {
  for (const scenario of ['network', 'network-app', 'temporary-http', 'manual', 'terminal-http', 'terminal-result', 'expired', 'read-failure']) {
    const page = await browser.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.clock.install();
    const calls = []; let reads = 0; let ready = false;
    const authorization = { connection_id: 'fixture-connection', provider: 'feishu', purpose: 'bot', app_id: scenario === 'network-app' ? undefined : 'fixture-app', attempt_id: 'fixture-attempt', phase: scenario === 'network-app' ? 'app' : 'permissions', authorization_url: 'https://accounts.feishu.cn/fixture', expires_at: Math.floor(Date.now() / 1000) + (scenario === 'expired' ? -10 : 600), ...(scenario === 'terminal-result' ? { error: { message: '授权已拒绝', retryable: false, next_action: '请检查授权' } } : {}) };
    await page.route('**/api/trpc/**', async route => {
      const url = new URL(route.request().url()); const method = url.pathname.split('/').at(-1);
      if (method === 'feishuBot') {
        reads++;
        if (scenario === 'read-failure' && reads === 2) return route.abort('failed');
        return route.fulfill({ json: [{ result: { data: { binding: { connection_id: 'fixture-connection', app_id: 'fixture-app', status: ready ? 'active' : 'connecting', pendingInputs: 0, pendingOutputs: 0 }, authorization: { ...authorization, ...(ready ? { phase: 'ready', authorization_url: undefined } : {}) } } } }] });
      }
      assert.equal(method, 'authorizeFeishuBot', 'must reuse the connection, never create another bot');
      const input = JSON.parse(route.request().postData())['0']; calls.push(input);
      assert.equal(input.action, 'poll', 'must not restart app creation or permission authorization');
      assert.equal(input.options.attempt_id, 'fixture-attempt');
      if (scenario === 'terminal-http') return route.fulfill({ status: 409, json: [{ error: { message: '连接已变化', code: -32009, data: { code: 'CONFLICT', httpStatus: 409 } } }] });
      if (['network', 'network-app', 'manual'].includes(scenario) && calls.length === 1) return route.abort('failed');
      if (scenario === 'temporary-http' && calls.length === 1) return route.fulfill({ status: 503, json: [{ error: { message: '服务暂时不可用', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 503 } } }] });
      ready = scenario !== 'read-failure' || calls.length > 1;
      return route.fulfill({ json: [{ result: { data: { ...authorization, phase: ready ? 'ready' : 'permissions' } } }] });
    });
    await page.goto(base);
    await expect(page.getByText('尚未完成连接', { exact: true })).toBeVisible();
    if (['expired', 'terminal-result'].includes(scenario)) {
      await page.clock.runFor(15000); assert.equal(calls.length, 0);
      await expect(page.getByText(scenario === 'expired' ? '二维码已过期，请重新开始连接。' : '授权已拒绝', { exact: scenario === 'expired' })).toBeVisible();
    } else {
      await page.clock.runFor(1800); await expect.poll(() => calls.length).toBe(1);
      if (scenario === 'terminal-http') {
        await expect(page.getByText('连接已变化', { exact: true })).toBeVisible();
        await page.clock.runFor(15000); assert.equal(calls.length, 1);
      } else {
        await expect(page.locator('.assistant-bot-qr svg')).toBeVisible();
        if (scenario === 'read-failure') await expect(page.getByText('暂时无法读取最新连接状态，当前连接已保留。')).toBeVisible();
        else await expect(page.getByText('暂时无法查询连接进度，正在自动重试。当前连接和二维码已保留，无需重新创建应用。')).toBeVisible();
        if (scenario === 'manual') await page.getByRole('button', { name: '重新查询连接进度' }).click();
        else await page.clock.runFor(scenario === 'read-failure' ? 1800 : 5000);
        await expect(page.getByText('机器人已连接，具体读取能力以权限状态为准', { exact: true })).toBeVisible();
        assert.equal(calls.length, 2); await page.clock.runFor(10000); assert.equal(calls.length, 2);
      }
    }
    assert.deepEqual(errors, [], 'browser must not report runtime errors');
    console.log(`PASS ${scenario}`); await page.close();
  }
  const page = await browser.newPage({viewport:{width:1000,height:1000}});
  const calls = [];
  const authorization = {connection_id:'fixture-bot',app_id:'cli_fixture',phase:'ready',user_authorized:false,delivery_bound:true,
    capabilities:[{id:'bot_read_group_history',name:'读取来源群历史',identity:'bot',status:'permission_required',scopes:['im:message.group_msg'],reason:'应用权限尚未生效',approval:'review_required',next_action:'由管理员审核后重新检查'}],
    authorization_result:{status:'partial',mode:'manual',capabilities:['bot_read_group_history'],missing_permissions:[{scope:'im:message.group_msg',identity:'bot',status:'permission_required'}],next_action:'机器人已连接；群历史需要应用所有者或管理员开通，不需连接办公飞书。',manual_url:'https://open.feishu.cn/app/cli_fixture/auth'}};
  await page.route('**/api/trpc/**', async route => {
    const method = new URL(route.request().url()).pathname.split('/').at(-1);
    if(method === 'feishuBot') return route.fulfill({json:[{result:{data:{binding:{connection_id:'fixture-bot',status:'active',pendingInputs:0,pendingOutputs:0},authorization}}}]});
    assert.equal(method,'authorizeFeishuBot');
    const input=JSON.parse(route.request().postData())['0']; calls.push(input);
    return route.fulfill({json:[{result:{data:authorization}}]});
  });
  await page.goto(base);
  await expect(page.getByText('部分能力已可用，其余权限尚未生效。', {exact:false})).toBeVisible();
  await expect(page.getByText('需要管理员审核。', {exact:false})).toBeVisible();
  await expect(page.getByRole('link',{name:'由应用所有者或管理员打开权限管理'})).toHaveAttribute('href','https://open.feishu.cn/app/cli_fixture/auth');
  const extra=page.getByRole('checkbox',{name:'额外申请来源群历史读取',exact:false});
  await expect(extra).not.toBeChecked();
  await page.getByRole('button',{name:'补齐机器人权限'}).click();
  await expect.poll(()=>calls.length).toBe(1); assert.equal(calls[0].options.capabilities,undefined);
  await extra.check(); await page.getByRole('button',{name:'补齐机器人权限'}).click();
  await expect.poll(()=>calls.length).toBe(2); assert.deepEqual(calls[1].options.capabilities,['bot_read_group_history']);
  await page.screenshot({path:'/Users/yangliu35/artifacts/feishu-source-context-20261111/pa-permission-ui-mock.png',fullPage:true});
  console.log('PASS explicit group-history opt-in and partial/manual UI (mock remote)');
  await page.close();
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); rmSync(directory, { recursive: true, force: true }); }
