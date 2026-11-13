import { offlineActionOrigins } from './support.js';
import { toolSource } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, SendOptions } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { readExecutionContext } from '../server/execution-context.js';
import { createRouter } from '../server/router.js';
import { Store, type ConversationRow } from '../server/store.js';
import { conversationTools } from '../server/tools.js';
import type { ConfirmationDefinition } from '../shared/types.js';
import { testConfig } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-confirmation-context-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'test-token');
  const engine = new Engine(store, config); offlineActionOrigins(engine);
  engine.wake = () => {};
  engine.modelSettings.sendOptions = async () => ({ model: 'test-model' });
  engine.blade.ensureConfiguration = async () => true;
  const main = store.main('alice');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
  const prepared: string[] = [];
  const contexts: string[] = [];
  const session = {
    getState: () => ({ messages: [], askAnswers: {}, queue: { paused: false, items: [] } }),
    sessionId: 'main-ba',
    send: async (content: string, options: SendOptions) => {
      prepared.push(content);
      const attachments = await readExecutionContext(store, engine.schedules, store.conversation(main.id)!, {commandId: options.requestId}, {sessionId:store.conversation(main.id)!.ba_id!,requestId:options.requestId,signal:new AbortController().signal});
      contexts.push(options.contextAttachments!.find(item => item.id==='pa:input-interface')!.content);
      assert.equal(attachments.some(item => item.id==='pa:input-interface'), false, 'dynamic query must not overwrite frozen input source');
      return {status:'accepted', requestId:options.requestId};
    },
    getDelivery: async () => ({ status: 'unknown' }),
  } as unknown as AgentSession;
  engine.blade.connect = async conversationId => {
    assert.equal(conversationId, main.id);
    return session;
  };
  const caller = createRouter(engine).createCaller({ owner: 'alice', engine });
  return { store, engine, main, caller, prepared, contexts,
    async processMain() {
      await (engine as unknown as { process(conversation: ConversationRow): Promise<void> }).process(main);
    },
    async publishWorker(input: { content?: string; confirmation: ConfirmationDefinition }) {
      const task = engine.delegation.delegate('alice', { title: '准备交付方案', instruction: '提供方案供用户选择' });
      const worker = store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
      store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'worker-ba', worker.id);
      // Seed the old stored shape: new questions now come only from BA AskUserQuestion.
      return store.insertMessage('alice', 'assistant', input.content ?? '', [], { source: worker.id, confirmation: input.confirmation });
    },
    close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

const confirmation = {
  title: '选择交付形式',
  options: [
    { value: 'document', label: '方案一', description: '制作可编辑的 Word 报告，含完整的数据来源。' },
    { value: 'slides', label: '方案二', description: '制作十页演示文稿，面向管理层汇报。' },
  ],
};

function assertCardContext(content: string) {
  assert.ok(content.includes(confirmation.title));
  for (const option of confirmation.options) {
    assert.ok(content.includes(option.label));
    assert.ok(content.includes(option.description));
  }
}

test('历史任务卡片已保存的选择在继续引用时保留标题、正文及全部选项描述', async () => {
  const s = setup();
  try {
    const body = '请根据汇报对象选择交付形式。';
    const messageId = await s.publishWorker({ content: body, confirmation });
    const reply = await s.caller.send({ requestId: randomUUID(), content: '按这个历史选择继续。', attachments: [], replyTo: messageId });
    s.store.run('UPDATE confirmation_cards SET response=? WHERE message_id=?', JSON.stringify({ value: 'document', label: '方案一', messageId: reply.messageId, respondedAt: new Date().toISOString() }), messageId);
    await s.processMain();
    assert.equal(s.prepared.length, 1);
    assertCardContext(s.contexts[0]);
    assert.ok(s.contexts[0].includes(body));
    assert.ok(!s.contexts[0].includes('处理结果：方案一（document）'), '引用在提交时冻结，不跟随后来的卡片更新');
    assert.equal(s.prepared[0], '按这个历史选择继续。');
    assert.equal(s.store.get<{ status: string }>("SELECT status FROM commands WHERE conversation_id=? AND kind='user'", s.main.id)?.status, 'sent');
  } finally { s.close(); }
});

test('无正文卡片的文字引用、工作记录和工作查询都保留完整选项信息', async () => {
  const s = setup();
  try {
    const messageId = await s.publishWorker({ confirmation });
    const card = s.store.messages('alice').find(message => message.id === messageId)!;
    assert.equal(card.content, '');
    assertCardContext(JSON.stringify(s.store.work.records('alice', 0)));
    assert.equal(s.store.messageText('bob', messageId), undefined);

    const display = s.store.main('alice');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'display-ba', display.id);
    const query = conversationTools(s.engine, display).find(tool => tool.name === 'query_work_records')!;
    const result = await query.handler({ kind: 'message', id: `M${card.sequence}` }, { sessionId: 'display-ba', ...toolSource(s.store, display.id), signal: new AbortController().signal });
    assert.equal(result.isError, undefined);
    assertCardContext(result.content.filter(item => item.type === 'text').map(item => item.text).join('\n'));

    await s.caller.send({ requestId: randomUUID(), content: '请先补充这两个方案的预计工期。', attachments: [], replyTo: messageId });
    await s.processMain();
    assert.equal(s.prepared.length, 1);
    assertCardContext(s.contexts[0]);
    assert.equal(s.prepared[0], '请先补充这两个方案的预计工期。');
  } finally { s.close(); }
});

test('普通消息的引用文本和工作记录保持原样', async () => {
  const s = setup();
  try {
    const content = '原始正文\n\n保留空行和 **Markdown**。';
    const messageId = s.store.insertMessage('alice', 'assistant', content, []);
    assert.equal(s.store.messageText('alice', messageId), content);
    assert.equal(JSON.parse(s.store.work.records('alice', 0)[0].data).content, content);
    await s.caller.send({ requestId: randomUUID(), content: '按这个继续', attachments: [], replyTo: messageId });
    await s.processMain();
    assert.deepEqual(s.prepared, ['按这个继续']);
    assert.ok(s.contexts[0].includes(content));
  } finally { s.close(); }
});
