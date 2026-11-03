import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { EventSubscriptions } from '../server/event-subscriptions.js';
import type { InboundEvent } from '../server/event-payload.js';
import { testConfig, toolSource } from './support.js';
import { conversationTools } from '../server/tools.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pa-events-')), config = testConfig({dataDir: dir});
  const store = new Store(dir, config); store.saveUser({id:'alice',name:'Alice',avatar:null}, 'token');
  const engine = new Engine(store, config); engine.wake = () => {};
  const event: InboundEvent = {eventUid:'source-event-1',deliveryId:'delivery-1',accountId:'account',platform:'webhook',chatId:'project',chatType:'group',messageId:'message-1',senderId:'sender',content:'截止改为周五',origin:'live',occurredAtMs:Date.now(),observedAtMs:Date.now(),type:'message',mentionsMe:false,raw:{private:'not-for-model'}};
  return {dir,config,store,engine,event,close(){engine.close();store.close();rmSync(dir,{recursive:true,force:true});}};
}

test('代码条件、同事件多接收者、原工作和重启均保留投递身份', async () => {
  const s = setup(); try {
    const main = s.store.main('alice');
    const goal = s.engine.goals.create('alice',{title:'交付产品'},{actor:'user',origin:'user',conversationId:null},'用户要求');
    const task = s.engine.delegation.delegate('alice',{title:'准备产品',instruction:'准备',requesterConversationId:s.store.main('alice').id});
    for (const [index, recipient] of [main.id,main.id].entries()) s.engine.events.save('alice',{recipientConversationId:recipient,sourceRef:'项目更新',condition:{code:'({event})=>({match:event.content.includes("周五") && event.raw===null,reason:"期限变更"})'},workRefs:index===0?{}:{goalId:goal.id,taskId:task.id}});
    assert.equal(s.store.pushEvent(s.event,'alice','项目更新').inserted,true);
    assert.equal(s.store.pushEvent(s.event,'alice','项目更新').inserted,false);
    s.store.run("UPDATE channel_events SET created_at='2000-01-01T00:00:00Z'");
    await (s.engine as any).deliverPushes();
    const decisions=s.engine.events.decisions('alice') as {command_id:string;recipient_id:string}[];
    assert.equal(decisions.length,2); assert.equal(new Set(decisions.map(d=>d.command_id)).size,2);
    assert.deepEqual(new Set(decisions.map(d=>d.recipient_id)),new Set([main.id,s.store.main('alice').id]));
    const goalCommand = s.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',decisions.find(d=>JSON.parse(s.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',d.command_id)!.payload).workRefs.taskId===task.id)!.command_id)!;
    assert.equal(JSON.parse(goalCommand.payload).workRefs.taskId,task.id);
    assert.equal(s.store.channelEvents('alice')[0].status,'routed');
    const count=s.store.get<{n:number}>('SELECT count(*) n FROM commands')!.n;
    await (s.engine as any).deliverPushes(); assert.equal(s.store.get<{n:number}>('SELECT count(*) n FROM commands')!.n,count);
    const reopened = new Store(s.dir,s.config); try { assert.equal(reopened.all('SELECT * FROM event_decisions WHERE command_id IS NOT NULL').length,2); } finally {reopened.close();}
  } finally {s.close();}
});

test('过滤期间条件变化重读当前修订；暂停忽略事件、恢复接收新事件', async () => {
  const s=setup();try {
    let release!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;});
    const events=new EventSubscriptions(s.store,async()=>{await pending;return {match:true,reason:'相关'};});
    const rule=events.save('alice',{recipientConversationId:s.store.main('alice').id,sourceRef:'项目更新',condition:{semantic:'期限变更'}});
    s.store.pushEvent(s.event,'alice','项目更新'); const input=s.store.pendingPushes('alice');
    const filtering=events.routes('alice',input);
    const paused=events.save('alice',{...rule,enabled:false},rule.id,rule.revision);release();
    assert.deepEqual(await filtering,[]);events.settle('alice',input);assert.equal(s.store.channelEvents('alice')[0].status,'pending');
    assert.deepEqual(await events.routes('alice',input),[]);events.settle('alice',input);assert.equal(s.store.channelEvents('alice')[0].status,'dropped');
    events.save('alice',{...paused,enabled:true,condition:{}},rule.id,paused.revision);
    s.store.pushEvent({...s.event,eventUid:'source-event-2',messageId:'message-2'},'alice','项目更新');
    assert.equal((await events.routes('alice',s.store.pendingPushes('alice'))).length,1);
  }finally{s.close();}
});

test('单个筛选故障保留重试证据，同事件的健康订阅及后续来源继续投递',async()=>{
 const s=setup();try{
  const main=s.store.main('alice');
  const bad=s.engine.events.save('alice',{recipientConversationId:main.id,sourceRef:'项目更新',condition:{code:'()=>{throw new Error("bad condition")}'}});
  const healthy=s.engine.events.save('alice',{recipientConversationId:main.id,sourceRef:'项目更新',condition:{}});
  s.store.pushEvent(s.event,'alice','项目更新');s.store.pushEvent({...s.event,eventUid:'healthy-source',messageId:'healthy-message'},'alice','其他来源');
  s.store.run("UPDATE channel_events SET created_at='2000-01-01T00:00:00Z'");
  await (s.engine as any).deliverPushes();
  const decisions=s.engine.events.decisions('alice') as {matched:number;command_id:string|null;reason:string}[];
  assert.equal(decisions.filter(d=>d.command_id).length,2);assert.equal(decisions.filter(d=>d.matched===-1).length,1);
  assert.match(decisions.find(d=>d.matched===-1)!.reason,/bad condition/);
  assert.equal(s.store.pendingPushes('alice').length,0,'失败事件留存并延后重试，不占据后续事件批次');
  s.engine.events.save('alice',{...healthy,enabled:false},healthy.id,healthy.revision);
  s.engine.events.save('alice',{...bad,condition:{}},bad.id,bad.revision);
  assert.equal(s.store.pendingPushes('alice').length,1);
  await (s.engine as any).deliverPushes();
  assert.equal((s.engine.events.decisions('alice') as {command_id:string|null}[]).filter(d=>d.command_id).length,3);
  assert.ok(s.store.channelEvents('alice').every(event=>event.status==='routed'));
 }finally{s.close();}
});

test('订阅保存时验证等待的实际接收者，worker 等待可由原委派者满足',()=>{
 const s=setup();try{
  const main=s.store.main('alice'),goal=s.engine.goals.create('alice',{title:'交付'},{actor:'user',origin:'user',conversationId:null},'用户要求');
  const task=s.engine.delegation.delegate('alice',{title:'等待资料',instruction:'准备',requesterConversationId:s.store.main('alice').id});
  const worker=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  for(const recipient of [s.store.main('alice').id,worker.id]){
   const wait=s.engine.schedules.create('alice',{title:'等反馈',instruction:'继续',dueAt:new Date(Date.now()+60000).toISOString(),recipientConversationId:recipient});
   assert.throws(()=>s.engine.events.save('alice',{sourceRef:'反馈',recipientConversationId:crypto.randomUUID(),workRefs:{waitId:wait.id}}),/接收者/);
   assert.ok(s.engine.events.save('alice',{sourceRef:'反馈',recipientConversationId:s.store.main('alice').id,workRefs:{waitId:wait.id}}));
  }
 }finally{s.close();}
});


for(const change of ['pause','edit'] as const)test(`后续筛选等待期间${change}前一订阅，投递前按最新条件核对`,async()=>{
 const s=setup();try{
  const main=s.store.main('alice'),goal=s.engine.goals.create('alice',{title:'交付'},{actor:'user',origin:'user',conversationId:null},'用户要求');
  const first=s.engine.events.save('alice',{sourceRef:'项目更新',recipientConversationId:main.id,condition:{semantic:'first'}});
  const second=s.engine.events.save('alice',{sourceRef:'项目更新',recipientConversationId:s.store.main('alice').id,condition:{semantic:'second'}});
  let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
  s.engine.events.evaluate=async(_owner,rule)=>{if(rule.condition.semantic==='second'){entered();await gate;}return {match:rule.enabled&&rule.condition.semantic!=='never',reason:'筛选结果'};};
  s.store.pushEvent(s.event,'alice','项目更新');s.store.run("UPDATE channel_events SET created_at='2000-01-01T00:00:00Z'");
  const delivery=(s.engine as any).deliverPushes();await waiting;
  s.engine.events.save('alice',change==='pause'?{...first,enabled:false}:{...first,condition:{semantic:'never'}},first.id,first.revision);release();await delivery;
  assert.equal((s.engine.events.decisions('alice',first.id)[0] as {command_id:string|null}).command_id,null);
  const original=(s.engine.events.decisions('alice',second.id)[0] as {command_id:string}).command_id;assert.ok(original);
  await (s.engine as any).deliverPushes();assert.equal((s.engine.events.decisions('alice',second.id)[0] as {command_id:string}).command_id,original);
  assert.equal((s.engine.events.decisions('alice',first.id)[0] as {matched:number}).matched,0);assert.equal(s.store.channelEvents('alice')[0].status,'routed');
 }finally{s.close();}
});


test('订阅工具返回真实来源，区分入口标签，并反馈未观测的来源', async () => {
 const s=setup();try {
  const main=s.store.main('alice');s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','main-ba',main.id);
  s.store.pushEvent(s.event,'alice','superwork:account-id');
  s.store.saveUser({id:'bob',name:'Bob',avatar:null},'bob-token');
  s.store.pushEvent({...s.event,messageId:'other-user'},'bob','private-source');
  const tools=conversationTools(s.engine,s.store.conversation(main.id)!);
  const context={sessionId:'main-ba',...toolSource(s.store,main.id),signal:new AbortController().signal};
  const call=async(name:string,input:Record<string,unknown>)=>{const r=await tools.find(t=>t.name===name)!.handler(input,context);assert.equal(r.isError,undefined);return r;};
  const listed=await call('subscription_list',{});
  const catalog=JSON.parse((listed.content[0] as {text:string}).text);
  assert.deepEqual(catalog.sources.map((source:{sourceRef:string})=>source.sourceRef),['superwork:account-id']);
  const wrong=(await call('subscription_save',{goalId:null,requestId:'wrong-source-label',sourceRef:'我的接收入口',recipientConversationId:main.id})).structuredContent as any;
  assert.equal(wrong.sourceObserved,false);assert.deepEqual(wrong.sources.map((source:{sourceRef:string})=>source.sourceRef),['superwork:account-id']);
  const saved=(await call('subscription_save',{goalId:null,requestId:'actual-source-id',sourceRef:catalog.sources[0].sourceRef,recipientConversationId:main.id})).structuredContent as any;
  assert.equal(saved.sourceObserved,true);
  const routes=await s.engine.events.routes('alice',s.store.pendingPushes('alice'));
  assert.equal(routes.length,1);assert.equal(routes[0].subscriptionId,saved.subscription.id);
  const goal=s.engine.goals.create('alice',{title:'等待客户反馈'},{actor:'user',origin:'user',conversationId:null},'要求');
  const input={goalId:goal.id,requestId:'goal-wait-retry',sourceRef:catalog.sources[0].sourceRef};
  const first=(await call('subscription_save',input)).structuredContent as any;
  assert.equal(JSON.stringify((await call('subscription_save',input)).structuredContent),JSON.stringify(first));
  const wait=s.engine.schedules.get('alice',first.subscription.workRefs.waitId);
  assert.equal(wait.dueAt,null);assert.equal(wait.next_at,null);assert.equal(wait.workRefs.goalId,goal.id);
  const updated=(await call('subscription_save',{...input,id:first.subscription.id,revision:first.subscription.revision,requestId:'goal-wait-update'})).structuredContent as any;
  assert.equal(updated.subscription.workRefs.waitId,wait.id);
  assert.equal(s.store.all("SELECT id FROM schedules WHERE json_extract(workRefs,'$.goalId')=? AND json_extract(workRefs,'$.fallback') IS NULL",goal.id).length,1);

 }finally{s.close();}
});

test('目标已暂停时在语义过滤前丢弃新事件，不调用模型',async()=>{
 const s=setup();try{
  const goal=s.engine.goals.create('alice',{title:'等回款'},{actor:'user',origin:'user',conversationId:null},'要求');
  const rule=s.engine.events.save('alice',{sourceRef:'客户',recipientConversationId:s.store.main('alice').id,workRefs:{goalId:goal.id},condition:{semantic:'客户回款有变化'}});
  s.engine.goals.update('alice',goal.id,{status:'paused'},{actor:'user',origin:'user',conversationId:null},'先不管');
  let calls=0;s.engine.events.evaluate=async()=>{calls++;return{match:true,reason:'相关'};};
  s.store.pushEvent(s.event,'alice','客户');
  assert.equal((await s.engine.events.routes('alice',s.store.pendingPushes('alice'))).length,0);
  s.engine.events.settle('alice',s.store.pendingPushes('alice'));
  assert.equal(calls,0);assert.equal(s.store.channelEvents('alice')[0].status,'dropped');
  assert.equal((s.engine.events.decisions('alice',rule.id)[0] as {matched:number}).matched,0);
 }finally{s.close();}
});

test('订阅代码先试跑同来源真实样本，错误不保存订阅或等待，重试保留原试跑回执', async () => {
  const s = setup(); try {
    const main = s.store.main('alice');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'main-ba', main.id);
    s.store.pushEvent(s.event, 'alice', '客户');
    s.store.pushEvent({ ...s.event, messageId: 'second', content: '闲聊' }, 'alice', '客户');
    s.store.pushEvent({ ...s.event, messageId: 'other-source' }, 'alice', '其他');
    const goal = s.engine.goals.create('alice', { title: '客户回复' }, { actor: 'user', origin: 'user', conversationId: null }, '要求');
    const tools = conversationTools(s.engine, s.store.conversation(main.id)!);
    const context = { sessionId: 'main-ba', ...toolSource(s.store, main.id), signal: new AbortController().signal };
    const call = (input: Record<string, unknown>) => tools.find(t => t.name === 'subscription_save')!.handler(input, context);
    const base = { requestId: 'trial-code', sourceRef: '客户', goalId: goal.id, condition: { code: '({event}) => event.content.includes("周五")' } };
    const failed = await call({ ...base, condition: { code: '()=>missing.value' } });
    assert.equal(failed.isError, true);
    assert.equal(s.engine.events.list('alice').length, 0);
    assert.equal(s.store.all("SELECT id FROM schedules WHERE json_extract(workRefs,'$.fallback') IS NULL").length, 0);
    const response = await call(base);
    assert.equal(response.isError, undefined, JSON.stringify(response.content));
    const saved = response.structuredContent as any;
    assert.deepEqual(saved.trial.results.map((r: any) => r.match), [false, true]);
    assert.deepEqual(saved.trial.results.map((r: any) => r.messageId), ['second', s.event.messageId]);
    s.store.pushEvent({ ...s.event, messageId: 'later' }, 'alice', '客户');
    assert.equal(JSON.stringify((await call(base)).structuredContent), JSON.stringify(saved));
    const empty = (await call({ ...base, requestId: 'empty-source', sourceRef: '新来源' })).structuredContent as any;
    assert.deepEqual(empty.trial.results, []);
  } finally { s.close(); }
});

test('语义门卫结合目标账本放行模糊反馈，沿原订阅路由且不重复', async () => {
  const s = setup(); try {
    const goal = s.engine.goals.create('alice', { title: '客户回款', description: '等青禾销售回复' }, { actor: 'user', origin: 'user', conversationId: null }, '要求');
    let calls = 0;
    const events = new EventSubscriptions(s.store, async (_owner, _condition, event, summary) => {
      calls++;
      assert.ok(summary?.includes(goal.title));
      assert.ok(summary?.includes(goal.description));
      assert.equal(event.raw, null);
      return { match: true, reason: '可能是客户反馈，交给管家核对' };
    });
    const rule = events.save('alice', { sourceRef: '客户', recipientConversationId: s.store.main('alice').id, workRefs: { goalId: goal.id }, condition: { semantic: '客户有回音' } });
    s.store.pushEvent({ ...s.event, content: '新品目录请查收' }, 'alice', '客户');
    const pending = s.store.pendingPushes('alice');
    const routes = await events.routes('alice', pending);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].workRefs.goalId, goal.id);
    s.store.run('UPDATE event_decisions SET command_id=? WHERE subscription_id=?', 'delivered', rule.id);
    assert.deepEqual(await events.routes('alice', pending), []);
    assert.equal(calls, 1);
  } finally { s.close(); }
});
