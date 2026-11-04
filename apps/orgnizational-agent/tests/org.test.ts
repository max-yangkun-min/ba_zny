import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { OrgDirectory } from '../server/org';
import { BlueprintRepo } from '../server/blueprints';
import type { Config } from '../server/config';

const config: Config = {
  port: 3102,
  host: '127.0.0.1',
  baUrl: 'http://agent.ba.test',
  publicUrl: 'http://127.0.0.1:5174',
  dataDir: '',
};

function setup(fetchPeople: () => Promise<{ id: string; username?: string; display_name?: string | null; avatar_url?: string | null }[]>) {
  const directory = mkdtempSync(join(tmpdir(), 'oa-org-'));
  const store = new Store(directory);
  new BlueprintRepo(store.db).init();
  store.upsertMember({ id: 'u1', username: 'u1', display_name: '王聪武', avatar_url: null, is_admin: true }, 'token');
  const org = new OrgDirectory(store, config, async () => fetchPeople());
  return { store, org, close: () => { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('same-org people are cached and linked against logged-in members', async () => {
  const s = setup(async () => [
    { id: 'u1', username: 'wangcongwu', display_name: '王聪武' },
    { id: 'u2', username: 'robot001', display_name: '机器人一号' },
  ]);
  try {
    const snapshot = await s.org.list('u1');
    assert.equal(snapshot.people.length, 2);
    assert.equal(snapshot.people.find(person => person.id === 'u1')?.linked, true);
    assert.equal(snapshot.people.find(person => person.id === 'u2')?.linked, false);
    assert.equal(snapshot.stale, false);
  } finally { s.close(); }
});

test('publishing validates against the current org roster', async () => {
  const s = setup(async () => [{ id: 'u1', username: 'u1' }]);
  try {
    const accepted = await s.org.validate('u1', ['u1']);
    assert.equal(accepted[0]?.id, 'u1');
    await assert.rejects(() => s.org.validate('u1', ['u2']), /不在当前组织/);
  } finally { s.close(); }
});

test('a failed refresh falls back to the cached roster', async () => {
  let fail = false;
  const s = setup(async () => {
    if (fail) throw new Error('BA 502');
    return [{ id: 'u1', username: 'u1' }, { id: 'u2', username: 'u2' }];
  });
  try {
    await s.org.list('u1');
    fail = true;
    const snapshot = await s.org.list('u1', true);
    assert.equal(snapshot.people.length, 2);
    assert.equal(snapshot.stale, true);
    assert.match(snapshot.error ?? '', /BA 502/);
  } finally { s.close(); }
});

test('cached org members are scoped to the requesting member', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'oa-org-scope-'));
  try {
    const store = new Store(directory);
    new BlueprintRepo(store.db).init();
    store.upsertMember({ id: 'u1', username: 'u1', display_name: '一号', avatar_url: null, is_admin: false }, 'token1');
    store.upsertMember({ id: 'u2', username: 'u2', display_name: '二号', avatar_url: null, is_admin: false }, 'token2');
    const first = new OrgDirectory(store, config, async () => [{ id: 'u1', username: 'u1' }, { id: 'u2', username: 'u2' }]);
    const second = new OrgDirectory(store, config, async () => [{ id: 'u2', username: 'u2' }]);
    assert.equal((await first.list('u1')).people.length, 2);
    const other = await second.list('u2');
    assert.deepEqual(other.people.map(person => person.id), ['u2']);
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
