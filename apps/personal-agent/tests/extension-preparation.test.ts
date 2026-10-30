import test from 'node:test';
import assert from 'node:assert/strict';

test('像 Blade 一样登录后静默准备，同账号并发去重、失败重试、换服和换账号重新准备', async () => {
  let calls = 0;
  let finish!: () => void;
  let fail = false;
  const first = new Promise<void>(r => { finish = r; });
  const location = { origin: 'http://pa-one.test' };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location, personalAgentDesktop: {
    isWindows: true, prepareExtension: async () => { calls++; if (calls === 1) await first; if (fail) throw Error('offline'); return { state: 'prepared' }; },
  } } });
  try {
    const { prepareExtensionAfterLogin } = await import('../web/extension-preparation.js');
    const a = prepareExtensionAfterLogin('alice');
    assert.equal(prepareExtensionAfterLogin('alice'), a);
    finish(); await a;
    await prepareExtensionAfterLogin('alice'); assert.equal(calls, 1);
    location.origin = 'http://pa-two.test'; fail = true;
    await assert.rejects(prepareExtensionAfterLogin('alice'), /offline/);
    fail = false; await prepareExtensionAfterLogin('alice'); assert.equal(calls, 3);
    await prepareExtensionAfterLogin('bob'); assert.equal(calls, 4);
  } finally { Reflect.deleteProperty(globalThis, 'window'); }
});
