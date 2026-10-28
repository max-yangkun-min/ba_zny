import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { testConfig, TEST_BA_URL } from './support.js';
import { BladeRuntime } from '../server/blade.js';

test('标题会话不注册应用工具，创建与配置同步均不带空 MCP 来源', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-title-workspace-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  const runtime = new BladeRuntime(store, testConfig({ dataDir: directory }), () => {}, () => {
    throw new Error('标题不应请求应用工具');
  });
  const requests: { mcp_sources?: unknown[] }[] = [];
  runtime.client = () => ({
    connectToolProvider: () => { throw new Error('标题不应注册工具连接'); },
    json: async () => ({ asset_id: 'asset' }),
    chatGroups: { list: async () => [], create: async () => ({ id: 'group' }) },
    sessions: {
      createSessionWithRequest: async (request: { mcp_sources?: unknown[] }) => {
        assert.deepEqual(request.mcp_sources, []);
        requests.push(request);
        return { session_id: 'title-ba' };
      },
      getSessionConfiguration: async () => ({ version: null, revision: 0 }),
      getSession: async () => ({ status: 'created' }),
      updateSessionConfiguration: async (_id: string, request: { mcp_sources?: unknown[]; version: string }) => {
        assert.deepEqual(request.mcp_sources, []);
        requests.push(request);
        return { version: request.version, revision: 1 };
      },
    },
    hub: { connect: async () => ({ dispose() {} }) },
  }) as unknown as BladeClient;
  try {
    store.saveUser({ id: 'alice', name: 'alice', avatar: null }, 'token');
    const title = store.createConversation('alice', '活动标题', null, 'title');
    await runtime.connect(title.id);
    assert.equal(store.conversation(title.id)!.ba_id, 'title-ba');
    assert.equal(requests.length, 2);
    assert.equal(runtime.needsConfigurationSync(title.id), false);
  } finally { runtime.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('主助手、worker 与 display 新建时共用用户分组，并发创建不重复分组，其他用户隔离', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-workspace-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  const runtime = new BladeRuntime(store, testConfig({ dataDir: directory }), () => {});
  const groups: { id: string; name: string; role: string }[] = [];
  const created: { id: string; groupId: string }[] = [];
  runtime.ensureProvider = async () => {};
  runtime.ensureConfiguration = async () => true;
  runtime.client = () => ({
    json: async () => ({ asset_id: 'asset' }),
    chatGroups: {
      list: async () => groups,
      create: async ({ name }: { name: string }) => { const group = { id: `group-${groups.length}`, name, role: 'owner' }; groups.push(group); return group; },
    },
    sessions: { createSessionWithRequest: async ({ chat_group_id }: { chat_group_id: string }) => {
      const id = `ba-${created.length}`; created.push({ id, groupId: chat_group_id }); return { session_id: id };
    } },
    hub: { connect: async () => ({ dispose() {} }) },
  }) as unknown as BladeClient;
  try {
    for (const id of ['alice', 'bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
    const main = store.createConversation('alice', 'main');
    const worker = store.createConversation('alice', 'worker', 'task');
    const display = store.createConversation('alice', 'display', null, 'display');
    await Promise.all([runtime.connect(main.id), runtime.connect(worker.id), runtime.connect(display.id)]);
    assert.equal(groups.length, 1); assert.equal(created[0].groupId, created[1].groupId); assert.equal(created[0].groupId, created[2].groupId);
    const bob = store.createConversation('bob', 'main');
    await runtime.connect(bob.id);
    assert.equal(groups.length, 2); assert.notEqual(created[0].groupId, created[3].groupId);
  } finally { runtime.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});
