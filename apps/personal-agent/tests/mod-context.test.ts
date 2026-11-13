import { snapshotContextAttachments } from '../../../web/packages/agent-client/src/schemas/context-attachments.js';
import { readExecutionContext, frozenInputAttachments } from '../server/execution-context.js';
import { inputModContext } from '../server/mod-store.js';
import type {ContextAttachment} from '@blade-hq/agent-client';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type CommandRow } from '../server/store.js';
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
    assert.ok(source.some((c:ContextAttachment)=>c.id==='pa:input-interface' && c.data?.messageSource==='web'),'input source is retained');
    const modSource=source.find((c:ContextAttachment)=>c.id==='pa:input-interface');
    const commandRow = store.get<{id:string}>("SELECT id FROM commands WHERE json_extract(payload,'$.messageId')=?",input.requestId)!;
    const activity = store.ledger.run(commandRow.id)!;
    const delegation = new NaiveDelegation(store,()=>{});
    const task = store.ledger.source.run({commandId:commandRow.id,activityId:activity.activity_id},()=>delegation.delegate('alice',{title:'分析点',instruction:'分析选中对象'}));
    const workerCommand = store.get<{payload:string}>("SELECT c.payload FROM commands c JOIN conversations v ON v.id=c.conversation_id WHERE v.task_id=?",task.id)!;
    assert.deepEqual(new Map(JSON.parse(workerCommand.payload).contextAttachments.map((c:ContextAttachment)=>[c.id,c])),new Map([...source].map((c:ContextAttachment)=>[c.id,c])),'delegation retains frozen UI, time and device contexts');
    const scheduled = store.ledger.source.run({commandId:commandRow.id,activityId:activity.activity_id},()=>engine.schedules.create('alice',{title:'地图检查',instruction:'查看原地图',cron:'0 * * * *'}));
    assert.deepEqual(store.mods.scheduleContext('alice',scheduled.id),[inputModContext(source)]);
    const scheduledSnapshot = store.mods.scheduleContext('alice',scheduled.id)[0];
    const due = new Date(); due.setUTCDate(due.getUTCDate() + 1); due.setUTCHours(2, 0, 0, 0);
    store.run('UPDATE schedules SET next_at=? WHERE id=?', due.toISOString(), scheduled.id);
    await engine.schedules.tick(due);
    const scheduledCommand = store.get<CommandRow>('SELECT c.* FROM commands c JOIN schedule_runs r ON r.command_id=c.id WHERE r.schedule_id=?', scheduled.id)!;
    assert.ok(scheduledCommand, 'real scheduled dispatch persisted its frozen source');
    const scheduledActivity = store.ledger.run(scheduledCommand.id)!;
    const scheduledTask = store.ledger.source.run({ commandId: scheduledCommand.id, activityId: scheduledActivity.activity_id }, () => {
      const next = delegation.delegate('alice', { title: '定时地图核查', instruction: '使用原地图' });
      delegation.append('alice', next.id, '继续原选择');
      return next;
    });
    const scheduledWorker = store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',scheduledTask.id)!;
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'scheduled-worker', scheduledWorker.id);
    for (const next of store.all<CommandRow>('SELECT * FROM commands WHERE conversation_id=?',scheduledWorker.id)) {
      assert.deepEqual(JSON.parse(next.payload).contextAttachments.find((item:ContextAttachment)=>item.id==='pa-mod'),scheduledSnapshot);
      const business = await readExecutionContext(store, engine.schedules, store.conversation(scheduledWorker.id)!, {commandId:next.id}, {sessionId:'scheduled-worker',requestId:next.id,signal:new AbortController().signal});
      assert.match(business.find(item=>item.id==='pa:interface-business-data')!.content,/revision: 1/);
    }

    const firstScheduled = store.all<CommandRow>('SELECT * FROM commands WHERE conversation_id=?',scheduledWorker.id).at(-1)!;
    const panelB=crypto.randomUUID(), requestB=crypto.randomUUID();
    const modB=store.mods.create('alice',{name:'新地图B',layout:'columns',theme:'light',instances:[{id:panelB,component:'map',version:1,title:'B',config:{}}]});
    await caller.send({requestId:requestB,content:'改用新地图',attachments:[],mod:{id:modB.id,revision:1,states:{[panelB]:{selected:['B']}}}});
    const userB=store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?",requestB)!;
    store.ledger.source.run({commandId:userB.id,activityId:store.ledger.run(userB.id)!.activity_id},()=>delegation.append('alice',scheduledTask.id,'使用新地图B'));
    const appendedB=store.all<CommandRow>('SELECT * FROM commands WHERE conversation_id=?',scheduledWorker.id).at(-1)!;
    store.run("UPDATE activity_runs SET status='completed' WHERE schedule_run_id IN (SELECT id FROM schedule_runs WHERE command_id=?)",scheduledCommand.id);
    const dueAgain=new Date(+due+3600000);
    store.run('UPDATE schedules SET next_at=? WHERE id=?',dueAgain.toISOString(),scheduled.id);
    await engine.schedules.tick(dueAgain);
    const nextScheduled=store.get<CommandRow>('SELECT c.* FROM commands c JOIN schedule_runs r ON r.command_id=c.id WHERE r.schedule_id=? ORDER BY r.scheduled_at DESC LIMIT 1',scheduled.id)!;
    assert.notEqual(nextScheduled.id,scheduledCommand.id);
    store.ledger.source.run({commandId:nextScheduled.id,activityId:store.ledger.run(nextScheduled.id)!.activity_id},()=>delegation.append('alice',scheduledTask.id,'继续原定时地图A'));
    const appendedA=store.all<CommandRow>('SELECT * FROM commands WHERE conversation_id=?',scheduledWorker.id).at(-1)!;
    for (const [next, expectedMod, excludedMod] of [[firstScheduled,map.id,modB.id],[appendedB,modB.id,map.id],[appendedA,map.id,modB.id]] as const) {
      const raw=JSON.parse(next.payload).contextAttachments;
      const outgoing=frozenInputAttachments(store.conversation(scheduledWorker.id)!,raw);
      assert.doesNotThrow(()=>snapshotContextAttachments(outgoing));
      const active=outgoing.filter(item=>item.id==='pa:input-interface'&&item.action!=='remove');
      assert.equal(active.length,1);
      assert.ok(active[0].content.includes(expectedMod));
      assert.equal(active[0].content.includes(excludedMod),false);
      assert.equal(outgoing.find(item=>item.id==='pa-mod')?.action,'remove');
    }
    const mixedRaw=[scheduledSnapshot,...JSON.parse(appendedB.payload).contextAttachments];
    const mixed=frozenInputAttachments(store.conversation(scheduledWorker.id)!,mixedRaw);
    assert.equal((inputModContext(mixedRaw)?.data?.mod as {id:string}).id,modB.id,'business tools use the same source priority');
    assert.ok(mixed.find(item=>item.id==='pa:input-interface')!.content.includes(modB.id),'actual unified input wins over a scheduled snapshot');
    const removedRaw:ContextAttachment[]=[scheduledSnapshot,{id:'pa:input-interface',label:'输入来源',content:'',action:'remove'}];
    const removed=frozenInputAttachments(store.conversation(scheduledWorker.id)!,removedRaw);
    assert.equal(inputModContext(removedRaw),undefined,'business tools also honor an explicit removal');
    assert.equal(removed.find(item=>item.id==='pa:input-interface')?.action,'remove','explicit removal also wins');

    const cleanup = store.ledger.source.run({commandId:commandRow.id,activityId:activity.activity_id},()=>engine.schedules.create('alice',{title:'待清理的安排',instruction:'核对',cron:'0 * * * *'}));
    store.run('DELETE FROM schedules WHERE id=?',cleanup.id);
    assert.deepEqual(store.mods.scheduleContext('alice',cleanup.id),[],'source cleanup cascades with schedule deletion');


    assert.deepEqual(modSource.data.states[instance].selected, ['p1','p2']);
    assert.equal(store.messages('alice').find(m=>m.id===input.requestId)?.sourceMod?.name,'地图');
    assert.equal(store.ledger.summaries('alice').find(a=>a.id===activity.activity_id)?.sourceMod?.name,'地图');
    store.mods.update('alice', map.id, 1, { ...map.config, name: '已修改' });
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', 'source-ba', store.main('alice').id);
    const originalCommand = store.get<CommandRow>('SELECT * FROM commands WHERE id=?', commandRow.id)!;
    const currentMain = store.conversation(originalCommand.conversation_id)!;
    const dynamic = await readExecutionContext(store, engine.schedules, currentMain, { commandId: originalCommand.id }, { sessionId: 'source-ba', requestId: originalCommand.id, signal: new AbortController().signal });
    assert.equal(dynamic.some(item => item.id === 'pa:input-interface'), false);
    assert.match(dynamic.find(item => item.id === 'pa:interface-business-data')!.content, /revision: 1/);
    const outbound = frozenInputAttachments(currentMain, source).find(item => item.id === 'pa:input-interface')!;
    assert.equal(outbound.content, modSource.content);
    assert.equal(outbound.data, undefined);
    assert.match(outbound.content, /instances:/);
    assert.match(outbound.content, /config:/);
    assert.match(outbound.content, /view:/);
    assert.match(outbound.content, /states:/);
    assert.match(outbound.content, /p1/);
    assert.deepEqual(source.find((item:ContextAttachment)=>item.id==='pa:input-interface').data, modSource.data);
    const background = store.command('alice', currentMain.id, 'instruction', { content: '后台继续核对' });
    const backgroundDynamic = await readExecutionContext(store, engine.schedules, currentMain, { commandId: background }, { sessionId: 'source-ba', requestId: background, signal: new AbortController().signal });
    assert.equal(backgroundDynamic.find(item => item.id === 'pa:interface-business-data')?.action, 'remove');
    assert.equal(backgroundDynamic.some(item => item.id === 'pa:input-interface'), false);
    const backgroundFrozen = frozenInputAttachments(currentMain);
    assert.equal(backgroundFrozen.find(item => item.id === 'pa:input-interface')?.action, 'remove');
    assert.equal(backgroundFrozen.find(item => item.id === 'pa-message-device')?.action, 'remove');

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
    const a=crypto.randomUUID();
    const b=crypto.randomUUID();
    const mod=store.mods.create('alice',{name:'双便笺',layout:'columns',theme:'light',instances:[a,b].map(id=>({id,component:'notes',version:1,title:'便笺',config:{original:true}}))});
    const requestId=crypto.randomUUID();
    const states={[a]:{text:`${'甲'.repeat(13000)}原始A`},[b]:{text:`${'乙'.repeat(13000)}原始B`}};
    const input={requestId,content:'核对末尾',attachments:[],mod:{id:mod.id,revision:1,states}};
    await caller.send(input);
    const command=store.get<{payload:string}>("SELECT payload FROM commands WHERE json_extract(payload,'$.messageId')=?",requestId)!;
    const source=JSON.parse(command.payload).contextAttachments.find((c:ContextAttachment)=>c.id==='pa:input-interface');
    assert.ok(source.content.length<64000);assert.ok(Buffer.byteLength(JSON.stringify(source))<256000);
    assert.equal(source.data.stateRequestId,requestId);assert.equal(source.data.states[a],undefined);
    const outgoing=frozenInputAttachments(store.main('alice'),[source])[0];
    assert.equal(outgoing.data,undefined);assert.match(outgoing.content,new RegExp(requestId));assert.match(outgoing.content,/deferredInstances:/);assert.match(outgoing.content,/configDeferred: true/);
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
    const mapPanel=crypto.randomUUID(), smallPanel=crypto.randomUUID(), mapRequest=crypto.randomUUID();
    const coordinateMap=store.mods.create('alice',{name:'坐标图',layout:'columns',theme:'light',instances:[{id:mapPanel,component:'map',version:1,title:'坐标',config:{}},{id:smallPanel,component:'map',version:1,title:'补充坐标',config:{}}]});
    const coordinates={points:Array.from({length:2000},()=>[1,2])};
    const smallState={pairs:Array.from({length:50},()=>[1,2]),note:'中文第一行\n第二行😀'};
    assert.ok(JSON.stringify(smallState).length<500);
    assert.ok(JSON.stringify(coordinates).length<24000, 'valid compact JSON can expand when rendered');
    await caller.send({requestId:mapRequest,content:'核对全部坐标',attachments:[],mod:{id:coordinateMap.id,revision:1,states:{[mapPanel]:coordinates,[smallPanel]:smallState}}});
    const mapCommand=store.get<{payload:string}>("SELECT payload FROM commands WHERE json_extract(payload,'$.messageId')=?",mapRequest)!;
    const mapContexts=JSON.parse(mapCommand.payload).contextAttachments;
    assert.doesNotThrow(()=>snapshotContextAttachments(frozenInputAttachments(store.main('alice'),mapContexts)));
    assert.equal(mapContexts.find((item:ContextAttachment)=>item.id==='pa:input-interface').data.stateRequestId,mapRequest);
    assert.equal(mapContexts.find((item:ContextAttachment)=>item.id==='pa:input-interface').data.states[smallPanel],undefined);
    assert.deepEqual(store.mods.frozenPanel('alice',mapRequest,mapPanel).state,coordinates);
    assert.deepEqual(store.mods.frozenPanel('alice',mapRequest,smallPanel).state,smallState);

  } finally {engine.close();store.close();rmSync(directory,{recursive:true,force:true});}
});
