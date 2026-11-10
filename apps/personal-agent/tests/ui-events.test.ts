import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContextAttachment } from '@blade-hq/agent-client';
import { snapshotContextAttachments } from '../../../web/packages/agent-client/src/schemas/context-attachments.js';
import { Store, type CommandRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { dueSchedules } from '../server/schedules.js';
import { testConfig, toolSource } from './support.js';
import { conversationTools } from '../server/tools.js';
import { prepareContextAttachments } from '../server/context-summary.js';
import { planPushes } from '../server/push-delivery.js';
import { inputTimeContext } from '../server/input-time.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-ui-events-'));
  const config = testConfig({ dataDir: directory }), store = new Store(directory, config);
  for (const id of ['alice','bob']) store.saveUser({ id, name: id, avatar: null }, 'token');
  const engine = new Engine(store, config); let wakes = 0; engine.wake = () => { wakes++; };
  const caller = createRouter(engine).createCaller({ owner: 'alice', engine });
  return { store, engine, caller, directory, wakes: () => wakes, close() { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('大目标与大操作记录不会卡住输入，完整操作可分页查询且按用户隔离', async () => {
  const s = setup();
  try {
    for (let i = 0; i < 16; i++) s.engine.goals.create('alice', { title: `目标 ${i}`, description: '说明'.repeat(2000) },
      { actor: 'main', origin: 'user', conversationId: null }, '用户要求');
    const detail = `${'旧'.repeat(33000)} → ${'新'.repeat(33000)} 😀`;
    s.store.uiEvents.change('alice', `用户修改采购清单：${detail}`, () => {});
    s.store.uiEvents.change('alice', '用户删除牛奶', () => {});
    s.store.uiEvents.change('bob', '别人的秘密', () => {});
    const main = s.store.main('alice'), commandId = s.store.command('alice', main.id, 'user', { content: '刚才改了什么？' });
    const payload: { contextAttachments?: ContextAttachment[]; environmentBatch?: import('@blade-hq/agent-context').ContextBatch<number> } = {};
    await s.store.uiEvents.attach(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', commandId)!, payload);
    const matters = s.engine.goals.context('alice'), events = payload.contextAttachments![0];
    assert.doesNotThrow(() => snapshotContextAttachments([matters, events]));
    const external = planPushes('alice', main.id, Array.from({ length: 4 }, (_, i) => ({ id: i + 1, source: 'external', receivedAtMs: 0,
      event: { eventUid: `external:${i}`, deliveryId: null, accountId: 'account', platform: 'external', chatId: 'chat', chatType: 'unknown' as const,
        messageId: `m${i}`, senderId: 'sender', content: 'a'.repeat(49500), origin: 'live' as const, occurredAtMs: 0, observedAtMs: 0, type: 'message', mentionsMe: false, raw: {} } })), 3000)[0].contextAttachments;
    const combined = [...external, matters, events];
    assert.throws(() => snapshotContextAttachments(combined), /256 KiB/);
    const fitted = prepareContextAttachments(combined, payload.environmentBatch?.changes?.through);
    assert.doesNotThrow(() => snapshotContextAttachments(fitted));
    assert.deepEqual(fitted[0], external[0], '外部事件保持完整');
    assert.deepEqual(prepareContextAttachments(fitted, payload.environmentBatch?.changes?.through), fitted, '重试保持相同资料');
    assert.match(matters.content, /部分摘要.*完整目标目录/s);
    assert.match(events.content, /本批共 18 条环境变化/);
    assert.equal(payload.environmentBatch?.changes?.through, 18);
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', main.id, main.id);
    const query = conversationTools(s.engine, s.store.conversation(main.id)!).find(tool => tool.name === 'query_work_records')!;
    const context = { sessionId: main.id, ...toolSource(s.store, main.id), signal: new AbortController().signal };
    const first = await query.handler({ kind: 'ui-events', before: 19, limit: 1 }, context);
    assert.match(JSON.stringify(first), /用户删除牛奶/);
    assert.doesNotMatch(JSON.stringify(first), /秘密/);
    let description = '', offset: number | null = 0;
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

test('目标决定与界面事件同事务；失败回滚，暂停保留等待但不触发，点击不唤醒，重试不重复', async () => {
  const s = setup();
  try {
    const goal = s.engine.goals.create('alice', {title:'车费报销'}, { actor:'main', origin:'user', conversationId:null }, '用户要求');
    const wait = s.engine.schedules.create('alice', {title:'等票据', instruction:'提醒整理', dueAt:new Date(Date.now()+60000).toISOString(),workRefs:{goalId:goal.id}});
    s.store.run('DELETE FROM ui_events');
    s.store.db.exec("CREATE TRIGGER reject_ui_event BEFORE INSERT ON ui_events BEGIN SELECT RAISE(ABORT,'event failed'); END;");
    await assert.rejects(s.caller.goals.setStatus({id:goal.id,status:'paused'}), /event failed/);
    assert.equal(s.engine.goals.get('alice',goal.id).status,'active');
    assert.equal(s.engine.schedules.get('alice',wait.id).enabled,1);
    assert.equal(s.store.all('SELECT * FROM ui_events').length,0);
    s.store.db.exec('DROP TRIGGER reject_ui_event');
    await s.caller.goals.setStatus({id:goal.id,status:'paused'});
    const facts = s.store.all<{sequence:number;summary:string}>('SELECT * FROM ui_events ORDER BY sequence');
    assert.equal(facts.length,1, '只记录用户暂停，不记录状态变化的后果');
    assert.equal(s.engine.schedules.get('alice',wait.id).enabled,1);
    assert.ok(!dueSchedules(s.store,new Date(Date.now()+120000)).some(item=>item.id===wait.id));
    await s.caller.goals.setStatus({id:goal.id,status:'paused'});
    assert.equal(s.store.all('SELECT * FROM ui_events').length,1);
    assert.equal(s.wakes(),0);
    s.store.run('UPDATE ui_events SET created_at=?', '2026-11-03T17:00:00.000Z');
    const main = s.store.main('alice'), commandId = s.store.command('alice', main.id, 'user', { content: '目标呢' });
    const input = { contextAttachments: [inputTimeContext('Asia/Shanghai', '2026-11-03T17:01:00.000Z')] };
    await s.store.uiEvents.attach(s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', commandId)!, input);
    assert.match(input.contextAttachments.find(item => item.id === 'pa:ui-events')!.content, /2026-11-04 01:00:00（Asia\/Shanghai）/);
  } finally { s.close(); }
});

test('冻结批次在重启后原样重试；后续输入只取新增事实，无新增时不提供资料', async () => {
  const s = setup();
  try {
    const conversation = s.store.main('alice');
    s.store.uiEvents.change('alice','用户删除牛奶',()=>{});
    s.store.uiEvents.change('bob','别人的秘密',()=>{});
    const firstId=s.store.command('alice',conversation.id,'user',{content:'清单呢'});
    const first=s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?',firstId)!;
    const input:{content:string;contextAttachments?:ContextAttachment[];environmentBatch?:import('@blade-hq/agent-context').ContextBatch<number>}={content:'清单呢'};
    await s.store.uiEvents.attach(first,input);
    assert.match(input.contextAttachments![0].content,/删除牛奶/);
    assert.doesNotMatch(input.contextAttachments![0].content,/秘密/);
    s.store.run('UPDATE commands SET payload=? WHERE id=?',JSON.stringify({...input,prepared:{requestId:'original'}}),firstId);
    const reopened=new Store(s.directory,{baUrl:s.engine.config.baUrl});
    try {
      reopened.uiEvents.change('alice','用户新增面包',()=>{});
      const retry=JSON.parse(reopened.get<CommandRow>('SELECT * FROM commands WHERE id=?',firstId)!.payload);
      await reopened.uiEvents.attach(first,retry); assert.deepEqual(retry.contextAttachments,input.contextAttachments);
      reopened.ledger.prepare(firstId,'original'); reopened.ledger.consume(firstId,'consumed-first');
      const nextId=reopened.command('alice',conversation.id,'user',{content:'现在呢'});
      const next=reopened.get<CommandRow>('SELECT * FROM commands WHERE id=?',nextId)!;
      const payload:{contextAttachments?:ContextAttachment[];environmentBatch?:import('@blade-hq/agent-context').ContextBatch<number>}={};await reopened.uiEvents.attach(next,payload);
      assert.match(payload.contextAttachments![0].content,/新增面包/);assert.doesNotMatch(payload.contextAttachments![0].content,/删除牛奶/);
      reopened.run('UPDATE commands SET payload=? WHERE id=?',JSON.stringify({...payload,prepared:{requestId:'next'}}),nextId);
      reopened.ledger.prepare(nextId,'next'); reopened.ledger.consume(nextId,'consumed-next');
      const lastId=reopened.command('alice',conversation.id,'user',{content:'还有吗'});
      const last:{contextAttachments?:ContextAttachment[]}={};await reopened.uiEvents.attach(reopened.get<CommandRow>('SELECT * FROM commands WHERE id=?',lastId)!,last);
      assert.deepEqual(last.contextAttachments,[]);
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

test('ACK/未消费取消不推进游标；已消费失败推进，冻结空集合不重采', async () => {
  const s = setup();
  try {
    const main = s.store.main('alice');
    const command = () => { const id = s.store.command('alice', main.id, 'user', {content:'continue'}); return s.store.get<CommandRow>('SELECT * FROM commands WHERE id=?', id)!; };
    const first = command();
    const empty: import('../server/ui-events.js').EnvironmentInput = {};
    await s.store.uiEvents.attach(first, empty);
    s.store.uiEvents.change('alice', '后端更新', () => {});
    await s.store.uiEvents.attach(first, empty);
    assert.deepEqual(empty.environmentBatch?.sources, [], '空批次保持冻结');
    const acked = command(), input: import('../server/ui-events.js').EnvironmentInput = {};
    await s.store.uiEvents.attach(acked, input);
    s.store.run("UPDATE commands SET payload=?,status='sent' WHERE id=?", JSON.stringify(input), acked.id);
    const cancelled = command(), retry: import('../server/ui-events.js').EnvironmentInput = {};
    await s.store.uiEvents.attach(cancelled, retry);
    assert.equal(retry.environmentBatch?.changes?.after, 0, 'ACK 没有消费证明');
    s.store.run("UPDATE commands SET payload=?,status='cancelled' WHERE id=?", JSON.stringify(retry), cancelled.id);
    const next = command(), notConsumed: import('../server/ui-events.js').EnvironmentInput = {};
    await s.store.uiEvents.attach(next, notConsumed);
    assert.match(notConsumed.contextAttachments![0].content, /后端更新/);
    s.store.ledger.consume(acked.id, 'actual-execution');
    s.store.run("UPDATE activity_runs SET status='failed' WHERE command_id=?", acked.id);
    const afterFailure: import('../server/ui-events.js').EnvironmentInput = {};
    await s.store.uiEvents.attach(command(), afterFailure);
    assert.equal(afterFailure.environmentBatch?.changes?.after, 1, '消费后失败仍已读到这批事实');
    assert.deepEqual(afterFailure.environmentBatch?.sources, []);
  } finally { s.close(); }
});
