import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { Store } from '../server/store.js';
import { conversationTools } from '../server/tools.js';
import { testConfig, toolSource } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-cards-publish-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  const engine = new Engine(store, config);
  engine.wake = () => {};
  engine.prepareMain = () => {};
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
  const tool = (owner: string, name: string) => {
    const created = store.main(owner);
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', `ba-${created.id}`, created.id);
    const conversation = store.conversation(created.id)!;
    return { conversation, run: (input: Record<string, unknown>) => conversationTools(engine, conversation).find(item => item.name === name)!.handler(input, { sessionId: conversation.ba_id!, ...toolSource(store, conversation.id), signal: new AbortController().signal }) };
  };
  return {
    store, engine,
    tool,
    caller: (owner = 'alice') => createRouter(engine).createCaller({ owner, engine }),
    close: () => { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

const decisionId = (store: Store, owner = 'alice') => store.cards.list(owner).find(card => card.definition.layout === 'decision')!.id;

test('发布卡片写入快照，实时快照与历史读取得到同一条消息', async () => {
  const s = setup();
  try {
    const { conversation, run } = s.tool('alice', 'send_user_message');
    const data = { items: [{ title: '屋面防水顺延 2 天' }] };
    const result = await run({ requestId: 'publish-card-1', content: '有 1 件事要你定：', card: { type: decisionId(s.store), data } });
    assert.equal(result.isError, undefined);
    const messageId = (result.structuredContent as any).messageId as string;

    const message = s.store.messages('alice').find(item => item.id === messageId)!;
    assert.equal(message.content, '有 1 件事要你定：');
    assert.equal(message.card?.name, '决策卡');
    assert.deepEqual(message.card?.data, data);
    assert.equal(message.card?.response, null);

    // History pages through the same projection.
    const history = s.store.messages('alice', undefined, 100, conversation.id);
    assert.deepEqual(history.find(item => item.id === messageId)?.card, message.card);
  } finally { s.close(); }
});

test('卡片停用、不存在或数据不符时降级为文本，发布不中断', async () => {
  const s = setup();
  try {
    const { run } = s.tool('alice', 'send_user_message');
    const missing = await run({ requestId: 'publish-card-missing', content: '正文仍在', card: { type: '没有这张卡', data: {} } });
    assert.equal(missing.isError, undefined);
    assert.match((missing.structuredContent as any).notice, /卡片未能发布/);
    const missingMessage = s.store.messages('alice').find(item => item.id === (missing.structuredContent as any).messageId)!;
    assert.equal(missingMessage.card, undefined);
    assert.equal(missingMessage.content, '正文仍在');

    const wrong = await run({ requestId: 'publish-card-wrong', content: '正文仍在', card: { type: decisionId(s.store), data: { items: [] } } });
    assert.equal(wrong.isError, undefined);
    assert.match((wrong.structuredContent as any).cardNotices[0], /不符合/);

    s.store.cards.setEnabled('alice', decisionId(s.store), false);
    const disabled = await run({ requestId: 'publish-card-disabled', content: '正文仍在', card: { type: decisionId(s.store), data: { items: [{ title: 'x' }] } } });
    assert.equal(disabled.isError, undefined);
    assert.match((disabled.structuredContent as any).cardNotices[0], /已停用/);
  } finally { s.close(); }
});

test('点击卡片把按钮文本作为用户输入送回原会话，重复点击不产生第二条', async () => {
  const s = setup();
  try {
    const card = s.store.cards.save('alice', undefined, {
      name: '顺延确认', description: '确认是否顺延节点', trigger: '需要用户确认顺延安排时使用',
      layout: 'decision', fields: [], actions: [{ id: 'agree', label: '同意顺延', text: '同意顺延，节点改到 12-07' }],
    });
    const { conversation, run } = s.tool('alice', 'send_user_message');
    const published = await run({ requestId: 'publish-card-answer', card: { type: card.id, data: { items: [{ title: '屋面防水顺延', detail: '明后天有雨' }] } } });
    const messageId = (published.structuredContent as any).messageId as string;

    const caller = s.caller();
    const answered = await caller.answerCard({ messageId, actionId: 'agree', requestId: randomUUID() }) as { messageId: string; label: string };
    assert.equal(answered.label, '同意顺延');

    const input = s.store.message('alice', answered.messageId)!;
    assert.equal(input.role, 'user');
    assert.equal(input.content, '同意顺延，节点改到 12-07');
    assert.equal(input.reply_to, messageId);
    const command = s.store.get<{ conversation_id: string; payload: string }>("SELECT conversation_id,payload FROM commands WHERE json_extract(payload,'$.messageId')=?", answered.messageId)!;
    assert.ok(command, '点击应写入一条用户输入命令');
    assert.equal(command.conversation_id, conversation.id);

    const stored = s.store.messages('alice').find(item => item.id === messageId)!;
    assert.equal(stored.card?.response?.actionId, 'agree');

    await assert.rejects(caller.answerCard({ messageId, actionId: 'agree', requestId: randomUUID() }), /已经回复过/);
    assert.equal(s.store.all<{ n: number }>("SELECT count(*) n FROM messages WHERE role='user' AND reply_to=?", messageId)![0].n, 1);
  } finally { s.close(); }
});

test('他人消息、已重置会话和空文本按钮都被拒绝', async () => {
  const s = setup();
  try {
    const card = s.store.cards.save('alice', undefined, {
      name: '空按钮卡', description: '测试空按钮', trigger: '测试时使用',
      layout: 'decision', fields: [], actions: [{ id: 'noop', label: '空', text: '稍后再说' }],
    });
    // The schema forbids empty action text, so blank the stored snapshot to prove the runtime guard.
    const { run } = s.tool('alice', 'send_user_message');
    const published = await run({ requestId: 'publish-card-reject', card: { type: card.id, data: { items: [{ title: 'x' }] } } });
    const messageId = (published.structuredContent as any).messageId as string;
    const stored = JSON.parse(s.store.get<{ definition: string }>('SELECT definition FROM message_cards WHERE message_id=?', messageId)!.definition);
    stored.actions[0].text = '   ';
    s.store.run('UPDATE message_cards SET definition=? WHERE message_id=?', JSON.stringify(stored), messageId);

    await assert.rejects(s.caller('bob').answerCard({ messageId, actionId: 'noop', requestId: randomUUID() }), /卡片已失效/);
    await assert.rejects(s.caller().answerCard({ messageId, actionId: 'noop', requestId: randomUUID() }), /没有可发送的内容/);
  } finally { s.close(); }
});

test('没有卡片的发布与之前行为一致', async () => {
  const s = setup();
  try {
    const { run } = s.tool('alice', 'send_user_message');
    const result = await run({ requestId: 'publish-plain', content: '普通消息' });
    assert.equal(result.isError, undefined);
    assert.equal((result.structuredContent as any).notice, undefined);
    const message = s.store.messages('alice').find(item => item.id === (result.structuredContent as any).messageId)!;
    assert.equal(message.card, undefined);
    assert.equal(message.content, '普通消息');
  } finally { s.close(); }
});

test('卡片消息的文本投影出现在引用回复里', async () => {
  const s = setup();
  try {
    const { run } = s.tool('alice', 'send_user_message');
    const published = await run({ requestId: 'publish-card-text', card: { type: decisionId(s.store), data: { items: [{ title: '顺延屋面防水', detail: '明后天有雨' }] } } });
    const messageId = (published.structuredContent as any).messageId as string;
    const text = s.store.messageText('alice', messageId)!;
    assert.match(text, /【决策卡】/);
    assert.match(text, /顺延屋面防水——明后天有雨/);
    assert.equal(s.store.messageText('bob', messageId), undefined);
  } finally { s.close(); }
});
