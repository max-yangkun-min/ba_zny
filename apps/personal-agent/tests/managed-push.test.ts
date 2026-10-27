import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import type { BladeClient,ConnectorAuthorization } from '@blade-hq/agent-client';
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
  authorization:async()=>{reads++;if(unavailable)throw new Error('BA unavailable');return views[owner]},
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
   return views[owner];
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
  await s.caller().authorizeDeviceConnector({action:'bind'});
  await s.caller().authorizeDeviceConnector({action:'bind'});
  await s.caller('bob').authorizeDeviceConnector({action:'bind'});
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
  await s.caller().authorizeDeviceConnector({action:'bind'});
  await s.caller('bob').authorizeDeviceConnector({action:'bind'});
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
  await s.caller().authorizeDeviceConnector({action:'bind'});
  const next=s.store.pushTokens('alice').find(token=>token.managed)!;
  assert.notEqual(next.token,original.token);
  assert.equal(next.connection_id,'sw-new');
 }finally{await s.close()}
});

test('connector pause keeps the address and confirmed removal only deletes its exact owner/connection',async()=>{
 const s=setup();try{
  const manual=s.store.createPushToken('alice','飞书机器人');
  await s.caller().authorizeDeviceConnector({action:'bind'});
  await s.caller('bob').authorizeDeviceConnector({action:'bind'});
  const managed=s.store.pushTokens('alice').find(token=>token.managed)!;
  await s.caller().authorizeDeviceConnector({action:'pause'});
  assert.equal((await s.caller().pushTokens()).tokens.find(t=>t.managed)?.managed_state,'paused');
  assert.ok(s.store.pushTokenOwner(managed.token));
  const calls=s.calls.length;
  await assert.rejects(s.caller().authorizeDeviceConnector({action:'bind'}),/先在连接器中恢复/);
  assert.equal(s.calls.length,calls);
  await s.caller().authorizeDeviceConnector({action:'resume'});
  await s.caller().authorizeDeviceConnector({action:'bind'});
  assert.equal(s.store.pushTokens('alice').find(t=>t.managed)?.token,managed.token);
  s.removeFailed(true);
  await assert.rejects(s.caller().authorizeDeviceConnector({action:'remove',expected_connection_id:'sw-current'}));
  assert.ok(s.store.pushTokenOwner(managed.token));
  s.removeFailed(false);
  await s.caller().authorizeDeviceConnector({action:'remove',expected_connection_id:'sw-current'});
  assert.equal(s.store.pushTokenOwner(managed.token),undefined);
  assert.deepEqual(s.store.pushTokens('alice').map(t=>t.id),[manual.id]);
  assert.equal(s.store.pushTokens('bob').length,1);
 }finally{await s.close()}
});

test('real managed ingress enforces subscription and reference scope; local BA disablement and manual pushes stay independent',async()=>{
 const s=setup();const app=Fastify();registerPush(app,s.engine);try{
  const manual=s.store.createPushToken('alice','own');
  await s.caller().authorizeDeviceConnector({action:'bind'});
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
  const failed=await s.caller().authorizeDeviceConnector({action:'bind'});
  assert.equal(failed.error?.code,'BIND_FAILED');
  const token=s.store.pushTokens('alice')[0];
  assert.equal((await s.caller().pushTokens()).tokens[0].managed_state,'not_bound');
  assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:{source:'sw',message_id:'x',platform:'feishu',connection_id:'sw-current',app_id:'app-alice',content:'x'}})).statusCode,503);
  const reopened=new Store(s.dir,{baUrl:TEST_BA_URL});
  try {assert.equal(reopened.managedPushToken('alice',token.id)?.bound,0);assert.equal(reopened.pushTokens('alice')[0].token,token.token)} finally {reopened.close()}
  s.bindFailed(false);
  await s.caller().authorizeDeviceConnector({action:'bind'});
  assert.equal(s.store.pushTokens('alice')[0].token,token.token);
  assert.equal((await s.caller().pushTokens()).tokens[0].managed_state,'enabled');
  s.bindFailed(true);
  await s.caller().authorizeDeviceConnector({action:'bind'});
  assert.equal((await s.caller().pushTokens()).tokens[0].managed_state,'enabled','failed retry must not clear a previously confirmed binding');
 }finally{await app.close();await s.close()}
});

 test('assistant list tool exposes provenance without distributing managed credentials',async()=>{
 const s=setup();try{
  const manual=s.store.createPushToken('alice','manual');
  await s.caller().authorizeDeviceConnector({action:'bind'});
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
  assert.equal(await currentManagedAuthorization(s.engine,'alice'),undefined);
  assert.equal(calls,1);
  assert.equal(signal?.aborted,true);
 }finally{await s.close()}
});
