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

test('前 50 条检查仍在途时，恢复后 5 条检查且不重复派发', async () => {
 let release!: () => void;
 const pending = new Promise<void>(resolve => { release = resolve; });
 let executions = 0;
 const s = setup(async () => {
  executions++;
  await pending;
  return { output: 'SKIPP_THIS_RUN', stdout: 'SKIPP_THIS_RUN', stdout_truncated: false, exit_code: 0, timed_out: false, error: null };
 });
 const { schedules } = s.engine;
 try {
  const scheduleIds = Array.from({ length: 50 }, () => schedules.create('alice', input, now).id);
  await schedules.tick(due);
  assert.equal(executions, 50);
  const schedule = schedules.get('alice', scheduleIds[0]);
  const orphanIds = Array.from({ length: 5 }, (_, index) => {
   const runId = `orphan-${index}`;
   s.store.run('INSERT INTO schedule_runs(id,owner,schedule_id,scheduled_at,script,snapshot) VALUES(?,?,?,?,?,?)',
    runId, 'alice', schedule.id, new Date(+due + index + 1).toISOString(), schedule.script, JSON.stringify(schedule));
   return runId;
  });

  let reentered = false;
  s.store.changes.once('alice', () => {
   reentered = true;
   schedules.recoverChecks();
  });
  schedules.recoverChecks();
  assert.equal(reentered, true);
  const dispatched = () => s.store.all<{id: string; command_id: string}>(
   "SELECT id,command_id FROM schedule_runs WHERE status='dispatched' ORDER BY rowid");
  const recovered = dispatched();
  assert.deepEqual(recovered.map(run => run.id), orphanIds);
  assert.ok(recovered.every(run => run.command_id));
  assert.equal(s.store.all("SELECT id FROM schedule_runs WHERE status='checking'").length, 50);

  schedules.recoverChecks();
  assert.deepEqual(dispatched(), recovered);
  assert.equal(s.store.all('SELECT id FROM commands').length, 5);
  assert.equal(executions, 50);
 } finally {
  release();
  await schedules.wait();
  s.close();
 }
});

test('空在途集合时按计划时间和插入顺序恢复检查', async () => {
 const s = setup(async () => { throw new Error('原脚本不得重跑'); });
 const { schedules } = s.engine;
 try {
  for (const [runId, scheduledAt] of [
   ['later', new Date(+due + 1).toISOString()],
   ['same-z', due.toISOString()],
   ['same-a', due.toISOString()],
  ]) {
   const schedule = schedules.create('alice', input, now);
   s.store.run('INSERT INTO schedule_runs(id,owner,schedule_id,scheduled_at,script,snapshot) VALUES(?,?,?,?,?,?)',
    runId, 'alice', schedule.id, scheduledAt, schedule.script, JSON.stringify(schedule));
  }

  schedules.recoverChecks();
  await schedules.wait();
  const recovered = s.store.all<{id: string}>(`SELECT r.id FROM commands c
   JOIN schedule_runs r ON r.command_id=c.id WHERE r.status='dispatched' ORDER BY c.rowid`);
  assert.deepEqual(recovered.map(run => run.id), ['same-z', 'same-a', 'later']);
 } finally { s.close(); }
});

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
  assert.equal(s.store.tasks('alice').length,0);assert.equal(s.store.messages('alice').length,wake?1:0);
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
  const messages=s.store.messages('alice').filter(m=>!m.scheduleRun);assert.equal(messages.length,2);assert.equal(messages[0].content,'报表整理好了');assert.equal((await s.store.fileBytes(messages[1].attachments[0].id)).toString(),'报表内容');assert.equal(s.store.messages('bob').length,0);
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
  const task=s.engine.schedules.create('alice',input,now,'internal');await s.engine.schedules.tick(due);await s.engine.schedules.tick(new Date(+due+1800000));assert.equal(pending.length,2);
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


test('worker 从实际 schedule_create 工具保存并续接原活动，重复调用只建一个安排',async()=>{
 const s=setup(async()=>{throw new Error('无脚本');});try{
  // This case checks task attribution, regardless of the machine's current hour.
  s.store.saveUserPreferences('alice',{quietStart:'00:00',quietEnd:'00:00'});
  const task=s.engine.delegation.delegate('alice',{title:'客户资料复核',instruction:'整理后定时复核'});
  const worker=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','worker-ba',worker.id);
  const original=s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_runs WHERE conversation_id=?',worker.id)!;
  const context={sessionId:'worker-ba',...toolSource(s.store,worker.id),signal:new AbortController().signal};
  const create=conversationTools(s.engine,s.store.conversation(worker.id)!).find(tool=>tool.name==='schedule_create')!;
  const at=new Date(Date.now()+60000);const value={requestId:'worker-followup-create',title:'复核客户资料',instruction:'继续原资料复核',dueAt:at.toISOString(),workRefs:{activityId:original.activity_id}};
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

test('scheduled continuation inherits its saved trigger after the originating tool call has ended', async () => {
 const s=setup(async()=>({output:'continue',stdout:'continue',stdout_truncated:false,exit_code:0,timed_out:false,error:null}));
 try {
  const main=s.store.main('alice');
  const root=s.store.command('alice',main.id,'instruction',{content:'external request'});
  s.store.ledger.prepare(root,'original-request');
  const source=s.store.ledger.bind(main.id,'original-execution','original-request');
  const schedule=s.store.ledger.source.run(source,()=>s.engine.schedules.create('alice',input,now));
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  const command=s.engine.schedules.runs('alice',schedule.id)[0].command_id!;
  assert.deepEqual(s.store.origins.triggers('alice',command),[root]);
  assert.equal(s.store.origins.snapshots('alice',command)[0].kind,'external');
 } finally {s.close();}
});

test('定时安排继承全部同批根，外部追加不会把既有安排洗成本人来源', async () => {
 const s=setup(async()=>({output:'',stdout:'',stdout_truncated:false,exit_code:0,timed_out:false,error:null}));
 try {
  const main=s.store.main('alice');
  const initial=s.store.command('alice',main.id,'instruction',{content:'外部触发'});
  s.store.ledger.prepare(initial,'request');
  const source=s.store.ledger.bind(main.id,'execution','request');
  const roots=[...s.store.origins.snapshots('alice',initial),{id:'unknown-batch-root',kind:'external' as const}];
  const schedule=s.store.origins.inheritSnapshots('alice',roots,()=>s.store.ledger.source.run(source,()=>s.engine.schedules.create('alice',{...input,script:''},now)));
  assert.deepEqual(new Set(JSON.parse(schedule.trigger_ids!)),new Set(roots.map(o=>o.id)));
  const supplement=s.store.command('alice',main.id,'instruction',{content:'外部补充'});
  s.store.ledger.prepare(supplement,'supplement-request');
  const later=s.store.ledger.bind(main.id,'later-execution','supplement-request');
  s.store.ledger.source.run(later,()=>s.engine.schedules.update('alice',schedule.id,{instruction:'按补充继续'},now,true));
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  const [run]=s.engine.schedules.runs('alice',schedule.id);
  const snapshots=s.store.origins.snapshots('alice',run.command_id!);
  assert.deepEqual(new Set(snapshots.map(o=>o.id)),new Set([...roots.map(o=>o.id),supplement]));
  assert.ok(snapshots.every(o=>o.kind==='external'));
 }finally{s.close()}
});
