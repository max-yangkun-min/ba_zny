import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools, DISPLAY_TOOLS } from '../server/tools.js';
import { snapshotContextAttachments } from '../../../web/packages/agent-client/src/schemas/context-attachments.js';
import { renderWorkRecords } from '../server/display.js';
import { testConfig } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-display-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'alice-token');
  store.saveUser({ id: 'bob', name: 'Bob', avatar: null }, 'bob-token');
  const engine = new Engine(store, config);
  engine.wake = () => {};
  return { directory, store, engine, close() { engine.close(); store.db.close(); rmSync(directory, { recursive: true, force: true }); } };
}

const update = { title: '报告', markdown: '# 已交付', status: 'succeeded' as const, taskIds: [], messageSequences: [], stepIds: [], fileIds: [] };

test('工具 description 的状态原地变化产生增量，token 更新不重复记录；步骤使用稳定引用与最新状态', () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const tools = [{ id: 'call-1', arguments: JSON.stringify({ description: '查询资料' }), status: 'pending' }];
    const write = (content: string) => s.store.debugMessages('alice', main.id, [{ identity: 'entry-1', kind: 'assistant', data: { content, tools } }]);
    write('a'); write('ab'); write('abc');
    assert.equal(s.store.work.records('alice', 0).length, 1);
    const first = s.store.work.records('alice', 0)[0].sequence;
    tools[0].status = 'done'; write('abc');
    assert.equal(s.store.work.records('alice', first).length, 1);
    assert.equal(s.store.work.progress('alice', [first])[0].completed, true);
    assert.match(renderWorkRecords(s.store.work.records('alice', first)), new RegExp(`S${first}`));
    assert.equal(s.store.work.records('bob', 0).length, 0);
  } finally { s.close(); }
});

test('同名主助手和子智能体步骤按真实来源分组，保留精确调用 ID', () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const worker = s.store.createConversation('alice', '报告', 'task-report');
    for (const conversation of [main, worker]) s.store.work.steps('alice', conversation.id, [{ id: `call:${conversation.id}`, arguments: { description: '查询资料' }, status: 'done' }]);
    const ids = s.store.work.records('alice', 0).filter(record => record.kind === 'step').map(record => record.sequence);
    const steps = s.store.work.progress('alice', ids);
    assert.equal(steps.length, 2);
    assert.deepEqual(steps.filter(step => !step.taskId).map(step => step.conversationId), [main.id]);
    assert.equal(steps.find(step => step.taskId === 'task-report')?.toolId, `call:${worker.id}`);
    assert.throws(() => s.store.work.progress('bob', ids), /步骤引用不存在/);
  } finally { s.close(); }
});

test('对话按时间穿插 Worker 摘要，只有真实消息使用 M 编号，不含 Debug/会话映射/内部任务提示词', () => {
  const s = setup();
  try {
    const original = s.store.insertMessage('alice', 'user', '制作报告', []);
    const worker = s.store.createConversation('alice', '报告', 'task-report');
    s.store.work.steps('alice', worker.id, [{ id: 'tool', arguments: { description: '首先查资料' }, status: 'done' }]);
    s.store.insertMessage('alice', 'user', '另外起个名字', [], { replyTo: original });
    const md = renderWorkRecords(s.store.work.records('alice', 0));
    assert.ok(md.indexOf('M1 User') < md.indexOf('Worker'));
    assert.ok(md.indexOf('Worker') < md.indexOf('M2 User'));
    assert.match(md, /M2 User[^\n]*引用 M1/);
    assert.doesNotMatch(md, /debug|conversation_id|tool_index/);
  } finally { s.close(); }
});

test('展示会话与主助手唯一性隔离，自身观察不会产生业务记录或出现在用户会话快照', () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const display = s.store.createConversation('alice', '整理', null, 'display');
    s.store.work.steps('alice', display.id, [{ id: 'self', arguments: { description: '整理工作' }, status: 'done' }]);
    assert.equal(s.store.work.records('alice', 0).length, 0);
    assert.equal(s.store.main('alice').id, main.id);
    assert.deepEqual(s.store.snapshot('alice').conversations.map(c => c.id), [main.id]);
    assert.deepEqual(conversationTools(s.engine, display).map(t => t.name), [...DISPLAY_TOOLS]);
  } finally { s.close(); }
});

test('冻结批次上界，空闲合并触发、运行时不重复触发，保存与游标确认幂等且不吞后续消息', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    s.store.insertMessage('alice', 'user', '查询行情', []);
    const initial = s.store.work.state('alice');
    s.engine.display.tick('alice', initial.started_at + 10_000);
    const state = s.store.work.state('alice');
    assert.ok(state.batch_id);
    const display = s.store.conversation(state.conversation_id!)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'display-ba', display.id);
    const command = s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', state.command_id!)!;
    const payload = JSON.parse(command.payload);
    assert.equal(payload.contextAttachments[0].update_format, 'diff');
    assert.match(payload.contextAttachments[1].content, /M1 User/);
    assert.match(payload.contextAttachments[0].content, /已整理工作[\s\S]*待归类任务/);
    s.engine.display.tick('alice', initial.started_at + 120_000);
    assert.equal(s.store.get<{ n: number }>('SELECT count(*) n FROM commands WHERE conversation_id=?', display.id)!.n, 1);
    s.store.insertMessage('alice', 'assistant', '新到的结果', []);
    const tool = conversationTools(s.engine, display).find(t => t.name === 'update_work_activities')!;
    const input = { requestId: 'display-commit-1', batchId: state.batch_id, updates: [{ ...update, messageSequences: [1] }] };
    const context = { sessionId: 'display-ba', signal: new AbortController().signal };
    const result = await tool.handler(input, context);
    assert.equal(result.isError, undefined);
    assert.deepEqual(await tool.handler(input, context), result);
    assert.equal(s.store.work.summaries('alice').length, 1);
    assert.equal(s.store.work.state('alice').cursor, state.through);
    assert.equal(s.store.work.records('alice', state.through).length, 1);
    assert.equal((await tool.handler(input, { ...context, sessionId: 'wrong' })).isError, true);
    await s.store.reset('alice');
    assert.equal((await tool.handler(input, context)).isError, true);
    assert.equal(s.store.work.summaries('alice').length, 0);
  } finally { s.close(); }
});

test('跨用户引用拒绝且整个批次回滚；重启保留未确认批次', () => {
  const s = setup();
  try {
    const state = s.store.work.state('alice');
    s.store.run('UPDATE display_state SET batch_id=?,through=? WHERE owner=?', 'batch-test', 12, 'alice');
    s.store.insertMessage('bob', 'user', '私有消息', []);
    assert.throws(() => s.store.transaction(() => s.store.work.commit('alice', 'batch-test', [update, { ...update, messageSequences: [1] }])));
    assert.equal(s.store.work.summaries('alice').length, 0);
    assert.equal(s.store.work.state('alice').cursor, state.cursor);
    s.store.db.close();
    const reopened = new Store(s.directory, testConfig({ dataDir: s.directory }));
    assert.equal(reopened.work.state('alice').batch_id, 'batch-test');
    reopened.db.close();
  } finally { s.engine.close(); rmSync(s.directory, { recursive: true, force: true }); }
});

test('持续工作等待 90 秒才观察，长消息按完整字符分段且无内容丢失', () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    s.store.run("UPDATE conversations SET status='running' WHERE id=?", main.id);
    const content = '汉'.repeat(64000);
    s.store.insertMessage('alice', 'user', content, []);
    const state = s.store.work.state('alice');
    s.engine.display.tick('alice', state.started_at + 89_000);
    assert.equal(s.store.work.state('alice').batch_id, null);
    s.engine.display.tick('alice', state.started_at + 91_000);
    const started = s.store.work.state('alice');
    assert.ok(started.batch_id);
    const payload = JSON.parse(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', started.command_id!)!.payload);
    snapshotContextAttachments(payload.contextAttachments);
    const observations = payload.contextAttachments.slice(1) as { content: string; id: string }[];
    assert.equal(observations.length, 2);
    assert.ok(observations.every(c => Array.from(c.content).length <= 60000));
    assert.ok(observations.map(c => c.content.slice(c.content.indexOf('\n') + 1)).join('').includes(content));
    assert.ok(observations.every(c => c.id.includes(started.batch_id!)));
  } finally { s.close(); }
});


test('主助手已空闲但后台任务持续产生步骤时，90 秒后仍会观察，不被连续进展永久延迟', () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    s.store.run("UPDATE conversations SET status='completed' WHERE id=?", main.id);
    s.store.insertMessage('alice', 'user', '制作长报告', []);
    const task = s.engine.delegation.delegate('alice', { title: '长报告', instruction: '调研并制作' });
    const state = s.store.work.state('alice');
    s.store.work.record('alice', 'continuous-step', 'step', { description: '继续整理资料', status: 'pending', taskId: task.id }, new Date(state.started_at + 90_000).toISOString());
    s.engine.display.tick('alice', state.started_at + 89_000);
    assert.equal(s.store.work.state('alice').batch_id, null);
    s.engine.display.tick('alice', state.started_at + 91_000);
    assert.ok(s.store.work.state('alice').batch_id);
  } finally { s.close(); }
});


test('大量工作目录不会超出投递预算，较早工作仍可通过目录工具分页读取', async () => {
  const s = setup();
  try {
    s.store.work.state('alice');
    s.store.run('UPDATE display_state SET batch_id=? WHERE owner=?', 'seed', 'alice');
    s.store.transaction(() => s.store.work.commit('alice', 'seed', Array.from({ length: 70 }, () => ({ ...update, title: '报告'.repeat(60) }))));
    s.store.insertMessage('alice', 'user', '汉'.repeat(64000), []);
    const state = s.store.work.state('alice');
    s.engine.display.tick('alice', state.started_at + 10_000);
    const started = s.store.work.state('alice');
    const payload = JSON.parse(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', started.command_id!)!.payload);
    snapshotContextAttachments(payload.contextAttachments);
    assert.match(payload.contextAttachments[0].content, /最近 50 条，共 70 条/);
    assert.equal(s.store.work.directory('alice', 50).items.length, 20);
    const display = s.store.conversation(started.conversation_id!)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'display-page', display.id);
    const tool = conversationTools(s.engine, display).find(t => t.name === 'query_work_records')!;
    const result = await tool.handler({ kind: 'directory', offset: 50, limit: 50 }, { sessionId: 'display-page', signal: new AbortController().signal });
    assert.equal(result.isError, undefined);
    assert.equal(result.content.filter(c => c.type === 'text').map(c => c.text).join('').split('\n').filter(l => l.startsWith('- ')).length, 20);
  } finally { s.close(); }
});


test('整理失败清理已导入文件，重试不累积隐藏副本；成功回执保留文件', async () => {
  const s = setup();
  try {
    s.store.insertMessage('alice', 'user', '制作报告', []);
    s.engine.display.tick('alice', Date.now() + 10_000);
    const state = s.store.work.state('alice');
    const display = s.store.conversation(state.conversation_id!)!;
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'display-ba', display.id);
    const tool = conversationTools(s.engine, display).find(t => t.name === 'update_work_activities')!;
    const context = { sessionId: 'display-ba', signal: new AbortController().signal };
    const input = { requestId: 'import-work-files', batchId: state.batch_id, updates: [{ ...update,
      files: [{ name: 'report.html', path: 'report.html' }, { name: 'missing.html', path: 'missing.html' }] }] };
    s.engine.blade.file = async (_conversation, path) => {
      if (path === 'missing.html') throw new Error('文件不存在');
      return Buffer.from('<h1>报告</h1>');
    };
    const empty = () => {
      assert.equal(s.store.get<{ n: number }>('SELECT count(*) n FROM files')!.n, 0);
      assert.deepEqual(readdirSync(s.store.filesDir), []);
      assert.equal(s.store.work.state('alice').cursor, 0);
    };
    assert.equal((await tool.handler(input, context)).isError, true); empty();
    assert.equal((await tool.handler(input, context)).isError, true); empty();
    input.updates[0].files.pop();
    const invalid = { ...input, updates: [{ ...input.updates[0], stepIds: [999999] }] };
    assert.equal((await tool.handler(invalid, context)).isError, true); empty();
    assert.equal((await tool.handler(input, context)).isError, undefined);
    assert.equal((await tool.handler(input, context)).isError, undefined);
    assert.equal(s.store.get<{ n: number }>('SELECT count(*) n FROM files')!.n, 1);
    assert.equal(readdirSync(s.store.filesDir).length, 1);
  } finally { s.close(); }
});


test('未提交就结束后的新唤醒重新提供冻结记录，同一批次和可靠投递内容保持稳定', () => {
  const s = setup();
  try {
    s.store.insertMessage('alice', 'user', '只写一个标题', []);
    s.engine.display.tick('alice', Date.now() + 10_000);
    const first = s.store.work.state('alice');
    const payload = (command: string) => JSON.parse(s.store.get<{payload: string}>('SELECT payload FROM commands WHERE id=?',command)!.payload);
    const before = payload(first.command_id!);
    s.store.run("UPDATE commands SET status='sent' WHERE id=?", first.command_id!);
    s.store.run("UPDATE conversations SET status='completed' WHERE id=?",first.conversation_id!);
    s.store.insertMessage('alice','assistant','完成后的新结果',[]);
    s.engine.display.tick('alice',first.started_at + 60_001);
    const next = s.store.work.state('alice'), after = payload(next.command_id!);
    assert.equal(next.batch_id,first.batch_id);
    assert.equal(next.through,first.through);
    assert.equal(next.cursor,0);
    assert.equal(after.contextAttachments[0].id,before.contextAttachments[0].id);
    assert.equal(after.contextAttachments[1].id,before.contextAttachments[1].id);
    assert.notEqual(after.contextAttachments[1].content,before.contextAttachments[1].content);
    const body = (content: string) => content.slice(content.indexOf('\n') + 1);
    assert.equal(body(after.contextAttachments[1].content),body(before.contextAttachments[1].content));
    assert.doesNotMatch(after.contextAttachments[1].content,/完成后的新结果/);
    assert.deepEqual(payload(next.command_id!),after);
  } finally { s.close(); }
});
