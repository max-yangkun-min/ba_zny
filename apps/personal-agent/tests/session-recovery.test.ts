import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from '../web/api.js';

test('当前登录过期会通知界面；登录和退出前的旧请求不能清除新身份', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const target = new EventTarget();
  let unauthorized = 0;
  target.addEventListener('pa:unauthorized', () => unauthorized++);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: target });
  const expired = () => new Response(JSON.stringify({ error: '请重新登录' }), { status: 401 });
  try {
    globalThis.fetch = async () => expired();
    await assert.rejects(request('/api/files'), /请重新登录/);
    assert.equal(unauthorized, 1);
    for (const endpoint of ['/api/auth/complete', '/api/auth/logout']) {
      let finish!: (value: Response) => void;
      globalThis.fetch = async input => input === '/api/files'
        ? new Promise<Response>(resolve => { finish = resolve; })
        : new Response(JSON.stringify({ ok: true }));
      const oldRequest = request('/api/files');
      await request(endpoint, { method: 'POST', body: '{}' });
      finish(expired());
      await assert.rejects(oldRequest, /请重新登录/);
      assert.equal(unauthorized, 1);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
