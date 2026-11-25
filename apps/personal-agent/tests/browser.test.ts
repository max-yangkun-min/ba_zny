import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { WebSocketServer, WebSocket } from 'ws';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerBrowser } from '../server/browser.js';
import { Store } from '../server/store.js';
import type { Engine } from '../server/engine.js';
import { testConfig } from './support.js';

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-browser-'));
  const store = new Store(directory, testConfig({ dataDir: directory }));
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, 'not-forwarded-to-browser');
  const conversation = store.createConversation('alice', '连接豆瓣');
  store.run("UPDATE conversations SET ba_id=?,status='running' WHERE id=?", 'ba-worker', conversation.id);
  store.debug('alice', conversation.id, 'assistant', { tools: [{ name: 'builtin:Bash', arguments: { command: 'chrome new https://accounts.douban.com/passport/login' } }] }, 'browser-use');
  const foreign = store.createConversation('bob', '其他人的任务');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'ba-other', foreign.id);
  const app = Fastify(); await app.register(cookie);
  const origin = 'http://pa.test'; const session = store.login('alice');
  const calls: { method: string; path: string; body?: string }[] = [];
  let browserEnabled = true;
  let businessTabs = true;
  let businessUrl = 'https://accounts.douban.com/passport/login';
  let failure = false;
  let beforeCapability = async (_signal: AbortSignal) => {};
  let beforeTabs = async (_signal: AbortSignal) => {};
  const received: string[] = [];
  const frame = Buffer.from([0, 5, 32, 3, 7, 0, 255, 216, 255, 217]);
  let currentFrame: Buffer = frame;
  let beforeFrame = () => {};
  let failFrame = false;
  const upstream = new WebSocketServer({ port: 0 }); await once(upstream, 'listening');
  const upstreamAddress = upstream.address() as { port: number };
  upstream.on('connection', ws => {
    if (failFrame) { ws.close(); return; }
    beforeFrame();
    ws.send(currentFrame);
    ws.on('message', data => { received.push(data.toString()); ws.send(JSON.stringify({ type: 'echo', data: JSON.parse(data.toString()) })); });
  });
  const engine = { store, blade: { client: () => ({
    json: async (_method: string, path: string) => { if (!path.endsWith('/capability')) throw new Error('unexpected policy query'); return {enabled: browserEnabled, source: 'sandbox', reason: browserEnabled ? '' : 'BROWSER_DISABLED', revision: 'policy'}; },
    jsonFromInit: async (_path: string, init: RequestInit) => {
      await beforeCapability(init.signal!);
      return { enabled: browserEnabled, source: 'sandbox', revision: 'policy' };
    },
    buildAuthedUrl: (path: string) => `http://127.0.0.1:${upstreamAddress.port}${path}&token=server-only-secret`,
    fetch: async (method: string, path: string, init?: RequestInit) => {
      calls.push({ method, path, body: init?.body as string | undefined });
      if (path.endsWith('/tabs') && init?.signal) await beforeTabs(init.signal);
      if (failure) return new Response("temporary unavailable", { status: 503 });
      return Response.json(path.endsWith('/capability') ? {enabled: browserEnabled, source: 'sandbox', revision: 'policy'} : path.endsWith('/health') ? { data: { alive: true } } : path.endsWith('/tabs') ? { data: businessTabs ? [{ id: 'tab-1', title: '豆瓣登录', url: businessUrl }] : [] } : { data: { ok: true } });
    },
  }) } } as unknown as Engine;
  await registerBrowser(app, engine, testConfig({ publicUrl: origin, dataDir: directory }));
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { cookie: `pa_session=${session}`, origin };
  return { beforeCapability: (action: typeof beforeCapability) => { beforeCapability = action; }, beforeTabs: (action: typeof beforeTabs) => { beforeTabs = action; }, setBrowserEnabled: (value: boolean) => { browserEnabled = value; }, failFrame: (value: boolean) => { failFrame = value; }, beforeFrame: (action: () => void) => { beforeFrame = action; }, setFrame: (value: Buffer) => { currentFrame = value; }, setBusinessUrl: (value: string) => { businessUrl = value; }, setFailure: (value: boolean) => { failure = value; }, setBusinessTabs: (value: boolean) => { businessTabs = value; }, app, store, calls, received, frame, conversation, foreign, headers, address, close: async () => { for (const ws of upstream.clients) ws.terminate(); await app.close(); await new Promise<void>(resolve => upstream.close(() => resolve())); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('实际浏览器页面生成持久卡片，重复发现不重复发布；缩略图使用同一会话真实帧，刷新和重置正确', async () => {
  const s = await setup();
  try {
    const scan = () => s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    assert.equal((await scan()).json().changed, true);
    assert.equal((await scan()).json().changed, false);
    const messages = s.store.messages('alice'); assert.equal(messages.length, 1);
    assert.equal(messages[0].browser?.conversationId, s.conversation.id);
    assert.equal(messages[0].browser?.host, 'accounts.douban.com');
    assert.equal(JSON.stringify(messages).includes('server-only-secret'), false);
    assert.equal(s.store.messages('bob').length, 0);
    const preview = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview`, headers: s.headers });
    assert.equal(preview.statusCode, 200); assert.equal(preview.headers['content-type'], 'image/jpeg');
    assert.deepEqual(preview.rawPayload, s.frame.subarray(6));
    const again = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview`, headers: s.headers });
    assert.deepEqual(again.rawPayload, preview.rawPayload);
    await s.store.reset('alice'); assert.equal(s.store.messages('alice').length, 0);
    assert.equal(s.store.get('SELECT 1 FROM browser_cards WHERE conversation_id=?', s.conversation.id), undefined);
  } finally { await s.close(); }
});

test('浏览器 HTTP/WS 按 PA 登录身份与会话归属鉴权，拒绝跨用户、任意路径与跨站接管', async () => {
  const s = await setup();
  try {
    assert.equal((await s.app.inject({ url: `/api/browser/${s.conversation.id}/tabs` })).statusCode, 401);
    assert.equal((await s.app.inject({ url: `/api/browser/${s.foreign.id}/tabs`, headers: s.headers })).statusCode, 404);
    assert.equal((await s.app.inject({ url: `/api/browser/${s.conversation.id}/cdp/json`, headers: s.headers })).statusCode, 404);
    await assert.rejects(s.app.injectWS(`/api/browser/${s.foreign.id}/stream`, { headers: s.headers }));
    await assert.rejects(s.app.injectWS(`/api/browser/${s.conversation.id}/stream`, { headers: { ...s.headers, origin: 'http://other.test' } }));
    const response = await s.app.inject({ method: 'POST', url: `/api/browser/${s.conversation.id}/manual-control/start?controller=pa-test`, headers: s.headers, payload: {} });
    assert.equal(response.statusCode, 200);
    assert.equal(s.calls.at(-1)?.path, '/api/sessions/ba-worker/browser/manual-control/start?controller=pa-test');
  } finally { await s.close(); }
});

test('实时画面和人工输入双向走同一执行会话，接管与交还保留 controller，不向前端泄漏令牌', async () => {
  const s = await setup();
  let ws: WebSocket | undefined;
  try {
    const received: { data: Buffer; binary: boolean }[] = [];
    ws = await s.app.injectWS(`/api/browser/${s.conversation.id}/stream?target=tab-1`, { headers: s.headers }, { onInit: ws => ws.on('message', (data: WebSocket.RawData, binary: boolean) => received.push({ data: Buffer.from(data as Buffer), binary })) });
    // Await the upstream's frame, not merely the PA-side WebSocket handshake.
    await new Promise<void>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error('frame timeout')), 1500); const check = () => { if (received.some(x => x.binary)) { clearTimeout(timeout); resolve(); } else setImmediate(check); }; check(); });
    assert.deepEqual(received.find(x => x.binary)?.data, s.frame);
    assert.equal(received.filter(x => !x.binary).some(x => x.data.includes('server-only-secret')), false);
    assert.ok(ws);
    ws.send(JSON.stringify({ type: 'key', sub: 'char', text: '中文输入' }));
    await once(ws, 'message'); assert.ok(s.received.some(x => x.includes('中文输入')));
    await s.app.inject({ method: 'POST', url: `/api/browser/${s.conversation.id}/manual-control/stop?controller=pa-test`, headers: s.headers, payload: {} });
    assert.equal(s.calls.at(-1)?.path, '/api/sessions/ba-worker/browser/manual-control/stop?controller=pa-test');
  } finally { ws?.terminate(); await s.close(); }
});


test('运行中尚无网页时，继续扫描并在等待输入期间发现浏览器卡片', async () => {
  const s = await setup();
  try {
    s.setBusinessTabs(false);
    s.store.run("UPDATE conversations SET status='running' WHERE id=?", s.conversation.id);
    s.store.debug('alice', s.conversation.id, 'assistant', { status: 'pending' }, 'same-entry');
    const before = s.store.get<{ n: number }>('SELECT max(id) n FROM debug')!.n;
    assert.equal((await s.app.inject({ url: '/api/browser/cards', headers: s.headers })).json().changed, false);
    s.store.debug('alice', s.conversation.id, 'assistant', { status: 'done', result: 'page opened' }, 'same-entry');
    s.store.run("UPDATE conversations SET status='waiting_for_input' WHERE id=?", s.conversation.id);
    assert.equal(s.store.get<{ n: number }>('SELECT max(id) n FROM debug')!.n, before);
    s.setBusinessTabs(true);
    assert.equal((await s.app.inject({ url: '/api/browser/cards', headers: s.headers })).json().changed, true);
    assert.equal(s.store.messages('alice').filter(message => message.browser).length, 1);
    s.calls.length = 0;
    await s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    assert.equal(s.calls.length, 0, '已持久化的卡片无需反复探测页面');
  } finally { await s.close(); }
});


test('浏览器探测失败时仅在活跃阶段重试，任务结束后停止探测', async () => {
  const s = await setup();
  try {
    s.setFailure(true);
    const scan = () => s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    assert.equal((await scan()).json().changed, false);
    s.store.run("UPDATE conversations SET status='completed' WHERE id=?", s.conversation.id);
    s.setFailure(false);
    s.calls.length = 0;
    assert.equal((await scan()).json().changed, false);
    assert.equal(s.calls.length, 0);
    s.store.run("UPDATE conversations SET status='running' WHERE id=?", s.conversation.id);
    assert.equal((await scan()).json().changed, true);
  } finally { await s.close(); }
});

test('休眠浏览器仍通过可恢复的标签路由被发现，网页登录代理也隔离用户和过期授权', async () => {
  const s = await setup();
  try {
    assert.equal((await s.app.inject({ url: '/api/browser/cards', headers: s.headers })).json().changed, true);
    assert.equal(s.calls.some(call => call.path.endsWith('/health')), false);
    s.store.run('INSERT INTO connector_authorizations(id,owner,name,ba_id,expires) VALUES(?,?,?,?,?)', 'login-window', 'alice', 'connector.personal.example', 'ba-login-alice', Date.now() + 60000);
    const request = () => s.app.inject({ url: '/api/browser/login-window/tabs', headers: s.headers });
    assert.equal((await request()).statusCode, 200);
    assert.equal(s.calls.at(-1)?.path, '/api/sessions/ba-login-alice/browser/tabs');
    const bobHeaders = { ...s.headers, cookie: `pa_session=${s.store.login('bob')}` };
    assert.equal((await s.app.inject({ url: '/api/browser/login-window/tabs', headers: bobHeaders })).statusCode, 404);
    s.store.run('UPDATE connector_authorizations SET expires=0 WHERE id=?', 'login-window');
    assert.equal((await request()).statusCode, 404);
  } finally { await s.close(); }
});

test('普通历史会话不探测或唤醒浏览器；恢复运行后发现已保存的浏览器工具记录', async () => {
  const s = await setup();
  try {
    const c = s.store.createConversation('alice', '普通聊天', null, 'worker');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'ba-ordinary', c.id);
    s.store.debug('alice', c.id, 'assistant', { tools: [{ name: 'builtin:Bash', arguments: { command: 'printf hello' } }] }, 'same-tool');
    const scan = () => s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    await scan(); await scan();
    assert.equal(s.calls.some(call => call.path.includes('ba-ordinary')), false);
    s.store.debug('alice', c.id, 'assistant', { tools: [{ name: 'builtin:Bash', arguments: { command: 'chrome new https://example.com' } }] }, 'same-tool');
    s.store.run("UPDATE conversations SET status='running' WHERE id=?", c.id);
    assert.equal((await scan()).json().changed, true);
    assert.equal(s.store.messages('alice').some(message => message.browser?.conversationId === c.id), true);
  } finally { await s.close(); }
});

for (const [url, expected] of [['http://localhost:5173/home', true], ['http://127.0.0.1:9223/home?welcome=1', false], ['http://localhost:9223/home#start', false]] as const) {
  test(`浏览器首页过滤 ${url}`, async () => {
    const s = await setup();
    try {
      s.setBusinessUrl(url);
      const response = await s.app.inject({ url: '/api/browser/cards', headers: s.headers });
      assert.equal(response.json().changed, expected);
    } finally { await s.close(); }
  });
}

test('加载中的预览在任务完成后更新，旧缓存可恢复，状态不变时复用快照', async () => {
  const s = await setup();
  try {
    await s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    s.store.db.prepare('UPDATE browser_cards SET preview=? WHERE conversation_id=?').run(s.frame.subarray(6), s.conversation.id);
    s.store.run("UPDATE conversations SET status='running' WHERE id=?", s.conversation.id);
    const loading = Buffer.concat([s.frame, Buffer.from([1])]); s.setFrame(loading);
    const before = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview?status=completed`, headers: s.headers });
    assert.deepEqual(before.rawPayload, loading.subarray(6), '缓存以服务端状态为准，不信任查询参数');
    s.store.run("UPDATE conversations SET status='completed' WHERE id=?", s.conversation.id);
    const complete = Buffer.concat([s.frame, Buffer.from([2])]); s.setFrame(complete);
    const after = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview?status=completed`, headers: s.headers });
    assert.deepEqual(after.rawPayload, complete.subarray(6));
    s.setFrame(Buffer.concat([s.frame, Buffer.from([3])]));
    const repeat = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview?status=completed`, headers: s.headers });
    assert.deepEqual(repeat.rawPayload, after.rawPayload, '浏览历史不持续建立实时流');
    s.store.command('alice', s.conversation.id, 'user', { content: '下一轮' });
    s.store.run("UPDATE conversations SET status='running' WHERE id=?", s.conversation.id);
    s.store.run("UPDATE conversations SET status='completed' WHERE id=?", s.conversation.id);
    const reopened = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview?status=completed`, headers: s.headers });
    assert.deepEqual(reopened.rawPayload, Buffer.concat([s.frame.subarray(6), Buffer.from([3])]), '关闭期间完成的新一轮也刷新预览');
  } finally { await s.close(); }
});

test('新执行开始后，旧请求不能覆盖新修订的预览缓存', async () => {
  const s = await setup();
  try {
    await s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    s.store.run("UPDATE conversations SET status='completed' WHERE id=?", s.conversation.id);
    s.beforeFrame(() => { s.beforeFrame(() => {}); s.store.command('alice', s.conversation.id, 'user', { content: '下一轮' }); });
    await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview`, headers: s.headers });
    assert.equal(s.store.get<{ preview_status: string | null }>('SELECT preview_status FROM browser_cards WHERE conversation_id=?', s.conversation.id)!.preview_status, null);
    assert.equal(s.store.messages('alice')[0].browser!.previewRevision, 1);
    const fresh = Buffer.concat([s.frame, Buffer.from([4])]); s.setFrame(fresh);
    const response = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview`, headers: s.headers });
    assert.deepEqual(response.rawPayload, fresh.subarray(6));
  } finally { await s.close(); }
});

test('浏览器休眠时保留旧图且不标记刷新成功，恢复后可更新', async () => {
  const s = await setup();
  try {
    await s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    const first = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview`, headers: s.headers });
    assert.equal(first.statusCode, 200);
    s.store.run('UPDATE browser_cards SET preview_status=NULL WHERE conversation_id=?', s.conversation.id);
    s.failFrame(true);
    const stale = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview`, headers: s.headers });
    assert.equal(stale.statusCode, 200); assert.deepEqual(stale.rawPayload, first.rawPayload);
    assert.equal(s.store.get<{ preview_status: string | null }>('SELECT preview_status FROM browser_cards WHERE conversation_id=?', s.conversation.id)!.preview_status, null);
    s.failFrame(false); const fresh = Buffer.concat([s.frame, Buffer.from([5])]); s.setFrame(fresh);
    const recovered = await s.app.inject({ url: `/api/browser/${s.conversation.id}/preview`, headers: s.headers });
    assert.deepEqual(recovered.rawPayload, fresh.subarray(6));
  } finally { await s.close(); }
});

test('分页外的浏览器卡片用当前快照更新修订，休眠保留，重置和用户不混用', async () => {
  const { mergeMessages } = await import('../web/message-history.js');
  const s = await setup();
  try {
    await s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    const card = s.store.messages('alice')[0];
    for (let i = 0; i < 105; i++) s.store.insertMessage('alice', 'assistant', `消息 ${i}`, []);
    const first = s.store.snapshot('alice');
    assert.equal(first.messages.length, 100);
    assert.ok(!first.messages.some(m => m.id === card.id));
    const older = s.store.messages('alice', first.messages[0].sequence);
    const merge = () => mergeMessages(older, s.store.snapshot('alice'));
    const before = merge().find(m => m.id === card.id)!;
    s.store.command('alice', s.conversation.id, 'instruction', { content: '新任务' });
    s.store.run("UPDATE conversations SET status='running' WHERE id=?", s.conversation.id);
    const running = merge().find(m => m.id === card.id)!;
    assert.equal(running.browser?.status, 'running');
    assert.equal(running.browser?.previewRevision, (before.browser?.previewRevision ?? 0) + 1);
    s.store.run("UPDATE conversations SET status='completed' WHERE id=?", s.conversation.id);
    const completed = merge().find(m => m.id === card.id)!;
    assert.equal(completed.browser?.status, 'completed');
    assert.equal(completed.browser?.previewRevision, running.browser?.previewRevision);
    assert.equal(older.find(m => m.id === card.id)?.browser?.previewRevision, before.browser?.previewRevision);
    assert.equal(new Set(mergeMessages([...older, completed], s.store.snapshot('alice')).map(m => m.id)).size, 106);
    assert.equal(s.store.snapshot('bob').conversations.some(c => c.id === s.conversation.id), false);
    assert.deepEqual(mergeMessages([], s.store.snapshot('bob')), []);
    // A dormant browser keeps its last successful frame and stable URL.
    assert.deepEqual(merge().find(m => m.id === card.id), completed);
    await s.store.reset('alice');
    assert.deepEqual(mergeMessages([], s.store.snapshot('alice')), []);
  } finally { await s.close(); }
});


test('禁用浏览器不扫描标签、不拉取新预览、不发送唤醒或开启连接器，保留原有消息', async () => {
  const s = await setup();
  try {
    await s.app.inject({ url: '/api/browser/cards', headers: s.headers });
    const messages = s.store.messages('alice').length;
    s.setBrowserEnabled(false); s.calls.length=0;
    assert.equal((await s.app.inject({ url: '/api/browser/cards', headers: s.headers })).json().changed, false);
    const wake=await s.app.inject({ method:'POST', url:`/api/browser/${s.conversation.id}/wake`, headers:s.headers });
    assert.equal(wake.statusCode,403); assert.equal(wake.json().code,'BROWSER_DISABLED');
    const preview=await s.app.inject({ url:`/api/browser/${s.conversation.id}/preview`, headers:s.headers });
    assert.equal(preview.statusCode,403);
    assert.equal(s.calls.length,0); assert.equal(s.store.messages('alice').length,messages);
  } finally { await s.close(); }
});

test('并发页面共享能力探测，绑定变化时旧标签不能落库', async () => {
  const s = await setup();
  try {
    let probes = 0;
    let capabilitySignal: AbortSignal | undefined;
    let secondRequest!: () => void;
    const bothScanning = new Promise<void>(resolve => { secondRequest = resolve; });
    const authenticate = s.store.authenticate.bind(s.store);
    let requests = 0;
    s.store.authenticate = token => {
      if (++requests === 2) secondRequest();
      return authenticate(token);
    };
    s.beforeCapability(async signal => { probes++; capabilitySignal = signal; await bothScanning; });
    s.beforeTabs(async signal => {
      assert.notEqual(signal, capabilitySignal);
      s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'new-binding', s.conversation.id);
    });
    const scan = () => fetch(s.address + '/api/browser/cards', { headers: s.headers }).then(r => r.json());
    assert.deepEqual(await Promise.all([scan(), scan()]), [{ changed: false }, { changed: false }]);
    assert.equal(probes, 1);
    assert.equal(s.store.messages('alice').length, 0);
    s.beforeTabs(async () => {});
    assert.deepEqual(await scan(), { changed: true });
    assert.equal(s.store.messages('alice').filter(m => m.browser).length, 1);
  } finally { await s.close(); }
});

test('关闭 PA 时中止在途卡片探测并等待其结束', async () => {
  const s = await setup();
  try {
    let started!: (signal: AbortSignal) => void;
    const probing = new Promise<AbortSignal>(resolve => { started = resolve; });
    s.beforeCapability(signal => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started(signal);
    }));
    const request = s.app.inject({ url: '/api/browser/cards', headers: s.headers }).then(r => r.json());
    const signal = await probing;
    await s.app.close();
    assert.equal(signal.aborted, true);
    assert.deepEqual(await request, { changed: false });
    assert.equal(s.store.messages('alice').length, 0);
  } finally { await s.close(); }
});
