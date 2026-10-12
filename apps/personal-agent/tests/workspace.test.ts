import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { BladeRuntime } from '../server/blade.js';

// Binding is user-scoped and must wait for BA to finish running before changing CWD.
test('同一用户并发迁移共用一个分组，其他用户独立；运行中不切换 CWD', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-workspace-'));
  const store = new Store(directory);
  const runtime = new BladeRuntime(store, { port: 3100, publicUrl: 'http://localhost:3100', mcpUrl: 'http://localhost:3100', dataDir: directory }, () => {});
  const groups: { id: string; name: string; role: string }[] = [];
  const sessions = new Map<string, { status: string; chat_group_id: string | null; workspace_path: string }>();
  const moves: string[] = [];
  runtime.client = () => ({
    chatGroups: {
      list: async () => groups,
      create: async ({ name }: { name: string }) => { const group = { id: `group-${groups.length}`, name, role: 'owner' }; groups.push(group); return group; },
    },
    sessions: {
      getSession: async (id: string) => sessions.get(id),
      updateSession: async (id: string, payload: { chat_group_id: string }) => { const s = sessions.get(id)!; assert.notEqual(s.status, 'running'); s.chat_group_id = payload.chat_group_id; s.workspace_path = `/root/Groups/${payload.chat_group_id}`; moves.push(id); return s; },
    },
  }) as unknown as BladeClient;
  try {
    store.saveUser({ id: 'alice', name: 'alice', avatar: null }, 'token');
    store.saveUser({ id: 'bob', name: 'bob', avatar: null }, 'token');
    const make = (owner: string, task: string | null, status = 'completed') => {
      const c = store.createConversation(owner, 'test', task);
      store.run('UPDATE conversations SET ba_id=? WHERE id=?', c.id, c.id);
      sessions.set(c.id, { status, chat_group_id: null, workspace_path: `/old/${c.id}` });
      return store.conversation(c.id)!;
    };
    const main = make('alice', null); const worker = make('alice', 'task'); const bob = make('bob', null);
    await Promise.all([runtime.ensureWorkspace(main), runtime.ensureWorkspace(worker)]);
    assert.equal(groups.length, 1);
    assert.equal(sessions.get(main.id)!.chat_group_id, sessions.get(worker.id)!.chat_group_id);
    assert.match(runtime.workspaceContext(main), new RegExp(`/old/${main.id}`));
    await runtime.ensureWorkspace(bob);
    assert.equal(groups.length, 2);
    assert.notEqual(sessions.get(main.id)!.chat_group_id, sessions.get(bob.id)!.chat_group_id);
    const running = make('alice', 'running-task', 'running');
    assert.equal(await runtime.ensureWorkspace(running), false);
    assert.equal(moves.includes(running.id), false);
    sessions.get(running.id)!.status = 'completed';
    assert.equal(await runtime.ensureWorkspace(running), true);
    await runtime.ensureWorkspace(running);
    assert.equal(moves.filter(id => id === running.id).length, 1);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
