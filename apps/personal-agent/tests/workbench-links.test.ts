import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { BaIdentity } from '../server/ba-identity.js';
import { registerWorkbenchLinks } from '../server/workbench-links-api.js';
import { testConfig } from './support.js';

function setup(verify: () => Response = () => Response.json({ id: 'alice' })) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-workbench-links-'));
  const store = new Store(dir, { baUrl: testConfig({ dataDir: dir }).baUrl });
  store.saveUser({ id: 'alice', name: 'alice', avatar: null }, 'test-only');
  const config = testConfig({ dataDir: dir });
  const engine = new Engine(store, config);
  engine.wake = () => {};
  const app = Fastify();
  registerWorkbenchLinks(app, engine, new BaIdentity(config, (async () => verify()) as typeof fetch));
  return {
    app, store, engine,
    close: async () => { await app.close(); await engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const link = { workbenchId: 'bp-east-sales', name: '华东销售', hookUrl: 'https://oa.test/api/workbench/bp-east-sales/start/t', itemsUrl: 'https://oa.test/api/workbench/bp-east-sales/items/t', viewUrl: 'https://oa.test/#/workbench/bp-east-sales' };

test('凭据无效或缺失时不写任何东西', async () => {
  const s = setup(() => Response.json({ detail: 'Unauthorized' }, { status: 401 }));
  try {
    const missing = await s.app.inject({ method: 'POST', url: '/api/workbench-links', payload: link });
    assert.equal(missing.statusCode, 401);
    const rejected = await s.app.inject({ method: 'POST', url: '/api/workbench-links', payload: link, headers: { authorization: 'Bearer bad' } });
    assert.equal(rejected.statusCode, 401);
    assert.equal(s.store.workbenchLinks('alice').length, 0);
    assert.equal(s.store.rules('alice').length, 0);
  } finally { await s.close(); }
});

test('接入工作台会写一条规则并返回 ruleId，重复接入改写同一条', async () => {
  const s = setup();
  try {
    const first = await s.app.inject({ method: 'POST', url: '/api/workbench-links', payload: link, headers: { authorization: 'Bearer good' } });
    assert.equal(first.statusCode, 200);
    const { ruleId } = first.json() as { ruleId: string };
    assert.ok(ruleId);
    assert.equal(s.store.rules('alice').length, 1);
    assert.match(s.store.rules('alice')[0]!.text, /华东销售/);
    assert.match(s.store.rules('alice')[0]!.text, /start\/t/);

    const second = await s.app.inject({ method: 'POST', url: '/api/workbench-links', payload: { ...link, name: '华东销售（改）' }, headers: { authorization: 'Bearer good' } });
    assert.equal(second.statusCode, 200);
    assert.equal((second.json() as { ruleId: string }).ruleId, ruleId);
    assert.equal(s.store.rules('alice').length, 1);
    assert.equal(s.store.workbenchLink('alice', 'bp-east-sales')?.ruleId, ruleId);
  } finally { await s.close(); }
});

test('取消接入按工作台删除链接和规则，再删返回 404', async () => {
  const s = setup();
  try {
    await s.app.inject({ method: 'POST', url: '/api/workbench-links', payload: link, headers: { authorization: 'Bearer good' } });
    const removed = await s.app.inject({ method: 'DELETE', url: '/api/workbench-links/bp-east-sales', headers: { authorization: 'Bearer good' } });
    assert.equal(removed.statusCode, 200);
    assert.equal(s.store.workbenchLinks('alice').length, 0);
    assert.equal(s.store.rules('alice').length, 0);
    const again = await s.app.inject({ method: 'DELETE', url: '/api/workbench-links/bp-east-sales', headers: { authorization: 'Bearer good' } });
    assert.equal(again.statusCode, 404);
  } finally { await s.close(); }
});
