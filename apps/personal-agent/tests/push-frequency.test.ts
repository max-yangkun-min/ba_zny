import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type BladeClient, type ConnectorPushSettings} from '@blade-hq/agent-client';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {conversationTools,WORKER_TOOLS} from '../server/tools.js';
import {createRouter} from '../server/router.js';
import {testConfig,TEST_BA_URL,ownerToolSource} from './support.js';

const connector='connector.builtin.feishu';
function setup() {
 const dir=mkdtempSync(join(tmpdir(),'pa-frequency-'));
 const store=new Store(dir,{baUrl:TEST_BA_URL});
 store.saveUser({id:'alice',name:'Alice',avatar:null},'test-only');
 store.saveUser({id:'bob',name:'Bob',avatar:null},'test-only');
 const engine=new Engine(store,testConfig({dataDir:dir})); engine.wake=()=>{};
 let failure=false,authorizationFailure=false,swAvailable=true,unknownWrite=false,writes=0,reads=0;
 const views:Record<string,ConnectorPushSettings>={};
 for(const owner of ['alice','bob']) {
  const connection_id=`${owner}-connection`;
  const token=store.ensureManagedPushToken(owner,connection_id,connector,'feishu');
  store.markManagedPushBound(owner,connection_id,token.id);
  views[owner]={connection_id,ack_reaction:false,ack_reaction_available:false,items:[{id:'group_digest',description:'其他群消息',default:'30m',value:'30m',options:[{value:'30m',label:'每30分钟汇总',interval_seconds:1800},{value:'1h',label:'每小时汇总',interval_seconds:3600},{value:'off',label:'不推送'}],next_push_at:1794000000000}]};
 }
 engine.blade.client=owner=>({connectors:{
  authorization:async()=>{if(authorizationFailure)throw new Error('SW is unavailable');return {phase:'ready',connection_id:views[owner].connection_id,connected:true,delivery_bound:true,subscription_state:'enabled'}},
  pushSettings:async()=>{reads++;if(!swAvailable)return {available:false,reason:'当前未提供推送频率设置'};if(failure)throw new Error('暂不可用');return {available:true,...structuredClone(views[owner])}},
  setPushSettings:async(_name:string,changes:Record<string,string|boolean>)=>{writes++;if(failure)throw new Error('暂不可用');for(const [id,value] of Object.entries(changes)){if(id==='ack_reaction')views[owner].ack_reaction=value as boolean;else views[owner].items.find(i=>i.id===id)!.value=value as string;}if(unknownWrite)throw new Error("lost response");return {available:true,...structuredClone(views[owner])}},
 }}) as unknown as BladeClient;
 const main=store.main('alice');store.run('UPDATE conversations SET ba_id=? WHERE id=?','main-ba',main.id);
 const tools=()=>conversationTools(engine,store.conversation(main.id)!);
 const invoke=async(name:string,input:unknown)=>{const tool=tools().find(t=>t.name===name);assert.ok(tool,`${name} must be discoverable in main`);return tool.handler(input as never,{sessionId:'main-ba',...ownerToolSource(store,main.id),signal:new AbortController().signal} as never)};
 return {store,engine,views,invoke,tools,main,counts:()=>({reads,writes}),fail:(v:boolean)=>{failure=v},unknownWrite:(v:boolean)=>{unknownWrite=v},available:(v:boolean)=>{swAvailable=v},failAuthorization:(v:boolean)=>{authorizationFailure=v},caller:(owner='alice')=>createRouter(engine).createCaller({owner,engine}),close:async()=>{await engine.close();store.close();rmSync(dir,{recursive:true,force:true})}};
}

test('main can discover frequency presets and set one item without delegation; retries reuse its receipt',async()=>{
 const s=setup();try{
  const list=await s.invoke('list_push_endpoints',{});
  assert.equal((list.structuredContent as any).endpoints[0].push_settings.items[0].value,'30m');
  assert.ok(!(WORKER_TOOLS as readonly string[]).includes('set_push_frequency'));
  const input={requestId:'frequency-action-001',connector,item:'group_digest',value:'1h'};
  const output=await s.invoke('set_push_frequency',input);
  assert.ok(!output.isError,JSON.stringify(output));
  assert.equal(s.views.alice.items[0].value,'1h');assert.equal(s.views.bob.items[0].value,'30m');
  assert.ok(JSON.stringify(output).includes('预计下一次汇总时间'));
  assert.equal((await s.caller().pushTokens()).tokens[0].push_settings?.items[0].value,'1h');
  const again=await s.invoke('set_push_frequency',input);assert.deepEqual(again.structuredContent,output.structuredContent);
  assert.equal(s.counts().writes,1);
  assert.ok(s.store.get("SELECT 1 FROM events WHERE owner='alice' AND kind='push'"));
  const reused=await s.invoke('set_push_frequency',{...input,value:'off'});assert.ok(reused.isError);
 }finally{await s.close()}
});

test('invalid presets and unavailable reads never change settings or delete managed addresses',async()=>{
 const s=setup();try{
  const input={requestId:'frequency-action-002',connector,item:'group_digest',value:'2h'};
  assert.ok((await s.invoke('set_push_frequency',input)).isError);
  assert.equal(s.counts().writes,0);
  s.fail(true);
  const list=await s.caller().pushTokens();assert.equal(list.tokens.length,1);assert.ok(list.tokens[0].push_settings_error);
  assert.ok((await s.invoke('set_push_frequency',{...input,value:'1h'})).isError);
  assert.equal(s.counts().writes,0);
  s.fail(false);s.available(false);
  const unavailable=(await s.caller().pushTokens()).tokens[0];
  assert.equal(unavailable.push_settings,undefined);assert.equal(unavailable.push_settings_error,undefined);
  assert.equal(((await s.invoke('set_push_frequency',{...input,value:'1h'})).structuredContent as any).available,false);
  assert.equal(s.store.pushTokens('alice').length,1);
 }finally{await s.close()}
});

test('list frequency failure leaves ordinary push addresses usable and never probes their names',async()=>{
 const s=setup();try{
  s.store.createPushToken('alice','ordinary');s.fail(true);
  const list=await s.invoke('list_push_endpoints',{});
  const endpoints=(list.structuredContent as any).endpoints;
  assert.equal(endpoints.length,2);assert.ok(endpoints.find((i:any)=>!i.managed).url);
  assert.equal(s.counts().reads,1);
 }finally{await s.close()}
});


test('an unknown write result is read back before an explicit retry and never blindly written twice',async()=>{
 const s=setup();try{
  s.unknownWrite(true);
  const input={requestId:'frequency-action-unknown',connector,item:'group_digest',value:'1h'};
  const unknown=await s.invoke('set_push_frequency',input);
  assert.ok(unknown.isError);assert.ok(JSON.stringify(unknown).includes('修改结果尚未确认'));
  assert.equal(s.views.alice.items[0].value,'1h');
  s.unknownWrite(false);
  const reconciled=await s.invoke('set_push_frequency',input);
  assert.ok(!reconciled.isError,JSON.stringify(reconciled));
  assert.equal(s.counts().writes,1);
 }finally{await s.close()}
});

test('a settings page cannot apply an old entry to a replacement connection',async()=>{
 const s=setup();try{
  await assert.rejects(s.caller().setPushFrequency({connector,connectionId:'old-connection',item:'group_digest',value:'1h'}),/连接已变化/);
  assert.equal(s.counts().writes,0);
 }finally{await s.close()}
});

test('main tool describes realtime as immediate push without a digest deadline',async()=>{
 const s=setup();try{
  s.views.alice.items.push({id:'personal',description:'私聊和 @ 我',default:'realtime',value:'5m',options:[{value:'realtime',label:'实时',interval_seconds:20},{value:'5m',label:'每5分钟汇总',interval_seconds:300}],next_push_at:Date.now()+300000});
  const output=await s.invoke('set_push_frequency',{requestId:'frequency-realtime',connector,item:'personal',value:'realtime'});
  assert.ok(!output.isError,JSON.stringify(output));
  const notice=(output.structuredContent as {notice:string}).notice;
  assert.match(notice,/收到即推送/);assert.doesNotMatch(notice,/预计下一次汇总时间/);
 }finally{await s.close()}
});

test('both frequency tools return deployment-local text for the exact SW deadline without changing the timestamp',async()=>{
 const originalTZ=process.env.TZ;
 try {
  for(const [zone,expected] of [['Asia/Shanghai','2026年11月6日 10:45（北京时间）'],['UTC','2026年11月6日 02:45（协调世界时）'],['America/New_York','2026年11月5日 21:45（北美东部标准时间）']]) {
   process.env.TZ=zone;
   const s=setup();try {
    s.views.alice.items[0].next_push_at=1793933123721;
    const list=(await s.invoke('list_push_endpoints',{})).structuredContent as any;
    const before=list.endpoints[0].push_settings.items[0];
    assert.equal(before.next_push_at_text,expected,`list uses deployment timezone ${zone}`);
    assert.equal(before.next_push_at,1793933123721);
    const result=await s.invoke('set_push_frequency',{requestId:'local-time-'+zone,connector,item:'group_digest',value:'1h'});
    assert.ok(!result.isError,JSON.stringify(result));
    const after=(result.structuredContent as any).push_settings.items[0];
    assert.equal(after.next_push_at_text,expected,`write uses the returned SW deadline in ${zone}`);
    assert.equal(after.next_push_at,1793933123721);
    assert.equal((s.views.alice.items[0] as any).next_push_at_text,undefined,'tool-only projection leaves SW/SDK data untouched');
    const retry=await s.invoke('set_push_frequency',{requestId:'local-time-'+zone,connector,item:'group_digest',value:'1h'});
    assert.deepEqual(retry.structuredContent,result.structuredContent);assert.equal(s.counts().writes,1);
   } finally {await s.close()}
  }
 } finally {if(originalTZ===undefined)delete process.env.TZ;else process.env.TZ=originalTZ;}
});

test('frequency tools do not invent a local time when SW has no deadline',async()=>{
 const s=setup();try {
  s.views.alice.items[0].next_push_at=null;
  const list=(await s.invoke('list_push_endpoints',{})).structuredContent as any;
  assert.equal(list.endpoints[0].push_settings.items[0].next_push_at_text,null);
  const result=await s.invoke('set_push_frequency',{requestId:'frequency-no-deadline',connector,item:'group_digest',value:'off'});
  assert.ok(!result.isError,JSON.stringify(result));
  assert.equal((result.structuredContent as any).push_settings.items[0].next_push_at_text,null);
  assert.equal((result.structuredContent as any).push_settings.items[0].next_push_at,null);
 } finally {await s.close()}
});

test('missing SW or binding is a normal unavailable capability and does not block a following main publication',async()=>{
 const s=setup();try{
  s.available(false);
  const input={requestId:'offline-frequency-action',connector,item:'group_digest',value:'1h'};
  const output=await s.invoke('set_push_frequency',input);
  assert.ok(!output.isError,'unconfigured SW is a capability result, not a tool failure');
  assert.equal((output.structuredContent as any).available,false);
  assert.match((output.structuredContent as any).reason,/推送频率/);
  assert.equal(s.counts().writes,0);
  assert.equal(s.store.get<{n:number}>("SELECT count(*) n FROM tool_receipts WHERE name='set_push_frequency'")!.n,0,'unavailability must not freeze an action receipt');
  const publication=await s.invoke('send_user_message',{requestId:'offline-publish-result',content:'当前未提供推送频率设置，其他事情可以继续。'});
  assert.ok(!publication.isError,JSON.stringify(publication));
  assert.ok(s.store.messages('alice').some(message=>message.content==='当前未提供推送频率设置，其他事情可以继续。'));
  s.available(true);
  assert.ok(!(await s.invoke('set_push_frequency',input)).isError,'same action can be retried after configuration is available');
  assert.equal(s.counts().writes,1);
  s.store.deleteManagedPushToken('alice','alice-connection');
  const absent=await s.invoke('set_push_frequency',{...input,requestId:'offline-unbound-action'});
  assert.ok(!absent.isError);
  assert.equal((absent.structuredContent as any).available,false);
 }finally{await s.close()}
});

 test('main and settings page toggle bot acknowledgement independently of frequency and availability',async()=>{
 const s=setup();try{
  const input={requestId:'ack-on-action',connector,ack_reaction:true};
  const out=await s.invoke('set_push_frequency',input);assert.ok(!out.isError,JSON.stringify(out));
  assert.equal((out.structuredContent as any).push_settings.ack_reaction,true);
  assert.match((out.structuredContent as any).notice,/机器人/);
  const description=conversationTools(s.engine,s.store.main('alice')).find(tool=>tool.name==='set_push_frequency')!.description ?? '';
  assert.match(description,/私聊机器人/);assert.match(description,/群里 @ 机器人/);
  assert.doesNotMatch(description,/当前授权尚不能回应/);
  assert.equal(s.views.alice.ack_reaction,true);assert.equal(s.views.bob.ack_reaction,false);
  assert.equal(s.views.alice.items[0].value,'30m');assert.equal(s.views.alice.ack_reaction_available,false);
  assert.deepEqual(await s.invoke('set_push_frequency',input),out);assert.equal(s.counts().writes,1);
  await s.caller().setPushFrequency({connector,connectionId:'alice-connection',ack_reaction:false});
  assert.equal((await s.caller().pushTokens()).tokens[0].push_settings?.ack_reaction,false);
  const mixed=await s.invoke('set_push_frequency',{requestId:'ack-mixed',connector,ack_reaction:true,item:'group_digest',value:'1h'});
  assert.ok(!mixed.isError,JSON.stringify(mixed));assert.equal(s.views.alice.items[0].value,'1h');assert.equal(s.views.alice.ack_reaction,true);
  s.fail(true);assert.ok((await s.invoke('set_push_frequency',{requestId:'ack-failed',connector,ack_reaction:false})).isError);assert.equal(s.views.alice.ack_reaction,true);
 }finally{await s.close()}
});

 test('retained managed binding degrades without SW even when live authorization fails',async()=>{
 const s=setup();try{
  s.available(false);s.failAuthorization(true);
  const input={requestId:'offline-retained-binding',connector,item:'group_digest',value:'1h'};
  const output=await s.invoke('set_push_frequency',input);
  assert.ok(!output.isError,'SW absence must be checked before live authorization');
  assert.equal((output.structuredContent as any).available,false);
  assert.equal(s.store.pushTokens('alice').length,1);
  assert.equal(s.counts().writes,0);
  s.available(true);
  const available=await s.invoke('set_push_frequency',input);
  assert.ok(available.isError,'available capability must still require verified authorization');
  assert.match(JSON.stringify(available),/连接状态尚未确认/);
  assert.equal(s.counts().writes,0);
 }finally{await s.close()}
});
