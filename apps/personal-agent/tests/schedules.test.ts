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
const input={title:'整理新增发票',description:'有新增才处理',script:'exit 1',instruction:'整理后把报表发给我',workdir:'/root/invoices',cron:'*/30 * * * *',timezone:'Asia/Shanghai'};
function setup(execute:()=>Promise<SandboxScriptResult>) {
 const directory=mkdtempSync(join(tmpdir(),'pa-schedules-'));const store=new Store(directory,{baUrl:'http://ba.test'});
 for(const id of ['alice','bob'])store.saveUser({id,name:id,avatar:null},'test-token');
 const engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
 const fileReads:string[]=[];
 engine.blade.client=()=>({sandbox:{execute},fetch:async (_method:string,path:string)=>{fileReads.push(path);return new Response('报表内容');}} as unknown as BladeClient);
 return {store,engine,fileReads,close:()=>{engine.close();store.close();rmSync(directory,{recursive:true,force:true});}};
}
for(const [label,result,wake] of [
 ['quiet',{output:'无新增',exit_code:0,timed_out:false,error:null},false],
 ['nonzero',{output:'有新增',exit_code:3,timed_out:false,error:null},true],
 ['timeout',{output:'部分输出',exit_code:null,timed_out:true,error:null},true],
 ['launch-error',{output:'',exit_code:null,timed_out:false,error:'无法启动'},true],
] as const)test(`脚本 ${label} 决定是否创建既有 PA worker`,async()=>{
 const s=setup(async()=>result);try{
  const schedule=s.engine.schedules.create('alice',input,now);
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  const runs=s.engine.schedules.runs('alice',schedule.id);assert.equal(runs.length,1);assert.equal(!!runs[0].task_id,wake);
  assert.equal(s.store.tasks('alice').length,wake?1:0);assert.equal(s.store.messages('alice').length,0);
  assert.equal(s.engine.schedules.run('alice',runs[0].id).output,result.output);
  if(wake){const command=s.store.get<{payload:string}>("SELECT payload FROM commands WHERE kind='instruction'")!;const data=JSON.parse(command.payload);assert.equal(data.contextAttachments[0].data.scheduleId,schedule.id);assert.equal(data.contextAttachments[0].data.exit_code,result.exit_code);}
 }finally{s.close();}
});

test('定时 worker 用原会话级 RPC 交付文字和实际执行会话附件，并停止单次安排',async()=>{
 const s=setup(async()=>({output:'新增发票',exit_code:1,timed_out:false,error:null}));try{
  const schedule=s.engine.schedules.create('alice',input,now);await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  const run=s.engine.schedules.runs('alice',schedule.id)[0];const conversation=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',run.task_id!)!;
  s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','scheduled-worker-ba',conversation.id);
  const tools=conversationTools(s.engine,s.store.conversation(conversation.id)!);const context={sessionId:'scheduled-worker-ba',signal:new AbortController().signal};
  const send=tools.find(tool=>tool.name==='send_user_message')!;
  const payload={requestId:'schedule-publish-001',messages:[{content:'报表整理好了'},{attachments:[{name:'发票报表.txt',path:'/root/invoices/report.txt'}]}]};
  assert.equal((await send.handler(payload,context)).isError,undefined);
  assert.equal((await send.handler(payload,context)).isError,undefined);
  const messages=s.store.messages('alice');assert.equal(messages.length,2);assert.equal(messages[0].content,'报表整理好了');assert.equal((await s.store.fileBytes(messages[1].attachments[0].id)).toString(),'报表内容');assert.equal(s.store.messages('bob').length,0);
  assert.deepEqual(s.fileReads,['/api/sessions/scheduled-worker-ba/files/%2Froot%2Finvoices%2Freport.txt']);
  const stop=tools.find(tool=>tool.name==='schedule_stop')!;
  assert.equal((await stop.handler({requestId:'stop-schedule-001'},context)).isError,undefined);assert.equal(s.engine.schedules.get('alice',schedule.id).enabled,0);
  assert.equal(s.store.task('alice',run.task_id!)!.status,'queued');
 }finally{s.close();}
});

test('周期、七天有效期、续开与用户隔离',()=>{
 const s=setup(async()=>{throw new Error('unused');});try{
  assert.throws(()=>s.engine.schedules.create('alice',{...input,cron:'* * * * *'},now),/半小时/);
  assert.throws(()=>s.engine.schedules.create('alice',{...input,cron:'0 0 1 1 *'},now),/没有执行/);
  const task=s.engine.schedules.create('alice',input,now);const later=new Date(+now+86400000);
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
  s.engine.schedules.update('alice',task.id,{action:'stop'},due);pending[0]({output:'完成',exit_code:1,timed_out:false,error:null});pending[1]({output:'完成',exit_code:0,timed_out:false,error:null});await s.engine.schedules.wait();assert.equal(s.store.tasks('alice').length,1);
  const other=s.engine.schedules.create('bob',input,now);await s.engine.schedules.tick(due);await s.store.reset('bob');pending[2]({output:'旧结果',exit_code:1,timed_out:false,error:null});await s.engine.schedules.wait();assert.equal(s.store.tasks('bob').length,0);assert.throws(()=>s.engine.schedules.get('bob',other.id));
 }finally{s.close();}
});
