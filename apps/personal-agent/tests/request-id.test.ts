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

test('PA 前端不直接调用 crypto.randomUUID（HTTP 局域网部署会白屏）', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const dir = new URL('../web/', import.meta.url);
  const offenders: string[] = [];
  for (const name of await readdir(dir, { recursive: true })) {
    if (!/\.(ts|tsx)$/.test(name)) continue;
    const source = await readFile(new URL(name, dir), 'utf8');
    if (/crypto\.randomUUID\s*\(/.test(source)) offenders.push(name);
  }
  assert.deepEqual(offenders, [], '改用 web/request-id.ts 的 createRequestId');
});
