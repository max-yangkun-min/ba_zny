import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { testConfig } from './support.js';

function setup(){const dir=mkdtempSync(join(tmpdir(),'pa-watchdog-'));const store=new Store(dir,testConfig({dataDir:dir}));store.saveUser({id:'alice',name:'Alice',avatar:null},'token');const engine=new Engine(store,testConfig({dataDir:dir}));engine.wake=()=>{};return {store,engine,close(){engine.close();store.close();rmSync(dir,{recursive:true,force:true});}};}

test('巡检不复制SDK投递恢复，原冻结输入与正常等待不误报',()=>{
 const s=setup();try{
  const main=s.store.main('alice');const commandId=s.store.command('alice',main.id,'user',{content:'整理报告',prepared:{requestId:'original-input'}});
  s.store.ledger.prepare(commandId,'original-input');s.store.run("UPDATE commands SET status='pending' WHERE id=?",commandId);
  const frozen=s.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',commandId)!.payload;
  assert.equal(s.engine.watchdog.inspect().length,0);s.engine.watchdog.inspect();
  assert.equal(s.engine.watchdog.records('alice').length,0);
  assert.equal(s.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',commandId)!.payload,frozen);
  s.store.run("UPDATE commands SET status='sent' WHERE id=?",commandId);s.engine.watchdog.inspect();
  assert.equal(s.engine.watchdog.records('alice').length,0,'ACK 不是新的投递恢复生命周期');
  s.store.ledger.bind(main.id,'original-execution','original-input');
  s.engine.watchdog.inspect();assert.equal(s.engine.watchdog.records('alice').length,0);
  s.store.run("UPDATE activity_runs SET status='waiting_for_input' WHERE command_id=?",commandId);
  assert.equal(s.engine.watchdog.inspect().length,0);
  s.engine.watchdog.connection(main,false);s.engine.watchdog.connection(main,true);
  assert.equal(s.engine.watchdog.records('alice')[0].data.result,'observed');
  assert.equal(s.engine.watchdog.records('bob').length,0);
 }finally{s.close();}
});

test('重启遗留的检查按原快照恢复给原负责人，不重复执行未知脚本',async()=>{
 const s=setup();try{
  const at=new Date('2026-10-01T00:00:00Z');const due=new Date(+at+3600000);
  const schedule=s.engine.schedules.create('alice',{title:'检查发票',instruction:'核对新增发票后继续',dueAt:due.toISOString(),script:'sensitive-check'},at);
  s.store.run('INSERT INTO schedule_runs(id,owner,schedule_id,scheduled_at,script,snapshot) VALUES(?,?,?,?,?,?)','orphan-run','alice',schedule.id,due.toISOString(),schedule.script,JSON.stringify(schedule));
  s.store.run('UPDATE schedules SET next_at=NULL WHERE id=?',schedule.id);
  s.engine.blade.client=()=>{throw new Error('不能再次执行原脚本');};
  s.engine.schedules.recoverChecks();s.engine.schedules.recoverChecks();await s.engine.schedules.wait();
  const run=s.engine.schedules.run('alice','orphan-run');assert.ok(run.command_id);assert.match(run.error??'',/待核对/);
  const command=s.store.get<{conversation_id:string;payload:string}>('SELECT * FROM commands WHERE id=?',run.command_id!)!;
  assert.equal(command.conversation_id,s.store.main('alice').id);assert.match(command.payload,/原脚本未重复执行/);
  s.engine.schedules.recoverChecks();await s.engine.schedules.wait();
  assert.equal(s.store.all('SELECT * FROM commands').length,1);
 }finally{s.close();}
});

test('其他用户超过 50 条同时到期的计划时仍能看到本人的计划', () => {
  const s = setup();
  try {
    s.store.saveUser({ id: 'bob', name: 'Bob', avatar: null }, 'token');
    const now = new Date('2026-10-01T00:00:00Z');
    const dueAt = '2026-10-01T01:00:00.000Z';
    const input = { title: '检查发票', instruction: '核对发票', dueAt };
    for (let index = 0; index < 51; index++) s.engine.schedules.create('alice', input, now);
    const recipientConversationId = s.store.main('bob').id;
    const add = () => s.engine.schedules.create('bob', { ...input, recipientConversationId }, now).id;
    const ids = [add(), add()].sort();
    s.store.run("UPDATE schedules SET expires_at=? WHERE owner='bob'", now.toISOString());
    s.store.run('UPDATE schedules SET enabled=0 WHERE id=?', add());
    s.store.run('UPDATE schedules SET deleted=1 WHERE id=?', add());
    s.store.run('UPDATE schedules SET dueAt=NULL,expires_at=? WHERE id=?', now.toISOString(), add());
    assert.equal(s.engine.watchdog.inspect(Date.parse(dueAt)).length, 50);
    assert.deepEqual(s.engine.watchdog.inspect(Date.parse(dueAt), 'bob').map(f => f.evidenceRefs),
      ids.map(scheduleId => ({ scheduleId, scheduledAt: dueAt, conversationId: recipientConversationId })));
  } finally { s.close(); }
});
