import test from 'node:test';
import assert from 'node:assert/strict';
import type { SessionState } from '@blade-hq/agent-client';
import { describeActivity } from '../server/activity.js';
import { activityConversation } from '../web/activity.js';
const state = (toolStatus: string) => ({ status: 'running', connection: 'connected', isStreaming: true, queue: { session_id: 'main', revision: 1, pause_reason: null, items: [], paused: false }, messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'tool', name: 'Bash', status: toolStatus, arguments: JSON.stringify({ description: '生成 HTML 幻灯片' }) }] }] }) as Pick<SessionState, 'status' | 'connection' | 'isStreaming' | 'messages' | 'queue'>;

test('本轮调用工具后持续显示工作动画，工具间隙不切回思考', () => {
  const current = state('pending');
  current.messages[0].tool_calls![0].arguments = '{}';
  assert.equal(describeActivity({ ...current, messages: [] }).animation, 'thinking');
  for (const status of ['pending', 'done', 'error', 'cancelled'] as const) {
    current.messages[0].tool_calls![0].status = status;
    assert.equal(describeActivity(current).animation, 'working');
  }
  current.messages.push({ role: 'assistant', content: '' } as SessionState['messages'][number]);
  assert.equal(describeActivity(current).animation, 'working');
  current.messages.push(...state('pending').messages);
  assert.equal(describeActivity(current).animation, 'working');
  for (const status of ['completed', 'failed', 'interrupted', 'waiting_for_input'] as const) {
    assert.equal(describeActivity({ ...current, status, isStreaming: false }).animation, undefined);
  }
  assert.equal(describeActivity({ ...current, connection: 'reconnecting' }).animation, undefined);
  current.messages.push({ role: 'user', content: '继续' } as SessionState['messages'][number]);
  assert.equal(describeActivity(current).animation, 'thinking');
});

test('已结束的工具不再显示为当前动作，完成、等待和断线不显示工作动画', () => {
  assert.equal(describeActivity(state('pending')).description, '正在制作幻灯片');
  const parallel = state('pending');
  parallel.messages[0].tool_calls!.push({ name: 'plugin_inspect', id: 'inspect', status: 'pending', arguments: '{}' });
  assert.equal(describeActivity(parallel).description, '正在制作幻灯片');
  for (const status of ['done', 'error', 'cancelled']) assert.equal(describeActivity(state(status)).description, '正在处理');
  assert.equal(describeActivity({ ...state('pending'), status: 'completed', isStreaming: false }).phase, 'idle');
  assert.equal(describeActivity({ ...state('pending'), status: 'waiting_for_input' }).phase, 'waiting');
  assert.equal(describeActivity({ ...state('pending'), connection: 'reconnecting' }).phase, 'reconnecting');
});

test('只显示最新一轮工具，不把旧轮动作或内部委派机制展示给用户', () => {
  const current = state('pending');
  assert.equal(describeActivity({ ...current, messages: [...current.messages, { role: 'user', content: '继续' } as SessionState['messages'][number]] }).description, '正在处理');
  current.messages[0].tool_calls![0].name = 'mcp:delegate_task';
  assert.equal(describeActivity(current).description, '正在安排工作');
  current.messages[0].tool_calls![0].arguments = '尚未完成的 JSON';
  assert.doesNotThrow(() => describeActivity(current));
});

test('任务卡片保留本轮最近工具描述，不受工具结束和后续空消息影响', () => {
  const current = state('done');
  current.messages.push({ role: 'assistant', content: '' } as SessionState['messages'][number]);
  assert.equal(describeActivity(current).detail, '生成 HTML 幻灯片');
  assert.equal(describeActivity(current).description, '正在处理');
  current.messages.push({ role: 'assistant', content: '', tool_calls: [{ id: 'next', name: 'Bash', status: 'done', arguments: JSON.stringify({ description: '检查翻页效果' }) }] } as SessionState['messages'][number]);
  assert.equal(describeActivity(current).detail, '检查翻页效果');
  current.messages.push({ role: 'user', content: '改成浅绿色' } as SessionState['messages'][number]);
  assert.equal(describeActivity(current).detail, undefined);
});

test('活动快照保留最后有效工具意图，跨用户隔离且重启后不丢失', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Store } = await import('../server/store.js');
  const directory = await mkdtemp(join(tmpdir(), 'pa-activity-'));
  let store = new Store(directory, { baUrl: 'http://ba.test' });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  for (const owner of ['alice', 'bob']) store.run('INSERT INTO users VALUES(?,?,?)', owner, JSON.stringify({ id: owner, name: owner, avatar: null }), 'unused');
  const worker = store.createConversation('alice', '汇报', 'task-a');
  const other = store.createConversation('bob', '保密', 'task-b');
  const display = store.createConversation('alice', '内部整理', null, 'display');
  const initial = store.snapshot('alice');
  assert.ok(!initial.conversations.some(c => c.id === display.id));
  assert.deepEqual(initial.works, []);
  const description = () => store.snapshot('alice').conversations.find(c => c.id === worker.id)?.lastToolDescription;
  assert.equal(description(), undefined);
  store.debug('alice', worker.id, 'assistant', { tools: [
    { arguments: '{"description":"查找资料","command":"private-command"}', status: 'done' },
    { arguments: { description: '  检查交付文件  ' }, status: 'pending', result: 'private-result' },
  ] }, 'first');
  assert.equal(description(), '检查交付文件');
  store.debug('alice', worker.id, 'assistant', { tools: [
    { arguments: '{"description":' }, { arguments: { description: ' ' } },
    { arguments: { description: 123 } }, { arguments: { command: 'private-command' } },
  ] }, 'partial');
  store.debug('alice', worker.id, 'assistant', { content: '内部最终回复' }, 'final');
  store.debug('bob', other.id, 'assistant', { tools: [{ arguments: { description: '不可泄露的意图' } }] });
  for (const status of ['running', 'completed', 'failed', 'stopped']) {
    store.run('UPDATE conversations SET status=? WHERE id=?', status, worker.id);
    assert.equal(description(), '检查交付文件');
  }
  // Updating an earlier message must not make it newer than a later tool call.
  store.debug('alice', worker.id, 'assistant', { tools: [{ arguments: { description: '发送报告' }, status: 'done' }] }, 'delivery');
  store.debug('alice', worker.id, 'assistant', { tools: [{ arguments: { description: '查找资料' }, status: 'done' }] }, 'first');
  assert.equal(description(), '发送报告');
  const second = store.createConversation('alice', '补充资料', 'task-c');
  store.debug('alice', second.id, 'assistant', { tools: [{ arguments: { description: '检查最新资料' } }] }, 'newest');
  const grouped = { id: 'work-record', work: { taskIds: ['task-a', 'task-c'] } };
  const conversations = store.snapshot('alice').conversations;
  assert.equal(activityConversation({ id: 'task-a' }, conversations)?.lastToolDescription, '发送报告');
  assert.equal(activityConversation(grouped, conversations)?.lastToolDescription, '检查最新资料');
  assert.equal(activityConversation({ id: 'empty', work: { taskIds: [] } }, conversations), undefined);
  store.debug('alice', worker.id, 'assistant', { tools: [{ arguments: { description: '旧消息状态更新' } }] }, 'delivery');
  assert.equal(activityConversation(grouped, store.snapshot('alice').conversations)?.lastToolDescription, '检查最新资料');
  const snapshot = JSON.stringify(store.snapshot('alice'));
  for (const secret of ['private-command', 'private-result', '内部最终回复', '不可泄露的意图']) assert.ok(!snapshot.includes(secret));
  store.close(); store = new Store(directory, { baUrl: 'http://ba.test' });
  assert.equal(description(), '旧消息状态更新');
  assert.equal(activityConversation(grouped, store.snapshot('alice').conversations)?.lastToolDescription, '检查最新资料');
});

test('消息已接收但尚未运行时，未暂停队列连续显示处理提示，暂停和终态不残留', () => {
  const base = { ...state('done'), status: 'completed' as const, isStreaming: false };
  for (const status of ['pending', 'delivering'] as const) {
    const queued = { ...base, queue: { ...base.queue, items: [{ id: 'input', status } as SessionState['queue']['items'][number]] } };
    assert.equal(describeActivity(queued).phase, 'working');
    assert.equal(describeActivity(queued).animation, 'thinking');
    assert.equal(describeActivity({ ...queued, status: 'running' }).phase, 'working');
    assert.equal(describeActivity({ ...queued, queue: { ...queued.queue, paused: true } }).phase, 'idle');
    assert.equal(describeActivity({ ...queued, status: 'waiting_for_input' }).phase, 'waiting');
    assert.equal(describeActivity({ ...queued, connection: 'reconnecting' }).phase, 'reconnecting');
  }
  for (const status of ['completed', 'failed', 'interrupted'] as const) assert.equal(describeActivity({ ...base, status }).phase, 'idle');
});
