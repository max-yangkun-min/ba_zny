import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, BladeClient, SessionState } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type ConversationRow } from '../server/store.js';
import { testConfig } from './support.js';

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'pa-performance-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  const engine = new Engine(store, config);
  engine.wake = () => {};
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
  return { store, engine, close: async () => { await engine.drain(); engine.close(); store.close(); await rm(directory, { recursive: true, force: true }); } };
}

function sessionState(): SessionState {
  return { status: 'running', isStreaming: true, connection: 'connected', errorMessage: null, messages: [], queue: { items: [] } } as unknown as SessionState;
}

function fakeSession(state: SessionState) {
  let disposed = 0;
  let listeners = 0;
  const session = { getState: () => state, getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'worker-run' }), dispose: () => { disposed++; },
    subscribe: () => { listeners++; return () => { listeners--; }; },
    on: () => { listeners++; return () => { listeners--; }; },
  } as unknown as AgentSession;
  return { session, disposed: () => disposed, listeners: () => listeners };
}

test('流式持久化只读取变化消息；批量一次通知，历史重载不重复通知，错误单独通知状态', async () => {
  const s = await setup();
  try {
    const conversation = s.store.main('alice');
    const state = sessionState();
    let reads = 0;
    const message = (id: string, content: string) => ({ entry_id: id, role: 'assistant', status: 'completed', get content() { reads++; return content; } }) as SessionState['messages'][number];
    state.messages = Array.from({ length: 100 }, (_, i) => message(String(i), 'unchanged'));
    const { session } = fakeSession(state);
    // biome-ignore lint/complexity/useLiteralKeys: Inspect lifecycle ownership without adding product APIs for tests.
    s.engine['observe'](conversation, session);
    // biome-ignore lint/complexity/useLiteralKeys: Inspect lifecycle ownership without adding product APIs for tests.
    const flush = () => s.engine['observations'].get(conversation.id)!.flush();
    flush(); assert.equal(reads, 100);
    const first = s.store.cursor('alice');
    assert.deepEqual(s.store.all<{ kind: string }>('SELECT kind FROM events WHERE owner=? ORDER BY sequence', 'alice').map(e => e.kind), ['state', 'debug']);
    flush(); assert.equal(reads, 100); assert.equal(s.store.cursor('alice'), first);
    state.messages = [...state.messages.slice(0, -1), message('99', 'changed')];
    flush(); assert.equal(reads, 101);
    assert.deepEqual(s.store.all<{ kind: string }>('SELECT kind FROM events WHERE sequence>? ORDER BY sequence', first).map(e => e.kind), ['debug']);
    assert.equal((s.store.debugEntries('alice', conversation.id).at(-1)!.data as { content: string }).content, 'changed');
    const beforeReload = s.store.cursor('alice');
    // REST history loading can replace references without changing the persisted content.
    state.messages = state.messages.map((_, i) => message(String(i), i === 99 ? 'changed' : 'unchanged'));
    flush(); assert.equal(s.store.cursor('alice'), beforeReload);
    state.errorMessage = 'connection failed'; flush();
    assert.equal(s.store.conversation(conversation.id)!.error, 'connection failed');
    assert.equal(s.store.get<{ kind: string }>('SELECT kind FROM events ORDER BY sequence DESC LIMIT 1')!.kind, 'state');
    assert.equal(s.store.cursor('bob'), 0);
  } finally { await s.close(); }
});

test('终态回执落库后释放 SDK 会话和观察者，追加沿用 BA ID 并恢复订阅', async () => {
  const s = await setup();
  try {
    const opened: string[] = [];
    const fakes: ReturnType<typeof fakeSession>[] = [];
    s.engine.blade.ensureProvider = async () => {};
    s.engine.blade.ensureConfiguration = async () => true;
    s.engine.blade.client = () => ({ hub: { connect: async (id: string, options: { setup: (s: AgentSession) => void }) => {
      opened.push(id);
      const state = sessionState(); state.status = 'completed'; state.isStreaming = false;
      state.lastRun = { runId: 'worker-run', status: 'completed', result: { result: `result-${opened.length}`, err_msg: '' } };
      state.messages = [{ role: 'user', content: 'run', client_request_id: 'work' }, { role: 'assistant', entry_id: 'result', content: `result-${opened.length}`, status: 'completed' }] as SessionState['messages'];
      const fake = fakeSession(state); fakes.push(fake); options.setup(fake.session); return fake.session;
    } } }) as unknown as BladeClient;
    for (let i = 0; i < 12; i++) {
      const task = s.engine.delegation.delegate('alice', { title: 'work', instruction: 'run' });
      const conversation = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
      s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', `ba-${i}`, conversation.id);
      const finish = async () => {
        s.store.run("UPDATE commands SET status='sent',payload=? WHERE conversation_id=?", JSON.stringify({ content: 'run', taskGeneration: s.store.get<{ generation: number }>('SELECT generation FROM tasks WHERE id=?', task.id)!.generation, prepared: { requestId: 'work' } }), conversation.id);
        const session = await s.engine.blade.connect(conversation.id);
        const command = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1', conversation.id)!;
        s.store.ledger.finish(command.id, 'worker-run', [{ kind: 'run_end', run_id: 'worker-run', status: 'completed', structured_result: { result: `result-${opened.length}`, err_msg: '' } }]);
        // biome-ignore lint/complexity/useLiteralKeys: Inspect lifecycle ownership without adding product APIs for tests.
        await s.engine['reconcile'](s.store.conversation(conversation.id)!, session);
        assert.equal(s.store.task('alice', task.id)!.status, 'succeeded');
        // biome-ignore lint/complexity/useLiteralKeys: Inspect lifecycle ownership without adding product APIs for tests.
        assert.equal(s.engine.blade['sessions'].size, 0);
        // biome-ignore lint/complexity/useLiteralKeys: Inspect lifecycle ownership without adding product APIs for tests.
        assert.equal(s.engine['observations'].size, 0);
        assert.equal(fakes.at(-1)!.disposed(), 1); assert.equal(fakes.at(-1)!.listeners(), 0);
        assert.match(JSON.stringify(s.store.debugEntries('alice', conversation.id)), /result-/);
      };
      await finish();
      s.engine.delegation.append('alice', task.id, 'continue'); await finish();
      assert.deepEqual(opened.slice(-2), [`ba-${i}`, `ba-${i}`]);
    }
    assert.equal(s.store.get<{ n: number }>("SELECT count(*) n FROM commands WHERE kind='result'")!.n, 24);
  } finally { await s.close(); }
});

test('异步附件写入期间重置不恢复旧会话附件，其他用户文件仍可读取', async () => {
  const s = await setup();
  try {
    const conversation = s.store.main('alice');
    const bob = await s.store.saveFile('bob', 'keep.txt', 'text/plain', Buffer.from('keep'), s.store.main('bob').id);
    const publishing = s.store.saveFile('alice', 'old.bin', 'application/octet-stream', Buffer.alloc(1024 * 1024), conversation.id);
    const rejected = assert.rejects(publishing, /助手已重置/);
    await s.store.reset('alice'); await rejected;
    assert.equal(s.store.get<{ n: number }>('SELECT count(*) n FROM files WHERE owner=?', 'alice')!.n, 0);
    assert.deepEqual(await readdir(s.store.filesDir), [bob.id]);
    assert.equal((await s.store.fileBytes(bob.id)).toString(), 'keep');
  } finally { await s.close(); }
});

test('调度只领取运行、待输入、待投递与待停止会话，多个条件命中不重复领取', async () => {
  const s = await setup();
  try {
    const expected: string[] = [];
    for (const [conversationStatus, commandStatus, taskStatus] of [
      ['running', 'sent', 'running'], ['waiting_for_input', 'sent', 'waiting'],
      ['completed', 'pending', 'queued'], ['completed', 'uncertain', 'queued'],
      ['completed', 'sent', 'stopping'], ['completed', 'sent', 'succeeded'],
    ]) {
      const task = s.engine.delegation.delegate('alice', { title: 'work', instruction: 'run' });
      const conversation = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
      s.store.run('UPDATE conversations SET ba_id=?,status=? WHERE id=?', 'ba-session', conversationStatus, conversation.id);
      s.store.run('UPDATE commands SET status=? WHERE conversation_id=?', commandStatus, conversation.id);
      s.store.run('UPDATE tasks SET status=? WHERE id=?', taskStatus, task.id);
      if (taskStatus === 'succeeded') s.store.run("UPDATE activity_runs SET status='completed',reported=1 WHERE conversation_id=?", conversation.id);
      else expected.push(conversation.id);
    }
    const selected: string[] = [];
    // biome-ignore lint/complexity/useLiteralKeys: Capture actual dispatch without starting a BA session.
    s.engine['process'] = async conversation => { selected.push(conversation.id); };
    Engine.prototype.wake.call(s.engine);
    // biome-ignore lint/complexity/useLiteralKeys: Wait for dispatch bookkeeping, not a clock delay.
    await Promise.all(s.engine['inFlight']);
    assert.deepEqual(selected.sort(), expected.sort());
  } finally { await s.close(); }
});
