import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { registerFrontend } from '../server/frontend.js';

test('页面路由返回不缓存的入口，缺失资源与 API 返回 404 而不是 HTML', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pa-frontend-'));
  const app = Fastify();
  try {
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<!doctype html><title>PA</title>');
    await writeFile(join(root, 'assets', 'current.js'), 'export const current = true;');
    await registerFrontend(app, root);
    for (const path of ['/', '/chat', '/index.html', '/index.html?v=1']) {
      const response = await app.inject(path);
      assert.equal(response.statusCode, 200);
      assert.match(response.headers['content-type']!, /text\/html/);
      assert.equal(response.headers['cache-control'], 'no-store');
    }
    for (const path of ['/assets/old.js', '/assets/old.css?v=1', '/tailwindcss.js', '/api/missing']) {
      const response = await app.inject(path);
      assert.equal(response.statusCode, 404);
      assert.doesNotMatch(response.headers['content-type']!, /text\/html/);
    }
    const js = await app.inject('/assets/current.js');
    assert.equal(js.statusCode, 200);
    assert.match(js.headers['content-type']!, /javascript/);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});
