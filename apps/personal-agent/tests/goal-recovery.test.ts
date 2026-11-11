import type { AgentSession } from '@blade-hq/agent-client';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type CommandRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { requireWaitRecipient } from '../server/schedules.js';
import { mergeBackgroundInputs } from '../server/background-input.js';
import { snapshotContextAttachments } from '../../../web/packages/agent-client/src/schemas/context-attachments.js';
import { Goals } from '../server/goals.js';
import { recoverGoals } from '../server/goal-recovery.js';
import { testConfig } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-goal-recovery-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const engine = new Engine(store, config); engine.wake = () => {};
  const main = store.main('alice');
  const goal = engine.goals.create('alice', { title: '持续跟踪' }, { actor: 'main', origin: 'user', conversationId: main.id }, '用户要求');
  engine.goals.continue('alice', goal.id, { conclusion: '已委派', nextStep: '核对结果', waitingFor: '等待助手', actionId: null });
  store.run("UPDATE goals SET continuation=json_set(continuation,'$.checkedAt',?) WHERE id=?", '2026-11-01T00:00:00.000Z', goal.id);
  const task = engine.delegation.delegate('alice', { title: '跟踪资料', instruction: '按原要求', goalId: goal.id });
  const worker = store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!;
  const command = store.get<CommandRow>('SELECT * FROM commands WHERE conversation_id=?', worker.id)!;
  const run = store.ledger.run(command.id)!;
  const receipt = store.command('alice', main.id, 'result', { activityId: run.activity_id, contextAttachments: [{ id: command.id, label: '真实结果', content: '失败', data: { commandId: command.id, taskId: task.id, generation: 1 } }] });
  store.run("UPDATE commands SET status='sent' WHERE id IN (?,?)", command.id, receipt);
  store.run("UPDATE activity_runs SET status='failed',execution_id='worker-ex',result=?,output='模型不可用',reported=1 WHERE command_id=?", JSON.stringify({ runtime_error: '模型不可用' }), command.id);
  store.run("UPDATE activity_runs SET status='failed',execution_id='manager-ex' WHERE command_id=?", receipt);
  store.setTask('alice', task.id, 'failed', '模型不可用');
  const recover = () => recoverGoals(store, engine.goals);
  const recovered = () => store.all<CommandRow>("SELECT * FROM commands WHERE json_type(payload,'$.goalRecovery')='object' ORDER BY rowid");
  const question = (source = main.id, provenance = true) => {
    const insert = () => store.insertMessage('alice', 'assistant', '恢复什么频率？', [], { source, askUserQuestion: {
      toolCallId: 'old-question', status: 'waiting', answer: null,
      questions: [{ question: '恢复什么频率？', multiSelect: false, options: [{ label: '每天', description: '每天检查' }, { label: '暂停', description: '暂不恢复' }] }],
    } });
    return provenance ? store.ledger.source.run({ commandId: receipt, activityId: run.activity_id }, insert) : insert();
  };
  return { directory, config, store, engine, main, goal, task, worker, command, receipt, run, recover, recovered, question,
    close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('精确执行结束后的等待恢复保留失败、原活动与输入身份，重启不重复', () => {
  const s = setup();
  try {
    s.recover(); s.recover(); assert.equal(s.recovered().length, 1);
    const payload = JSON.parse(s.recovered()[0].payload);
    assert.equal(payload.activityId, s.run.activity_id);
    assert.equal(payload.contextAttachments[0].data.execution_id, 'worker-ex');
    assert.equal(payload.contextAttachments[0].data.command_id, s.command.id);
    assert.equal(payload.contextAttachments[0].data.resultPreview, JSON.stringify({ runtime_error: '模型不可用' }));
    assert.equal(s.store.tasks('alice').length, 1);
    const second = s.engine.delegation.delegate('alice', { title: '无关任务', instruction: '另一个活动' });
    assert.notEqual(s.store.get<{ activity_id: string }>('SELECT activity_id FROM activity_runs WHERE task_id=?', second.id)!.activity_id, payload.activityId);
    const reopened = new Store(s.directory, s.config);
    try { recoverGoals(reopened, new Goals(reopened));
      assert.equal(reopened.all("SELECT id FROM commands WHERE json_type(payload,'$.goalRecovery')='object'").length, 1);
    } finally { reopened.close(); }
  } finally { s.close(); }
});

for (const state of ['running', 'question', 'pending-receipt', 'processing-receipt', 'steered-receipt', 'paused', 'completed', 'archived', 'already-checked', 'old-generation'] as const) test(`不越过真实等待或失效来源：${state}`, () => {
  const s = setup();
  try {
    if (state === 'running') s.store.setTask('alice', s.task.id, 'running');
    if (state === 'question') s.question();
    if (state === 'pending-receipt') s.store.run("UPDATE commands SET status='pending' WHERE id=?", s.receipt);
    if (state === 'processing-receipt') s.store.run("UPDATE activity_runs SET status='running' WHERE command_id=?", s.receipt);
    if (state === 'steered-receipt') s.store.run("UPDATE activity_runs SET status='steered' WHERE command_id=?", s.receipt);
    if (['paused', 'completed', 'archived'].includes(state)) s.store.run('UPDATE goals SET status=? WHERE id=?', state, s.goal.id);
    if (state === 'already-checked') s.engine.goals.continue('alice', s.goal.id, { conclusion: '仍需外部资料', nextStep: '等新资料', waitingFor: '等待资料', actionId: null });
    if (state === 'old-generation') s.store.run('UPDATE tasks SET generation=2 WHERE id=?', s.task.id);
    s.recover(); assert.equal(s.recovered().length, 0); assert.equal(s.store.tasks('alice').length, 1);
  } finally { s.close(); }
});

test('旧负责人交接保留问题和 requester，用户回答带引用回主管家且不冒充原生回答', async () => {
  const s = setup();
  try {
    const old = s.store.createConversation('alice', '旧目标负责人', null, 'assistant');
    s.store.run("UPDATE conversations SET role='goal' WHERE id=?", old.id);
    s.store.run('UPDATE tasks SET requester_conversation_id=? WHERE id=?', old.id, s.task.id);
    s.store.run('UPDATE commands SET conversation_id=? WHERE id=?', old.id, s.receipt);
    const questionId = s.question(old.id, false);
    s.recover(); s.recover();
    assert.equal(s.recovered().length, 1);
    assert.equal(s.store.taskRecipient('alice', s.task.id), s.main.id);
    assert.equal(s.store.task('alice', s.task.id)!.requesterConversationId, old.id);
    const handoff = JSON.parse(s.recovered()[0].payload);
    assert.equal(handoff.contextAttachments[0].data.questions[0].message_id, questionId);
    assert.equal(handoff.contextAttachments[0].data.results[0].execution_id, 'worker-ex');
    assert.equal((await s.engine.questions.read('alice', questionId))!.status, 'waiting');
    assert.equal(s.store.question('alice', questionId)!.answer, null);
    const answer = { selections: { 0: [0] }, custom: {} };
    const first = await s.engine.questions.queueAnswer('alice', questionId, answer);
    assert.equal((await s.engine.questions.queueAnswer('alice', questionId, answer)).messageId, first.messageId);
    const reply = s.store.get<CommandRow>("SELECT * FROM commands WHERE kind='user' AND json_extract(payload,'$.questionReply')=?", questionId)!;
    assert.equal(reply.conversation_id, s.main.id);
    const payload = JSON.parse(reply.payload);
    assert.equal(payload.toolCallId, undefined); assert.equal(payload.answer, undefined);
    assert.equal(payload.contextAttachments[0].data.toolCallId, 'old-question');
    assert.equal(payload.contextAttachments[0].data.conversationId, old.id);
    assert.equal(s.store.question('alice', questionId)!.status, 'submitting');
  } finally { s.close(); }
});


test('恢复资料在队列中时，新用户输入通过实际 process 优先投递且保留恢复请求', async () => {
  const s = setup();
  try {
    s.recover();
    const recovery = s.recovered()[0];
    const user = s.store.command('alice', s.main.id, 'user', { content: '先处理新要求' });
    const sent: string[] = [];
    const state = { status: 'completed', isStreaming: false, messages: [], askAnswers: {}, queue: { items: [], paused: false } };
    const session = {
      getState: () => state,
      prepareSend: (content: string, options: unknown) => ({ requestId: randomUUID(), sessionId: 'main-ba', content, options }),
      sendPrepared: async (request: { content: string; requestId: string }) => {
        sent.push(request.content); state.status = 'running'; state.isStreaming = true;
        return { status: 'accepted', requestId: request.requestId };
      },
    } as unknown as AgentSession;
    s.engine.blade.connect = async () => session;
    s.engine.blade.ensureConfiguration = async () => true;
    s.engine.modelSettings.sendOptions = async () => ({ model: 'test' });
    const processing = s.engine as unknown as {
      process(conversation: typeof s.main): Promise<void>;
      settleLedger(): Promise<void>;
      reconcile(): Promise<void>;
    };
    processing.settleLedger = async () => {};
    processing.reconcile = async () => {};
    await processing.process(s.main);
    assert.deepEqual(sent, ['先处理新要求']);
    assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', user)!.status, 'sent');
    assert.equal(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', recovery.id)!.status, 'pending');
  } finally { s.close(); }
});

test('只剩历史 lead 列也能交接，交接待处理时不额外创建失效等待输入', () => {
  const s = setup();
  try {
    const old = s.store.createConversation('alice', '旧负责人', null, 'assistant');
    s.store.run("UPDATE conversations SET role='goal' WHERE id=?", old.id);
    s.store.db.exec('ALTER TABLE goals ADD COLUMN lead_conversation_id TEXT');
    s.store.run('UPDATE goals SET lead_conversation_id=? WHERE id=?', old.id, s.goal.id);
    s.recover(); s.recover();
    assert.equal(s.recovered().length, 1);
    assert.deepEqual(JSON.parse(s.recovered()[0].payload).goalRecovery.sources, [old.id]);
  } finally { s.close(); }
});

test('合并回执仍在处理时不提前恢复，合并执行结束后保留原回执与活动', () => {
  const s = setup();
  try {
    const carrier = s.store.command('alice', s.main.id, 'instruction', { content: '合并的资料', mergedCommandIds: [s.receipt] });
    s.store.run("UPDATE commands SET status='merged' WHERE id=?", s.receipt);
    s.store.run("UPDATE activity_runs SET status='merged' WHERE command_id=?", s.receipt);
    s.recover(); assert.equal(s.recovered().length, 0);
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", carrier);
    s.store.run("UPDATE activity_runs SET status='running' WHERE command_id=?", carrier);
    s.recover(); assert.equal(s.recovered().length, 0);
    s.store.run("UPDATE activity_runs SET status='failed' WHERE command_id=?", carrier);
    s.recover(); assert.equal(s.recovered().length, 1);
    assert.equal(JSON.parse(s.recovered()[0].payload).contextAttachments[0].data.receipt_id, s.receipt);
  } finally { s.close(); }
});


test('接管后的在途任务、停止通知与反馈等待使用同一接收者，原委派者不改写', async () => {
  const s = setup();
  try {
    const old = s.store.createConversation('alice', '旧负责人', null, 'assistant');
    s.store.run("UPDATE conversations SET role='goal' WHERE id=?", old.id);
    s.store.run('UPDATE tasks SET requester_conversation_id=? WHERE id=?', old.id, s.task.id);
    s.store.setTask('alice', s.task.id, 'running');
    assert.match(s.engine.goals.context('alice').content, new RegExp(s.task.id));
    const schedule = s.engine.schedules.create('alice', { title: '等待反馈', instruction: '核对反馈', recipientConversationId: s.worker.id, workRefs: {taskId:s.task.id} });
    assert.doesNotThrow(() => requireWaitRecipient(s.store, 'alice', schedule.id, s.main.id));
    const subscription = s.engine.events.save('alice', { recipientConversationId: s.main.id, sourceRef: 'feedback', workRefs: {taskId:s.task.id,waitId:schedule.id} });
    assert.equal(subscription.recipientConversationId, s.main.id);
    await createRouter(s.engine).createCaller({owner:'alice',engine:s.engine}).stopTask({taskId:s.task.id});
    const notification = s.store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.workRefs.taskId')=? ORDER BY rowid DESC LIMIT 1", s.task.id)!;
    assert.equal(notification.conversation_id, s.main.id);
    assert.equal(s.store.task('alice', s.task.id)!.requesterConversationId, old.id);
  } finally { s.close(); }
});


test('回执作为合并批次首项时仍能按原 worker 输入识别失效等待', () => {
  const s = setup();
  try {
    s.store.run("UPDATE commands SET status='pending' WHERE id=?", s.receipt);
    s.store.command('alice', s.main.id, 'instruction', { content: '同活动的其他资料', activityId: s.run.activity_id });
    mergeBackgroundInputs(s.store, s.main.id);
    const merged = JSON.parse(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', s.receipt)!.payload);
    assert.equal(merged.contextAttachments[0].id, 'pa:background-inputs');
    s.recover(); assert.equal(s.recovered().length, 0);
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", s.receipt);
    s.recover(); assert.equal(s.recovered().length, 1);
    assert.equal(JSON.parse(s.recovered()[0].payload).contextAttachments[0].data.command_id, s.command.id);
  } finally { s.close(); }
});


for (const mode of ['handoff','wait']) test(`大型结果按有界预览与精确记录引用恢复：${mode}`, () => {
  const s = setup();
  try {
    const old = s.store.createConversation('alice', '旧负责人', null, 'assistant');
    s.store.run("UPDATE conversations SET role='goal' WHERE id=?", old.id);
    if (mode === 'handoff') s.store.run('UPDATE tasks SET requester_conversation_id=? WHERE id=?', old.id, s.task.id);
    const large = '真实结果😀'.repeat(100_000);
    s.store.run('UPDATE activity_runs SET output=?,result=? WHERE command_id=?', large, JSON.stringify({error:large}), s.command.id);
    for (let i=0;i<20;i++) s.store.command('alice', old.id, 'result', { content:large });
    s.recover();
    const attachments = JSON.parse(s.recovered()[0].payload).contextAttachments;
    assert.doesNotThrow(() => snapshotContextAttachments(attachments));
    assert.ok(Buffer.byteLength(JSON.stringify(attachments)) < 48*1024);
    const data = attachments[0].data;
    const result = mode === 'handoff' ? data.results[0] : data;
    assert.equal(result.command_id, s.command.id);
    assert.equal(result.execution_id, 'worker-ex');
    if (mode === 'handoff') {
      assert.equal(data.receipts.length, 5);
      assert.match(attachments[0].content, /不是完整历史/);
    }
    assert.equal(s.store.ledger.run(s.command.id)!.output, large, 'full durable result remains intact');
  } finally { s.close(); }
});
