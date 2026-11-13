import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActionApproval } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { testConfig } from './support.js';

test('approval projection and decisions use exact owner login and durable frozen identity', async () => {
 const dir=mkdtempSync(join(tmpdir(),'pa-approvals-'));const store=new Store(dir,testConfig({dataDir:dir}));
 store.saveUser({id:'owner',name:'Owner',avatar:null},'ba-purpose-v1.backend.fixture');
 const engine=new Engine(store,testConfig({dataDir:dir}));engine.wake=()=>{};
 try {
  const main=store.main('owner');store.run('UPDATE conversations SET ba_id=? WHERE id=?','s',main.id);
  const a={id:'approval-1',owner:'owner',revision:1,digest:'digest',state:'pending',created_at:Date.now(),expires_at:Date.now()+86400000,call:{session:'s',request:'r',execution:'e',adapter:'connector',preview:{title:'发送邮件',account:'owner@example.test',to:['recipient@example.test'],body:'original frozen content'},arguments:{},origin:{ids:[],external:true,materials:[]}}} as unknown as ActionApproval;
  const decisions:unknown[]=[];
  engine.blade.client=()=>({approvals:{list:async()=>[a],decide:async(...args:unknown[])=>{decisions.push(args);return {...a,state:'approved',revision:2}}}}) as never;
  await engine.approvals.sync('owner');
  const messages=store.messages('owner');assert.equal(messages.length,1);assert.equal(messages[0].actionApproval?.id,a.id);
  await engine.approvals.sync('owner');assert.equal(store.messages('owner').length,1);
  await assert.rejects(engine.approvals.decide('owner','parent',true,{messageId:messages[0].id,approvalId:a.id,revision:1,digest:a.digest,requestId:crypto.randomUUID(),approve:true}),/本人/);
  assert.equal(decisions.length,0);
  const reopened=new Store(dir,testConfig({dataDir:dir}));
  assert.equal(reopened.messages('owner')[0].actionApproval?.digest,a.digest);reopened.close();
  const unrelated=store.insertMessage('owner','assistant','另一个问题',[]);
  assert.equal(await engine.approvals.text('owner','owner',true,{conversationId:main.id,requestId:crypto.randomUUID(),content:'可以',attachments:[],replyTo:unrelated}),null,'an explicit reply must not approve an unrelated action');
  assert.equal(decisions.length,0);
  const requestId=crypto.randomUUID();
  await engine.approvals.decide('owner','owner',true,{messageId:messages[0].id,approvalId:a.id,revision:1,digest:a.digest,requestId,approve:true});
  assert.equal(decisions.length,1);
  assert.equal(store.messages('owner').find(m=>m.actionApproval)?.actionApproval?.state,'approved');
 } finally {engine.close();store.close();rmSync(dir,{recursive:true,force:true})}
});

test('approval routes preserve conflict versus owner authority and refresh the exact persisted card', async () => {
 const { createRouter }=await import('../server/router.js');
 const { BladeApiError }=await import('@blade-hq/agent-client');
 const dir=mkdtempSync(join(tmpdir(),'pa-approval-conflict-'));const store=new Store(dir,testConfig({dataDir:dir}));
 store.saveUser({id:'owner',name:'Owner',avatar:null},'ba-purpose-v1.backend.fixture');
 const engine=new Engine(store,testConfig({dataDir:dir}));engine.wake=()=>{};
 try {
  const main=store.main('owner');store.run('UPDATE conversations SET ba_id=? WHERE id=?','s',main.id);
  const pending={id:'approval-1',owner:'owner',revision:1,digest:'digest',state:'pending',created_at:Date.now(),expires_at:Date.now()+86400000,call:{session:'s',request:'r',execution:'e',adapter:'connector',preview:{title:'发送邮件'},arguments:{},origin:{ids:[],external:true,materials:[]}}} as unknown as ActionApproval;
  const saved={...pending,state:'succeeded',revision:4} as ActionApproval;
  await engine.approvals.project(pending);
  let gets=0;
  engine.blade.client=()=>({approvals:{get:async(id:string)=>{assert.equal(id,pending.id);gets++;return saved},decide:async()=>{throw new BladeApiError(new Response(null,{status:409}),'确认内容或状态已变化，请刷新卡片')}}}) as never;
  const caller=createRouter(engine).createCaller({owner:'owner',actor:'owner',sourceVerified:true,engine});
  const input={messageId:store.messages('owner')[0].id,approvalId:pending.id,revision:1,digest:pending.digest,requestId:crypto.randomUUID(),approve:true};
  await assert.rejects(caller.decideAction(input),(e:unknown)=>(e as {code?:string}).code==='CONFLICT');
  const other=createRouter(engine).createCaller({owner:'owner',actor:'parent',sourceVerified:true,engine});
  await assert.rejects(other.decideAction({...input,requestId:crypto.randomUUID()}),(e:unknown)=>(e as {code?:string}).code==='FORBIDDEN');
  assert.equal((await caller.actionApproval({approvalId:pending.id})).state,'succeeded');
  assert.equal(gets,1);
 } finally {engine.close();store.close();rmSync(dir,{recursive:true,force:true})}
});

test('文字确认只处理当前对话的卡，普通回答不跨助理授权，确认及重试保留原会话', async()=>{
 const {createRouter}=await import('../server/router.js');
 const dir=mkdtempSync(join(tmpdir(),'pa-approval-scope-')),config=testConfig({dataDir:dir}),store=new Store(dir,config),engine=new Engine(store,config);engine.wake=()=>{};
 try{
  store.saveUser({id:'owner',name:'Owner',avatar:null},'ba-purpose-v1.backend.fixture');
  const caller=createRouter(engine).createCaller({owner:'owner',actor:'owner',sourceVerified:true,engine});
  const main=store.main('owner'),assistant=await caller.createAssistant({name:'财务助理'}),other=await caller.createAssistant({name:'法务助理'});
  for(const [id,session] of [[main.id,'main-session'],[assistant.id,'assistant-session']])store.run('UPDATE conversations SET ba_id=? WHERE id=?',session,id);
  const approval=(id:string,session:string)=>({id,owner:'owner',revision:1,digest:'frozen',state:'pending',created_at:Date.now(),expires_at:Date.now()+86400000,call:{session,request:'r',execution:'e',adapter:'connector',preview:{title:'发送飞书消息'},arguments:{},origin:{ids:[],external:true,materials:[]}}} as unknown as ActionApproval);
  const mainApproval=approval('main-approval','main-session'),ownApproval=approval('assistant-approval','assistant-session');let rows=[mainApproval];const decisions:string[]=[];
  engine.blade.client=()=>({approvals:{list:async()=>rows,decide:async(id:string)=>{decisions.push(id);const a=[mainApproval,ownApproval].find(a=>a.id===id)!;rows=rows.filter(a=>a.id!==id);return {...a,state:'approved',revision:2}}}}) as never;
  await engine.approvals.project(mainApproval);
  const ordinary={requestId:crypto.randomUUID(),content:'可以',conversationId:assistant.id};
  await caller.send(ordinary);assert.equal(decisions.length,0);
  assert.ok(store.get("SELECT id FROM commands WHERE conversation_id=? AND kind='user' AND json_extract(payload,'$.messageId')=?",assistant.id,ordinary.requestId),'普通回答进入所选助理的持久发件箱');
  await caller.send(ordinary);assert.equal(decisions.length,0);
  const mainCard=store.messages('owner').find(m=>m.actionApproval?.id===mainApproval.id)!;
  await assert.rejects(caller.send({requestId:crypto.randomUUID(),content:'可以',conversationId:assistant.id,replyTo:mainCard.id}),/当前对话/);
  assert.equal(decisions.length,0);
  rows=[mainApproval,ownApproval,approval('second-assistant-approval','assistant-session')];await engine.approvals.project(ownApproval);
  const ambiguous={requestId:crypto.randomUUID(),content:'可以',conversationId:assistant.id};
  await caller.send(ambiguous);assert.equal(decisions.length,0,'同对话多卡时仍按普通输入处理');
  rows=[mainApproval,ownApproval];
  const reply={requestId:crypto.randomUUID(),content:'可以',conversationId:assistant.id};
  await caller.send(reply);assert.deepEqual(decisions,[ownApproval.id]);
  assert.ok(store.messages('owner',undefined,100,assistant.id).some(m=>m.id===reply.requestId));
  assert.ok(!store.messages('owner').some(m=>m.id===reply.requestId));
  await caller.send(reply);assert.deepEqual(decisions,[ownApproval.id,ownApproval.id],'同一确认重试沿原审批身份提交');
  await assert.rejects(caller.send({...reply,conversationId:other.id}),/改投/);
  const mainReply={requestId:crypto.randomUUID(),content:'可以'};await caller.send(mainReply);
  assert.equal(decisions.at(-1),mainApproval.id);
 }finally{engine.close();store.close();rmSync(dir,{recursive:true,force:true})}
});

test('worker 审批卡及文字确认回到实际委派主会话',async()=>{
 const {createRouter}=await import('../server/router.js');const dir=mkdtempSync(join(tmpdir(),'pa-worker-approval-scope-')),config=testConfig({dataDir:dir}),store=new Store(dir,config),engine=new Engine(store,config);engine.wake=()=>{};
 try{
  store.saveUser({id:'owner',name:'Owner',avatar:null},'ba-purpose-v1.backend.fixture');
  const task=engine.delegation.delegate('owner',{title:'外发',instruction:'发送报表'}),worker=store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  store.run("UPDATE conversations SET ba_id='worker-session' WHERE id=?",worker.id);
  const a={id:'worker-approval',owner:'owner',revision:1,digest:'frozen',state:'pending',created_at:Date.now(),expires_at:Date.now()+86400000,call:{session:'worker-session',request:'r',execution:'e',adapter:'connector',preview:{title:'发送邮件'},arguments:{},origin:{ids:[],external:true,materials:[]}}} as unknown as ActionApproval;
  let called=0;engine.blade.client=()=>({approvals:{list:async()=>[a],decide:async()=>{called++;return {...a,state:'approved',revision:2}}}}) as never;
  await engine.approvals.project(a);
  const message=store.messages('owner').find(m=>m.actionApproval?.id===a.id)!;assert.ok(message);
  const caller=createRouter(engine).createCaller({owner:'owner',actor:'owner',sourceVerified:true,engine});
  await caller.send({requestId:crypto.randomUUID(),content:'可以',replyTo:message.id});assert.equal(called,1);
 }finally{engine.close();store.close();rmSync(dir,{recursive:true,force:true})}
});
