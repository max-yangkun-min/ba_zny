import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { testConfig, TEST_BA_URL } from './support.js';
import { BladeRuntime } from '../server/blade.js';

test('主助手、worker 与 display 新建时共用用户分组，并发创建不重复分组，其他用户隔离', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-workspace-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  const runtime = new BladeRuntime(store, testConfig({ dataDir: directory }), () => {}, {
    forOwner: () => [], namesForRole: () => [],
  });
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
    hub: { watchStatus: () => () => {}, connect: async () => ({ dispose() {} }) },
  }) as unknown as BladeClient;
  try {
    for (const id of ['alice', 'bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
    const main = store.createConversation('alice', 'main');
    const worker = store.createConversation('alice', 'worker', 'task');
    const display = store.createConversation('alice', 'display', null, 'display');
    await Promise.all([runtime.connect(main.id), runtime.connect(worker.id), runtime.connect(display.id)]);
    assert.equal(groups.length, 1); assert.equal(created[0].groupId, created[1].groupId); assert.equal(created[0].groupId, created[2].groupId);
    const helper = store.createConversation('alice', '小 P', null, 'assistant');
    await runtime.connect(helper.id);
    assert.equal(created[3].groupId, undefined); assert.equal(groups.length, 1);
    const bob = store.createConversation('bob', 'main');
    await runtime.connect(bob.id);
    assert.equal(groups.length, 2); assert.notEqual(created[0].groupId, created[4].groupId);
  } finally { runtime.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});
