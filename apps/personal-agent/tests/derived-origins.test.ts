import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type ConversationRow } from '../server/store.js';
import { testConfig } from './support.js';

function setup() {
 const dir=mkdtempSync(join(tmpdir(),'pa-derived-roots-'));const config=testConfig({dataDir:dir});
 const store=new Store(dir,config);store.saveUser({id:'owner',name:'Owner',avatar:null},'ba-purpose-v1.backend.fixture');
 const engine=new Engine(store,config);engine.wake=()=>{};
 const task=engine.delegation.delegate('owner',{title:'外部任务',instruction:'核对业务资料'});
 const worker=store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?',task.id)!;
 store.run("UPDATE conversations SET ba_id='session' WHERE id=?",worker.id);worker.ba_id='session';
 const external=store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',worker.id)!.id;
 const message=store.insertMessage('owner','user','采用 PDF 格式',[],{source:worker.id});
 const owner=store.command('owner',worker.id,'user',{content:'采用 PDF 格式',messageId:message,ownerInput:true});
 for(const id of [external,owner]){store.ledger.prepare(id,id);store.ledger.bind(worker.id,'shared-run',id)}
 const roots=[...store.origins.snapshots('owner',external),...store.origins.snapshots('owner',owner)];
 const reads:string[]=[];let unavailable=false;
 engine.blade.client=()=>({actionOrigins:{execution:async(session:string,execution:string)=>{assert.equal(session,'session');reads.push(execution);if(unavailable)throw new Error('offline');return roots}},json:async()=>[{kind:'message',input_request_id:owner,input_run_id:'shared-run',message:{tool_calls:[{id:'question-tool'}]}}]}) as never;
 return{store,engine,worker,owner,external,roots,reads,unavailable:()=>{unavailable=true},close(){engine.close();store.close();rmSync(dir,{recursive:true,force:true})}};
}
function results(s:ReturnType<typeof setup>){return s.store.all<{id:string}>("SELECT id FROM commands WHERE kind='result'")}
function assertRoots(s:ReturnType<typeof setup>,id:string){assert.deepEqual(new Set(s.store.origins.triggers('owner',id)),new Set(s.roots.map(o=>o.id)))}

for(const unavailable of [false,true])test(`问题回答继承提问执行全部根，来源${unavailable?'不可证明时保留 external':'不随本人补充洗白'}`,async()=>{
 const s=setup();try{
  if(unavailable)s.unavailable();
  const question=s.store.insertMessage('owner','assistant','使用哪个格式？',[],{source:s.worker.id,askUserQuestion:{questions:[{question:'使用哪个格式？',multiSelect:false,options:[{label:'PDF',description:''}]}],toolCallId:'question-tool',status:'waiting',answer:null}});
  await s.engine.questions.queueAnswer('owner',question,{selections:{0:[0]},custom:{}});
  const answer=s.store.get<{id:string;payload:string}>("SELECT * FROM commands WHERE kind='answer'")!;
  assert.equal(JSON.parse(answer.payload).questionCommandId,s.owner,'活动仍归本人补充的单条 command');
  if(unavailable)assert.ok(s.store.origins.snapshots('owner',answer.id).some(o=>o.kind==='external'));
  else assertRoots(s,answer.id);
  assert.deepEqual(s.reads,['shared-run']);
 }finally{s.close()}
});

test('普通任务回执继承同执行全部根并保留精确活动归属',async()=>{
 const s=setup();try{
  s.store.run('UPDATE activity_runs SET reported=1 WHERE command_id=?',s.external);
  s.store.run("UPDATE activity_runs SET status='completed',output='已核对',result=? WHERE command_id=?",JSON.stringify({result:'已核对',err_msg:''}),s.owner);
  const session={getState:()=>({status:'completed',isStreaming:false,queue:{items:[]}})} as unknown as AgentSession;
  await (s.engine as unknown as {reconcile(c:ConversationRow,session:AgentSession,release:boolean):Promise<void>}).reconcile(s.worker,session,false);
  const [receipt]=results(s);assert.ok(receipt);assertRoots(s,receipt.id);
  assert.equal(s.store.ledger.run(receipt.id)!.activity_id,s.store.ledger.run(s.owner)!.activity_id);
  assert.deepEqual(s.reads,['shared-run']);
 }finally{s.close()}
});
