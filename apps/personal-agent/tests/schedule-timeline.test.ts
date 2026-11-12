import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { mergeBackgroundInputs } from '../server/background-input.js';
import { testConfig } from './support.js';
const start=new Date('2026-11-12T02:00:00Z');
function setup(){const directory=mkdtempSync(join(tmpdir(),'pa-run-timeline-'));const store=new Store(directory,{baUrl:'http://ba.test'});store.saveUser({id:'alice',name:'Alice',avatar:null},'token');const engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};return {store,engine,close(){engine.close();store.close();rmSync(directory,{recursive:true,force:true});}};}
function finish(store:Store,commandId:string,status='completed'){store.run('UPDATE activity_runs SET status=?,output=? WHERE command_id=?',status,`result:${commandId}`,commandId);store.run("UPDATE commands SET status='sent' WHERE id=?",commandId);}

test('三次执行连续合并一行，持久读取原地更新；发布消息自然分行，失败与未知终态不冒充完成',async()=>{
 const s=setup();try{
  const schedule=s.engine.schedules.create('alice',{title:'日报核对',instruction:'核对',cron:'*/10 * * * *'},start);
  for(let i=1;i<=3;i++){await s.engine.schedules.tick(new Date(+start+i*600000));await s.engine.schedules.wait();const run=s.engine.schedules.runs('alice',schedule.id)[0];assert.equal(s.store.messages('alice')[0].scheduleRun?.runs.at(-1)?.status,'running');finish(s.store,run.command_id!);}
  const records=s.store.messages('alice');assert.equal(records.length,1);assert.equal(records[0].scheduleRun!.runs.length,3);assert.ok(records[0].scheduleRun!.runs.every(r=>r.status==='completed'));
  s.store.insertMessage('alice','assistant','新的消息',[]);
  await s.engine.schedules.tick(new Date(+start+2400000));await s.engine.schedules.wait();const run=s.engine.schedules.runs('alice',schedule.id)[0];
  const after=s.store.messages('alice');assert.equal(after.length,3);assert.equal(after[0].id,records[0].id);finish(s.store,run.command_id!,'failed');assert.equal(s.store.messages('alice')[2].scheduleRun!.runs[0].status,'incomplete');
  finish(s.store,run.command_id!,'timed_out');assert.equal(s.store.messages('alice')[2].scheduleRun!.runs[0].status,'incomplete');
  assert.deepEqual(s.store.snapshot('alice').messages,s.store.messages('alice',Number.MAX_SAFE_INTEGER));
 }finally{s.close();}
});

test('不同定时run保持独立命令，普通后台输入仍合并；同活动同任务复用的晚到结果保持旧run归属',async()=>{
 const s=setup();try{
  const first=s.engine.schedules.create('alice',{title:'核对甲',instruction:'甲',cron:'*/10 * * * *'},start);
  const second=s.engine.schedules.create('alice',{title:'核对乙',instruction:'乙',cron:'*/10 * * * *'},start);
  await s.engine.schedules.tick(new Date(+start+600000));await s.engine.schedules.wait();
  const a=s.engine.schedules.runs('alice',first.id)[0],b=s.engine.schedules.runs('alice',second.id)[0];
  const main=s.store.main('alice');const background=[1,2].map(i=>s.store.command('alice',main.id,'instruction',{content:`ordinary ${i}`}));mergeBackgroundInputs(s.store,main.id);
  assert.notEqual(a.command_id,b.command_id);for(const command of [a.command_id,b.command_id])assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',command!)!.status,'pending');
  assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',background[1])!.status,'merged');
  const origin=s.store.ledger.run(a.command_id!)!;
  const task=s.store.ledger.source.run({commandId:a.command_id!,activityId:origin.activity_id},()=>s.engine.delegation.delegate('alice',{title:'复用任务',instruction:'甲工作'}));
  const worker=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  const oldCommand=s.store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',worker.id)!.id;
  finish(s.store,a.command_id!);finish(s.store,oldCommand);
  s.store.ledger.source.run({commandId:b.command_id!,activityId:origin.activity_id},()=>s.engine.delegation.append('alice',task.id,'乙工作',[],origin.activity_id));
  const newCommand=s.store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1',worker.id)!.id;
  assert.equal(s.engine.schedules.forCommand('alice',oldCommand)?.id,a.id);assert.equal(s.engine.schedules.forCommand('alice',newCommand)?.id,b.id);
  s.store.ledger.source.run({commandId:oldCommand,activityId:origin.activity_id},()=>s.engine.schedules.check('alice',first.id,{conclusion:'甲晚到',nextStep:'甲后续'}));
  assert.throws(()=>s.store.ledger.source.run({commandId:oldCommand,activityId:origin.activity_id},()=>s.engine.schedules.check('alice',second.id,{conclusion:'串任务',nextStep:''})),/当前定时执行/);
  finish(s.store,oldCommand,'failed');assert.equal(s.store.scheduleRun('alice',a.id).status,'incomplete');assert.equal(s.store.scheduleRun('alice',b.id).status,'running');
  const published=s.store.ledger.source.run({commandId:oldCommand,activityId:origin.activity_id},()=>s.store.insertMessage('alice','assistant','甲的晚到消息',[],{source:worker.id}));
  assert.equal(s.store.get<{command_id:string}>('SELECT command_id FROM activity_publications WHERE message_id=?',published)!.command_id,oldCommand);
  const details=s.engine.schedules.execution('alice',a.id);assert.match(details.output,new RegExp(oldCommand));assert.doesNotMatch(details.output,new RegExp(newCommand));
 }finally{s.close();}
});

test('进展仅来自真实同owner定时上下文；晚到旧run不会覆盖新run进展',async()=>{
 const s=setup();try{
  const schedule=s.engine.schedules.create('alice',{title:'核对',instruction:'核对',cron:'*/10 * * * *'},start);
  await s.engine.schedules.tick(new Date(+start+600000));await s.engine.schedules.wait();const first=s.engine.schedules.runs('alice',schedule.id)[0];finish(s.store,first.command_id!);
  await s.engine.schedules.tick(new Date(+start+1200000));await s.engine.schedules.wait();const next=s.engine.schedules.runs('alice',schedule.id)[0];
  const save=(commandId:string,conclusion:string)=>s.store.ledger.source.run({commandId,activityId:s.store.ledger.run(commandId)!.activity_id},()=>s.engine.schedules.check('alice',schedule.id,{conclusion,nextStep:'继续'}));
  save(next.command_id!,'新进展');save(first.command_id!,'旧进展');assert.equal(s.engine.schedules.get('alice',schedule.id).progress!.conclusion,'新进展');
  const fake=s.store.command('alice',s.store.main('alice').id,'user',{content:'普通资料',contextAttachments:[{id:'other-source',data:{runId:first.id,scheduleId:schedule.id},content:'不是定时执行'}]});
  assert.throws(()=>save(fake,'伪造进展'),/当前定时执行/);
 }finally{s.close();}
});

test('内部等待、quiet不留用户记录；恢复checking不重复行；同任务在途延后且到期续开仍触发',async()=>{
 const s=setup();try{
  const hidden=s.engine.schedules.create('alice',{title:'内部等待',instruction:'继续',dueAt:new Date(+start+600000).toISOString()},start,'internal');
  await s.engine.schedules.tick(new Date(+start+600000));await s.engine.schedules.wait();assert.equal(s.store.messages('alice').length,0);assert.equal(s.engine.schedules.list('alice',true).length,0);assert.ok(s.engine.schedules.runs('alice',hidden.id)[0].command_id);
  const user=s.engine.schedules.create('alice',{title:'用户任务',instruction:'检查',cron:'*/10 * * * *'},start);
  await s.engine.schedules.tick(new Date(+start+600000));await s.engine.schedules.wait();const run=s.engine.schedules.runs('alice',user.id)[0];
  await s.engine.schedules.tick(new Date(+start+1200000));await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('alice',user.id).length,1);
  s.engine.schedules.recoverChecks();await s.engine.schedules.wait();assert.equal(s.store.messages('alice').length,1);
  finish(s.store,run.command_id!);const later=new Date(+start+8*86400000);s.engine.schedules.update('alice',user.id,{action:'renew'},later);await s.engine.schedules.tick(new Date(+later+600000));await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('alice',user.id).length,2);
 }finally{s.close();}
});


test('用户定时执行启动失败仍留未完成记录，内部等待失败不进入时间线',async()=>{
 const s=setup();try{
  const task=s.engine.delegation.delegate('alice',{title:'已停止工作',instruction:'处理'});
  const worker=s.store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  s.store.setTask('alice',task.id,'stopped');
  for(const audience of ['user','internal'] as const){const schedule=s.engine.schedules.create('alice',{title:audience,instruction:'继续',recipientConversationId:worker.id,dueAt:new Date(+start+600000).toISOString()},start,audience);await s.engine.schedules.tick(new Date(+start+600000));await s.engine.schedules.wait();assert.equal(s.engine.schedules.runs('alice',schedule.id)[0].status,'failed');}
  const messages=s.store.messages('alice');assert.equal(messages.length,1);assert.equal(messages[0].scheduleRun!.runs[0].status,'incomplete');assert.match(messages[0].scheduleRun!.runs[0].error!,/停止/);
 }finally{s.close();}
});

test('终态矩阵只按同owner同run的明确继续边取代前驱，保留独立失败',async()=>{
 const cases:[string,string|null,'resume'|'answer'|'quote'|'other-run'|'other-owner'|'none',string][]=[
  ...['pending','running','waiting','waiting_for_input','steered'].map(status=>[status,null,'none','running'] as [string,null,'none',string]),
  ['completed',null,'none','completed'],['failed',null,'none','incomplete'],['interrupted',null,'none','incomplete'],['unknown',null,'none','incomplete'],['resumed',null,'none','incomplete'],['merged',null,'none','incomplete'],
  ['interrupted','pending','resume','running'],['interrupted','completed','resume','completed'],['interrupted','failed','resume','incomplete'],['interrupted','interrupted','resume','incomplete'],['interrupted','unknown','resume','incomplete'],
  ['resumed','pending','answer','running'],['resumed','completed','answer','completed'],['resumed','failed','answer','incomplete'],
  ['resumed','completed','quote','incomplete'],['interrupted','completed','quote','incomplete'],['failed','completed','resume','incomplete'],
  ['interrupted','completed','other-run','incomplete'],['interrupted','completed','other-owner','incomplete'],
 ];
 for(const [before,after,edge,expected] of cases){const s=setup();try{
  const schedule=s.engine.schedules.create('alice',{title:'状态核对',instruction:'核对',cron:'*/10 * * * *'},start);await s.engine.schedules.tick(new Date(+start+600000));await s.engine.schedules.wait();
  const run=s.engine.schedules.runs('alice',schedule.id)[0],main=s.store.main('alice');finish(s.store,run.command_id!,before);
  if(after){let owner='alice';if(edge==='other-owner'){owner='bob';s.store.saveUser({id:owner,name:owner,avatar:null},'token');}
   const native=edge==='answer'||edge==='quote';const next=s.store.command(owner,s.store.main(owner).id,native?(edge==='answer'?'answer':'user'):'instruction',{content:'继续',...(native?{questionCommandId:run.command_id}:{resumedFrom:run.command_id})});
   if(edge==='other-run')s.store.run('UPDATE activity_runs SET schedule_run_id=? WHERE command_id=?','another-run',next);
   finish(s.store,next,after);
   if(edge==='resume')s.store.run('UPDATE schedule_runs SET command_id=? WHERE id=?',next,run.id);
  }
  assert.equal(s.store.scheduleRun('alice',run.id).status,expected,`${before}/${after}/${edge}`);
  assert.deepEqual(s.store.snapshot('alice').messages,s.store.messages('alice',Number.MAX_SAFE_INTEGER));
 }finally{s.close();}}
 const s=setup();try{
  const schedule=s.engine.schedules.create('alice',{title:'多次继续',instruction:'核对',cron:'*/10 * * * *'},start);await s.engine.schedules.tick(new Date(+start+600000));await s.engine.schedules.wait();
  const run=s.engine.schedules.runs('alice',schedule.id)[0],main=s.store.main('alice');finish(s.store,run.command_id!,'interrupted');
  const second=s.store.command('alice',main.id,'instruction',{content:'第一次继续',resumedFrom:run.command_id});finish(s.store,second,'interrupted');
  const third=s.store.command('alice',main.id,'instruction',{content:'第二次继续',resumedFrom:run.command_id,contextAttachments:[{id:'pa:background-resume',content:'继续',data:{commandId:second}}]});finish(s.store,third);s.store.run('UPDATE schedule_runs SET command_id=? WHERE id=?',third,run.id);
  assert.equal(s.store.scheduleRun('alice',run.id).status,'completed');
  const task=s.store.ledger.source.run({commandId:third,activityId:s.store.ledger.run(third)!.activity_id},()=>s.engine.delegation.delegate('alice',{title:'独立失败分支',instruction:'检查'}));
  const worker=s.store.get<{command_id:string}>('SELECT command_id FROM activity_runs WHERE task_id=?',task.id)!;finish(s.store,worker.command_id,'failed');
  assert.equal(s.store.scheduleRun('alice',run.id).status,'incomplete','显式继续不能掩盖另一个独立失败分支');
 }finally{s.close();}
});

test('每日检查间隔不会把用户一次或周期任务永远困在免打扰窗口',async()=>{
 const s=setup();try{
  s.engine.attention.configure(1440);s.engine.attention.save('alice',{quietStart:'00:00',quietEnd:'08:00'});
  const created=new Date('2026-11-11T16:00:00Z'),due=new Date('2026-11-11T17:00:00Z'),allowed=new Date('2026-11-12T00:00:00Z');
  const once=s.engine.schedules.create('alice',{title:'一次提醒',instruction:'提醒',dueAt:due.toISOString()},created);
  const recurring=s.engine.schedules.create('alice',{title:'每日核对',instruction:'核对',cron:'0 1 * * *'},created);
  await s.engine.schedules.tick(due);await s.engine.schedules.wait();
  for(const schedule of [once,recurring]){assert.equal(s.engine.schedules.get('alice',schedule.id).next_at,allowed.toISOString());assert.equal(s.engine.schedules.runs('alice',schedule.id).length,0);}
  await s.engine.schedules.tick(allowed);await s.engine.schedules.wait();
  for(const schedule of [once,recurring])assert.equal(s.engine.schedules.runs('alice',schedule.id).length,1);
  const current=s.engine.schedules.get('alice',recurring.id);assert.equal(current.cron,recurring.cron);assert.equal(current.expires_at,recurring.expires_at);
  assert.equal(s.engine.schedules.get('alice',once.id).next_at,null);
  // A running occurrence still uses the configured interval, then avoids quiet hours.
  await s.engine.schedules.tick(new Date('2026-11-12T17:00:00Z'));await s.engine.schedules.wait();
  assert.equal(s.engine.schedules.get('alice',recurring.id).next_at,'2026-11-14T00:00:00.000Z');
 }finally{s.close();}
});

test('免打扰下一允许时刻复用原时区，跨午夜/日间窗口/秒边界与全天允许一致',()=>{
 const s=setup();try{
  const cases:[string,string,string,string][]=[
   ['22:00','08:00','2026-11-12T15:12:34.567Z','2026-11-13T00:00:00.000Z'],
   ['22:00','08:00','2026-11-12T23:59:59.999Z','2026-11-13T00:00:00.000Z'],
   ['09:00','12:00','2026-11-12T02:15:34.567Z','2026-11-12T04:00:00.000Z'],
   ['00:00','08:00','2026-11-12T00:00:00.000Z','2026-11-12T00:00:00.000Z'],
   ['08:00','08:00','2026-11-12T00:12:34.567Z','2026-11-12T00:12:34.567Z'],
  ];
  for(const [quietStart,quietEnd,at,expected] of cases){s.engine.attention.save('alice',{quietStart,quietEnd});const next=s.engine.attention.nextAllowed('alice',Date.parse(at));assert.equal(new Date(next).toISOString(),expected);assert.equal(s.engine.attention.allowed('alice',next),true);}
 }finally{s.close();}
});

test('分页定时记录批量复用同一投影且不读取普通消息或其他用户',async()=>{
 const s=setup();try{
  const schedule=s.engine.schedules.create('alice',{title:'历史执行',instruction:'核对',cron:'*/10 * * * *'},start);await s.engine.schedules.tick(new Date(+start+600000));await s.engine.schedules.wait();
  const record=s.store.messages('alice')[0];const normal=s.store.insertMessage('alice','assistant','普通消息',[]);s.store.saveUser({id:'bob',name:'Bob',avatar:null},'token');const other=s.store.insertMessage('bob','assistant','别人的消息',[]);
  const run=s.engine.schedules.runs('alice',schedule.id)[0];finish(s.store,run.command_id!,'failed');
  const {createRouter}=await import('../server/router.js');const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  const rows=await caller.schedules.records({ids:[record.id,normal,other]});assert.equal(rows.length,1);assert.equal(rows[0].id,record.id);assert.equal(rows[0].scheduleRun!.runs[0].status,'incomplete');assert.deepEqual(rows[0],s.store.messages('alice')[0]);
  const summary=s.engine.schedules.runs('alice',schedule.id)[0];assert.equal('snapshot' in summary,false);assert.equal('script' in summary,false);assert.equal('output' in summary,false);
 }finally{s.close();}
});
