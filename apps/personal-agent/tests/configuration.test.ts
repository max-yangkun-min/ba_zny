import { rulesContext } from '../server/connector-questionnaire.js';
import { offlineActionOrigins } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, BladeClient, ToolProviderOptions } from '@blade-hq/agent-client';
import { ASSISTANT_TOOLS, MAIN_TOOLS, WORKER_TOOLS, configurationToolNames, conversationTools, providerTools } from '../server/tools.js';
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
  const catalogEngine = new Engine(store, config);
  const catalog = {
    forOwner: (owner: string) => providerTools(catalogEngine, owner),
    namesForRole: (role: ConversationRow['role']) => configurationToolNames(catalogEngine, role),
  };
  const runtime = new BladeRuntime(store, config, () => {}, catalog);
  const main = store.main('alice');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'existing-ba', main.id);
  const conversation = store.conversation(main.id)!;
  let current = { version: null as string | null, revision: 0 };
  let running = false; let waiting = false; let failure: 'none' | 'busy' | 'invalid' | 'upstream' | 'lost' = 'none';
  let reads = 0;
  const providers: ToolProviderOptions[] = [];
  const requests: any[] = [];
  const client = {
    sessions: {
      getSessionConfiguration: async () => { reads++; return { ...current, configuration: { mcp_sources: [] } }; },
      getSession: async () => ({ status: waiting ? 'waiting_for_input' : running ? 'running' : 'completed' }),
      updateSessionConfiguration: async (_id: string, body: any) => {
        requests.push(body);
        assert.equal(body.expected_revision, current.revision);
        if (failure === 'busy' || failure === 'invalid' || failure === 'upstream') {
          throw Object.assign(new Error('secret bearer_token'), { status: { busy: 409, invalid: 422, upstream: 502 }[failure] });
        }
        current = { version: body.version, revision: current.revision + 1 };
        if (failure === 'lost') throw new Error('response lost');
        return { ...current };
      },
    },
    connectToolProvider: (options: ToolProviderOptions) => {
      providers.push(options);
      return { ready: async () => {}, dispose() {} };
    },
    json: async () => { assert.fail('配置安装不应独立上传或删除临时方案'); },
  } as unknown as BladeClient;
  runtime.client = () => client;
  return { store, runtime, config, conversation, client, requests, catalog, catalogEngine, providers, reads: () => reads,
    current: () => current, running: (value: boolean) => { running = value; }, waiting: (value: boolean) => { waiting = value; }, failure: (value: typeof failure) => { failure = value; },
    close: () => { runtime.dispose(); catalogEngine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('旧会话完整升级且并发、同版本与重启不重复提交，绑定、消息和任务保留', async () => {
  const s = setup();
  try {
    const message = s.store.insertMessage('alice', 'assistant', '保留消息', []);
    const engine = new Engine(s.store, s.config); offlineActionOrigins(engine);
    engine.wake = () => {};
    const task = engine.delegation.delegate('alice', { title: '保留任务', instruction: '执行' });
    const file = await s.store.saveFile('alice', 'keep.txt', 'text/plain', Buffer.from('keep'), s.store.main('alice').id);
    assert.deepEqual(await Promise.all([s.runtime.ensureConfiguration(s.conversation), s.runtime.ensureConfiguration(s.conversation)]), [true, true]);
    assert.equal(s.requests.length, 1);
    const request = s.requests[0];
    assert.equal(request.biz_role_id, 'main');
    assert.deepEqual(request.mcp_sources[0].include_tools, [...MAIN_TOOLS]);
    assert.equal(request.mcp_sources[0].exposure, 'eager');
    assert.equal(request.mcp_sources[0].eager_tools, undefined);
    assert.equal(request.memory_enabled, false); assert.equal(request.skip_confirmations, true);
    assert.deepEqual(request.disable_tools, ['fork:Agent', 'workflow:run', 'platform:schedule']);
    assert.ok(s.requests[0].session_solution_files.some((f: any) => f.path === 'roles/worker/AGENTS.md.j2'));
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    s.store.event('alice', 'rules');
    assert.equal(s.runtime.configurationVersion(s.conversation), request.version);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    const restarted = new BladeRuntime(s.store, s.config, () => {}, s.catalog); restarted.client = () => s.client;
    assert.equal(await restarted.ensureConfiguration(s.conversation), true);
    assert.equal(s.requests.length, 1);
    assert.equal(s.store.conversation(s.conversation.id)!.ba_id, 'existing-ba');
    assert.equal(s.store.messages('alice')[0].id, message);
    assert.equal(s.store.task('alice', task.id)!.id, task.id);
    assert.equal((await s.store.fileBytes(file.id)).toString(), 'keep');
  } finally { s.close(); }
});

test('运行中延后升级，409 准入竞态和 502 发现失败继续重试，422 暂停同版配置', async () => {
  const s = setup();
  try {
    s.running(true);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true); assert.equal(s.requests.length, 0);
    s.running(false); s.waiting(true);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true); assert.equal(s.requests.length, 0);
    s.waiting(false); s.failure('busy');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    s.failure('upstream');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    assert.equal(s.current().version, null); assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), true);
    s.failure('invalid');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), false);
    assert.equal(JSON.stringify(s.store.debugEntries('alice', s.conversation.id)).includes('secret'), false);
    s.failure('none');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    assert.equal(s.requests.length, 3);
    s.runtime.retryConfiguration(s.conversation.id);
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
    assert.equal(s.requests.length, 1); assert.equal(s.current().revision, 1);
  } finally { s.close(); }
});

test('BA 拒绝读取不支持升级的会话配置时停止重试', async () => {
  const s = setup();
  try {
    const get = s.client.sessions.getSessionConfiguration;
    s.client.sessions.getSessionConfiguration = async (...args) => {
      await get(...args);
      throw Object.assign(new Error('回放会话不支持配置升级'), { status: 422 });
    };
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), false);
    assert.equal(s.reads(), 1);
    assert.equal(s.requests.length, 0);
  } finally { s.close(); }
});

test('worker 追加复用会话：空闲升级失败时保留输入，运行中的追加直接 steer', async () => {
  const s = setup();
  try {
    const engine = new Engine(s.store, s.config); offlineActionOrigins(engine); engine.wake = () => {};
    const task = engine.delegation.delegate('alice', { title: 'worker', instruction: '首轮' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'worker-ba', worker.id);
    s.store.run("UPDATE commands SET status='sent' WHERE conversation_id=?", worker.id);
    s.store.setTask('alice', task.id, 'succeeded');
    engine.delegation.append('alice', task.id, '追加');
    let sent = 0;
    let runtimeBusy = false;
    const session = { dispose: () => {}, getState: () => ({ status: runtimeBusy ? 'running' : 'completed', isStreaming: runtimeBusy, queue: { items: [] }, messages: [] }), getDelivery: async () => ({ status: 'unknown' }),
      send: async (content: string, options: any = {}) => { const { signal: _signal, requestId, ...intent } = options; const request = { sessionId: 'main-ba', requestId, content, options: intent };  assert.equal(request.options.headless, true); sent++; return { status: "accepted", requestId: request.requestId };  } };
    engine.blade.connect = (async () => session) as any;
    engine.blade.client = () => s.client;
    const process = () => (engine as any).process(s.store.conversation(worker.id));
    s.failure('busy'); await process();
    assert.equal(sent, 0);
    assert.equal(s.store.get<any>("SELECT status FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1", worker.id).status, 'pending');
    s.failure('none'); s.running(true); await process(); assert.equal(sent, 1);
    s.running(false); runtimeBusy = false; await process(); await process();
    assert.equal(sent, 1);
    assert.equal(s.requests.at(-1).biz_role_id, 'worker');
    assert.deepEqual(s.requests.at(-1).mcp_sources[0].include_tools, [...WORKER_TOOLS]);
    assert.equal(s.store.conversation(worker.id)!.ba_id, 'worker-ba');
    assert.equal(s.store.tasks('alice').length, 1);
    runtimeBusy=true;s.running(true);engine.delegation.append('alice',task.id,'立即纠正运行中的要求');await process();assert.equal(sent,2);
  } finally { s.close(); }
});


test('规则由执行时 Context 提供，方案保持稳定身份且不包含规则正文', async () => {
  const s = setup();
  try {
    const root = () => s.requests.at(-1).session_solution_files.find((file: any) => file.path === 'AGENTS.md.j2').content;
    await s.runtime.ensureConfiguration(s.conversation);
    const initial = s.current().version;
    assert.match((await rulesContext(s.store,'alice',s.client))[0].content, /当前没有规则/);
    assert.match(root(), /执行时 Context/);
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), false);
    await s.runtime.ensureConfiguration(s.conversation);
    assert.equal(s.requests.length, 1);
    s.store.saveUser({ id: 'bob', name: 'bob', avatar: null }, 'token-b');
    s.store.addRule('bob', '其他用户的规则');
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), false);
    const rule = s.store.addRule('alice', '通知我 {{unknown}} {% endraw %}');
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), false);
    s.running(true);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    s.running(false);
    await s.runtime.ensureConfiguration(s.conversation);
    assert.match((await rulesContext(s.store,'alice',s.client))[0].content, /通知我/);
    assert.ok(!root().includes('通知我'));
    assert.ok(!root().includes('其他用户的规则'));
    assert.match((await rulesContext(s.store,'alice',s.client))[0].content, /通知我 \{\{unknown\}\} \{% endraw %\}/);
    s.store.updateRule('alice', rule.id, '更新规则');
    await s.runtime.ensureConfiguration(s.conversation);
    assert.match((await rulesContext(s.store,'alice',s.client))[0].content, /更新规则/);
    s.store.deleteRule('alice', rule.id);
    await s.runtime.ensureConfiguration(s.conversation);
    assert.match((await rulesContext(s.store,'alice',s.client))[0].content, /当前没有规则/);
    assert.match(root(), /执行时 Context/);
    assert.equal(s.current().version, initial);
    assert.equal(s.requests.length, 1);
    const restarted = new BladeRuntime(s.store, s.config, () => {}, s.catalog); restarted.client = () => s.client;
    await restarted.ensureConfiguration(s.conversation);
    assert.equal(s.requests.length, 1, '重启不重复发布已确认的方案版本');
    s.store.run('INSERT INTO tasks(id,owner,title,instruction,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', 'task', 'alice', '任务', '处理', 'queued', 'now', 'now');
    const created = s.store.createConversation('alice', '任务', 'task');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'worker-ba', created.id);
    const worker = s.store.conversation(created.id)!;
    await s.runtime.ensureConfiguration(worker);
    assert.ok(!s.requests.at(-1).session_solution_files.some((file: any) => file.path === 'AGENTS.md.j2'));
  } finally { s.close(); }
});


for (const [kind, diagnostic] of [
  ['solution', 'Solution 技能快照已损坏，secret'],
  ['runtime', '运行技能不可用：目标运行目录为符号链接，secret'],
  ['mcp', 'MCP 来源缺少已配置工具，请核对工具名单后重新提交。secret'],
]) {
test(`已识别的 ${kind} 错误停止方案重试，手动恢复沿用原 prepared request 仅发送一次`, async () => {
  const s = setup();
  const engine = new Engine(s.store, s.config); offlineActionOrigins(engine); engine.wake = () => {};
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
      sessionId: 'main-ba', getState: () => ({ status: 'completed', isStreaming: false, queue: { items: [] }, messages: [] }),
      getDelivery: async () => ({ status: 'unknown' }),
      send: async (content: string, options: any = {}) => { const { signal: _signal, requestId, ...intent } = options; const request = { sessionId: 'main-ba', requestId, content, options: intent };  delivered.push(request.requestId); return { status: 'accepted', requestId: request.requestId };  },
    })) as any;
    const process = () => (engine as any).process(s.conversation);
    await process(); await process(); await process();
    assert.equal(attempts, 1);
    assert.equal(s.reads(), 1, '调度不再查询被拒绝的相同配置');
    assert.equal(s.requests.length, 0);
    assert.match(engine.snapshot('alice').conversations[0].configurationError!, /无法接收新消息/);
    if (kind === 'mcp') assert.match(engine.blade.configurationError(s.conversation.id)!, /助手工具目录与会话配置不一致/);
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

test('MCP 来源按角色使用已注册工具，覆盖没有任务 ID 的旧 worker 和内部会话', async () => {
  const s = setup();
  try {
    await s.runtime.ensureProvider('alice');
    const advertised = new Set(s.providers[0].tools.map(tool => tool.name));
    const expected = { main: MAIN_TOOLS, worker: WORKER_TOOLS, assistant: ASSISTANT_TOOLS, display: [], title: [] };
    for (const [role, names] of Object.entries(expected) as [ConversationRow['role'], readonly string[]][]) {
      const conversation = role === 'main' ? s.conversation : s.store.createConversation('alice', role, null, role);
      s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', `ba-${role}`, conversation.id);
      assert.equal(await s.runtime.ensureConfiguration(s.store.conversation(conversation.id)!), true);
      const sources = s.requests.at(-1).mcp_sources;
      assert.deepEqual(sources.flatMap((source: { include_tools: string[] }) => source.include_tools), [...names], role);
      assert.equal(sources.length, names.length ? 1 : 0, role);
      assert.deepEqual(new Set(conversationTools(s.catalogEngine, conversation).map(tool => tool.name)), new Set(names));
      for (const name of names) assert.ok(advertised.has(name), `${role}: ${name}`);
    }
  } finally { s.close(); }
});

test('422 暂停期间已运行的执行仍可接收输入，目标配置变化后自动恢复', async () => {
  const s = setup();
  try {
    s.failure('invalid');
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false);
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), false);
    s.runtime.peek = () => ({ getState: () => ({ status: 'running' }) }) as AgentSession;
    s.running(true);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    s.running(false);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), false, '过期的实时状态不能放行空闲会话');
    assert.equal(s.reads(), 1);
    assert.equal(s.requests.length, 1);

    s.catalog.namesForRole = () => ['send_user_message'];
    s.failure('none');
    assert.equal(s.runtime.needsConfigurationSync(s.conversation.id), true);
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    assert.equal(s.runtime.configurationError(s.conversation.id), undefined);
    assert.notEqual(s.requests[0].version, s.requests[1].version);
  } finally { s.close(); }
});

test('仅主助手启用原生提问，执行任务和内部会话保持无人值守配置', async () => {
  const s = setup();
  const engine = new Engine(s.store, s.config); offlineActionOrigins(engine);
  engine.wake = () => {};
  try {
    const task = engine.delegation.delegate('alice', { title: '后台执行', instruction: '完成汇报材料' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    const display = s.store.createConversation('alice', '工作整理', null, 'display');
    for (const conversation of [s.conversation, worker, display]) {
      s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', `ba-${conversation.role}`, conversation.id);
      assert.equal(await s.runtime.ensureConfiguration(s.store.conversation(conversation.id)!), true);
      const request = s.requests.at(-1);
      assert.equal(request.disable_tools.includes('platform:schedule'), true, conversation.role);
      assert.equal(request.disable_tools.includes('builtin:AskUserQuestion'), conversation.role !== 'main', conversation.role);
    }
    const workerPrompt = s.requests.at(-1).session_solution_files.find((file: { path: string }) => file.path === 'roles/worker/AGENTS.md.j2').content;
    assert.ok(workerPrompt.includes('不直接向用户提问'));
    assert.ok(workerPrompt.includes('submit_result'));
  } finally { engine.close(); s.close(); }
});
