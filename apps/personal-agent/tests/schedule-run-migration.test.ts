import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {backfillScheduleRuns} from '../server/schedule-run-migration.js';
import {testConfig} from './support.js';

test('旧委派按命令回执和冻结代次迁移，递推明确回执/恢复；共享活动、歧义和跨owner不猜归属',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'pa-run-upgrade-'));let store=new Store(directory,{baUrl:'http://ba.test'});let engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
 try{
  for(const id of ['alice','bob'])store.saveUser({id,name:id,avatar:null},'token');
  const main=store.main('alice'),schedule=engine.schedules.create('alice',{title:'旧定时任务',instruction:'执行',cron:'0 9 * * *'});
  let occurrence=0;
  function root(owner='alice',commandId?:string){const ownSchedule=owner==='alice'?schedule:engine.schedules.create(owner,{title:'另一用户',instruction:'执行',cron:'0 9 * * *'});const run=crypto.randomUUID();const command=commandId??store.command(owner,store.main(owner).id,'instruction',{content:'定时工作'});store.run("INSERT INTO schedule_runs(id,owner,schedule_id,scheduled_at,script,status,command_id) VALUES(?,?,?,?,'','dispatched',?)",run,owner,ownSchedule.id,new Date(Date.parse('2026-11-12T02:00:00Z')+(occurrence++)*60000).toISOString(),command);return {run,command};}
  const source=root(),activity=store.ledger.run(source.command)!.activity_id;
  const task=engine.delegation.delegate('alice',{title:'原worker',instruction:'旧委派'});
  const worker=store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
  const generation1=store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',worker.id)!.id;
  // Old tool receipts freeze generation; current task status/generation is irrelevant.
  store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)',main.id,`${source.command}:delegate-old`,'delegate_task','digest',JSON.stringify({task:{id:task.id,generation:1}}));
  engine.delegation.append('alice',task.id,'独立新输入',[],activity);
  const generation2=store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1',worker.id)!.id;
  const receipt=store.command('alice',main.id,'result',{activityId:activity,content:'旧worker结果',contextAttachments:[{id:generation1,content:'完成',data:{commandId:generation1}}]});
  const resumed=store.command('alice',main.id,'instruction',{activityId:activity,content:'技术恢复',resumedFrom:receipt});
  const task2=engine.delegation.delegate('alice',{title:'回执后继续',instruction:'继续'}),worker2=store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task2.id)!;
  const continued=store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',worker2.id)!.id;
  store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)',main.id,`${receipt}:delegate-next`,'delegate_task','digest',JSON.stringify({task:{id:task2.id,generation:1}}));
  const ambiguous=root();root('alice',ambiguous.command);
  const ambiguousTask=engine.delegation.delegate('alice',{title:'旧共享worker',instruction:'继续原工作'}),ambiguousWorker=store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',ambiguousTask.id)!;
  const ambiguousWork=store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',ambiguousWorker.id)!.id;
  store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)',main.id,`${ambiguous.command}:shared-delegate`,'delegate_task','digest',JSON.stringify({task:{id:ambiguousTask.id,generation:1}}));
  const ambiguousChild=store.command('alice',main.id,'result',{content:'旧共享执行结果',contextAttachments:[{id:ambiguous.command,content:'结果',data:{commandId:ambiguous.command}}]});
  const bobTask=engine.delegation.delegate('bob',{title:'Bob工作',instruction:'处理'}),bobWorker=store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',bobTask.id)!;
  const bobCommand=store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',bobWorker.id)!.id;
  store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)',main.id,`${source.command}:foreign-task`,'delegate_task','digest',JSON.stringify({task:{id:bobTask.id,generation:1}}));
  const bobRoot=root('bob');
  const foreignContext=store.command('alice',main.id,'instruction',{content:'无效来源',contextAttachments:[{id:`schedule:${bobRoot.run}`,content:'资料',data:{runId:bobRoot.run,scheduleId:store.get<{schedule_id:string}>('SELECT schedule_id FROM schedule_runs WHERE id=?',bobRoot.run)!.schedule_id}}]});
  // Previous version had no schedule field and did not forward schedule Context.
  store.db.exec('DROP INDEX activity_schedule_run; ALTER TABLE activity_runs DROP COLUMN schedule_run_id');
  engine.close();store.close();store=new Store(directory,{baUrl:'http://ba.test'});engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
  const bound=(id:string)=>store.get<{schedule_run_id:string|null}>('SELECT schedule_run_id FROM activity_runs WHERE command_id=?',id)!.schedule_run_id;
  for(const id of [source.command,generation1,receipt,resumed,continued])assert.equal(bound(id),source.run);
  for(const id of [generation2,ambiguous.command,ambiguousChild,ambiguousWork,bobCommand,foreignContext])assert.equal(bound(id),null);
  assert.equal(bound(bobRoot.command),bobRoot.run);assert.equal(store.taskRecipient('alice',task.id),main.id,'在途worker仍回原管家');
  assert.equal(store.messages('alice').length,0,'不补造旧时间线记录');
  assert.equal(engine.schedules.run('alice',ambiguous.run).status,'shared','旧共享记录明确说明，既不伪造完成也不永远显示执行中');
  assert.equal(store.taskRecipient('alice',ambiguousTask.id),main.id);
  assert.equal(store.task('alice',ambiguousTask.id)!.status,'queued','歧义不取消已有工作');
  assert.equal(backfillScheduleRuns(store).changes,0,'只填缺口，重跑不全量重写');
  store.run("UPDATE activity_runs SET status='completed' WHERE schedule_run_id=?",source.run);
  store.run("UPDATE activity_runs SET status='running' WHERE command_id=?",generation1);
  const before=store.get<{n:number}>('SELECT count(*) n FROM schedule_runs WHERE schedule_id=?',schedule.id)!.n;
  await engine.schedules.tick(new Date(schedule.next_at!));await engine.schedules.wait();
  assert.equal(store.get<{n:number}>('SELECT count(*) n FROM schedule_runs WHERE schedule_id=?',schedule.id)!.n,before,'旧根已结束、worker在途仍延后下一次执行');
  assert.equal(store.all('PRAGMA foreign_key_check').length,0);
 }finally{engine.close();store.close();rmSync(directory,{recursive:true,force:true});}
});
