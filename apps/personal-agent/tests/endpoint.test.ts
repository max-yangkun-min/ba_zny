/** Checks for the `baUrl` configuration and the data isolation it implies.
 *
 * The properties worth testing are the ones that fail quietly: treating the
 * address as decoration while requests keep going somewhere else, and letting
 * two BAs share one data directory so one server's tokens appear on the other
 * as unexplained `invalid token` errors.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BA_URL, dataDirFor, loadConfig } from '../server/config.js';
import { Store } from '../server/store.js';

function withConfig(config: unknown) {
  const directory = mkdtempSync(join(tmpdir(), 'pa-endpoint-'));
  const filename = join(directory, 'config.local.json');
  writeFileSync(filename, JSON.stringify(config));
  const previous = process.argv.slice();
  process.argv.push(`--config=${filename}`);
  try { return loadConfig(); } finally { process.argv.length = 0; process.argv.push(...previous); }
}

test('baUrl 决定 BA 地址，缺省回落到预览环境，且只保留 origin', () => {
  const configured = withConfig({ dataDir: '/tmp/pa-endpoint-data', baUrl: 'https://ba.example.test/some/path?x=1' });
  // Trailing slash, path and query must not survive: the SDK base URL, the
  // authorization origin and the conversation links all compare the bare origin.
  assert.equal(configured.baUrl, 'https://ba.example.test');
  assert.equal(withConfig({ dataDir: '/tmp/pa-endpoint-data' }).baUrl, DEFAULT_BA_URL);
});

test('每个 BA 一份数据目录，按 host 命名并记录完整地址', () => {
  const base = mkdtempSync(join(tmpdir(), 'pa-endpoint-data-'));
  try {
    assert.equal(dataDirFor(base, 'http://agent.ba.test'), join(base, 'agent.ba.test'));
    assert.equal(dataDirFor(base, 'https://agent.preview.bladeai.com.cn'), join(base, 'agent.preview.bladeai.com.cn'));
    // A port is part of the address, so two servers on one host stay separate.
    assert.equal(dataDirFor(base, 'http://localhost:8020'), join(base, 'localhost:8020'));

    const store = new Store(dataDirFor(base, 'http://agent.ba.test'), { baUrl: 'http://agent.ba.test' });
    try { assert.equal(readFileSync(join(store.directory, 'endpoint'), 'utf8'), 'http://agent.ba.test\n'); }
    finally { store.close(); }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('切换 BA 使用另一份完全独立的数据，互不影响也不互相作废', () => {
  const base = mkdtempSync(join(tmpdir(), 'pa-endpoint-switch-'));
  try {
    const first = new Store(dataDirFor(base, 'http://first.ba.test'), { baUrl: 'http://first.ba.test' });
    first.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'first-token');
    first.saveModelSettings({ model: 'first-model', thinking: false, reasoningLevel: null });
    first.close();

    const second = new Store(dataDirFor(base, 'http://second.ba.test'), { baUrl: 'http://second.ba.test' });
    try {
      // Nothing carries over: a different BA is a different account system.
      assert.deepEqual(second.all('SELECT id FROM users'), []);
      assert.equal(second.modelSettings(), null);
      second.saveUser({ id: 'bob', name: 'Bob', avatar: null }, 'second-token');
    } finally { second.close(); }

    // Switching back finds the first BA's state untouched.
    const reopened = new Store(dataDirFor(base, 'http://first.ba.test'), { baUrl: 'http://first.ba.test' });
    try {
      assert.deepEqual(reopened.all<{ id: string }>('SELECT id FROM users').map(user => user.id), ['alice']);
      assert.equal(reopened.token('alice'), 'first-token');
      assert.equal(reopened.modelSettings()?.model, 'first-model');
    } finally { reopened.close(); }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('升级时把默认 BA 的旧数据搬进新的按 host 目录，不重建空库', () => {
  const base = mkdtempSync(join(tmpdir(), 'pa-endpoint-legacy-'));
  try {
    // A deployment from before endpoints had directories: everything sits in
    // dataDir itself, with no `endpoint` file to say who wrote it.
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, 'assistant.sqlite'), 'legacy-db');
    writeFileSync(join(base, 'key'), 'legacy-key');
    const config = { dataDir: base, baUrl: DEFAULT_BA_URL };
    const previous = process.argv.slice();
    const filename = join(base, 'config.json'); writeFileSync(filename, JSON.stringify(config));
    process.argv.push(`--config=${filename}`);
    let loaded;
    try { loaded = loadConfig(); } finally { process.argv.length = 0; process.argv.push(...previous); }
    assert.equal(loaded.dataDir, join(base, DEFAULT_BA_URL.replace('https://', '')));
    assert.equal(readFileSync(join(loaded.dataDir, 'assistant.sqlite'), 'utf8'), 'legacy-db');
    assert.equal(readFileSync(join(loaded.dataDir, 'key'), 'utf8'), 'legacy-key');
    // The old location no longer holds the database it was moved from.
    assert.equal(existsSync(join(base, 'assistant.sqlite')), false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('旧数据属于另一个 BA 时不搬动，留给运维处理', () => {
  const base = mkdtempSync(join(tmpdir(), 'pa-endpoint-foreign-'));
  try {
    writeFileSync(join(base, 'assistant.sqlite'), 'legacy-db');
    writeFileSync(join(base, 'endpoint'), 'https://old.ba.test\n');
    const config = { dataDir: base, baUrl: DEFAULT_BA_URL };
    const previous = process.argv.slice();
    const filename = join(base, 'config.json'); writeFileSync(filename, JSON.stringify(config));
    process.argv.push(`--config=${filename}`);
    let loaded;
    try { loaded = loadConfig(); } finally { process.argv.length = 0; process.argv.push(...previous); }
    // The directory for the configured BA is used and left empty; the foreign
    // data stays where it is rather than being adopted or deleted.
    assert.equal(loaded.dataDir, join(base, DEFAULT_BA_URL.replace('https://', '')));
    assert.equal(existsSync(join(loaded.dataDir, 'assistant.sqlite')), false);
    assert.equal(readFileSync(join(base, 'assistant.sqlite'), 'utf8'), 'legacy-db');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('中断的搬迁会在下次启动接完，不会留下空库配新 key', () => {
  const base = mkdtempSync(join(tmpdir(), 'pa-endpoint-resume-'));
  try {
    writeFileSync(join(base, 'assistant.sqlite'), 'legacy-db');
    writeFileSync(join(base, 'key'), 'legacy-key');
    writeFileSync(join(base, 'files'), '');
    // A crash between creating the target and the last rename: the directory is
    // there but holds none of the state.
    mkdirSync(dataDirFor(base, DEFAULT_BA_URL), { recursive: true });
    const config = { dataDir: base, baUrl: DEFAULT_BA_URL };
    const previous = process.argv.slice();
    const filename = join(base, 'config.json'); writeFileSync(filename, JSON.stringify(config));
    process.argv.push(`--config=${filename}`);
    let loaded;
    try { loaded = loadConfig(); } finally { process.argv.length = 0; process.argv.push(...previous); }
    assert.equal(readFileSync(join(loaded.dataDir, 'assistant.sqlite'), 'utf8'), 'legacy-db');
    assert.equal(readFileSync(join(loaded.dataDir, 'key'), 'utf8'), 'legacy-key');
    assert.equal(existsSync(join(base, 'assistant.sqlite')), false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('已存在的按 host 目录不会被升级搬家覆盖', () => {
  const base = mkdtempSync(join(tmpdir(), 'pa-endpoint-settled-'));
  try {
    const target = dataDirFor(base, DEFAULT_BA_URL);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'assistant.sqlite'), 'current-db');
    writeFileSync(join(base, 'assistant.sqlite'), 'stale-db');
    const config = { dataDir: base, baUrl: DEFAULT_BA_URL };
    const previous = process.argv.slice();
    const filename = join(base, 'config.json'); writeFileSync(filename, JSON.stringify(config));
    process.argv.push(`--config=${filename}`);
    let loaded;
    try { loaded = loadConfig(); } finally { process.argv.length = 0; process.argv.push(...previous); }
    assert.equal(loaded.dataDir, target);
    assert.equal(readFileSync(join(target, 'assistant.sqlite'), 'utf8'), 'current-db');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('会话直达链接跟随配置的 BA 地址', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-endpoint-link-'));
  const store = new Store(directory, { baUrl: 'https://ba.example.test' });
  try {
    store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
    const main = store.main('alice');
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'session-1', main.id);
    assert.equal(store.snapshot('alice').conversations[0]!.baUrl, 'https://ba.example.test/chat/session-1');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
