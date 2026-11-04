import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { PositionBlueprintRepo } from '../server/position-blueprints';

test('position blueprints can be created, tagged and updated', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oa-positions-'));
  try {
    const store = new Store(directory);
    const repo = new PositionBlueprintRepo(store.db);
    repo.init();
    assert.equal(repo.list().length, 20);
    const created = repo.create({
      name: '测试岗位', department: '测试部', description: '负责测试',
      responsibilities: ['确认需求'], tags: ['测试'], memberTags: [{ memberId: 'u1', tags: ['主确认人'] }],
    });
    assert.equal(created.version, 1);
    assert.deepEqual(created.memberTags[0]?.tags, ['主确认人']);
    const updated = repo.update(created.id, {
      name: '测试岗位 v2', department: '测试部', description: '更新', responsibilities: [], tags: [],
      memberTags: [{ memberId: 'u1', tags: ['备份'] }],
    });
    assert.equal(updated.version, 2);
    assert.equal(updated.name, '测试岗位 v2');
    assert.equal(repo.remove(created.id), true);
    const other = new PositionBlueprintRepo(store.db, 'other-org', '其他组织');
    other.init();
    assert.equal(other.list().some(item => item.id === created.id), false);
    assert.equal(repo.get(created.id), null);
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
