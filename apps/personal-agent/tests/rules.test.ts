/** Checks for user-taught behaviour rules.
 *
 * The interesting properties are the ones that fail quietly: rendering an empty
 * section when the user never set a rule, leaking one user's rules into another
 * owner's prompt, and emitting markdown that would break the list it lives in.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { TEST_BA_URL } from './support.js';

function makeStore() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-rules-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'u1', name: '用户一', avatar: null }, 'token-1');
  return { store, directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test('规则可增删改查', () => {
  const { store, cleanup } = makeStore();
  try {
    const added = store.addRule('u1', '领导来了消息就通知我');
    assert.equal(store.rules('u1').length, 1);
    assert.equal(store.rules('u1')[0].text, '领导来了消息就通知我');

    const updated = store.updateRule('u1', added.id, '领导或老板来了消息就通知我');
    assert.equal(updated?.text, '领导或老板来了消息就通知我');
    assert.equal(store.rules('u1').length, 1, '修改不应新建一条');

    assert.equal(store.deleteRule('u1', added.id), true);
    assert.equal(store.rules('u1').length, 0);
    // 删除不存在的规则返回 false，让调用方能报错而不是静默成功
    assert.equal(store.deleteRule('u1', added.id), false);
  } finally { store.close(); cleanup(); }
});

test('规则按添加顺序排列，前后空格被去掉', () => {
  const { store, cleanup } = makeStore();
  try {
    store.addRule('u1', '  第一条  ');
    store.addRule('u1', '第二条');
    assert.deepEqual(store.rules('u1').map(r => r.text), ['第一条', '第二条']);
  } finally { store.close(); cleanup(); }
});


test('规则新增和修改在写入前检查总快照预算，超限不影响原有规则', () => {
  const { store, cleanup } = makeStore();
  try {
    const first = store.addRule('u1', 'a'.repeat(500));
    for (let i = 1; i < 126; i++) store.addRule('u1', 'a'.repeat(500));
    assert.throws(() => store.addRule('u1', 'a'.repeat(500)), /规则总内容过长/);
    assert.throws(() => store.updateRule('u1', first.id, '中'.repeat(500)), /规则总内容过长/);
    assert.equal(store.rules('u1').length, 126);
    assert.equal(store.rules('u1').find(rule => rule.id === first.id)?.text, first.text);
    assert.ok(Buffer.byteLength(JSON.stringify(store.rulesMarkdown('u1')), 'utf8') <= 64_000);
  } finally { store.close(); cleanup(); }
});
