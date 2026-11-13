import { offlineActionOrigins } from './support.js';
import { inputModContext } from '../server/mod-store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, SendOptions, ContextAttachment, AskUserAnswerData, AskUserQuestionData, SessionState } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { readExecutionContext } from '../server/execution-context.js';
import { createRouter } from '../server/router.js';
import { Store, type CommandRow, type ConversationRow } from '../server/store.js';
import { testConfig } from './support.js';

const question: AskUserQuestionData = {
  questions: [{ question: '是否发送这封邮件？', multiSelect: false, options: [
    { label: '确认发送', description: '向张经理发送本周工作总结。' },
    { label: '取消发送', description: '保留草稿，暂不发送。' },
  ] }],
};
const confirm: AskUserAnswerData = { selections: { 0: [0] }, custom: {} };
const cancel: AskUserAnswerData = { selections: { 0: [1] }, custom: {} };

function fakeSession(sessionId: string, toolCallId: string, data = question) {
  const state: SessionState = {
    sessionId, turns: [], messages: [{ role: 'assistant', content: '', entry_id: randomUUID(),
      tool_calls: [{ id: toolCallId, name: 'AskUserQuestion', arguments: JSON.stringify(data), status: 'awaiting_answer' }] }],
    isStreaming: false, status: 'waiting_for_input', lastRun: null, mode: 'executing', connection: 'connected', errorMessage: null,
    askAnswers: {}, agentLoops: {}, activeCompaction: null, compactionPending: false, replay: null,
    queue: { session_id: sessionId, revision: 0, paused: false, pause_reason: null, items: [] }, viewerRole: 'owner', workflowRuns: {},
    nextBefore: null, loadingOlder: false, historyRevision: 0, timelineRevision: 0,
  };
  const calls: { content: unknown; options: SendOptions }[] = [];
  const stops: string[] = [];
  let accepted = true;
  const session = {
    getState: () => state,
    send: async (content: unknown, options: SendOptions) => {
      if (options.askUserAnswer && (state.status !== 'waiting_for_input' || !state.messages.some(message => message.tool_calls?.some(tool => tool.id === options.askUserAnswer!.tool_call_id && tool.status === 'awaiting_answer')))) return {status:'rejected',code:'no_pending_question',requestId:options.requestId};
      calls.push({ content, options });
      if (!accepted) return { status: 'unknown', requestId: options.requestId };
      if (!options.askUserAnswer) { if (!options.queueWhenRunning) state.status = 'running'; return {status:'accepted',requestId:options.requestId}; }
      const { tool_call_id, ...answer } = options.askUserAnswer as unknown as {tool_call_id:string} & AskUserAnswerData;
      state.askAnswers = { ...state.askAnswers, [tool_call_id!]: answer };
      state.status = 'running';
      return { status: 'accepted' };
    },
    getDelivery: async (requestId: string) => ({ requestId, status: 'not_found' }),
    stop: async () => { stops.push(sessionId); state.status = 'interrupted'; },
    dispose: () => {},
  } as unknown as AgentSession;
  return { session, state, calls, stops, rejectDelivery: () => { accepted = false; }, acceptDelivery: () => { accepted = true; } };
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-ask-user-question-'));
  const config = testConfig({ dataDir: directory });
  let store: Store;
  let engine: Engine;
  const sources = new Map<string, ReturnType<typeof fakeSession> & { sourceRequestId: string }>();
  const open = () => {
    store = new Store(directory, config);
    engine = new Engine(store, config); offlineActionOrigins(engine);
    engine.wake = () => {};
    engine.prepareMain = () => {};
    engine.modelSettings.sendOptions = async () => ({ model: 'test-model' });
    engine.blade.ensureConfiguration = async () => true;
    engine.blade.client = () => ({ sessions: { getRunResult: async (sessionId: string, runId: string) => {
      const source = [...sources].find(([conversationId]) => sessionId === `ba-${conversationId}`)?.[1];
      return ['answer-run', 'source-run'].includes(runId) && source && ['completed', 'failed', 'interrupted'].includes(source.state.status ?? '')
        ? { kind: 'run_end', run_id: runId, status: source.state.status } : null;
    }, getRequestEvidence: async (_sessionId: string, requestId: string) => { const source=[...sources.values()].find(source=>source.calls.some(call=>call.options.requestId===requestId)); return source ? {requestId,status:'consumed',executionId:'answer-run'} : {requestId,status:'not_found'}; } }, json: async (_method: string, path: string) => {
      const source = [...sources].find(([conversationId]) => path.includes(`ba-${conversationId}`))?.[1];
      return source ? [
        ...source.state.messages.filter(message => message.tool_calls?.length).map(message => ({ kind: 'message', input_request_id: source.sourceRequestId, input_run_id: 'source-run', message: { tool_calls: message.tool_calls!.map(tool => ({ id: tool.id })) } })),
        ...source.calls.map(call => ({kind:'message',client_request_id:call.options.requestId,input_run_id:'answer-run',message:{role:'user'}})),
        ...source.calls.flatMap(call => call.options.askUserAnswer ? [
          { kind: 'ask_user_answer', run_id: 'answer-run', data: { tool_call_id: call.options.askUserAnswer.tool_call_id } },
        ] : []),
      ] : [];
    } }) as any;
    engine.blade.connect = async conversationId => {
      const source = sources.get(conversationId);
      assert.ok(source, `不得连接其他来源会话：${conversationId}`);
      return source.session;
    };
    (engine as unknown as { readDeliveryHistory(owner: string, sessionId: string): Promise<unknown> }).readDeliveryHistory =
      (owner, sessionId) => engine.blade.client(owner).json('GET', `/api/sessions/${encodeURIComponent(sessionId)}/messages`);
    // These tests control messages; the real SDK/BA request projection is covered separately.
    (engine as unknown as { readRequestEvidence(owner: string, sessionId: string, requestId: string): Promise<unknown> }).readRequestEvidence = async (owner, sessionId, requestId) => {
      const entries = await (engine as unknown as { readDeliveryHistory(owner: string, sessionId: string): Promise<{ client_request_id?: string; input_run_id?: string; kind: string; message?: { role?: string } }[]> }).readDeliveryHistory(owner, sessionId);
      const input = entries.find(entry => entry.kind === 'message' && entry.message?.role === 'user' && entry.client_request_id === requestId);
      return input?.input_run_id ? { requestId, status: 'consumed', executionId: input.input_run_id } : { requestId, status: input ? 'unknown' : 'not_found' };
    };
  };
  open();
  for (const owner of ['alice', 'bob']) store!.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
  const caller = (owner: string | undefined = 'alice') => createRouter(engine).createCaller({ owner, engine });
  const cards = (owner = 'alice') => store.messages(owner).filter(message => message.askUserQuestion);
  return {
    get store() { return store!; }, get engine() { return engine!; }, caller, cards,
    async source(role: 'main' | 'worker' | 'assistant' = 'main', owner = 'alice', toolCallId: string = randomUUID(), data = question) {
      // Existing worker sessions may still have a pending native question; new workers run headless.
      const task = role === 'worker' ? engine.delegation.delegate(owner, { title: '发送工作总结', instruction: '起草后请用户确认' }) : null;
      const conversation = task
        ? store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!
        : role === 'assistant' ? store.createConversation(owner, '小 P', null, 'assistant') : store.main(owner);
      store.run("UPDATE commands SET status='sent' WHERE conversation_id=?", conversation.id);
      store.run("UPDATE conversations SET ba_id=?,status='waiting_for_input' WHERE id=?", `ba-${conversation.id}`, conversation.id);
      if (task) store.setTask(owner, task.id, 'waiting');
      const origin = store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid LIMIT 1', conversation.id)?.id
        ?? store.command(owner, conversation.id, role === 'worker' ? 'instruction' : 'user', { content: 'source question' });
      const sourceRequestId = randomUUID();
      store.run("UPDATE commands SET status='sent' WHERE id=?", origin);
      store.run("UPDATE activity_runs SET request_id=?,execution_id='source-run',status='waiting_for_input' WHERE command_id=?", sourceRequestId, origin);
      const source = { ...fakeSession(`ba-${conversation.id}`, toolCallId, data), conversation: store.conversation(conversation.id)!, toolCallId, sourceRequestId };
      sources.set(conversation.id, source);
      await engine.questions.sync(source.conversation, source.session);
      return source;
    },
    async sync(source: { conversation: ConversationRow; session: AgentSession }) {
      await engine.questions.sync(source.conversation, source.session);
    },
    async process(source: { conversation: ConversationRow }) {
      await (engine as unknown as { process(conversation: ConversationRow): Promise<void> }).process(store.conversation(source.conversation.id)!);
    },
    commands() { return store.all<CommandRow>("SELECT * FROM commands WHERE kind='answer' ORDER BY rowid"); },
    restart() { engine.close(); store.close(); open(); },
    close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('不再执行的角色只保留历史提问，不接收无法续接的原生回答', async () => {
  const s = setup();
  try {
    const source = await s.source(), card = s.cards()[0];
    s.store.run('UPDATE conversations SET role=? WHERE id=?', 'goal', source.conversation.id);
    assert.equal((await s.engine.questions.read('alice', card.id))?.status, 'closed');
    await assert.rejects(s.caller().answerQuestion({ messageId: card.id, answer: confirm }), /这个问题已结束/);
    assert.equal(s.commands().length, 0);
    assert.equal(source.calls.length, 0);
    assert.equal(s.store.question('alice', card.id)?.status, 'waiting', '保留原始历史，不伪造回答或删除记录');
  } finally { s.close(); }
});

test('原生提问从参数或工具结果恢复，重复同步不重复发布，普通 BA 输出不进入用户时间线', async () => {
  const s = setup();
  try {
    const main = await s.source();
    await s.sync(main);
    assert.equal(s.cards().length, 1);
    const card = s.cards()[0];
    assert.deepEqual(card.askUserQuestion?.questions, question.questions);
    assert.equal(card.askUserQuestion?.toolCallId, main.toolCallId);
    assert.equal(card.askUserQuestion?.status, 'waiting');
    assert.equal(card.askUserQuestion?.answer, null);
    const updated = { questions: [{ ...question.questions[0], question: '请确认发给张经理。' }] };
    const tool = main.state.messages[0].tool_calls![0];
    main.state.messages = [
      { ...main.state.messages[0], tool_calls: [{ ...tool, arguments: '{}', result: JSON.stringify(updated) }] },
      { role: 'assistant', content: '仅供 Debug 查看', entry_id: randomUUID() },
    ];
    await s.sync(main);
    assert.equal(s.cards()[0].id, card.id);
    assert.equal(s.store.messages('alice').length, 1);
    assert.deepEqual((await s.caller().question({ messageId: card.id }))?.questions, updated.questions);
  } finally { s.close(); }
});

test('展示与主动助理会话的内部提问及历史答案不发布到用户时间线', async () => {
  const s = setup();
  try {
    for (const role of ['display'] as const) {
      const conversation = s.store.createConversation('alice', role, null, role);
      const source = fakeSession(`ba-${role}`, `${role}-question`);
      s.engine.questions.sync(conversation, source.session);
      source.state.askAnswers = { [`${role}-question`]: confirm };
      source.state.messages = [{ ...source.state.messages[0], tool_calls: [{ ...source.state.messages[0].tool_calls![0], status: 'done' }] }];
      source.state.status = 'completed';
      s.engine.questions.sync(conversation, source.session);
    }
    assert.deepEqual(s.store.messages('alice'), []);
    assert.equal(s.store.all('SELECT message_id FROM ask_user_questions').length, 0);
    assert.equal(s.commands().length, 0);
  } finally { s.close(); }
});

test('主助手与任务历史提问的同名工具调用分别作答，答案通过 SDK 原生协议回到各自来源', async () => {
  const s = setup();
  try {
    const main = await s.source('main', 'alice', 'same-tool-call');
    const worker = await s.source('worker', 'alice', 'same-tool-call');
    assert.equal(s.cards().length, 2);
    const [mainCard, workerCard] = s.cards();
    const reply = await s.caller().answerQuestion({ messageId: workerCard.id, answer: cancel });
    assert.equal(reply.question.status, 'submitting');
    assert.deepEqual(reply.question.answer, cancel);
    assert.equal(s.store.message('alice', reply.messageId).reply_to, workerCard.id);
    assert.equal(s.commands()[0].conversation_id, worker.conversation.id);
    await s.process(worker);
    assert.equal(main.calls.length, 0);
    assert.equal(worker.calls.length, 1);
    assert.ok(String(worker.calls[0].content).includes('是否发送这封邮件？'));
    assert.ok(String(worker.calls[0].content).includes('取消发送'));
    assert.deepEqual(worker.calls[0].options.askUserAnswer, { tool_call_id: worker.toolCallId, ...cancel });
    assert.equal((await s.caller().question({ messageId: workerCard.id }))?.status, 'answered');
    assert.equal((await s.caller().question({ messageId: mainCard.id }))?.status, 'waiting');

    await s.caller().answerQuestion({ messageId: mainCard.id, answer: confirm });
    await s.process(main);
    assert.deepEqual(main.calls[0].options.askUserAnswer, { tool_call_id: main.toolCallId, ...confirm });
    assert.equal(s.commands().filter(command => command.status === 'sent').length, 2);
  } finally { s.close(); }
});

test('多问题的多选、自定义回答和补充说明完整保留到原生答案', async () => {
  const s = setup();
  try {
    const data: AskUserQuestionData = { questions: [
      { question: '需要交付哪些材料？', multiSelect: true, options: [
        { label: 'Word 报告', description: '可编辑的详细报告' },
        { label: '演示文稿', description: '面向管理层汇报' },
      ] },
      { question: '什么时候交付？', options: [
        { label: '今天', description: '' }, { label: '明天', description: '' },
      ] },
    ] };
    const source = await s.source('worker', 'alice', randomUUID(), data);
    const answer: AskUserAnswerData = { selections: { 0: [0, 1] }, custom: { 1: '下周一上午' }, note: '报告附上完整数据来源。' };
    const card = s.cards()[0];
    await s.caller().answerQuestion({ messageId: card.id, answer });
    await s.process(source);
    assert.deepEqual(source.calls[0].options.askUserAnswer, { tool_call_id: source.toolCallId, ...answer });
    for (const text of ['Word 报告', '演示文稿', '下周一上午', answer.note!]) assert.ok(String(source.calls[0].content).includes(text));
    assert.deepEqual((await s.caller().question({ messageId: card.id }))?.answer, answer);
  } finally { s.close(); }
});

test('重复答案复用同一用户回复，不同答案拒绝覆盖，失败入队回滚消息与卡片状态', async () => {
  const s = setup();
  try {
    const source = await s.source();
    const card = s.cards()[0];
    const originalCommand = s.store.command;
    s.store.command = () => { throw new Error('模拟入队失败'); };
    await assert.rejects(s.caller().answerQuestion({ messageId: card.id, answer: confirm }), /模拟入队失败/);
    s.store.command = originalCommand;
    assert.equal(s.store.messages('alice').length, 1);
    assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'waiting');
    assert.equal(s.commands().length, 0);

    const first = await s.caller().answerQuestion({ messageId: card.id, answer: confirm });
    const again = await s.caller().answerQuestion({ messageId: card.id, answer: confirm });
    assert.equal(first.messageId, again.messageId);
    await assert.rejects(s.caller().answerQuestion({ messageId: card.id, answer: cancel }), { code: 'CONFLICT' });
    await s.process(source);
    assert.equal((await s.caller().answerQuestion({ messageId: card.id, answer: confirm })).messageId, first.messageId);
    assert.equal(s.commands().length, 1);
    assert.equal(s.store.messages('alice').filter(message => message.role === 'user').length, 1);
    assert.equal(source.calls.length, 1);
  } finally { s.close(); }
});

test('未登录和跨用户不能查询或回答卡片，无效选项不会写入用户回复', async () => {
  const s = setup();
  try {
    await s.source();
    const card = s.cards()[0];
    const anonymous = createRouter(s.engine).createCaller({ engine: s.engine });
    await assert.rejects(anonymous.question({ messageId: card.id }), { code: 'UNAUTHORIZED' });
    await assert.rejects(anonymous.answerQuestion({ messageId: card.id, answer: confirm }), { code: 'UNAUTHORIZED' });
    assert.equal(await s.caller('bob').question({ messageId: card.id }), null);
    await assert.rejects(s.caller('bob').answerQuestion({ messageId: card.id, answer: confirm }), { code: 'NOT_FOUND' });
    await assert.rejects(s.caller().answerQuestion({ messageId: card.id, answer: { selections: { 0: [99] }, custom: {} } }), { code: 'BAD_REQUEST' });
    assert.equal(s.commands().length, 0);
    assert.equal(s.store.messages('alice').length, 1);
    assert.equal(s.store.messages('bob').length, 0);
  } finally { s.close(); }
});

test('重启保留待回答和已提交卡片，SDK 历史答案恢复后不再开放作答', async () => {
  const s = setup();
  try {
    const main = await s.source();
    const worker = await s.source('worker');
    const [waiting, submitted] = s.cards();
    const reply = await s.caller().answerQuestion({ messageId: submitted.id, answer: cancel });
    s.restart();
    assert.equal((await s.caller().question({ messageId: waiting.id }))?.status, 'waiting');
    assert.equal((await s.caller().question({ messageId: submitted.id }))?.status, 'submitting');
    await s.process(worker);
    await s.sync(worker);
    assert.equal((await s.caller().question({ messageId: submitted.id }))?.status, 'answered');
    assert.equal((await s.caller().answerQuestion({ messageId: submitted.id, answer: cancel })).messageId, reply.messageId);

    main.state.askAnswers = { ...main.state.askAnswers, [main.toolCallId]: confirm };
    main.state.messages = [{ ...main.state.messages[0], tool_calls: [{ ...main.state.messages[0].tool_calls![0], status: 'done' }] }];
    await s.sync(main);
    const recovered = await s.caller().question({ messageId: waiting.id });
    assert.equal(recovered?.status, 'answered');
    assert.deepEqual(recovered?.answer, confirm);
    await assert.rejects(s.caller().answerQuestion({ messageId: waiting.id, answer: cancel }), { code: 'CONFLICT' });
    assert.equal(s.cards().length, 2);
    assert.equal(s.commands().length, 1);
  } finally { s.close(); }
});

test('BA 取消任务提问关闭卡片，投递失败重试同一答案且不会另造用户回复', async () => {
  const s = setup();
  try {
    const main = await s.source('worker');
    const worker = await s.source('worker');
    const [closed, retry] = s.cards();
    main.state.messages = [{ ...main.state.messages[0], tool_calls: [{ ...main.state.messages[0].tool_calls![0], status: 'cancelled' }] }];
    main.state.status = 'interrupted';
    await s.sync(main);
    assert.equal((await s.caller().question({ messageId: closed.id }))?.status, 'closed');
    await assert.rejects(s.caller().answerQuestion({ messageId: closed.id, answer: confirm }), { code: 'CONFLICT' });

    const reply = await s.caller().answerQuestion({ messageId: retry.id, answer: confirm });
    worker.rejectDelivery();
    await assert.rejects(s.process(worker));
    assert.notEqual(s.commands()[0].status, 'sent');
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'pending');
    worker.acceptDelivery();
    await s.process(worker);
    assert.equal(s.commands()[0].status, 'sent');
    assert.equal(worker.calls.length, 2);
    assert.deepEqual(worker.calls[0].options.askUserAnswer, worker.calls[1].options.askUserAnswer);
    assert.equal(s.store.messages('alice').filter(message => message.role === 'user').length, 1);
    assert.equal((await s.caller().question({ messageId: retry.id }))?.status, 'answered');
  } finally { s.close(); }
});

test('显式文字引用使用原生答案并回到提问来源，重复发送不重复排队', async () => {
  const s = setup();
  try {
    const main = await s.source();
    const worker = await s.source('worker');
    const [mainCard, workerCard] = s.cards();
    const first = { requestId: randomUUID(), content: '先修改主题再发送', attachments: [], replyTo: mainCard.id };
    const reply = await s.caller().send(first);
    assert.equal((await s.caller().send(first)).messageId, reply.messageId);
    assert.equal(s.commands()[0].conversation_id, main.conversation.id);
    await s.process(main);
    assert.deepEqual(main.calls[0].options.askUserAnswer, { tool_call_id: main.toolCallId, selections: {}, custom: { 0: first.content } });

    const second = { requestId: randomUUID(), content: '取消，保留草稿', attachments: [], replyTo: workerCard.id };
    await s.caller().send(second);
    assert.equal(s.commands()[1].conversation_id, worker.conversation.id);
    await s.process(worker);
    assert.deepEqual(worker.calls[0].options.askUserAnswer, { tool_call_id: worker.toolCallId, selections: {}, custom: { 0: second.content } });
    assert.equal((await s.caller().question({ messageId: workerCard.id }))?.status, 'answered');
    assert.equal(s.commands().length, 2);
    assert.equal(s.store.all<CommandRow>("SELECT * FROM commands WHERE kind='user' AND json_extract(payload,'$.content')!='source question'").length, 0);
  } finally { s.close(); }
});

test('停止提问任务关闭卡片，尚未投递的答案取消且不会交给其他会话执行', async () => {
  const s = setup();
  try {
    const waiting = await s.source('worker');
    const submitting = await s.source('worker');
    const [waitingCard, submittingCard] = s.cards();
    const reply = await s.caller().answerQuestion({ messageId: submittingCard.id, answer: confirm });
    for (const source of [waiting, submitting]) {
      s.engine.delegation.stop('alice', source.conversation.task_id!);
      await s.process(source);
      assert.equal(source.stops.length, 1);
      assert.equal(source.calls.length, 0);
      assert.equal(s.store.task('alice', source.conversation.task_id!)?.status, 'stopped');
    }
    for (const card of [waitingCard, submittingCard]) {
      assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'closed');
      await assert.rejects(s.caller().answerQuestion({ messageId: card.id, answer: cancel }), { code: 'CONFLICT' });
    }
    assert.equal(s.commands().length, 1);
    assert.equal(s.commands()[0].status, 'cancelled');
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'failed');
  } finally { s.close(); }
});

test('回答投递等待回执期间停止任务，接收成功不会覆盖停止请求', async () => {
  const s = setup();
  try {
    const source = await s.source('worker');
    const card = s.cards()[0];
    await s.caller().answerQuestion({ messageId: card.id, answer: confirm });
    const originalSend = source.session.send.bind(source.session);
    let enter!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { finish = resolve; });
    source.session.send = async (content, options) => {
      enter();
      await released;
      return originalSend(content, options);
    };
    const processing = s.process(source);
    await entered;
    s.engine.delegation.stop('alice', source.conversation.task_id!);
    assert.equal(s.store.task('alice', source.conversation.task_id!)?.status, 'stopping');
    finish();
    await processing;
    assert.equal(s.store.task('alice', source.conversation.task_id!)?.status, 'stopping');
    await s.process(source);
    assert.equal(s.store.task('alice', source.conversation.task_id!)?.status, 'stopped');
    assert.equal(source.stops.length, 1);
    assert.equal(source.calls.length, 1);
  } finally { s.close(); }
});

test('SDK 取消正在提交的问题时，状态同步同时关闭卡片并标记未投递回复失败', async () => {
  const s = setup();
  try {
    const source = await s.source('worker');
    const card = s.cards()[0];
    const reply = await s.caller().answerQuestion({ messageId: card.id, answer: confirm });
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'pending');
    const cursor = s.store.cursor('alice');
    source.state.messages = [{ ...source.state.messages[0], tool_calls: [{ ...source.state.messages[0].tool_calls![0], status: 'cancelled' }] }];
    source.state.status = 'interrupted';
    await s.sync(source);
    assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'closed');
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'failed');
    assert.ok(s.store.cursor('alice') > cursor);
    assert.equal(source.calls.length, 0);
    await s.process(source);
    assert.equal(s.commands()[0].status, 'cancelled');
    assert.equal(source.calls.length, 0);
  } finally { s.close(); }
});

test('SDK 回执未返回时的乐观答案不提前结算卡片，发送失败回滚后保留原答案等待核对', async () => {
  const s = setup();
  try {
    const source = await s.source('worker');
    const card = s.cards()[0];
    const reply = await s.caller().answerQuestion({ messageId: card.id, answer: confirm });
    let enter!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { finish = resolve; });
    source.session.send = async (_content, options) => {
      assert.deepEqual(options?.askUserAnswer, { tool_call_id: source.toolCallId, ...confirm });
      const previous = source.state.askAnswers;
      source.state.askAnswers = { ...previous, [source.toolCallId]: confirm };
      enter();
      await released;
      source.state.askAnswers = { ...previous };
      return {status:'unknown',requestId:options?.requestId ?? 'answer',message:'回答待确认'};
    };
    const processing = s.process(source);
    const rejected = assert.rejects(processing, /待确认/);
    await entered;
    await s.sync(source);
    assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'submitting');
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'pending');
    assert.equal(s.store.messages('alice').filter(message => message.role === 'user').length, 1);
    finish();
    await rejected;
    await s.sync(source);
    const pending = await s.caller().question({ messageId: card.id });
    assert.equal(pending?.status, 'submitting');
    assert.deepEqual(pending?.answer, confirm);
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'pending');
    assert.equal(s.commands()[0].status, 'pending');
    assert.deepEqual(source.state.askAnswers, {});
    assert.equal((await s.caller().answerQuestion({ messageId: card.id, answer: confirm })).messageId, reply.messageId);
    await assert.rejects(s.caller().answerQuestion({ messageId: card.id, answer: cancel }), { code: 'CONFLICT' });
    assert.equal(s.commands().length, 1);
  } finally { s.close(); }
});


test('普通消息不自动回答任何问题，不添加引用，发送重试不改变归属', async () => {
  const s = setup();
  try {
    await s.source();
    await s.source('worker');
    const input = { requestId: randomUUID(), content: '另外帮我查一下明天的天气', attachments: [] };
    const reply = await s.caller().send(input);
    assert.equal((await s.caller().send(input)).messageId, reply.messageId);
    assert.equal(s.store.message('alice', reply.messageId).reply_to, null);
    assert.equal(s.commands().length, 0);
    assert.ok(s.cards().every(card => card.askUserQuestion?.status === 'waiting'));
    assert.equal(s.store.all<CommandRow>("SELECT * FROM commands WHERE kind='user' AND json_extract(payload,'$.content')!='source question'").length, 1);
  } finally { s.close(); }
});

for (const kind of ['instruction', 'result'] as const) test(`${kind}将等待和解除原生暂停意图交给BA，不由PA停止或扣留`, async () => {
 const s=setup();try{
  const main=await s.source();const card=s.cards()[0];
  const id=s.store.command('alice',main.conversation.id,kind,{content:'组织事件'});
  await s.process(main);
  assert.equal(main.stops.length,0);assert.equal(main.calls.length,1);
  assert.equal(main.calls[0].options.queueWhenRunning,true);assert.equal(main.calls[0].options.releaseNativeWait,true);
  assert.equal(main.calls[0].options.askUserAnswer,undefined);
  assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?',id)?.status,'sent');
  assert.equal(s.store.question('alice',card.id)?.status,'waiting');
 }finally{s.close();}
});

test('问题答案与后台事件都交BA准入，各自保持原请求和产品意图',async()=>{
 const s=setup();try{const main=await s.source();const event=s.store.command('alice',main.conversation.id,'instruction',{content:'事件'});await s.caller().answerQuestion({messageId:s.cards()[0].id,answer:confirm});await s.process(main);assert.equal(main.calls.length,2);assert.equal(main.calls.find(c=>c.options.askUserAnswer)?.options.askUserAnswer?.tool_call_id,main.toolCallId);assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?',event)?.status,'sent');assert.equal(s.cards()[0].askUserQuestion?.status,'answered');}finally{s.close();}
});

test('普通消息后未答问题保留，先答第二题再答旧题，重启及后续发言不丢失带引用的回答', async () => {
  const s = setup();
  try {
    const main = await s.source();
    const first = s.cards()[0];
    const prepared: string[] = [];

    const nativeSend=main.session.send.bind(main.session);
    main.session.send = async (content, options = {}) => { if(options.askUserAnswer)return nativeSend(content,options); const request = {content,options,requestId:options.requestId!};
      prepared.push(request.content as string);
      main.state.status = 'running'; main.state.isStreaming = true;
      return { status: 'accepted', requestId: request.requestId };
    };
    main.session.getDelivery = async requestId => ({ status: 'unknown', requestId });
    await s.caller().send({ requestId: randomUUID(), content: '另外聊一件事', attachments: [] });
    // Stop is asynchronous in the real platform: its ACK does not change SDK state.
    main.session.stop = async () => { main.stops.push(main.state.sessionId); return { status: 'stopping' }; };
    await s.process(main);
    assert.equal(prepared.length, 1);
    assert.equal(s.store.get<{ status: string }>("SELECT status FROM commands WHERE kind='user' AND json_extract(payload,'$.content')='另外聊一件事'")?.status, 'sent');
    // The platform must publish an interrupted outcome before PA can submit normally.
    main.state.status = 'interrupted';
    await s.sync(main);
    assert.equal((await s.caller().question({ messageId: first.id }))?.status, 'waiting');
    main.state.messages = [{ ...main.state.messages[0], tool_calls: [{ ...main.state.messages[0].tool_calls![0], status: 'cancelled' }] }];
    await s.process(main);
    assert.equal(prepared[0], '另外聊一件事');
    assert.equal((await s.caller().question({ messageId: first.id }))?.status, 'waiting');

    const secondTool = randomUUID();
    main.state.messages = [...main.state.messages, { role: 'assistant', content: '', entry_id: randomUUID(), tool_calls: [{ id: secondTool, name: 'AskUserQuestion', arguments: JSON.stringify({ questions: [{ ...question.questions[0], question: '第二个问题，要预约会议吗？' }] }), status: 'awaiting_answer' }] }];
    main.state.status = 'waiting_for_input'; main.state.isStreaming = false;
    await s.sync(main);
    const second = s.cards()[1];
    const secondReply = await s.caller().answerQuestion({ messageId: second.id, answer: cancel });
    await s.process(main);
    assert.equal((await s.caller().question({ messageId: second.id }))?.status, 'answered');
    assert.equal((await s.caller().question({ messageId: first.id }))?.status, 'waiting');
    assert.equal(s.store.message('alice', secondReply.messageId).reply_to, second.id);
    assert.equal(main.calls[0].options.askUserAnswer?.tool_call_id, secondTool);

    const firstReply = await s.caller().answerQuestion({ messageId: first.id, answer: confirm });
    await s.process(main); // Convert the old answer to a same-conversation follow-up.
    s.restart();
    await s.caller().send({ requestId: randomUUID(), content: '再加一件事', attachments: [] });
    await s.process(main);
    const oldAnswer = prepared.find(text => text.includes('确认发送'))!;
    assert.match(oldAnswer, /是否发送这封邮件/);
    const oldContext = JSON.parse(s.store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?", firstReply.messageId)!.payload).contextAttachments.find((c: ContextAttachment) => c.id === 'pa:input-interface');
    assert.equal(oldContext.data.quotedMessageId, first.id);
    assert.equal(s.store.message('alice', firstReply.messageId).reply_to, first.id);
    assert.equal((await s.caller().question({ messageId: first.id }))?.status, 'submitting');(s.engine as any).readRequestEvidence=async()=>({status:'consumed',executionId:'answer-run'});await s.process(main);
    assert.equal((await s.caller().question({ messageId: first.id }))?.status, 'answered');
    const snapshot = await s.caller().snapshot();
    const history = await s.caller().history({ before: Number.MAX_SAFE_INTEGER });
    for (const messages of [snapshot.messages, history]) {
      assert.equal(messages.find(message => message.id === first.id)?.askUserQuestion?.status, 'answered');
      assert.equal(messages.find(message => message.id === firstReply.messageId)?.replyTo, first.id);
      assert.equal(messages.find(message => message.id === secondReply.messageId)?.replyTo, second.id);
    }
    assert.equal(main.calls.length, 1, '旧题不能冒充当前原生问题的回答');
    assert.equal(s.store.messages('alice').filter(message => message.replyTo === first.id).length, 1);
    assert.equal((await s.caller().answerQuestion({ messageId: first.id, answer: confirm })).messageId, firstReply.messageId);
  } finally { s.close(); }
});


test('旧问题回答投递失败后重启复用原请求，只在接收确认后结算卡片', async () => {
  const s = setup();
  try {
    const main = await s.source();
    const card = s.cards()[0];
    main.state.messages = [{ ...main.state.messages[0], tool_calls: [{ ...main.state.messages[0].tool_calls![0], status: 'cancelled' }] }];
    main.state.status = 'interrupted';
    await s.sync(main);
    const reply = await s.caller().answerQuestion({ messageId: card.id, answer: confirm });
    const requests: string[] = [];

    let lost = true;
    main.session.send = async (content, options = {}) => { const request = {content,options,requestId:options.requestId!};
      if(options.askUserAnswer)return {status:'rejected',code:'no_pending_question',requestId:options.requestId!};
      requests.push(request.requestId);
      if (lost) throw new Error('回执丢失');
      main.state.status = 'running'; main.state.isStreaming = true;
      return { status: 'accepted', requestId: request.requestId };
    };
    main.session.getDelivery = async requestId => ({ status: 'unknown', requestId });
    await s.process(main); // Convert the old answer into a quoted user input.
    await assert.rejects(s.process(main), /确认|回执/);
    assert.equal(requests.length, 1);
    assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'submitting');
    s.restart(); lost = false;
    main.session.getDelivery = async requestId => ({ status: 'not_found', requestId });
    await s.process(main);
    assert.equal(requests.length, 2);
    assert.equal(requests[0], requests[1]);
    assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'submitting', 'ACK只证明接收');
    (s.engine as any).readRequestEvidence=async()=>({status:'consumed',executionId:'answer-run'});await s.process(main);
    assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'answered');
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'sent');
    assert.equal(s.store.messages('alice').filter(message => message.replyTo === card.id).length, 1);
  } finally { s.close(); }
});


test('旧问题回答按生产者请求归回原活动，不归最近活动或同执行的其他输入', async () => {
  const s = setup();
  try {
    const main = await s.source();
    const card = s.cards()[0];
    const original = s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_runs WHERE request_id=?',main.sourceRequestId)!;
    const unrelated = s.store.command('alice',main.conversation.id,'user',{content:'unrelated'});
    s.store.run("UPDATE commands SET status='sent' WHERE id=?",unrelated);
    s.store.run("UPDATE activity_runs SET request_id='other-input',execution_id='source-run',status='completed' WHERE command_id=?",unrelated);
    assert.notEqual(s.store.ledger.run(unrelated)!.activity_id,original.activity_id);
    main.state.status='interrupted';
    const reply=await s.caller().answerQuestion({messageId:card.id,answer:confirm});
    const command=s.commands()[0];
    assert.equal(s.store.ledger.run(command.id)!.activity_id,original.activity_id);
    await s.engine.questions.deliver(command,main.session);
    assert.equal(s.store.ledger.run(command.id)!.activity_id,original.activity_id);
    assert.equal(s.store.message('alice',reply.messageId).reply_to,card.id);
  } finally {s.close();}
});


test('读取问题活动来源期间停止任务，不再入队答案', async () => {
  const s=setup();
  let release!:()=>void;
  try {
    const worker=await s.source('worker');const card=s.cards()[0];
    const client=s.engine.blade.client('alice');const json=client.json.bind(client);
    let entered!:()=>void;const ready=new Promise<void>(resolve=>{entered=resolve});
    const gate=new Promise<void>(resolve=>{release=resolve});
    client.json=(async (...args: Parameters<typeof client.json>)=>{entered();await gate;return json(...args)}) as typeof client.json;
    s.engine.blade.client=()=>client;
    const answering=s.caller().answerQuestion({messageId:card.id,answer:confirm});
    await ready;
    s.engine.delegation.stop('alice',worker.conversation.task_id!);
    release();
    await assert.rejects(answering,{code:'CONFLICT'});
    assert.equal(s.commands().length,0);
  } finally {release?.();s.close()}
});


test('更早入队的内部回执不阻塞用户对当前原生问题的回答', async () => {
  const s=setup();
  try {
    const main=await s.source();const card=s.cards()[0];
    const receipt=s.store.command('alice',main.conversation.id,'result',{content:'background receipt'});
    await s.caller().answerQuestion({messageId:card.id,answer:confirm});
    await s.process(main);
    assert.equal(main.calls.find(c=>c.options.askUserAnswer)?.options.askUserAnswer?.tool_call_id,main.toolCallId);
    assert.equal((await s.caller().question({messageId:card.id}))?.status,'answered');
    assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',receipt)?.status,'sent');
  } finally {s.close();}
});

for (const entry of ['text', 'card'] as const) for (const native of [true, false]) {
  test(`问题回答保留当前设备和来源路由：${entry}/${native ? 'native' : 'followup'}`, async () => {
    const s = setup();
    try {
      const source = await s.source();
      const origin=s.store.get<CommandRow>('SELECT c.* FROM commands c JOIN activity_runs r ON r.command_id=c.id WHERE r.request_id=?',source.sourceRequestId)!;
      const schedule=s.engine.schedules.create('alice',{title:'定时工作确认',instruction:'核对后执行',cron:'0 9 * * *'}),scheduleRunId=randomUUID();
      s.store.run("INSERT INTO schedule_runs(id,owner,schedule_id,scheduled_at,script,status,command_id) VALUES(?,'alice',?,?,'','dispatched',?)",scheduleRunId,schedule.id,new Date().toISOString(),origin.id);
      s.store.run('UPDATE activity_runs SET schedule_run_id=? WHERE command_id=?',scheduleRunId,origin.id);
      const card = s.cards()[0];
      const client = s.engine.blade.client('alice');
      s.engine.blade.client = () => ({ ...client, computers: { listAccount: async () => ({ computers: [{ id: 'new-pc', hostname: 'NEW-PC', os: 'windows', label: '新电脑', online: true }] }) } }) as any;
      if (!native) {
        source.state.messages = [{ ...source.state.messages[0], tool_calls: [{ ...source.state.messages[0].tool_calls![0], status: 'cancelled' }] }];
        source.state.status = 'interrupted';
        await s.sync(source);
      }
      const device = { hostname: 'NEW-PC', os: 'windows' as const, arch: 'x64' };
      const reply = entry === 'text'
        ? await s.caller().send({ requestId: randomUUID(), content: '就在这台电脑执行', replyTo: card.id, device, timeZone: 'Asia/Shanghai' })
        : await s.caller().answerQuestion({ messageId: card.id, answer: { selections: {}, custom: { 0: '就在这台电脑执行' } }, device, timeZone: 'Asia/Shanghai' });
      const command = s.commands()[0];
      const commandPayload = JSON.parse(command.payload);
      const context = commandPayload.contextAttachments;
      assert.equal(s.engine.schedules.forCommand('alice',command.id)?.id,scheduleRunId,'原生回答与旧卡片跟进保留原定时执行');
      assert.equal(context[0].data.computer.id, 'new-pc');
      assert.equal(commandPayload.timeZone, 'Asia/Shanghai');
      assert.equal(typeof commandPayload.receivedAt, 'string');
      assert.equal(context.some((item: ContextAttachment) => item.id === 'pa:input-time'), false);
      assert.equal(context.some((item:ContextAttachment)=>['pa:input-interface','pa:current-matters','pa:user-memory','pa:ui-events'].includes(item.id)),false,'原生答案不重采环境；旧卡片成为新输入后才收集');
      assert.equal(command.conversation_id, source.conversation.id);
      const delegated = s.store.ledger.source.run({ activityId: s.store.ledger.run(command.id)!.activity_id, commandId: command.id }, () => s.engine.delegation.delegate('alice', { title: '操作', instruction: '执行' }));
      const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', delegated.id)!;
      const workerPayload = JSON.parse(s.store.get<CommandRow>('SELECT * FROM commands WHERE conversation_id=?', worker.id)!.payload);
      assert.equal(s.engine.schedules.forCommand('alice',s.store.get<CommandRow>('SELECT * FROM commands WHERE conversation_id=?',worker.id)!.id)?.id,scheduleRunId,'回答后的委派继承具体执行');
      assert.equal(workerPayload.timeZone, 'Asia/Shanghai');
      assert.equal(workerPayload.receivedAt, commandPayload.receivedAt);
      assert.deepEqual(new Map(workerPayload.contextAttachments.map((item: ContextAttachment) => [item.id,item])), new Map([...context.filter((item: ContextAttachment) => item.id !== 'pa:user-memory' && item.id !== 'pa:current-matters' && item.id !== 'pa:input-interface'), ...(inputModContext(context) ? [inputModContext(context)!] : [])].map((item: ContextAttachment) => [item.id,item])));
      let sentContext: ContextAttachment[] | undefined;
      let sentOptions: Record<string, unknown> | undefined;
      if (!native) {
        source.session.getDelivery = async requestId => ({ status: 'unknown', requestId });

        source.session.send = async (content, options = {}) => { const request = {content,options,requestId:options.requestId!}; if(options.askUserAnswer)return {status:'rejected',code:'no_pending_question',requestId:options.requestId!}; sentOptions = request.options as Record<string, unknown>; sentContext = request.options.contextAttachments; source.state.status = 'running'; source.state.isStreaming = true; return { status: 'accepted', requestId: request.requestId }; };
      }
      await s.process(source);
      if (native) { assert.equal(source.calls[0].options.timeZone, 'Asia/Shanghai'); assert.equal(source.calls[0].options.receivedAt, commandPayload.receivedAt); assert.deepEqual(source.calls[0].options.contextAttachments?.filter((c:ContextAttachment)=>!['pa:ui-events','pa:whiteboard','pa:input-time'].includes(c.id)), context); }
      else { await s.process(source); assert.equal(sentOptions?.timeZone, 'Asia/Shanghai'); assert.equal(sentOptions?.receivedAt, commandPayload.receivedAt); for(const item of context) assert.ok(sentContext?.some(next=>JSON.stringify(item)===JSON.stringify(next))); const current=s.store.conversation(source.conversation.id)!; const dynamic=await readExecutionContext(s.store,s.engine.schedules,current,{commandId:command.id},{sessionId:current.ba_id!,requestId:command.id,signal:new AbortController().signal}); assert.match(dynamic.find(c=>c.id==='pa:current-matters')!.content,new RegExp(delegated.id)); }
      assert.equal(s.store.message('alice', reply.messageId).reply_to, card.id);
      if(!native){ assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'submitting');(s.engine as any).readRequestEvidence=async()=>({status:'consumed',executionId:'answer-run'});await s.process(source); }
      assert.equal((await s.caller().question({ messageId: card.id }))?.status, 'answered');
    } finally { s.close(); }
  });
}

 test('后台事件在管家处理用户要求时保留入队，不接管当前活动', async () => {
  const s=setup();
  try {
    const main=await s.source();
    main.state.status='running'; main.state.isStreaming=true;
    const event=s.store.command('alice',main.conversation.id,'instruction',{content:'产品交付有新反馈'});
    await s.process(main);
    assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',event)!.status,'sent');
    assert.equal(main.calls.length,1);assert.equal(main.calls[0].options.queueWhenRunning,true);assert.equal(main.stops.length,0);
  }finally{s.close();}
 });

test('压缩期间已 ACK 但未消费的用户输入，恢复原生等待后仍优先接续且不重新投递',async()=>{
 const s=setup();try{
  const main=await s.source();
  const prepared={sessionId:main.state.sessionId,requestId:'accepted-during-compaction',content:'青禾这笔先不管了',options:{queueWhenRunning:false}};
  const command=s.store.command('alice',main.conversation.id,'user',{content:prepared.content,prepared});
  s.store.ledger.prepare(command,prepared.requestId);s.store.run("UPDATE commands SET status='sent' WHERE id=?",command);
  let consumed=false;const stops:string[]=[];
  main.session.getDelivery=async requestId=>({requestId,status:'accepted',queueStatus:requestId===prepared.requestId&&!consumed?'pending':'consumed',executionId:requestId===prepared.requestId?(consumed?'next-run':null):'source-run'});
  main.session.stop=async executionId=>{stops.push(executionId!);main.state.status='interrupted';return{status:'stopped'};};
  await s.process(main);
  assert.deepEqual(stops,[]);
  assert.equal(s.store.ledger.run(command)?.execution_id,null);
  assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?',command)?.status,'sent');
  consumed=true;(s.engine as any).readRequestEvidence=async(_owner:string,_sid:string,requestId:string)=>requestId===prepared.requestId?{status:'consumed',executionId:'next-run'}:{status:'not_found'};await s.process(main);
  assert.equal(s.store.ledger.run(command)?.execution_id,'next-run');
  assert.deepEqual(JSON.parse(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?',command)!.payload).prepared,prepared);
 }finally{s.close();}
});


test('native answer retains the exact question-producing command instead of unrelated history', async () => {
 const s=setup();try {
  const source=await s.source('main','alice','origin-question');
  const questionCommand=s.store.get<{command_id:string}>('SELECT command_id FROM activity_runs WHERE conversation_id=? AND request_id=?',source.conversation.id,source.sourceRequestId)!.command_id;
  s.engine.blade.executionOrigins=async(_owner,sessionId,executionId)=>{
   assert.equal(sessionId,source.conversation.ba_id);assert.equal(executionId,'source-run');
   return s.store.origins.snapshots('alice',questionCommand);
  };
  const unrelated=s.store.command('alice',source.conversation.id,'instruction',{content:'unrelated background'});
  s.store.run("UPDATE commands SET status='sent' WHERE id=?",unrelated);
  await s.caller().answerQuestion({messageId:s.cards()[0].id,answer:confirm});
  const answer=s.commands()[0];
  assert.equal(JSON.parse(answer.payload).questionCommandId,questionCommand);
  assert.deepEqual(s.store.origins.triggers('alice',answer.id),s.store.origins.triggers('alice',questionCommand));
 }finally{s.close()}
});

test('独立助理的原生提问在重启后回到原会话，答案不重采名字且不进入主时间线', async () => {
  const s=setup();
  try {
    const main=await s.source('main','alice','same-tool-call');
    const helper=await s.source('assistant','alice','same-tool-call');
    const card=s.store.messages('alice',undefined,100,helper.conversation.id)[0];
    assert.equal(s.cards().length,1);
    s.store.run('UPDATE conversations SET title=? WHERE id=?','小 P 新名字',helper.conversation.id);
    s.restart();
    const reply=await s.caller().answerQuestion({messageId:card.id,answer:confirm});
    await s.process(helper);
    assert.equal(main.calls.length,0);assert.equal(helper.calls.length,1);
    const contexts=helper.calls[0].options.contextAttachments!;
    assert.equal(contexts.some(c=>c.id==='pa:assistant-identity'),false,'名称由原执行已冻结的Context保留');
    assert.equal(contexts.some(c=>c.id==='pa:user-memory'||c.id==='pa:current-matters'),false);
    assert.equal(s.store.message('alice',reply.messageId).source,helper.conversation.id);
    assert.equal(s.store.messages('alice').some(m=>m.id===reply.messageId),false);
    assert.equal((await s.caller().question({messageId:card.id}))?.status,'answered');
  }finally{s.close();}
});


test('独立助理补授权后的继续指令先释放原生提问等待，保留卡片并等待持久终态',async()=>{
  const s=setup();
  try{
    const helper=await s.source('assistant');
    const command=s.store.command('alice',helper.conversation.id,'instruction',{content:'用户已完成补充授权，继续原工作'});
    await s.process(helper);
    assert.deepEqual(helper.stops,[]);assert.equal(helper.calls[0].options.releaseNativeWait,true);assert.equal(helper.calls[0].options.queueWhenRunning,true);
    assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',command)?.status,'sent');
    assert.equal(s.store.messages('alice',undefined,100,helper.conversation.id)[0].askUserQuestion?.status,'waiting');
  }finally{s.close();}
});
