import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { BlueprintRepo } from '../server/blueprints';
import { WorkbenchIntegrations } from '../server/integrations';
import type { Config } from '../server/config';

const config: Config = { port: 3102, host: '127.0.0.1', baUrl: 'http://agent.ba.test', publicUrl: 'http://localhost:3102', dataDir: '' };

test('start webhook carries a refreshable token in the URL', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oa-integration-'));
  try {
    const store = new Store(directory);
    const repo = new BlueprintRepo(store.db);
    repo.init();
    const integrations = new WorkbenchIntegrations(store, config, repo);
    const id = 'bp-east-sales';
    const first = integrations.rotate(id);
    assert.match(first.info.startUrl!, new RegExp(`/api/workbench/${id}/start/`));
    assert.equal(integrations.verify(id, first.token), true);
    assert.equal(integrations.verify(id, 'wrong'), false);
    const run = integrations.start(id, { customer: '苏州启明' });
    assert.equal(run.status, 'received');
    assert.equal(integrations.runs(id).length, 1);

    const second = integrations.rotate(id);
    assert.notEqual(second.token, first.token);
    assert.equal(integrations.verify(id, first.token), false);
    assert.equal(integrations.verify(id, second.token), true);
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('each flow confirmation point gets its own webhook and stale points are removed', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oa-confirm-webhook-'));
  try {
    const store = new Store(directory);
    const repo = new BlueprintRepo(store.db);
    repo.init();
    const integrations = new WorkbenchIntegrations(store, config, repo);
    store.db.exec(`CREATE TABLE IF NOT EXISTS work_items(id TEXT PRIMARY KEY,workbench_id TEXT,title TEXT,source TEXT,stage_id TEXT,completed_at TEXT,payload TEXT,created_by TEXT,created_at TEXT,updated_at TEXT);
      CREATE TABLE IF NOT EXISTS work_item_confirmations(workbench_id TEXT,item_id TEXT,point_id TEXT,confirmed_at TEXT,PRIMARY KEY(item_id,point_id));`);
    const info = integrations.info('bp-east-sales');
    assert.ok(info.confirmations.length > 0);
    const first = info.confirmations[0]!;
    assert.match(first.pageUrlTemplate, /\/external\/confirm-point\/bp-east-sales\/.+\/\{itemId\}\/\{token\}/);
    assert.match(first.indexUrl, /\/confirmation-index\/.+\/.+/);
    const now = new Date().toISOString();
    store.run('INSERT INTO work_items(id,workbench_id,title,source,stage_id,payload,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', 'item-test', 'bp-east-sales', '测试事项', '测试', first.stageId, '{}', 'u1', now, now);
    const item = integrations.itemConfirmation('bp-east-sales', first.id, 'item-test')!;
    assert.ok(item.webhook.includes('/item-test/'));
    assert.equal(item.confirmed, false);
    const token = item.webhook.split('/').pop()!;
    assert.equal(integrations.verifyItemConfirmation('bp-east-sales', first.id, 'item-test', token), true);
    assert.equal(integrations.verifyItemConfirmation('bp-east-sales', first.id, 'other-item', token), false);
    const result = integrations.confirmItem('bp-east-sales', first.id, 'item-test', { note: 'ok' });
    assert.equal(result.status, 'confirmed');
    assert.equal(integrations.hasItemConfirmed('bp-east-sales', first.id, 'item-test'), true);
    const index = integrations.confirmationIndex('bp-east-sales', first.id);
    assert.equal(index.items.length, 1);
    assert.equal(index.items[0]!.itemId, 'item-test');
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
