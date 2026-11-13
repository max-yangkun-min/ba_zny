import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActionApproval, AgentSession } from '@blade-hq/agent-client';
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
 const approval={id:'approval',owner:'owner',revision:4,digest:'frozen',state:'succeeded',created_at:1,expires_at:2,call:{session:'session',request:owner,execution:'shared-run',adapter:'connector',preview:{title:'发送邮件'},arguments:{},origin:{ids:roots.map(o=>o.id),external:true,materials:[],places:[]}}} as unknown as ActionApproval;
 return{store,engine,worker,owner,external,roots,reads,approval,unavailable:()=>{unavailable=true},close(){engine.close();store.close();rmSync(dir,{recursive:true,force:true})}};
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

test('审批回执继承同执行全部根而不只继承调用 request',async()=>{
 const s=setup();try{
  await s.engine.approvals.project(s.approval);
  const [receipt]=results(s);assert.ok(receipt);assertRoots(s,receipt.id);
  assert.equal(s.store.ledger.run(receipt.id)!.activity_id,s.store.ledger.run(s.owner)!.activity_id);
  assert.deepEqual(s.reads,['shared-run']);
 }finally{s.close()}
});

test('同 revision 终态在账本恢复后补齐卡片关联和唯一回执，旧 revision 不回退',async()=>{
 const s=setup();try{
  s.store.run('UPDATE activity_runs SET execution_id=NULL WHERE command_id=?',s.owner);
  await s.engine.approvals.project(s.approval);assert.equal(results(s).length,0);
  const cursor=s.store.cursor('owner');await s.engine.approvals.project(s.approval);
  assert.equal(s.store.cursor('owner'),cursor,'无可补齐关联时不重复更新快照或广播');
  s.store.ledger.bind(s.worker.id,'shared-run',s.owner);
  await s.engine.approvals.project(s.approval);await s.engine.approvals.project(s.approval);
  const receipts=results(s);assert.equal(receipts.length,1);assertRoots(s,receipts[0].id);
  const projected=s.store.get<{message_id:string;receipt_command:string;revision:number}>('SELECT * FROM action_approval_projection')!;
  assert.equal(projected.receipt_command,receipts[0].id);
  assert.equal(s.store.get<{command_id:string}>('SELECT * FROM activity_publications WHERE message_id=?',projected.message_id)!.command_id,s.owner);
  await s.engine.approvals.project({...s.approval,revision:1,state:'pending'});
  assert.equal(s.store.get<{revision:number}>('SELECT revision FROM action_approval_projection')!.revision,4);
  assert.equal(results(s).length,1);
 }finally{s.close()}
});

for (const scenario of [
 {name:'业务成功',runStatus:'completed',result:{result:'业务已完成',err_msg:''},status:'succeeded',error:null},
 {name:'业务失败',runStatus:'completed',result:{result:'部分完成',err_msg:'账目未核对通过'},status:'failed',error:'账目未核对通过'},
 {name:'未提交结果',runStatus:'completed',result:{},status:'failed',error:'任务未通过 submit_result 提交结果'},
 {name:'运行失败',runStatus:'failed',result:{runtime_error:'执行中断'},status:'failed',error:'执行中断'},
 {name:'任务停止',runStatus:'interrupted',result:{},status:'stopped',error:null},
]) test(`外发成功后任务仍按持久业务结果结算：${scenario.name}`,async()=>{
 const s=setup();try{
  s.store.run("UPDATE commands SET status='sent' WHERE conversation_id=?",s.worker.id);
  s.store.run('UPDATE activity_runs SET reported=1 WHERE command_id=?',s.external);
  await s.engine.approvals.project({...s.approval,revision:1,state:'pending'});
  s.store.run('UPDATE activity_runs SET status=?,result=? WHERE command_id=?',scenario.runStatus,JSON.stringify(scenario.result),s.owner);
  const session={getState:()=>({status:scenario.runStatus,isStreaming:false,queue:{items:[]}})} as unknown as AgentSession;
  await (s.engine as unknown as {reconcile(c:ConversationRow,session:AgentSession,release:boolean):Promise<void>}).reconcile(s.worker,session,false);
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,'waiting');
  assert.equal(s.store.get<{reported:number}>('SELECT reported FROM activity_runs WHERE command_id=?',s.owner)!.reported,1);
  await s.engine.approvals.project(s.approval);
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,scenario.status);
  assert.equal(s.store.task('owner',s.worker.task_id!)!.error,scenario.error);
 }finally{s.close()}
});

for(const state of ['failed','uncertain','rejected','expired','cancelled'] as const)for(const beforeReport of [false,true])test(`审批${state}在worker回执${beforeReport?'之前':'之后'}终结时结算任务`,async()=>{
 const s=setup();try{
  s.store.run("UPDATE commands SET status='sent' WHERE conversation_id=?",s.worker.id);
  s.store.run('UPDATE activity_runs SET reported=1 WHERE command_id=?',s.external);
  await s.engine.approvals.project({...s.approval,revision:1,state:'pending'});
  s.store.run("UPDATE activity_runs SET status='completed',result=? WHERE command_id=?",JSON.stringify({result:'内容已准备',err_msg:''}),s.owner);
  const ended={...s.approval,state};
  if(beforeReport)await s.engine.approvals.project(ended);
  const session={getState:()=>({status:'completed',isStreaming:false,queue:{items:[]}})} as unknown as AgentSession;
  await (s.engine as unknown as {reconcile(c:ConversationRow,session:AgentSession,release:boolean):Promise<void>}).reconcile(s.worker,session,false);
  if(!beforeReport){assert.equal(s.store.task('owner',s.worker.task_id!)!.status,'waiting');await s.engine.approvals.project(ended)}
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,['rejected','cancelled'].includes(state)?'stopped':'failed');
  if(state==='uncertain')assert.match(s.store.task('owner',s.worker.task_id!)!.error!,/不要自动重发/);
 }finally{s.close()}
});

test('仍有待确认动作时继续等待，全部终态后按失败结算',async()=>{
 const s=setup();try{
  s.store.run("UPDATE activity_runs SET status='completed',result=? WHERE command_id=?",JSON.stringify({result:'已准备',err_msg:''}),s.owner);
  s.store.setTask('owner',s.worker.task_id!,'waiting');
  await s.engine.approvals.project({...s.approval,id:'other',revision:1,state:'pending'});
  await s.engine.approvals.project({...s.approval,state:'failed'});
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,'waiting');
  await s.engine.approvals.project({...s.approval,id:'other'});
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,'failed');
 }finally{s.close()}
});


for(const status of ['waiting','succeeded'] as const)test(`旧审批终态不结算已有后续输入的新任务轮次：${status}`,async()=>{
 const s=setup();try{
  s.store.run("UPDATE activity_runs SET status='completed',result=? WHERE command_id=?",JSON.stringify({result:'已准备',err_msg:''}),s.owner);
  await s.engine.approvals.project({...s.approval,revision:1,state:'pending'});
  s.engine.delegation.append('owner',s.worker.task_id!,'按新要求重新核对');
  s.store.setTask('owner',s.worker.task_id!,status);
  await s.engine.approvals.project({...s.approval,state:'failed'});
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,status);
 }finally{s.close()}
});

for(const alreadyTerminal of [false,true])test(`列表裁掉旧卡后按id补查${alreadyTerminal?'已终态但账本迟到的回执':'已观察活跃卡的终态'}`,async()=>{
 const s=setup();try{
  if(alreadyTerminal)s.store.run('UPDATE activity_runs SET execution_id=NULL WHERE command_id=?',s.owner);
  await s.engine.approvals.project(alreadyTerminal?s.approval:{...s.approval,revision:1,state:'pending'});
  if(alreadyTerminal)s.store.ledger.bind(s.worker.id,'shared-run',s.owner);
  const original=s.engine.blade.client;let gets=0;
  s.engine.blade.client=(owner:string)=>({...original(owner),approvals:{list:async()=>[],get:async(id:string)=>{assert.equal(id,s.approval.id);gets++;return s.approval}}}) as never;
  await s.engine.approvals.sync('owner');
  assert.equal(gets,1);assert.equal(s.store.get<{state:string}>('SELECT state FROM action_approval_projection')!.state,'succeeded');
  assert.equal(results(s).length,1);assertRoots(s,results(s)[0].id);
  await s.engine.approvals.sync('owner');assert.equal(gets,1,'终态回执已持久后不再补查');
 }finally{s.close()}
});

for(const state of ['failed','uncertain','rejected','expired','cancelled'] as const)test(`首次观察审批已为${state}时纠正已报告成功任务`,async()=>{
 const s=setup();try{
  s.store.run("UPDATE commands SET status='sent' WHERE conversation_id=?",s.worker.id);
  s.store.run('UPDATE activity_runs SET reported=1 WHERE command_id=?',s.external);
  s.store.run("UPDATE activity_runs SET status='completed',result=? WHERE command_id=?",JSON.stringify({result:'内容已准备',err_msg:''}),s.owner);
  const session={getState:()=>({status:'completed',isStreaming:false,queue:{items:[]}})} as unknown as AgentSession;
  await (s.engine as unknown as {reconcile(c:ConversationRow,session:AgentSession,release:boolean):Promise<void>}).reconcile(s.worker,session,false);
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,'succeeded');
  assert.equal(s.store.get<{reported:number}>('SELECT reported FROM activity_runs WHERE command_id=?',s.owner)!.reported,1);
  await s.engine.approvals.project({...s.approval,state});
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,['rejected','cancelled'].includes(state)?'stopped':'failed');
  const count=results(s).length;await s.engine.approvals.project({...s.approval,state});assert.equal(results(s).length,count);
 }finally{s.close()}
});

test('迟到审批不覆盖明确停止的任务',async()=>{
 const s=setup();try{
  s.store.run("UPDATE activity_runs SET status='completed',result=? WHERE command_id=?",JSON.stringify({result:'内容已准备',err_msg:''}),s.owner);
  s.store.setTask('owner',s.worker.task_id!,'stopped');
  await s.engine.approvals.project({...s.approval,state:'failed'});
  assert.equal(s.store.task('owner',s.worker.task_id!)!.status,'stopped');
 }finally{s.close()}
});
