import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from '../web/api.js';

test('浏览器唤醒成功的 204 空响应可正常完成，不误报 JSON 解析失败', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  assert.equal(await request('/api/browser/test/wake', { method: 'POST' }), undefined);
});
