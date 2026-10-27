import { toolSource } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { Store } from '../server/store.js';
import { conversationTools } from '../server/tools.js';
import { testConfig } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-confirmation-history-'));
  const config = testConfig({ dataDir: directory });
  let store: Store;
  let engine: Engine;
  const open = () => {
    store = new Store(directory, config);
    engine = new Engine(store, config);
    engine.wake = () => {};
    engine.prepareMain = () => {};
  };
  open();
  for (const owner of ['alice', 'bob']) store!.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
  return { get store() { return store!; }, get engine() { return engine!; },
    caller: (owner = 'alice') => createRouter(engine).createCaller({ owner, engine }),
    restart() { engine.close(); store.close(); open(); },
    close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('已有确认卡片和已保存选择在历史、快照及重启后完整保留，按用户隔离并随重置清理', async () => {
  const s = setup();
  try {
    const source = s.store.main('alice');
    const definition = { title: '发送邮件前请确认', options: [
      { value: 'confirm', label: '确认', description: '发送本周工作总结。' },
      { value: 'cancel', label: '取消', description: '保留草稿。' },
    ] };
    const pending = s.store.insertMessage('alice', 'assistant', '历史待确认正文', [], { source: source.id, confirmation: definition });
    const selected = s.store.insertMessage('alice', 'assistant', '历史已确认正文', [], { source: source.id, confirmation: definition });
    const reply = s.store.insertMessage('alice', 'user', '已确认：发送邮件前请确认', [], { replyTo: selected });
    const response = { value: 'confirm', label: '确认', messageId: reply, respondedAt: new Date().toISOString() };
    s.store.run('UPDATE confirmation_cards SET response=? WHERE message_id=?', JSON.stringify(response), selected);
    const messages = s.store.messages('alice');
    assert.deepEqual(messages.find(message => message.id === pending)?.confirmation, { ...definition, response: null });
    assert.deepEqual(messages.find(message => message.id === selected)?.confirmation, { ...definition, response });
    assert.equal(s.store.messageText('bob', selected), undefined);
    assert.equal(await s.caller().question({ messageId: pending }), null, '历史卡片不应变为新的原生待答问题');
    assert.deepEqual((await s.caller('bob').snapshot()).messages, []);

    s.restart();
    assert.deepEqual((await s.caller().snapshot()).messages, messages);
    assert.deepEqual(await s.caller().history({ before: messages.at(-1)!.sequence + 1 }), messages);
    assert.equal(s.store.all('SELECT id FROM commands').length, 0);
    await s.store.reset('alice');
    assert.deepEqual(s.store.messages('alice'), []);
    assert.equal(s.store.all('SELECT message_id FROM confirmation_cards').length, 0);
  } finally { s.close(); }
});

test('旧确认提交接口和发布参数退役，消息发布继续保持普通消息及重试行为', async () => {
  const s = setup();
  try {
    const router = createRouter(s.engine);
    assert.equal('respondToConfirmation' in router._def.procedures, false);
    const conversation = s.store.main('alice');
    const sessionId = 'history-schema-check';
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', sessionId, conversation.id);
    const tool = conversationTools(s.engine, conversation).find(tool => tool.name === 'send_user_message')!;
    const properties = (tool.inputSchema as { properties: Record<string, unknown> }).properties;
    assert.equal('confirmation' in properties, false);
    const publish = (input: Record<string, unknown>) => tool.handler(input, { sessionId, ...toolSource(s.store, conversation.id), signal: new AbortController().signal });
    const input = { requestId: 'plain-history-publish', content: '普通交付正文', confirmation: { title: '旧参数不再创建卡片' } };
    const first = await publish(input);
    assert.equal(first.isError, undefined);
    assert.deepEqual(await publish(input), first);
    assert.equal(s.store.messages('alice').length, 1);
    assert.equal(s.store.messages('alice')[0].content, input.content);
    assert.equal(s.store.messages('alice')[0].confirmation, undefined);
    const invalid = await publish({ requestId: 'legacy-empty-confirmation', confirmation: { title: '旧的无正文确认' } });
    assert.equal(invalid.isError, true);
    assert.equal(s.store.messages('alice').length, 1);
    await assert.rejects(s.caller().answerQuestion({ messageId: s.store.messages('alice')[0].id, answer: { selections: { 0: [0] }, custom: {} } }), { code: 'NOT_FOUND' });
    const sent = await s.caller().send({ requestId: randomUUID(), content: '普通文字回复', attachments: [] });
    assert.equal(s.store.message('alice', sent.messageId).content, '普通文字回复');
    assert.equal(s.store.all("SELECT id FROM commands WHERE kind='user'").length, 1);
  } finally { s.close(); }
});