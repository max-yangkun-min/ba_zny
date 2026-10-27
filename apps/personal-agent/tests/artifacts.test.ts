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
    assert.deepEqual(new Set(found), new Set([files[1].id, files[2].id]));
    assert.equal(found.length, 2);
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

test('仅工作成果交付的文件进入生成内容，两处引用去重且分页隔离上传与其他用户文件', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const [chat, work, other, upload] = await Promise.all([
      s.store.saveFile('alice', 'chat.html', 'text/html', Buffer.from('chat'), main.id),
      s.store.saveFile('alice', 'README.md', 'text/markdown', Buffer.from('# 工作成果'), main.id),
      s.store.saveFile('bob', 'private.md', 'text/markdown', Buffer.from('private'), s.store.main('bob').id),
      s.store.saveFile('alice', 'input.txt', 'text/plain', Buffer.from('input'), main.id),
    ]);
    s.store.insertMessage('alice', 'assistant', '交付', [chat]);
    s.store.insertMessage('alice', 'user', '上传', [upload]);
    const at = '2026-10-17T00:00:00.000Z';
    s.store.run("UPDATE messages SET created_at=? WHERE owner='alice'", at);
    s.store.run('INSERT INTO work_activities VALUES(?,?,?,?,?,?,?,?)', main.id, 'alice', '报告', '# 成果', 'succeeded', JSON.stringify({fileIds:[chat.id,work.id,other.id],taskIds:[],messageSequences:[],stepIds:[]}), at, at);
    const found: string[] = [];
    let cursor: ArtifactCursor | undefined;
    do {
      const page = await s.caller('alice').artifacts({ limit: 1, cursor });
      found.push(...page.items.map(file => file.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(found.length, 2);
    assert.deepEqual(new Set(found), new Set([chat.id, work.id]));
    assert.deepEqual(s.store.artifacts('bob').items, []);
    await s.store.reset('alice');
    assert.deepEqual(s.store.artifacts('alice').items, []);
  } finally { s.close(); }
});

test('对话保留每次交付的历史版本，生成内容只展示同名最新版本且稳定分页', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const files = [];
    for (const [name, content] of [['报告.md', '旧稿'], ['报告.md', '定稿'], ['报告.md', '定稿'], ['副本.md', '定稿']]) {
      const file = await s.store.saveFile('alice', name, 'text/markdown', Buffer.from(content), main.id);
      files.push(file);
      s.store.insertMessage('alice', 'assistant', '交付', [file]);
    }
    const found: string[] = [];
    let cursor: ArtifactCursor | undefined;
    do {
      const page = await s.caller('alice').artifacts({ limit: 1, cursor });
      found.push(...page.items.map(file => file.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.deepEqual(found, [files[3].id, files[2].id]);
    assert.deepEqual(s.store.messages('alice').flatMap(message => message.attachments.map(file => file.id)), files.map(file => file.id));
    assert.equal((await s.store.fileBytes(files[0].id)).toString(), '旧稿');
    assert.equal((await s.store.fileBytes(files[2].id)).toString(), '定稿');
  } finally { s.close(); }
});
