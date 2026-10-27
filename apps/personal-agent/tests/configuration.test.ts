import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { MAIN_TOOLS } from '../server/tools.js';
import { BladeRuntime } from '../server/blade.js';
import { Engine } from '../server/engine.js';
import { Store, type ConversationRow } from '../server/store.js';
import { testConfig, TEST_BA_URL } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-configuration-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveModelSettings({ model: 'test-model', reasoningLevel: 'high', thinking: true });
  const config = testConfig({ dataDir: directory });
  store.saveUser({ id: 'alice', name: 'alice', avatar: null }, 'token');
  const runtime = new BladeRuntime(store, config, () => {});
  const main = store.main('alice');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'existing-ba', main.id);
  const conversation = store.conversation(main.id)!;
  let current = { version: null as string | null, revision: 0 };
  let running = false; let waiting = false; let failure: 'none' | 'busy' | 'invalid' | 'lost' = 'none';
  const requests: any[] = []; const assets: any[] = []; const deletes: string[] = [];
  const client = {
    sessions: {
      getSessionConfiguration: async () => ({ ...current }),
      getSession: async () => ({ status: waiting ? 'waiting_for_input' : running ? 'running' : 'completed' }),
      updateSessionConfiguration: async (_id: string, body: any) => {
        requests.push(body);
        assert.equal(body.expected_revision, current.revision);
        if (failure === 'busy' || failure === 'invalid') throw Object.assign(new Error('secret bearer_token'), { status: failure === 'busy' ? 409 : 422 });
        current = { version: body.version, revision: current.revision + 1 };
        if (failure === 'lost') throw new Error('response lost');
        return { ...current };
      },
    },
    json: async (method: string, path: string, body: any) => {
      if (method === 'POST') { assets.push(body); return { asset_id: `asset-${assets.length}` }; }
      deletes.push(path);
    },
  } as unknown as BladeClient;
  runtime.client = () => client;
  return { store, runtime, config, conversation, client, requests, assets, deletes,
    current: () => current, running: (value: boolean) => { running = value; }, waiting: (value: boolean) => { waiting = value; }, failure: (value: typeof failure) => { failure = value; },
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('旧会话完整升级且并发、同版本与重启不重复提交，绑定、消息和任务保留', async () => {
  const s = setup();
  try {
    const message = s.store.insertMessage('alice', 'assistant', '保留消息', []);
    const engine = new Engine(s.store, s.config);
    engine.wake = () => {};
    const task = engine.delegation.delegate('alice', { title: '保留任务', instruction: '执行' });
    const file = await s.store.saveFile('alice', 'keep.txt', 'text/plain', Buffer.from('keep'), s.store.main('alice').id);
    assert.deepEqual(await Promise.all([s.runtime.ensureConfiguration(s.conversation), s.runtime.ensureConfiguration(s.conversation)]), [true, true]);
    assert.equal(s.requests.length, 1);
    const request = s.requests[0];
    assert.equal(request.biz_role_id, 'main');
    assert.deepEqual(request.mcp_sources[0].include_tools, [...MAIN_TOOLS]);
    assert.equal(request.mcp_sources[0].exposure, 'lazy');
    assert.deepEqual(request.mcp_sources[0].eager_tools, MAIN_TOOLS.filter(name => !name.startsWith('goal_')));
    assert.equal(request.memory_enabled, false); assert.equal(request.skip_confirmations, true);
    assert.deepEqual(request.disable_tools, ['fork:Agent', 'workflow:run']);
    assert.ok(s.assets[0].files.some((f: any) => f.path === 'roles/worker/AGENTS.md.j2'));
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    const restarted = new BladeRuntime(s.store, s.config, () => {}); restarted.client = () => s.client;
    assert.equal(await restarted.ensureConfiguration(s.conversation), true);
    assert.equal(s.requests.length, 1); assert.equal(s.assets.length, 1); assert.equal(s.deletes.length, 1);
    assert.equal(s.store.conversation(s.conversation.id)!.ba_id, 'existing-ba');
    assert.equal(s.store.messages('alice')[0].id, message);
    assert.equal(s.store.task('alice', task.id)!.id, task.id);
    assert.equal((await s.store.fileBytes(file.id)).toString(), 'keep');
  } finally { s.close(); }
});

test('运行中等待，409 准入竞态和校验失败不标记成功，结束后重试且诊断不泄漏凭据', async () => {
  const s = setup();
  try {
    s.running(true);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false); assert.equal(s.assets.length, 0);
    s.running(false); s.failure('busy');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    s.failure('invalid');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    assert.equal(s.current().version, null); assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), true);
    assert.equal(JSON.stringify(s.store.debugEntries('alice', s.conversation.id)).includes('secret'), false);
    s.failure('none');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    assert.equal(s.current().revision, 1);
  } finally { s.close(); }
});

test('BA 提交成功但回执丢失后查询确认，不重复上传、升级或发送业务动作', async () => {
  const s = setup();
  try {
    s.failure('lost');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), true);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    assert.equal(s.requests.length, 1); assert.equal(s.assets.length, 1); assert.equal(s.current().revision, 1);
  } finally { s.close(); }
});

test('worker 追加复用会话；升级失败或忙碌时指令保持 pending，成功后只发送一次', async () => {
  const s = setup();
  try {
    const engine = new Engine(s.store, s.config); engine.wake = () => {};
    const task = engine.delegation.delegate('alice', { title: 'worker', instruction: '首轮' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'worker-ba', worker.id);
    s.store.run("UPDATE commands SET status='sent' WHERE conversation_id=?", worker.id);
    s.store.setTask('alice', task.id, 'succeeded');
    engine.delegation.append('alice', task.id, '追加');
    let sent = 0;
    const session = { getState: () => ({ status: 'running', isStreaming: true, queue: { items: [] }, messages: [] }), prepareSend: (content: string, options: object) => ({ sessionId: "worker-ba", requestId: crypto.randomUUID(), content, options }), sendPrepared: async (request: any) => { assert.equal(request.options.headless, true); sent++; return { status: "accepted", requestId: request.requestId }; } };
    engine.blade.connect = (async () => session) as any;
    engine.blade.client = () => s.client;
    const process = () => (engine as any).process(s.store.conversation(worker.id));
    s.failure('invalid'); await process();
    assert.equal(sent, 0);
    assert.equal(s.store.get<any>("SELECT status FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1", worker.id).status, 'pending');
    s.failure('none'); s.running(true); await process(); assert.equal(sent, 0);
    s.running(false); await process(); await process();
    assert.equal(sent, 1);
    assert.equal(s.requests.at(-1).biz_role_id, 'worker');
    assert.deepEqual(s.requests.at(-1).mcp_sources[0].include_tools, ['send_user_message', 'list_connectors', 'request_connector_connection', 'get_email_identity', 'send_email', 'get_email_delivery', 'schedule_stop']);
    assert.equal(s.store.conversation(worker.id)!.ba_id, 'worker-ba');
    assert.equal(s.store.tasks('alice').length, 1);
  } finally { s.close(); }
});


test('规则通过方案指令稳定身份同步，未变不重复发布，改回空规则也不复用旧版本', async () => {
  const s = setup();
  try {
    const root = () => s.assets.at(-1).files.find((file: any) => file.path === 'AGENTS.md.j2').content;
    await s.runtime.ensureConfiguration(s.conversation);
    const initial = s.current().version;
    assert.match(root(), /当前没有规则/);
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), false);
    await s.runtime.ensureConfiguration(s.conversation);
    assert.equal(s.requests.length, 1);
    s.store.saveUser({ id: 'bob', name: 'bob', avatar: null }, 'token-b');
    s.store.addRule('bob', '其他用户的规则');
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), false);
    const rule = s.store.addRule('alice', '通知我 {{unknown}} {% endraw %}');
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), true);
    s.running(true);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    s.running(false);
    await s.runtime.ensureConfiguration(s.conversation);
    assert.match(root(), /通知我/);
    assert.ok(!root().includes('其他用户的规则'));
    const quoted = /\{\{ (.*) \}\}/.exec(root())![1];
    assert.match(JSON.parse(quoted), /通知我 \{\{unknown\}\} \{% endraw %\}/);
    s.store.updateRule('alice', rule.id, '更新规则');
    await s.runtime.ensureConfiguration(s.conversation);
    assert.match(root(), /更新规则/);
    s.store.deleteRule('alice', rule.id);
    await s.runtime.ensureConfiguration(s.conversation);
    assert.match(root(), /当前没有规则/);
    assert.notEqual(s.current().version, initial);
    assert.equal(new Set(s.requests.map(request => request.version)).size, 4);
    const restarted = new BladeRuntime(s.store, s.config, () => {}); restarted.client = () => s.client;
    await restarted.ensureConfiguration(s.conversation);
    assert.equal(s.requests.length, 4, '重启不重复发布已确认的规则版本');
    s.store.run('INSERT INTO tasks(id,owner,title,instruction,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', 'task', 'alice', '任务', '处理', 'queued', 'now', 'now');
    const created = s.store.createConversation('alice', '任务', 'task');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'worker-ba', created.id);
    const worker = s.store.conversation(created.id)!;
    await s.runtime.ensureConfiguration(worker);
    assert.ok(!s.assets.at(-1).files.some((file: any) => file.path === 'AGENTS.md.j2'));
  } finally { s.close(); }
});


test('等待用户输入时规则更新不阻塞回复，回合结束后同步且不重发用户命令', async () => {
  const s = setup();
  const engine = new Engine(s.store, s.config); engine.wake = () => {};
  try {
    engine.blade.client = () => s.client;
    await engine.blade.ensureConfiguration(s.conversation);
    const before = s.current().version;
    s.store.addRule('alice', '新规则');
    s.waiting(true);
    assert.equal(await engine.blade.ensureConfiguration(s.conversation), true);
    assert.equal(engine.blade.needsConfigurationSync(s.conversation.id), true);
    assert.equal(s.requests.length, 1);
    let sent = 0;
    const session = {
      getState: () => ({ status: 'waiting_for_input', isStreaming: false, queue: { items: [] }, messages: [] }),
      prepareSend: (content: string, options: object) => ({ sessionId: s.conversation.ba_id, requestId: crypto.randomUUID(), content, options }),
      sendPrepared: async (request: any) => { sent++; return { status: 'accepted', requestId: request.requestId }; },
    };
    engine.blade.connect = (async () => session) as any;
    const command = s.store.command('alice', s.conversation.id, 'user', { content: '这是我的回复' });
    await (engine as any).process(s.conversation);
    assert.equal(sent, 1);
    assert.equal(s.store.get<any>('SELECT status FROM commands WHERE id=?', command).status, 'sent');
    assert.equal(s.current().version, before);
    s.waiting(false);
    await (engine as any).process(s.conversation);
    assert.notEqual(s.current().version, before);
    assert.equal(engine.blade.needsConfigurationSync(s.conversation.id), false);
    assert.equal(s.requests.length, 2);
    assert.equal(sent, 1);
  } finally { await engine.drain(); engine.close(); s.close(); }
});


test('等待用户回答时跳过更早的推送和任务回执，回答后再恢复内部投递', async () => {
  const s = setup();
  const engine = new Engine(s.store, s.config); engine.wake = () => {};
  try {
    let waiting = false;
    let checks = 0;
    const sent: string[] = [];
    const session = {
      getState: () => ({ status: waiting ? 'waiting_for_input' : 'running', isStreaming: !waiting, queue: { items: [] }, messages: [] }),
      prepareSend: (content: string, options: object) => ({ sessionId: s.conversation.ba_id, requestId: crypto.randomUUID(), content, options }),
      sendPrepared: async (request: any) => { sent.push(request.content); return { status: 'accepted', requestId: request.requestId }; },
    };
    engine.blade.connect = (async () => session) as any;
    engine.blade.ensureConfiguration = async () => { if (++checks === 2) waiting = true; return true; };
    const push = s.store.command('alice', s.conversation.id, 'instruction', { content: '外部推送' });
    const result = s.store.command('alice', s.conversation.id, 'result', { content: '任务回执' });
    await (engine as any).process(s.conversation);
    assert.deepEqual(sent, []);
    for (const id of [push, result]) assert.equal(s.store.get<any>('SELECT status FROM commands WHERE id=?', id).status, 'pending');
    s.store.command('alice', s.conversation.id, 'user', { content: '用户的回答' });
    await (engine as any).process(s.conversation);
    assert.deepEqual(sent, ['用户的回答']);
    waiting = false;
    await (engine as any).process(s.conversation);
    assert.deepEqual(sent, ['用户的回答', '外部推送', '任务回执']);
    for (const id of [push, result]) assert.equal(s.store.get<any>('SELECT status FROM commands WHERE id=?', id).status, 'sent');
  } finally { await engine.drain(); engine.close(); s.close(); }
});

for (const [kind, diagnostic] of [['solution', 'Solution 技能快照已损坏，secret'], ['runtime', '运行技能不可用：目标运行目录为符号链接，secret']]) {
test(`已识别的 ${kind} 错误停止方案重试，手动恢复沿用原 prepared request 仅发送一次`, async () => {
  const s = setup();
  const engine = new Engine(s.store, s.config); engine.wake = () => {};
  try {
    engine.blade.client = () => s.client;
    const update = s.client.sessions.updateSessionConfiguration;
    let broken = true;
    let attempts = 0;
    s.client.sessions.updateSessionConfiguration = async (...args: Parameters<typeof update>) => {
      attempts++;
      if (broken) throw Object.assign(new Error(diagnostic), { status: 422 });
      return update(...args);
    };
    const prepared = { sessionId: s.conversation.ba_id!, requestId: crypto.randomUUID(), content: '保留指令', options: {} };
    const command = s.store.command('alice', s.conversation.id, 'user', { content: '保留指令', prepared });
    const delivered: string[] = [];
    engine.blade.connect = (async () => ({
      getState: () => ({ status: 'completed', isStreaming: false, queue: { items: [] }, messages: [] }),
      sendPrepared: async (request: typeof prepared) => { delivered.push(request.requestId); return { status: 'accepted', requestId: request.requestId }; },
    })) as any;
    const process = () => (engine as any).process(s.conversation);
    await process(); await process(); await process();
    assert.equal(attempts, 1);
    assert.equal(s.assets.length, 1);
    assert.match(engine.snapshot('alice').conversations[0].configurationError!, /无法接收新消息/);
    assert.ok(!JSON.stringify(engine.snapshot('alice')).includes('secret'));
    assert.deepEqual(delivered, []);
    broken = false;
    engine.blade.retryConfiguration(s.conversation.id);
    await process(); await process();
    assert.deepEqual(delivered, [prepared.requestId]);
    assert.equal(engine.blade.configurationError(s.conversation.id), undefined);
    assert.equal(s.store.get<any>('SELECT status FROM commands WHERE id=?', command).status, 'sent');
  } finally { await engine.drain(); engine.close(); s.close(); }
});
}

test('主动会话使用独立角色与业务工具，通用工具和连接器沿用主助手能力', async () => {
  const s = setup();
  try {
    const conversation = s.store.createConversation('alice', '主动助理', null, 'proactive');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'proactive-ba', conversation.id);
    assert.equal(await s.runtime.ensureConfiguration(s.store.conversation(conversation.id)!), true);
    const request = s.requests.at(-1);
    assert.equal(request.biz_role_id, 'proactive');
    assert.deepEqual(request.disable_tools, ['fork:Agent', 'workflow:run', 'builtin:AskUserQuestion']);
    assert.deepEqual(request.mcp_sources[0].include_tools, ['query_work_records', 'goal_list', 'goal_get', 'goal_timeline', 'goal_actions', 'goal_observe', 'send_to_main']);
    assert.equal(request.mcp_sources[0].exposure, 'lazy');
    assert.deepEqual(request.mcp_sources[0].eager_tools, ['query_work_records', 'send_to_main']);
    assert.ok(s.assets.at(-1).files.some((file: any) => file.path === 'roles/proactive/AGENTS.md.j2'));
  } finally { s.close(); }
});

test('仅主助手启用原生提问，执行任务和内部会话保持无人值守配置', async () => {
  const s = setup();
  const engine = new Engine(s.store, s.config);
  engine.wake = () => {};
  try {
    const task = engine.delegation.delegate('alice', { title: '后台执行', instruction: '完成汇报材料' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    const display = s.store.createConversation('alice', '工作整理', null, 'display');
    const proactive = s.store.createConversation('alice', '主动助理', null, 'proactive');
    for (const conversation of [s.conversation, worker, display, proactive]) {
      s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', `ba-${conversation.role}`, conversation.id);
      assert.equal(await s.runtime.ensureConfiguration(s.store.conversation(conversation.id)!), true);
      const request = s.requests.at(-1);
      assert.equal(request.disable_tools.includes('builtin:AskUserQuestion'), conversation.role !== 'main', conversation.role);
    }
    const workerPrompt = s.assets.at(-1).files.find((file: { path: string }) => file.path === 'roles/worker/AGENTS.md.j2').content;
    assert.ok(workerPrompt.includes('不直接向用户提问'));
    assert.ok(workerPrompt.includes('submit_result'));
  } finally { engine.close(); s.close(); }
});
