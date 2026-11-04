import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { ExternalConfirmations } from '../server/external';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'oa-external-'));
  const store = new Store(directory);
  const external = new ExternalConfirmations(store, 'http://localhost:5174');
  return { store, external, close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

const input = {
  workbenchId: 'bp-test',
  workbenchName: 'Blade 盒子发布流程',
  itemId: 'item-1',
  itemTitle: '盒子 A 发布申请',
  chainId: 'chain-1',
  nodeId: 'node-dulong',
  actor: '杜龙',
  role: '外部合作方审批人',
  createdBy: 'u1',
};

test('an external link can confirm a node without login', () => {
  const s = setup();
  try {
    const created = s.external.create(input);
    assert.match(created.url, /^http:\/\/localhost:5174\/external\/confirm\//);
    assert.match(created.webhook, /^http:\/\/localhost:5174\/api\/workbench\/bp-test\/confirm\//);
    assert.equal(s.external.info(created.token)?.status, 'pending');

    const confirmed = s.external.confirmByToken(created.token);
    assert.equal(confirmed?.status, 'confirmed');
    assert.equal(confirmed?.confirmedVia, 'link');
    assert.equal(s.external.info(created.token)?.status, 'confirmed');
    assert.equal(s.external.info('not-a-token'), null);
  } finally { s.close(); }
});

test('a system user can confirm on behalf of the external party', () => {
  const s = setup();
  try {
    const confirmed = s.external.confirmManually(input);
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.confirmedVia, 'manual');
    assert.equal(s.external.list('bp-test', 'item-1')[0]?.nodeId, 'node-dulong');
  } finally { s.close(); }
});
