import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { testConfig } from './support.js';

// Recreate the immediately preceding goal schema, including the circular FKs.
function previousSchema(store: Store) {
  store.db.exec(`CREATE TABLE goals(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),title TEXT NOT NULL,description TEXT NOT NULL,deadline TEXT,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,continuation TEXT,summary TEXT,summary_updated_at TEXT,summary_event_sequence INTEGER REFERENCES goal_events(sequence) ON DELETE SET NULL);
    CREATE TABLE goal_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL REFERENCES users(id),goal_id TEXT NOT NULL REFERENCES goals(id),kind TEXT NOT NULL,origin TEXT NOT NULL,actor TEXT NOT NULL,conversation_id TEXT,summary TEXT NOT NULL,before_snapshot TEXT,after_snapshot TEXT,refs TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE goal_actions(id TEXT PRIMARY KEY,owner TEXT NOT NULL REFERENCES users(id),goal_id TEXT NOT NULL REFERENCES goals(id),observation_sequence INTEGER REFERENCES goal_events(sequence),instruction TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',summary TEXT NOT NULL DEFAULT '',refs TEXT NOT NULL DEFAULT '{}',event_sequence INTEGER REFERENCES goal_events(sequence),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE goal_action_tasks(owner TEXT NOT NULL REFERENCES users(id),action_id TEXT NOT NULL REFERENCES goal_actions(id),task_id TEXT NOT NULL REFERENCES tasks(id),generation INTEGER NOT NULL,message_after INTEGER NOT NULL,snapshot TEXT NOT NULL,PRIMARY KEY(task_id,generation));
    ALTER TABLE tasks ADD COLUMN goal_id TEXT REFERENCES goals(id);
    DROP TABLE ui_events;
    CREATE TABLE ui_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL REFERENCES users(id),summary TEXT,goal_event INTEGER UNIQUE REFERENCES goal_events(sequence),mod_operation INTEGER UNIQUE REFERENCES mod_operations(id),created_at TEXT NOT NULL);
    ALTER TABLE schedules DROP COLUMN audience; ALTER TABLE schedules DROP COLUMN progress; ALTER TABLE schedules DROP COLUMN adjusted_at;`);
}

test('空库无目标表，界面事件和外键正常，重启不重建旧机制', () => {
  const directory = mkdtempSync(join(tmpdir(),'pa-schedule-new-'));
  let store = new Store(directory,{baUrl:'http://ba.test'});
  try {
    store.saveUser({id:'alice',name:'Alice',avatar:null},'token');
    store.uiEvents.change('alice','新建工作',()=>{});
    store.close();store=new Store(directory,{baUrl:'http://ba.test'});
    assert.equal(store.get('SELECT name FROM sqlite_master WHERE name=\'goals\''),undefined);
    assert.equal(store.all('PRAGMA foreign_key_check').length,0);
    assert.equal(store.uiEvents.read('alice',{offset:0,limit:10}).events?.length,1);
  } finally {store.close();rmSync(directory,{recursive:true,force:true});}
});

test('旧库迁移事务保留在途worker与checking fallback，重复启动不重建或补跑', async () => {
  const directory = mkdtempSync(join(tmpdir(),'pa-schedule-old-'));
  let store = new Store(directory,{baUrl:'http://ba.test'});
  let engine = new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
  try {
    store.saveUser({id:'alice',name:'Alice',avatar:null},'token');
    const main=store.main('alice');
    const task=engine.delegation.delegate('alice',{title:'在途工作',instruction:'继续处理'});
    const worker=store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;
    store.command('alice',main.id,'user',{content:'按我的时区',timeZone:'America/New_York'});
    const fallback=engine.schedules.create('alice',{title:'目标后续检查',instruction:'核对结果',dueAt:new Date(Date.now()+60000).toISOString()},new Date(),'internal');
    const own=engine.schedules.create('alice',{title:'用户一次任务',instruction:'提醒',dueAt:new Date(Date.now()+60000).toISOString()});
    const periodic=engine.schedules.create('alice',{title:'worker用户周期',instruction:'用户要求每天整理',cron:'0 9 * * *',recipientConversationId:worker.id,workRefs:{taskId:task.id}});
    const once=engine.schedules.create('alice',{title:'worker用户一次任务',instruction:'明天提醒',dueAt:new Date(Date.now()+60000).toISOString(),recipientConversationId:worker.id,workRefs:{taskId:task.id}});
    const mainWait=engine.schedules.create('alice',{title:'管家内部等待',instruction:'稍后继续',dueAt:new Date(Date.now()+60000).toISOString()});
    const unknownWorker=engine.schedules.create('alice',{title:'无证据worker等待',instruction:'等待',dueAt:new Date(Date.now()+60000).toISOString(),recipientConversationId:worker.id});
    for(const schedule of [periodic,once])store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)',worker.id,`${task.id}:create:${schedule.id}`,'schedule_create','digest',JSON.stringify({schedule:{id:schedule.id}}));
    store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)',main.id,'main-wait','schedule_wait','digest',JSON.stringify({schedule:{id:mainWait.id}}));
    store.saveUser({id:'bob',name:'Bob',avatar:null},'token');
    store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)',store.main('bob').id,'foreign-evidence','schedule_create','digest',JSON.stringify({schedule:{id:unknownWorker.id}}));
    previousSchema(store);
    const stamp=new Date().toISOString();
    for(const [id,status] of [['active','active'],['paused','paused'],['done','completed'],['archived','archived']]) store.run('INSERT INTO goals(id,owner,title,description,deadline,status,created_at,updated_at,continuation) VALUES(?,\'alice\',?,\'完整要求\',\'2027-01-01\',?,?,?,?)',id,id,status,stamp,stamp,JSON.stringify({conclusion:'已完成初稿',nextStep:'核对数据',checkedAt:stamp}));
    store.run("INSERT INTO goal_events(owner,goal_id,kind,origin,actor,summary,refs,created_at) VALUES('alice','active','change','user','user','创建','{}',?)",stamp);
    store.run("UPDATE goals SET summary_event_sequence=1 WHERE id='active'");
    store.run("INSERT INTO ui_events(owner,summary,goal_event,created_at) VALUES('alice',NULL,1,?)",stamp);
    store.run("INSERT INTO ui_events(owner,summary,created_at) VALUES('alice','保留的界面操作',?)",stamp);
    store.run("INSERT INTO goal_events(owner,goal_id,kind,origin,actor,summary,refs,created_at) VALUES('alice','active','change','user','user','更新','{}',?)",stamp);
    store.run("INSERT INTO ui_events(owner,summary,goal_event,created_at) VALUES('alice',NULL,2,?)",stamp);
    store.run("INSERT INTO goal_actions(id,owner,goal_id,instruction,created_at,updated_at) VALUES('action','alice','active','核对',?,?)",stamp,stamp);
    store.run("INSERT INTO goal_action_tasks VALUES('alice','action',?,1,0,'{}')",task.id);
    store.run("UPDATE tasks SET goal_id='active',status='running' WHERE id=?",task.id);
    store.run("UPDATE schedules SET workRefs=? WHERE id=?",JSON.stringify({goalId:'active',fallback:true}),fallback.id);
    store.run("INSERT INTO schedule_runs(id,owner,schedule_id,scheduled_at,script,snapshot) VALUES('checking','alice',?,?,'',?)",fallback.id,stamp,JSON.stringify({...fallback,workRefs:{goalId:'active',fallback:true}}));
    store.run('INSERT INTO event_subscriptions VALUES(?,?,?,1)','subscription','alice',JSON.stringify({recipientConversationId:main.id,sourceRef:'反馈',workRefs:{goalId:'active',taskId:task.id},condition:{},enabled:true}));
    const originalCommand=store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=?',worker.id)!.id;
    engine.close();store.close();store=new Store(directory,{baUrl:'http://ba.test'});
    engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
    const migrated=engine.schedules.list('alice',true);assert.equal(migrated.length,5);
    const active=engine.schedules.get('alice',migrated.find(s=>s.title==='active')!.id);
    assert.equal(active.timezone,'America/New_York');assert.equal(active.cron,'0 9 * * *');assert.ok(active.next_at!>stamp);assert.equal(active.progress?.conclusion,'已完成初稿');assert.match(active.instruction,/完整要求.*\n截止日期/s);
    assert.equal(engine.schedules.get('alice',migrated.find(s=>s.title==='paused')!.id).next_at,null);
    assert.equal(engine.schedules.get('alice',own.id).audience,'user');
    for(const id of [periodic.id,once.id])assert.equal(engine.schedules.get('alice',id).audience,'user','真实创建工具证据优先于worker默认');
    for(const id of [mainWait.id,unknownWorker.id])assert.equal(engine.schedules.get('alice',id).audience,'internal','明确等待/无证据默认及跨owner隔离');
    assert.equal(engine.schedules.get('alice',fallback.id).deleted,1);
    assert.equal(store.task('alice',task.id)?.status,'running');assert.ok(store.get('SELECT id FROM commands WHERE id=?',originalCommand));
    assert.deepEqual(engine.events.list('alice')[0].workRefs,{taskId:task.id});
    assert.equal(store.uiEvents.read('alice',{offset:0,limit:10}).events?.length,1);
    assert.equal(store.all('PRAGMA foreign_key_check').length,0);
    store.uiEvents.change('alice','迁移后的操作',()=>{});
    assert.equal(store.get<{sequence:number}>("SELECT sequence FROM ui_events WHERE summary='迁移后的操作'")!.sequence,4,'删除目标事件仍保留已冻结的环境游标高水位');
    engine.schedules.recoverChecks();await engine.schedules.wait();
    const recovered=engine.schedules.run('alice','checking');assert.ok(recovered.command_id);assert.equal(store.messages('alice').length,0);
    const ids=engine.schedules.list('alice').map(s=>s.id);
    engine.close();store.close();store=new Store(directory,{baUrl:'http://ba.test'});engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
    assert.deepEqual(engine.schedules.list('alice').map(s=>s.id),ids);
    assert.equal(store.get<{n:number}>('SELECT count(*) n FROM schedule_runs')!.n,1);
    assert.equal(store.all('PRAGMA foreign_key_check').length,0);
    assert.equal(engine.schedules.run('alice','checking').command_id,recovered.command_id);
  } finally {engine.close();store.close();rmSync(directory,{recursive:true,force:true});}
});
