import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession } from '@blade-hq/agent-client';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools } from '../server/tools.js';
import type { Task } from '../shared/types.js';
import { ACTION_ID_HINT } from '../server/goals.js';
import { snapshotContextAttachments } from '../../../web/packages/agent-client/src/schemas/context-attachments.js';
import { testConfig, toolSource } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-goal-actions-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, owner);
  const engine = new Engine(store, config); engine.wake = () => {};
  const main = store.main('alice');
  const proactive = store.createConversation('alice', '主动关注', null, 'proactive');
  for (const conversation of [main, proactive]) store.run('UPDATE conversations SET ba_id=? WHERE id=?', conversation.id, conversation.id);
  const goal = engine.goals.create('alice', { title: '持续关注模型进展' }, { actor: 'main', origin: 'user', conversationId: main.id }, '用户要求');
  store.insertMessage('alice', 'user', '关注新发布', []);
  type Outputs = { goal_observe: { observation: { sequence: number } }; send_to_main: { commandId: string; actionId: string }; delegate_task: { task: Task; actionId?: string }; append_task: { task: Task }; goal_action_resolve: unknown };
  async function call<Name extends keyof Outputs>(conversation: ConversationRow, name: Name, input: Record<string, unknown>) {
    const tool = conversationTools(engine, conversation).find(tool => tool.name === name)!;
    const output = await tool.handler(input, { sessionId: conversation.id, ...(conversation.role === 'main' ? toolSource(store, conversation.id) : {}), signal: new AbortController().signal });
    assert.equal(output.isError, undefined, JSON.stringify(output));
    return output.structuredContent as Outputs[Name];
  }
  const observe = () => call(proactive, 'goal_observe', { requestId: 'observe-001', goalId: goal.id, title: '发现新发布', summary: '新增能力需独立验证，先记录公开事实。', sources: [{ title: '官方发布记录', url: 'https://example.com/release', checkedAt: '2026-10-27T10:00:00Z' }], currentSummary: '已发现新发布，效果尚待验证' });
  const request = async () => {
    const observation = await observe();
    return call(proactive, 'send_to_main', { requestId: 'request-001', goalId: goal.id, observationSequence: observation.observation.sequence, content: '验证新版是否值得切换' });
  };
  const delegate = (actionId?: string, requestId = 'delegate-001') => call(main, 'delegate_task', { requestId, actionId, title: '比较模型', instruction: '按真实场景比较' });
  const resolve = (actionId: string, status: string, requestId = 'resolve-001') => call(main, 'goal_action_resolve', { requestId, actionId, status, summary: '当前版本更适合，继续沿用。' });
  async function finish(taskId: string, status = 'completed', submitted: unknown = { result: '对比已完成，当前版本更适合', err_msg: '' }, executionId = 'run-1', generation?: number) {
    const conversation = store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', taskId)!;
    const command = store.all<{ id: string; payload: string }>('SELECT id,payload FROM commands WHERE conversation_id=? ORDER BY rowid DESC', conversation.id).find(c => generation === undefined || JSON.parse(c.payload).taskGeneration === generation)!;
    store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify({ ...JSON.parse(command.payload), prepared: { requestId: executionId } }), command.id);
    const session = { getState: () => ({ status, isStreaming: false, queue: { items: [] }, errorMessage: '执行连接失败', lastRun: { runId: executionId, status, result: submitted } }),
      getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId }), dispose() {} } as unknown as AgentSession;
    store.ledger.finish(command.id, executionId, [{ kind: 'run_end', run_id: executionId, status, structured_result: submitted as { result: string; err_msg: string } }]);
    await (engine as unknown as { reconcile(c: ConversationRow, s: AgentSession): Promise<void> }).reconcile(conversation, session);
  }
  return { directory, config, store, engine, main, proactive, goal, call, observe, request, delegate, resolve, finish,
    close() { engine.close(); store.close(); rmSync(directory, { force: true, recursive: true }); } };
}

test('观察幂等且直接可见，不生成消息/行动/主助手或展示输入，来源校验并更新业务现状', async () => {
  const s = setup();
  try {
    const beforeRecords = s.store.work.records('alice', 0).length;
    const first = await s.observe(); assert.deepEqual(await s.observe(), first);
    const events = s.engine.goals.timeline('alice', s.goal.id).items;
    assert.equal(events.length, 2); assert.equal(events[0].kind, 'observation');
    assert.equal(events[0].sources[0].url, 'https://example.com/release');
    assert.equal(s.engine.goals.get('alice', s.goal.id).summary, '已发现新发布，效果尚待验证');
    assert.equal(s.store.messages('alice').length, 1);
    assert.equal(s.store.all('SELECT * FROM commands').length, 0);
    assert.equal(s.store.work.records('alice', 0).length, beforeRecords);
    assert.throws(() => s.engine.goals.timeline('bob', s.goal.id), /目标不存在/);
    const tool = conversationTools(s.engine, s.proactive).find(t => t.name === 'goal_observe')!;
    const invalid = await tool.handler({ requestId: 'invalid-001', goalId: s.goal.id, title: '错误来源', summary: '不能执行链接', sources: [{ title: '来源', url: 'javascript:alert(1)', checkedAt: '2026-10-27T10:00:00Z' }] }, { sessionId: s.proactive.id, signal: new AbortController().signal });
    assert.equal(invalid.isError, true);
  } finally { s.close(); }
});

test('actionId 经内部附件及 hint 传递，委派幂等绑定，真实回执自动回流，业务结论另交', async () => {
  const s = setup();
  try {
    const request = await s.request(); assert.deepEqual(await s.request(), request);
    const payload = JSON.parse(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', request.commandId)!.payload);
    snapshotContextAttachments(payload.contextAttachments);
    assert.equal(payload.contextAttachments[0].data.actionId, request.actionId);
    assert.ok(payload.contextAttachments[0].content.includes(request.actionId));
    assert.ok(payload.contextAttachments[0].content.includes(ACTION_ID_HINT));
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items.length, 2);
    for (const name of ['delegate_task', 'append_task', 'goal_action_resolve']) {
      const schema = conversationTools(s.engine, s.main).find(t => t.name === name)!.inputSchema;
      assert.equal((schema.properties as Record<string, { description: string }>).actionId.description, ACTION_ID_HINT);
    }
    const delegated = await s.delegate(request.actionId); assert.deepEqual(await s.delegate(request.actionId), delegated);
    assert.equal(delegated.actionId, request.actionId);
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', delegated.task.id)!;
    assert.ok(!conversationTools(s.engine, worker).some(t => t.name.startsWith('goal_')));
    const file = await s.store.saveFile('alice', '对比.md', 'text/markdown', Buffer.from('对比结果'), worker.id);
    const workerCommand = s.store.get<{ id: string }>('SELECT id FROM commands WHERE conversation_id=?', worker.id)!;
    s.store.ledger.source.run({ commandId: workerCommand.id, activityId: s.store.ledger.run(workerCommand.id)!.activity_id }, () => s.store.insertMessage('alice', 'assistant', '对比已完成', [file], { source: worker.id }));
    await s.finish(delegated.task.id);
    let event = s.engine.goals.timeline('alice', s.goal.id).items[0];
    assert.equal(event.kind, 'action'); assert.equal(event.action!.status, 'active');
    assert.equal(event.action!.attempts[0].task.status, 'succeeded');
    assert.equal(event.action!.attempts[0].result, '对比已完成，当前版本更适合');
    assert.deepEqual(event.files.map(f => f.id), [file.id]);
    assert.deepEqual(s.engine.goals.artifacts('alice', s.goal.id).map(f => f.id), [file.id]);
    assert.equal(event.action!.observation!.title, '发现新发布');
    const receipt = JSON.parse(s.store.get<{ payload: string }>("SELECT payload FROM commands WHERE kind='result'")!.payload);
    assert.equal(receipt.contextAttachments[0].data.actionId, request.actionId);
    assert.ok(receipt.contextAttachments[0].content.includes(ACTION_ID_HINT));
    await s.finish(delegated.task.id); // Reconcile retry cannot append a duplicate.
    await s.resolve(request.actionId, 'completed');
    event = s.engine.goals.timeline('alice', s.goal.id).items[0];
    assert.equal(event.action!.status, 'completed');
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items.length, 3);
    assert.ok(!s.store.messages('alice').some(m => m.content.includes(request.actionId)));
    const reopened = new Store(s.directory, s.config);
    const restarted = new Engine(reopened, s.config);
    try { assert.equal(restarted.goals.action('alice', request.actionId).attempts[0].result, '对比已完成，当前版本更适合'); }
    finally { restarted.close(); reopened.close(); }
  } finally { s.close(); }
});

test('不采纳仅留内部，跨用户/错误观察拒绝且不留下任务；等待与直接处理可见', async () => {
  const s = setup();
  try {
    const request = await s.request();
    const before = s.engine.goals.timeline('alice', s.goal.id).items.length;
    await s.resolve(request.actionId, 'dismissed');
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items.length, before);
    assert.equal(s.engine.goals.actions('alice', s.goal.id).items[0].status, 'dismissed');
    assert.throws(() => s.engine.goals.action('bob', request.actionId), /行动不存在/);
    const secondGoal = s.engine.goals.create('alice', { title: '其他目标' }, { actor: 'main', origin: 'user', conversationId: null }, '测试');
    assert.throws(() => s.engine.goals.requestAction('alice', secondGoal.id, '错误关联', s.engine.goals.timeline('alice', s.goal.id).items[0].sequence), /来源观察不属于/);
    const bobGoal = s.engine.goals.create('bob', { title: 'Bob 目标' }, { actor: 'main', origin: 'user', conversationId: null }, '测试');
    const foreign = s.engine.goals.requestAction('bob', bobGoal.id, '其他用户的行动');
    const tool = conversationTools(s.engine, s.main).find(t => t.name === 'delegate_task')!;
    const denied = await tool.handler({ requestId: 'foreign-task-001', actionId: foreign.id, title: '不能创建', instruction: '不能关联' }, { sessionId: s.main.id, ...toolSource(s.store, s.main.id), signal: new AbortController().signal });
    assert.equal(denied.isError, true); assert.equal(s.store.tasks('alice').length, 0);
    const direct = s.engine.goals.requestAction('alice', s.goal.id, '判断是否需要改动');
    const foreignFile = await s.store.saveFile('bob', '他人的材料.txt', 'text/plain', Buffer.from('private'), s.store.main('bob').id);
    assert.throws(() => s.engine.goals.resolveAction('alice', direct.id, { status: 'completed', summary: '错误引用', fileIds: [foreignFile.id] }, s.main.id), /关联文件不存在/);
    await s.resolve(direct.id, 'waiting', 'waiting-001');
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items[0].action!.status, 'waiting');
    await s.resolve(direct.id, 'completed', 'direct-result-001');
    const action = s.engine.goals.action('alice', direct.id);
    assert.equal(action.status, 'completed'); assert.equal(action.conclusions.length, 2);
  } finally { s.close(); }
});

for (const scenario of ['failed', 'interrupted', 'missing', 'completed']) test(`真实回执 ${scenario} 在目标归档后仍收尾，不依赖发布聊天`, async () => {
  const s = setup();
  try {
    const { actionId } = await s.request();
    const { task } = await s.delegate(actionId);
    s.engine.goals.update('alice', s.goal.id, { status: 'archived' }, { origin: 'user', actor: 'main', conversationId: null }, '用户归档');
    await s.finish(task.id, scenario === 'missing' ? 'completed' : scenario, scenario === 'missing' ? null : { result: '实际结果', err_msg: '' });
    const attempt = s.engine.goals.action('alice', actionId).attempts[0];
    assert.equal(attempt.task.status, scenario === 'completed' ? 'succeeded' : scenario === 'interrupted' ? 'stopped' : 'failed');
    assert.ok(attempt.finishedAt);
    assert.equal(s.store.messages('alice').length, 1);
    if (scenario === 'missing') assert.match(attempt.task.error!, /未通过 submit_result/);
  } finally { s.close(); }
});

test('多个任务不能提前结束，同任务追加保留每代快照；无 actionId 的新工作不自动关联', async () => {
  const s = setup();
  try {
    const { actionId } = await s.request();
    const first = await s.delegate(actionId);
    const second = await s.delegate(actionId, 'delegate-002');
    await s.finish(first.task.id);
    assert.throws(() => s.engine.goals.resolveAction('alice', actionId, { status: 'completed', summary: '过早完成' }, s.main.id), /尚未结束/);
    await s.call(s.main, 'append_task', { requestId: 'append-001', actionId, taskId: first.task.id, instruction: '补充对比' });
    await s.finish(first.task.id, 'failed', { result: '补充未完成', err_msg: '资料不足' }, 'run-2');
    const before = s.engine.goals.action('alice', actionId);
    assert.deepEqual(before.attempts.map(a => a.generation), [1, 1, 2]);
    assert.equal(before.attempts[0].task.status, 'succeeded');
    assert.equal(before.attempts[2].task.status, 'failed');
    await s.call(s.main, 'append_task', { requestId: 'append-002', taskId: second.task.id, instruction: '无关新工作' });
    const after = s.engine.goals.action('alice', actionId);
    assert.equal(after.attempts.length, 3);
    assert.equal(after.attempts[1].finishedAt, null, '追加不取消尚在执行的旧代次');
    await s.finish(second.task.id, 'completed', { result: '原行动的真实结果', err_msg: '' }, 'original-run', 1);
    const settled = s.engine.goals.action('alice', actionId);
    assert.equal(settled.attempts[1].result, '原行动的真实结果');
    await s.finish(second.task.id, 'completed', { result: '无关结果', err_msg: '' }, 'unrelated-run');
    assert.deepEqual(s.engine.goals.action('alice', actionId).attempts, settled.attempts);
    await s.resolve(actionId, 'failed');
    const event = s.engine.goals.timeline('alice', s.goal.id).items[0];
    assert.throws(() => s.engine.goals.log('alice', s.goal.id, { summary: '混合行动和新进展', taskIds: [first.task.id, second.task.id] }, { actor: 'display', origin: 'ai', conversationId: null }), /混合了已关联行动和新增事实/);
    const newMessageId = s.store.insertMessage('alice', 'assistant', '其他真实新进展', []);
    const newSequence = s.store.get<{ sequence: number }>('SELECT sequence FROM messages WHERE id=?', newMessageId)!.sequence;
    assert.throws(() => s.engine.goals.log('alice', s.goal.id, { summary: '混合新消息', taskIds: [first.task.id], messageSequences: [newSequence] }, { actor: 'display', origin: 'ai', conversationId: null }), /混合了已关联行动和新增事实/);
    s.engine.goals.log('alice', s.goal.id, { summary: '展示重复', taskIds: [first.task.id] }, { actor: 'display', origin: 'ai', conversationId: null });
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items[0].sequence, event.sequence);
    s.engine.goals.log('alice', s.goal.id, { summary: '无关新工作的真实结果', taskIds: [second.task.id] }, { actor: 'display', origin: 'ai', conversationId: null });
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items[0].kind, 'activity');
    await s.store.reset('alice');
    assert.equal(s.store.all('SELECT * FROM goal_action_tasks').length, 0);
    assert.equal(s.store.all('SELECT * FROM goal_actions').length, 0);
  } finally { s.close(); }
});

test('显式停止路径写回行动，不停留在处理中', async () => {
  const s = setup();
  try {
    const { actionId } = await s.request();
    const { task } = await s.delegate(actionId);
    s.engine.delegation.stop('alice', task.id);
    const worker = s.store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', task.id)!;
    s.store.db.exec("CREATE TRIGGER reject_goal_stop BEFORE UPDATE ON goal_action_tasks BEGIN SELECT RAISE(ABORT,'reject stop'); END");
    await assert.rejects((s.engine as unknown as { process(c: ConversationRow): Promise<void> }).process(worker), /reject stop/);
    assert.equal(s.store.task('alice', task.id)!.status, 'stopping');
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE conversation_id=?', worker.id)!.status, 'pending');
    s.store.db.exec('DROP TRIGGER reject_goal_stop');
    await (s.engine as unknown as { process(c: ConversationRow): Promise<void> }).process(worker);
    assert.equal(s.engine.goals.action('alice', actionId).attempts[0].task.status, 'stopped');
    assert.ok(s.engine.goals.action('alice', actionId).attempts[0].finishedAt);
  } finally { s.close(); }
});

test('逐目标检查校验原行动归属，保留决定且不伪造进展或规则', async () => {
  const s = setup();
  try {
    const { actionId } = await s.request();
    const input = { conclusion: '需要用户决定是否采用新版', nextStep: '收到决定后沿原行动继续', waitingFor: '等待用户决定', actionId };
    const before = s.engine.goals.timeline('alice', s.goal.id).items.length;
    s.engine.goals.continue('alice', s.goal.id, input);
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items.length, before);
    const other = s.engine.goals.create('alice', { title: '其他目标' }, { actor: 'main', origin: 'user', conversationId: null }, '测试');
    assert.throws(() => s.engine.goals.continue('alice', other.id, input), /行动不属于/);
    assert.throws(() => s.engine.goals.continue('bob', s.goal.id, input), /目标不存在/);
    await s.resolve(actionId, 'waiting');
    const messageId = s.store.insertMessage('alice', 'user', '不考虑新版了', []);
    const sequence = s.store.get<{ sequence: number }>('SELECT sequence FROM messages WHERE id=?', messageId)!.sequence;
    s.engine.goals.resolveAction('alice', actionId, { status: 'failed', summary: '用户拒绝采用新版，不再推进', messageSequences: [sequence] }, s.main.id);
    s.engine.goals.continue('alice', s.goal.id, { ...input, conclusion: '用户已拒绝采用新版', nextStep: '仅在有新的相关事实时重新判断', waitingFor: '等待有改变判断的新事实' });
    const action = s.engine.goals.actions('alice', s.goal.id).items[0];
    assert.equal(action.id, actionId); assert.equal(action.status, 'failed');
    assert.ok(action.messageSequences.includes(sequence)); assert.equal(action.conclusions.length, 2);
    assert.equal(s.store.rules('alice').length, 0);
    s.engine.goals.update('alice', s.goal.id, { status: 'paused' }, { actor: 'main', origin: 'user', conversationId: null }, '用户暂停');
    assert.throws(() => s.engine.goals.continue('alice', s.goal.id, input), /已暂停/);
    await assert.rejects(s.delegate(actionId, 'paused-delegate'), /目标已暂停/);
    assert.equal(s.store.tasks('alice').length, 0);
  } finally { s.close(); }
});
