import {seedAdmin,seedUser,login as fixtureLogin} from './identity.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';
import {ControlledBA} from './helpers/research-ba.js';
async function until(check:()=>boolean){for(let i=0;i<150;i++){if(check())return;await new Promise(r=>setTimeout(r,30));}assert.fail('Question condition not reached');}
async function setup(){
  const directory=await mkdtemp(join(tmpdir(),'research-questions-')),remote=new ControlledBA();let current=await createApp(directory,{startWorkers:false,clientFactory:()=>remote.client(),marketProviders:[]});
  seedAdmin(current.store);const login=await fixtureLogin(current.store,'admin');await seedUser(current.store,'other','user');const other=await fixtureLogin(current.store,'other'),owner=login.record.id;
  current.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(owner,'https://controlled.invalid',current.v2.store.encrypt('controlled-token'),'controlled-user',current.v2.store.epoch(owner));
  const conversation=await current.conversations.open(owner,{intent:'请先确认我的趋势口径',requestId:'question-conversation'}),run=await current.conversations.send(owner,conversation.id,{message:'请先问我口径，再继续创作',requestId:'question-first-turn'});
  current.runtime.pump();await until(()=>remote.uniqueExecutions===1);const session=current.research.get(owner,run.id).sessionId!;
  const toolId='native-question-fixture';remote.question(session,toolId,[{question:'趋势口径如何确定？',multiSelect:false,options:[{label:'均线排列',description:'MA20大于MA60'},{label:'新高',description:'突破60日新高'}]}]);await until(()=>current.runtime.questions.list(owner,run.id).length===1);
  const body={toolCallId:toolId,selections:{0:[0]},custom:{0:'请保留数据不足说明'},requestId:'question-answer-fixture'};
  const request=async(method:any,suffix:string,payload?:any,token=login.token)=>{const r=await current.app.inject({method,url:'/api/workspace/research/'+run.id+'/'+suffix,payload,headers:{authorization:'Bearer '+token}});return {status:r.statusCode,body:r.json()};};
  return {get app(){return current;},owner,other,remote,conversation,run,session,toolId,body,request,reopen:async()=>{await current.app.close();current=await createApp(directory,{startWorkers:false,clientFactory:()=>remote.client(),marketProviders:[]});},close:async()=>{await current.app.close();await rm(directory,{recursive:true,force:true});}};
}

test('native BA questions are visible through the same conversation, privately answered once and preserved in history',async()=>{
  const f=await setup();try{
    assert.equal(f.app.conversations.get(f.owner,f.conversation.id).turns[0].questions[0].toolCallId,f.toolId);
    assert.equal((await f.request('GET','questions',undefined,f.other.token)).status,404);assert.equal((await f.request('POST','answers',f.body,f.other.token)).status,404);
    assert.equal((await f.request('POST','answers',{...f.body,selections:{0:[9]}})).status,422);assert.equal((await f.request('POST','answers',{...f.body,selections:{0:[]},custom:{}})).status,422);assert.equal(f.remote.answers.length,0);
    const first=await f.request('POST','answers',f.body);assert.equal(first.status,202);await until(()=>f.app.runtime.questions.list(f.owner,f.run.id)[0].state==='answered');assert.equal((await f.request('POST','answers',f.body)).body.state,'answered');assert.equal(f.remote.answers.length,1);assert.match(f.remote.answers[0].content,/均线排列/);assert.match(f.remote.answers[0].content,/请保留数据不足说明/);assert.equal(f.remote.answers[0].options.askUserAnswer.answer,f.remote.answers[0].content);
    assert.equal(f.app.research.messages(f.owner,f.run.id).filter(m=>m.kind==='user').length,1);assert.match(f.app.research.messages(f.owner,f.run.id)[0].text,/均线排列/);
    await f.remote.call(f.session,'submit_research',{summary:'已按用户口径保存讨论',outcome:'discussion',artifacts:[],datasetIds:[],requestId:'question-turn-submit'});f.remote.end(f.session);await until(()=>f.app.research.get(f.owner,f.run.id).status==='completed');
    assert.equal((await f.request('POST','answers',f.body)).body.state,'answered');assert.equal(f.remote.answers.length,1);
    const next=await f.app.conversations.send(f.owner,f.conversation.id,{message:'继续完善方法',requestId:'question-next-turn'});assert.ok((next.input.history as any[]).some(h=>h.role==='user'&&h.text.includes('均线排列')));f.app.runtime.cancel(f.owner,next.id);assert.equal(f.app.v2.store.quota(f.owner).pending,0);
  }finally{await f.close();}
});

test('pending questions survive application reopen and continue the original BA execution',async()=>{
  const f=await setup();try{
    const source=f.app.runtime.journal.get(f.run.id).providerId;await f.reopen();assert.equal((await f.request('GET','questions')).body[0].state,'pending');assert.equal((await f.request('POST','answers',f.body)).status,409);
    f.app.runtime.pump();await until(()=>f.remote.providers.has(source));const accepted=await f.request('POST','answers',f.body);assert.equal(accepted.status,202);await until(()=>f.app.runtime.questions.list(f.owner,f.run.id)[0].state==='answered');assert.equal(f.remote.creates,1);assert.equal(f.app.research.get(f.owner,f.run.id).sessionId,f.session);f.app.runtime.cancel(f.owner,f.run.id);
  }finally{await f.close();}
});

test('unknown answer receipts never resend automatically or trust optimistic SDK state',async()=>{
  const f=await setup();try{
    f.remote.unknownAnswer=true;assert.equal((await f.request('POST','answers',f.body)).body.state,'unknown');assert.equal(f.remote.answers.length,1);
    const state=f.remote.sessions.get(f.session);state.askAnswers={[f.toolId]:{selections:f.body.selections,custom:f.body.custom}};f.app.runtime.questions.capture(f.owner,f.run.id,state.turns,()=>{});assert.equal((await f.request('GET','questions')).body[0].state,'unknown');
    assert.equal((await f.request('POST','answers',f.body)).body.state,'unknown');assert.equal((await f.request('POST','answers',{...f.body,selections:{0:[1]}})).status,409);assert.equal(f.remote.answers.length,2);assert.ok(f.remote.answers.every(a=>a.options.requestId===f.body.requestId));
    f.remote.confirmAnswer(f.session,{tool_call_id:f.toolId,selections:f.body.selections,custom:f.body.custom},f.body.requestId);await until(()=>f.app.runtime.questions.list(f.owner,f.run.id)[0].state==='answered');assert.equal(f.app.research.messages(f.owner,f.run.id).filter(m=>m.kind==='user').length,1);f.app.runtime.cancel(f.owner,f.run.id);
    assert.equal((await f.request('POST','answers',{...f.body,requestId:'late-question-request'})).status,409);
  }finally{await f.close();}
});

test('a canceled clarification starts a fresh BA session for the next creation turn',async()=>{
  const f=await setup();try{
    f.app.runtime.cancel(f.owner,f.run.id);const next=await f.app.conversations.send(f.owner,f.conversation.id,{message:'趋势口径如何确定？：均线排列；请保留数据不足说明',requestId:'after-canceled-question'});f.app.runtime.pump();await until(()=>f.remote.creates===2);assert.notEqual(f.app.research.get(f.owner,next.id).sessionId,f.session);assert.equal(next.input.message,'趋势口径如何确定？：均线排列；请保留数据不足说明');assert.equal(next.strategyVersionId,f.app.conversations.get(f.owner,f.conversation.id).draftId);assert.equal(f.app.research.get(f.owner,f.run.id).status,'canceled');assert.equal(f.app.runtime.questions.list(f.owner,next.id).length,0);f.app.runtime.cancel(f.owner,next.id);
  }finally{await f.close();}
});


test('accepted answer survives restart under the same request and waits for exact durable consumption',async()=>{
 const f=await setup();try{
  f.remote.deferAnswerConsumption=true;
  assert.equal((await f.request('POST','answers',f.body)).body.state,'sending');
  assert.equal(f.app.research.messages(f.owner,f.run.id).filter(m=>m.kind==='user').length,0);
  const source=f.app.runtime.journal.get(f.run.id).providerId;
  await f.reopen();assert.equal(f.app.runtime.questions.list(f.owner,f.run.id)[0].state,'unknown');
  f.app.runtime.pump();await until(()=>f.remote.providers.has(source));
  assert.equal((await f.request('POST','answers',f.body)).body.state,'sending');
  assert.ok(f.remote.answers.every(a=>a.options.requestId===f.body.requestId));
  f.remote.confirmAnswer(f.session,{tool_call_id:f.toolId,...f.body},'unrelated-request');
  await new Promise(r=>setImmediate(r));assert.equal(f.app.runtime.questions.list(f.owner,f.run.id)[0].state,'sending');
  f.remote.confirmAnswer(f.session,{tool_call_id:f.toolId,...f.body},f.body.requestId);
  await until(()=>f.app.runtime.questions.list(f.owner,f.run.id)[0].state==='answered');
  assert.equal(f.app.research.messages(f.owner,f.run.id).filter(m=>m.kind==='user').length,1);
  f.app.runtime.cancel(f.owner,f.run.id);
 }finally{await f.close();}
});

test('authoritative answer rejection is distinct from an unknown receipt',async()=>{
 const f=await setup();try{f.remote.rejectAnswer=true;assert.equal((await f.request('POST','answers',f.body)).status,409);assert.equal(f.app.runtime.questions.list(f.owner,f.run.id)[0].state,'pending');assert.equal((await f.request('POST','answers',f.body)).status,409);f.remote.rejectAnswer=false;const corrected={...f.body,requestId:'corrected-answer-request',selections:{0:[1]}};assert.equal((await f.request('POST','answers',corrected)).status,202);await until(()=>f.app.runtime.questions.list(f.owner,f.run.id)[0].state==='answered');assert.equal(f.remote.answers.at(-1)!.options.requestId,corrected.requestId);f.app.runtime.cancel(f.owner,f.run.id);}finally{await f.close();}
});
