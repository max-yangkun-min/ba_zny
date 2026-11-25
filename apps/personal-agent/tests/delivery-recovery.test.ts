import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BladeClient, type AgentSession, type DeliveryReceipt, type SessionState } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type CommandRow, type ConversationRow } from '../server/store.js';
import type { LedgerEntry } from '../server/ledger.js';
const DELIVERY_CONFIRMATION_MS = 120_000; // Test elapsed time must not terminate accepted input.
import type { PendingEvent } from '../server/event-subscriptions.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';
import type { SendOptions } from '@blade-hq/agent-client';
type PreparedSend={sessionId:string;requestId:string;content:string;options:SendOptions};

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
  let supportsInputScope = false;
  let inputScopeReads = 0;
  let requestReads = 0;
  let inactiveBranch = false;
  let accept = true;
  let ackLost = false;
  let unknown = false;
  let pending = false;
  let drop = false;
  let resultStatus: 'completed' | 'failed' | null = 'completed';
  const rejected = new Map<string, string>();
  const state = { status: 'completed', connection: 'connected', isStreaming: false, messages: [], askAnswers: {}, queue: { items: [], paused: false } } as unknown as SessionState;
  const client = new BladeClient({ baseUrl: config.baUrl, token: 'fixture', tokenStorage: 'memory', fetchImpl: async (url, init) => {
    assert.ok(init?.signal, 'PA durable reads must have an abort deadline');
    if (String(url).includes('/history?request_id=')) {
      requestReads += 1;
      if (historyError) return Response.json({ detail: '历史不可用' }, { status: 503 });
      const requestId = new URL(String(url)).searchParams.get('request_id')!;
      const rejectedRun = rejected.get(requestId);
      if (rejectedRun) return Response.json({ requestId, status: 'consumed', executionId: rejectedRun, pre_llm_rejected: true });
      const matches = history.filter(entry => entry.kind === 'message' && entry.message?.role === 'user' && entry.client_request_id === requestId);
      const executionId = matches[0]?.input_run_id;
      return Response.json({ requestId, status: matches.length ? executionId ? 'consumed' : 'unknown' : 'not_found', ...(executionId ? { executionId } : matches.length ? { reason: 'request_identity_incomplete_or_conflicting' } : {}) });
    }
    if (String(url).endsWith('/history')) return Response.json({ nodes: [...history.filter(entry => entry.message?.role === 'user').map(entry => ({ id: entry.id, kind: 'message', role: 'user' })), ...(inactiveBranch ? [{ id: 'abandoned-user', kind: 'message', role: 'user' }] : [])] });
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname.endsWith('/messages')) {
      const inputs = parsedUrl.searchParams.get('scope') === 'inputs';
      if (inputs) inputScopeReads++;
      if (historyError) return Response.json({ detail: '历史不可用' }, { status: 503 });
      const inputRunId = parsedUrl.searchParams.get('input_run_id');
      return Response.json(inputRunId ? history.filter(entry => entry.input_run_id === inputRunId || entry.run_id === inputRunId) :
        inputs && supportsInputScope ? history.filter(entry => entry.kind === 'message' && entry.message?.role === 'user') : history);
    }
    const executionId = decodeURIComponent(String(url).split('/').at(-1)!);
    if ([...rejected.values()].includes(executionId)) {
      return Response.json({ kind: 'run_end', run_id: executionId, status: 'failed', error: '无法读取本轮指令', pre_llm_rejected: true });
    }
    return Response.json(resultStatus ? { kind: 'run_end', run_id: executionId, status: resultStatus, ...(structuredResult ? { output: '后续输入最终输出', structured_result: structuredResult } : {}), ...(resultStatus === 'failed' ? { error: 'runner明确失败' } : {}) } : null);
  } });
  const session = {
    dispose: () => {},
    getState: () => state,
    getDelivery: async (requestId: string) => unknown ? { requestId, status: 'unknown' } : receipts.get(requestId) ?? { requestId, status: 'not_found' },
    send: async (content: string, options: SendOptions) => {
      const { signal: _, requestId, ...intent } = options;
      const request: PreparedSend = { sessionId: 'main-ba', requestId: requestId!, content, options: intent };
      sent.push(request);
      if (!accept) return { requestId: request.requestId, status: 'rejected', message: '输入明确被拒绝' };
      if (drop) return { requestId: request.requestId, status: 'unknown' };
      const receipt: DeliveryReceipt = { requestId: request.requestId, status: 'accepted', queueStatus: pending ? 'pending' : 'consumed', executionId: pending ? null : `run-${request.requestId}`, itemId: `item-${request.requestId}` };
      receipts.set(request.requestId, receipt);
      if (pending) state.queue.items.push({ id: receipt.itemId!, status: 'pending', version: 1, content: request.content, position: 0, created_at: '', updated_at: '' });
      else if (!history.some(entry => entry.client_request_id === request.requestId)) history.push({ id: `msg-${request.requestId}`, kind: 'message', client_request_id: request.requestId, input_run_id: receipt.executionId!, message: { role: 'user' } });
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
    get store() { return store; }, get engine() { return engine; }, main, state, history, receipts, sent, cancelled, session, rejected, get requestReads() { return requestReads; },
    scheduleHistory(scopeSupported: boolean) {
      supportsInputScope = scopeSupported;
      engine['historyChecks'].add(main.id);
    },
    get inputScopeReads() { return inputScopeReads; },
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

test('准备失败通过持久证据按原执行结案，重启后下一条输入继续', async t => {
  const s = setup(t);
  s.controls({ pending: true, resultStatus: null });
  const first = s.input('user');
  await s.process();
  const [submitted] = s.sent;
  assert.equal(s.command(first).status, 'sent');
  assert.equal(s.history.length, 0);
  s.state.queue.items = [];
  s.rejected.set(submitted.requestId, 'original-run');
  s.restart();
  await s.process();
  assert.equal(s.command(first).status, 'failed');
  assert.equal(s.command(first).error, '无法读取本轮指令');
  assert.equal(s.store.ledger.run(first)?.execution_id, 'original-run');
  assert.equal(s.store.ledger.run(first)?.status, 'failed');
  assert.equal(s.sent.length, 1);

  s.controls({ pending: false, resultStatus: 'completed' });
  const next = s.input('instruction');
  await s.process();
  assert.equal(s.store.ledger.run(next)?.status, 'completed');
  assert.equal(s.sent.length, 2);
});

for (const failure of ['rejected', 'runner-failed'] as const) test(`首条${failure}独立报错，重启后后续instruction/result继续`, async t => {
  const s = setup(t);
  const first = s.input();
  if (failure === 'rejected') s.controls({ accept: false });
  if (failure === 'runner-failed') s.controls({ resultStatus: 'failed' });
  await s.process();
  assert.equal(s.command(first).status, failure === 'runner-failed' ? 'sent' : 'failed');
  const run = s.store.ledger.run(first)!;
  assert.equal(run.status, 'failed');
  assert.match(failure === 'runner-failed' ? run.output : s.command(first).error!, failure === 'rejected' ? /输入明确被拒绝/ : failure === 'runner-failed' ? /runner明确失败/ : /资料准备失败/);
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
  assert.equal(s.command(first).status, 'pending');
  s.restart(); s.advance(30_000); s.controls({ ackLost: false });
  await s.process(); await s.process();
  assert.equal(s.sent.length, 2, '重启重试仍提交同一request，BA幂等消费');
  assert.deepEqual(JSON.parse(s.command(first).payload).prepared, prepared);
  assert.equal(s.store.ledger.run(first)!.execution_id, `run-${prepared.requestId}`);
  const next = s.input('result');
  await s.process();
  assert.equal(s.store.ledger.run(next)!.status, 'completed');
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
  assert.equal(s.command(first).error, null); assert.ok(s.store.debugEntries('alice', s.main.id).some(entry => JSON.stringify(entry.data).includes('历史不可用')));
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
  assert.equal(s.command(first).error, null, '排队期限不由PA裁定');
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

test('启动补历史按退避重试，新旧 BA 都只认领一次实际用户输入', async t => {
  const s = setup(t);
  s.history.push(
    { kind: 'message', client_request_id: 'web-input', input_run_id: 'web-run', message: { role: 'user', content: '继续' } },
    { kind: 'message', input_run_id: 'web-run', message: { role: 'assistant', content: '中间输出' } },
  );
  const dispatch = async () => {
    s.engine['processConversation'](s.store.conversation(s.main.id)!);
    while (s.engine['inFlight'].size) await Promise.all([...s.engine['inFlight']]);
  };
  s.scheduleHistory(true);
  s.controls({ historyError: true });
  await dispatch();
  await dispatch();
  assert.equal(s.inputScopeReads, 1);
  assert.equal(s.store.debugEntries('alice', s.main.id).some(row => row.kind === 'history_recovery'), true);
  s.controls({ historyError: false, resultStatus: null });
  s.advance(3000);
  await dispatch();
  assert.equal(s.inputScopeReads, 2);
  const adopted = () => s.store.all('SELECT command_id FROM activity_runs WHERE conversation_id=? AND execution_id=?', s.main.id, 'web-run');
  const [run] = adopted();
  assert.ok(run);
  s.scheduleHistory(false);
  await dispatch();
  assert.equal(s.inputScopeReads, 3);
  assert.deepEqual(adopted(), [run]);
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
  assert.equal(s.command(inputs[1]).status, 'sent');
  assert.equal(s.command(inputs[1]).error, null);
  s.restart(); s.controls({ resultStatus: 'completed' });
  const next = s.input('result'); await s.process();
  assert.equal(s.store.ledger.run(next)!.status, 'completed');
  assert.equal(s.store.ledger.run(inputs[0])!.status, 'interrupted');
  assert.equal(s.store.ledger.run(inputs[0])!.output, '');
});

for (const terminal of ['cancelled', 'rejected'] as const) test(`worker ${terminal}跨重启仍调度原轮次终态回执，幂等返回委派者并继续`, async t => {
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
    s.controls({ accept: false });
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

  s.controls({ accept: true, ackLost: false, pending: false }); s.state.queue.paused = false;
  await s.process();
  assert.equal(s.store.ledger.run(receipts[0].id)!.status, 'completed', '委派者实际消费原失败/取消回执');
  const next = s.input('user'); await s.process();
  assert.equal(s.command(next).status, 'sent');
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
  assert.equal(s.command(command).status, evidence === 'not_found' ? 'cancelled' : 'pending');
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


test('发送前临时配置或RPC失败仍保留pending和原命令，重启后继续',async t=>{
 const s=setup(t),id=s.input('user');
 s.engine.modelSettings.sendOptions=async()=>{throw new Error('temporary RPC unavailable');};
 await assert.rejects(s.process(),/temporary RPC/);
 assert.equal(s.command(id).status,'pending');assert.equal(s.sent.length,0);assert.equal(s.store.ledger.run(id)!.status,'pending');
 const payload=JSON.parse(s.command(id).payload);assert.equal(payload.content,'user资料');
 s.restart();await s.process();assert.equal(s.command(id).status,'sent');assert.equal(s.sent[0].requestId,id);assert.equal(s.store.ledger.run(id)!.status,'completed');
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

test('准备阻塞提示只归属未消费的原输入，恢复不覆盖通用发送错误', async t => {
  const s = setup(t);
  const commandId = s.input('user');
  const command = s.command(commandId);
  s.store.ledger.prepare(commandId, commandId);
  s.store.run("UPDATE commands SET status='sent',error='真实发送错误' WHERE id=?", commandId);
  const state = s.state;
  state.preparationError = { requestId: commandId, runId: 'blocked-run', code: 'sandbox_capacity_unavailable', message: '请联系管理员；输入已保留，正在等待恢复。' };
  const observations = (s.engine as unknown as { observations: Map<string, {session: AgentSession}> }).observations;
  observations.set(command.conversation_id, {session:s.session});
  const current = () => s.engine.snapshot('alice').conversations.find(c => c.id === command.conversation_id)!;
  assert.equal(current().preparationError, state.preparationError.message);
  assert.equal(current().deliveryError, '真实发送错误');
  assert.equal(s.store.ledger.run(commandId)!.execution_id, null);
  state.preparationError = {...state.preparationError, requestId:'other-request'};
  assert.equal(current().preparationError, undefined);
  state.preparationError = null;
  assert.equal(current().preparationError, undefined);
  assert.equal(s.command(commandId).error, '真实发送错误');
  observations.delete(command.conversation_id);
});

test('入队拒绝的具体原因随原消息持久展示，刷新后可用新请求继续', async t => {
  const s = setup(t);
  const messageId = crypto.randomUUID();
  const caller = createRouter(s.engine).createCaller({ owner: 'alice', engine: s.engine });
  await caller.send({ requestId: messageId, content: '模型不可用的输入', attachments: [] });
  s.controls({ accept: false });
  await s.process();
  const command = s.store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?", messageId)!;
  const message = () => s.engine.snapshot('alice').messages.find(message => message.id === messageId)!;
  assert.equal(message().delivery, 'failed');
  assert.equal(message().deliveryError, '输入明确被拒绝');
  assert.equal(s.store.ledger.run(command.id)?.execution_id, null);
  s.restart();
  assert.equal(message().deliveryError, '输入明确被拒绝');
  s.controls({ accept: true });
  const next = s.input('user');
  await s.process();
  assert.equal(s.store.ledger.run(next)?.status, 'completed');
  assert.equal(s.sent.filter(request => request.requestId === command.id).length, 1, '拒绝后不能把旧请求伪装成成功或重复发送');
});

for (const mode of ['native', 'quoted'] as const) test(`pre_llm_rejected 回答在结果读失败重试后仍恢复问题并可重新提交：${mode}`, async t => {
  const s = setup(t);
  const questionMsgId = s.store.insertMessage('alice', 'assistant', '请选择方案', []);
  s.store.run('INSERT INTO ask_user_questions(message_id,conversation_id,tool_call_id,definition,status) VALUES(?,?,?,?,?)',
    questionMsgId, s.main.id, 'call-q1', JSON.stringify({ questions: [{ question: '请选择', options: [{ label: '方案A' }] }] }), 'waiting');
  const replyId = crypto.randomUUID();
  const answer = { selections: { 0: ['方案A'] }, custom: {} };
  s.store.insertMessage('alice', 'user', '方案A', [], { messageId: replyId, replyTo: questionMsgId });
  const commandId = s.store.command('alice', s.main.id, mode === 'native' ? 'answer' : 'user', {
    messageId: replyId, content: '方案A', answer,
    ...(mode === 'native' ? { replyTo: questionMsgId, toolCallId: 'call-q1' } : { questionReply: questionMsgId }),
  });
  s.store.run("UPDATE ask_user_questions SET status='submitting',answer=?,reply_message_id=? WHERE message_id=?", JSON.stringify(answer), replyId, questionMsgId);
  s.store.ledger.prepare(commandId, commandId);
  s.store.run("UPDATE commands SET status='sent' WHERE id=?", commandId);
  s.rejected.set(commandId, 'run-prellm-q1');

  const client = s.engine.blade.client('alice');
  const realGetRunResult = client.sessions.getRunResult.bind(client.sessions);
  let failOnce = true;
  client.sessions.getRunResult = (async (...args: Parameters<typeof realGetRunResult>) => {
    if (failOnce) { failOnce = false; throw new Error('temporary run result timeout'); }
    return realGetRunResult(...args);
  }) as typeof client.sessions.getRunResult;

  const settle = () => (s.engine as unknown as { settleLedger(c: ConversationRow): Promise<void> }).settleLedger(s.store.conversation(s.main.id)!);
  await settle();
  assert.equal(s.store.question('alice', questionMsgId)?.status, 'submitting', '结果未确认前绝不能误标为已回答');
  assert.equal(s.store.ledger.run(commandId)?.execution_id, null, '拒绝结果未落盘前不提前固化无标记的 execution_id');

  await settle();
  assert.equal(s.command(commandId).status, 'failed');
  assert.equal(s.store.ledger.run(commandId)?.execution_id, 'run-prellm-q1');
  assert.equal(s.store.ledger.run(commandId)?.status, 'failed');
  assert.equal(s.store.question('alice', questionMsgId)?.status, 'waiting', '原生与引用回答拒绝后都必须恢复问题为 waiting 以便重试');
});

test('派发失败的旧命令不饿死补采，单项读取失败只重试该项', async t => {
  const s = setup(t);
  s.controls({ drop: true, resultStatus: null });
  const pending = s.input('user');
  s.history.push(
    { kind: 'message', client_request_id: 'web-first', input_run_id: 'web-run-first', message: { role: 'user', content: '查资料' } },
    { kind: 'message', client_request_id: 'web-second', input_run_id: 'web-run-second', message: { role: 'user', content: '准备报告' } },
  );
  const readOrigins: string[] = [];
  s.engine.blade.executionOrigins = async (_owner, _sessionId, executionId, signal) => {
    assert.ok(signal);
    assert.equal(s.sent[0].requestId, pending, 'pending dispatch gets the first slot');
    readOrigins.push(executionId);
    if (readOrigins.length === 1) throw new Error('暂时无法读取执行来源');
    return [];
  };
  const dispatch = async () => {
    s.engine['processConversation'](s.store.conversation(s.main.id)!);
    while (s.engine['inFlight'].size) await Promise.all([...s.engine['inFlight']]);
  };
  const adopted = () => s.store.all<{ execution_id: string }>("SELECT execution_id FROM activity_runs WHERE conversation_id=? AND execution_id LIKE 'web-run-%' ORDER BY execution_id", s.main.id).map(row => row.execution_id);
  s.scheduleHistory(true);
  await dispatch();
  assert.equal(s.command(pending).status, 'pending');
  assert.deepEqual(adopted(), ['web-run-second']);
  assert.deepEqual(readOrigins, ['web-run-first', 'web-run-second']);
  s.advance(3000);
  await dispatch();
  assert.deepEqual(adopted(), ['web-run-first', 'web-run-second']);
  assert.deepEqual(readOrigins, ['web-run-first', 'web-run-second', 'web-run-first']);
});

test('重置取消补采，忽略取消而迟到的历史也不能写入新会话', async t => {
  const s = setup(t);
  const client = s.engine.blade.client('alice');
  const read = client.jsonFromInit.bind(client);
  let release!: (entries: LedgerEntry[]) => void;
  const late = new Promise<LedgerEntry[]>(resolve => { release = resolve; });
  let started!: (signal: AbortSignal) => void;
  const reading = new Promise<AbortSignal>(resolve => { started = resolve; });
  client.jsonFromInit = async <T>(path: string, init?: RequestInit): Promise<T> => {
    if (!path.endsWith('?scope=inputs')) return read<T>(path, init);
    started(init!.signal!);
    return (await late) as T;
  };
  s.engine.blade.retire = async () => {};
  s.scheduleHistory(true);
  s.engine['processConversation'](s.store.conversation(s.main.id)!);
  const signal = await reading;
  await s.engine.reset('alice');
  assert.equal(signal.aborted, true);
  assert.notEqual(s.store.main('alice').id, s.main.id);
  release([{ kind: 'message', client_request_id: 'stale', input_run_id: 'old-run', message: { role: 'user', content: '旧输入' } }]);
  await Promise.all([...s.engine['inFlight']]);
  assert.equal(s.store.get("SELECT 1 FROM activity_runs WHERE request_id='stale'"), undefined);
  assert.equal(s.engine['historyChecks'].has(s.main.id), false);
});
