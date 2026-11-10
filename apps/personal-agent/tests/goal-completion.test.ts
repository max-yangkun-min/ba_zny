import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { goalDirectoryEntry, goalRecord } from '../server/goals.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-complete-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, owner);
  const engine = new Engine(store, config); engine.wake = () => {};
  const router = createRouter(engine);
  const alice = router.createCaller({ owner: 'alice', engine });
  const goal = engine.goals.create('alice', { title: '完成年度学习计划' }, { actor: 'main', origin: 'user', conversationId: null }, '用户要求');
  return { store, engine, router, alice, goal, close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('勾选完成、取消恢复关注，记录真实用户来源，重试不重复写动态', async () => {
  const s = setup();
  try {
    await s.alice.goals.setCompleted({ id: s.goal.id, completed: true });
    assert.equal(s.engine.goals.get('alice', s.goal.id).status, 'completed');
    let events = s.engine.goals.timeline('alice', s.goal.id).items;
    assert.equal(events[0].actor, 'user'); assert.equal(events[0].origin, 'user');
    assert.equal(events[0].before?.status, 'active'); assert.equal(events[0].after?.status, 'completed');
    assert.equal(s.engine.goals.get('alice', s.goal.id).last_modified_origin, 'user');
    await s.alice.goals.setCompleted({ id: s.goal.id, completed: true });
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items.length, 2);
    await s.alice.goals.setCompleted({ id: s.goal.id, completed: false });
    assert.equal(s.engine.goals.get('alice', s.goal.id).status, 'active');
    events = s.engine.goals.timeline('alice', s.goal.id).items;
    assert.equal(events[0].after?.status, 'active'); assert.equal(events.length, 3);
    assert.equal(s.store.get<{ count: number }>("SELECT count(*) count FROM commands WHERE conversation_id<>?", s.store.main('alice').id)!.count, 0);
  } finally { s.close(); }
});

test('未登录和跨用户不可完成，归档目标不通过勾选恢复', async () => {
  const s = setup();
  try {
    await assert.rejects(s.router.createCaller({ engine: s.engine }).goals.setCompleted({ id: s.goal.id, completed: true }), { code: 'UNAUTHORIZED' });
    await assert.rejects(s.router.createCaller({ owner: 'bob', engine: s.engine }).goals.setCompleted({ id: s.goal.id, completed: true }), { code: 'NOT_FOUND' });
    await assert.rejects(s.alice.goals.setCompleted({ id: randomUUID(), completed: true }), { code: 'NOT_FOUND' });
    assert.equal(s.engine.goals.get('alice', s.goal.id).status, 'active');
    s.engine.goals.update('alice', s.goal.id, { status: 'archived' }, { actor: 'main', origin: 'user', conversationId: null }, '用户归档');
    for (const completed of [true, false]) await assert.rejects(s.alice.goals.setCompleted({ id: s.goal.id, completed }), { code: 'BAD_REQUEST' });
    assert.equal(s.engine.goals.get('alice', s.goal.id).status, 'archived');
  } finally { s.close(); }
});

test('动态写入失败时，完成状态随事务回滚', async () => {
  const s = setup();
  try {
    s.store.db.exec("CREATE TRIGGER reject_goal_event BEFORE INSERT ON goal_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;");
    await assert.rejects(s.alice.goals.setCompleted({ id: s.goal.id, completed: true }));
    assert.equal(s.engine.goals.get('alice', s.goal.id).status, 'active');
    assert.equal(s.engine.goals.timeline('alice', s.goal.id).items.length, 1);
    s.store.db.exec('DROP TRIGGER reject_goal_event');
    await s.alice.goals.setCompleted({ id: s.goal.id, completed: true });
    assert.equal(s.engine.goals.get('alice', s.goal.id).status, 'completed');
  } finally { s.close(); }
});


test('界面完成决定进入事件而非状态快照，读取保留操作者且不被旧结论或其他用户覆盖', async () => {
  const s = setup();
  try {
    s.engine.goals.update('alice', s.goal.id, { description: '旧计划：目前在等票据' }, { actor: 'main', origin: 'user', conversationId: null }, '原工作说明');
    s.engine.goals.continue('alice', s.goal.id, { conclusion: '票据尚未收到', nextStep: '等票据后整理', waitingFor: '用户发票据', actionId: null });
    const other = s.engine.goals.create('bob', { title: '他人的报销' }, { actor: 'user', origin: 'user', conversationId: null }, '私人决定');
    await s.alice.goals.setCompleted({ id: s.goal.id, completed: true });
    const goal = s.engine.goals.get('alice', s.goal.id);
    assert.equal(goal.last_change?.actor, 'user');
    assert.equal(goal.last_change?.beforeStatus, 'active');
    assert.equal(goal.last_change?.status, 'completed');
    assert.equal(goal.last_change?.at, s.engine.goals.timeline('alice', s.goal.id).items[0].at);
    assert.deepEqual(s.engine.goals.list('alice')[0].last_change, goal.last_change);
    assert.equal('description' in goalDirectoryEntry(goal), false);
    assert.ok(!JSON.stringify(goalRecord(goal)).includes('用户发票据'), '当前详情不夹带结束前的等待');
    const record = goalRecord(goal, 'history');
    assert.equal('continuation' in record, false);
    assert.ok('history_before_latest_decision' in record);
    assert.equal(record.history_before_latest_decision.continuation?.waitingFor, '用户发票据');
    assert.equal(goal.continuation, null, '已完成目标没有当前等待');
    assert.equal(goal.previous_continuation?.waitingFor, '用户发票据', '保留历史依据，不伪造完成事实');
    const context = s.engine.goals.context('alice');
    assert.ok(context.content.includes(`${s.goal.id}）：已完成`), '状态快照保留已结束目标的当前状态');
    assert.ok(!context.content.includes('用户在目标页'), '界面事件不混入状态快照');
    const commandId = s.store.command('alice', s.store.main('alice').id, 'user', { content: '我的目标呢' });
    const payload: {contextAttachments?: import('@blade-hq/agent-client').ContextAttachment[]} = {};
    await s.store.uiEvents.attach(s.store.get('SELECT * FROM commands WHERE id=?', commandId)!, payload);
    assert.ok(payload.contextAttachments?.some(item => item.content.includes(s.goal.id) && item.content.includes('用户在目标页')));
    assert.ok(!payload.contextAttachments?.find(item => item.id === 'pa:ui-events')?.content.split('\n').findLast(line => line.includes('用户在目标页'))?.includes('目前在等票据'), '只改状态的操作不把未改变的旧计划作为新修改');

    assert.ok(!context.content.includes('票据尚未收到'), '非活跃目标不把旧结论继续投影为当前事项');
    assert.ok(!context.content.includes(other.id));
    await s.alice.goals.setCompleted({ id: s.goal.id, completed: true });
    assert.deepEqual(s.engine.goals.context('alice'), context, '重复点击不改变 diff 基线');
    await s.alice.goals.setCompleted({ id: s.goal.id, completed: false });
    assert.equal(s.engine.goals.get('alice', s.goal.id).last_change?.beforeStatus, 'completed');
    assert.equal(s.engine.goals.get('alice', s.goal.id).last_change?.status, 'active');
    s.engine.goals.update('alice', s.goal.id, { status: 'paused' }, { actor: 'main', origin: 'user', conversationId: null }, '用户在聊天中要求暂停');
    assert.equal(s.engine.goals.get('alice', s.goal.id).last_change?.actor, 'main');
    assert.ok(s.engine.goals.context('alice').content.includes(`${s.goal.id}）：已暂停`), '新的聊天决定更新当前状态');
  } finally { s.close(); }
});
