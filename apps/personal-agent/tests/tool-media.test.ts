import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { Store } from '../server/store.js';
import type { Engine } from '../server/engine.js';
import { registerToolMedia } from '../server/tool-media.js';
import { toolMediaResult } from '../web/tool-invocations.js';
import { testConfig } from './support.js';

test('工具图片按 PA 用户与会话鉴权，并通过 SDK 获取原图', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pa-tool-media-'));
  const store = new Store(directory, testConfig({ dataDir: directory }));
  const app = Fastify(); await app.register(cookie);
  const calls: unknown[][] = [];
  let fail = false;
  const engine = { store, blade: { client: (owner: string) => ({ sessions: { fetchImage: async (...args: unknown[]) => {
    calls.push([owner, ...args]); if (fail) throw new Error('upstream-secret'); return new Blob(['image-bytes'], { type: 'image/png' });
  } } }) } } as unknown as Engine;
  registerToolMedia(app, engine);
  try {
    for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, `token-${owner}`);
    const conversation = store.main('alice');
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'ba-session', conversation.id);
    const asset = 'a'.repeat(64);
    const url = `/api/tool-media/ba-session/${asset}`;
    const headers = { cookie: `pa_session=${store.login('alice')}` };
    assert.equal((await app.inject(url)).statusCode, 401);
    assert.equal((await app.inject({ url, headers: { cookie: `pa_session=${store.login('bob')}` } })).statusCode, 404);
    assert.equal((await app.inject({ url: url.replace('ba-session', 'other-session'), headers })).statusCode, 404);
    assert.equal((await app.inject({ url: '/api/tool-media/ba-session/invalid', headers })).statusCode, 404);
    assert.equal(calls.length, 0);
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 200); assert.match(response.headers['content-type']!, /image\/png/);
    assert.equal(response.body, 'image-bytes'); assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(calls, [['alice', 'ba-session', asset, false]]);
    fail = true;
    const failed = await app.inject({ url, headers }); assert.equal(failed.statusCode, 502); assert.ok(!failed.body.includes('upstream-secret'));
  } finally { await app.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('展示映射保留原始图片引用与文本，只转换 BA 会话图片块', () => {
  const url = `/api/sessions/ba-session/media/${'b'.repeat(64)}`;
  const raw = [{ type: 'text', text: url }, { type: 'image_url', image_url: { url, width: 20 } }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }];
  const shown = toolMediaResult(raw);
  assert.equal((shown[1] as typeof raw[1]).image_url!.url, url.replace('/api/sessions/ba-session/media/', '/api/tool-media/ba-session/'));
  assert.equal(raw[1].image_url!.url, url); assert.deepEqual(shown[0], raw[0]); assert.deepEqual(shown[2], raw[2]);
});
