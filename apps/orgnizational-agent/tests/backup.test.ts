import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store';
import { backupData, restoreIfMissing } from '../server/backup';

test('a backup outside data can restore a deleted data directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'oa-backup-'));
  const dataDir = join(root, 'data');
  const backupDir = join(root, '.data-backups');
  try {
    const store = new Store(dataDir);
    store.upsertMember({ id: 'u1', username: 'u1', display_name: '测试成员', avatar_url: null, is_admin: true }, 'token');
    backupData(store, dataDir, backupDir);
    store.close();
    assert.equal(existsSync(join(dataDir, 'org.sqlite')), true);

    rmSync(dataDir, { recursive: true, force: true });
    assert.equal(restoreIfMissing(dataDir, backupDir), true);
    const restored = new Store(dataDir);
    assert.equal(restored.members().length, 1);
    restored.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a half-present data directory is rejected instead of being reset to seeds', () => {
  const root = mkdtempSync(join(tmpdir(), 'oa-backup-partial-'));
  const dataDir = join(root, 'data');
  const backupDir = join(root, '.data-backups');
  try {
    const store = new Store(dataDir);
    store.upsertMember({ id: 'u1', username: 'u1', display_name: '测试成员', avatar_url: null, is_admin: true }, 'token');
    store.close();
    rmSync(join(dataDir, 'org.sqlite'), { force: true });
    assert.throws(() => restoreIfMissing(dataDir, backupDir), /数据目录不完整/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
