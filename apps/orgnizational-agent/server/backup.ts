import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Store } from './store.js';

const KEEP = 8;

/** 每个数据目录的备份放在它旁边，按目录名区分，避免自定义 OA_DATA_DIR 串用默认备份。 */
export function backupDirFor(dataDir: string) {
  const resolved = resolve(dataDir);
  return join(dirname(resolved), `.${basename(resolved)}-backups`);
}

/** 备份必须在 data/ 外面；否则误删 data 会连备份一起删掉。 */
export function restoreIfMissing(dataDir: string, backupDir: string) {
  const database = join(dataDir, 'org.sqlite');
  const key = join(dataDir, 'key');
  const hasDatabase = existsSync(database);
  const hasKey = existsSync(key);
  if (hasDatabase && hasKey) return false;
  // 半套数据目录（只有库或只有 key）不自动建空库，避免看起来“数据被重置”。
  if (hasDatabase !== hasKey) {
    throw new Error(`数据目录不完整：${hasDatabase ? '缺少 key' : '缺少 org.sqlite'}。请从 .data-backups 恢复，或确认后再清空整个 data 目录。`);
  }
  if (!existsSync(backupDir)) return false;
  const snapshots = readdirSync(backupDir)
    .map(name => ({ name, path: join(backupDir, name) }))
    .filter(item => statSync(item.path).isDirectory())
    .sort((a, b) => b.name.localeCompare(a.name));
  for (const snapshot of snapshots) {
    const sourceDb = join(snapshot.path, 'org.sqlite');
    const sourceKey = join(snapshot.path, 'key');
    if (!existsSync(sourceDb) || !existsSync(sourceKey)) continue;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    copyFileSync(sourceKey, key);
    copyFileSync(sourceDb, database);
    console.warn(`[store] 数据目录缺失，已从备份恢复：${snapshot.path}`);
    return true;
  }
  return false;
}

export function backupData(store: Store, dataDir: string, backupDir: string) {
  try {
    const key = join(dataDir, 'key');
    if (!existsSync(key)) return;
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = join(backupDir, stamp);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    store.db.exec(`VACUUM INTO '${join(target, 'org.sqlite').replace(/'/g, "''")}'`);
    copyFileSync(key, join(target, 'key'));
    const snapshots = readdirSync(backupDir)
      .map(name => ({ name, path: join(backupDir, name) }))
      .filter(item => statSync(item.path).isDirectory())
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const old of snapshots.slice(KEEP)) rmSync(old.path, { recursive: true, force: true });
  } catch (error) {
    console.warn('[store] 备份失败（不影响启动）', error instanceof Error ? error.message : String(error));
  }
}

const timers = new WeakMap<Store, ReturnType<typeof setTimeout>>();
export function scheduleBackup(store: Store, dataDir: string, backupDir: string) {
  const previous = timers.get(store);
  if (previous) clearTimeout(previous);
  timers.set(store, setTimeout(() => {
    timers.delete(store);
    backupData(store, dataDir, backupDir);
  }, 800));
}
