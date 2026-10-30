import { toolSource } from './support.js';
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
  for (const owner of ['alice', 'bob']) engine.proactive.settings.save(owner, { quietStart: '00:00', quietEnd: '00:00' });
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
    const context = { sessionId: 'main-ba', ...toolSource(s.store, s.main.id), signal: new AbortController().signal };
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
    for (const name of ['goal_create', 'goal_update', 'goal_delete']) assert.ok(!proactiveTools.some(t => t.name === name));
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

test('无目标或不活跃时跳过；七天边界、两小时、忙碌与漏过周期合并', () => {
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

test('有进行中目标且无新增交互仍继续唤醒，只注入目标与交互，不携带工作目录', async () => {
  const s = setup();
  try {
    const at = Date.now(); input(s, 'alice', at);
    s.engine.delegation.delegate('alice', { title: '无关的软件工厂改造', instruction: '等待用户确认方案' });
    const conversation = start(s, at), saved = state(s);
    const payload = JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE id=?', saved.command_id).payload);
    payload.prepared = { requestId: 'completed-research' };
    s.store.run("UPDATE commands SET status='sent',payload=? WHERE id=?", JSON.stringify(payload), saved.command_id);
    const session = { getState: () => ({ status: 'completed', isStreaming: false, queue: { items: [] }, lastRun: { runId: 'research-run', status: 'completed' } }), getDelivery: async () => ({ status: 'accepted', queueStatus: 'consumed', executionId: 'research-run' }) } as unknown as AgentSession;
    assert.equal(await s.engine.proactive.settle(conversation, session), true);
    s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL * 2);
    const next = state(s);
    assert.ok(next.command_id);
    assert.equal(next.conversation_id, conversation.id);
    assert.equal(next.through, saved.through);
    const wake = JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE id=?', next.command_id).payload);
    snapshotContextAttachments(wake.contextAttachments);
    assert.deepEqual(wake.contextAttachments.map((item: { id: string }) => item.id), ['proactive-goals', 'proactive-interactions']);
    assert.ok(!JSON.stringify(wake).includes('无关的软件工厂改造'));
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
    assert.match(payload.contextAttachments[0].content, /## 准备行业分享/);
    assert.match(payload.contextAttachments[0].content, /### 目标说明\n关注有依据的新资料/);
    assert.match(payload.contextAttachments[0].content, /### 近期记录\n- .*目标变更：用户希望准备分享/);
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
    assert.equal(s.store.work.records('alice', 0).filter(r => r.kind === 'step').length, 0);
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
    assert.equal(sent[0].options.queueWhenRunning, true);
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

test('main 管理目标保留用户与 AI 来源；归档恢复、快照和分页保留历史', async () => {
  const s = setup();
  try {
    s.store.insertMessage('alice', 'user', '我最近要准备海外客户接待', []);
    const tools = conversationTools(s.engine, s.main);
    const context = { sessionId: 'main-ba', ...toolSource(s.store, s.main.id), signal: new AbortController().signal };
    const call = async (name: string, input: Record<string, unknown>) => {
      const result = await tools.find(tool => tool.name === name)!.handler(input, context);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return result.structuredContent as any;
    };
    const created = await call('goal_create', { requestId: 'ai-create-goal', title: '准备海外客户接待', origin: 'ai', reason: '近期多次讨论客户接待，提炼为持续目标' });
    const goalId = created.goal.id;
    assert.equal(created.goal.last_modified_origin, 'ai');
    const first = s.engine.goals.timeline('alice', goalId).items[0];
    assert.equal(first.origin, 'ai'); assert.equal(first.actor, 'main');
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
    const context = { sessionId: 'main-ba', ...toolSource(s.store, s.main.id), signal: new AbortController().signal };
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

test('没有进行中目标时新消息不触发空检查；其他用户目标不影响唤醒', () => {
  const s = setup();
  try {
    const at = Date.now();
    input(s, 'bob', at);
    s.store.insertMessage('alice', 'user', '最近想提高英语口语', []);
    assert.equal(s.engine.proactive.eligible('alice', at), false);
    s.engine.proactive.tick('alice', at);
    s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL);
    assert.equal(state(s), undefined);
    assert.equal(s.store.all("SELECT * FROM commands WHERE owner=?", 'alice').length, 0);
    const goal = input(s, 'alice', at);
    s.engine.goals.update('alice', goal.id, { status: 'paused' }, userSource, '用户暂停');
    s.store.insertMessage('alice', 'user', '下周接待客户', []);
    assert.equal(s.engine.proactive.eligible('alice', at), false);
    s.engine.goals.update('alice', goal.id, { status: 'active' }, userSource, '用户恢复');
    assert.equal(s.engine.proactive.eligible('alice', at), true);
  } finally { s.close(); }
});

test('免打扰固定上海时区与跨午夜边界计算，白天恢复只执行一次，管理员配置隔离并持久化', async () => {
  const s = setup();
  try {
    const settings = s.engine.proactive.settings;
    settings.save('alice', {});
    const allowed = (value: string) => settings.allowed('alice', Date.parse(value));
    assert.equal(allowed('2026-10-23T15:59:00Z'), true);
    assert.equal(allowed('2026-10-23T16:00:00Z'), false);
    assert.equal(allowed('2026-10-23T23:59:00Z'), false);
    assert.equal(allowed('2026-10-24T00:00:00Z'), true);
    settings.save('alice', { quietStart: '22:00', quietEnd: '07:00' });
    assert.equal(allowed('2026-10-24T13:59:00Z'), true); assert.equal(allowed('2026-10-24T14:00:00Z'), false);
    assert.equal(allowed('2026-10-24T23:00:00Z'), true);
    assert.throws(() => settings.save('alice', { quietStart: '25:00' }));
    settings.save('alice', {});
    const at = Date.parse('2026-10-23T14:00:00Z'); input(s, 'alice', at);
    s.engine.proactive.tick('alice', at); s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL);
    assert.equal(state(s).command_id, null);
    s.engine.proactive.tick('alice', Date.parse('2026-10-24T00:00:00Z'));
    const command = state(s).command_id; assert.ok(command);
    s.engine.proactive.tick('alice', Date.parse('2026-10-24T00:01:00Z')); assert.equal(state(s).command_id, command);
    s.engine.blade.client = owner => ({ auth: { getMe: async () => ({ is_admin: owner === 'alice' }) } }) as any;
    const router = createRouter(s.engine), caller = (owner?: string) => router.createCaller({ owner, engine: s.engine });
    await assert.rejects(caller('bob').proactive.configure({ intervalMinutes: 60 }));
    await assert.rejects(caller().proactive.save({}));
    assert.equal((await caller('alice').proactive.configure({ intervalMinutes: 240 })).intervalMinutes, 240);
    const previous = settings.preferences('alice');
    assert.deepEqual(await caller('alice').proactive.preferences(), previous);
    await caller('bob').proactive.save({ quietStart: '23:00', quietEnd: '06:00' }); assert.deepEqual(settings.preferences('alice'), previous);
    const reopened = new Store(s.directory, s.config); try { assert.equal(reopened.get<any>('SELECT interval_minutes FROM proactive_settings').interval_minutes, 240); assert.ok(reopened.get('SELECT owner FROM proactive_preferences WHERE owner=?', 'alice')); } finally { reopened.close(); }
  } finally { s.close(); }
});

test('无浏览器偏好采用上海默认窗口，已有窗口不受旧时区影响', () => {
  const s = setup();
  try {
    s.store.run('DELETE FROM proactive_preferences');
    const allowed = (at: string) => s.engine.proactive.settings.allowed('alice', Date.parse(at));
    assert.equal(allowed('2026-10-23T15:59:59Z'), true);
    assert.equal(allowed('2026-10-23T16:00:00Z'), false);
    assert.equal(allowed('2026-10-24T00:00:00Z'), true);
    s.store.run('INSERT INTO proactive_preferences(owner,value) VALUES(?,?)', 'alice', JSON.stringify({ timeZone: 'America/New_York', quietStart: '22:00', quietEnd: '07:00' }));
    assert.deepEqual(s.engine.proactive.settings.preferences('alice'), { quietStart: '22:00', quietEnd: '07:00' });
    assert.equal(allowed('2026-10-24T14:00:00Z'), false);
    const at = Date.parse('2026-10-24T02:00:00Z'); input(s, 'alice', at); start(s, at);
    const payload = JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE id=?', state(s).command_id).payload);
    assert.match(payload.contextAttachments[0].content, /Asia\/Shanghai/);
    assert.match(payload.contextAttachments[0].content, /12:00:00/);
    assert.doesNotMatch(payload.contextAttachments[0].content, /用户时区.*未知/);
  } finally { s.close(); }
});

test('超预算目标依实际检查持久轮转，无变化检查不写动态，重启继续剩余批次', async () => {
  const s = setup();
  try {
    const at = Date.now(); input(s, 'alice', at);
    for (let i = 0; i < 35; i++) s.engine.goals.create('alice', { title: `目标 ${i}`, description: '说明'.repeat(2000) }, userSource, '用户设定');
    const conversation = start(s, at);
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', conversation.id, conversation.id);
    const before = s.store.all('SELECT sequence FROM goal_events').length;
    const seen = new Set<string>();
    for (let round = 0; seen.size < 36 && round < 12; round++) {
      const payload = JSON.parse(s.store.get<any>('SELECT payload FROM commands WHERE id=?', state(s).command_id).payload);
      const material = payload.contextAttachments[0].content as string;
      const ids = [...material.matchAll(/目标 ID：([\w-]+)/g)].map(match => match[1]);
      assert.ok(ids.length > 0 && ids.length < 36);
      assert.ok(material.length < 17_000);
      const tool = conversationTools(s.engine, conversation).find(t => t.name === 'goal_check')!;
      for (const goalId of ids) {
        const args = { requestId: `check-${round}-${goalId}`, goalId, conclusion: '已核对原资料，没有新事实', nextStep: '收到新发布后核对差异', waitingFor: '等待公开新发布', actionId: null };
        const output = await tool.handler(args, { sessionId: conversation.id, signal: new AbortController().signal });
        assert.equal(output.isError, undefined, JSON.stringify(output));
        assert.deepEqual(await tool.handler(args, { sessionId: conversation.id, signal: new AbortController().signal }), output);
        seen.add(goalId);
      }
      const reopened = new Store(s.directory, s.config);
      try { assert.ok(reopened.get<any>('SELECT continuation FROM goals WHERE id=?', ids[0]).continuation); } finally { reopened.close(); }
      // This test exercises batching, not runner completion (covered by the cycle integration).
      s.store.run("UPDATE commands SET status='sent' WHERE id=?", state(s).command_id);
      s.store.run('UPDATE proactive_state SET command_id=NULL WHERE owner=?', 'alice');
      s.engine.proactive.tick('alice', at + PROACTIVE_INTERVAL * (round + 2));
    }
    assert.equal(seen.size, 36);
    assert.equal(s.store.all('SELECT sequence FROM goal_events').length, before);
    assert.equal(s.store.messages('alice').length, 1);
    assert.equal(s.store.rules('alice').length, 0);
  } finally { s.close(); }
});
