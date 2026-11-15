import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import type { BladeClient,ConnectorAuthorization } from '@blade-hq/agent-client';
import { NaiveDelegation } from '../server/delegation.js';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import { conversationTools } from '../server/tools.js';
import { currentManagedAuthorization } from '../server/managed-push.js';
import { registerPush } from '../server/push.js';
import { testConfig,TEST_BA_URL,toolSource } from './support.js';

function setup() {
 const dir=mkdtempSync(join(tmpdir(),'pa-managed-push-'));
 const store=new Store(dir,{baUrl:TEST_BA_URL});
 for(const owner of ['alice','bob']) store.saveUser({id:owner,name:owner,avatar:null},'test-only');
 const engine=new Engine(store,testConfig({dataDir:dir,publicUrl:'https://pa.example'}));
 engine.wake=()=>{};
 const views:Record<string,ConnectorAuthorization>={};
 for(const owner of ['alice','bob']) views[owner]={phase:'ready',connection_id:'sw-current',app_id:`app-${owner}`,enabled:true,connected:true,user_authorized:false,delivery_bound:true,subscription_state:'enabled'};
 let unavailable=false,removeFailed=false,bindFailed=false,reads=0;
 const calls:{owner:string;action:string;url?:string}[]=[];
 engine.blade.client=owner=>({connectors:{
  authorization:async()=>{reads++;if(unavailable)throw new Error('BA unavailable');return {...views[owner],push_identity:views[owner].connection_id ? {platform:"feishu",connection_id:views[owner].connection_id!,app_id:views[owner].app_id} : undefined}},
  authorize:async(_name:string,action:string,url?:string,options?:{expected_connection_id?:string})=>{
   calls.push({owner,action,url});
   if(action==='bind' && bindFailed) return {...views[owner],error:{code:'BIND_FAILED',message:'retry',retryable:true,trace_id:'test'}};
   if(action==='remove'){
    if(removeFailed)throw new Error('remove incomplete');
    if(options?.expected_connection_id!==views[owner].connection_id)throw new Error('changed binding');
    views[owner]={phase:'disconnected',enabled:false,connected:false,user_authorized:false,delivery_bound:false};
   }
   if(action==='pause')views[owner]={...views[owner],subscription_state:'paused'};
   if(action==='resume')views[owner]={...views[owner],subscription_state:'enabled'};
   return {...views[owner],push_identity:views[owner].connection_id ? {platform:"feishu",connection_id:views[owner].connection_id!,app_id:views[owner].app_id} : undefined};
  },
 }}) as unknown as BladeClient;
 return {dir,store,engine,views,calls,caller:(owner='alice')=>createRouter(engine).createCaller({owner,engine}),
  bindFailed:(value:boolean)=>{bindFailed=value},unavailable:(value:boolean)=>{unavailable=value},removeFailed:(value:boolean)=>{removeFailed=value},reads:()=>reads,
  close:async()=>{await engine.close();store.close();rmSync(dir,{recursive:true,force:true})}};
}

test('managed identity never adopts a same-label manual token and cannot be independently changed',async()=>{
 const s=setup();try{
  const manual=s.store.createPushToken('alice','飞书机器人');
  assert.equal(s.store.get<{n:number}>('SELECT count(*) n FROM managed_push_tokens')?.n,0);
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  await s.caller('bob').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const managed=s.store.pushTokens('alice').find(token=>token.managed)!;
  const bob=s.store.pushTokens('bob')[0];
  assert.notEqual(managed.id,manual.id);
  assert.equal(managed.connection_id,'sw-current');
  assert.equal(s.calls[0].url,s.calls[1].url);
  assert.notEqual(s.calls[0].url,s.calls[2].url);
  assert.equal(s.store.rotatePushToken('alice',managed.id),undefined);
  assert.equal(s.store.enablePushToken('alice',managed.id,true),false);
  assert.equal(s.store.deletePushToken('alice',managed.id),false);
  await assert.rejects(s.caller().rotatePushToken({tokenId:managed.id}),{code:'FORBIDDEN'});
  await assert.rejects(s.caller().setPushTokenEnabled({tokenId:managed.id,enabled:false}),{code:'FORBIDDEN'});
  await assert.rejects(s.caller().deletePushToken({tokenId:managed.id}),{code:'FORBIDDEN'});
  await assert.rejects(s.caller('bob').deletePushToken({tokenId:managed.id}),{code:'NOT_FOUND'});
  assert.throws(()=>s.store.run('INSERT INTO managed_push_tokens(owner,connection_id,token_id) VALUES(?,?,?)','alice','foreign',bob.id));
  assert.ok(s.store.rotatePushToken('alice',manual.id));
  assert.equal(s.store.enablePushToken('alice',manual.id,false),true);
  assert.equal(s.store.deletePushToken('alice',manual.id),true);
  assert.ok(s.store.pushTokenOwner(managed.token));
 }finally{await s.close()}
});

test('list derives external pause/resume from one current read and only authoritative absence cleans owned tokens',async()=>{
 const s=setup();try{
  const manual=s.store.createPushToken('alice','飞书机器人');
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  await s.caller('bob').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const original=s.store.pushTokens('alice').find(token=>token.managed)!;
  const reads=s.reads();
  let list=await s.caller().pushTokens();
  assert.equal(s.reads(),reads+1);
  assert.equal(list.tokens.find(t=>t.managed)?.managed_state,'enabled');
  assert.equal(list.tokens.find(t=>t.managed)?.url,'');
  assert.ok(list.tokens.find(t=>t.id===manual.id)?.url.endsWith(manual.token));
  s.views.alice={...s.views.alice,subscription_state:'paused'};
  list=await s.caller().pushTokens();
  assert.equal(list.tokens.find(t=>t.managed)?.managed_state,'paused');
  s.views.alice={...s.views.alice,enabled:false,subscription_state:'enabled'};
  assert.equal((await s.caller().pushTokens()).tokens.find(t=>t.managed)?.managed_state,'enabled');
  s.unavailable(true);
  list=await s.caller().pushTokens();
  assert.equal(list.tokens.length,2);
  assert.equal(list.tokens.find(t=>t.managed)?.managed_state,'unverified');
  assert.ok(s.store.pushTokenOwner(original.token));
  s.unavailable(false);
  s.views.alice={phase:'disconnected',enabled:false,user_authorized:false,delivery_bound:false,error:{code:'CONNECTION_NOT_FOUND',message:'gone',retryable:false,trace_id:'test'}};
  list=await s.caller().pushTokens();
  assert.deepEqual(list.tokens.map(t=>t.id),[manual.id]);
  assert.equal(s.store.pushTokenOwner(original.token),undefined);
  assert.equal(s.store.pushTokens('bob').length,1);
  s.views.alice={phase:'ready',connection_id:'sw-new',app_id:'new-app',enabled:false,user_authorized:false,delivery_bound:false};
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const next=s.store.pushTokens('alice').find(token=>token.managed)!;
  assert.notEqual(next.token,original.token);
  assert.equal(next.connection_id,'sw-new');
 }finally{await s.close()}
});

test('connector pause keeps the address and confirmed removal only deletes its exact owner/connection',async()=>{
 const s=setup();try{
  const manual=s.store.createPushToken('alice','飞书机器人');
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  await s.caller('bob').authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const managed=s.store.pushTokens('alice').find(token=>token.managed)!;
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'pause'});
  assert.equal((await s.caller().pushTokens()).tokens.find(t=>t.managed)?.managed_state,'paused');
  assert.ok(s.store.pushTokenOwner(managed.token));
  const calls=s.calls.length;
  await assert.rejects(s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'}),/先在连接器中恢复/);
  assert.equal(s.calls.length,calls);
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'resume'});
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  assert.equal(s.store.pushTokens('alice').find(t=>t.managed)?.token,managed.token);
  s.removeFailed(true);
  await assert.rejects(s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'remove',expected_connection_id:'sw-current'}));
  assert.ok(s.store.pushTokenOwner(managed.token));
  s.removeFailed(false);
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'remove',expected_connection_id:'sw-current'});
  assert.equal(s.store.pushTokenOwner(managed.token),undefined);
  assert.deepEqual(s.store.pushTokens('alice').map(t=>t.id),[manual.id]);
  assert.equal(s.store.pushTokens('bob').length,1);
 }finally{await s.close()}
});

test('real managed ingress enforces subscription and reference scope; local BA disablement and manual pushes stay independent',async()=>{
 const s=setup();const app=Fastify();registerPush(app,s.engine);try{
  const manual=s.store.createPushToken('alice','own');
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const managed=s.store.pushTokens('alice').find(t=>t.managed)!;
  const payload={source:'sw',message_id:'first',platform:'feishu',connection_id:'sw-current',app_id:'app-alice',content:'hello'};
  s.views.alice={...s.views.alice,subscription_state:'paused'};
  assert.equal((await app.inject({method:'POST',url:`/api/push/${managed.token}`,payload})).statusCode,503);
  const reads=s.reads();
  assert.equal((await app.inject({method:'POST',url:`/api/push/${manual.token}`,payload:{source:'user',message_id:'manual',content:'manual'}})).statusCode,200);
  assert.equal(s.reads(),reads,'ordinary push must not read BA');
  s.views.alice={...s.views.alice,enabled:false,subscription_state:'enabled'};
  assert.equal((await app.inject({method:'POST',url:`/api/push/${managed.token}`,payload:{...payload,app_id:'wrong-app'}})).statusCode,400);
  assert.equal((await app.inject({method:'POST',url:`/api/push/${managed.token}`,payload})).statusCode,200);
  s.unavailable(true);
  assert.equal((await app.inject({method:'POST',url:`/api/push/${managed.token}`,payload:{...payload,message_id:'retry'}})).statusCode,503);
  assert.equal(s.store.channelEvents('alice').length,2);
  s.unavailable(false);
  assert.equal((await app.inject({method:'POST',url:`/api/push/${managed.token}`,payload:{...payload,message_id:'retry'}})).statusCode,200);
  assert.equal(s.store.channelEvents('alice').length,3);
 }finally{await app.close();await s.close()}
});


test('failed first binding stays not_bound, persists safely, and retries the same address',async()=>{
 const s=setup();const app=Fastify();registerPush(app,s.engine);try{
  s.bindFailed(true);
  const failed=await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  assert.equal(failed.error?.code,'BIND_FAILED');
  const token=s.store.pushTokens('alice')[0];
  assert.equal((await s.caller().pushTokens()).tokens[0].managed_state,'not_bound');
  assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:{source:'sw',message_id:'x',platform:'feishu',connection_id:'sw-current',app_id:'app-alice',content:'x'}})).statusCode,503);
  const reopened=new Store(s.dir,{baUrl:TEST_BA_URL});
  try {assert.equal(reopened.managedPushToken('alice',token.id)?.bound,0);assert.equal(reopened.pushTokens('alice')[0].token,token.token)} finally {reopened.close()}
  s.bindFailed(false);
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  assert.equal(s.store.pushTokens('alice')[0].token,token.token);
  assert.equal((await s.caller().pushTokens()).tokens[0].managed_state,'enabled');
  s.bindFailed(true);
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  assert.equal((await s.caller().pushTokens()).tokens[0].managed_state,'enabled','failed retry must not clear a previously confirmed binding');
 }finally{await app.close();await s.close()}
});

 test('assistant list tool exposes provenance without distributing managed credentials',async()=>{
 const s=setup();try{
  const manual=s.store.createPushToken('alice','manual');
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const managed=s.store.pushTokens('alice').find(t=>t.managed)!;
  const main=s.store.main('alice');
  s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','main-ba',main.id);
  const tool=conversationTools(s.engine,s.store.conversation(main.id)!).find(t=>t.name==='list_push_endpoints')!;
  const output=await tool.handler({} as never, {sessionId:'main-ba',...toolSource(s.store,main.id),signal:new AbortController().signal} as never);
  const serialized=JSON.stringify(output);
  assert.ok(serialized.includes(manual.token));
  assert.ok(serialized.includes('connector.builtin.feishu'));
  assert.ok(!serialized.includes(managed.token));
 }finally{await s.close()}
});


test('managed status check is bounded and does not retry a stalled BA request',async()=>{
 const s=setup();try{
  let calls=0;let signal:AbortSignal|undefined;
  s.engine.blade.client=()=>({connectors:{authorization:async(_name:string,options:{signal:AbortSignal})=>{calls++;signal=options.signal;return new Promise(()=>{})}}}) as unknown as BladeClient;
  assert.equal(await currentManagedAuthorization(s.engine,'alice','connector.builtin.feishu'),undefined);
  assert.equal(calls,1);
  assert.equal(signal?.aborted,true);
 }finally{await s.close()}
});

const managedNames = ['connector.builtin.feishu','connector.builtin.qq-mail','connector.builtin.netease-mail'];
function multiSetup() {
 const s=setup(); const reads:string[]=[];
 const views:Record<string,ConnectorAuthorization>={};
 for(const owner of ['alice','bob']) for(const [i,name] of managedNames.entries()) {
  const connection_id=`${owner}-${i}`;
  const identity={platform:i===0?'feishu' as const:'email' as const,connection_id,...(i===0?{app_id:`app-${owner}`}:{})};
  views[`${owner}:${name}`]={phase:i===0?'ready':'connected',connected:true,enabled:true,user_authorized:false,delivery_bound:true,subscription_state:'enabled',connection_id,...(i===0?{app_id:`app-${owner}`} : {}),push_identity:identity};
 }
 s.engine.blade.client=owner=>({connectors:{
  authorization:async(name:string)=>{reads.push(`${owner}:${name}`);return views[`${owner}:${name}`]},
  authorize:async(name:string,action:string)=>{
   const key=`${owner}:${name}`;
   if(action==='pause'||action==='resume') views[key]={...views[key],subscription_state:action==='pause'?'paused':'enabled'};
   return views[key];
  },
 }}) as unknown as BladeClient;
 return {...s,multiViews:views,multiReads:reads};
}

test('同一用户飞书和双品牌邮箱并存，逐连接核验身份且邮件摘要重复不唤醒',async()=>{
 const s=multiSetup();const app=Fastify();registerPush(app,s.engine);
 let wakes=0;s.engine.wake=()=>{wakes++};
 try {
  for(const name of managedNames) await s.caller().authorizeDeviceConnector({name,action:'bind'});
  await s.caller('bob').authorizeDeviceConnector({name:managedNames[1],action:'bind'});
  const tokens=s.store.pushTokens('alice');assert.equal(tokens.length,3);assert.equal(new Set(tokens.map(t=>t.token)).size,3);
  const before=s.multiReads.length;const list=await s.caller().pushTokens();assert.equal(s.multiReads.length-before,3);
  assert.deepEqual(new Set(list.tokens.map(t=>t.connector_name)),new Set(managedNames));
  for(const token of tokens) {
   const identity=s.multiViews[`alice:${token.connector_name}`].push_identity!;
   const raw={items:[{mail_id:'signed-mail-ref',reference_scope:{connection_id:identity.connection_id}}]};
   const payload={source:`sw:${identity.connection_id}`,message_id:'same-message-id',...identity,type:'message.mail_digest',content:'邮件摘要',raw};
   const url=`/api/push/${token.token}`;
   assert.equal((await app.inject({method:'POST',url,payload:{...payload,connection_id:'other'}})).statusCode,400);
   assert.equal((await app.inject({method:'POST',url,payload:{...payload,app_id:'forged-app'}})).statusCode,400);
   if(identity.platform==='email') assert.equal('app_id' in payload,false);
   assert.equal((await app.inject({method:'POST',url,payload})).statusCode,200);
   const duplicate=await app.inject({method:'POST',url,payload});assert.deepEqual(duplicate.json(),{stored:0,duplicates:1,skipped:0});
   const bob=s.store.pushTokens('bob')[0];
   assert.equal((await app.inject({method:'POST',url:`/api/push/${bob.token}`,payload})).statusCode,400);
  }
  assert.equal(wakes,3);assert.equal(s.store.pendingPushes('alice').length,3);
  const {pushEventData,planPushes}=await import('../server/push-delivery.js');
  const pending=s.store.pendingPushes('alice');
  const email=pending.find(t=>t.event.platform==='email')!;
  const projected=pushEventData(email.source,email.event);
  assert.deepEqual(projected.referenceScope,{connection_id:email.event.connectionId});assert.equal(projected.referenceScopeStatus,'known');
  assert.deepEqual(projected.mailReferences,[{mailId:'signed-mail-ref',referenceScope:{connection_id:email.event.connectionId}}]);
  const turn=planPushes('alice',s.store.main('alice').id,pending,Date.now()+10000);
  assert.equal(turn.flatMap(t=>(t.contextAttachments[0].data as {events:unknown[]}).events).length,3);
  const history=s.store.channelEvents('alice');
  const reopened=new Store(s.dir,{baUrl:TEST_BA_URL});
  try{assert.deepEqual(reopened.channelEvents('alice'),history);assert.deepEqual(reopened.pendingPushes('alice'),pending)}finally{reopened.close()}
 }finally{await app.close();await s.close()}
});

test('邮箱暂停保留 token，状态不可读返回503，权威替换返回410并只清理对应绑定',async()=>{
 const s=multiSetup();const app=Fastify();registerPush(app,s.engine);try{
  for(const name of managedNames) await s.caller().authorizeDeviceConnector({name,action:'bind'});
  const name=managedNames[1],key=`alice:${name}`;
  const token=s.store.pushTokens('alice').find(t=>t.connector_name===name)!;
  const payload={source:'mail',message_id:'first',...s.multiViews[key].push_identity!,content:'新邮件'};
  const post=()=>app.inject({method:'POST',url:`/api/push/${token.token}`,payload});
  await s.caller().authorizeDeviceConnector({name,action:'pause'});
  await assert.rejects(s.caller().authorizeDeviceConnector({name,action:'bind'}),/先在连接器中恢复/);
  assert.equal((await post()).statusCode,503);assert.ok(s.store.pushTokenOwner(token.token));
  const saved=s.multiViews[key];s.multiViews[key]=undefined as unknown as ConnectorAuthorization;
  assert.equal((await post()).statusCode,503);assert.ok(s.store.pushTokenOwner(token.token));
  assert.equal((await s.caller().pushTokens()).tokens.length,3);
  s.multiViews[key]=saved;await s.caller().authorizeDeviceConnector({name,action:'resume'});
  await s.caller().authorizeDeviceConnector({name,action:'bind'});
  assert.equal(s.store.pushTokens('alice').find(t=>t.connector_name===name)?.token,token.token);
  s.multiViews[key]={...saved,connection_id:'replacement'};
  assert.equal((await post()).statusCode,410);assert.equal(s.store.pushTokenOwner(token.token),undefined);
  assert.equal(s.store.pushTokens('alice').length,2);
 }finally{await app.close();await s.close()}
});

test('旧飞书绑定迁移只补元数据并保留原 token 与停用意图',async()=>{
 const s=setup();try{
  await s.caller().authorizeDeviceConnector({name:managedNames[0],action:'bind'});
  const token=s.store.pushTokens('alice')[0];
  s.store.run('UPDATE push_tokens SET enabled=0 WHERE id=?',token.id);
  s.store.run('ALTER TABLE managed_push_tokens DROP COLUMN connector_name');
  s.store.run('ALTER TABLE managed_push_tokens DROP COLUMN platform');
  const old=s.store.get('SELECT * FROM push_tokens WHERE id=?',token.id);
  const reopened=new Store(s.dir,{baUrl:TEST_BA_URL});
  try{
   assert.deepEqual(reopened.get('SELECT * FROM push_tokens WHERE id=?',token.id),old);
   assert.deepEqual({...reopened.managedPushToken('alice',token.id)},{connection_id:'sw-current',bound:1,connector_name:managedNames[0],platform:'feishu'});
   reopened.ensureManagedPushToken('alice','sw-current',managedNames[0],'feishu');
   assert.equal(reopened.pushTokens('alice')[0].enabled,false);assert.equal(reopened.pushTokens('alice')[0].token,token.token);
  }finally{reopened.close()}
 }finally{await s.close()}
});

test('邮件摘要的变更流通知、查询历史和重启后的投影一致',async()=>{
 const s=multiSetup();const app=Fastify();registerPush(app,s.engine);try{
  const name=managedNames[1];await s.caller().authorizeDeviceConnector({name,action:'bind'});
  const token=s.store.pushTokens('alice')[0];
  const cursor=s.store.get<{n:number}>('SELECT max(sequence) n FROM events WHERE owner=?','alice')?.n??0;
  const stream=await s.caller().changes({lastEventId:String(cursor)});
  const iterator=stream[Symbol.asyncIterator]();
  const update=iterator.next();
  try{
   const identity=s.multiViews[`alice:${name}`].push_identity!;
   assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:{source:'sw-mail',message_id:'digest-stream',...identity,type:'message.mail_digest',content:'群发摘要',raw:{items:[{mail_id:'mail-ref',reference_scope:{connection_id:identity.connection_id}}]}}})).statusCode,200);
   const change=await update;assert.equal(change.done,false);assert.ok(JSON.stringify(change.value).includes('channel'));
   const live=await s.caller().channelEvents();
   assert.equal(live[0].content,'群发摘要');assert.equal(s.store.pendingPushes('alice')[0].event.type,'message.mail_digest');
   const reopened=new Store(s.dir,{baUrl:TEST_BA_URL});
   try{assert.deepEqual(reopened.channelEvents('alice'),live)}finally{reopened.close()}
  }finally{await iterator.return?.()}
 }finally{await app.close();await s.close()}
});


test('only managed ingress can attest a source place; arbitrary raw cannot forge it',async()=>{
 const s=setup();const app=Fastify();registerPush(app,s.engine);try{
  const manual=s.store.createPushToken('alice','manual');
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const managed=s.store.pushTokens('alice').find(t=>t.managed)!;
  const payload={source:'sw',platform:'feishu',connection_id:'sw-current',app_id:'app-alice',chat_id:'group-B',content:'send here',raw:{_pa_verified_place:true}};
  for(const [token,id,trusted] of [[manual.token,'manual-source',false],[managed.token,'managed-source',true]] as const){
   assert.equal((await app.inject({method:'POST',url:`/api/push/${token}`,payload:{...payload,message_id:id}})).statusCode,200);
   const event=s.store.get<{id:number}>('SELECT id FROM channel_events WHERE message_id=?',id)!;
   const main=s.store.main('alice');const command=s.store.command('alice',main.id,'instruction',{content:'event'});
   s.store.run('INSERT INTO event_decisions(owner,event_id,subscription_id,revision,recipient_id,matched,reason,implementation,duration_ms,command_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)','alice',event.id,'test',1,main.id,1,'','test',0,command,new Date().toISOString());
   const origin=s.store.origins.snapshots('alice',command)[0];
   assert.equal(origin.kind,'external');
   assert.equal(origin.places?.length??0,trusted?1:0,'self-reported webhook references must not grant original-place permission');
   if(trusted)assert.equal(origin.places![0].conversation,'group-B');
  }
 }finally{await app.close();await s.close()}
});


test('verified HTTP push routes into main then delegates its exact current place and names', async () => {
 const s=setup(); const app=Fastify(); registerPush(app,s.engine);
 try {
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const token=s.store.pushTokens('alice').find(t=>t.managed)!;
  const main=s.store.main('alice');
  const old=s.store.command('alice',main.id,'instruction',{content:'previous unrelated event'});
  s.store.run("UPDATE commands SET status='sent' WHERE id=?",old);
  const response=await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:{source:'sw',platform:'feishu',connection_id:'sw-current',app_id:'app-alice',chat_id:'group-current',chat_type:'group',chat_name:'验收测试群',sender_id:'person',sender_name:'测试同事',message_id:'current-push',content:'请在这个群回复收到',origin:'live'}});
  assert.equal(response.statusCode,200);
  s.store.run("UPDATE channel_events SET created_at=? WHERE status='pending'",new Date(Date.now()-2001).toISOString());
  await (s.engine as unknown as {deliverPushes():Promise<void>}).deliverPushes();
  const command=s.store.get<{id:string}>("SELECT c.id FROM commands c JOIN event_decisions d ON d.command_id=c.id JOIN channel_events e ON e.id=d.event_id WHERE e.message_id='current-push'")!;
  assert.ok(command);
  s.store.ledger.prepare(command.id,'main-request');
  const source=s.store.ledger.bind(main.id,'main-execution','main-request');
  const task=s.store.ledger.source.run(source,()=>new NaiveDelegation(s.store,()=>{}).delegate('alice',{title:'原处回复',instruction:'回复收到'}));
  const child=s.store.get<{id:string}>("SELECT c.id FROM commands c JOIN conversations v ON v.id=c.conversation_id WHERE v.task_id=?",task.id)!;
  assert.deepEqual(s.store.origins.triggers('alice',child.id),[command.id]);
  let registered:import('@blade-hq/agent-client').ActionOrigin[]=[];
  await s.store.origins.bind({actionOrigins:{bind:async(_s:string,_r:string,_ids:string[],snapshots:import('@blade-hq/agent-client').ActionOrigin[])=>{registered=snapshots}}} as unknown as BladeClient,s.store.get('SELECT * FROM commands WHERE id=?',child.id)!,'worker-session','worker-request');
  const current=registered.find(o=>o.id===command.id)!;
  assert.deepEqual(current.places,[{connector:'feishu',connection:'sw-current',app:'app-alice',conversation:'group-current',message:'current-push',sender:'person',conversation_type:'group',conversation_name:'验收测试群',sender_name:'测试同事'}]);
  assert.ok(!registered.some(o=>o.id===old), 'unrelated old work must not join this task chain');
 }finally{await app.close();await s.close()}
});

for(const scenario of [
 {name:'owner-private',sender:'ou_owner',chat:'p2p',owner:'ou_owner',type:'message.received',allowed:true},
 {name:'other-private',sender:'ou_other',chat:'p2p',owner:'ou_owner',type:'message.received',allowed:false},
 {name:'owner-group',sender:'ou_owner',chat:'group',owner:'ou_owner',type:'message.received',allowed:false},
 {name:'unknown-office-owner',sender:'ou_owner',chat:'p2p',owner:undefined,type:'message.received',allowed:false},
 {name:'personal-message',sender:'ou_owner',chat:'p2p',owner:'ou_owner',type:'message.personal',allowed:false},
 {name:'digest',sender:'ou_owner',chat:'p2p',owner:'ou_owner',type:'message.personal_digest',allowed:false},
]) test(`D9 office bot input ${scenario.name} has durable owner authority only for verified private sender`,async()=>{
 const s=setup();const app=Fastify();registerPush(app,s.engine);
 try{
  s.views.alice.owner_open_id=scenario.owner;
  await s.caller().authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
  const token=s.store.pushTokens('alice').find(t=>t.managed)!;
  const payload={source:'superwork',platform:'feishu',connection_id:'sw-current',app_id:'app-alice',message_id:'owner-message',chat_id:'chat',chat_type:scenario.chat,sender_id:scenario.sender,type:scenario.type,content:'把刘洋加入优先名单',raw:{_pa_owner_input:true,_pa_verified_place:true}};
  assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload})).statusCode,200);
  s.store.run("UPDATE channel_events SET created_at=?",new Date(Date.now()-2001).toISOString());
  await (s.engine as unknown as {deliverPushes():Promise<void>}).deliverPushes();
  const main=s.store.main('alice');s.store.run("UPDATE conversations SET ba_id='main-ba' WHERE id=?",main.id);main.ba_id='main-ba';
  const command=s.store.get<{id:string;kind:string;payload:string}>('SELECT * FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1',main.id)!;
  assert.ok(command);
  s.store.ledger.prepare(command.id,command.id);s.store.ledger.bind(main.id,'settings-run',command.id);
  const add=conversationTools(s.engine,main).find(t=>t.name==='add_rule')!;
  const result=await add.handler({requestId:'D9-owner-rule',text:'优先处理刘洋的消息'},{sessionId:'main-ba',executionId:'settings-run',requestId:command.id,signal:new AbortController().signal});
  assert.equal(result.isError===true,!scenario.allowed,JSON.stringify(result));
  assert.equal(s.store.rules('alice').length,scenario.allowed?1:0);
  if(scenario.allowed){assert.equal(command.kind,'user');assert.equal(s.store.origins.snapshots('alice',command.id)[0].kind,'owner');}
  assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload})).json().duplicates,1);
 }finally{await app.close();await s.close()}
});
