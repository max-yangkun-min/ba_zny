import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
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
    assert.equal(s.store.get<{ count: number }>('SELECT count(*) count FROM commands')!.count, 0);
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
