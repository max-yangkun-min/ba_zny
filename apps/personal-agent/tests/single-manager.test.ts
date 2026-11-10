import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { mergeBackgroundInputs } from '../server/background-input.js';
import { testConfig } from './support.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pa-single-manager-'));
  const config = testConfig({ dataDir: dir });
  const store = new Store(dir, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const engine = new Engine(store, config); engine.wake = () => {};
  engine.attention.save('alice', { quietStart: '00:00', quietEnd: '00:00' });
  return { dir, config, store, engine, close() { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('两个目标到期合并一次，用户保持独立；重启不重复领取，冻结输入不重组', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const due = new Date(Date.now() + 60_000).toISOString();
    for (const title of ['回款', '说明会']) {
      const goal = s.engine.goals.create('alice', { title }, { actor: 'user', origin: 'user', conversationId: null }, '要求');
      s.engine.schedules.create('alice', { title, instruction: `继续${title}`, dueAt: due, workRefs: { goalId: goal.id } });
    }
    await s.engine.schedules.tick(new Date(due)); await s.engine.schedules.wait();
    const user = s.store.command('alice', main.id, 'user', { content: '诶我问你个事' });
    mergeBackgroundInputs(s.store, main.id);
    const rows = s.store.all<{ id: string; payload: string }>("SELECT * FROM commands WHERE status='pending' AND kind='instruction'");
    assert.equal(rows.length, 1);
    assert.match(rows[0].payload, /回款/); assert.match(rows[0].payload, /说明会/);
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', user)?.status, 'pending');
    assert.equal(new Set(s.store.all<{ command_id: string }>('SELECT command_id FROM schedule_runs').map(row => row.command_id)).size, 1);
    const frozen = { ...JSON.parse(rows[0].payload), prepared: { requestId: 'stable-request' } };
    s.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify(frozen), rows[0].id);
    s.store.command('alice', main.id, 'result', { content: '后来结果' });
    mergeBackgroundInputs(s.store, main.id);
    assert.deepEqual(JSON.parse(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', rows[0].id)!.payload), frozen);
    const reopened = new Store(s.dir, s.config), restarted = new Engine(reopened, s.config); restarted.wake = () => {};
    try {
      await restarted.schedules.tick(new Date(due)); await restarted.schedules.wait();
      assert.equal(reopened.all('SELECT * FROM schedule_runs').length, 2);
      assert.equal(reopened.all("SELECT * FROM commands WHERE kind='instruction' AND status='pending'").length, 1);
    } finally { restarted.close(); reopened.close(); }
  } finally { s.close(); }
});

for (const reason of ['work_in_flight', 'waiting', 'quiet_hours'] as const) test(`目标到期 ${reason} 代码跳过，保留待继续时间`, async () => {
  const s = setup();
  try {
    const goal = s.engine.goals.create('alice', { title: '回款' }, { actor: 'user', origin: 'user', conversationId: null }, '要求');
    if (reason === 'work_in_flight') s.engine.delegation.delegate('alice', { title: '核对', instruction: '核对', goalId: goal.id });
    if (reason === 'waiting') s.store.run('UPDATE goals SET continuation=? WHERE id=?', JSON.stringify({ conclusion: '尚无反馈', nextStep: '收到后核对', waitingFor: '客户回复' }), goal.id);
    const fallback = s.store.get<{ id: string; next_at: string }>("SELECT id,next_at FROM schedules WHERE json_extract(workRefs,'$.fallback')=1")!;
    if (reason === 'quiet_hours') s.engine.attention.allowed = () => false;
    // Schedules owns preferences too, so set a concrete quiet window around the due instant.
    if (reason === 'quiet_hours') {
      s.engine.attention.save('alice', { quietStart: '00:00', quietEnd: '23:59' });
      s.store.run("UPDATE schedules SET next_at='2026-11-03T02:00:00.000Z' WHERE id=?", fallback.id);
      fallback.next_at = '2026-11-03T02:00:00.000Z';
    }
    await s.engine.schedules.tick(new Date(fallback.next_at)); await s.engine.schedules.wait();
    assert.equal(s.store.all('SELECT * FROM schedule_runs').length, 0);
    assert.equal(s.store.all("SELECT * FROM commands WHERE conversation_id=?", s.store.main('alice').id).length, 0);
    assert.ok(s.engine.schedules.get('alice', fallback.id).next_at! > fallback.next_at);
    assert.match(s.store.get<{ data: string }>("SELECT data FROM debug WHERE kind='goal_check_skipped'")!.data, new RegExp(reason));
  } finally { s.close(); }
});

test('用户在后台运行时直接交 BA，已投递背景保留原身份，未投递背景继续等待', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice'); s.store.run("UPDATE conversations SET ba_id='main-ba' WHERE id=?", main.id);
    const background = s.store.command('alice', main.id, 'instruction', { content: '检查回款', prepared: { requestId: 'background-request' } });
    s.store.ledger.prepare(background, 'background-request'); s.store.run("UPDATE commands SET status='sent' WHERE id=?", background);
    const pending = s.store.command('alice', main.id, 'result', { content: '后来结果' });
    const user = s.store.command('alice', main.id, 'user', { content: '诶我问你个事' });
    const sent: { content: string; options: { queueWhenRunning: boolean } }[] = [];
    const state = { connection: 'connected', status: 'running', isStreaming: true, messages: [], queue: { items: [], paused: false } };
    const session = { getState: () => state, prepareSend: (content: string, options: object) => ({ requestId: 'user-request', content, options }),
      sendPrepared: async (request: typeof sent[number]) => { sent.push(request); return { status: 'accepted' }; },
      getDelivery: async (requestId: string) => ({ status: 'accepted', queueStatus: 'consumed', executionId: requestId === 'background-request' ? 'background-execution' : 'user-execution' }),
    };
    s.engine.blade.connect = async () => session as never;
    s.engine.modelSettings.sendOptions = async () => ({});
    s.engine.blade.client = () => ({ sessions: { getRunResult: async () => null } }) as never;
    await (s.engine as unknown as { process(c: typeof main): Promise<void> }).process(s.store.conversation(main.id)!);
    assert.equal(sent.length, 1); assert.equal(sent[0].content, '诶我问你个事'); assert.equal(sent[0].options.queueWhenRunning, false);
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', user)?.status, 'sent');
    assert.equal(s.store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', pending)?.status, 'pending');
    assert.equal(s.store.ledger.run(background)?.request_id, 'background-request');
  } finally { s.close(); }
});

test('目标仍有在途任务，但有检查后新结果时允许唤醒验收', async () => {
  const s = setup();
  try {
    const goal = s.engine.goals.create('alice', { title: '回款' }, { actor: 'user', origin: 'user', conversationId: null }, '要求');
    s.engine.delegation.delegate('alice', { title: '仍在处理', instruction: '核对', goalId: goal.id });
    const done = s.engine.delegation.delegate('alice', { title: '已完成', instruction: '核对', goalId: goal.id });
    s.store.setTask('alice', done.id, 'succeeded');
    const schedule = s.store.get<{ next_at: string }>("SELECT next_at FROM schedules WHERE enabled=1 AND json_extract(workRefs,'$.goalId')=?", goal.id)!;
    await s.engine.schedules.tick(new Date(schedule.next_at)); await s.engine.schedules.wait();
    assert.equal(s.store.all('SELECT * FROM schedule_runs').length, 1);
    assert.equal(s.store.all("SELECT * FROM debug WHERE kind='goal_check_skipped'").length, 0);
  } finally { s.close(); }
});

test('不同既有活动的后台回执不合并，后续发布和委派保留原归属', () => {
  const s = setup(); try {
    const main = s.store.main('alice');
    const originals = ['工作甲', '工作乙'].map(content => s.store.command('alice', main.id, 'user', { content }));
    const activities = originals.map(command => s.store.ledger.run(command)!.activity_id);
    const receipts = activities.map((activityId, index) => s.store.command('alice', main.id, 'result', { activityId, content: `结果${index}` }));
    mergeBackgroundInputs(s.store, main.id);
    for (const [index, receipt] of receipts.entries()) {
      assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?', receipt)!.status, 'pending');
      s.store.ledger.prepare(receipt, `request-${index}`);
      const source = s.store.ledger.bind(main.id, `execution-${index}`, `request-${index}`);
      s.store.ledger.source.run(source, () => {
        const message = s.store.insertMessage('alice', 'assistant', `验收结果${index}`, []);
        s.store.ledger.publish('alice', message);
        assert.equal(s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_publications WHERE message_id=?', message)!.activity_id, activities[index]);
        const task = s.engine.delegation.delegate('alice', { title: `后续工作${index}`, instruction: '继续' });
        const run = s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_runs WHERE task_id=?', task.id)!;
        assert.equal(run.activity_id, activities[index]);
      });
    }
  } finally { s.close(); }
});


test('同活动合并回执不覆盖实际执行终态，列表详情及重新读取一致', () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const user = s.store.command('alice', main.id, 'user', { content: '运行中追加后的工作' });
    const activityId = s.store.ledger.run(user)!.activity_id;
    s.store.run("UPDATE activity_runs SET status='completed',execution_id='user-execution' WHERE command_id=?", user);
    const receipt = s.store.command('alice', main.id, 'result', { activityId, content: '计算完成' });
    const duplicate = s.store.command('alice', main.id, 'result', { activityId, content: '文件读取完成' });
    mergeBackgroundInputs(s.store, main.id);
    assert.equal(s.store.ledger.run(duplicate)!.status, 'merged');
    const check = (status: string) => {
      assert.equal(s.store.ledger.activity('alice', activityId)!.status, status);
      assert.equal(s.store.ledger.summaries('alice').find(item => item.id === activityId)!.status, status);
      assert.equal(s.store.ledger.directory('alice').items.find(item => item.id === activityId)!.status, status);
      const reopened = new Store(s.dir, s.config);
      try { assert.equal(reopened.ledger.activity('alice', activityId)!.status, status); }
      finally { reopened.close(); }
    };
    check('running'); // A queued surviving receipt is not a successful result yet.
    s.store.ledger.prepare(receipt, 'receipt-request');
    s.store.ledger.consume(receipt, 'receipt-execution');
    for (const [runtimeStatus, workStatus] of [['completed', 'succeeded'], ['failed', 'failed'], ['interrupted', 'stopped']] as const) {
      s.store.ledger.finish(receipt, 'receipt-execution', [{ kind: 'run_end', run_id: 'receipt-execution', status: runtimeStatus }]);
      check(workStatus);
    }
    s.store.run("UPDATE activity_runs SET status='merged' WHERE activity_id=?", activityId);
    check('stopped'); // A batch placeholder alone cannot manufacture a successful execution.
  } finally { s.close(); }
});


test('合并的执行指令不覆盖任务详情中已完成的实际指令', () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const user = s.store.command('alice', main.id, 'user', { content: '读取原文件' });
    const activityId = s.store.ledger.run(user)!.activity_id;
    const task = s.store.ledger.source.run({ activityId, commandId: user }, () =>
      s.engine.delegation.delegate('alice', { title: '读取文件', instruction: '读取原文件' }));
    const worker = s.store.all<{ id: string }>('SELECT id FROM conversations WHERE task_id=?', task.id)[0];
    const first = s.store.get<{ id: string }>("SELECT id FROM commands WHERE conversation_id=? AND kind='instruction'", worker.id)!;
    const merged = s.store.command('alice', worker.id, 'instruction', { activityId, content: '核对文件大小' });
    mergeBackgroundInputs(s.store, worker.id);
    assert.equal(s.store.ledger.run(merged)!.status, 'merged');
    assert.equal(s.store.ledger.tasks('alice', activityId)[0].status, 'running');
    s.store.ledger.prepare(first.id, 'worker-request');
    s.store.ledger.consume(first.id, 'worker-execution');
    s.store.ledger.finish(first.id, 'worker-execution', [{ kind: 'run_end', run_id: 'worker-execution', status: 'completed' }]);
    assert.equal(s.store.ledger.tasks('alice', activityId)[0].status, 'succeeded');
  } finally { s.close(); }
});
