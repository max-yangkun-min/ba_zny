import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { testConfig } from './support.js';
process.argv.push('--no-listen');
const { createApp } = await import('../server/index.js');

test('desktop pairing uses the PA session owner, rejects missing login/cross-origin and hides BA failures', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-desktop-'));
  const config = testConfig({ dataDir: directory });
  const { app, engine, store } = await createApp(config);
  const calls: string[] = [];
  let fail = false;
  engine.blade.client = (owner: string) => {
    calls.push(owner);
    return { json: async (method: string, path: string) => {
      assert.equal(method, 'POST'); assert.equal(path, '/api/daemon/key/ensure');
      if (fail) throw new Error('secret backend token must not leak');
      return { key: `key-${owner}` };
    } } as unknown as BladeClient;
  };
  try {
    for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, 'token');
    const pair = (cookie?: string, origin = config.publicUrl) => app.inject({ method: 'POST', url: '/api/desktop/pair', headers: { origin, ...(cookie ? { cookie: `pa_session=${cookie}` } : {}) }, payload: {} });
    assert.equal((await pair()).statusCode, 401);
    const alice = store.login('alice'); const bob = store.login('bob');
    assert.equal((await pair(alice, 'https://evil.example')).statusCode, 403);
    const result = await pair(alice);
    assert.equal(result.statusCode, 200);
    assert.match(String(result.headers['cache-control']), /no-store/);
    assert.deepEqual(result.json(), { userId: 'alice', baUrl: config.baUrl, daemonKey: 'key-alice' });
    assert.equal((await pair(bob)).json().userId, 'bob');
    assert.deepEqual(calls, ['alice', 'bob']);
    fail = true;
    const failed = await pair(alice);
    assert.equal(failed.statusCode, 502); assert.doesNotMatch(failed.body, /secret/);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/desktop/config' })).json(), { baUrl: config.baUrl });
  } finally { await app.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('desktop update distribution serves only published artifacts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-updates-'));
  const { app } = await createApp(testConfig({ dataDir: directory }));
  try {
    mkdirSync(join(directory, 'desktop-updates'));
    writeFileSync(join(directory, 'desktop-updates', 'latest.yml'), 'version: 0.2.0\n');
    writeFileSync(join(directory, 'desktop-updates', 'Personal-Agent-0.2.0-x64-Setup.exe'), 'installer');
    for (const [name, body] of [['latest.yml', 'version: 0.2.0\n'], ['Personal-Agent-0.2.0-x64-Setup.exe', 'installer']]) {
      const response = await app.inject(`/api/desktop/updates/${name}`);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body, body);
      assert.match(String(response.headers['cache-control']), /no-store/);
    }
    for (const name of ['key', 'assistant.sqlite', 'missing.exe', '..%2Fkey']) {
      assert.equal((await app.inject(`/api/desktop/updates/${name}`)).statusCode, 404);
    }
  } finally { await app.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('desktop update distribution also reads the unscoped feed beside a scoped BA data directory', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-scoped-updates-'));
  const scoped = join(directory, 'agent.example');
  mkdirSync(join(directory, 'desktop-updates'), { recursive: true });
  writeFileSync(join(directory, 'desktop-updates', 'latest.yml'), 'version: 0.3.0\n');
  const { app } = await createApp(testConfig({ dataDir: scoped }));
  try {
    const response = await app.inject('/api/desktop/updates/latest.yml');
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, 'version: 0.3.0\n');
  } finally { await app.close(); rmSync(directory, { recursive: true, force: true }); }
});
