import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { BlueprintRepo } from '../server/blueprints';
import { WorkbenchIntegrations } from '../server/integrations';
import { WorkbenchPaLinks } from '../server/pa-links';
import type { Config } from '../server/config';

const baseConfig: Config = { port: 3102, host: '127.0.0.1', baUrl: 'http://agent.ba.test', oauthUrl: 'http://oauth.ba.test', publicUrl: 'http://localhost:3102', paUrl: 'http://pa.test', dataDir: '' };
const workbenchId = 'bp-east-sales';

function setup(handler: (url: string, init?: RequestInit) => Response, config: Config = baseConfig, seed?: (store: Store) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'oa-pa-links-'));
  const store = new Store(directory);
  for (const id of ['u1', 'u2']) {
    store.upsertMember({ id, username: id, display_name: id, avatar_url: null, is_admin: false }, `ba-token-${id}`);
  }
  const repo = new BlueprintRepo(store.db);
  repo.init();
  const integrations = new WorkbenchIntegrations(store, config, repo);
  seed?.(store);
  const calls: { method: string; url: string; authorization: string; body: unknown }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      method: init?.method ?? 'GET', url,
      authorization: String((init?.headers as Record<string, string> | undefined)?.authorization ?? ''),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return handler(url, init);
  }) as typeof fetch;
  const links = new WorkbenchPaLinks(store, integrations, repo, config, fetchImpl);
  return {
    store, links, calls, repo, integrations,
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('助手只返回工作台 ID 时接入成功，重复勾选不再请求', async () => {
  const s = setup(() => json({ workbenchId }));
  try {
    const enabled = await s.links.enable('u1', 'bp-east-sales');
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.error, null);
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0]!.method, 'POST');
    assert.match(s.calls[0]!.url, /\/api\/workbench-links$/);
    assert.match(s.calls[0]!.authorization, /^Bearer /);
    const body = s.calls[0]!.body as Record<string, unknown>;
    assert.equal(body.workbenchId, 'bp-east-sales');
    assert.match(String(body.hookUrl), /\/api\/workbench\/bp-east-sales\/start\//);
    assert.match(String(body.itemsUrl), /\/api\/workbench\/bp-east-sales\/items\//);
    assert.equal(s.store.get<{ rule_id: string | null }>('SELECT rule_id FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', 'u1', workbenchId)?.rule_id, null);

    const again = await s.links.enable('u1', 'bp-east-sales');
    assert.equal(again.enabled, true);
    assert.equal(s.calls.length, 1, '已是接入状态时不再请求助手');

    // 按人隔离：别人不受影响。
    assert.equal(s.links.status('u2', 'bp-east-sales').enabled, false);
  } finally { s.close(); }
});

test('取消勾选时按工作台 ID 解除接入，助手那边已经没了也算成功', async () => {
  for (const status of [200, 404]) {
    const s = setup((_url, init) => init?.method === 'POST'
      ? json({ workbenchId })
      : json({ ok: true }, status));
    try {
      await s.links.enable('u1', 'bp-east-sales');
      const disabled = await s.links.disable('u1', 'bp-east-sales');
      assert.equal(disabled.enabled, false);
      const removed = s.calls.find(call => call.method === 'DELETE');
      assert.ok(removed);
      assert.match(removed.url, /\/api\/workbench-links\/bp-east-sales$/);
      assert.equal(s.store.get<{ rule_id: string | null }>('SELECT rule_id FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', 'u1', 'bp-east-sales')?.rule_id, null);
    } finally { s.close(); }
  }
});

test('助手拒绝接入时不记状态，错误说明是凭据问题', async () => {
  const s = setup(() => json({ error: 'bad' }, 401));
  try {
    await assert.rejects(s.links.enable('u1', 'bp-east-sales'), /登录凭据|重新登录/);
    assert.equal(s.links.status('u1', 'bp-east-sales').enabled, false);
  } finally { s.close(); }
});

test('没有配置助手地址时不发起请求并给出说明', async () => {
  const s = setup(() => json({ workbenchId }), { ...baseConfig, paUrl: '' });
  try {
    await assert.rejects(s.links.enable('u1', 'bp-east-sales'), /还没有配置助手地址/);
    assert.equal(s.calls.length, 0);
  } finally { s.close(); }
});

test('旧接入记录迁移后仍然有效，解除接入时清空旧规则 ID', async () => {
  const s = setup(() => json({ ok: true }), baseConfig, store => {
    store.db.exec(`CREATE TABLE workbench_pa_links(
      member_id TEXT NOT NULL, workbench_id TEXT NOT NULL, enabled INTEGER NOT NULL,
      rule_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(member_id, workbench_id)
    )`);
    store.run('INSERT INTO workbench_pa_links VALUES(?,?,1,?,?,?)', 'u1', workbenchId, 'legacy-rule', 'created', 'updated');
  });
  try {
    assert.deepEqual(await s.links.enable('u1', workbenchId), { enabled: true, updatedAt: 'updated', error: null });
    assert.equal(s.calls.length, 0);
    await s.links.disable('u1', workbenchId);
    assert.equal(s.calls[0]?.method, 'DELETE');
    assert.equal(s.store.get<{ rule_id: string | null }>('SELECT rule_id FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', 'u1', workbenchId)?.rule_id, null);
  } finally { s.close(); }
});

test('轮换 Token 后把新地址和当前工作台名称同步到助手', async () => {
  const s = setup(() => json({ workbenchId }));
  try {
    await s.links.enable('u1', workbenchId);
    const before = s.integrations.info(workbenchId);
    s.repo.rename(workbenchId, '新版工作台');
    const { info } = s.integrations.rotate(workbenchId);
    assert.deepEqual(await s.links.syncWorkbench(workbenchId), { synced: 1, failed: [] });
    assert.notEqual(info.startUrl, before.startUrl);
    assert.notEqual(info.itemsUrl, before.itemsUrl);
    assert.deepEqual(s.calls[1]?.body, {
      workbenchId, name: '新版工作台', hookUrl: info.startUrl, itemsUrl: info.itemsUrl,
      viewUrl: `${baseConfig.publicUrl}/#/workbench/${workbenchId}`,
    });
  } finally { s.close(); }
});

test('同步失败只解除对应成员的本地接入，重新勾选会用新地址恢复', async () => {
  let failMember = false;
  const s = setup((_url, init) => failMember && new Headers(init?.headers).get('authorization') === 'Bearer ba-token-u1'
    ? json({}, 503) : json({ workbenchId }));
  try {
    await s.links.enable('u1', workbenchId);
    await s.links.enable('u2', workbenchId);
    failMember = true;
    const { info } = s.integrations.rotate(workbenchId);
    const result = await s.links.syncWorkbench(workbenchId);
    const failed = s.links.status('u1', workbenchId);
    assert.equal(failed.enabled, false);
    assert.match(failed.error ?? '', /503/);
    assert.deepEqual(result, { synced: 1, failed: [{ memberId: 'u1', error: failed.error }] });
    assert.equal(s.links.status('u2', workbenchId).enabled, true);

    failMember = false;
    const recovered = await s.links.enable('u1', workbenchId);
    assert.equal(recovered.enabled, true);
    assert.equal(recovered.error, null);
    assert.equal((s.calls.at(-1)?.body as { hookUrl?: string } | undefined)?.hookUrl, info.startUrl);
  } finally { s.close(); }
});

test('团队工作台轮换时撤销已移出的成员，只给仍可查看的人发送新地址', async () => {
  const s = setup((_url, init) => init?.method === 'DELETE' ? json({ ok: true }) : json({ workbenchId }));
  try {
    s.store.upsertMember({ id: 'u1', username: 'u1', display_name: 'u1', avatar_url: null, is_admin: true }, 'ba-token-u1');
    s.repo.claimSeeded('u1');
    s.repo.addMember(workbenchId, 'u2', '成员', 'u1');
    s.repo.setVisibility(workbenchId, 'team');
    await s.links.enable('u1', workbenchId);
    await s.links.enable('u2', workbenchId);

    s.repo.removeMember(workbenchId, 'u2');
    s.calls.length = 0;
    const { info } = s.integrations.rotate(workbenchId);
    assert.deepEqual(await s.links.syncWorkbench(workbenchId), { synced: 1, failed: [] });
    assert.deepEqual(s.calls.map(({ method, authorization }) => [method, authorization]), [
      ['DELETE', 'Bearer ba-token-u2'],
      ['POST', 'Bearer ba-token-u1'],
    ]);
    assert.equal((s.calls[1]?.body as { hookUrl: string }).hookUrl, info.startUrl);
    assert.equal(s.links.status('u2', workbenchId).updatedAt, null);
  } finally { s.close(); }
});

test('工作台改为私有后撤销其他管理员的接入，失败时只重试删除', async () => {
  let failCleanup = true;
  const s = setup((_url, init) => init?.method === 'DELETE'
    ? json({}, failCleanup ? 503 : 200) : json({ workbenchId }));
  try {
    s.store.upsertMember({ id: 'u1', username: 'u1', display_name: 'u1', avatar_url: null, is_admin: true }, 'ba-token-u1');
    s.repo.claimSeeded('u1');
    s.store.upsertMember({ id: 'u2', username: 'u2', display_name: 'u2', avatar_url: null, is_admin: true }, 'ba-token-u2');
    await s.links.enable('u2', workbenchId);
    s.repo.setVisibility(workbenchId, 'private');
    s.calls.length = 0;

    const revoked = await s.links.revokeUnauthorized(workbenchId);
    assert.equal(revoked.removed, 0);
    const status = s.links.status('u2', workbenchId);
    assert.equal(status.enabled, false);
    assert.match(status.error ?? '', /503/);
    s.integrations.rotate(workbenchId);
    assert.deepEqual(await s.links.syncWorkbench(workbenchId), { synced: 0, failed: revoked.failed });

    failCleanup = false;
    assert.equal(await s.links.retryPendingCleanups(), 1);
    assert.deepEqual(s.calls.map(({ method, authorization }) => [method, authorization]), [
      ['DELETE', 'Bearer ba-token-u2'],
      ['DELETE', 'Bearer ba-token-u2'],
      ['DELETE', 'Bearer ba-token-u2'],
    ]);
    assert.equal(s.links.status('u2', workbenchId).updatedAt, null);
  } finally { s.close(); }
});

test('删除工作台时解除已接入成员的助手并清理所有接口 Token', async () => {
  const s = setup((_url, init) => init?.method === 'DELETE' ? json({ ok: true }) : json({ workbenchId }));
  try {
    await s.links.enable('u1', workbenchId);
    await s.links.enable('u2', workbenchId);
    await s.links.disable('u2', workbenchId);
    const tokenTables = ['workbench_api_tokens', 'workbench_confirmation_tokens', 'workbench_confirmation_index_tokens', 'workbench_item_confirmation_tokens'];
    for (const table of tokenTables.slice(1)) {
      const item = table === 'workbench_item_confirmation_tokens';
      s.store.run(`INSERT INTO ${table} VALUES(?,?,${item ? '?,' : ''}?,?,?)`, workbenchId, 'point', ...(item ? ['item'] : []), 'token', 'hint', 'created');
    }
    s.calls.length = 0;
    assert.deepEqual(await s.links.removeWorkbench(workbenchId), { removed: 1, failed: [] });
    assert.equal(s.repo.remove(workbenchId), true);
    assert.deepEqual(s.calls, [{ method: 'DELETE', url: `${baseConfig.paUrl}/api/workbench-links/${workbenchId}`, authorization: 'Bearer ba-token-u1', body: undefined }]);
    for (const table of ['workbench_pa_links', ...tokenTables]) {
      assert.equal(s.store.get(`SELECT 1 FROM ${table} WHERE workbench_id=?`, workbenchId), undefined, table);
    }
  } finally { s.close(); }
});

test('PA 断网时保留待清理记录，恢复后重试解除接入', async () => {
  let online = true;
  let linked = false;
  const s = setup((_url, init) => {
    if (!online) throw new TypeError('network unavailable');
    linked = init?.method !== 'DELETE';
    return linked ? json({ workbenchId }) : json({ ok: true });
  });
  try {
    await s.links.enable('u1', workbenchId);
    online = false;
    const { removed, failed } = await s.links.removeWorkbench(workbenchId);
    assert.equal(removed, 0);
    const status = s.links.status('u1', workbenchId);
    assert.equal(status.enabled, false);
    assert.match(status.error ?? '', /连不上/);
    assert.deepEqual(failed, [{ memberId: 'u1', error: status.error }]);
    assert.equal(await s.links.retryPendingCleanups(), 0, '工作台仍存在时不重试');
    assert.equal(s.calls.length, 2);
    assert.equal(s.repo.remove(workbenchId), true);
    assert.deepEqual(s.links.status('u1', workbenchId), status);
    assert.equal(linked, true);

    online = true;
    assert.equal(await s.links.retryPendingCleanups(), 1);
    assert.equal(s.calls.at(-1)?.method, 'DELETE');
    assert.equal(linked, false);
    assert.deepEqual(s.links.status('u1', workbenchId), { enabled: false, updatedAt: null, error: null });
    assert.equal(await s.links.retryPendingCleanups(), 0);
    assert.equal(s.calls.length, 3);
  } finally { s.close(); }
});
