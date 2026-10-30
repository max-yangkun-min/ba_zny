import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, BladeClient, SessionState } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type ConversationRow } from '../server/store.js';
import { testConfig } from './support.js';

const interval = 2 * 60 * 60 * 1000;

function setup(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pa-idle-compaction-'));
  const store = new Store(directory, testConfig({ dataDir: directory }));
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'test-token');
  const main = store.main('alice');
  store.run("UPDATE conversations SET ba_id='ba-main',status='completed' WHERE id=?", main.id);
  let clock = 0;
  let tokens = 64_000;
  let statsRead = 0;
  let compacted = 0;
  let sent = 0;
  context.mock.method(Date, 'now', () => clock);
  const engine = new Engine(store, testConfig({ dataDir: directory }));
  const internal = engine as unknown as {
    nextRecovery: number; inFlight: Set<Promise<unknown>>;
    compactIdleMain(conversation: ConversationRow, session: AgentSession): Promise<void>;
    process(conversation: ConversationRow): Promise<void>;
  };
  internal.nextRecovery = Number.POSITIVE_INFINITY;
  context.mock.method(engine.proactive, 'tick', () => {});
  engine.blade.needsConfigurationSync = () => false;
  engine.blade.ensureConfiguration = async () => true;
  const state = {
    status: 'completed', isStreaming: false, connection: 'connected', activeCompaction: null, compactionPending: false,
    queue: { items: [], paused: false }, messages: [],
  } as unknown as SessionState;
  const session = {
    getState: () => state,
    compact: async () => { compacted++; return { status: 'accepted', run_id: 'compact-run' }; },
    prepareSend: (content: string, options: object) => ({ sessionId: 'ba-main', requestId: 'input', content, options }),
    sendPrepared: async () => { sent++; return { status: 'accepted' }; },
    getDelivery: async () => ({ status: 'unknown' }),
  } as unknown as AgentSession;
  let beforeStatsReturn = () => {};
  engine.blade.connect = async () => session;
  engine.blade.client = () => ({ sessions: { getSessionContextStats: async () => {
    statsRead++; beforeStatsReturn(); return { tokens_used: tokens, context_window: 512_000, compaction_ratio: 0.75 };
  } } }) as unknown as BladeClient;
  engine.modelSettings.sendOptions = async () => ({});
  context.after(async () => { await engine.drain(); engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    store, engine, state, session,
    main: () => store.conversation(main.id)!,
    counts: () => ({ statsRead, compacted, sent }),
    tokens: (value: number) => { tokens = value; },
    beforeStatsReturn: (callback: () => void) => { beforeStatsReturn = callback; },
    check: () => internal.compactIdleMain(store.conversation(main.id)!, session),
    process: () => internal.process(store.conversation(main.id)!),
    tick: async (time: number) => { clock = time; engine.wake(); await Promise.all([...internal.inFlight]); },
  };
}

test('每两小时检查已有 main，仅超过 64000 tokens 才压缩，不创建新会话', async context => {
  const s = setup(context);
  await s.tick(interval - 1);
  assert.deepEqual(s.counts(), { statsRead: 0, compacted: 0, sent: 0 });
  await s.tick(interval);
  assert.deepEqual(s.counts(), { statsRead: 1, compacted: 0, sent: 0 });
  s.tokens(64_001);
  await s.tick(interval * 2);
  await s.tick(interval * 2 + 3000);
  assert.deepEqual(s.counts(), { statsRead: 2, compacted: 1, sent: 0 });
  assert.equal(s.main().ba_id, 'ba-main');
  assert.equal(s.store.all("SELECT * FROM debug WHERE kind='idle_compaction'").length, 1);
});

test('忙碌、等待回答、压缩中、断线和 SDK 队列有输入时跳过', async context => {
  const s = setup(context);
  s.tokens(100_000);
  for (const patch of [
    { status: 'running' }, { status: 'waiting_for_input' }, { isStreaming: true }, { connection: 'disconnected' },
    { activeCompaction: { status: 'streaming' } }, { compactionPending: true },
    ...['pending', 'claimed', 'delivering'].map(status => ({ queue: { items: [{ status }], paused: true } })),
  ]) {
    const original = { ...s.state };
    Object.assign(s.state, patch);
    await s.check();
    Object.assign(s.state, original);
  }
  assert.deepEqual(s.counts(), { statsRead: 0, compacted: 0, sent: 0 });
  s.state.status = 'running';
  await s.tick(interval);
  s.state.status = 'completed';
  await s.tick(interval + 3000);
  assert.equal(s.counts().compacted, 0);
  await s.tick(interval * 2);
  assert.equal(s.counts().compacted, 1, '只需检查时空闲，不要求连续空闲两小时');
});

test('PA 待处理输入、未结算执行，以及读取用量期间到来的输入都阻止开始压缩', async context => {
  const s = setup(context);
  s.tokens(100_000);
  const command = s.store.command('alice', s.main().id, 'instruction', { content: '后台通知' });
  await s.check();
  assert.equal(s.counts().statsRead, 0);
  s.store.run("UPDATE commands SET status='sent' WHERE id=?", command);
  await s.check();
  assert.equal(s.counts().statsRead, 0, '发送确认与执行快照之间也不算空闲');
  s.store.run("UPDATE activity_runs SET status='completed' WHERE command_id=?", command);
  s.beforeStatsReturn(() => { s.store.command('alice', s.main().id, 'user', { content: '新问题' }); });
  await s.check();
  assert.deepEqual(s.counts(), { statsRead: 1, compacted: 0, sent: 0 });
});

test('压缩期间主助手输入直接交给 BA，内部结果仍等压缩结束', async context => {
  const s = setup(context);
  for (const kind of ['user', 'instruction', 'result'] as const) {
    s.state.compactionPending = true;
    const command = s.store.command('alice', s.main().id, kind, { content: '新输入' });
    await s.process();
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', command)?.status, kind === 'result' ? 'pending' : 'sent');
    const before = s.counts().sent;
    s.state.compactionPending = false;
    await s.process();
    assert.equal(s.counts().sent, before + (kind === 'result' ? 1 : 0));
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', command)?.status, 'sent');
    s.store.run("UPDATE activity_runs SET status='completed' WHERE command_id=?", command);
  }
});

test('用量查询失败记录错误，等下一个两小时周期重试', async context => {
  const s = setup(context);
  s.tokens(100_000);
  s.beforeStatsReturn(() => { throw new Error('BA unavailable'); });
  await s.tick(interval);
  await s.tick(interval + 3000);
  assert.deepEqual(s.counts(), { statsRead: 1, compacted: 0, sent: 0 });
  assert.equal(s.store.all("SELECT * FROM debug WHERE kind='connection_error'").length, 1);
  s.beforeStatsReturn(() => {});
  await s.tick(interval * 2);
  assert.deepEqual(s.counts(), { statsRead: 2, compacted: 1, sent: 0 });
});

test('已取消或失败的历史输入留下未结算记录，也不会阻止空闲压缩', async context => {
  const s = setup(context);
  s.tokens(100_000);
  for (const status of ['cancelled', 'failed']) {
    const command = s.store.command('alice', s.main().id, 'user', { content: '未执行的旧输入' });
    s.store.run('UPDATE commands SET status=? WHERE id=?', status, command);
    assert.equal(s.store.ledger.run(command)?.status, 'pending');
  }
  await s.tick(interval);
  assert.deepEqual(s.counts(), { statsRead: 1, compacted: 1, sent: 0 });
});
