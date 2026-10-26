import assert from 'node:assert/strict';
import test from 'node:test';
import { toolInvocations, toolValue } from '../web/tool-invocations.js';
import type { DebugEntry } from '../shared/types.js';

test('tool snapshots keep the latest result for each call without merging same descriptions', () => {
  const entries = [
    { tools: [{ id: 'one', name: 'Bash', arguments: { description: '检查状态' } }, null, { id: 'invalid' }] },
    { tools: [{ id: 'one', name: 'Bash', arguments: { description: '检查状态' }, result: 'done' }, { id: 'two', name: 'Bash', arguments: '{"description":"检查状态"}', result: 'different' }] },
  ].map((data, id) => ({ id, data, conversationId: 'conversation', kind: 'tool', createdAt: '' })) satisfies DebugEntry[];
  const tools = toolInvocations(entries);
  assert.equal(tools.length, 2);
  assert.equal(tools[0].result, 'done');
  assert.equal(tools[1].result, 'different');
});

test('raw tool values retain plain text, format JSON and represent missing records', () => {
  assert.equal(toolValue('plain result'), 'plain result');
  assert.equal(toolValue('{"code":0}'), '{\n  "code": 0\n}');
  assert.equal(toolValue(undefined), '暂无记录');
  assert.equal(toolValue(null), 'null');
});

test('task reports use the matching task identity and retain separate submissions', async () => {
  const { taskReports } = await import('../web/tool-invocations.js');
  const entries = [
    { contextAttachments: [{ id: 'task:1', data: { taskId: 'task' }, content: 'first submission' }, { id: 'other:1', data: { taskId: 'other' }, content: 'unrelated' }] },
    { contextAttachments: [{ id: 'task:1', data: { taskId: 'task' }, content: 'first submission' }, { id: 'task:2', data: { taskId: 'task' }, content: 'second submission' }] },
  ].map((data, id) => ({ id, data, conversationId: 'main', kind: 'user', createdAt: '' })) satisfies DebugEntry[];
  assert.deepEqual(taskReports(entries, 'task'), ['first submission', 'second submission']);
  assert.deepEqual(taskReports(entries, 'missing'), []);
});
