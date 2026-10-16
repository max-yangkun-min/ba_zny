import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIN_TOOLS, WORKER_TOOLS, conversationTools } from '../server/tools.js';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { loadConfig } from '../server/config.js';
import { testConfig, TEST_BA_URL } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-mcp-tools-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'ba-token');
  const config = testConfig({ ...loadConfig(), dataDir: directory, publicUrl: 'http://localhost:5173', mcpUrl: 'http://localhost:3100' });
  const engine = new Engine(store, config);
  return { store, engine, cleanup: async () => { await engine.drain(); engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('主会话的工具与白名单完全一致', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const names = conversationTools(s.engine, main).map(tool => tool.name).sort();
    assert.deepEqual(names, [...MAIN_TOOLS].sort());
  } finally { await s.cleanup(); }
});

test('任务会话仅暴露消息发布和停止自身定时任务', async () => {
  const s = setup();
  try {
    const task = s.engine.delegation.delegate('alice', { title: '任务', instruction: '执行' });
    const conversation = s.store.get<ConversationRow>(
      'SELECT * FROM conversations WHERE owner=? AND task_id=?', 'alice', task.id)!;
    const names = conversationTools(s.engine, conversation).map(tool => tool.name).sort();
    assert.deepEqual(names, [...WORKER_TOOLS].sort());
  } finally { await s.cleanup(); }
});

test('规则工具对主助手可见，对任务会话不可见', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const mainNames = conversationTools(s.engine, main).map(tool => tool.name);
    for (const name of ['list_rules', 'add_rule', 'update_rule', 'delete_rule']) {
      assert.ok(mainNames.includes(name), `主会话应能看到 ${name}`);
    }

    const task = s.engine.delegation.delegate('alice', { title: '任务', instruction: '执行' });
    const conversation = s.store.get<ConversationRow>(
      'SELECT * FROM conversations WHERE owner=? AND task_id=?', 'alice', task.id)!;
    const workerNames = conversationTools(s.engine, conversation).map(tool => tool.name);
    assert.ok(!workerNames.includes('add_rule'));
    assert.ok(!workerNames.includes('delete_rule'));
  } finally { await s.cleanup(); }
});
