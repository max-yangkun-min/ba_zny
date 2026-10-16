import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import type { Engine } from '../server/engine.js';
import type { ArtifactCursor } from '../shared/types.js';
import { TEST_BA_URL } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-artifacts-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, 'token');
  const engine = { store } as Engine;
  const caller = (owner?: string) => createRouter(engine).createCaller({ owner, engine });
  return { store, caller, close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('生成内容按最近交付排序，同一消息的多文件稳定分页，重复交付去重且不受聊天窗口限制', async () => {
  const s = setup();
  try {
    const files = await Promise.all(['report.html', 'report.html', 'chart.png'].map(name => s.store.saveFile('alice', name, 'text/html', Buffer.from('test'), s.store.main('alice').id)));
    s.store.insertMessage('alice', 'assistant', '交付', files);
    s.store.insertMessage('alice', 'assistant', '再次交付', [files[1]]);
    const upload = await s.store.saveFile('alice', 'upload.txt', 'text/plain', Buffer.from('upload'), s.store.main('alice').id);
    s.store.insertMessage('alice', 'user', '输入', [upload]);
    await s.store.saveFile('alice', 'not-delivered.txt', 'text/plain', Buffer.from('not delivered'), s.store.main('alice').id);
    for (let i = 0; i < 105; i++) s.store.insertMessage('alice', 'user', `后续消息 ${i}`, []);
    assert.equal(s.store.messages('alice').some(message => message.role === 'assistant'), false);
    const found: string[] = [];
    let cursor: ArtifactCursor | undefined;
    do {
      const page = await s.caller('alice').artifacts({ limit: 1, cursor });
      found.push(...page.items.map(file => file.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(found[0], files[1].id);
    assert.deepEqual(new Set(found), new Set(files.map(file => file.id)));
    assert.equal(found.length, 3);
  } finally { s.close(); }
});

test('生成内容鉴权同时隔离消息与文件 owner，重置后清空自身列表', async () => {
  const s = setup();
  try {
    const a = await s.store.saveFile('alice', 'alice.html', 'text/html', Buffer.from('alice'), s.store.main('alice').id);
    const b = await s.store.saveFile('bob', 'bob.html', 'text/html', Buffer.from('bob'), s.store.main('bob').id);
    s.store.insertMessage('alice', 'assistant', '交付', [a, b]);
    s.store.insertMessage('bob', 'assistant', '交付', [b, a]);
    await assert.rejects(s.caller().artifacts({ limit: 6 }), { code: 'UNAUTHORIZED' });
    assert.deepEqual((await s.caller('alice').artifacts({ limit: 6 })).items.map(file => file.id), [a.id]);
    assert.deepEqual((await s.caller('bob').artifacts({ limit: 6 })).items.map(file => file.id), [b.id]);
    await s.store.reset('alice');
    assert.deepEqual((await s.caller('alice').artifacts({ limit: 6 })).items, []);
    assert.equal((await s.caller('bob').artifacts({ limit: 6 })).items.length, 1);
  } finally { s.close(); }
});
