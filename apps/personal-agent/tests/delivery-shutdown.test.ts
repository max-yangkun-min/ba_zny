import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentSession } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type CommandRow, type ConversationRow } from '../server/store.js';
import { testConfig, TEST_BA_URL } from './support.js';

type Runtime = ConstructorParameters<typeof AgentSession>[1];
type InternalEngine = { inFlight: Set<Promise<unknown>>; busy: Set<string>; nextRecovery: number;
  deliverPrepared(command: CommandRow, session: AgentSession, request: {sessionId:string;requestId:string;content:string;options:import('@blade-hq/agent-client').SendOptions}): Promise<void>;
  process(conversation: ConversationRow): Promise<void>; dispatch(): void };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-delivery-close-'));
  let store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'test-token');
  const engine = new Engine(store, testConfig({ dataDir: directory }));
  const internal = engine as unknown as InternalEngine;
  internal.nextRecovery = Infinity;
  engine.wake = () => {};
  engine.blade.needsConfigurationSync = () => false;
  function session(conversation: ConversationRow, emitWithAck: Runtime['emitWithAck']) {
    const client = engine.blade.client(conversation.owner);
    const hub = client.hub as unknown as { runtimeFor(): Runtime; sessions: Map<string, AgentSession> };
    const connected = new AgentSession(conversation.ba_id!, { ...hub.runtimeFor(), ensureConnected: () => {}, emitWithAck }, 'disconnected');
    hub.sessions.set(conversation.ba_id!, connected);
    return connected;
  }
  function submit(conversation: ConversationRow, connected: AgentSession, commandId: string) {
    const command = store.get<CommandRow>('SELECT * FROM commands WHERE id=?', commandId)!;
    const payload = JSON.parse(command.payload);
    const prepared = {sessionId:connected.sessionId,requestId:commandId,content:payload.content,options:{}};
    store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify({ ...payload, prepared }), commandId);
    internal.busy.add(conversation.id);
    const work = internal.deliverPrepared(command, connected, prepared).catch(() => {}).finally(() => {
      internal.busy.delete(conversation.id); internal.inFlight.delete(work);
    });
    internal.inFlight.add(work);
    return { prepared, work };
  }
  return { directory, engine, internal, session, submit, get store() { return store; },
    reopen() { store.close(); store = new Store(directory, { baUrl: TEST_BA_URL }); },
    close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('离线可靠提交期间 drain 有界退出，Store 结算后原请求仍可从磁盘恢复', { timeout: 3000 }, async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    s.store.run("UPDATE conversations SET ba_id='ba-main' WHERE id=?", main.id);
    let attempts = 0;
    const connected = s.session(s.store.conversation(main.id)!, async () => { attempts++; throw new Error('BA offline'); });
    const commandId = s.store.command('alice', main.id, 'user', { content: '原始输入' });
    const { prepared } = s.submit(s.store.conversation(main.id)!, connected, commandId);
    await s.engine.drain();
    assert.equal(attempts, 1);
    assert.equal(connected.isDisposed, false, 'AbortSignal releases only this input wait; provider routing remains available for BA settlement');
    assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', commandId)!.status, 'pending');
    s.engine.close(); // Session disposal remains the normal close path after drain.
    assert.equal(connected.isDisposed, true);
    s.reopen();
    const restored = s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', commandId)!;
    assert.equal(restored.status, 'pending');
    assert.deepEqual(JSON.parse(restored.payload).prepared, prepared);
    assert.notEqual(s.store.ledger.run(commandId)!.status, 'failed');
  } finally { s.close(); }
});

for (const committed of [false, true]) test(`任务停止释放本地重试并按原请求核对，ACK丢失前${committed ? '已接收' : '未接收'}`, { timeout: 3000 }, async () => {
  const s = setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '旧工作', instruction: '旧输入' });
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    s.store.run("UPDATE conversations SET ba_id='ba-worker' WHERE id=?", worker.id);
    const conversation = s.store.conversation(worker.id)!;
    let sends = 0;
    const connected = s.session(conversation, async () => { sends++; throw new Error(committed ? 'ACK lost after commit' : 'BA offline'); });
    const command = s.store.get<CommandRow>('SELECT * FROM commands WHERE conversation_id=?', worker.id)!;
    const { prepared, work } = s.submit(conversation, connected, command.id);
    s.store.setTask('alice', task.id, 'stopping');
    s.internal.dispatch(); // Actual dispatch must interrupt a busy conversation before gating process().
    await work;
    assert.equal(connected.isDisposed, false, 'AbortSignal releases only this input wait; provider routing remains available for BA settlement');
    assert.equal(sends, 1);
    assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', command.id)!.status, 'pending');
    assert.deepEqual(JSON.parse(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', command.id)!.payload).prepared, prepared);

    // Reconnect through the existing stopping path. Only authoritative BA state
    // plus request consumption evidence can cancel the durable local command.
    let cancelled = false;
    const lookups: string[] = [];
    const snapshot = (items: unknown[] = []) => ({ session_id: 'ba-worker', revision: cancelled ? 2 : 1, paused: false, pause_reason: null, items });
    const restored = s.session(conversation, async (event, data) => {
      if (event === 'chat:queue:cancel') { cancelled = true; return { status: 'ok', ...snapshot() }; }
      if (event === 'chat:queue:request') {
        lookups.push((data as { client_request_id: string }).client_request_id);
        return committed ? { status: 'accepted', item_id: 'original-item', queue_status: cancelled ? 'cancelled' : 'pending' } : { status: 'not_found' };
      }
      throw new Error(`unexpected event ${event}`);
    });
    if (committed) restored._handleQueueUpdated(snapshot([{ id: 'original-item', content: '旧输入', version: 1, position: 0, status: 'pending', created_at: '2026-11-12T00:00:00Z', updated_at: '2026-11-12T00:00:00Z' }]));
    s.engine.blade.connect = async () => restored;
    s.engine.blade.client('alice').sessions.getRequestEvidence = async (_sessionId, requestId) => { assert.equal(requestId, prepared.requestId); return { status: 'not_found', requestId }; };
    await s.internal.process(conversation);
    assert.equal(s.store.task('alice', task.id)!.status, 'stopped');
    assert.equal(cancelled, committed);
    assert.ok(lookups.length > 0); assert.deepEqual([...new Set(lookups)], [prepared.requestId]);
    assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', command.id)!.status, 'cancelled');

    const main = s.store.main('alice');
    s.store.run("UPDATE conversations SET ba_id='ba-next' WHERE id=?", main.id);
    let nextRequest = '';
    const next = s.session(s.store.conversation(main.id)!, async (_event, data) => {
      nextRequest = (data as { client_request_id: string }).client_request_id;
      return { status: 'ok', ...snapshot(), session_id: 'ba-next', delivery: { status: 'accepted', queue_status: 'consumed', execution_id: 'next-execution' } };
    });
    const nextId = s.store.command('alice', main.id, 'user', { content: '下一条独立要求' });
    const following = s.submit(s.store.conversation(main.id)!, next, nextId);
    await following.work;
    assert.equal(nextRequest, following.prepared.requestId);
    assert.notEqual(nextRequest, prepared.requestId);
    assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', nextId)!.status, 'sent');
    assert.equal(sends, 1);
  } finally { await s.engine.drain(); s.close(); }
});
