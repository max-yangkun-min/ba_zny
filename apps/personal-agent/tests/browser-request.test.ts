import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from '../web/api.js';

test('浏览器唤醒成功的 204 空响应可正常完成，不误报 JSON 解析失败', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  assert.equal(await request('/api/browser/test/wake', { method: 'POST' }), undefined);
});

test('REST 错误保留服务端的可读原因', async t => {
  const cases = [
    [JSON.stringify({ detail: { user_message: '电脑连接已断开', message: '底层诊断' }, error: '兜底' }), '电脑连接已断开'],
    [JSON.stringify({ error: { message: '已有其他人控制' } }), '已有其他人控制'],
    [JSON.stringify({ error: '浏览器已关闭' }), '浏览器已关闭'],
    [JSON.stringify({ message: '服务暂时不可用' }), '服务暂时不可用'],
    ['浏览器尚未就绪', '浏览器尚未就绪'],
    ['<!doctype html><html>Bad Gateway</html>', '服务返回异常页面（HTTP 502），请稍后重试'],
  ];
  for (const [body, message] of cases) {
    await t.test(message, async t => {
      t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: 502 }));
      await assert.rejects(request('/api/browser/test/wake', { method: 'POST' }), { message });
    });
  }
});
