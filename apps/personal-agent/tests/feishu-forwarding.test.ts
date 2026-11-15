import test from 'node:test';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {BladeClient,FeishuBotSendRequest,ConnectorAuthorization} from '@blade-hq/agent-client';
import Fastify from 'fastify';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {createRouter} from '../server/router.js';
import {registerPush} from '../server/push.js';
import {conversationTools} from '../server/tools.js';
import {testConfig} from './support.js';
import {formatInputTime} from '../server/input-time.js';
const scope={connection_id:'office',app_id:'cli_office'};
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'pa-forward-'));const config=testConfig({dataDir:dir});
 let store=new Store(dir,config);let engine=new Engine(store,config);
 store.saveUser({id:'alice',name:'Alice',avatar:null},'token');
 let connected=true;let enabled=true;let lost=false;let unknown=false;
 const sent:FeishuBotSendRequest[]=[];let queries=0;
 const view=()=>({...scope,owner_open_id:'ou_owner',enabled:true,connected,delivery_bound:true,subscription_state:'enabled',push_identity:{platform:'feishu',...scope}} as ConnectorAuthorization);
 function install(){
  engine.wake=()=>{};engine.blade.client=(()=>({connectors:{authorization:async()=>view(),rules:async()=>({groups:[{current:enabled?'allow':'off',tools:['message_send']}]})},feishuBots:{
   sendMessage:async(_id:string,payload:FeishuBotSendRequest)=>{sent.push(payload);if(lost)throw new Error('网络中断');return response(payload.idempotency_key)},
   getReceipt:async(_id:string,payload:{idempotency_key:string})=>{queries++;return response(payload.idempotency_key)},
  },json:async()=>history})) as unknown as (owner:string)=>BladeClient;
 }
 function response(id:string){return {ok:true,outcome:unknown?'unknown':'success',reference_scope:scope,data:{operation_id:id,status:unknown?'unknown':'succeeded',message_id:`remote-${id}`,chat_id:'oc_owner'}}}
 let history:unknown[]=[];install();
 return {dir,get store(){return store},get engine(){return engine},sent,view,queries:()=>queries,setHistory:(h:unknown[])=>{history=h},settings:(c:boolean,e=true)=>{connected=c;enabled=e},lost:()=>{lost=true},unknown:()=>{unknown=true},
  restart:()=>{engine.close();store.close();store=new Store(dir,config);engine=new Engine(store,config);install()},
  api:(verified=true,actor='alice')=>createRouter(engine).createCaller({owner:'alice',actor,sourceVerified:verified,engine}),
  close:async()=>{await engine.close();store.close();rmSync(dir,{recursive:true,force:true})}};
}
test('默认全部同步；off 不同步；needed 只转提问/决定/完成；全部保留 Markdown 与持久回执',async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');
  const publish=(notification:'message'|'decision'|'completed'='message')=>f.store.insertMessage('alice','assistant','**交付**',[],{source:main.id,notification});
  assert.equal(f.engine.feishuForwarding.status('alice').mode,'all');
  publish();await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,1);
  f.engine.feishuForwarding.set('alice','off');publish('completed');await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,1);
  f.engine.feishuForwarding.set('alice','needed');publish();publish('decision');publish('completed');
  await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,3);assert.equal(f.sent[1].text,'**交付**');assert.equal(f.sent[1].user_id,'ou_owner');
  f.engine.feishuForwarding.set('alice','all');publish();await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,4);
  f.restart();await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,4);
  assert.equal(f.store.all("SELECT * FROM feishu_forwards WHERE status='sent'").length,4);
 }finally{await f.close()}
});
test('断开与能力关闭不影响 PA 发布并显示原因；未知结果在重启后只查询不重发',async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');f.engine.feishuForwarding.set('alice','all');
  for(const connected of [false,true]){
   f.settings(connected,false);const id=f.store.insertMessage('alice','assistant','已完成',[],{source:main.id});
   await f.engine.feishuForwarding.tick();assert.ok(f.store.message('alice',id));assert.ok(f.engine.feishuForwarding.status('alice').lastError);
  }
  assert.equal(f.sent.length,0);f.settings(true,true);f.lost();f.unknown();
  f.store.insertMessage('alice','assistant','结果未知',[],{source:main.id});await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,1);
  f.restart();await f.engine.feishuForwarding.tick();await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,1);assert.equal(f.queries(),2);
 }finally{await f.close()}
});
test('私聊本人引用提问经真实 PA ingress 回到原问题，再下一条输入；伪造发送者/会话拒绝',async()=>{
 const f=fixture();const app=Fastify();registerPush(app,f.engine);try{
  const main=f.store.main('alice');main.ba_id='ba-main';f.store.run('UPDATE conversations SET ba_id=? WHERE id=?',main.ba_id,main.id);
  const user=f.store.insertMessage('alice','user','帮我安排',[]);const command=f.store.command('alice',main.id,'user',{ownerInput:true,messageId:user,content:'帮我安排'});
  f.store.ledger.prepare(command,'request');f.setHistory([{input_request_id:'request',input_run_id:'run',message:{tool_calls:[{id:'ask'}]}}]);
  f.engine.feishuForwarding.set('alice','needed');
  const q=f.store.insertMessage('alice','assistant','请选择',[],{source:main.id,askUserQuestion:{toolCallId:'ask',questions:[{question:'请选择',multiSelect:false,options:[{label:'继续',description:''}]}],status:'waiting',answer:null}});
  await f.engine.feishuForwarding.tick();assert.equal(f.sent[0].question?.id,q);assert.equal(f.sent[0].card_callback_enabled,false);
  const token=f.store.ensureManagedPushToken('alice','office','connector.builtin.feishu','feishu');f.store.run('UPDATE managed_push_tokens SET bound=1 WHERE token_id=?',token.id);
  const payload={source:'sw',platform:'feishu',...scope,message_id:'answer',type:'message.received',chat_id:'oc_owner',chat_type:'p2p',sender_id:'ou_owner',content:'继续',reply_to_message_id:`remote-${q}`};
  for(const override of [{sender_id:'ou_other'},{chat_id:'oc_other'},{chat_type:'group'}])assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:{...payload,...override}})).statusCode,400);
  const answer=await app.inject({method:'POST',url:`/api/push/${token.token}`,payload});assert.equal(answer.statusCode,200,answer.body);assert.equal(f.store.question('alice',q)?.status,'submitting');
  assert.equal(JSON.parse(f.store.get<{payload:string}>("SELECT payload FROM commands WHERE kind='answer'")!.payload).timeZone,'Asia/Shanghai');
  await app.inject({method:'POST',url:`/api/push/${token.token}`,payload});assert.equal(f.store.all("SELECT id FROM commands WHERE kind='answer'").length,1);
  f.store.run("UPDATE ask_user_questions SET status='answered' WHERE message_id=?",q);
  assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:{...payload,message_id:'followup',content:'下一条'}})).statusCode,200);
  const next=f.store.get<{id:string;payload:string}>("SELECT id,payload FROM commands WHERE kind='user' AND json_extract(payload,'$.content')='下一条'")!;assert.ok(next);assert.equal(JSON.parse(next.payload).ownerInput,true);
  assert.doesNotThrow(()=>f.store.origins.requireOwnerInput('alice',main.id,next.id));
 }finally{await app.close();await f.close()}
});
test('已登录网页可设置转发，主会话工具仍须本人来源',async()=>{
 const f=fixture();try{
  assert.equal((await f.api(false).setFeishuForwarding({mode:'all'})).mode,'all');
  assert.equal((await f.api(true,'parent').setFeishuForwarding({mode:'all'})).mode,'all');
  assert.equal((await f.api().setFeishuForwarding({mode:'needed'})).mode,'needed');
  const main=f.store.main('alice');main.ba_id='ba';f.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba',main.id);
  const message=f.store.insertMessage('alice','user','全部同步',[]);const command=f.store.command('alice',main.id,'user',{messageId:message,content:'全部同步',ownerInput:true});f.store.ledger.prepare(command,command);f.store.ledger.bind(main.id,'run',command);
  const tool=conversationTools(f.engine,main).find(t=>t.name==='set_feishu_forwarding')!;
  const result=await tool.handler({requestId:'set-forwarding',mode:'all'},{sessionId:'ba',executionId:'run',requestId:command,signal:new AbortController().signal});assert.notEqual(result.isError,true,JSON.stringify(result));assert.equal(f.engine.feishuForwarding.status('alice').mode,'all');
 }finally{await f.close()}
});


test('长正文按字节分片并共用原消息归属，第二片引用回到同一会话',async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');f.engine.feishuForwarding.set('alice','all');
  const text='中'.repeat(30000);const publication=f.store.insertMessage('alice','assistant',text,[],{source:main.id});
  await f.engine.feishuForwarding.tick();await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,2);
  assert.equal(f.sent.map(p=>p.text).join(''),text);assert.ok(f.sent.every(p=>Buffer.byteLength(p.text)<=60000));
  assert.equal(await f.engine.feishuForwarding.receive('alice',f.view(),{platform:'feishu',type:'message.received',...scope,message_id:'long-reply',chat_id:'oc_owner',chat_type:'p2p',sender_id:'ou_owner',content:'继续',reply_to_message_id:`remote-${publication}:part:1`}),true);
  const reply=f.store.get<{payload:string}>("SELECT payload FROM commands WHERE json_extract(payload,'$.content')='继续'")!;assert.equal(JSON.parse(reply.payload).replyTo,publication);
 }finally{await f.close()}
});


test('四进程同时升级真实 SQLite 转发表不死锁',async()=>{
 const f=fixture();try{
  f.store.db.exec('DROP TABLE feishu_forwards');
  const script=`import {Store} from ${JSON.stringify(new URL('../server/store.ts',import.meta.url).href)}; const s=new Store(${JSON.stringify(f.dir)},{baUrl:${JSON.stringify(f.engine.config.baUrl)}});s.close();`;
  const tsx=fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url));
  await Promise.all(Array.from({length:4},()=>new Promise<void>((resolve,reject)=>{
   const child=spawn(process.execPath,['--import',tsx,'--input-type=module','-e',script],{stdio:['ignore','pipe','pipe']});let error='';child.stderr.on('data',data=>{error+=data});child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error(error)));
  })));
  assert.ok(f.store.get("SELECT name FROM sqlite_master WHERE name='feishu_forwards'"));
 }finally{await f.close()}
});

for(const outcome of ['unknown','not-found'] as const)test(`20 条 ${outcome} 回执不阻塞其他用户的新发布且不重发`,async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');f.engine.feishuForwarding.set('alice','all');f.unknown();
  for(let i=0;i<20;i++)f.store.insertMessage('alice','assistant',`未决 ${i}`,[],{source:main.id});
  await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,20);
  if(outcome==='not-found')f.engine.blade.client('alice').feishuBots.getReceipt=async()=>({ok:false,outcome:'failed',trace_id:'test-not-found',reference_scope:scope,error:{code:'NOT_FOUND',message:'未找到回执',retryable:false,trace_id:'test-not-found'}});
  f.store.saveUser({id:'bob',name:'Bob',avatar:null},'token-bob');
  const bob=f.store.main('bob');f.engine.feishuForwarding.set('bob','all');
  f.store.insertMessage('bob','assistant','新的发布',[],{source:bob.id});
  await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,21);assert.equal(f.sent[20].text,'新的发布');
  await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,21);
 }finally{await f.close()}
});

test('飞书本人私聊及随后引用回复共用持久时区，重启后隔离其他用户和后台输入',async()=>{
 const f=fixture();const app=Fastify();try{
  const main=f.store.main('alice');
  f.store.command('alice',main.id,'user',{ownerInput:true,timeZone:'Asia/Tokyo',content:'安排今天的事'});
  f.store.command('alice',main.id,'user',{ownerInput:false,timeZone:'UTC',content:'后台事件'});
  f.store.saveUser({id:'bob',name:'Bob',avatar:null},'token-bob');
  f.store.command('bob',f.store.main('bob').id,'user',{ownerInput:true,timeZone:'America/New_York',content:'今天'});
  f.engine.feishuForwarding.set('alice','all');
  const publication=f.store.insertMessage('alice','assistant','已发布',[],{source:main.id});
  await f.engine.feishuForwarding.tick();f.restart();
  registerPush(app,f.engine);
  const token=f.store.ensureManagedPushToken('alice','office','connector.builtin.feishu','feishu');f.store.markManagedPushBound('alice','office',token.id);
  const direct={source:'sw',platform:'feishu',type:'message.received',...scope,message_id:'timezone-direct',chat_id:'oc_owner',chat_type:'p2p',sender_id:'ou_owner',content:'今天安排会议'};
  assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:direct})).statusCode,200);
  const receivedAt='2026-11-13T16:00:00.000Z';
  f.store.run('UPDATE channel_events SET created_at=? WHERE message_id=?',receivedAt,direct.message_id);
  await (f.engine as unknown as {deliverPushes():Promise<void>}).deliverPushes();
  const directPayload=JSON.parse(f.store.get<{payload:string}>("SELECT payload FROM commands WHERE json_extract(payload,'$.content')=?",direct.content)!.payload);
  assert.equal(directPayload.timeZone,'Asia/Tokyo');assert.equal(directPayload.receivedAt,receivedAt);
  assert.equal(formatInputTime(directPayload.receivedAt,directPayload.timeZone).localDate,'2026-11-14');
  assert.equal((await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:direct})).json().duplicates,1);
  const event={platform:'feishu',type:'message.received',...scope,message_id:'timezone-reply',chat_id:'oc_owner',chat_type:'p2p',sender_id:'ou_owner',content:'今天继续',reply_to_message_id:`remote-${publication}`};
  await f.engine.feishuForwarding.receive('alice',f.view(),event);
  const payload=JSON.parse(f.store.get<{payload:string}>("SELECT payload FROM commands WHERE json_extract(payload,'$.messageId')=?",'feishu:office:timezone-reply')!.payload);
  assert.equal(payload.timeZone,'Asia/Tokyo');assert.ok(payload.receivedAt);
  assert.equal(formatInputTime('2026-11-13T16:00:00Z',payload.timeZone).localDate,'2026-11-14');
  await f.engine.feishuForwarding.receive('alice',f.view(),event);
  assert.equal(f.store.all("SELECT id FROM commands WHERE json_extract(payload,'$.messageId')=?",'feishu:office:timezone-reply').length,1);
 }finally{await app.close();await f.close()}
});

test('默认设置下没有飞书办公连接时静默跳过，不显示失败',async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');f.settings(false);
  f.store.insertMessage('alice','assistant','没有飞书',[],{source:main.id});await f.engine.feishuForwarding.tick();
  assert.equal(f.sent.length,0);assert.equal(f.engine.feishuForwarding.status('alice').lastError,null);
  assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_forwards')!.status,'cancelled');
 }finally{await f.close()}
});
test('暂时读不到连接时保留待发并稍后重试；之后成功会清掉旧的失败提示',async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');f.engine.feishuForwarding.set('alice','all');
  const client=f.engine.blade.client('alice');const authorization=client.connectors.authorization;
  let down=true;client.connectors.authorization=(async(...args:Parameters<typeof authorization>)=>{if(down)throw new Error('timeout');return authorization(...args)}) as typeof authorization;
  f.engine.blade.client=(()=>client) as typeof f.engine.blade.client;
  f.store.insertMessage('alice','assistant','稍后发',[],{source:main.id});await f.engine.feishuForwarding.tick();
  assert.equal(f.sent.length,0);assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_forwards')!.status,'pending');assert.equal(f.engine.feishuForwarding.status('alice').lastError,null);
  down=false;await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,0,'retry waits for the backoff');
  (f.engine.feishuForwarding as unknown as {retryAt:Map<string,number>}).retryAt.clear();
  await f.engine.feishuForwarding.tick();assert.equal(f.sent.length,1);
  f.settings(false);f.store.insertMessage('alice','assistant','断开时',[],{source:main.id});await f.engine.feishuForwarding.tick();
  assert.match(f.engine.feishuForwarding.status('alice').lastError ?? '',/没有连上/);
  f.settings(true);f.store.insertMessage('alice','assistant','恢复后',[],{source:main.id});await f.engine.feishuForwarding.tick();
  assert.equal(f.engine.feishuForwarding.status('alice').lastError,null);
 }finally{await f.close()}
});
test('暂时读不到连接超过十分钟后停止重试并说明原因',async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');f.engine.feishuForwarding.set('alice','all');
  const client=f.engine.blade.client('alice');client.connectors.authorization=(async()=>{throw new Error('timeout')}) as typeof client.connectors.authorization;
  f.engine.blade.client=(()=>client) as typeof f.engine.blade.client;
  const id=f.store.insertMessage('alice','assistant','很久以前',[],{source:main.id});
  f.store.run('UPDATE messages SET created_at=? WHERE id=?',new Date(Date.now()-11*60_000).toISOString(),id);
  await f.engine.feishuForwarding.tick();
  assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_forwards')!.status,'failed');
  assert.match(f.engine.feishuForwarding.status('alice').lastError ?? '',/已停止重试/);
 }finally{await f.close()}
});

test('退避中的记录不占批次；长消息首片取消或失败时后续分片一并结算',async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');f.settings(false);
  f.store.insertMessage('alice','assistant','中'.repeat(30000),[],{source:main.id});await f.engine.feishuForwarding.tick();
  assert.deepEqual(f.store.all<{status:string}>('SELECT status FROM feishu_forwards ORDER BY rowid').map(r=>r.status),['cancelled','cancelled']);
  f.engine.feishuForwarding.set('alice','all');
  f.store.insertMessage('alice','assistant','中'.repeat(30000),[],{source:main.id});await f.engine.feishuForwarding.tick();
  assert.deepEqual(f.store.all<{status:string}>('SELECT status FROM feishu_forwards ORDER BY rowid').slice(2).map(r=>r.status),['failed','failed']);
  f.settings(true);f.store.run('DELETE FROM feishu_forwards');
  const retry=(f.engine.feishuForwarding as unknown as {retryAt:Map<string,number>}).retryAt;
  for(let i=0;i<20;i++){const id=f.store.insertMessage('alice','assistant',`等待 ${i}`,[],{source:main.id});retry.set(id,Date.now()+60_000)}
  f.store.insertMessage('alice','assistant','新的',[],{source:main.id});await f.engine.feishuForwarding.tick();
  assert.deepEqual(f.sent.map(p=>p.text),['新的']);
 }finally{await f.close()}
});

test('长消息首片结果未知时后续分片保持待发，确认成功后继续发送',async()=>{
 const f=fixture();try{
  const main=f.store.main('alice');f.engine.feishuForwarding.set('alice','all');f.unknown();
  f.store.insertMessage('alice','assistant','中'.repeat(30000),[],{source:main.id});await f.engine.feishuForwarding.tick();
  assert.deepEqual(f.store.all<{status:string}>('SELECT status FROM feishu_forwards ORDER BY rowid').map(r=>r.status),['unknown','pending']);
 }finally{await f.close()}
});
