import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BladeClient, type AgentSession, type DeliveryReceipt, type PreparedSend, type SessionState } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type CommandRow, type ConversationRow } from '../server/store.js';
import type { LedgerEntry } from '../server/ledger.js';
import { DELIVERY_CONFIRMATION_MS } from '../server/delivery-recovery.js';
import type { PendingEvent } from '../server/event-subscriptions.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

// Real SQLite and SDK HTTP parsing; BA queue/runner responses are controlled
// fixtures. This is not a deployed runner end-to-end acceptance test.
function setup(t: TestContext, structuredResult?: LedgerEntry['structured_result']) {
  const directory = mkdtempSync(join(tmpdir(), 'pa-delivery-recovery-'));
  const config = testConfig({ dataDir: directory });
  let at = 1000;
  t.mock.method(Date, 'now', () => at);
  let store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const main = store.main('alice');
  store.run("UPDATE conversations SET ba_id='main-ba',status='completed' WHERE id=?", main.id);
  const history: LedgerEntry[] = [];
  const receipts = new Map<string, DeliveryReceipt>();
  const sent: PreparedSend[] = [];
  const cancelled: string[] = [];
  let historyError = false;
  let requestReads = 0;
  let inactiveBranch = false;
  let accept = true;
  let ackLost = false;
  let unknown = false;
  let pending = false;
  let drop = false;
  let resultStatus: 'completed' | 'failed' | null = 'completed';
  const state = { status: 'completed', connection: 'connected', isStreaming: false, messages: [], askAnswers: {}, queue: { items: [], paused: false } } as unknown as SessionState;
  const client = new BladeClient({ baseUrl: config.baUrl, token: 'fixture', tokenStorage: 'memory', fetchImpl: async (url, init) => {
    assert.ok(init?.signal, 'PA durable reads must have an abort deadline');
    if (String(url).includes('/history?request_id=')) {
      requestReads += 1;
      if (historyError) return Response.json({ detail: '历史不可用' }, { status: 503 });
      const requestId = new URL(String(url)).searchParams.get('request_id')!;
      const matches = history.filter(entry => entry.kind === 'message' && entry.message?.role === 'user' && entry.client_request_id === requestId);
      const executionId = matches[0]?.input_run_id;
      return Response.json({ requestId, status: matches.length ? executionId ? 'consumed' : 'unknown' : 'not_found', ...(executionId ? { executionId } : matches.length ? { reason: 'request_identity_incomplete_or_conflicting' } : {}) });
    }
    if (String(url).endsWith('/history')) return Response.json({ nodes: [...history.filter(entry => entry.message?.role === 'user').map(entry => ({ id: entry.id, kind: 'message', role: 'user' })), ...(inactiveBranch ? [{ id: 'abandoned-user', kind: 'message', role: 'user' }] : [])] });
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname.endsWith('/messages')) {
      if (historyError) return Response.json({ detail: '历史不可用' }, { status: 503 });
      const inputRunId = parsedUrl.searchParams.get('input_run_id');
      return Response.json(inputRunId ? history.filter(entry => entry.input_run_id === inputRunId || entry.run_id === inputRunId) : history);
    }
    const executionId = decodeURIComponent(String(url).split('/').at(-1)!);
    return Response.json(resultStatus ? { kind: 'run_end', run_id: executionId, status: resultStatus, ...(structuredResult ? { output: '后续输入最终输出', structured_result: structuredResult } : {}), ...(resultStatus === 'failed' ? { error: 'runner明确失败' } : {}) } : null);
  } });
  const session = {
    dispose: () => {},
    getState: () => state,
    prepareSend: (content: string, options: PreparedSend['options']) => ({ sessionId: 'main-ba', requestId: crypto.randomUUID(), content, options }),
    getDelivery: async (requestId: string) => unknown ? { requestId, status: 'unknown' } : receipts.get(requestId) ?? { requestId, status: 'not_found' },
    sendPrepared: async (request: PreparedSend) => {
      sent.push(request);
      if (!accept) return { requestId: request.requestId, status: 'rejected', message: '输入明确被拒绝' };
      if (drop) return { requestId: request.requestId, status: 'unknown' };
      const receipt: DeliveryReceipt = { requestId: request.requestId, status: 'accepted', queueStatus: pending ? 'pending' : 'consumed', executionId: pending ? null : `run-${request.requestId}`, itemId: `item-${request.requestId}` };
      receipts.set(request.requestId, receipt);
      if (pending) state.queue.items.push({ id: receipt.itemId!, status: 'pending', version: 1, content: request.content, position: 0, created_at: '', updated_at: '' });
      else history.push({ id: `msg-${request.requestId}`, kind: 'message', client_request_id: request.requestId, input_run_id: receipt.executionId!, message: { role: 'user' } });
      return ackLost ? { requestId: request.requestId, status: 'unknown' } : receipt;
    },
    refreshQueue: async () => ({ ok: true }),
    cancelQueuedMessage: async (itemId: string, version: number) => {
      const item = state.queue.items.find(item => item.id === itemId);
      if (!item || item.status !== 'pending' || item.version !== version) return { ok: false };
      cancelled.push(itemId);
      state.queue.items = state.queue.items.filter(candidate => candidate !== item);
      for (const receipt of receipts.values()) if (receipt.itemId === itemId) receipt.queueStatus = 'cancelled';
      return { ok: true };
    },
  } as unknown as AgentSession;
  const open = () => {
    const engine = new Engine(store, config); engine.wake = () => {};
    engine.blade.connect = async () => session;
    engine.blade.ensureConfiguration = async () => true;
    engine.modelSettings.sendOptions = async () => ({});
    engine.blade.client = () => client;
    return engine;
  };
  let engine = open();
  t.after(() => { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    get store() { return store; }, get engine() { return engine; }, main, state, history, receipts, sent, cancelled, session, get requestReads() { return requestReads; },
    advance(ms: number) { at += ms; },
    controls(values: { inactiveBranch?: boolean; historyError?: boolean; accept?: boolean; ackLost?: boolean; unknown?: boolean; pending?: boolean; drop?: boolean; resultStatus?: typeof resultStatus }) {
      if (values.inactiveBranch !== undefined) inactiveBranch = values.inactiveBranch;
      if (values.historyError !== undefined) historyError = values.historyError;
      if (values.accept !== undefined) accept = values.accept;
      if (values.ackLost !== undefined) ackLost = values.ackLost;
      if (values.unknown !== undefined) unknown = values.unknown;
      if (values.pending !== undefined) pending = values.pending;
      if (values.drop !== undefined) drop = values.drop;
      if (values.resultStatus !== undefined) resultStatus = values.resultStatus;
    },
    restart() { engine.close(); store.close(); store = new Store(directory, config); engine = open(); },
    input(kind: 'instruction' | 'result' | 'user' = 'instruction') { return store.command('alice', main.id, kind, { content: `${kind}资料` }); },
    command(id: string) { return store.get<CommandRow>('SELECT * FROM commands WHERE id=?', id)!; },
    process() { return (engine as unknown as { process(conversation: ConversationRow): Promise<void> }).process(store.conversation(main.id)!); },
    async dispatchWorker(workerId: string) {
      const runtime = engine as unknown as { process(c: ConversationRow): Promise<void>; dispatch(): void; inFlight: Set<Promise<unknown>>; nextRecovery: number; nextCompactionCheck: number; deliverPushes(): Promise<void> };
      const process = runtime.process.bind(engine);
      const selected: string[] = [];
      runtime.process = async c => { selected.push(c.id); if (c.id === workerId) await process(c); };
      runtime.nextRecovery = Number.POSITIVE_INFINITY; runtime.nextCompactionCheck = Number.POSITIVE_INFINITY;
      runtime.deliverPushes = async () => {};
      engine.feishuBots.tick = async () => {};
      engine.blade.needsConfigurationSync = () => false;
      try { runtime.dispatch(); await Promise.all([...runtime.inFlight]); }
      finally { runtime.process = process; }
      return selected;
    },
  };
}

for (const failure of ['rejected', 'runner-failed', 'prepare-failed'] as const) test(`首条${failure}独立报错，重启后后续instruction/result继续`, async t => {
  const s = setup(t);
  const first = s.input();
  if (failure === 'rejected') s.controls({ accept: false });
  if (failure === 'runner-failed') s.controls({ resultStatus: 'failed' });
  if (failure === 'prepare-failed') {
    const session = await s.engine.blade.connect(s.main.id);
    const prepare = session.prepareSend.bind(session);
    let once = true;
    session.prepareSend = (...args) => { if (once) { once = false; throw new Error('资料准备失败'); } return prepare(...args); };
  }
  await s.process();
  assert.equal(s.command(first).status, 'failed');
  const run = s.store.ledger.run(first)!;
  assert.equal(run.status, 'failed');
  assert.match(s.command(first).error!, failure === 'rejected' ? /输入明确被拒绝/ : failure === 'runner-failed' ? /runner明确失败/ : /资料准备失败/);
  assert.match(s.store.ledger.activity('alice', run.activity_id)!.markdown, /失败|拒绝/);
  assert.equal(s.store.ledger.activity('alice', run.activity_id)!.status, 'failed');
  s.restart(); s.controls({ accept: true, resultStatus: 'completed' });
  for (const kind of ['instruction', 'result'] as const) {
    const next = s.input(kind);
    await s.process();
    assert.equal(s.store.ledger.run(next)!.status, 'completed');
  }
});

test('ACK丢失但BA已消费，跨重启核对原request不重复发送，后续后台继续', async t => {
  const s = setup(t);
  s.controls({ ackLost: true });
  const first = s.input();
  await assert.rejects(s.process(), /未知|确认/);
  const prepared = JSON.parse(s.command(first).payload).prepared;
  assert.equal(s.command(first).status, 'uncertain');
  s.restart(); s.advance(30_000); s.controls({ ackLost: false });
  await s.process(); await s.process();
  assert.equal(s.sent.length, 1);
  assert.deepEqual(JSON.parse(s.command(first).payload).prepared, prepared);
  assert.equal(s.store.ledger.run(first)!.execution_id, `run-${prepared.requestId}`);
  const next = s.input('result');
  await s.process();
  assert.equal(s.store.ledger.run(next)!.status, 'completed');
});

test('unknown确认超时可见且持久，用户优先仍可继续；重新核对仅查原请求', async t => {
  const s = setup(t);
  s.controls({ ackLost: true, unknown: true });
  const first = s.input();
  await assert.rejects(s.process(), /未知|确认/);
  s.restart(); s.advance(DELIVERY_CONFIRMATION_MS + 1);
  await s.process();
  assert.match(s.engine.snapshot('alice').conversations.find(c => c.id === s.main.id)!.deliveryError!, /确认超时/);
  const original = JSON.parse(s.command(first).payload).prepared;
  assert.equal(s.sent.length, 1);
  const user = s.input('user');
  s.controls({ ackLost: false, unknown: false });
  await s.process();
  assert.equal(s.sent.length, 2, '新用户输入优先于旧确认');
  assert.equal(s.command(user).status, 'sent');
  s.controls({ unknown: true });
  const caller = createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine });
  await caller.retryDelivery({ conversationId: s.main.id });
  await s.process();
  assert.equal(s.sent.length, 2, '重新核对不得强制重发');
  assert.deepEqual(JSON.parse(s.command(first).payload).prepared, original);
  await assert.rejects(createRouter(s.engine).createCaller({ owner: 'bob', engine: s.engine }).retryDelivery({ conversationId: s.main.id }), /操作不存在/);
  s.controls({ unknown: false });
  s.advance(30_000);
  await s.process(); await s.process();
  assert.equal(s.sent.length, 2);
  assert.equal(s.store.ledger.run(first)!.status, 'completed');
});

test('可靠历史读取失败不能变成not_found重发或假失败', async t => {
  const s = setup(t);
  const first = s.input();
  await s.process();
  const request = JSON.parse(s.command(first).payload).prepared;
  s.store.run("UPDATE activity_runs SET execution_id=NULL,status='pending' WHERE command_id=?", first);
  s.receipts.delete(request.requestId);
  s.controls({ historyError: true });
  s.advance(DELIVERY_CONFIRMATION_MS + 1); s.restart();
  await s.process();
  assert.equal(s.command(first).status, 'sent');
  assert.match(s.command(first).error!, /历史不可用/);
  assert.equal(s.sent.length, 1);
});

test('BA容量排队不按两分钟自动放弃；用户取消原item/version后恢复后续输入', async t => {
  const s = setup(t);
  s.controls({ pending: true });
  const first = s.input();
  await s.process();
  const request = JSON.parse(s.command(first).payload).prepared;
  s.restart(); s.advance(DELIVERY_CONFIRMATION_MS + 1);
  await s.process();
  assert.deepEqual(s.cancelled, [], '时间和idle不能证明调度死锁');
  assert.match(s.command(first).error!, /超过两分钟/);
  const activity = s.store.ledger.run(first)!.activity_id;
  s.store.run("INSERT INTO event_decisions(owner,event_id,subscription_id,revision,recipient_id,matched,reason,implementation,duration_ms,command_id,created_at) VALUES('alice',42,'default',0,?,1,'matched','fixture',0,?,'2026-11-11T00:00:00Z')", s.main.id, first);
  await createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine }).cancelPendingDelivery({ conversationId: s.main.id, commandId: first });
  assert.deepEqual(s.cancelled, [`item-${request.requestId}`]);
  assert.equal(s.command(first).status, 'cancelled');
  assert.match(s.store.ledger.run(first)!.output, /你已取消/);
  assert.equal(s.store.ledger.run(first)!.activity_id, activity);
  s.restart();
  await s.process();
  assert.equal(s.sent.length, 1, '取消后重启不重建等价后台输入');
  assert.equal(s.store.get<{ command_id: string }>('SELECT command_id FROM event_decisions WHERE event_id=42')!.command_id, first);
  const rescan = [{ id: 42, source: 'source', receivedAtMs: 0, event: {} }] as PendingEvent[];
  assert.deepEqual(await s.engine.events.routes('alice', rescan), [], '原事件重扫仍引用取消的command，不生成等价输入');
  assert.deepEqual(JSON.parse(s.command(first).payload).prepared, request);
  s.controls({ pending: false });
  const next = s.input('result');
  await s.process();
  assert.equal(s.store.ledger.run(next)!.status, 'completed');
});

test('真实投递尝试持久计数，三次且两分钟后仍明确无消费才失败，后续继续', async t => {
  const s = setup(t);
  s.controls({ drop: true });
  const first = s.input();
  await assert.rejects(s.process(), /未知|确认/);
  const request = JSON.parse(s.command(first).payload).prepared;
  for (let attempt = 2; attempt <= 3; attempt++) {
    s.restart(); s.advance(30_000);
    await assert.rejects(s.process(), /未知|确认/);
    assert.equal(JSON.parse(s.command(first).payload).deliveryRecovery.attempts, attempt);
    assert.deepEqual(JSON.parse(s.command(first).payload).prepared, request);
  }
  s.restart(); s.advance(10_000);
  await s.process();
  assert.equal(s.sent.length, 3, '总确认窗口结束前也不得超过三次真实投递');
  s.advance(DELIVERY_CONFIRMATION_MS + 1);
  await s.process();
  assert.equal(s.command(first).status, 'failed');
  assert.equal(s.sent.length, 3);
  s.controls({ drop: false });
  const next = s.input('result');
  await s.process();
  assert.equal(s.store.ledger.run(next)!.status, 'completed');
});

for (const failure of ['claimed', 'version-conflict', 'history-failed', 'unknown', 'consumed'] as const) test(`取消时${failure}不能显示取消成功或丢弃归属`, async t => {
  const s = setup(t);
  s.controls({ pending: true });
  const first = s.input();
  await s.process();
  s.advance(DELIVERY_CONFIRMATION_MS + 1);
  await s.process();
  const prepared = JSON.parse(s.command(first).payload).prepared;
  if (failure === 'claimed') s.state.queue.items[0].status = 'claimed';
  if (failure === 'version-conflict') {
    const session = await s.engine.blade.connect(s.main.id);
    const cancel = session.cancelQueuedMessage.bind(session);
    session.cancelQueuedMessage = async (itemId, version) => { s.state.queue.items[0].version++; return cancel(itemId, version); };
  }
  if (failure === 'history-failed') s.controls({ historyError: true });
  if (failure === 'unknown') s.controls({ unknown: true });
  if (failure === 'consumed') s.history.push({ kind: 'message', client_request_id: prepared.requestId, input_run_id: 'already-run', message: { role: 'user' } });
  await assert.rejects(createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine }).cancelPendingDelivery({ conversationId: s.main.id, commandId: first }));
  assert.equal(s.command(first).status, 'sent');
  assert.deepEqual(JSON.parse(s.command(first).payload).prepared, prepared);
  if (failure === 'history-failed') {
    s.restart(); s.controls({ historyError: false }); s.advance(30_000);
    await s.process();
    assert.equal(s.command(first).status, 'cancelled', '已确认的用户取消意图跨重启恢复，不误报执行失败');
  }
});

for (const waiting of ['running', 'waiting_for_input', 'compaction', 'paused', 'claimed'] as const) test(`${waiting}不因总时长被取消或判失败`, async t => {
  const s = setup(t);
  s.controls({ pending: true });
  const first = s.input();
  await s.process();
  if (waiting === 'running' || waiting === 'waiting_for_input') s.state.status = waiting;
  if (waiting === 'compaction') s.state.compactionPending = true;
  if (waiting === 'paused') s.state.queue.paused = true;
  if (waiting === 'claimed') s.state.queue.items[0].status = 'claimed';
  s.advance(24 * 60 * 60 * 1000);
  await s.process();
  assert.deepEqual(s.cancelled, []);
  assert.equal(s.command(first).status, 'sent');
});

test('历史读取有可取消期限，失败留在原command而不悬挂会话处理', async t => {
  const s = setup(t);
  const stalledClient = new BladeClient({ baseUrl: 'http://ba.test', tokenStorage: 'memory', fetchImpl: (_url, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
  }) });
  s.engine.blade.client = () => stalledClient;
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects((s.engine as unknown as { readDeliveryHistory(owner: string, sessionId: string, timeout: number): Promise<unknown> }).readDeliveryHistory('alice', 'main-ba', 1), /timeout|aborted/i);
  } finally { clearTimeout(keepAlive); }
});

test('错误字符串保留实际原因且脱敏，不展开未知对象', t => {
  const s = setup(t);
  assert.equal(s.engine.safeError('拒绝 Bearer token-value sk-secret-value'), '拒绝 [凭据已隐藏] [凭据已隐藏]');
  assert.equal(s.engine.safeError({ private: 'never display' }), '连接失败');
  assert.equal(s.engine.safeError('a'.repeat(1000)).length, 500);
});

test('取消绑定界面原command，旧请求终结后不能取消下一条输入', async t => {
  const s = setup(t);
  s.controls({ pending: true });
  const first = s.input(); await s.process();
  s.advance(DELIVERY_CONFIRMATION_MS + 1); await s.process();
  const caller = createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine });
  await caller.cancelPendingDelivery({ conversationId: s.main.id, commandId: first });
  const next = s.input('result'); await s.process();
  s.advance(DELIVERY_CONFIRMATION_MS + 1); await s.process();
  await assert.rejects(caller.cancelPendingDelivery({ conversationId: s.main.id, commandId: first }), /没有待核对/);
  assert.equal(s.command(next).status, 'sent');
  assert.equal(s.cancelled.length, 1);
});

test('无关旧身份缺失与非活动分支不阻断原request冻结重试', async t => {
  const s = setup(t);
  s.controls({ drop: true });
  const first = s.input(); await assert.rejects(s.process(), /未知|确认/);
  const original = JSON.parse(s.command(first).payload).prepared;
  s.history.push({ kind: 'message', message: { role: 'user' } });
  s.controls({ inactiveBranch: true, drop: false });
  s.restart(); s.advance(30_000);
  await s.process(); await s.process();
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent[1], original);
  assert.equal(s.store.ledger.run(first)!.status, 'completed');
});

for (const withRun of [true, false]) test(`根历史匹配原request，执行身份${withRun ? '存在不重发' : '缺失保持未知'}`, async t => {
  const s = setup(t); s.controls({ drop: true });
  const first = s.input(); await assert.rejects(s.process(), /未知|确认/);
  const request = JSON.parse(s.command(first).payload).prepared;
  s.history.push({ id: 'abandoned-user', kind: 'message', client_request_id: request.requestId, ...(withRun ? { input_run_id: 'branch-run' } : {}), message: { role: 'user' } });
  s.controls({ inactiveBranch: true }); s.restart(); s.advance(30_000);
  await s.process();
  assert.equal(s.sent.length, 1);
  assert.equal(s.store.ledger.run(first)!.execution_id, withRun ? 'branch-run' : null);
  if (!withRun) assert.match(s.command(first).error!, /执行身份/);
});

test('已接收且暂停的核对成功也不重置真实投递计数', async t => {
  const s = setup(t);
  s.controls({ pending: true }); s.state.queue.paused = true;
  const first = s.input('result'); await s.process();
  assert.equal(JSON.parse(s.command(first).payload).deliveryRecovery.attempts, 1);
  s.restart(); await s.process();
  assert.equal(JSON.parse(s.command(first).payload).deliveryRecovery.attempts, 1);
  assert.equal(s.command(first).error, null);
});

for (const kind of ['user', 'instruction', 'result'] as const) test(`${kind}丢失ACK后重启恢复完整交接，按原语义处理暂停队列`, async t => {
  const s = setup(t);
  s.controls({ pending: true, ackLost: true });
  s.state.queue.paused = true;
  const commandId = s.input(kind);
  await assert.rejects(s.process(), /未知|确认/);
  const prepared = JSON.parse(s.command(commandId).payload).prepared;
  s.restart(); s.advance(30_000); s.controls({ ackLost: false });
  const session = await s.engine.blade.connect(s.main.id);
  let resumed = 0;
  session.resumeQueue = async () => { resumed++; s.state.queue.paused = false; return { ok: true, conflict: false, message: null, snapshot: null }; };
  await s.process();
  assert.equal(resumed, kind === 'result' ? 0 : 1);
  assert.equal(s.state.queue.paused, kind === 'result');
  assert.equal(s.command(commandId).status, 'sent');
  assert.equal(s.sent.length, 1, '恢复accepted交接不重新投递');
  assert.deepEqual(JSON.parse(s.command(commandId).payload).prepared, prepared);
  assert.equal(JSON.parse(s.command(commandId).payload).deliveryRecovery.attempts, 1);
});

test('共享execution失败仅归最终输入，旧steered输入保留interrupted与空结果', async t => {
  const s = setup(t);
  s.controls({ resultStatus: 'failed' });
  const inputs = [s.input('user'), s.input('user')];
  for (const [index, commandId] of inputs.entries()) {
    const requestId = `shared-${index}`;
    const payload = JSON.parse(s.command(commandId).payload);
    payload.prepared = { sessionId: 'main-ba', requestId, content: payload.content, options: { mode: 'executing' } };
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify(payload), commandId);
    s.store.ledger.prepare(commandId, requestId);
    s.store.ledger.consume(commandId, 'shared-run');
    s.history.push({ id: `input-${index}`, kind: 'message', client_request_id: requestId, input_run_id: 'shared-run', ...(index ? { run_id: 'shared-run' } : {}), message: { role: 'user' } });
  }
  assert.equal(s.store.ledger.run(inputs[0])!.status, 'steered');
  s.restart(); await s.process();
  const previous = s.store.ledger.run(inputs[0])!;
  const latest = s.store.ledger.run(inputs[1])!;
  assert.equal(previous.status, 'interrupted');
  assert.equal(previous.output, '');
  assert.deepEqual(JSON.parse(previous.result), {});
  assert.equal(s.command(inputs[0]).status, 'sent');
  assert.equal(s.command(inputs[0]).error, null);
  assert.equal(s.store.ledger.activity('alice', previous.activity_id)!.status, 'stopped');
  assert.equal(latest.status, 'failed');
  assert.match(latest.output, /runner明确失败/);
  assert.equal(s.command(inputs[1]).status, 'failed');
  assert.match(s.command(inputs[1]).error!, /runner明确失败/);
  s.restart(); s.controls({ resultStatus: 'completed' });
  const next = s.input('result'); await s.process();
  assert.equal(s.store.ledger.run(next)!.status, 'completed');
  assert.equal(s.store.ledger.run(inputs[0])!.status, 'interrupted');
  assert.equal(s.store.ledger.run(inputs[0])!.output, '');
});

for (const terminal of ['cancelled', 'rejected', 'prepare-failed'] as const) test(`worker ${terminal}跨重启仍调度原轮次终态回执，幂等返回委派者并继续`, async t => {
  const s = setup(t);
  const task = s.engine.delegation.delegate('alice', { title: '报告', instruction: '做报告', requesterConversationId: s.main.id });
  const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
  s.store.run("UPDATE conversations SET ba_id='main-ba',status='completed' WHERE id=?", worker.id);
  const commandId = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=?', worker.id)!.id;
  const processWorker = () => (s.engine as unknown as { process(c: ConversationRow): Promise<void> }).process(s.store.conversation(worker.id)!);
  if (terminal === 'cancelled') {
    s.controls({ pending: true, ackLost: true }); s.state.queue.paused = true;
    await assert.rejects(processWorker(), /未知|确认/);
    await createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine }).cancelPendingDelivery({ conversationId: worker.id, commandId });
  } else {
    // Reproduce a restart between durable local failure and the existing
    // reconciliation transaction; recovery must not depend on command=sent.
    const runtime = s.engine as unknown as { reconcile(c: ConversationRow, session: AgentSession, release?: boolean): Promise<void> };
    const reconcile = runtime.reconcile.bind(s.engine);
    runtime.reconcile = async (c, session, release = true) => { if (release) throw new Error('restart before result receipt'); await reconcile(c, session, release); };
    if (terminal === 'rejected') s.controls({ accept: false });
    else (await s.engine.blade.connect(worker.id)).prepareSend = () => { throw new Error('资料准备失败'); };
    await assert.rejects(processWorker(), /restart before result receipt/);
  }
  const activityId = s.store.ledger.run(commandId)!.activity_id;
  assert.equal(s.store.ledger.run(commandId)!.reported, 0);
  assert.equal(s.store.task('alice', task.id)!.status, 'queued');
  s.restart();
  const selected = await s.dispatchWorker(worker.id);
  assert.ok(selected.includes(worker.id), '终态未回执的worker仍必须被实际dispatch选中');
  assert.equal(s.store.ledger.run(commandId)!.reported, 1);
  assert.equal(s.store.task('alice', task.id)!.status, terminal === 'cancelled' ? 'stopped' : 'failed');
  const receipts = s.store.all<CommandRow>("SELECT * FROM commands WHERE kind='result'");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].conversation_id, s.main.id);
  const payload = JSON.parse(receipts[0].payload);
  assert.equal(payload.activityId, activityId);
  const context = payload.contextAttachments[0];
  assert.equal(context.data.commandId, commandId);
  assert.equal(context.data.taskId, task.id);
  assert.equal(context.data.generation, 1);
  assert.equal(context.data.currentGeneration, 1);
  assert.equal(context.data.superseded, false);
  assert.match(context.content, terminal === 'cancelled' ? /你已取消/ : terminal === 'rejected' ? /输入明确被拒绝/ : /资料准备失败/);
  s.restart();
  assert.equal((await s.dispatchWorker(worker.id)).includes(worker.id), false, '已持久回执后才停止调度');
  assert.equal(s.store.all("SELECT id FROM commands WHERE kind='result'").length, 1);
  const session = await s.engine.blade.connect(s.main.id);
  session.prepareSend = (content, options) => ({ sessionId: 'main-ba', requestId: crypto.randomUUID(), content, options: options ?? {} });
  s.controls({ accept: true, ackLost: false, pending: false }); s.state.queue.paused = false;
  await s.process();
  assert.equal(s.store.ledger.run(receipts[0].id)!.status, 'completed', '委派者实际消费原失败/取消回执');
  const next = s.input('user'); await s.process();
  assert.equal(s.command(next).status, 'sent');
});

test('续办新request独立计算恢复预算与取消意图，旧request重开保留自身元数据', async t => {
  const s = setup(t);
  const inputs = [s.input('instruction'), s.input('user')];
  for (const [index, commandId] of inputs.entries()) {
    const requestId = `resume-origin-${index}`;
    const payload = JSON.parse(s.command(commandId).payload);
    payload.prepared = { sessionId: 'main-ba', requestId, content: payload.content, options: { mode: 'executing' } };
    payload.deliveryRecovery = { since: 1000, attempts: 3, failures: 0, nextCheckAt: 0 };
    payload.deliveryCancelRequested = { at: 1000, reason: 'user' };
    payload.source = { id: 'original-source' };
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify(payload), commandId);
    s.store.ledger.prepare(commandId, requestId); s.store.ledger.consume(commandId, 'resume-shared-run');
    s.history.push({ id: `resume-user-${index}`, kind: 'message', client_request_id: requestId, input_run_id: 'resume-shared-run', ...(index ? { run_id: 'resume-shared-run' } : {}), message: { role: 'user' } });
  }
  s.restart(); s.advance(DELIVERY_CONFIRMATION_MS + 1); s.controls({ drop: true });
  await assert.rejects(s.process(), /未知|确认/);
  const resumed = s.store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.resumedFrom')=?", inputs[0])!;
  assert.ok(resumed);
  const payload = JSON.parse(resumed.payload);
  assert.equal(payload.deliveryRecovery.attempts, 1, '新request首次真实投递只计一次');
  assert.equal(payload.deliveryRecovery.since, Date.now());
  assert.equal(payload.deliveryCancelRequested, undefined);
  assert.deepEqual(payload.source, { id: 'original-source' });
  assert.equal(payload.content, 'instruction资料');
  const prepared = payload.prepared;
  assert.notEqual(prepared.requestId, 'resume-origin-0');
  s.restart(); s.advance(30_000);
  await assert.rejects(s.process(), /未知|确认/);
  assert.equal(s.command(resumed.id).status, 'uncertain');
  assert.equal(JSON.parse(s.command(resumed.id).payload).deliveryRecovery.attempts, 2);
  assert.deepEqual(JSON.parse(s.command(resumed.id).payload).prepared, prepared);
  assert.equal(s.sent.length, 2);
  const original = JSON.parse(s.command(inputs[0]).payload);
  assert.equal(original.deliveryRecovery.attempts, 3);
  assert.deepEqual(original.deliveryCancelRequested, { at: 1000, reason: 'user' });
});

test('投递unknown多层defer的实际退避持久保留且到期前不再发送', async t => {
  const s = setup(t);
  s.controls({ drop: true });
  const first = s.input();
  for (const [index, delay] of [6000, 24000, 30000].entries()) {
    await assert.rejects(s.process(), /未知|确认/);
    const recovery = JSON.parse(s.command(first).payload).deliveryRecovery;
    assert.equal(recovery.attempts, index + 1);
    assert.equal(recovery.nextCheckAt - Date.now(), delay);
    s.restart(); s.advance(delay - 1);
    await s.process();
    assert.equal(s.sent.length, index + 1, '持久截止时间之前不提前投递');
    s.advance(1);
  }
  await s.process();
  assert.equal(s.sent.length, 3, '三次预算用尽后只有只读核对');
  assert.equal(JSON.parse(s.command(first).payload).deliveryRecovery.nextCheckAt - Date.now(), 30000);
});

test('旧轮次worker取消回执保留generation，不停止已追加的新轮次', async t => {
  const s = setup(t);
  const task = s.engine.delegation.delegate('alice', { title: '报告', instruction: '第一轮', requesterConversationId: s.main.id });
  const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
  s.store.run("UPDATE conversations SET ba_id='main-ba',status='completed' WHERE id=?", worker.id);
  const first = s.store.get<CommandRow>('SELECT * FROM commands WHERE conversation_id=?', worker.id)!;
  s.controls({ pending: true, ackLost: true }); s.state.queue.paused = true;
  await assert.rejects((s.engine as unknown as { process(c: ConversationRow): Promise<void> }).process(s.store.conversation(worker.id)!), /未知|确认/);
  s.engine.delegation.append('alice', task.id, '第二轮');
  await createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine }).cancelPendingDelivery({ conversationId: worker.id, commandId: first.id });
  s.restart();
  // Hold configuration preparation so recovery only reconciles the old terminal;
  // the queued next generation remains owned by its own command.
  s.engine.blade.ensureConfiguration = async () => false;
  await s.dispatchWorker(worker.id);
  assert.equal(s.store.task('alice', task.id)!.status, 'queued');
  const receipts = s.store.all<CommandRow>("SELECT * FROM commands WHERE kind='result'");
  assert.equal(receipts.length, 1);
  const context = JSON.parse(receipts[0].payload).contextAttachments[0];
  assert.equal(context.data.commandId, first.id);
  assert.equal(context.data.generation, 1);
  assert.equal(context.data.currentGeneration, 2);
  assert.equal(context.data.superseded, true);
  assert.equal(context.data.taskStatus, 'queued');
  assert.equal(s.store.ledger.run(first.id)!.reported, 1);
  s.restart(); s.engine.blade.ensureConfiguration = async () => false;
  await s.dispatchWorker(worker.id);
  assert.equal(s.store.all("SELECT id FROM commands WHERE kind='result'").length, 1);
});

for (const evidence of ['consumed', 'unknown', 'not_found', 'failed'] as const) test(`worker停止遇到丢失receipt仍按原request核对：${evidence}`, async t => {
  const s = setup(t); s.controls({ drop: true });
  const command = s.input(); await assert.rejects(s.process(), /未知|确认/);
  const request = JSON.parse(s.command(command).payload).prepared;
  if (evidence === 'consumed' || evidence === 'unknown') s.history.push({ id: 'old-branch-user', kind: 'message', client_request_id: request.requestId, ...(evidence === 'consumed' ? { input_run_id: 'old-branch-run' } : {}), message: { role: 'user' } });
  s.controls({ historyError: evidence === 'failed' });
  const session = await s.engine.blade.connect(s.main.id);
  const capture = () => (s.engine as unknown as { captureStoppedRuns(c: ConversationRow, session: AgentSession): Promise<boolean> }).captureStoppedRuns(s.store.conversation(s.main.id)!, session);
  if (evidence === 'failed') await assert.rejects(capture(), /历史不可用/);
  else assert.equal(await capture(), evidence !== 'unknown');
  assert.equal(s.command(command).status, evidence === 'not_found' ? 'cancelled' : 'uncertain');
  assert.equal(s.store.ledger.run(command)!.execution_id, evidence === 'consumed' ? 'old-branch-run' : null);
  assert.equal(s.sent.length, 1);
});

for (const receipts of [
  ['missing', 'missing'], ['accepted', 'accepted'], ['missing', 'accepted'], ['accepted', 'missing'], ['accepted-empty', 'accepted-empty'],
] as const) test(`停止恢复先绑定共享执行的全部请求，旧generation不取得新结果：${receipts.join('/')}`, async t => {
  const s = setup(t, { result: '后续输入最终结果', err_msg: '' });
  const task = s.engine.delegation.delegate('alice', { title: '报告', instruction: '第一轮', requesterConversationId: s.main.id });
  const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
  s.store.run("UPDATE conversations SET ba_id='main-ba',status='completed' WHERE id=?", worker.id);
  s.engine.delegation.append('alice', task.id, '第二轮');
  const commands = s.store.all<CommandRow>('SELECT * FROM commands WHERE conversation_id=? ORDER BY rowid', worker.id);
  assert.equal(commands.length, 2);
  for (const [index, command] of commands.entries()) {
    const requestId = `stopped-shared-${index}`;
    const payload = JSON.parse(command.payload);
    payload.prepared = { sessionId: 'main-ba', requestId, content: payload.content, options: {} };
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify(payload), command.id);
    s.store.ledger.prepare(command.id, requestId);
    s.history.push({ id: `shared-user-${index}`, kind: 'message', client_request_id: requestId, input_run_id: 'shared-run', ...(index ? { run_id: 'shared-run' } : {}), message: { role: 'user' } });
    if (receipts[index] !== 'missing') s.receipts.set(requestId, { requestId, status: 'accepted', queueStatus: 'consumed', executionId: receipts[index] === 'accepted' ? 'shared-run' : null });
  }
  s.store.setTask('alice', task.id, 'stopping');
  const session = await s.engine.blade.connect(worker.id);
  const capture = () => (s.engine as unknown as { captureStoppedRuns(c: ConversationRow, session: AgentSession): Promise<boolean> }).captureStoppedRuns(s.store.conversation(worker.id)!, session);
  if (receipts[0] === 'accepted-empty') {
    s.controls({ resultStatus: null });
    assert.equal(await capture(), false);
    assert.deepEqual(commands.map(command => s.store.ledger.run(command.id)!.status), ['steered', 'running']);
    s.restart(); s.controls({ resultStatus: 'completed', unknown: true });
  }
  assert.equal(await capture(), true);
  const [previous, latest] = commands.map(command => s.store.ledger.run(command.id)!);
  assert.deepEqual([previous.status, latest.status], ['interrupted', 'completed']);
  assert.equal(previous.output, '');
  assert.deepEqual(JSON.parse(previous.result), {});
  assert.equal(latest.output, '后续输入最终结果');
  assert.deepEqual([previous.execution_id, latest.execution_id], ['shared-run', 'shared-run']);
  assert.equal(s.sent.length, 0);
  await (s.engine as unknown as { reconcile(c: ConversationRow, session: AgentSession, release: boolean): Promise<void> }).reconcile(s.store.conversation(worker.id)!, session, false);
  const results = s.store.all<CommandRow>("SELECT * FROM commands WHERE kind='result' ORDER BY rowid");
  assert.equal(results.length, 2);
  const contexts = results.map(command => JSON.parse(command.payload).contextAttachments[0]);
  assert.deepEqual(contexts.map(context => [context.data.commandId, context.data.generation, context.data.currentGeneration, context.data.superseded, context.data.status]), [
    [commands[0].id, 1, 2, true, 'stopped'], [commands[1].id, 2, 2, false, 'succeeded'],
  ]);
  assert.equal(contexts[0].data.taskStatus, 'stopping', '旧generation回执不能终结当前generation');
  assert.equal(s.store.task('alice', task.id)!.status, 'succeeded');
  assert.deepEqual(commands.map(command => s.store.ledger.run(command.id)!.reported), [1, 1]);
});

test('busy 处理期间新唤醒在释放后补跑，不等待三秒轮询', async t => {
  const s = setup(t); s.input();
  const runtime = s.engine as unknown as { dispatch(): void; process(c: ConversationRow): Promise<void>; inFlight: Set<Promise<unknown>>; nextRecovery: number; deliverPushes(): Promise<void> };
  let release!: () => void; let calls = 0;
  runtime.nextRecovery = Infinity; runtime.deliverPushes = async () => {};
  s.engine.feishuBots.tick = async () => {};
  runtime.process = async () => { calls++; if (calls === 1) await new Promise<void>(resolve => { release = resolve; }); };
  s.engine.wake = () => runtime.dispatch();
  runtime.dispatch(); runtime.dispatch();
  assert.equal(calls, 1);
  release(); await Promise.all([...runtime.inFlight]);
  assert.equal(calls, 2);
  await s.engine.drain();
});

test('忙碌补跑只处理该会话，不向其它忙碌会话制造新唤醒', async t => {
  const s = setup(t); s.input();
  const other = s.store.createConversation('alice', '另一个助理', null, 'assistant');
  s.store.run("UPDATE conversations SET ba_id='other-ba',status='running' WHERE id=?", other.id);
  const runtime = s.engine as unknown as { dispatch(): void; process(c: ConversationRow): Promise<void>; inFlight: Set<Promise<unknown>>; nextRecovery: number; deliverPushes(): Promise<void> };
  runtime.nextRecovery = Infinity; runtime.deliverPushes = async () => {};
  s.engine.feishuBots.tick = async () => {};
  const calls = new Map<string, number>(); const release = new Map<string, () => void>();
  runtime.process = async c => {
    const count = (calls.get(c.id) ?? 0) + 1; calls.set(c.id, count);
    if (count === 1) await new Promise<void>(resolve => release.set(c.id, resolve));
  };
  s.engine.wake = () => runtime.dispatch();
  runtime.dispatch(); runtime.dispatch();
  release.get(s.main.id)!(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.get(s.main.id), 2); assert.equal(calls.get(other.id), 1);
  release.get(other.id)!(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.get(s.main.id), 2); assert.equal(calls.get(other.id), 2);
  await s.engine.drain();
});


for (const missing of ['not_found', 'unknown', 'disconnected'] as const) test(`已有连接的pending回执不触发全历史扫描；${missing}仍从原请求恢复`, async t => {
  const s = setup(t);
  s.engine.blade.peek = () => s.session;
  s.controls({ pending: true });
  const id = s.input('user');
  await s.process();
  await s.process();
  assert.equal(s.requestReads, 0);
  assert.equal(s.store.ledger.run(id)?.status, 'pending');
  assert.equal(s.sent.length, 1);
  const prepared = JSON.parse(s.command(id).payload).prepared;
  s.history.push({ id: 'exact-user', kind: 'message', client_request_id: prepared.requestId, input_run_id: 'original-run', message: { role: 'user' } });
  s.receipts.delete(prepared.requestId);
  if (missing === 'unknown') s.controls({ unknown: true });
  if (missing === 'disconnected') s.state.connection = 'disconnected';
  s.advance(5000);
  await s.process();
  assert.ok(s.requestReads > 0);
  assert.equal(s.sent.length, 1);
  assert.equal(s.store.ledger.run(id)?.execution_id, 'original-run');
  assert.equal(s.store.ledger.run(id)?.status, 'completed');
});


test('已有连接发现缺失回执后保持uncertain阶段，再按原冻结请求重试', async t => {
  const s = setup(t);
  s.engine.blade.peek = () => s.session;
  s.controls({ pending: true });
  const id = s.input('user');
  await s.process();
  const prepared = JSON.parse(s.command(id).payload).prepared;
  s.receipts.delete(prepared.requestId);
  s.advance(5000);
  await s.process();
  assert.equal(s.command(id).status, 'uncertain');
  assert.equal(s.sent.length, 1);
  await s.process();
  assert.equal(s.command(id).status, 'sent');
  assert.deepEqual(s.sent[1], prepared);
});
