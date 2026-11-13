import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotContextAttachments } from '../../../web/packages/agent-client/src/schemas/context-attachments.js';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { testConfig, toolSource } from './support.js';
import { conversationTools } from '../server/tools.js';
import { prepareContextAttachments, modelContextAttachments } from '../server/context-summary.js';
import { planPushes } from '../server/push-delivery.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-ui-events-'));
  const config = testConfig({ dataDir: directory });
  const store = new Store(directory, config);
  for (const id of ['alice','bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
  const engine = new Engine(store, config); let wakes = 0; engine.wake = () => { wakes++; };
  const caller = createRouter(engine).createCaller({ owner: 'alice', engine });
  return { store, engine, caller, directory, wakes: () => wakes, close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('大定时任务与大操作记录不会卡住输入，完整操作可分页查询且按用户隔离', async () => {
  const s = setup();
  try {
    for (let i = 0; i < 16; i++) {
      const schedule=s.engine.schedules.create('alice',{title:`任务 ${i}`,instruction:'核对',cron:'0 9 * * *'});
      s.store.run('UPDATE schedules SET progress=? WHERE id=?',JSON.stringify({conclusion:'说明'.repeat(2000),nextStep:'继续',checkedAt:new Date().toISOString()}),schedule.id);
      s.store.uiEvents.change('alice',`创建定时任务 ${i}`,()=>{});
    }
    const detail = `${'旧'.repeat(33000)} → ${'新'.repeat(33000)} 😀`;
    s.store.uiEvents.change('alice', `用户修改采购清单：${detail}`, () => {});
    s.store.uiEvents.change('alice', '用户删除牛奶', () => {});
    s.store.uiEvents.change('bob', '别人的秘密', () => {});
    const main = s.store.main('alice');
    const events = s.store.uiEvents.executionContext('alice', 'Asia/Shanghai', 0);
    assert.doesNotThrow(() => snapshotContextAttachments([events]));
    const external = planPushes('alice', main.id, Array.from({ length: 4 }, (_, i) => ({ id: i + 1, source: 'external', receivedAtMs: 0,
      event: { eventUid: `external:${i}`, deliveryId: null, accountId: 'account', platform: 'external', chatId: 'chat', chatType: 'unknown' as const,
        messageId: `m${i}`, senderId: 'sender', content: 'a'.repeat(49500), origin: 'live' as const, occurredAtMs: 0, observedAtMs: 0, type: 'message', mentionsMe: false, raw: {} } })), 3000)[0].contextAttachments;
    const combined = [...external, events];
    assert.doesNotThrow(() => snapshotContextAttachments(combined), 'removing current matters leaves enough room for these original events');
    const fitted = prepareContextAttachments(combined, events.data?.through as number);
    assert.doesNotThrow(() => snapshotContextAttachments(fitted));
    assert.deepEqual(fitted[0], external[0], '外部事件保持完整');
    const sdk = { id: 'sdk-other', label: 'SDK原文', content: '原始内容', data: { key: 'opaque' }, files: [{ name: 'file.txt', session_id: 's1', path: 'file.txt' }] };
    assert.deepEqual(modelContextAttachments([sdk]), [sdk], 'unknown SDK data and files remain unchanged');
    assert.deepEqual(prepareContextAttachments(fitted, events.data?.through as number), fitted, '重试保持相同资料');
    assert.match(events.content, /共 18 条操作/);
    assert.equal(events.data?.through, 18);
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', main.id, main.id);
    const query = conversationTools(s.engine, s.store.conversation(main.id)!).find(tool => tool.name === 'query_work_records')!;
    const context = { sessionId: main.id, ...toolSource(s.store, main.id), signal: new AbortController().signal };
    const first = await query.handler({ kind: 'ui-events', before: 19, limit: 1 }, context);
    assert.match(JSON.stringify(first), /用户删除牛奶/);
    assert.doesNotMatch(JSON.stringify(first), /秘密/);
    let description = '';
    let offset: number | null = 0;
    while (offset !== null) {
      const page = s.store.uiEvents.read('alice', { id: '17', offset, limit: 20 });
      assert.ok('event' in page && page.event);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 20000, '详情页可穿过真实 MCP 返回上限');
      description += page.event.description; offset = page.nextOffset;
    }
    assert.ok(description.includes(detail), '分页详情保留完整原记录及 Unicode 内容');
    const forbidden = await query.handler({ kind: 'ui-events', id: '19' }, context);
    assert.doesNotMatch(JSON.stringify(forbidden), /秘密/);
    assert.equal(s.store.all('SELECT * FROM ui_events').length, 19, '只读查询不产生新操作');
  } finally { s.close(); }
});

test('来源读取在重启后取最新事实，只按 BA 提供的消费游标跳过旧操作', () => {
  const s = setup();
  try {
    s.store.uiEvents.change('alice', '用户删除牛奶', () => {});
    s.store.uiEvents.change('bob', '别人的秘密', () => {});
    const first = s.store.uiEvents.executionContext('alice', 'Asia/Shanghai', 0);
    assert.match(first.content, /删除牛奶/);
    assert.doesNotMatch(first.content, /秘密/);
    const reopened = new Store(s.directory, { baUrl: s.engine.config.baUrl });
    try {
      reopened.uiEvents.change('alice', '用户新增面包', () => {});
      const retry = reopened.uiEvents.executionContext('alice', 'Asia/Shanghai', 0);
      assert.match(retry.content, /删除牛奶/);
      assert.match(retry.content, /新增面包/);
      const next = reopened.uiEvents.executionContext('alice', 'Asia/Shanghai', first.data!.through as number);
      assert.match(next.content, /新增面包/);
      assert.doesNotMatch(next.content, /删除牛奶/);
      const empty = reopened.uiEvents.executionContext('alice', 'Asia/Shanghai', next.data!.through as number);
      assert.match(empty.content, /没有新增/);
      assert.equal(empty.data!.through, next.data!.through);
      assert.equal(reopened.all('SELECT * FROM commands').length, 0, '来源读取不新建投递/消费状态');
    } finally { reopened.close(); }
  } finally { s.close(); }
});

test('Mod 界面业务写入、原操作记录、事件与回执原子提交，重试只记一次', async () => {
  const s=setup();
  try {
    const data=s.store.modData.create('alice','采购清单');
    const component=s.store.mods.saveComponent('alice',{name:'清单',view:'()=>({html:"清单"})',stateFormat:'1',dataFormat:'1',actions:{add:{write:true,description:'添加',code:'({args})=>({changes:[{op:"put",collection:"items",key:"milk",value:args}]})'}}});
    const instance={id:crypto.randomUUID(),component:component.id,version:1,title:'采购清单',config:{},dataSource:data.id};
    const mod=s.store.mods.create('alice',{name:'购物',layout:'columns',theme:'light',instances:[instance]});
    const input={binding:{modId:mod.id,revision:1,instanceId:instance.id},action:'add',args:{name:'牛奶'},requestId:crypto.randomUUID()};
    s.store.db.exec("CREATE TRIGGER reject_ui BEFORE INSERT ON ui_events BEGIN SELECT RAISE(ABORT,'ui failed'); END;");
    await assert.rejects(s.caller.modInvoke(input),/ui failed/);
    assert.deepEqual(Object.keys(s.store.modData.read('alice',data.id).records),[]);
    assert.equal(s.store.all('SELECT * FROM mod_action_receipts').length,0);
    s.store.db.exec('DROP TRIGGER reject_ui');
    const result=await s.caller.modInvoke(input);assert.deepEqual(await s.caller.modInvoke(input),result);
    assert.equal(s.store.all('SELECT * FROM ui_events').length,1);
    const row=s.store.get<{body:string}>("SELECT body FROM mod_operations WHERE json_extract(body,'$.status')='succeeded'")!;
    assert.match(row.body,/牛奶/);assert.match(row.body,/ui/);
    const main=s.store.main('alice');s.store.run('UPDATE conversations SET ba_id=? WHERE id=?',main.id,main.id);
    const query=conversationTools(s.engine,s.store.conversation(main.id)!).find(tool=>tool.name==='query_work_records')!;
    const context={sessionId:main.id,...toolSource(s.store,main.id),signal:new AbortController().signal};
    const read=await query.handler({kind:'mod-data',id:data.id},context);
    assert.equal(read.isError,undefined);assert.match(JSON.stringify(read),/牛奶/);
    const privateData=s.store.modData.create('bob','私人清单');
    const forbidden=await query.handler({kind:'mod-data',id:privateData.id},context);
    assert.equal(forbidden.isError,true);
    assert.equal(s.store.all('SELECT * FROM ui_events').length,1, '只读查询不产生界面事件');
    assert.equal(s.wakes(),0);
  } finally { s.close(); }
});
