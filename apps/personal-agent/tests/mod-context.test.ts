import { inputModContext } from '../server/mod-store.js';
import type {ContextAttachment} from '@blade-hq/agent-client';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { NaiveDelegation } from '../server/delegation.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

test('persistent request freezes Mod selection, rejects changed retry and clears current Context', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pa-mod-context-'));
  const config = testConfig({ dataDir: directory }); const store = new Store(directory, config);
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  const engine = new Engine(store, config); engine.wake = () => {};
  try {
    const caller = createRouter(engine).createCaller({ owner: 'alice', engine });
    const instance = crypto.randomUUID();
    const map = store.mods.create('alice', { name: '地图', layout: 'columns', theme: 'light', instances: [{ id: instance, component: 'map', version: 1, title: '地图', config: {} }] });
    const input = { requestId: crypto.randomUUID(), content: '分析这些点', attachments: [], mod: { id: map.id, revision: 1, states: { [instance]: { selected: ['p1','p2'] } } } };
    await caller.send(input);
    const command = () => store.get<{ payload: string }>("SELECT payload FROM commands WHERE json_extract(payload,'$.messageId')=?", input.requestId)!;
    const frozen = command().payload;
    const source = JSON.parse(frozen).contextAttachments;
    assert.ok(source.some((c:ContextAttachment)=>c.id==='pa-message-device'),'device Context is retained');
    const modSource=source.find((c:ContextAttachment)=>c.id==='pa:input-interface');
    const commandRow = store.get<{id:string}>("SELECT id FROM commands WHERE json_extract(payload,'$.messageId')=?",input.requestId)!;
    const activity = store.ledger.run(commandRow.id)!;
    const delegation = new NaiveDelegation(store,()=>{});
    const task = store.ledger.source.run({commandId:commandRow.id,activityId:activity.activity_id},()=>delegation.delegate('alice',{title:'分析点',instruction:'分析选中对象'}));
    const workerCommand = store.get<{payload:string}>("SELECT c.payload FROM commands c JOIN conversations v ON v.id=c.conversation_id WHERE v.task_id=?",task.id)!;
    assert.deepEqual(new Map(JSON.parse(workerCommand.payload).contextAttachments.map((c:ContextAttachment)=>[c.id,c])),new Map([...source.filter((c:ContextAttachment)=>c.id!=='pa:input-interface'), inputModContext(source)!].map((c:ContextAttachment)=>[c.id,c])),'delegation retains frozen UI, time and device contexts');
    const scheduled = store.ledger.source.run({commandId:commandRow.id,activityId:activity.activity_id},()=>engine.schedules.create('alice',{title:'地图检查',instruction:'查看原地图',cron:'0 * * * *'}));
    assert.deepEqual(store.mods.scheduleContext('alice',scheduled.id),[inputModContext(source)]);
    store.run('DELETE FROM schedules WHERE id=?',scheduled.id);
    assert.deepEqual(store.mods.scheduleContext('alice',scheduled.id),[],'source cleanup cascades with schedule deletion');


    assert.deepEqual(modSource.data.states[instance].selected, ['p1','p2']);
    assert.equal(store.messages('alice').find(m=>m.id===input.requestId)?.sourceMod?.name,'地图');
    assert.equal(store.ledger.summaries('alice').find(a=>a.id===activity.activity_id)?.sourceMod?.name,'地图');
    store.mods.update('alice', map.id, 1, { ...map.config, name: '已修改' });
    await caller.send(input);
    assert.equal(command().payload, frozen, 'lost ACK retry does not re-read changed configuration');
    await assert.rejects(caller.send({ ...input, mod: { ...input.mod, states: {} } }), /不能变更 Mod/);
    await caller.send({ requestId: crypto.randomUUID(), content: '回到默认界面', attachments: [] });
    const next = store.all<{ payload: string }>("SELECT payload FROM commands WHERE kind='user' ORDER BY rowid DESC LIMIT 1")[0];
    assert.equal(JSON.parse(next.payload).contextAttachments.find((c:ContextAttachment)=>c.id==='pa:input-interface').data.mod, null);
    assert.throws(() => store.mods.context('alice', { id: map.id, revision: 2, states: { wrong: 'state' } }), /不存在的面板/);
  } finally { engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});


test('long panels send bounded Context and retain complete original visible state across revisions', async () => {
  const directory=mkdtempSync(join(tmpdir(),'pa-mod-long-'));
  const config=testConfig({dataDir:directory});const store=new Store(directory,config);
  store.saveUser({id:'alice',name:'Alice',avatar:null},'token');
  const engine=new Engine(store,config);engine.wake=()=>{};
  try {
    const caller=createRouter(engine).createCaller({owner:'alice',engine});
    const a=crypto.randomUUID(),b=crypto.randomUUID();
    const mod=store.mods.create('alice',{name:'双便笺',layout:'columns',theme:'light',instances:[a,b].map(id=>({id,component:'notes',version:1,title:'便笺',config:{original:true}}))});
    const requestId=crypto.randomUUID(),states={[a]:{text:'甲'.repeat(13000)+'原始A'},[b]:{text:'乙'.repeat(13000)+'原始B'}};
    const input={requestId,content:'核对末尾',attachments:[],mod:{id:mod.id,revision:1,states}};
    await caller.send(input);
    const command=store.get<{payload:string}>("SELECT payload FROM commands WHERE json_extract(payload,'$.messageId')=?",requestId)!;
    const source=JSON.parse(command.payload).contextAttachments.find((c:ContextAttachment)=>c.id==='pa:input-interface');
    assert.ok(source.content.length<64000);assert.ok(Buffer.byteLength(JSON.stringify(source))<256000);
    assert.equal(source.data.stateRequestId,requestId);assert.equal(source.data.states[a],undefined);
    store.mods.update('alice',mod.id,1,{...mod.config,instances:[]});
    assert.deepEqual(store.mods.frozenPanel('alice',requestId,a).state,states[a]);
    assert.deepEqual(store.mods.frozenPanel('alice',requestId,a).instance.config,{original:true});
    assert.throws(()=>store.mods.frozenPanel('bob',requestId,a),/无权访问/);
    await caller.send(input);
    const visible=store.mods.context('alice',{id:mod.id,revision:2,states:{}});
    assert.equal(visible.data?.stateRequestId,undefined);
    const other=store.mods.create('alice',mod.config);
    const hidden=store.mods.context('alice',{id:other.id,revision:1,states,view:{hidden:[b],order:[],sizes:{},expanded:false}});
    assert.equal((hidden.data?.states as Record<string,unknown>)[b],undefined);
    assert.deepEqual((hidden.data?.states as Record<string,unknown>)[a],states[a]);
  } finally {engine.close();store.close();rmSync(directory,{recursive:true,force:true});}
});
