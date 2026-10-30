import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import type { InboundEvent } from '../server/event-payload.js';
import { TEST_BA_URL } from './support.js';

test('聊天和外部事件拒绝 NUL 文本，普通 Unicode 文本无损往返', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-sqlite-text-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  try {
    store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
    const content = '中文\nemoji 😀\t末尾';
    const id = store.insertMessage('alice', 'user', content, []);
    assert.equal(store.get<{ content: string }>('SELECT content FROM messages WHERE id=?', id)?.content, content);
    assert.throws(() => store.insertMessage('alice', 'user', 'a\0b', []), /空字符/);
    assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM messages')?.n, 1);
    const event: InboundEvent = { eventUid: 'one', deliveryId: null, accountId: 'account', platform: 'test',
      chatId: 'chat', chatType: 'p2p', messageId: 'one', senderId: 'sender', content,
      origin: 'live', occurredAtMs: 1, observedAtMs: 1, type: 'message', mentionsMe: true, raw: {} };
    assert.equal(store.pushEvent(event, 'alice', 'test').inserted, true);
    assert.equal(store.channelEvents('alice')[0].content, content);
    assert.throws(() => store.pushEvent({ ...event, eventUid: 'two', messageId: 'two', content: 'a\0b' }, 'alice', 'test'), /空字符/);
    assert.equal(store.channelEvents('alice').length, 1);
    assert.equal(store.pushEvent(event, 'alice', 'test').inserted, false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
