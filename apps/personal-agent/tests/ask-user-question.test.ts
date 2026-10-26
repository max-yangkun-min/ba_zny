import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, AskUserAnswerData, AskUserQuestionData, SessionState } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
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
  const calls: { content: unknown; options: { askUserAnswer?: { tool_call_id: string } & AskUserAnswerData } }[] = [];
  const stops: string[] = [];
  let accepted = true;
  const session = {
    getState: () => state,
    send: async (content: unknown, options: { askUserAnswer?: { tool_call_id: string } & AskUserAnswerData }) => {
      calls.push({ content, options });
      if (!accepted) return false;
      assert.ok(options.askUserAnswer, '回答必须携带 SDK 原生 askUserAnswer');
      const { tool_call_id, ...answer } = options.askUserAnswer;
      state.askAnswers = { ...state.askAnswers, [tool_call_id]: answer };
      state.status = 'running';
      return true;
    },
    prepareSend: () => { throw new Error('AskUserQuestion 回答不能走普通 prepareSend'); },
    sendPrepared: () => { throw new Error('AskUserQuestion 回答不能走普通 sendPrepared'); },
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
  const sources = new Map<string, ReturnType<typeof fakeSession>>();
  const open = () => {
    store = new Store(directory, config);
    engine = new Engine(store, config);
    engine.wake = () => {};
    engine.prepareMain = () => {};
    engine.modelSettings.sendOptions = async () => ({ model: 'test-model' });
    engine.blade.ensureConfiguration = async () => true;
    engine.blade.connect = async conversationId => {
      const source = sources.get(conversationId);
      assert.ok(source, `不得连接其他来源会话：${conversationId}`);
      return source.session;
    };
  };
  open();
  for (const owner of ['alice', 'bob']) store!.saveUser({ id: owner, name: owner, avatar: null }, 'test-token');
  const caller = (owner: string | undefined = 'alice') => createRouter(engine).createCaller({ owner, engine });
  const cards = (owner = 'alice') => store.messages(owner).filter(message => message.askUserQuestion);
  return {
    get store() { return store!; }, get engine() { return engine!; }, caller, cards,
    async source(role: 'main' | 'worker' = 'main', owner = 'alice', toolCallId: string = randomUUID(), data = question) {
      // Existing worker sessions may still have a pending native question; new workers run headless.
      const task = role === 'worker' ? engine.delegation.delegate(owner, { title: '发送工作总结', instruction: '起草后请用户确认' }) : null;
      const conversation = task
        ? store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!
        : store.main(owner);
      store.run("UPDATE commands SET status='sent' WHERE conversation_id=?", conversation.id);
      store.run("UPDATE conversations SET ba_id=?,status='waiting_for_input' WHERE id=?", `ba-${conversation.id}`, conversation.id);
      if (task) store.setTask(owner, task.id, 'waiting');
      const source = { ...fakeSession(`ba-${conversation.id}`, toolCallId, data), conversation: store.conversation(conversation.id)!, toolCallId };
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
    for (const role of ['display', 'proactive'] as const) {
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

test('历史 worker 回答按持久化恢复执行收尾，旧终态不结算，重启与空消息窗口不丢结果', async () => {
  const s = setup();
  try {
    const worker = await s.source('worker');
    const card = s.cards()[0];
    await s.caller().answerQuestion({ messageId: card.id, answer: cancel });
    await s.process(worker);
    worker.state.status = 'completed';
    worker.state.lastRun = { runId: 'original-run', status: 'completed', result: { result: '旧结果', err_msg: '' } };
    let reads = 0;
    let recorded = false;
    s.engine.blade.client = () => ({ json: async (method: string, path: string) => {
      assert.equal(method, 'GET');
      assert.equal(path, `/api/sessions/${worker.state.sessionId}/messages`);
      reads++;
      return recorded ? [
        { kind: 'ask_user_answer', data: { tool_call_id: worker.toolCallId }, run_id: 'answer-resume-run' },
        { kind: 'ask_user_answer', data: { tool_call_id: 'another-question' }, run_id: 'unrelated-run' },
      ] : [];
    } }) as unknown as ReturnType<Engine['blade']['client']>;
    await s.process(worker);
    assert.equal(s.store.task('alice', worker.conversation.task_id!)!.status, 'running');
    assert.equal(s.store.all("SELECT * FROM commands WHERE kind='result'").length, 0);
    recorded = true;
    await s.process(worker);
    assert.equal(s.store.task('alice', worker.conversation.task_id!)!.status, 'running');
    assert.equal(JSON.parse(s.commands()[0].payload).executionId, 'answer-resume-run');
    assert.equal(reads, 2);
    s.restart();
    s.engine.blade.client = () => { throw new Error('已缓存的恢复执行回执不应重查历史'); };
    worker.state.messages = [];
    worker.state.turns = [];
    worker.state.lastRun = { runId: 'answer-resume-run', status: 'completed', result: { result: '按取消选择保留草稿', err_msg: '' } };
    await s.process(worker);
    assert.equal(s.store.task('alice', worker.conversation.task_id!)!.status, 'succeeded');
    const receipts = s.store.all<{ payload: string }>("SELECT payload FROM commands WHERE kind='result'");
    assert.equal(receipts.length, 1);
    assert.match(receipts[0].payload, /按取消选择保留草稿/);
    assert.doesNotMatch(receipts[0].payload, /旧结果/);
    await s.process(worker);
    assert.equal(s.store.all("SELECT * FROM commands WHERE kind='result'").length, 1);
    assert.equal(worker.calls.length, 1);
  } finally { s.close(); }
});

test('历史 worker 回答丢失接收回执后从 BA 持久记录恢复执行，不重复发送答案', async () => {
  const s = setup();
  try {
    const worker = await s.source('worker');
    await s.caller().answerQuestion({ messageId: s.cards()[0].id, answer: confirm });
    worker.rejectDelivery();
    await assert.rejects(s.process(worker), /回答接收结果待确认/);
    s.restart();
    worker.state.askAnswers = { [worker.toolCallId]: confirm };
    worker.state.status = 'completed';
    worker.state.lastRun = { runId: 'recovered-answer-run', status: 'completed', result: { result: '恢复后完成', err_msg: '' } };
    s.engine.blade.client = () => ({ json: async () => [
      { kind: 'ask_user_answer', data: { tool_call_id: worker.toolCallId }, run_id: 'recovered-answer-run' },
    ] }) as unknown as ReturnType<Engine['blade']['client']>;
    await s.process(worker);
    assert.equal(s.commands()[0].status, 'sent');
    assert.equal(s.store.task('alice', worker.conversation.task_id!)!.status, 'succeeded');
    assert.equal(worker.calls.length, 1);
    assert.equal(s.store.all("SELECT * FROM commands WHERE kind='result'").length, 1);
  } finally { s.close(); }
});

test('查询历史 worker 回答的执行回执期间追加、停止或重置，不交付旧执行结果', async () => {
  for (const scenario of ['append', 'stop', 'reset'] as const) {
    const s = setup();
    try {
      const worker = await s.source('worker');
      await s.caller().answerQuestion({ messageId: s.cards()[0].id, answer: cancel });
      await s.process(worker);
      worker.state.status = 'completed';
      worker.state.lastRun = { runId: 'answer-run', status: 'completed', result: { result: '过时结果', err_msg: '' } };
      s.engine.blade.client = () => ({ json: async () => {
        if (scenario === 'append') s.engine.delegation.append('alice', worker.conversation.task_id!, '新要求');
        else if (scenario === 'stop') s.engine.delegation.stop('alice', worker.conversation.task_id!);
        else await s.store.reset('alice');
        return [{ kind: 'ask_user_answer', data: { tool_call_id: worker.toolCallId }, run_id: 'answer-run' }];
      } }) as unknown as ReturnType<Engine['blade']['client']>;
      await s.process(worker);
      assert.equal(s.store.all("SELECT * FROM commands WHERE kind='result'").length, 0);
      if (scenario !== 'reset') assert.equal(s.store.task('alice', worker.conversation.task_id!)!.status, scenario === 'append' ? 'queued' : 'stopping');
      else assert.equal(s.store.conversation(worker.conversation.id), undefined);
    } finally { s.close(); }
  }
});

test('等待期间先追加再回答，包含丢失回答回执后重启，均按追加指令的新执行交接结果', async () => {
  for (const lostAck of [false, true]) {
    const s = setup();
    try {
      const worker = await s.source('worker');
      const original = s.store.get<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND kind='instruction'", worker.conversation.id)!;
      s.engine.delegation.append('alice', worker.conversation.task_id!, '根据新要求修改草稿');
      const followup = s.store.get<CommandRow>("SELECT * FROM commands WHERE conversation_id=? AND kind='instruction' ORDER BY rowid DESC LIMIT 1", worker.conversation.id)!;
      await s.caller().answerQuestion({ messageId: s.cards()[0].id, answer: cancel });
      assert.equal(JSON.parse(s.commands()[0].payload).instructionId, original.id);
      if (lostAck) {
        worker.rejectDelivery();
        await assert.rejects(s.process(worker), /回答接收结果待确认/);
        s.restart();
        worker.state.askAnswers = { [worker.toolCallId]: cancel };
      } else await s.process(worker);
      worker.state.status = 'completed';
      worker.state.lastRun = { runId: 'old-answer-run', status: 'completed', result: { result: '旧回答的结果', err_msg: '' } };
      s.engine.blade.client = () => { throw new Error('新指令不能按旧问题的恢复执行结算'); };
      const session = worker.session as unknown as {
        prepareSend(content: string): unknown;
        sendPrepared(): Promise<unknown>;
        getDelivery(requestId: string): Promise<unknown>;
      };
      session.prepareSend = () => ({ requestId: 'followup-request', content: '根据新要求修改草稿' });
      session.sendPrepared = async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'followup-run' });
      session.getDelivery = async requestId => {
        assert.equal(requestId, 'followup-request');
        return { status: 'accepted', queueStatus: 'consumed', executionId: 'followup-run' };
      };
      await s.process(worker);
      assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', followup.id)!.status, 'sent');
      assert.equal(s.commands()[0].status, 'sent');
      assert.equal(s.store.all("SELECT * FROM commands WHERE kind='result'").length, 0);
      worker.state.lastRun = { runId: 'followup-run', status: 'completed', result: { result: '新要求已完成', err_msg: '' } };
      await s.process(worker);
      assert.equal(s.store.task('alice', worker.conversation.task_id!)!.status, 'succeeded');
      const results = s.store.all<{ payload: string }>("SELECT payload FROM commands WHERE kind='result'");
      assert.equal(results.length, 1);
      assert.match(results[0].payload, /新要求已完成/);
      assert.doesNotMatch(results[0].payload, /旧回答的结果/);
      assert.equal(worker.calls.length, 1);
    } finally { s.close(); }
  }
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

test('BA 取消提问关闭卡片，投递失败重试同一答案且不会另造用户回复', async () => {
  const s = setup();
  try {
    const main = await s.source();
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
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'uncertain');
    worker.acceptDelivery();
    await s.process(worker);
    assert.equal(s.commands()[0].status, 'sent');
    assert.equal(worker.calls.length, 2);
    assert.deepEqual(worker.calls[0].options.askUserAnswer, worker.calls[1].options.askUserAnswer);
    assert.equal(s.store.messages('alice').filter(message => message.role === 'user').length, 1);
    assert.equal((await s.caller().question({ messageId: retry.id }))?.status, 'answered');
  } finally { s.close(); }
});

test('文字引用和直接回复使用原生答案并回到提问来源，重复发送不重复排队', async () => {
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

    const second = { requestId: randomUUID(), content: '取消，保留草稿', attachments: [] };
    await s.caller().send(second);
    assert.equal(s.commands()[1].conversation_id, worker.conversation.id);
    await s.process(worker);
    assert.deepEqual(worker.calls[0].options.askUserAnswer, { tool_call_id: worker.toolCallId, selections: {}, custom: { 0: second.content } });
    assert.equal((await s.caller().question({ messageId: workerCard.id }))?.status, 'answered');
    assert.equal(s.commands().length, 2);
    assert.equal(s.store.all<CommandRow>("SELECT * FROM commands WHERE kind='user'").length, 0);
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
    assert.equal(s.commands()[0].status, 'failed');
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
      return false;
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
    assert.equal(s.store.message('alice', reply.messageId).delivery, 'uncertain');
    assert.equal(s.commands()[0].status, 'uncertain');
    assert.deepEqual(source.state.askAnswers, {});
    assert.equal((await s.caller().answerQuestion({ messageId: card.id, answer: confirm })).messageId, reply.messageId);
    await assert.rejects(s.caller().answerQuestion({ messageId: card.id, answer: cancel }), { code: 'CONFLICT' });
    assert.equal(s.commands().length, 1);
  } finally { s.close(); }
});
