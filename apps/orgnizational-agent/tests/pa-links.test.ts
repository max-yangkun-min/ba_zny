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

const baseConfig: Config = { port: 3102, host: '127.0.0.1', baUrl: 'http://agent.ba.test', publicUrl: 'http://localhost:3102', paUrl: 'http://pa.test', dataDir: '' };

function setup(handler: (url: string, init?: RequestInit) => Response, config: Config = baseConfig) {
  const directory = mkdtempSync(join(tmpdir(), 'oa-pa-links-'));
  const store = new Store(directory);
  for (const id of ['u1', 'u2']) {
    store.upsertMember({ id, username: id, display_name: id, avatar_url: null, is_admin: false }, 'ba-sealed-token');
  }
  const repo = new BlueprintRepo(store.db);
  repo.init();
  const integrations = new WorkbenchIntegrations(store, config, repo);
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
    store, links, calls,
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('勾选时把工作台交给助手并记住规则 id，重复勾选不再请求', async () => {
  const s = setup(() => json({ workbenchId: 'bp-east-sales', ruleId: 'rule-1' }));
  try {
    const enabled = await s.links.enable('u1', 'bp-east-sales');
    assert.deepEqual(enabled.enabled, true);
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0]!.method, 'POST');
    assert.match(s.calls[0]!.url, /\/api\/workbench-links$/);
    assert.match(s.calls[0]!.authorization, /^Bearer /);
    const body = s.calls[0]!.body as Record<string, unknown>;
    assert.equal(body.workbenchId, 'bp-east-sales');
    assert.match(String(body.hookUrl), /\/api\/workbench\/bp-east-sales\/start\//);
    assert.match(String(body.itemsUrl), /\/api\/workbench\/bp-east-sales\/items\//);
    assert.equal(s.store.get<{ rule_id: string }>('SELECT rule_id FROM workbench_pa_links WHERE member_id=? AND workbench_id=?', 'u1', 'bp-east-sales')?.rule_id, 'rule-1');

    const again = await s.links.enable('u1', 'bp-east-sales');
    assert.equal(again.enabled, true);
    assert.equal(s.calls.length, 1, '已是接入状态时不再请求助手');

    // 按人隔离：别人不受影响。
    assert.equal(s.links.status('u2', 'bp-east-sales').enabled, false);
  } finally { s.close(); }
});

test('取消勾选让助手删掉规则并清本地状态，助手那边已经没了也算成功', async () => {
  for (const status of [200, 404]) {
    const s = setup((_url, init) => init?.method === 'POST'
      ? json({ ruleId: 'rule-1' })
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
  const s = setup(() => json({ ruleId: 'rule-1' }), { ...baseConfig, paUrl: '' });
  try {
    await assert.rejects(s.links.enable('u1', 'bp-east-sales'), /还没有配置助手地址/);
    assert.equal(s.calls.length, 0);
  } finally { s.close(); }
});
