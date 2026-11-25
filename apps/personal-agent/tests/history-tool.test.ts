import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BladeClient } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools } from '../server/tools.js';
import { testConfig, TEST_BA_URL, toolSource } from './support.js';

test('工作记录按原会话读取指定历史页，保留下一页和总数文案', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-history-tool-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  const engine = new Engine(store, testConfig({ dataDir: directory }));
  try {
    store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'alice-token');
    const main = store.main('alice');
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
    const caller = store.conversation(main.id)!;
    const signal = new AbortController().signal;
    const requests: string[] = [];
    engine.blade.client = owner => {
      assert.equal(owner, 'alice');
      return new BladeClient({
        baseUrl: TEST_BA_URL,
        token: 'alice-token',
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          requests.push(url.pathname + url.search);
          assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer alice-token');
          return Response.json({
            nodes: [{ role: 'assistant', timestamp: '2026-11-25T12:00:00Z', content: [{ type: 'text', text: '核对完成' }], tool_calls: [
              { function: { name: 'Read', arguments: '{"description":"读取账单"}' } },
            ] }],
            total: 12,
          });
        },
      });
    };
    const tool = conversationTools(engine, caller).find(({ name }) => name === 'query_work_records')!;
    const result = await tool.handler({ kind: 'main-history', offset: 4, limit: 2 }, {
      sessionId: 'main-ba', ...toolSource(store, caller.id), signal,
    });
    assert.deepEqual(requests, ['/api/sessions/main-ba/history?offset=4&limit=2']);
    assert.deepEqual(result.content, [{
      type: 'text',
      text: 'assistant · 2026-11-25T12:00:00Z\n核对完成\n读取账单\n\n下一页 offset=6；共 12 条',
    }]);
  } finally {
    await engine.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
