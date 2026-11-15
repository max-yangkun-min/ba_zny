import { spawn } from 'node:child_process';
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
    while (true) { try { store.addRule('u1','a'.repeat(500)); } catch { break; } }
    const count=store.rules('u1').length;
    assert.throws(() => store.addRule('u1', 'a'.repeat(500)), /规则总内容过长/);
    assert.throws(() => store.updateRule('u1', first.id, '中'.repeat(500)), /规则总内容过长/);
    assert.equal(store.rules('u1').length, count);
    assert.equal(store.rules('u1').find(rule => rule.id === first.id)?.text, first.text);
    assert.ok(Buffer.byteLength(JSON.stringify(store.rulesMarkdown('u1')), 'utf8') <= 64_000);
  } finally { store.close(); cleanup(); }
});

test('旧 rules 表按列迁移，来源不改变普通规则正文，更新省略来源时保持原值', () => {
  const {store,directory,cleanup}=makeStore();
  const s={store,directory,close:()=>{store.close();cleanup();}};
  try {
    s.store.addRule('u1','我的习惯');
    const before=s.store.rulesMarkdown('u1');
    s.store.db.exec('ALTER TABLE rules DROP COLUMN source');
    const reopened=new Store(s.directory,{baUrl:TEST_BA_URL});
    try {
      assert.equal(reopened.rules('u1')[0].source,null);
      assert.equal(reopened.rulesMarkdown('u1'),before);
      const rule=reopened.addRule('u1','用自然语气','connector.builtin.feishu');
      reopened.updateRule('u1',rule.id,'用正式语气');
      assert.equal(reopened.rules('u1')[1].source,'connector.builtin.feishu');
      assert.equal(reopened.updateRule('bob',rule.id,'不应修改','connector.builtin.feishu'),undefined);
      assert.ok(!reopened.rulesMarkdown('u1').includes('connector.builtin.feishu'));
    } finally {reopened.close();}
  } finally {s.close();}
});

test('并发启动退役连接设置待办：只取消未准备的旧输入，保留普通输入和已有投递', async () => {
 const {store,directory,cleanup}=makeStore();
 const main=store.main('u1');
 const unused=store.command('u1',main.id,'instruction',{content:'旧连接设置'});
 const prepared=store.command('u1',main.id,'instruction',{content:'已有投递',prepared:{sessionId:'old',requestId:'stable'}});
 const normal=store.command('u1',main.id,'user',{content:'普通用户输入'});
 store.db.exec('CREATE TABLE connector_guides(command_id TEXT)');
 store.run('INSERT INTO connector_guides VALUES(?)',unused);store.run('INSERT INTO connector_guides VALUES(?)',prepared);
 store.close();
 const script=`import {Store} from ${JSON.stringify(new URL('../server/store.ts',import.meta.url).href)};new Store(${JSON.stringify(directory)},{baUrl:${JSON.stringify(TEST_BA_URL)}}).close();`;
 await Promise.all(Array.from({length:4},()=>new Promise<void>((resolve,reject)=>{
  const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',script],{stdio:['ignore','ignore','pipe']});
  let error='';child.stderr.on('data',data=>{error+=String(data);});child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error(error)));
 })));
 const reopened=new Store(directory,{baUrl:TEST_BA_URL});
 try {
  assert.equal(reopened.get<{status:string}>('SELECT status FROM commands WHERE id=?',unused)?.status,'cancelled');
  assert.equal(reopened.get<{status:string}>('SELECT status FROM commands WHERE id=?',prepared)?.status,'pending');
  assert.equal(reopened.get<{status:string}>('SELECT status FROM commands WHERE id=?',normal)?.status,'pending');
  assert.equal(reopened.get("SELECT 1 FROM sqlite_master WHERE name='connector_guides'"),undefined);
 } finally {reopened.close();cleanup();}
});
