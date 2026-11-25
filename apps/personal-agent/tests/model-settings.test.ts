import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { registerAuth } from '../server/auth.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient, ModelCatalog } from '@blade-hq/agent-client';
import { BladeApiError } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { offlineActionOrigins, testConfig, TEST_BA_URL } from './support.js';

const catalog: ModelCatalog = { default: 'fast', models: [
  { id: 'fast', label: '快速模型', thinkingAvailable: false },
  { id: 'smart', label: '思考模型', thinkingAvailable: true, reasoningLevels: ['off', 'low', 'high'], defaultReasoningLevel: 'high' },
  { id: 'blocked', label: '不可用模型' },
], unavailableModelIds: ['blocked'] };
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-model-settings-'));
  let store = new Store(directory, { baUrl: TEST_BA_URL });
  for (const id of ['admin', 'alice', 'bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
  const engine = new Engine(store, testConfig({ dataDir: directory })); offlineActionOrigins(engine);
  engine.wake = () => {};
  let admin = true;
  engine.blade.client = owner => ({ auth: { getMe: async () => ({ is_admin: owner === 'admin' && admin }) }, models: { list: async () => catalog } }) as unknown as BladeClient;
  const router = createRouter(engine);
  return { store, engine, caller: (owner?: string) => router.createCaller({ owner, engine }), revoke: () => { admin = false; },
    reopen: () => { store.close(); store = new Store(directory, { baUrl: TEST_BA_URL }); return store; },
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('首次初始化优先 DeepSeek 4.1 Flash，保留完整供应商 ID 与真实思考配置', async () => {
  const s = setup();
  try {
    const flash = { id: 'provider::deepseek-4.1-flash', label: 'DeepSeek 4.1 Flash', thinkingAvailable: true, reasoningLevels: ['off', 'high'], defaultReasoningLevel: 'high' };
    const settings = await s.engine.modelSettings.initialize('alice', { ...catalog, models: [...catalog.models, flash] });
    assert.deepEqual(settings, { model: flash.id, thinking: true, reasoningLevel: 'high' });
    assert.deepEqual(await s.engine.modelSettings.sendOptions('bob'), { model: flash.id, thinkingOverride: true, reasoningLevel: 'high' });
  } finally { s.close(); }
});

test('默认 Flash 不可用时沿用服务默认，不覆盖已保存的管理员选择', async () => {
  const s = setup();
  try {
    assert.equal((await s.engine.modelSettings.initialize('alice', { ...catalog, models: [...catalog.models, { id: 'deepseek-4.1-flash', label: 'Flash' }], unavailableModelIds: ['deepseek-4.1-flash'] }))?.model, 'fast');
    await s.engine.modelSettings.save('admin', 'smart', 'low');
    assert.equal((await s.engine.modelSettings.initialize('alice', { ...catalog, models: [...catalog.models, { id: 'deepseek-4.1-flash', label: 'Flash' }] }))?.model, 'smart');
  } finally { s.close(); }
});

test('只有当前 BA 管理员可读取和修改统一配置，普通用户及撤权后拒绝写入', async () => {
  const s = setup();
  try {
    for (const owner of [undefined, 'alice']) {
      await assert.rejects(s.caller(owner).modelSettings.get());
      await assert.rejects(s.caller(owner).modelSettings.save({ model: 'smart', reasoningLevel: 'high' }));
    }
    assert.equal(s.store.modelSettings(), null);
    assert.equal((await s.caller('admin').modelSettings.get()).settings?.model, 'fast');
    await s.caller('admin').modelSettings.save({ model: 'smart', reasoningLevel: 'low' });
    s.revoke();
    await assert.rejects(s.caller('admin').modelSettings.save({ model: 'fast', reasoningLevel: null }));
    assert.equal(s.store.modelSettings()?.model, 'smart');
  } finally { s.close(); }
});

test('按真实模型能力校验，所有用户共享配置且重启保留，初始化不能覆盖管理员修改', async () => {
  const s = setup();
  try {
    for (const [model, reasoningLevel] of [['blocked', null], ['fast', 'high'], ['smart', 'max'], ['smart', null]] as const) {
      await assert.rejects(s.caller('admin').modelSettings.save({ model, reasoningLevel }));
    }
    await s.caller('admin').modelSettings.save({ model: 'smart', reasoningLevel: 'off' });
    const options = { model: 'smart', thinkingOverride: false, reasoningLevel: 'off' };
    assert.deepEqual(await s.engine.modelSettings.sendOptions('alice'), options);
    assert.deepEqual(await s.engine.modelSettings.sendOptions('bob'), options);
    assert.equal((await s.engine.modelSettings.initialize('bob', catalog))?.model, 'smart');
    assert.deepEqual(s.reopen().modelSettings(), { model: 'smart', thinking: false, reasoningLevel: 'off' });
  } finally { s.close(); }
});

test('首次初始化等待模型目录期间，管理员保存的配置不会被旧默认值覆盖', async () => {
  const s = setup();
  try {
    let resolve!: (catalog: ModelCatalog) => void;
    const waiting = new Promise<ModelCatalog>(done => { resolve = done; });
    let first = true;
    s.engine.blade.client = owner => ({ models: { list: async () => { if (owner === 'alice' && first) { first = false; return waiting; } return catalog; } } }) as unknown as BladeClient;
    const initialization = s.engine.modelSettings.initialize('alice');
    await s.engine.modelSettings.save('admin', 'smart', 'low');
    resolve(catalog);
    assert.deepEqual(await initialization, { model: 'smart', thinking: true, reasoningLevel: 'low' });
  } finally { s.close(); }
});

test('主助手、worker、追加和内部回执统一使用运行时配置，回执丢失重试保留已冻结请求', async () => {
  const s = setup();
  try {
    await s.caller('admin').modelSettings.save({ model: 'smart', reasoningLevel: 'high' });
    s.engine.blade.ensureConfiguration = async () => true;
    const requests: any[] = [];
    let lost = false;
    s.engine.blade.connect = (async (id: string) => ({
      getState: () => ({ status: 'idle', isStreaming: false, queue: { items: [] }, messages: [] }),
      sessionId: id,
      getDelivery: async () => ({ status: 'not_found' }),
      send: async (content: string, options: any) => { const {signal:_,requestId,waitForSubscription,...intent}=options; assert.equal(waitForSubscription,false); const request = {sessionId:id, requestId,content,options:intent}; requests.push(request); if (lost) throw new Error('回执丢失'); return { status: 'accepted', requestId: request.requestId }; },
    })) as any;
    for (const owner of ['alice', 'bob']) {
      const main = s.store.main(owner);
      s.store.command(owner, main.id, 'user', { content: '主助手消息' });
      s.store.command(owner, main.id, 'result', { content: '内部回执' });
      const task = s.engine.delegation.delegate(owner, { title: '任务', instruction: '首轮' });
      s.engine.delegation.append(owner, task.id, '追加');
      for (const conversation of s.store.all<any>('SELECT * FROM conversations WHERE owner=?', owner)) await (s.engine as any).process(conversation);
    }
    assert.equal(requests.length, 8, '每个本地输入独立交BA，不因会话忙或旧账本扣留');
    for (const request of requests) {
      const conversation=s.store.conversation(request.sessionId)!;
      const {contextAttachments,contextSources,requestId,signal,receivedAt,timeZone,queuePriority,batchKey,releaseNativeWait,...options}=request.options;
      assert.ok(typeof receivedAt === 'string' && receivedAt.length > 0);
      assert.equal(timeZone, conversation.task_id ? 'UTC' : 'Asia/Shanghai');
      assert.deepEqual(options,{...(conversation.task_id?{headless:true}:{}),mode:'executing',queueWhenRunning:request.content==='内部回执',model:'smart',thinkingOverride:true,reasoningLevel:'high'});
      assert.ok(contextSources.some((source:{source:string})=>source.source==='session:personal-assistant'));
      assert.ok(!contextAttachments.some((c:{id:string;action?:string})=>c.action!=='remove'&&['pa:user-memory','pa:current-matters'].includes(c.id)));
    }
    const main = s.store.main('alice');
    s.store.run("UPDATE activity_runs SET status='completed'");
    s.store.command('alice', main.id, 'user', { content: '重试消息' });
    lost = true;
    await assert.rejects((s.engine as any).process(main));
    const frozen = requests.at(-1);
    await s.caller('admin').modelSettings.save({ model: 'fast', reasoningLevel: null });
    lost = false;
    const originalClient = s.engine.blade.client.bind(s.engine.blade);
    s.engine.blade.client = ((owner: string) => ({ ...originalClient(owner), sessions: { getRequestEvidence: async () => ({ status: 'not_found' }) } })) as any;
    await (s.engine as any).process(main);
    assert.deepEqual(requests.at(-1), frozen);
    s.store.run("UPDATE activity_runs SET status='completed'");
    s.store.command('alice', main.id, 'user', { content: '新消息' });
    await (s.engine as any).process(main);
    const latestCmd = s.store.get<{ id:string;created_at: string }>("SELECT id,created_at FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1", main.id)!;
    assert.deepEqual(requests.at(-1).options, { mode: 'executing', queueWhenRunning: false, queuePriority:10,releaseNativeWait:true,receivedAt: latestCmd.created_at, timeZone: 'Asia/Shanghai', model: 'fast', thinkingOverride: false, contextSources:[{source:'session:personal-assistant',arguments:{commandId:latestCmd.id}}], contextAttachments: [ { id: 'pa:input-interface', label: '本条输入来源', content: '', action: 'remove' }, { id: 'pa-mod', label: '旧工作界面', content: '', action: 'remove' }, { id: 'pa-message-device', label: '旧设备来源', content: '', action: 'remove' }, { id: 'pa:current-matters', label: '当前事项', content: '', action: 'remove' }, { id: 'pa:whiteboard', label: 'Whiteboard', content: '', action: 'remove' }, { id: 'pa:input-time', label: '本条用户输入的时间', content: '', action: 'remove' }] });
  } finally { s.close(); }
});

for (const action of ['reset', 'stop'] as const) test(`首次目录读取期间 ${action} 不继续投递待执行输入`, async () => {
  const s = setup();
  try {
    let resolve!: (catalog: ModelCatalog) => void;
    let started!: () => void;
    const reading = new Promise<void>(done => { started = done; });
    const waiting = new Promise<ModelCatalog>(done => { resolve = done; });
    s.engine.blade.client = () => ({ models: { list: async () => { started(); return waiting; } } }) as unknown as BladeClient;
    s.engine.blade.ensureConfiguration = async () => true;
    let prepared = false;
    s.engine.blade.connect = (async () => ({ getState: () => ({ status: 'created', messages: [], askAnswers: {} }), send: () => { prepared = true; throw new Error('旧会话不应再发送'); } })) as any;
    const task = action === 'stop' ? s.engine.delegation.delegate('alice', { title: '待停止', instruction: '旧消息' }) : null;
    const main = task ? s.store.get<any>('SELECT * FROM conversations WHERE task_id=?', task.id)! : s.store.main('alice');
    if (!task) s.store.command('alice', main.id, 'user', { content: '旧消息' });
    const processing = (s.engine as any).process(main);
    await reading;
    if (task) s.store.setTask('alice', task.id, 'stopping');
    else await s.store.reset('alice');
    resolve(catalog);
    await processing;
    assert.equal(prepared, false);
  } finally { s.close(); }
});

test('管理员目录中的个人模型和独有档位不能成为全局配置', async () => {
  const s = setup();
  try {
    s.engine.blade.client = owner => ({ auth: { getMe: async () => ({ is_admin: owner === 'admin' }) }, models: { list: async () => owner === 'bob' ? { ...catalog, models: [{ id: 'fast', label: '快速模型' }, { id: 'smart', label: '思考模型', thinkingAvailable: true, reasoningLevels: ['low'], defaultReasoningLevel: 'low' }] } : { ...catalog, models: [...catalog.models, { id: 'private', label: '管理员个人模型' }] } } }) as unknown as BladeClient;
    const choices = await s.caller('admin').modelSettings.get();
    assert.equal(choices.models.some(model => model.id === 'private'), false);
    assert.deepEqual(choices.models.find(model => model.id === 'smart')?.reasoningLevels, ['low']);
    await assert.rejects(s.caller('admin').modelSettings.save({ model: 'private', reasoningLevel: null }));
    await assert.rejects(s.caller('admin').modelSettings.save({ model: 'smart', reasoningLevel: 'high' }));
    await s.caller('admin').modelSettings.save({ model: 'smart', reasoningLevel: 'low' });
    assert.equal((await s.engine.modelSettings.sendOptions('bob')).model, 'smart');
  } finally { s.close(); }
});

test('凭据被拒的账号不阻塞统一配置，瞬时失败则阻止改配置', async () => {
  const s = setup();
  try {
    const rejected = () => new BladeApiError(new Response('{"detail":"invalid token"}', { status: 401 }), 'invalid token');
    s.engine.blade.client = owner => ({ auth: { getMe: async () => ({ is_admin: owner === 'admin' }) },
      models: { list: async () => { if (owner === 'bob') throw rejected(); return catalog; } } }) as unknown as BladeClient;
    const choices = await s.caller('admin').modelSettings.get();
    assert.deepEqual(choices.models.map(model => model.id), ['fast', 'smart']);
    await s.caller('admin').modelSettings.save({ model: 'smart', reasoningLevel: 'low' });
    await s.engine.modelSettings.sendOptions('alice');

    // A timeout or 5xx says nothing about the account: excluding it would
    // narrow the catalog to a model it may not support, so the read fails and
    // the shared setting cannot be changed on the strength of a partial view.
    s.engine.blade.client = owner => ({ auth: { getMe: async () => ({ is_admin: owner === 'admin' }) },
      models: { list: async () => { if (owner === 'bob') throw new Error('网络超时'); return catalog; } } }) as unknown as BladeClient;
    await assert.rejects(s.caller('admin').modelSettings.get(), /网络超时/);
    await assert.rejects(s.caller('admin').modelSettings.save({ model: 'fast', reasoningLevel: null }), /网络超时/);
    assert.equal(s.store.modelSettings()?.model, 'smart', '瞬时失败不得改掉已保存的配置');

    s.engine.blade.client = () => ({ auth: { getMe: async () => ({ is_admin: true }) },
      models: { list: async () => { throw rejected(); } } }) as unknown as BladeClient;
    await assert.rejects(s.caller('admin').modelSettings.get(), /invalid token/);
  } finally { s.close(); }
});

test('BA 权限查询超时仍返回本地身份和历史入口，且不放行管理员操作', async context => {
  const s = setup();
  const app = Fastify();
  try {
    context.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
    s.engine.blade.client = () => ({ auth: { getMe: async ({ signal }: { signal: AbortSignal }) => { signal.throwIfAborted(); return { is_admin: true }; } } }) as unknown as BladeClient;
    await app.register(cookie);
    registerAuth(app, testConfig({ publicUrl: 'http://localhost:3100', dataDir: '' }), s.engine);
    const response = await app.inject({ url: '/api/auth/me', headers: { cookie: `pa_session=${s.store.login('admin')}` } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().user, { id: 'admin', name: 'admin', avatar: null, isAdmin: false });
    await assert.rejects(s.caller('admin').modelSettings.get());
  } finally { await app.close(); s.close(); }
});
