import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { Engine } from '../server/engine.js';
import { conversationTools, PROACTIVE_TOOLS } from '../server/tools.js';
import { PROACTIVE_ACTIVE_WINDOW, PROACTIVE_INTERVAL } from '../server/proactive.js';
import { snapshotContextAttachments } from '../../../web/packages/agent-client/src/schemas/context-attachments.js';
import { testConfig } from './support.js';

const userSource = { origin: 'user' as const, actor: 'main' as const, conversationId: null };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-proactive-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, `${owner}-token`);
  store.saveModelSettings({ model: 'test', reasoningLevel: null, thinking: false });
  const engine = new Engine(store, config);
  engine.wake = () => {};
  const main = store.main('alice');
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
  return { directory, config, store, engine, main, close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}
function input(s: ReturnType<typeof setup>, owner = 'alice', at = Date.now()) {
  const goal = s.engine.goals.create(owner, { title: '准备行业分享', description: '关注有依据的新资料' }, userSource, '用户希望准备分享');
  const message = s.store.insertMessage(owner, 'user', '我想准备分享', []);
  s.store.run('UPDATE messages SET created_at=? WHERE id=?', new Date(at).toISOString(), message);
  return goal;
}
function state(s: ReturnType<typeof setup>) { return s.store.get<any>('SELECT * FROM proactive_state WHERE owner=?', 'alice'); }
function start(s: ReturnType<typeof setup>, at = Date.now()) {
  s.engine.proactive.tick('alice', at);
  s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL);
  return s.store.conversation(state(s).conversation_id)!;
}

test('目标工具按用户和角色隔离，写入/内部投递幂等，重置撤销旧工具能力', async () => {
  const s = setup();
  try {
    const tools = conversationTools(s.engine, s.main);
    const context = { sessionId: 'main-ba', signal: new AbortController().signal };
    const create = tools.find(t => t.name === 'goal_create')!;
    const args = { requestId: 'goal-create-1', title: '提升口语', deadline: '2027-01-01', origin: 'user', reason: '用户希望提升口语' };
    const created = await create.handler(args, context);
    assert.equal(created.isError, undefined);
    assert.equal(JSON.stringify(await create.handler(args, context)), JSON.stringify(created));
    assert.equal(s.engine.goals.list('alice').length, 1);
    const goal = s.engine.goals.list('alice')[0];
    assert.equal(s.engine.goals.list('bob').length, 0);
    const router = createRouter(s.engine);
    assert.equal((await router.createCaller({ owner: 'alice', engine: s.engine }).goals.list())[0].id, goal.id);
    assert.equal((await router.createCaller({ owner: 'bob', engine: s.engine }).goals.list()).length, 0);
    await assert.rejects(router.createCaller({ engine: s.engine }).goals.list(), /请先登录/);
    assert.throws(() => s.engine.goals.update('bob', goal.id, { status: 'paused' }, userSource, '暂停'), /目标不存在/);
    s.store.insertMessage('alice', 'user', '请持续关注', []);
    const proactive = start(s);
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'proactive-ba', proactive.id);
    const proactiveTools = conversationTools(s.engine, proactive);
    assert.deepEqual(proactiveTools.map(t => t.name), [...PROACTIVE_TOOLS]);
    const worker = s.store.createConversation('alice', '执行', 'worker-task');
    assert.ok(!conversationTools(s.engine, worker).some(t => t.name.startsWith('goal_') || t.name === 'send_to_main'));
    const send = proactiveTools.find(t => t.name === 'send_to_main')!;
    const sendContext = { ...context, sessionId: 'proactive-ba' };
    const suggestion = { requestId: 's'.repeat(160), goalId: goal.id, content: '下周接待海外客户，可以准备接待练习。' };
    assert.equal((await send.handler({ ...suggestion, goalId: input(s, 'bob').id }, sendContext)).isError, true);
    const delivered = await send.handler(suggestion, sendContext);
    assert.equal(delivered.isError, undefined);
    const notice = JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE conversation_id=?', s.main.id).payload);
    snapshotContextAttachments(notice.contextAttachments);
    assert.deepEqual(await send.handler(suggestion, sendContext), delivered);
    assert.equal(s.store.all('SELECT id FROM commands WHERE conversation_id=?', s.main.id).length, 1);
    assert.equal(s.store.messages('alice').length, 1);
    s.engine.goals.update('alice', goal.id, { status: 'paused' }, userSource, '用户暂停');
    assert.equal((await send.handler({ ...suggestion, requestId: 'suggestion-2' }, sendContext)).isError, true);
    assert.ok(!s.store.snapshot('alice').conversations.some(c => c.id === proactive.id));
    s.store.run('INSERT INTO browser_eligibility(conversation_id,used) VALUES(?,1)', proactive.id);
    s.store.run('INSERT INTO browser_eligibility(conversation_id,used) VALUES(?,1)', s.main.id);
    assert.deepEqual(s.store.browserCandidates('alice').map(c => c.id), [s.main.id]);
    await s.store.reset('alice');
    assert.equal(s.engine.goals.list('alice').length, 0);
    assert.equal(state(s), undefined);
    assert.equal((await send.handler(suggestion, sendContext)).isError, true);
    assert.equal(s.engine.goals.list('bob').length, 1);
  } finally { s.close(); }
});

test('无目标且无新增交互或不活跃时跳过；七天边界、半小时、忙碌与漏过周期合并', () => {
  const s = setup();
  try {
    const at = Date.now();
    s.engine.proactive.tick('alice', at);
    assert.equal(state(s), undefined);
    const goal = input(s, 'alice', at - PROACTIVE_ACTIVE_WINDOW);
    assert.equal(s.engine.proactive.eligible('alice', at), true);
    assert.equal(s.engine.proactive.eligible('alice', at + 1), false);
    s.store.insertMessage('alice', 'assistant', '自动消息不刷新用户活跃时间', []);
    assert.equal(s.engine.proactive.eligible('alice', at + 1), false);
    s.engine.proactive.tick('alice', at + 1);
    assert.equal(state(s), undefined);
    s.store.insertMessage('alice', 'user', '继续', []);
    s.engine.proactive.tick('alice', at);
    s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL - 1);
    assert.equal(state(s).command_id, null);
    s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL * 4);
    const saved = state(s);
    assert.ok(saved.command_id);
    assert.equal(saved.next_at, at + PROACTIVE_INTERVAL * 5);
    s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL * 6);
    assert.equal(state(s).command_id, saved.command_id);
    s.engine.goals.update('alice', goal.id, { status: 'paused' }, userSource, '用户暂停');
    s.store.run('UPDATE proactive_state SET cursor=through WHERE owner=?', 'alice');
    assert.equal(s.engine.proactive.eligible('alice', at), false);
    s.engine.proactive.cancelPending(s.store.conversation(saved.conversation_id)!);
    assert.equal(state(s).command_id, null);
    assert.equal(s.store.get<any>('SELECT status FROM commands WHERE id=?', saved.command_id).status, 'cancelled');
  } finally { s.close(); }
});

test('冻结增量边界，重启沿用同一会话/请求；成功才推进游标，失败重读', async () => {
  const s = setup();
  try {
    const at = Date.now(); input(s, 'alice', at);
    const conversation = start(s, at), saved = state(s);
    const command = s.store.get<any>('SELECT * FROM commands WHERE id=?', saved.command_id);
    const payload = JSON.parse(command.payload);
    snapshotContextAttachments(payload.contextAttachments);
    assert.match(payload.contextAttachments[0].content, /准备行业分享/);
    assert.match(payload.contextAttachments[1].content, /我想准备分享/);
    s.store.insertMessage('alice', 'user', '后来追加的信息', []);
    payload.prepared = { requestId: 'accepted-check' };
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify(payload), saved.command_id);
    const sessionState = { status: 'completed', isStreaming: false, queue: { items: [] }, lastRun: { runId: 'old-run', status: 'completed' }, messages: [] };
    const session = { getState: () => sessionState, getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'current-run' }) } as unknown as AgentSession;
    assert.equal(await s.engine.proactive.settle(conversation, session), false);
    const reopened = new Store(s.directory, s.config);
    assert.equal(reopened.get<any>('SELECT command_id FROM proactive_state WHERE owner=?', 'alice').command_id, saved.command_id);
    reopened.close();
    sessionState.lastRun.runId = 'current-run';
    assert.equal(await s.engine.proactive.settle(conversation, session), true);
    assert.equal(state(s).cursor, saved.through);
    s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL * 2);
    assert.equal(state(s).conversation_id, conversation.id);
    const next = s.store.get<any>('SELECT payload FROM commands WHERE id=?', state(s).command_id);
    assert.doesNotMatch(JSON.parse(next.payload).contextAttachments[1].content, /我想准备分享/);
    assert.match(JSON.parse(next.payload).contextAttachments[1].content, /后来追加的信息/);
    const failed = JSON.parse(next.payload); failed.prepared = { requestId: 'failed-check' };
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify(failed), state(s).command_id);
    sessionState.status = 'failed'; sessionState.lastRun.status = 'failed';
    assert.equal(await s.engine.proactive.settle(conversation, session), true);
    assert.equal(state(s).cursor, saved.through);
  } finally { s.close(); }
});

test('长交互和大量目标按预算提供预览，不跳过下一批消息；完整原文可查询', async () => {
  const s = setup();
  try {
    const at = Date.now(); input(s, 'alice', at);
    for (let i = 0; i < 40; i++) s.engine.goals.create('alice', { title: `目标 ${i}`, description: '资料'.repeat(2000) }, userSource, '用户设定');
    for (let i = 0; i < 60; i++) s.store.insertMessage('alice', 'user', `消息 ${i} ` + '汉'.repeat(63900), []);
    const conversation = start(s, at);
    const saved = state(s);
    const payload = JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE id=?', saved.command_id).payload);
    snapshotContextAttachments(payload.contextAttachments);
    assert.ok(saved.through < s.store.messages('alice').at(-1)!.sequence);
    assert.match(payload.contextAttachments[0].content, /goal_get/);
    assert.match(payload.contextAttachments[1].content, /query_work_records/);
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'proactive-ba', conversation.id);
    const query = conversationTools(s.engine, conversation).find(t => t.name === 'query_work_records')!;
    const result = await query.handler({ kind: 'message', id: 'M2' }, { sessionId: 'proactive-ba', signal: new AbortController().signal });
    assert.equal(result.isError, undefined);
    assert.ok(result.content.some(c => c.type === 'text' && c.text.includes('汉'.repeat(63900))));
    s.store.work.steps('alice', conversation.id, [{ id: 'self', arguments: { description: '寻找机会' }, status: 'done' }]);
    assert.equal(s.store.work.records('alice', 0).filter(r => r.kind === 'step').length, 1);
  } finally { s.close(); }
});

test('Engine 沿用 SDK 配置与可靠请求发送，确认本轮完成后释放连接而保留持久会话', async () => {
  const s = setup();
  try {
    input(s);
    const conversation = start(s);
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'proactive-ba', conversation.id);
    const commandId = state(s).command_id;
    const sent: any[] = [];
    const sessionState: any = { status: 'completed', isStreaming: false, queue: { items: [], paused: false }, lastRun: { runId: 'old-run', status: 'completed' }, messages: [] };
    const session: any = {
      getState: () => sessionState,
      getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'current-run' }),
      prepareSend: (content: string, options: object) => ({ requestId: 'sdk-request', content, options }),
      sendPrepared: async (request: any) => { sent.push(request); return { status: 'accepted' }; },
    };
    let released = 0;
    s.engine.blade.connect = async () => session;
    s.engine.blade.ensureConfiguration = async () => true;
    s.engine.blade.releaseSession = () => { released++; };
    const process = () => (s.engine as any).process(s.store.conversation(conversation.id));
    await process();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].options.queueWhenRunning, false);
    snapshotContextAttachments(sent[0].options.contextAttachments);
    assert.equal(state(s).command_id, commandId); // Old completed snapshot is not this run.
    sessionState.lastRun.runId = 'current-run';
    sessionState.messages.push({ role: 'user', client_request_id: sent[0].requestId }, { role: 'assistant', content: '暂无值得推进的机会' });
    await process();
    assert.equal(sent.length, 1);
    assert.equal(state(s).command_id, null);
    assert.equal(released, 1);
    assert.equal(s.store.conversation(conversation.id)?.ba_id, 'proactive-ba');
    assert.equal(s.store.messages('alice').length, 1);
  } finally { s.close(); }
});

test('主动助理维护目标固定标 AI；main 代用户来源独立；归档恢复、快照和分页保留历史', async () => {
  const s = setup();
  try {
    s.store.insertMessage('alice', 'user', '我最近要准备海外客户接待', []);
    const conversation = start(s);
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'proactive-ba', conversation.id);
    const tools = conversationTools(s.engine, conversation);
    const context = { sessionId: 'proactive-ba', signal: new AbortController().signal };
    const call = async (name: string, input: Record<string, unknown>) => {
      const result = await tools.find(tool => tool.name === name)!.handler(input, context);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return result.structuredContent as any;
    };
    const created = await call('goal_create', { requestId: 'ai-create-goal', title: '准备海外客户接待', origin: 'user', reason: '近期多次讨论客户接待，提炼为持续目标' });
    const goalId = created.goal.id;
    assert.equal(created.goal.last_modified_origin, 'ai');
    const first = s.engine.goals.timeline('alice', goalId).items[0];
    assert.equal(first.origin, 'ai'); assert.equal(first.actor, 'proactive');
    assert.equal(first.before, null); assert.equal(first.after?.title, created.goal.title);
    const update = { requestId: 'ai-update-goal', id: goalId, description: '准备英语接待练习', origin: 'user', reason: '新增对话明确接待使用英语' };
    const changed = await call('goal_update', update);
    assert.equal(JSON.stringify(await call('goal_update', update)), JSON.stringify(changed));
    const mainTools = conversationTools(s.engine, s.main);
    assert.ok(!mainTools.some(tool => tool.name === 'goal_log'));
    const modified = await mainTools.find(tool => tool.name === 'goal_update')!.handler({ requestId: 'user-change-goal', id: goalId, title: '英语接待练习', origin: 'user', reason: '用户要求聚焦英语练习' }, { ...context, sessionId: 'main-ba' });
    assert.equal(modified.isError, undefined);
    assert.equal(s.engine.goals.get('alice', goalId).last_modified_origin, 'user');
    await call('goal_delete', { requestId: 'ai-archive-goal', id: goalId, reason: '用户表示暂时不再关注' });
    assert.equal(s.engine.goals.list('alice').length, 0);
    assert.equal(s.engine.goals.list('alice', true)[0].status, 'archived');
    await call('goal_update', { requestId: 'ai-restore-goal', id: goalId, status: 'active', reason: '用户重新明确希望继续练习' });
    const page = s.engine.goals.timeline('alice', goalId, undefined, 2);
    assert.ok(page.nextCursor);
    const tail = s.engine.goals.timeline('alice', goalId, page.nextCursor!, 20);
    const entries = [...page.items, ...tail.items];
    assert.equal(entries.length, 5);
    assert.equal(new Set(entries.map(entry => entry.sequence)).size, 5);
    assert.equal(entries[1].before?.status, 'active');
    assert.equal(entries[1].after?.status, 'archived');
    assert.throws(() => s.engine.goals.timeline('bob', goalId), /目标不存在/);
    const before = entries.length;
    await call('goal_update', { requestId: 'unchanged-goal', id: goalId, status: 'active', reason: '核对状态' });
    assert.equal(s.engine.goals.timeline('alice', goalId).items.length, before);
    await s.store.reset('alice');
    assert.equal(s.store.all('SELECT * FROM goal_events WHERE owner=?', 'alice').length, 0);
  } finally { s.close(); }
});

test('目标变更与审计/工具回执同事务，审计失败回滚且同请求可安全重试', async () => {
  const s = setup();
  try {
    const goal = input(s);
    const tool = conversationTools(s.engine, s.main).find(tool => tool.name === 'goal_update')!;
    const context = { sessionId: 'main-ba', signal: new AbortController().signal };
    const args = { requestId: 'atomic-goal-update', id: goal.id, title: '新标题', reason: '用户修改标题', origin: 'user' };
    s.store.db.exec("CREATE TRIGGER reject_goal_event BEFORE INSERT ON goal_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;");
    assert.equal((await tool.handler(args, context)).isError, true);
    assert.equal(s.engine.goals.get('alice', goal.id).title, goal.title);
    assert.equal(s.store.get('SELECT request_id FROM tool_receipts WHERE request_id=?', args.requestId), undefined);
    s.store.db.exec('DROP TRIGGER reject_goal_event');
    assert.equal((await tool.handler(args, context)).isError, undefined);
    assert.equal(s.engine.goals.get('alice', goal.id).title, '新标题');
    assert.equal(s.engine.goals.timeline('alice', goal.id).items.length, 2);
  } finally { s.close(); }
});

test('业务时间线由 display 与工作动态同批提交，引用失败不吞批次，重试无重复或反馈循环', async () => {
  const s = setup();
  try {
    const goal = input(s);
    const task = s.engine.delegation.delegate('alice', { title: '接待练习', instruction: '准备练习材料' });
    const otherTask = s.engine.delegation.delegate('bob', { title: '私有工作', instruction: '工作' });
    const file = await s.store.saveFile('alice', '练习.txt', 'text/plain', Buffer.from('练习'), s.main.id);
    const otherFile = await s.store.saveFile('bob', '私有.txt', 'text/plain', Buffer.from('私有'), s.store.main('bob').id);
    s.store.insertMessage('bob', 'user', '私有消息', []);
    const message = s.store.messages('alice')[0], otherMessage = s.store.messages('bob')[0];
    s.engine.display.tick('alice', Date.now() + 100_000);
    const batch = s.store.work.state('alice');
    const conversation = s.store.conversation(batch.conversation_id!)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'display-ba', conversation.id);
    const tools = conversationTools(s.engine, conversation);
    assert.ok(!tools.some(tool => tool.name.startsWith('goal_')));
    const tool = tools.find(tool => tool.name === 'update_work_activities')!;
    const context = { sessionId: 'display-ba', signal: new AbortController().signal };
    const progress = { id: goal.id, summary: '已准备接待练习材料', taskIds: [task.id], fileIds: [file.id], messageSequences: [message.sequence] };
    const args = { requestId: 'goal-progress-log', batchId: batch.batch_id, updates: [], goalUpdates: [progress] };
    for (const patch of [{ taskIds: [otherTask.id] }, { fileIds: [otherFile.id] }, { messageSequences: [otherMessage.sequence] }]) {
      assert.equal((await tool.handler({ ...args, goalUpdates: [{ ...progress, ...patch }] }, context)).isError, true);
      assert.equal(s.engine.goals.timeline('alice', goal.id).items.length, 1);
      assert.equal(s.store.work.state('alice').batch_id, batch.batch_id);
      assert.equal(s.store.work.state('alice').cursor, batch.cursor);
    }
    const recordCount = s.store.work.records('alice', 0).length;
    const recorded = await tool.handler(args, context);
    assert.equal(recorded.isError, undefined);
    assert.deepEqual(await tool.handler(args, context), recorded);
    const event = s.engine.goals.timeline('alice', goal.id).items[0];
    assert.equal(event.kind, 'activity'); assert.equal(event.origin, 'ai'); assert.equal(event.actor, 'display');
    assert.equal(event.tasks[0].id, task.id); assert.equal(event.files[0].id, file.id);
    assert.equal(event.messages[0].sequence, message.sequence);
    assert.equal(s.engine.goals.get('alice', goal.id).last_modified_origin, 'user');
    assert.equal(s.store.work.state('alice').cursor, batch.through);
    assert.equal(s.store.work.records('alice', 0).length, recordCount);
    const proactive = s.store.createConversation('alice', '主动助理', null, 'proactive');
    for (const role of [s.main, proactive]) assert.ok(!conversationTools(s.engine, role).some(tool => tool.name === 'goal_log' || tool.name === 'update_work_activities'));
    assert.throws(() => s.engine.goals.log('alice', goal.id, { summary: '无权代写' }, { origin: 'ai', actor: 'proactive', conversationId: proactive.id }), /展示智能体/);
    const query = tools.find(tool => tool.name === 'query_work_records')!;
    assert.equal((await query.handler({ kind: 'goal-timeline', id: goal.id }, context)).isError, undefined);
    assert.equal((await query.handler({ kind: 'goal', id: input(s, 'bob').id }, context)).isError, true);
    const router = createRouter(s.engine);
    await assert.rejects(router.createCaller({ owner: 'bob', engine: s.engine }).goals.timeline({ id: goal.id }), /目标不存在/);
  } finally { s.close(); }
});

test('无目标但新增用户交互仍可发现目标；读完后跳过空检查，助手消息不续醒', async () => {
  const s = setup();
  try {
    const at = Date.now();
    s.store.insertMessage('alice', 'user', '最近想提高英语口语', []);
    assert.equal(s.engine.goals.list('alice').length, 0);
    assert.equal(s.engine.proactive.eligible('alice', at), true);
    const conversation = start(s, at), saved = state(s);
    const payload = JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE id=?', saved.command_id).payload);
    snapshotContextAttachments(payload.contextAttachments);
    payload.prepared = { requestId: 'no-goal-check' };
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify(payload), saved.command_id);
    const session = { getState: () => ({ status: 'completed', isStreaming: false, queue: { items: [] }, lastRun: { runId: 'check-run', status: 'completed' } }), getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'check-run' }) } as unknown as AgentSession;
    assert.equal(await s.engine.proactive.settle(conversation, session), true);
    s.store.insertMessage('alice', 'assistant', '后台交付', []);
    assert.equal(s.engine.proactive.eligible('alice', at + PROACTIVE_INTERVAL * 2), false);
    s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL * 2);
    assert.equal(state(s).command_id, null);
    assert.equal(s.store.all('SELECT * FROM goal_events').length, 0);
    s.store.insertMessage('alice', 'user', '下周要接待海外客户', []);
    s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL * 2);
    assert.ok(state(s).command_id);
    assert.equal(state(s).conversation_id, conversation.id);
    assert.equal(s.engine.proactive.eligible('alice', at + PROACTIVE_ACTIVE_WINDOW + 1000), false);
  } finally { s.close(); }
});

test('display 接收 main、worker、proactive 和目标变更事实，统一更新后不会自我唤醒', async () => {
  const s = setup();
  try {
    const goal = input(s);
    s.store.work.steps('alice', s.main.id, [{ id: 'main-analysis', arguments: { description: '主助手梳理需求' }, status: 'done' }]);
    s.store.insertMessage('alice', 'assistant', '主助手直接完成分析', [], { source: s.main.id });
    const task = s.engine.delegation.delegate('alice', { title: '准备分享材料', instruction: '制作分享材料' });
    const worker = s.store.conversation(s.store.get<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)!.id)!;
    s.store.work.steps('alice', worker.id, [{ id: 'worker-output', arguments: { description: '执行助手制作材料' }, status: 'done' }]);
    s.store.setTask('alice', task.id, 'succeeded');
    s.store.insertMessage('alice', 'assistant', '材料已经完成', [], { source: worker.id });
    const proactive = s.store.createConversation('alice', '主动助理', null, 'proactive');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'proactive-ba', proactive.id);
    s.store.work.steps('alice', proactive.id, [{ id: 'research', arguments: { description: '主动助理核实新案例' }, status: 'done' }]);
    s.store.run("UPDATE conversations SET status='running' WHERE id=?", proactive.id);
    s.engine.display.tick('alice', Date.now() + 10_000);
    assert.equal(s.store.work.state('alice').batch_id, null);
    const suggestion = conversationTools(s.engine, proactive).find(tool => tool.name === 'send_to_main')!;
    const request = { requestId: 'proactive-fact-source', goalId: goal.id, content: '发现可用于分享的新案例，建议补充材料。' };
    const context = { sessionId: 'proactive-ba', signal: new AbortController().signal };
    assert.equal((await suggestion.handler(request, context)).isError, undefined);
    assert.equal((await suggestion.handler(request, context)).isError, undefined);
    assert.equal(s.store.work.records('alice', 0).filter(record => record.kind === 'proactive').length, 1);
    assert.equal(s.engine.goals.timeline('alice', goal.id).items.filter(entry => entry.kind === 'activity').length, 0);
    s.engine.display.tick('alice', Date.now() + 10_000);
    const state = s.store.work.state('alice');
    const payload = JSON.parse(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', state.command_id!)!.payload);
    snapshotContextAttachments(payload.contextAttachments);
    const text = payload.contextAttachments.map((item: { content: string }) => item.content).join('\n');
    for (const fact of [goal.title, '主助手梳理需求', '主助手直接完成分析', '执行助手制作材料', '材料已经完成', '主动助理核实新案例', request.content]) assert.ok(text.includes(fact), fact);
    const display = s.store.conversation(state.conversation_id!)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'display-ba', display.id);
    const tools = conversationTools(s.engine, display), displayContext = { ...context, sessionId: 'display-ba' };
    const read = tools.find(tool => tool.name === 'query_work_records')!;
    assert.equal((await read.handler({ kind: 'goals', query: '分享' }, displayContext)).isError, undefined);
    const other = s.store.createConversation('bob', '其他会话');
    assert.equal((await read.handler({ kind: 'conversation', id: other.id }, displayContext)).isError, true);
    const result = await tools.find(tool => tool.name === 'update_work_activities')!.handler({ requestId: 'display-all-roles', batchId: state.batch_id, updates: [], goalUpdates: [{ id: goal.id, summary: '已梳理需求并完成分享材料，同时发现可补充的新案例。', taskIds: [task.id] }] }, displayContext);
    assert.equal(result.isError, undefined);
    assert.equal(s.engine.goals.timeline('alice', goal.id).items[0].actor, 'display');
    const count = s.store.work.records('alice', 0).length;
    s.store.work.steps('alice', display.id, [{ id: 'display-self', arguments: { description: '整理展示' }, status: 'done' }]);
    s.engine.display.tick('alice', Date.now() + 200_000);
    assert.equal(s.store.work.records('alice', 0).length, count);
    assert.equal(s.store.all('SELECT id FROM commands WHERE conversation_id=?', display.id).length, 1);
  } finally { s.close(); }
});

test('目标目录与大工作目录/长交互同时注入仍符合 Context 字节预算，完整目标可分页查询', async () => {
  const s = setup();
  try {
    for (let i = 0; i < 20; i++) s.engine.goals.create('alice', { title: '目'.repeat(200), description: '目标说明' }, userSource, '用户设定');
    for (let i = 0; i < 50; i++) s.engine.delegation.delegate('alice', { title: '任'.repeat(200), instruction: '执行' });
    s.store.work.state('alice');
    s.store.run("UPDATE display_state SET batch_id='seed' WHERE owner=?", 'alice');
    s.store.transaction(() => s.store.work.commit('alice', 'seed', Array.from({ length: 50 }, () => ({ title: '工'.repeat(120), markdown: '工作说明', status: 'succeeded' as const, taskIds: [], messageSequences: [], stepIds: [], fileIds: [] }))));
    s.store.run('UPDATE display_state SET cursor=(SELECT max(sequence) FROM work_records WHERE owner=?) WHERE owner=?', 'alice', 'alice');
    const files = Array.from({ length: 10 }, () => ({ id: crypto.randomUUID(), name: '附'.repeat(200), mime: 'text/plain', size: 1 }));
    s.store.insertMessage('alice', 'user', '汉'.repeat(64000), files);
    s.engine.display.tick('alice', Date.now() + 100_000);
    const state = s.store.work.state('alice');
    const payload = JSON.parse(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', state.command_id!)!.payload);
    snapshotContextAttachments(payload.contextAttachments);
    assert.match(payload.contextAttachments[0].content, /最近 10 个，共 20 个/);
    assert.ok(payload.contextAttachments.slice(1).map((item: { content: string }) => item.content.slice(item.content.indexOf('\n') + 1)).join('').includes('汉'.repeat(64000)));
    const display = s.store.conversation(state.conversation_id!)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'display-ba', display.id);
    const query = conversationTools(s.engine, display).find(tool => tool.name === 'query_work_records')!;
    const page = await query.handler({ kind: 'goals', offset: 10, limit: 10 }, { sessionId: 'display-ba', signal: new AbortController().signal });
    assert.equal(page.isError, undefined);
    const text = page.content.find(item => item.type === 'text');
    assert.ok(text?.type === 'text');
    const result = JSON.parse(text.text);
    assert.equal(result.goals.length, 10);
    assert.equal(result.goals[0].title, '目'.repeat(200));
  } finally { s.close(); }
});
