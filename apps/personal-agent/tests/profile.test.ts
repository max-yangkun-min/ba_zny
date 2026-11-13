import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { registerAuth } from '../server/auth.js';
import { testConfig, TEST_BA_URL } from './support.js';

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-profile-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'alice', name: 'fs_on_example', avatar: null }, 'original-token');
  const config = testConfig({ dataDir: directory, publicUrl: 'http://localhost:3100' });
  const engine = new Engine(store, config);
  engine.wake = () => {};
  let name = '刘扬'; let failed = false; let calls = 0;
  engine.blade.client = () => ({ auth: { getMe: async () => {
    calls++;
    if (failed) throw new Error('BA unavailable');
    return { id: 'alice', display_name: name, avatar_url: 'avatar.png', is_admin: true };
  } } }) as unknown as BladeClient;
  const app = Fastify();
  await app.register(cookie);
  registerAuth(app, config, engine);
  return { store, engine, app, name: (value: string) => { name = value; }, fail: () => { failed = true; }, calls: () => calls,
    close: async () => { await app.close(); await engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('已有登录刷新真实名称供左下角与设置消费，失败保留资料且不改凭证', async () => {
  const s = await setup();
  try {
    const headers = { cookie: `pa_session=${s.store.login('alice')}` };
    const profile = (await s.app.inject({ url: '/api/auth/me', headers })).json().user;
    assert.deepEqual(profile, { id: 'alice', name: '刘扬', avatar: 'avatar.png', isAdmin: true });
    assert.equal(s.store.profile('alice').name, '刘扬');
    s.store.saveUser(s.store.profile('alice'), 'fresh-token');
    s.fail();
    const cached = (await s.app.inject({ url: '/api/auth/me', headers })).json().user;
    assert.equal(cached.name, '刘扬');
    assert.equal(cached.isAdmin, false);
    assert.equal(s.store.token('alice'), 'fresh-token');
  } finally { await s.close(); }
});

test('SDK 换码资料陈旧时，新登录立即按当前身份刷新而不要求再次登录', async context => {
  const s = await setup();
  try {
    context.mock.method(globalThis, 'fetch', async () => Response.json({ access_token: 'ba-purpose-v1.backend.new-login-token', user: { id: 'alice', username: 'fs_on_example', display_name: 'fs_on_example', avatar_url: null } }));
    const start = await s.app.inject({ method: 'POST', url: '/api/auth/start' });
    const response = await s.app.inject({ method: 'POST', url: '/api/auth/complete', cookies: { pa_auth: start.cookies[0].value }, payload: { state: start.json().state, code: 'one-time' } });
    assert.equal(response.statusCode, 200);
    assert.equal(s.store.profile('alice').name, '刘扬');
    assert.equal(s.store.token('alice'), 'ba-purpose-v1.backend.new-login-token');
    assert.ok(response.cookies.some(cookie => cookie.name === 'pa_session' && cookie.value));
  } finally { await s.close(); }
});

test('资料请求等待期间更新的凭证不会被旧值覆盖', async () => {
  const s = await setup();
  try {
    let resolve!: (identity: unknown) => void;
    s.engine.blade.client = () => ({ auth: { getMe: () => new Promise(done => { resolve = done; }) } }) as unknown as BladeClient;
    const refresh = s.engine.profiles.refresh('alice');
    s.store.saveUser(s.store.profile('alice'), 'rotated-token');
    resolve({ id: 'alice', display_name: '刘扬', avatar_url: null });
    await refresh;
    assert.equal(s.store.token('alice'), 'rotated-token');
    assert.equal(s.store.profile('alice').name, '刘扬');
  } finally { await s.close(); }
});

test('安卓浏览器回传保留 PA 的 state/cookie 校验并把 PKCE 交给公开 SDK', async context => {
  const s = await setup();
  try {
    let exchange: Record<string, unknown> | undefined;
    context.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      exchange = JSON.parse(String(init.body));
      return Response.json({ access_token: 'ba-purpose-v1.backend.android-login-token', user: { id: 'alice', username: 'alice', display_name: 'Alice', avatar_url: null } });
    });
    const start = await s.app.inject({ method: 'POST', url: '/api/auth/start' });
    const payload = { state: start.json().state, code: 'one-time-android-code', code_verifier: 'a'.repeat(43) };
    assert.equal((await s.app.inject({ method: 'POST', url: '/api/auth/complete', payload })).statusCode, 400);
    assert.equal(exchange, undefined);
    const response = await s.app.inject({ method: 'POST', url: '/api/auth/complete', cookies: { pa_auth: start.cookies[0].value }, payload });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(exchange, { code: payload.code, state: payload.state, client_origin: 'http://localhost:3100', code_verifier: payload.code_verifier, android_app: 'pa' });
    assert.ok(response.cookies.some(cookie => cookie.name === 'pa_session' && cookie.httpOnly));
    assert.equal((await s.app.inject({ method: 'POST', url: '/api/auth/complete', cookies: { pa_auth: start.cookies[0].value }, payload })).statusCode, 400);
  } finally { await s.close(); }
});

test('桌面事务绑定回调和平台，保留客户端 cookie/state 并通过 SDK 换码', async context => {
  const s = await setup();
  try {
    let exchange: Record<string, unknown> | undefined;
    context.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      exchange = JSON.parse(String(init.body));
      return Response.json({ access_token: 'ba-purpose-v1.backend.desktop-login-token', user: { id: 'alice', username: 'alice', display_name: 'Alice', avatar_url: null } });
    });
    const binding = { desktop_app: 'pa', callback_uri: 'http://127.0.0.1:23456/auth/callback', code_challenge: 'a'.repeat(43) };
    for (const changed of [{ desktop_app: 'ba' }, { callback_uri: 'http://0.0.0.0:23456/auth/callback' }, { code_challenge: '' }]) {
      assert.equal((await s.app.inject({ method: 'POST', url: '/api/auth/start', payload: { ...binding, ...changed } })).statusCode, 400);
    }
    const start = await s.app.inject({ method: 'POST', url: '/api/auth/start', payload: binding });
    assert.equal(start.statusCode, 200);
    const url = new URL(start.json().url);
    assert.equal(url.searchParams.get('desktop_app'), 'pa');
    assert.equal(url.searchParams.get('callback_uri'), binding.callback_uri);
    const payload = { state: start.json().state, code: 'desktop-code', desktop_app: 'pa', callback_uri: binding.callback_uri, code_verifier: 'a'.repeat(43) };
    const cookies = { pa_auth: start.cookies[0].value };
    assert.equal((await s.app.inject({ method: 'POST', url: '/api/auth/complete', payload })).statusCode, 400);
    for (const changed of [{ state: 'wrong' }, { desktop_app: 'ba' }, { desktop_app: undefined, callback_uri: undefined }, { callback_uri: 'http://127.0.0.1:23457/auth/callback' }, { code_verifier: undefined }]) {
      assert.equal((await s.app.inject({ method: 'POST', url: '/api/auth/complete', cookies, payload: { ...payload, ...changed } })).statusCode, 400);
    }
    assert.equal(exchange, undefined);
    const completed = await s.app.inject({ method: 'POST', url: '/api/auth/complete', cookies, payload });
    assert.equal(completed.statusCode, 200);
    assert.deepEqual(exchange, { code: payload.code, state: payload.state, client_origin: 'http://localhost:3100', code_verifier: payload.code_verifier, desktop_app: 'pa', callback_uri: binding.callback_uri });
    assert.ok(completed.cookies.some(cookie => cookie.name === 'pa_session' && cookie.httpOnly));
    assert.equal((await s.app.inject({ method: 'POST', url: '/api/auth/complete', cookies, payload })).statusCode, 400);
  } finally { await s.close(); }
});

test('runtime SDK grants cannot create a PA login or replace the saved backend credential',async context=>{
 const s=await setup();
 try{
  context.mock.method(globalThis,'fetch',async()=>Response.json({access_token:'ba-purpose-v1.runtime.sandbox',user:{id:'alice',username:'alice'}}));
  const start=await s.app.inject({method:'POST',url:'/api/auth/start'});
  const response=await s.app.inject({method:'POST',url:'/api/auth/complete',cookies:{pa_auth:start.cookies[0].value},payload:{state:start.json().state,code:'sandbox-grant'}});
  assert.equal(response.statusCode,502);
  assert.equal(s.store.token('alice'),'original-token');
  assert.ok(!response.cookies.some(cookie=>cookie.name==='pa_session'&&cookie.value));
 }finally{await s.close()}
});
