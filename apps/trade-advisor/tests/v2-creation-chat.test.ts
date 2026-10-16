import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createApp} from '../server/index.js';
test('Creation conversations persist real discussions, isolate owners and create immutable iteration drafts without quota',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'trade-creation-chat-')),{app,store,v2}=await createApp(directory);v2.engine.closed=true;
 try{
  await store.bootstrap({username:'admin',password:'test-password-123',secret:readFileSync(store.secretFile,'utf8')});const login=await store.login('admin','test-password-123');const other=await store.createUser(login.record,{username:'other',password:'test-password-123'}),otherLogin=await store.login('other','test-password-123');
  for(const u of [login.record,other])v2.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(u.id,'https://example.invalid',v2.store.encrypt('test-only'),u.id,v2.store.epoch(u.id));
  v2.engine.client=(()=>({models:{list:async()=>({models:[{id:'box22/test'}],default:'box22/test'})}})) as any;
  const req=(method:any,url:string,payload?:any,token=login.token)=>app.inject({method,url,headers:{authorization:'Bearer '+token},payload});const chat=(await req('POST','/api/creation-chats',{})).json();const url='/api/creation-chats/'+chat.id;
  assert.equal((await req('GET',url,undefined,otherLogin.token)).statusCode,404);assert.equal((await req('POST',url+'/messages',{content:'hello',request_id:'foreign-chat-test'},otherLogin.token)).statusCode,404);
  const before=v2.store.quota(login.record.id),draftsBefore=(v2.store.db.prepare('SELECT COUNT(*) n FROM v2_drafts').get() as any).n;
  const body={content:'Help define a strategy',request_id:'creation-chat-first'};const first=await req('POST',url+'/messages',body);assert.equal(first.statusCode,202);const j=first.json();assert.equal((await req('POST',url+'/messages',body)).json().id,j.id);assert.equal((await req('POST',url+'/messages',{...body,content:'different'})).statusCode,409);assert.equal((await req('POST',url+'/messages',{content:'new',request_id:'creation-chat-concurrent'})).statusCode,409);
  assert.match(v2.engine.context(j).creation_chat_policy||'',/不默认擅自决定/);assert.equal(v2.engine.context(j).conversation_history?.length,0);
  v2.engine.submit(j,{result:{reply:'Which trend do you want?',questions:[{question:'Which trend?',options:['Pullback','Momentum']}]}});
  assert.equal((v2.store.db.prepare('SELECT COUNT(*) n FROM v2_drafts').get() as any).n,draftsBefore);let view=(await req('GET',url)).json();assert.equal(view.turns[0].reply,'Which trend do you want?');assert.equal(view.active_job_id,null);
  const second=(await req('POST',url+'/messages',{content:'Momentum at 14:30',request_id:'creation-chat-second'})).json();assert.equal(second.input.history[0].assistant,'Which trend do you want?');
  const pack=v2.store.version(login.record.id,'builtin-trend-v1').package;v2.engine.submit(second,{result:{reply:'Created the requested draft',package:{...pack,name:'Conversation draft'},change_summary:['Confirmed time']}});view=(await req('GET',url)).json();const saved=v2.store.draft(login.record.id,view.draft_id);assert.equal(saved.package.name,'Conversation draft');assert.equal(saved.validation_id,null);
  const third=(await req('POST',url+'/messages',{content:'Change time to 14:00',draft_id:saved.id,request_id:'creation-chat-third'})).json();assert.equal(third.input.package.time,pack.time);v2.engine.submit(third,{result:{reply:'Changed time',package:{...pack,name:'Conversation draft',time:'14:00'},change_summary:['Time changed']}});const next=(await req('GET',url)).json();assert.notEqual(next.draft_id,saved.id);assert.equal(v2.store.draft(login.record.id,saved.id).package.time,pack.time);
  const foreignDraft=v2.store.saveDraft(other.id,pack);assert.equal((await req('POST',url+'/messages',{content:'x',draft_id:foreignDraft.id,request_id:'foreign-draft-chat'})).statusCode,404);
  const canceled=(await req('POST',url+'/messages',{content:'Another idea',request_id:'creation-chat-cancel'})).json();await v2.engine.cancel(login.record.id,canceled.id);assert.throws(()=>v2.engine.submit(canceled,{result:{reply:'late',package:pack}}),/失效/);assert.deepEqual(v2.store.quota(login.record.id),before);
  const count=(v2.store.db.prepare('SELECT COUNT(*) n FROM v2_drafts').get() as any).n;assert.throws(()=>v2.store.tx(()=>{v2.store.saveDraft(login.record.id,pack);v2.store.tx(()=>{throw new Error('rollback fixture');});}),/rollback fixture/);assert.equal((v2.store.db.prepare('SELECT COUNT(*) n FROM v2_drafts').get() as any).n,count);
  // Stop can arrive while the public SDK is still creating the remote session.
  const race=v2.engine.chats.send(login.record.id,chat.id,{content:'session race',request_id:'creation-chat-session-race'},'box22/test');let release!:(value:any)=>void,stops=0;
  v2.engine.client=(()=>({options:{token:"test-only"},sessions:{create:()=>new Promise(resolve=>{release=resolve;})},hub:{disposeAll(){}},socket:()=>({disconnect(){}})})) as any;
  const executing=v2.engine.execute(race);await Promise.resolve();assert(release);await v2.engine.cancel(login.record.id,race.id);release({sessionId:'fixture-session',stop:async()=>{stops++;}});await executing;
  assert.equal(stops,1);assert.equal(v2.store.requireJob(login.record.id,race.id).status,'canceled');assert.equal(v2.engine.active.size,0);
 }finally{await app.close();assert(directory.startsWith(join(tmpdir(),'trade-creation-chat-')));rmSync(directory,{recursive:true,force:true});}
});
