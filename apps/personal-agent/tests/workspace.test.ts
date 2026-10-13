import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { BladeRuntime } from '../server/blade.js';

test('主助手与 worker 新建时共用用户分组，并发创建不重复分组，其他用户隔离', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-workspace-'));
  const store = new Store(directory);
  const runtime = new BladeRuntime(store, { port: 3100, publicUrl: 'http://localhost:3100', dataDir: directory }, () => {});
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
    await Promise.all([runtime.connect(main.id), runtime.connect(worker.id)]);
    assert.equal(groups.length, 1); assert.equal(created[0].groupId, created[1].groupId);
    assert.match(runtime.workspaceContext(main), /\/root\/Groups\/group-0/);
    const bob = store.createConversation('bob', 'main');
    await runtime.connect(bob.id);
    assert.equal(groups.length, 2); assert.notEqual(created[0].groupId, created[2].groupId);
    assert.match(runtime.workspaceContext(bob), /\/root\/Groups\/group-1/);
  } finally { runtime.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});
