import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

test('定时任务的不存在、跨用户和操作拒绝保留业务错误，内部异常仍上抛', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-schedule-errors-'));
  const store = new Store(directory, { baUrl: 'http://ba.test' });
  const engine = new Engine(store, testConfig({ dataDir: directory }));
  engine.wake = () => {};
  try {
    store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'test');
    const caller = createRouter(engine).createCaller({ owner: 'alice', engine });
    const now = new Date(Date.now() - 8 * 86400000);
    const schedule = engine.schedules.create('alice', {
      title: 'QA', description: '', script: 'exit 0', instruction: 'QA',
      workdir: '/tmp', cron: '*/30 * * * *', timezone: 'Asia/Shanghai',
    }, now);
    await assert.rejects(caller.schedules.update({ id: schedule.id, action: 'start' }), { code: 'BAD_REQUEST', message: '定时任务已到期，明确续开后可继续' });
    const other = createRouter(engine).createCaller({ owner: 'bob', engine });
    for (const action of [() => other.schedules.get({ id: schedule.id }), () => other.schedules.runs({ id: schedule.id }), () => other.schedules.update({ id: schedule.id, action: 'stop' }), () => caller.schedules.run({ id: schedule.id })]) {
      await assert.rejects(action(), { code: 'NOT_FOUND' });
    }
    engine.schedules.update('alice', schedule.id, { action: 'delete' });
    await assert.rejects(caller.schedules.update({ id: schedule.id, action: 'renew' }), { code: 'BAD_REQUEST', message: '定时任务已删除' });
    engine.schedules.get = () => { throw new Error('storage unavailable'); };
    await assert.rejects(caller.schedules.get({ id: schedule.id }), { code: 'INTERNAL_SERVER_ERROR', message: 'storage unavailable' });
  } finally {
    engine.close(); store.close(); rmSync(directory, { recursive: true, force: true });
  }
});
