import { offlineActionOrigins } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, BladeClient } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { testConfig, TEST_BA_URL } from './support.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-main-preparation-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'test-token');
  const engine = new Engine(store, testConfig({ dataDir: directory })); offlineActionOrigins(engine);
  const creating = deferred(), release = deferred();
  let creates = 0, sent = 0, fail = false;
  const stopped: string[] = [];
  const session = {
    getState: () => ({ status: 'created', isStreaming: false, queue: { items: [] }, messages: [], errorMessage: null }),
    subscribe: () => {}, on: () => {}, dispose: () => {},
    sessionId: 'test-ba',
    getDelivery: async () => ({ status: 'unknown' }),
      send: async () => { sent++; return { status: 'accepted' }; },
  } as unknown as AgentSession;
  const client = {
    connectToolProvider: () => ({ ready: async () => {}, dispose: () => {} }),
    chatGroups: { list: async () => [], create: async () => ({ id: 'group' }) },
    sessions: {
      createSessionWithRequest: async () => {
        creates++; creating.resolve(); await release.promise;
        if (fail) throw new Error('BA unavailable');
        return { session_id: `test-ba-${creates}` };
      },
      getSessionConfiguration: async () => ({ version: engine.blade.configurationVersion(store.main('alice')), revision: 1 }),
    },
    json: async (method: string, path: string) => {
      if (method === 'POST' && path.endsWith('/stop')) stopped.push(path);
      return { asset_id: 'asset' };
    },
    hub: { watchStatus: () => () => {}, connect: async (_id: string, options?: { setup: (s: AgentSession) => void }) => { options?.setup(session); return session; } },
  } as unknown as BladeClient;
  engine.blade.client = () => client;
  engine.modelSettings.sendOptions = async () => ({});
  const caller = createRouter(engine).createCaller({ owner: 'alice', engine });
  return { store, engine, caller, creating, release, stopped, creates: () => creates, sent: () => sent,
    fail: (value: boolean) => { fail = value; },
    close: async () => { release.resolve(); await engine.drain(); engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('加载立即返回；重复加载和提前发送共享创建过程，不启动空回合', async () => {
  const s = setup();
  try {
    const snapshot = await s.caller.snapshot();
    assert.equal(snapshot.conversations.length, 1);
    await s.creating.promise;
    assert.equal(s.store.main('alice').ba_id, null);
    assert.equal(s.sent(), 0);
    await s.caller.snapshot();
    await s.caller.send({ requestId: crypto.randomUUID(), content: '做一份报告', attachments: [] });
    s.release.resolve();
    await Promise.allSettled([...(s.engine as unknown as { inFlight: Set<Promise<unknown>> }).inFlight]);
    assert.equal(s.creates(), 1);
    assert.equal(s.sent(), 1);
    assert.match(s.store.main('alice').ba_id!, /^test-ba-/);
    assert.equal(s.store.messages('alice').length, 1);
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands')!.status, 'sent');
  } finally { await s.close(); }
});

test('后台创建失败不影响加载、不发布刷新事件，发送时重试', async context => {
  const s = setup();
  try {
    const failed = deferred();
    context.mock.method(console, 'error', () => { failed.resolve(); });
    s.fail(true); s.release.resolve();
    await s.caller.snapshot();
    await failed.promise;
    assert.equal(s.store.main('alice').ba_id, null);
    assert.deepEqual(s.store.debugEntries('alice', s.store.main('alice').id), []);
    s.fail(false);
    await s.caller.send({ requestId: crypto.randomUUID(), content: '重试', attachments: [] });
    await Promise.allSettled([...(s.engine as unknown as { inFlight: Set<Promise<unknown>> }).inFlight]);
    assert.equal(s.creates(), 2);
    assert.equal(s.sent(), 1);
  } finally { await s.close(); }
});

test('关闭等待后台准备结束，关闭后加载不再准备新会话', async () => {
  const s = setup();
  try {
    await s.caller.snapshot(); await s.creating.promise;
    let drained = false;
    const draining = s.engine.drain().then(() => { drained = true; });
    await Promise.resolve(); assert.equal(drained, false);
    s.release.resolve(); await draining;
    s.engine.prepareMain('alice');
    assert.equal(s.creates(), 1);
  } finally { await s.close(); }
});

test('准备中重置会话会停止迟到的旧 BA 会话，重置结束已有新主会话', async context => {
  const s = setup();
  try {
    context.mock.method(console, 'error', () => {});
    await s.caller.snapshot(); await s.creating.promise;
    const old = s.store.main('alice');
    const reset = s.engine.reset('alice');
    await s.caller.snapshot();
    s.release.resolve(); await reset;
    assert.notEqual(s.store.main('alice').id, old.id);
    assert.equal(s.store.main('alice').ba_id, 'test-ba-2');
    assert.deepEqual(s.stopped, ['/api/sessions/test-ba-1/stop']);
    assert.equal(s.creates(), 2);
    assert.equal(s.sent(), 0);
  } finally { await s.close(); }
});
