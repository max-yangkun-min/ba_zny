import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { createHash } from 'node:crypto';
import { registerAndroid } from '../server/android.js';
import { Store } from '../server/store.js';
import { testConfig } from './support.js';

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'pa-android-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, `test-${owner}`);
  const app = Fastify();
  await app.register(cookie);
  registerAndroid(app, config, store, directory);
  const auth = { cookie: `pa_session=${store.login('alice')}` };
  return { app, store, directory, auth, close: async () => { await app.close(); store.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('手机提醒从当前用户已发布消息开始；首次连接跳过历史、分页不遗漏且不暴露其他用户', async () => {
  const s = await setup();
  try {
    s.store.insertMessage('alice', 'assistant', '旧消息', []);
    s.store.insertMessage('bob', 'assistant', '其他人的秘密', []);
    assert.equal((await s.app.inject('/api/android/messages')).statusCode, 401);
    const baseline = (await s.app.inject({ url: '/api/android/messages', headers: s.auth })).json();
    assert.deepEqual(baseline.messages, []);
    const expected: string[] = [];
    for (let index = 0; index < 55; index++) expected.push(s.store.insertMessage('alice', 'assistant', `结果${index}`, []));
    s.store.insertMessage('alice', 'user', '我的输入', []);
    const first = (await s.app.inject({ url: `/api/android/messages?after=${baseline.cursor}`, headers: s.auth })).json();
    assert.equal(first.owner, 'alice');
    assert.equal(first.messages.length, 50);
    const second = (await s.app.inject({ url: `/api/android/messages?after=${first.cursor}`, headers: s.auth })).json();
    assert.deepEqual([...first.messages, ...second.messages].map(item => item.id), expected);
    assert.deepEqual((await s.app.inject({ url: `/api/android/messages?after=${second.cursor}`, headers: s.auth })).json().messages, []);
    assert.equal((await s.app.inject({ url: '/api/android/messages?after=-1', headers: s.auth })).statusCode, 400);
    assert.equal((await s.app.inject({ url: '/api/android/messages?after=NaN', headers: s.auth })).statusCode, 400);
    s.store.run('DELETE FROM logins');
    assert.equal((await s.app.inject({ url: '/api/android/messages', headers: s.auth })).statusCode, 401);
  } finally { await s.close(); }
});

test('未发布和不完整 APK 明确报错；完整发布展示说明和可下载的官方安装包', async () => {
  const s = await setup();
  try {
    assert.equal((await s.app.inject('/api/android/release')).statusCode, 503);
    const missing = await s.app.inject('/download/android');
    assert.equal(missing.statusCode, 503);
    assert.ok(!missing.body.includes('href='));
    const bytes = Buffer.from('fixture-apk');
    const release = { versionCode: 2, versionName: '0.1.1', publishedAt: '2026-10-23T00:00:00.000Z', notes: '支持附件\n<script>alert(1)</script>', filename: 'Personal-Agent-0.1.1.apk', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    await writeFile(join(s.directory, 'latest.json'), JSON.stringify(release));
    assert.equal((await s.app.inject('/api/android/release')).statusCode, 503);
    await writeFile(join(s.directory, release.filename), 'incomplete');
    assert.equal((await s.app.inject('/api/android/release')).statusCode, 503);
    await writeFile(join(s.directory, release.filename), bytes);
    const response = await s.app.inject('/api/android/release');
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.json().url, `http://localhost:3100/download/android/${release.filename}`);
    const page = await s.app.inject('/download/android');
    assert.ok(page.body.includes('0.1.1'));
    assert.ok(page.body.includes('&lt;script&gt;'));
    assert.ok(!page.body.includes('<script>'));
    const download = await s.app.inject(`/download/android/${release.filename}`);
    assert.deepEqual(download.rawPayload, bytes);
    assert.equal(download.headers['content-type'], 'application/vnd.android.package-archive');
    assert.equal((await s.app.inject('/download/android/key')).statusCode, 404);
    await writeFile(join(s.directory, 'latest.json'), JSON.stringify({ ...release, filename: '../key' }));
    assert.equal((await s.app.inject('/api/android/release')).statusCode, 503);
  } finally { await s.close(); }
});
