import { offlineActionOrigins } from './support.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, BladeClient, SessionState } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type ConversationRow } from '../server/store.js';
import { testConfig } from './support.js';

function setup(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pa-idle-compaction-'));
  const store = new Store(directory, testConfig({ dataDir: directory }));
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'test-token');
  const main = store.main('alice');
  store.run("UPDATE conversations SET ba_id='ba-main',status='completed' WHERE id=?", main.id);
  let sent = 0;
  const engine = new Engine(store, testConfig({ dataDir: directory })); offlineActionOrigins(engine);
  const internal = engine as unknown as {
    nextRecovery: number; inFlight: Set<Promise<unknown>>;
    process(conversation: ConversationRow): Promise<void>;
  };
  internal.nextRecovery = Number.POSITIVE_INFINITY;
  engine.blade.needsConfigurationSync = () => false;
  engine.blade.ensureConfiguration = async () => true;
  const state = {
    status: 'completed', isStreaming: false, connection: 'connected', activeCompaction: null, compactionPending: false,
    queue: { items: [], paused: false }, messages: [],
  } as unknown as SessionState;
  const session = {
    getState: () => state,
    sessionId: 'ba-main',
    send: async () => { sent++; return { status: 'accepted' }; },
    getDelivery: async () => ({ status: 'unknown' }),
  } as unknown as AgentSession;
  engine.blade.connect = async () => session;
  engine.blade.client = () => ({ json: async () => [], jsonFromInit: async () => [] }) as unknown as BladeClient;
  engine.modelSettings.sendOptions = async () => ({});
  context.after(async () => { await engine.drain(); engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    store, engine, state, session,
    main: () => store.conversation(main.id)!,
    counts: () => ({ sent }),
    process: () => internal.process(store.conversation(main.id)!),
  };
}

test('压缩期间各类输入都交BA准入，PA不复制等待队列', async context => {
  const s = setup(context);
  for (const kind of ['user', 'instruction', 'result'] as const) {
    s.state.compactionPending = true;
    const command = s.store.command('alice', s.main().id, kind, { content: '新输入' });
    await s.process();
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', command)?.status, 'sent');
    const before = s.counts().sent;
    s.state.compactionPending = false;
    await s.process();
    assert.equal(s.counts().sent, before);
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', command)?.status, 'sent');
    s.store.run("UPDATE activity_runs SET status='completed' WHERE command_id=?", command);
  }
});
