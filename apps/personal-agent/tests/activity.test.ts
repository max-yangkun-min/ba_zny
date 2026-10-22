import test from 'node:test';
import assert from 'node:assert/strict';
import type { SessionState } from '@blade-hq/agent-client';
import { describeActivity } from '../server/activity.js';
const state = (toolStatus: string) => ({ status: 'running', connection: 'connected', isStreaming: true, queue: { session_id: 'main', revision: 1, pause_reason: null, items: [], paused: false }, messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'tool', name: 'Bash', status: toolStatus, arguments: JSON.stringify({ description: '生成 HTML 幻灯片' }) }] }] }) as Pick<SessionState, 'status' | 'connection' | 'isStreaming' | 'messages' | 'queue'>;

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
