import test from 'node:test';
import assert from 'node:assert/strict';
import { executeModLogic } from '../server/mod-execution.js';

test('generated business code has JSON only, no native host/network and bounded CPU/memory', async () => {
  assert.deepEqual(await executeModLogic('(input) => ({ total: input.rows.reduce((a,b) => a+b,0) })', { rows: [2,3] }), { total: 5 });
  assert.deepEqual(await executeModLogic('() => [typeof process, typeof require, typeof fetch, typeof Deno]', {}), ['undefined','undefined','undefined','undefined']);
  await assert.rejects(executeModLogic('() => { while(true) {} }', {}), /interrupted|超时/);
  await assert.rejects(executeModLogic('() => { const a=[]; while(true) a.push(new Array(10000).fill(42)); }', {}), /memory|interrupted|超时/);
  assert.equal(await executeModLogic('(x) => x.value', { value: '下一次仍然可执行' }), '下一次仍然可执行');
  const abort = new AbortController(); abort.abort();
  await assert.rejects(executeModLogic('() => 1', {}, abort.signal), /取消/);
});
