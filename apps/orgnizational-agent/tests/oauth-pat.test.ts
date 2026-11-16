import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { OAuthPatProvider } from '../server/oauth-pat';
import type { Config } from '../server/config';

const config: Config = { port: 3102, host: '127.0.0.1', baUrl: 'http://agent.ba.test', publicUrl: 'http://localhost:3102', dataDir: '' };

function setup(handler: (url: string, init?: RequestInit) => Response) {
  const directory = mkdtempSync(join(tmpdir(), 'oa-oauth-pat-'));
  const store = new Store(directory);
  store.upsertMember({ id: 'u1', username: 'u1', display_name: '测试成员', avatar_url: null, is_admin: false }, 'ba-sealed-token');
  const calls: { method: string; url: string; body: unknown }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return handler(url, init);
  }) as typeof fetch;
  return {
    store, calls,
    pats: new OAuthPatProvider(store, config, fetchImpl),
    close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('复用用户已有的系统默认 Key，并缓存到成员行', async () => {
  const s = setup(() => json([{ id: 'k1', name: '系统自动创建', plaintext: 'sk-blade-v3-default', readonly: true }]));
  try {
    assert.equal(await s.pats.token('u1'), 'sk-blade-v3-default');
    assert.equal(s.store.oauthToken('u1'), 'sk-blade-v3-default');
    assert.equal(s.calls.length, 1);
    assert.equal(await s.pats.token('u1'), 'sk-blade-v3-default');
    assert.equal(s.calls.length, 1, '缓存命中后不再请求 BA');
    assert.match(String(s.calls[0]!.url), /\/api\/user\/api-keys\/$/);
  } finally { s.close(); }
});

test('没有可用 Key 时创建一个带本应用名字的 Key', async () => {
  const s = setup((_url, init) => init?.method === 'POST'
    ? json({ key: { id: 'k2', name: '组织智能体团队接入' }, plaintext: 'sk-blade-v3-created' }, 201)
    : json([]));
  try {
    assert.equal(await s.pats.token('u1'), 'sk-blade-v3-created');
    const created = s.calls.find(call => call.method === 'POST')!;
    assert.deepEqual(created.body, { name: '组织智能体团队接入' });
  } finally { s.close(); }
});

test('强制刷新时跳过已失效的同一把 Key，改取新的', async () => {
  const s = setup((_url, init) => init?.method === 'POST'
    ? json({ plaintext: 'sk-blade-v3-second' }, 201)
    : json([{ id: 'k1', name: '系统自动创建', plaintext: 'sk-blade-v3-first', readonly: true }]));
  try {
    assert.equal(await s.pats.token('u1'), 'sk-blade-v3-first');
    assert.equal(await s.pats.token('u1', true), 'sk-blade-v3-second');
    assert.equal(s.store.oauthToken('u1'), 'sk-blade-v3-second');
  } finally { s.close(); }
});

test('BA 不认登录凭据时清掉缓存并提示重新登录', async () => {
  const s = setup(() => json({ detail: 'Unauthorized' }, 401));
  try {
    s.store.setOauthToken('u1', 'sk-blade-v3-stale');
    await assert.rejects(s.pats.token('u1', true), /登录已过期/);
    assert.equal(s.store.oauthToken('u1'), '');
  } finally { s.close(); }
});
