import { toolSource } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient, SandboxScriptResult } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools } from '../server/tools.js';
import { testConfig } from './support.js';

const now=new Date('2026-10-15T00:00:00Z');const due=new Date(+now+1800000);
const input={title:'整理新增发票',description:'有新增才处理',script:'echo 新增发票',instruction:'整理后把报表发给我',workdir:'/root/invoices',cron:'*/30 * * * *',timezone:'Asia/Shanghai'};
function setup(execute:()=>Promise<SandboxScriptResult>) {
 const directory=mkdtempSync(join(tmpdir(),'pa-schedules-'));const store=new Store(directory,{baUrl:'http://ba.test'});
 for(const id of ['alice','bob'])store.saveUser({id,name:id,avatar:null},'test-token');
 const engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
 const fileReads:string[]=[];
 engine.blade.client=()=>({sandbox:{execute},fetch:async (_method:string,path:string)=>{fileReads.push(path);return new Response('报表内容');}} as unknown as BladeClient);
 return {store,engine,fileReads,close:()=>{engine.close();store.close();rmSync(directory,{recursive:true,force:true});}};
}
for(const [label,result,wake] of [
 ['skip-marker',{output:'SKIPP_THIS_RUN',stdout:'SKIPP_THIS_RUN',exit_code:0,timed_out:false,error:null},false],
 ['skip-crlf',{output:'日志',stdout:'检查中\n  SKIPP_THIS_RUN \r\n',exit_code:0,timed_out:false,error:null},false],
 ['success',{output:'无新增',stdout:'无新增',exit_code:0,timed_out:false,error:null},true],
 ['empty',{output:'',stdout:'',exit_code:0,timed_out:false,error:null},true],
 ['embedded-marker',{output:'说明 SKIPP_THIS_RUN',stdout:'说明 SKIPP_THIS_RUN',exit_code:0,timed_out:false,error:null},true],
 ['stderr-marker',{output:'SKIPP_THIS_RUN',stdout:'',exit_code:0,timed_out:false,error:null},true],
 ['nonzero-marker',{output:'SKIPP_THIS_RUN',stdout:'SKIPP_THIS_RUN',exit_code:3,timed_out:false,error:null},true],
 ['timeout-marker',{output:'SKIPP_THIS_RUN',stdout:'SKIPP_THIS_RUN',exit_code:null,timed_out:true,error:null},true],
 ['launch-error',{output:'',stdout:'',exit_code:null,timed_out:false,error:'无法启动'},true],
 ['partial-marker',{output:'SKIPP_THIS_RUN',stdout:'SKIPP_THIS_RUN',stdout_truncated:true,exit_code:0,timed_out:false,error:null},true],
 ['complete-marker-before-truncation',{output:'SKIPP_THIS_RUN',stdout:'SKIPP_THIS_RUN\n更多',stdout_truncated:true,exit_code:0,timed_out:false,error:null},false],
] as const)test(`脚本 ${label} 决定是否唤醒原负责人`,async()=>{
 const s=setup(async()=>({stdout_truncated:false,...result}));try{
  const schedule=s.engine.schedules.create('alice',input,now);
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  const runs=s.engine.schedules.runs('alice',schedule.id);assert.equal(runs.length,1);assert.equal(!!runs[0].command_id,wake);
  assert.equal(s.store.tasks('alice').length,0);assert.equal(s.store.messages('alice').length,0);
  assert.equal(s.engine.schedules.run('alice',runs[0].id).output,result.output);
  if(wake){const command=s.store.get<{payload:string}>("SELECT payload FROM commands WHERE kind='instruction'")!;const data=JSON.parse(command.payload);assert.equal(data.contextAttachments[0].data.scheduleId,schedule.id);assert.equal(data.contextAttachments[0].data.exit_code,result.exit_code);}
 }finally{s.close();}
});

test('定时 worker 用原会话级 RPC 交付文字和实际执行会话附件，并停止单次安排',async()=>{
 const s=setup(async()=>({output:'新增发票',stdout:'新增发票',stdout_truncated:false,exit_code:1,timed_out:false,error:null}));try{
  const schedule=s.engine.schedules.create('alice',input,now);await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  const run=s.engine.schedules.runs('alice',schedule.id)[0];const origin=s.store.ledger.run(run.command_id!)!;const task=s.store.ledger.source.run({commandId:run.command_id!,activityId:origin.activity_id},()=>s.engine.delegation.delegate('alice',{title:'整理发票',instruction:input.instruction}));const conversation=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','scheduled-worker-ba',conversation.id);
  const tools=conversationTools(s.engine,s.store.conversation(conversation.id)!);const context={sessionId:'scheduled-worker-ba',...toolSource(s.store,conversation.id),signal:new AbortController().signal};
  const send=tools.find(tool=>tool.name==='send_user_message')!;
  const payload={requestId:'schedule-publish-001',messages:[{content:'报表整理好了'},{attachments:[{name:'发票报表.txt',path:'/root/invoices/report.txt'}]}]};
  assert.equal((await send.handler(payload,context)).isError,undefined);
  assert.equal((await send.handler(payload,context)).isError,undefined);
  const messages=s.store.messages('alice');assert.equal(messages.length,2);assert.equal(messages[0].content,'报表整理好了');assert.equal((await s.store.fileBytes(messages[1].attachments[0].id)).toString(),'报表内容');assert.equal(s.store.messages('bob').length,0);
  assert.deepEqual(s.fileReads,['/api/sessions/scheduled-worker-ba/files/%2Froot%2Finvoices%2Freport.txt']);
  const stop=tools.find(tool=>tool.name==='schedule_stop')!;
  assert.equal((await stop.handler({requestId:'stop-schedule-001'},context)).isError,undefined);assert.equal(s.engine.schedules.get('alice',schedule.id).enabled,0);
  assert.equal(s.store.task('alice',task.id)!.status,'queued');
 }finally{s.close();}
});

test('周期、七天有效期、续开与用户隔离',()=>{
 const s=setup(async()=>{throw new Error('unused');});try{
  assert.throws(()=>s.engine.schedules.create('alice',{...input,cron:'*/9 * * * *'},now),/10 分钟/);
  assert.throws(()=>s.engine.schedules.create('alice',{...input,cron:'0 0 1 1 *'},now),/没有执行/);
  const task=s.engine.schedules.create('alice',{...input,cron:'*/10 * * * *'},now);const later=new Date(+now+86400000);
  assert.throws(()=>s.engine.schedules.get('bob',task.id),/不存在/);
  s.engine.schedules.update('alice',task.id,{title:'改标题'},later);assert.equal(s.engine.schedules.get('alice',task.id).expires_at,task.expires_at);
  s.engine.schedules.update('alice',task.id,{action:'stop'},later);s.engine.schedules.update('alice',task.id,{action:'start'},later);assert.equal(s.engine.schedules.get('alice',task.id).expires_at,task.expires_at);
  const renewed=s.engine.schedules.update('alice',task.id,{action:'renew'},later);assert.equal(renewed.expires_at,new Date(+later+7*86400000).toISOString());
  assert.equal('script' in s.engine.schedules.list('alice')[0],false);
 }finally{s.close();}
});

test('重叠执行独立启动，停止不打断已领取的检查，重置不产生新 worker',async()=>{
 const pending:Array<(result:SandboxScriptResult)=>void>=[];const s=setup(()=>new Promise(resolve=>pending.push(resolve)));try{
  const task=s.engine.schedules.create('alice',input,now);await s.engine.schedules.tick(due);await s.engine.schedules.tick(new Date(+due+1800000));assert.equal(pending.length,2);
  s.engine.schedules.update('alice',task.id,{action:'stop'},due);pending[0]({output:'完成',stdout:'完成',stdout_truncated:false,exit_code:1,timed_out:false,error:null});pending[1]({output:'SKIPP_THIS_RUN',stdout:'SKIPP_THIS_RUN',stdout_truncated:false,exit_code:0,timed_out:false,error:null});await s.engine.schedules.wait();assert.equal(s.store.all("SELECT id FROM commands WHERE owner='alice' AND kind='instruction'").length,1);
  const other=s.engine.schedules.create('bob',input,now);await s.engine.schedules.tick(due);await s.store.reset('bob');pending[2]({output:'旧结果',stdout:'旧结果',stdout_truncated:false,exit_code:1,timed_out:false,error:null});await s.engine.schedules.wait();assert.equal(s.store.tasks('bob').length,0);assert.throws(()=>s.engine.schedules.get('bob',other.id));
 }finally{s.close();}
});

 test('纯定时任务省略脚本与目录，到点直接委派且不执行沙盒',async()=>{
 const s=setup(async()=>{throw new Error('无脚本不应调用沙盒');});try{
  const {script,workdir,...plain}=input;
  const schedule=s.engine.schedules.create('alice',plain,now);
  assert.equal(schedule.script,'');assert.equal(schedule.workdir,'/root');
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  const run=s.engine.schedules.run('alice',s.engine.schedules.runs('alice',schedule.id)[0].id);
  assert.ok(run.command_id);assert.equal(run.error,null);assert.equal(run.exit_code,0);
 }finally{s.close();}
});

 test('修改工具只更新显式提供的字段，不把创建默认值覆盖进已有安排',async()=>{
 const s=setup(async()=>{throw new Error('unused');});try{
  const schedule=s.engine.schedules.create('alice',{...input,description:'保留描述',timezone:'Asia/Tokyo'},now);
  const main=s.store.main('alice');s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','main-ba',main.id);
  const update=conversationTools(s.engine,s.store.conversation(main.id)!).find(tool=>tool.name==='schedule_update')!;
  const response=await update.handler({requestId:'schedule-title-only',id:schedule.id,title:'新标题'},{sessionId:'main-ba',...toolSource(s.store,main.id),signal:new AbortController().signal});
  assert.equal(response.isError,undefined);
  const saved=s.engine.schedules.get('alice',schedule.id);
  assert.equal(saved.script,input.script);assert.equal(saved.workdir,input.workdir);
  assert.equal(saved.timezone,'Asia/Tokyo');assert.equal(saved.description,'保留描述');assert.equal(saved.title,'新标题');
 }finally{s.close();}
});

test('一次等待跨重启和离线到期仅投递一次，沿原工作续接',async()=>{
 const s=setup(async()=>{throw new Error('unused');});try{
  const task=s.engine.delegation.delegate('alice',{title:'整理客户反馈',instruction:'先准备资料'});
  const worker=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  const original=s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_runs WHERE conversation_id=?',worker.id)!;
  const schedule=s.engine.schedules.create('alice',{title:'等待反馈',instruction:'继续原工作，核对客户反馈',dueAt:due.toISOString(),recipientConversationId:worker.id,workRefs:{taskId:task.id,activityId:original.activity_id}},now);
  const {Schedules}=await import('../server/schedules.js');
  const restored=new Schedules(s.store,async()=>{throw new Error('无脚本');},s.engine.delegation,s.engine.goals);
  const afterOffline=new Date(+due+10*86400000);
  await restored.tick(afterOffline);await restored.wait();await restored.tick(afterOffline);await restored.wait();
  const runs=restored.runs('alice',schedule.id);assert.equal(runs.length,1);assert.equal(runs[0].task_id,task.id);
  assert.equal(s.store.tasks('alice').length,1);
  assert.equal(s.store.get<{generation:number}>('SELECT generation FROM tasks WHERE id=?',task.id)!.generation,2);
  assert.equal(s.store.get<{conversation_id:string}>('SELECT conversation_id FROM commands WHERE id=?',runs[0].command_id!)!.conversation_id,worker.id);
  assert.equal(s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_runs WHERE command_id=?',runs[0].command_id!)!.activity_id,original.activity_id);
  assert.equal(restored.get('alice',schedule.id).next_at,null);restored.close();
 }finally{s.close();}
});

test('目标暂停保留等待，恢复沿原负责人继续；事件满足后取消未来触发',async()=>{
 const s=setup(async()=>{throw new Error('unused');});try{
  const goal=s.engine.goals.create('alice',{title:'客户续签'},{actor:'user',origin:'user',conversationId:null},'用户要求');
  const create=()=>s.engine.schedules.create('alice',{title:'等客户确认',instruction:'核对续签反馈',dueAt:due.toISOString(),recipientConversationId:s.store.main('alice').id,workRefs:{goalId:goal.id}},now);
  const wait=create();s.engine.goals.update('alice',goal.id,{status:'paused'},{actor:'user',origin:'user',conversationId:null},'暂停');
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('alice',wait.id).length,0);
  s.engine.goals.update('alice',goal.id,{status:'active'},{actor:'user',origin:'user',conversationId:null},'恢复');
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('alice',wait.id).length,1);
  const next=create();s.engine.schedules.satisfy('alice',next.id,s.store.main('alice').id);
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('alice',next.id).length,0);
  assert.throws(()=>s.engine.schedules.satisfy('bob',next.id,s.store.main('alice').id));
  assert.throws(()=>s.engine.schedules.update('alice',wait.id,{title:'过期修改',revision:0},now),/已变化/);
 }finally{s.close();}
});

test('目标工作持久等待后沿新 generation 续写原行动，暂停时不启动',async()=>{
 const s=setup(async()=>{throw new Error('unused');});try{
  const goal=s.engine.goals.create('alice',{title:'客户回访'},{actor:'user',origin:'user',conversationId:null},'用户要求');
  const action=s.engine.goals.requestAction('alice',goal.id,'持续准备回访');
  const task=s.engine.delegation.delegate('alice',{title:'回访准备',instruction:'准备',requesterConversationId:s.store.main('alice').id,goalId:goal.id});
  s.engine.goals.bindAction('alice',action.id,task.id,s.store.main('alice').id);
  const worker=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  const schedule=s.engine.schedules.create('alice',{title:'等待再检查',instruction:'继续准备',dueAt:due.toISOString(),recipientConversationId:worker.id,workRefs:{taskId:task.id}},now);
  s.engine.goals.update('alice',goal.id,{status:'paused'},{actor:'user',origin:'user',conversationId:null},'暂停');
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('alice',schedule.id).length,0);
  s.engine.goals.update('alice',goal.id,{status:'active'},{actor:'user',origin:'user',conversationId:null},'恢复');
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  assert.equal(s.engine.goals.taskActionId('alice',task.id),action.id);
  const attempts=s.engine.goals.action('alice',action.id).attempts;assert.deepEqual(attempts.map(a=>a.generation),[1,2]);
  s.engine.goals.finishActionTask('alice',task.id,2,'回访资料准备好了','succeeded',null,{messageSequences:[],fileIds:[]});
  assert.equal(s.engine.goals.action('alice',action.id).attempts[1].result,'回访资料准备好了');
 }finally{s.close();}
});

test('暂停目标的负责人及 worker 等待不占用到期批次，恢复后继续保留的安排',async()=>{
 const s=setup(async()=>{throw new Error('无脚本');});try{
  const goal=s.engine.goals.create('alice',{title:'等待回访'},{actor:'user',origin:'user',conversationId:null},'用户要求');
  const task=s.engine.delegation.delegate('alice',{title:'等待资料',instruction:'准备',requesterConversationId:s.store.main('alice').id,goalId:goal.id});const worker=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  const waits=Array.from({length:50},(_,i)=>s.engine.schedules.create('alice',{title:'等待'+i,instruction:'继续原工作',dueAt:due.toISOString(),recipientConversationId:i%2?worker.id:s.store.main('alice').id,workRefs:{goalId:goal.id}},now));
  s.engine.goals.update('alice',goal.id,{status:'paused'},{actor:'user',origin:'user',conversationId:null},'暂停');
  const healthy=s.engine.schedules.create('bob',{title:'核对报表',instruction:'核对',dueAt:due.toISOString()},now);
  assert.deepEqual(s.engine.watchdog.inspect(+due).filter(f=>f.finding==='schedule_due').map(f=>f.evidenceRefs.scheduleId),[healthy.id]);
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('bob',healthy.id).length,1);assert.equal(s.engine.schedules.runs('alice',waits[0].id).length,0);assert.equal(s.engine.schedules.get('alice',waits[0].id).next_at,due.toISOString());
  s.engine.goals.update('alice',goal.id,{status:'active'},{actor:'user',origin:'user',conversationId:null},'恢复');s.store.setTask('alice',task.id,'succeeded');await s.engine.schedules.tick(due);await s.engine.schedules.wait();assert.equal(s.store.get<{n:number}>("SELECT count(*) n FROM schedule_runs WHERE owner='alice'")!.n + s.store.get<{n:number}>("SELECT count(*) n FROM debug WHERE owner='alice' AND kind='goal_check_skipped'")!.n,50);
 }finally{s.close();}
});


test('worker 从实际 schedule_create 工具保存并续接原活动，重复调用只建一个安排',async()=>{
 const s=setup(async()=>{throw new Error('无脚本');});try{
  const task=s.engine.delegation.delegate('alice',{title:'客户资料复核',instruction:'整理后定时复核'});
  const worker=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','worker-ba',worker.id);
  const original=s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_runs WHERE conversation_id=?',worker.id)!;
  const context={sessionId:'worker-ba',...toolSource(s.store,worker.id),signal:new AbortController().signal};
  const create=conversationTools(s.engine,s.store.conversation(worker.id)!).find(tool=>tool.name==='schedule_create')!;
  const at=new Date(Date.now()+60000);const value={goalId:null,requestId:'worker-followup-create',title:'复核客户资料',instruction:'继续原资料复核',dueAt:at.toISOString(),workRefs:{activityId:original.activity_id}};
  const response=await create.handler(value,context);assert.equal(response.isError,undefined);assert.deepEqual(await create.handler(value,context),response);
  const rows=s.engine.schedules.list('alice');assert.equal(rows.length,1);const schedule=s.engine.schedules.get('alice',rows[0].id);
  assert.equal(schedule.recipientConversationId,worker.id);assert.deepEqual(schedule.workRefs,{taskId:task.id,activityId:original.activity_id});
  await s.engine.schedules.tick(at);await s.engine.schedules.wait();const run=s.engine.schedules.runs('alice',schedule.id)[0];
  assert.equal(run.task_id,task.id);assert.equal(s.store.ledger.run(run.command_id!)!.activity_id,original.activity_id);assert.equal(s.store.get<{generation:number}>('SELECT generation FROM tasks WHERE id=?',task.id)!.generation,2);
 }finally{s.close();}
});

test('一次等待长期暂停后改标题和改期保留继续时间，周期有效期仍适用',async()=>{
 const s=setup(async()=>{throw new Error('无脚本');});try{
  const wait=s.engine.schedules.create('alice',{title:'等待客户',instruction:'继续核对',dueAt:due.toISOString()},now),later=new Date(+due+10*86400000);
  const renamed=s.engine.schedules.update('alice',wait.id,{title:'等待新客户'},later);assert.equal(renamed.next_at,due.toISOString());
  const future=new Date(+later+60000).toISOString();const moved=s.engine.schedules.update('alice',wait.id,{dueAt:future},later);assert.equal(moved.next_at,future);
  s.engine.schedules.update('alice',wait.id,{action:'stop'},later);
  const resumed=s.engine.schedules.update('alice',wait.id,{action:'start'},later);assert.equal(resumed.next_at,future);
  await s.engine.schedules.tick(new Date(future));await s.engine.schedules.wait();await s.engine.schedules.tick(new Date(+later+120000));await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('alice',wait.id).length,1);
  const recurring=s.engine.schedules.create('alice',input,now);assert.throws(()=>s.engine.schedules.update('alice',recurring.id,{action:'start'},later),/到期/);
 }finally{s.close();}
});

for (const daysLate of [0, 8]) test(`暂停的一次等待到期 ${daysLate} 天后恢复，保留原到期时间且只续接一次`, async () => {
 const s=setup(async()=>{throw new Error('无脚本');});try{
  const wait=s.engine.schedules.create('alice',{title:'喝水',instruction:'提醒喝水',dueAt:due.toISOString()},now);
  s.engine.schedules.update('alice',wait.id,{action:'stop'},now);
  const later=new Date(+due+daysLate*86400000+3600000);
  const restored=s.engine.schedules.update('alice',wait.id,{action:'start'},later);
  assert.equal(restored.next_at,due.toISOString());
  await s.engine.schedules.tick(later);await s.engine.schedules.wait();
  assert.equal(s.engine.schedules.runs('alice',wait.id).length,1);
  s.engine.schedules.update('alice',wait.id,{action:'stop'},later);
  assert.equal(s.engine.schedules.update('alice',wait.id,{action:'start'},later).next_at,null);
  await s.engine.schedules.tick(later);await s.engine.schedules.wait();
  assert.equal(s.engine.schedules.runs('alice',wait.id).length,1);
  assert.throws(()=>s.engine.schedules.update('alice',wait.id,{dueAt:new Date(+due+1).toISOString()},later),/未来/);
 }finally{s.close();}
});

test('独立事件等待不需要目标，长期暂停后可恢复，满足时沿原接收者结束', () => {
 const s=setup(async()=>{throw new Error('unused');});try {
  const main=s.store.main('alice');
  let wait=s.engine.schedules.create('alice',{title:'等供应商报价',instruction:'收到后核对报价',dueAt:null,recipientConversationId:main.id},now);
  assert.equal(wait.next_at,null);assert.deepEqual(wait.workRefs,{});
  wait=s.engine.schedules.update('alice',wait.id,{action:'stop',revision:wait.revision},now);
  const later=new Date(now.getTime()+30*86400000);
  wait=s.engine.schedules.update('alice',wait.id,{action:'start',revision:wait.revision},later);
  assert.equal(wait.enabled,1);assert.equal(wait.next_at,null);
  s.engine.schedules.satisfy('alice',wait.id,main.id);
  assert.equal(s.engine.schedules.get('alice',wait.id).enabled,0);
  assert.throws(()=>s.engine.schedules.create('alice',{title:'错误周期',instruction:'检查',cron:'not a cron'},now));
 }finally{s.close();}
});
