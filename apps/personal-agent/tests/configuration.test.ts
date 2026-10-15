import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { BladeRuntime } from '../server/blade.js';
import { Engine } from '../server/engine.js';
import { Store, type ConversationRow } from '../server/store.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-configuration-'));
  const store = new Store(directory);
  store.saveModelSettings({ model: 'test-model', reasoningLevel: 'high', thinking: true });
  const config = { port: 3100, publicUrl: 'http://localhost:3100', dataDir: directory };
  store.saveUser({ id: 'alice', name: 'alice', avatar: null }, 'token');
  const runtime = new BladeRuntime(store, config, () => {});
  const main = store.main('alice');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'existing-ba', main.id);
  const conversation = store.conversation(main.id)!;
  let current = { version: null as string | null, revision: 0 };
  let running = false; let failure: 'none' | 'busy' | 'invalid' | 'lost' = 'none';
  const requests: any[] = []; const assets: any[] = []; const deletes: string[] = [];
  const client = {
    sessions: {
      getSessionConfiguration: async () => ({ ...current }),
      getSession: async () => ({ status: running ? 'running' : 'completed' }),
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
    current: () => current, running: (value: boolean) => { running = value; }, failure: (value: typeof failure) => { failure = value; },
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('旧会话完整升级且并发、同版本与重启不重复提交，绑定、消息和任务保留', async () => {
  const s = setup();
  try {
    const message = s.store.insertMessage('alice', 'assistant', '保留消息', []);
    const engine = new Engine(s.store, s.config);
    engine.wake = () => {};
    const task = engine.delegation.delegate('alice', { title: '保留任务', instruction: '执行' });
    const file = s.store.saveFile('alice', 'keep.txt', 'text/plain', Buffer.from('keep'));
    assert.deepEqual(await Promise.all([s.runtime.ensureConfiguration(s.conversation), s.runtime.ensureConfiguration(s.conversation)]), [true, true]);
    assert.equal(s.requests.length, 1);
    const request = s.requests[0];
    assert.equal(request.biz_role_id, 'main');
    assert.deepEqual(request.mcp_sources[0].include_tools, ['send_user_message', 'delegate_task', 'append_task', 'stop_task', 'schedule_create', 'schedule_list', 'schedule_get', 'schedule_update', 'schedule_stop', 'schedule_start', 'schedule_renew', 'schedule_delete', 'schedule_runs']);
    assert.equal(request.memory_enabled, false); assert.equal(request.skip_confirmations, true);
    assert.deepEqual(request.disable_tools, ['fork:Agent', 'workflow:run', 'builtin:AskUserQuestion']);
    assert.ok(s.assets[0].files.some((f: any) => f.path === 'roles/worker/AGENTS.md.j2'));
    assert.equal(await s.runtime.ensureConfiguration(s.conversation), true);
    const restarted = new BladeRuntime(s.store, s.config, () => {}); restarted.client = () => s.client;
    assert.equal(await restarted.ensureConfiguration(s.conversation), true);
    assert.equal(s.requests.length, 1); assert.equal(s.assets.length, 1); assert.equal(s.deletes.length, 1);
    assert.equal(s.store.conversation(s.conversation.id)!.ba_id, 'existing-ba');
    assert.equal(s.store.messages('alice')[0].id, message);
    assert.equal(s.store.task('alice', task.id)!.id, task.id);
    assert.equal(s.store.fileBytes(file.id).toString(), 'keep');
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
    const session = { getState: () => ({ status: 'running', isStreaming: true, queue: { items: [] }, messages: [] }), prepareSend: (content: string, options: object) => ({ sessionId: "worker-ba", requestId: crypto.randomUUID(), content, options }), sendPrepared: async (request: any) => { sent++; return { status: "accepted", requestId: request.requestId }; } };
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
    assert.deepEqual(s.requests.at(-1).mcp_sources[0].include_tools, ['send_user_message', 'schedule_stop']);
    assert.equal(s.store.conversation(worker.id)!.ba_id, 'worker-ba');
    assert.equal(s.store.tasks('alice').length, 1);
  } finally { s.close(); }
});
