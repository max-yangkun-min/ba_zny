import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

test('主助手无 description 的委派也入账；详情按活动与执行隔离、重启保留且不进入列表', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-work-detail-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  for (const id of ['alice', 'bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
  const engine = new Engine(store, config);
  engine.wake = () => {};
  try {
    const main = store.main('alice');
    const activities: string[] = [];
    for (const instruction of ['先查官方资料', '再查评测，最后交付全文']) {
      const command = store.command('alice', main.id, 'user', { content: `调研活动 ${activities.length + 1}` });
      const request = `request-${command}`;
      const execution = `run-${command}`;
      store.ledger.prepare(command, request);
      const source = store.ledger.bind(main.id, execution, request);
      activities.push(source.activityId);
      store.ledger.finish(command, execution, [
        { kind: 'message', input_run_id: execution, input_request_id: request, message: { role: 'assistant', tool_calls: [{ id: 'same-call-id', function: { name: 'mcp_personal-assistant__delegate_task', arguments: JSON.stringify({ title: '调研任务', instruction }) } }] } },
        { kind: 'message', input_run_id: execution, input_request_id: request, message: { role: 'tool', tool_call_id: 'same-call-id', content: JSON.stringify({ task: { instruction } }) } },
        { kind: 'run_end', run_id: execution, status: 'completed', output: '已委派' },
      ]);
    }
    const caller = createRouter(engine).createCaller({ owner: 'alice', engine });
    const other = createRouter(engine).createCaller({ owner: 'bob', engine });
    const first = store.ledger.steps('alice', activities[0])[0];
    const second = store.ledger.steps('alice', activities[1])[0];
    assert.equal(first.description, '委派任务：调研任务');
    assert.equal(first.toolName, 'mcp_personal-assistant__delegate_task');
    const detail = await caller.workToolDetail({ activityId: activities[0], stepId: first.id });
    assert.deepEqual(detail.arguments, { title: '调研任务', instruction: '先查官方资料' });
    assert.deepEqual(JSON.parse(String(detail.result)), { task: { instruction: '先查官方资料' } });
    await assert.rejects(other.workToolDetail({ activityId: activities[0], stepId: first.id }), { code: 'NOT_FOUND' });
    await assert.rejects(caller.workToolDetail({ activityId: activities[0], stepId: second.id }), { code: 'NOT_FOUND' });
    const summary = await caller.workDetail({ id: activities[0] });
    assert.ok(!JSON.stringify(summary.steps).includes('先查官方资料'));
    assert.ok(!JSON.stringify(store.snapshot('alice').works).includes('先查官方资料'));
    const reopened = new Store(directory, config);
    try { assert.deepEqual(reopened.ledger.toolDetail('alice', activities[0], first.id), detail); } finally { reopened.close(); }
  } finally { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('错误调用保留原始参数与结果，推送工具详情复用凭据脱敏', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-work-detail-redact-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  try {
    store.saveUser({ id: 'alice', name: 'alice', avatar: null }, 'token');
    const main = store.main('alice');
    const command = store.command('alice', main.id, 'user', { content: '测试' });
    store.ledger.prepare(command, 'request');
    const source = store.ledger.bind(main.id, 'run', 'request');
    store.ledger.finish(command, 'run', [
      { kind: 'message', input_run_id: 'run', input_request_id: 'request', message: { role: 'assistant', tool_calls: [
        { id: 'broken', function: { name: 'Bash', arguments: '{broken' } },
        { id: 'push', function: { name: 'mcp_personal-assistant__list_push_endpoints', arguments: '{}' } },
      ] } },
      { kind: 'message', input_run_id: 'run', input_request_id: 'request', message: { role: 'tool', tool_call_id: 'broken', _error: true, content: '参数格式错误' } },
      { kind: 'message', input_run_id: 'run', input_request_id: 'request', message: { role: 'tool', tool_call_id: 'push', content: JSON.stringify({ endpoints: [{ url: 'https://pa.test/api/push/private-token' }] }) } },
      { kind: 'run_end', run_id: 'run', status: 'failed' },
    ]);
    const steps = store.ledger.steps('alice', source.activityId);
    const broken = steps.find(step => step.toolId === 'broken')!;
    assert.equal(broken.completed, true);
    assert.equal(store.ledger.toolDetail('alice', source.activityId, broken.id)!.arguments, '{broken');
    assert.equal(store.ledger.toolDetail('alice', source.activityId, broken.id)!.result, '参数格式错误');
    const push = steps.find(step => step.toolId === 'push')!;
    assert.ok(!JSON.stringify(store.ledger.toolDetail('alice', source.activityId, push.id)).includes('private-token'));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('旧工作只读入口按自己的步骤定位 Debug 调用，不扫入其他会话', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-work-detail-readonly-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  const engine = new Engine(store, config);
  try {
    for (const id of ['alice', 'bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
    const main = store.main('alice');
    store.work.record('alice', `tool:${main.id}:old-call`, 'step', { status: 'done', description: '原有核查步骤', conversationId: main.id, taskId: main.task_id });
    const sequence = store.work.records('alice', 0)[0].sequence;
    const activityId = crypto.randomUUID();
    store.run('INSERT INTO work_activities VALUES(?,?,?,?,?,?,?,?)', activityId, 'alice', '原有工作', '', 'succeeded', JSON.stringify({ taskIds: [], messageSequences: [], stepIds: [sequence], fileIds: [] }), '2000-01-01', '2000-01-01');
    store.debug('alice', main.id, 'assistant', { tools: [{ id: 'old-call', name: 'Bash', arguments: '{"description":"原有核查步骤"}', result: '原始结果' }] });
    store.debug('bob', store.main('bob').id, 'assistant', { tools: [{ id: 'old-call', name: 'Bash', arguments: '{}', result: '别人的结果' }] });
    const caller = createRouter(engine).createCaller({ owner: 'alice', engine });
    const detail = await caller.workToolDetail({ activityId, stepId: sequence });
    assert.deepEqual(detail.arguments, { description: '原有核查步骤' });
    assert.equal(detail.result, '原始结果');
    await assert.rejects(createRouter(engine).createCaller({ owner: 'bob', engine }).workToolDetail({ activityId, stepId: sequence }), { code: 'NOT_FOUND' });
  } finally { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('同次执行接续新输入后，结果缺少请求标记仍按已归属调用返回，不串活动', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-work-detail-steer-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  try {
    store.saveUser({ id: 'alice', name: 'alice', avatar: null }, 'token');
    const main = store.main('alice');
    const commands = ['旧要求', '新的要求'].map((content, index) => {
      const command = store.command('alice', main.id, 'user', { content });
      store.ledger.prepare(command, `request-${index}`);
      store.ledger.consume(command, 'shared-run');
      return command;
    });
    const entries = [
      { kind: 'message', input_run_id: 'shared-run', client_request_id: 'request-0', message: { role: 'user' } },
      { kind: 'message', input_run_id: 'shared-run', input_request_id: 'request-0', message: { role: 'assistant', tool_calls: [{ id: 'old-tool', function: { name: 'Bash', arguments: '{"description":"旧步骤"}' } }] } },
      { kind: 'message', input_run_id: 'shared-run', run_id: 'shared-run', client_request_id: 'request-1', message: { role: 'user' } },
      { kind: 'message', input_run_id: 'shared-run', input_request_id: 'request-1', message: { role: 'assistant', tool_calls: [{ id: 'new-tool', function: { name: 'Bash', arguments: '{"description":"新步骤"}' } }] } },
      { kind: 'message', input_run_id: 'shared-run', message: { role: 'tool', tool_call_id: 'old-tool', content: '旧结果' } },
      { kind: 'message', input_run_id: 'shared-run', message: { role: 'tool', tool_call_id: 'new-tool', content: '新结果' } },
      { kind: 'run_end', run_id: 'shared-run', status: 'completed' },
    ];
    for (const [index, command] of commands.entries()) {
      store.ledger.finish(command, 'shared-run', entries);
      const activity = store.ledger.run(command)!.activity_id;
      const steps = store.ledger.steps('alice', activity);
      assert.equal(steps.length, 1);
      assert.equal(steps[0].toolId, index ? 'new-tool' : 'old-tool');
      assert.equal(store.ledger.toolDetail('alice', activity, steps[0].id)!.result, index ? '新结果' : '旧结果');
      assert.equal(store.get<{ status: string }>('SELECT status FROM activity_steps WHERE id=?', steps[0].id)!.status, 'done');
    }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
