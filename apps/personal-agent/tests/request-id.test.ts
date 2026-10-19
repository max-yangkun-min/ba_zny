import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { createRequestId } from '../web/request-id.js';

test('HTTP 浏览器仅有 getRandomValues 时仍能生成可提交的 UUID v4', () => {
  const source = { getRandomValues: <T extends ArrayBufferView | null>(array: T): T => { if (array instanceof Uint8Array) array.fill(255); return array; } };
  const id = createRequestId(source);
  assert.equal(id, 'ffffffff-ffff-4fff-bfff-ffffffffffff');
  assert.equal(z.uuid().parse(id), id);
});

test('不同随机字节产生不同的消息幂等 ID', () => {
  let seed = 0;
  const source = { getRandomValues: <T extends ArrayBufferView | null>(array: T): T => { if (array instanceof Uint8Array) array.fill(++seed); return array; } };
  assert.notEqual(createRequestId(source), createRequestId(source));
});
