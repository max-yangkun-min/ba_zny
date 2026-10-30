import test from 'node:test';
import assert from 'node:assert/strict';
import type { BladeClient } from '@blade-hq/agent-client';
import type { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';

function setup(failed: string[] = []) {
  const owners: string[] = [];
  const engine = { blade: { client(owner: string) {
    owners.push(owner);
    return {
      computers: { listAccount: async () => {
        if (failed.includes('computer')) throw new Error('private diagnostic');
        return { computers: [{ id: 'same-id', label: `${owner}的电脑`, online: true, home: '/private' }] };
      } },
      phones: { listAccount: async () => {
        if (failed.includes('phone')) throw new Error('private diagnostic');
        return { phones: [{ id: 'same-id', label: `${owner}的手机`, online: false, last_seen_at: '2026-10-29T08:00:00Z', serial: 'private-serial' }] };
      } },
    } as unknown as BladeClient;
  } } } as unknown as Engine;
  return { caller: (owner?: string) => createRouter(engine).createCaller({ owner, engine }), owners };
}

test('设备查询拒绝匿名用户，按当前账号读取并只投影展示字段', async () => {
  const s = setup();
  await assert.rejects(s.caller().devices(), { code: 'UNAUTHORIZED' });
  assert.deepEqual(s.owners, []);
  for (const owner of ['alice', 'bob']) {
    const result = await s.caller(owner).devices();
    assert.deepEqual(result, { devices: [
      { id: 'same-id', kind: 'computer', label: `${owner}的电脑`, online: true, lastSeenAt: null },
      { id: 'same-id', kind: 'phone', label: `${owner}的手机`, online: false, lastSeenAt: '2026-10-29T08:00:00Z' },
    ], unavailable: [] });
  }
  assert.deepEqual(s.owners, ['alice', 'bob']);
});

test('单源失败仍保留另一来源，双源失败不伪装成空目录', async () => {
  for (const failed of [['computer'], ['phone'], ['computer', 'phone']]) {
    const result = await setup(failed).caller('alice').devices();
    assert.deepEqual(result.unavailable, failed);
    assert.equal(result.devices.length, 2 - failed.length);
    assert.ok(result.devices.every(device => !failed.includes(device.kind)));
    assert.ok(!JSON.stringify(result).includes('private'));
  }
});
