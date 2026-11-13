/** Opt-in cross-language integration fixture, driven by the Go HTTP/gate test. */
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Store } from '../../server/store.js';
import { Engine } from '../../server/engine.js';
import { registerPush } from '../../server/push.js';
import { createRouter } from '../../server/router.js';
import { NaiveDelegation } from '../../server/delegation.js';
import { testConfig } from '../support.js';

const input=JSON.parse(readFileSync(process.argv[2],'utf8')) as {url:string;token:string;owner:string;merged_unknown?:boolean};
const dir=mkdtempSync(join(tmpdir(),'pa-go-origin-'));
const store=new Store(dir,{baUrl:input.url});
store.saveUser({id:input.owner,name:'Test owner',avatar:null},input.token);
const engine=new Engine(store,testConfig({dataDir:dir,baUrl:input.url,publicUrl:'http://pa.test'}));
engine.wake=()=>{};
const app=Fastify(); registerPush(app,engine);
try {
 await createRouter(engine).createCaller({owner:input.owner,engine}).authorizeDeviceConnector({name:'connector.builtin.feishu',action:'bind'});
 const token=store.pushTokens(input.owner).find(t=>t.managed)!;
 const main=store.main(input.owner);
 let current='';
 for(const chat of ['old-chat','current-chat']) {
  const r=await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:{source:'superwork',platform:'feishu',connection_id:'conn',app_id:'app',chat_id:chat,chat_type:'group',chat_name:'验收测试群',sender_id:'person',sender_name:'测试同事',message_id:chat+'-message',content:'请在原群回复收到',origin:'live'}});
  assert.equal(r.statusCode,200);
  if(chat==='current-chat') {
   const digest=await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:{source:'superwork',platform:'feishu',connection_id:'conn',app_id:'app',chat_id:'digest-chat',chat_type:'group',sender_id:'superwork_digest',message_id:'digest-message',type:'message.group_digest',content:'unrelated digest text',origin:'live'}});
   assert.equal(digest.statusCode,200);
  }
  store.run("UPDATE channel_events SET created_at=? WHERE status='pending'",new Date(Date.now()-2001).toISOString());
  await (engine as unknown as {deliverPushes():Promise<void>}).deliverPushes();
  current=store.get<{id:string}>('SELECT d.command_id id FROM event_decisions d JOIN channel_events e ON e.id=d.event_id WHERE e.message_id=?',chat+'-message')!.id;
  if(chat==='current-chat' && input.merged_unknown) {
   const unknown=store.command(input.owner,main.id,'instruction',{content:'unverified scheduled material'});
   const roots=[...store.origins.snapshots(input.owner,current),...store.origins.snapshots(input.owner,unknown)];
   current=store.origins.inheritSnapshots(input.owner,roots,()=>store.command(input.owner,main.id,'instruction',{content:'BA co-consumed derived input'}));
  }
  const request='main-'+chat;
  store.ledger.prepare(current,request);
  await engine.blade.bindInputOrigins(store.get('SELECT * FROM commands WHERE id=?',current)!,{sessionId:'main-session',requestId:request} as never);
  if(chat==='old-chat')store.run("UPDATE commands SET status='sent' WHERE id=?",current);
 }
 const source=store.ledger.bind(main.id,'main-execution','main-current-chat');
 const task=store.ledger.source.run(source,()=>new NaiveDelegation(store,()=>{}).delegate(input.owner,{title:'回复测试群',instruction:'在原群回复收到'}));
 const child=store.get<{id:string}>('SELECT c.id FROM commands c JOIN conversations v ON v.id=c.conversation_id WHERE v.task_id=?',task.id)!;
 await engine.blade.bindInputOrigins(store.get('SELECT * FROM commands WHERE id=?',child.id)!,{sessionId:'worker-session',requestId:'worker-request'} as never);
 console.log(JSON.stringify({main_command:current,worker_command:child.id,task:task.id}));
} finally {await app.close();await engine.close();store.close();rmSync(dir,{recursive:true,force:true});}
