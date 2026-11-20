import { interfaceContext } from '../server/interface-context.js';
import {freezeInputTime, INPUT_TIME_CONTEXT_ID} from '../server/input-time.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {testConfig} from './support.js';
for(const role of ['main'] as const)test(`${role} 委派保留实际用户原话，内部实现建议独立表达`,()=>{
 const dir=mkdtempSync(join(tmpdir(),'pa-user-source-'));
 const config=testConfig({dataDir:dir});
 const store=new Store(dir,config);
 const engine=new Engine(store,config);engine.wake=()=>{};
 try{
  store.saveUser({id:'alice',name:'Alice',avatar:null},'token');const main=store.main('alice');
  const content='给我一个开支小本，关掉再打开也别丢。';const messageId=store.insertMessage('alice','user',content,[]);
  const time={id:INPUT_TIME_CONTEXT_ID,label:'旧版时间输入',content:'保存的输入日期',data:{...freezeInputTime('Asia/Shanghai','2026-11-02T16:05:00.000Z')}};
  const instance=crypto.randomUUID();
  const map=store.mods.create('alice',{name:'原地图',layout:'columns',theme:'light',instances:[{id:instance,component:'map',version:1,title:'地图',config:{}}]});
  const mod=store.mods.context('alice',{id:map.id,revision:1,states:{[instance]:{selected:['a','b']}}});
  const device=interfaceContext(store,'alice',{modContext:mod,source:{id:'source',label:'来源',content:'用户的电脑',data:{messageSource:'desktop',hostname:'ORIGINAL-PC',os:'windows',arch:'amd64'}}});
  const commandId=store.command('alice',main.id,'user',{messageId,content,contextAttachments:[time,device]});store.ledger.prepare(commandId,'request-original');const source=store.ledger.bind(main.id,'execution-original','request-original');
  store.mods.update('alice',map.id,1,{...map.config,name:'已改变的地图'});
  store.ledger.source.run(source,()=>{
   const recipient=main;
   const task=engine.delegation.delegate('alice',{title:'做个小本',instruction:'内部建议：可以考虑本地保存。',requesterConversationId:recipient.id,contextAttachments:[{id:'pa:user-request',label:'内部材料',content:'内部草稿不能冒充用户原话'},{...time,content:'错误的日期'}]});
   const worker=store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;const payload=JSON.parse(store.get<{payload:string}>('SELECT payload FROM commands WHERE conversation_id=?',worker.id)!.payload);
   assert.equal(payload.receivedAt,'2026-11-02T16:05:00.000Z');assert.equal(payload.timeZone,'Asia/Shanghai');assert.equal(payload.contextAttachments.some((x:{id:string})=>x.id===INPUT_TIME_CONTEXT_ID),false);assert.deepEqual(payload.contextAttachments.find((x:{id:string})=>x.id==='pa:input-interface'),device);
   assert.equal(payload.content,'内部建议：可以考虑本地保存。');assert.equal(payload.contextAttachments.filter((x:{id:string})=>x.id==='pa:user-request').length,1);assert.equal(payload.contextAttachments.find((x:{id:string})=>x.id==='pa:user-request').content,content);
   assert.equal(payload.contextAttachments.find((x:{id:string})=>x.id==='pa:user-request').data.messageId,messageId);
   assert.ok(!payload.contextAttachments.some((x:{id:string})=>x.id==='pa:whiteboard'));
  });
  const background=store.command('alice',main.id,'instruction',{content:'后台检查'});store.ledger.prepare(background,'request-background');const later=store.ledger.bind(main.id,'execution-background','request-background');
  store.ledger.source.run(later,()=>{const task=engine.delegation.delegate('alice',{title:'背景检查',instruction:'检查现有工作'});const worker=store.get<{id:string}>('SELECT id FROM conversations WHERE task_id=?',task.id)!;const payload=JSON.parse(store.get<{payload:string}>('SELECT payload FROM commands WHERE conversation_id=?',worker.id)!.payload);assert.ok(!payload.contextAttachments?.some((x:{id:string})=>x.id==='pa:user-request'),'后台工作不能把上一条用户话当作本次来源');});
 }finally{engine.close();store.close();rmSync(dir,{recursive:true,force:true});}
});

test('委派的在途任务仍可按本人查询，不依赖当前事项Context',()=>{
 const dir=mkdtempSync(join(tmpdir(),'pa-managed-work-'));
 const config=testConfig({dataDir:dir});
 const store=new Store(dir,config);
 const engine=new Engine(store,config);engine.wake=()=>{};
 try{
  for(const id of ['alice','bob'])store.saveUser({id,name:id,avatar:null},'token');
  const main=store.main('alice');
  const own=engine.delegation.delegate('alice',{title:'原布局工作',instruction:'左账右聊'});
  const other=engine.delegation.delegate('alice',{title:'目标材料',instruction:'准备材料',requesterConversationId:main.id});
  const bob=engine.delegation.delegate('bob',{title:'Bob 私事',instruction:'处理'});
  assert.ok(store.tasks('alice').some(task=>task.id===other.id));
  assert.ok(!store.tasks('alice').some(task=>task.id===bob.id));
  engine.delegation.stop('alice',own.id);assert.equal(store.task('alice',own.id)?.status,'stopping');
 }finally{engine.close();store.close();rmSync(dir,{recursive:true,force:true});}
});
