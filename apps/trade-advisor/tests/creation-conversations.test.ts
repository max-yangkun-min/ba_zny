import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {V2Store} from '../server/v2-store.js';
import {StrategyService} from '../server/strategies/service.js';
import {CreationConversations} from '../server/strategies/conversations.js';
import {ResearchService} from '../server/research/service.js';
import {MarketService} from '../server/market/service.js';
import {ResearchRuntime} from '../server/ba/runtime.js';
import {ControlledBA} from './helpers/research-ba.js';
import {researchDefinition} from '../server/ba/research-session.js';
async function until(check:()=>boolean){for(let i=0;i<150;i++){if(check())return;await new Promise(r=>setTimeout(r,30));}assert.fail('Creation did not reach expected state');}
test('creation clarifies, edits actual files, continues the same BA session, publishes immutable versions and remains private',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'creation-conversation-')),store=new Store(directory);await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});const owner=(await store.login('admin','test-password-123')).record,other=await store.createUser(owner,{username:'other',password:'test-password-123'}),auth=new V2Store(store,directory);store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(owner.id,'https://controlled.invalid',auth.encrypt('controlled-token'),'controlled-user',auth.epoch(owner.id));
 const strategies=new StrategyService(store,directory),research=new ResearchService(store,strategies),market=new MarketService(store,directory,[]),remote=new ControlledBA(),runtime=new ResearchRuntime(store,auth,research,strategies,market,()=>remote.client()),conversations=new CreationConversations(store,auth,strategies,research,runtime);
 try{
  const c=await conversations.open(owner.id,{intent:'寻找趋势回踩机会，先问我口径',requestId:'create-conversation'});assert.equal((await conversations.open(owner.id,{intent:'寻找趋势回踩机会，先问我口径',requestId:'create-conversation'})).id,c.id);await assert.rejects(conversations.open(owner.id,{intent:'另一个意图',requestId:'create-conversation'}),/已用于其他/);assert.throws(()=>conversations.get(other.id,c.id),/不存在/);
  const first=await conversations.send(owner.id,c.id,{message:'请先确认趋势口径',requestId:'creation-first'});runtime.pump();await until(()=>remote.uniqueExecutions===1);const sessionId=research.get(owner.id,first.id).sessionId!;
  await assert.rejects(conversations.send(owner.id,c.id,{message:'另发一轮',requestId:'concurrent-turn'}),/上一轮/);
  const definition=researchDefinition(await strategies.get(owner.id,c.draftId),research.get(owner.id,first.id),{id:'controlled-source',url:'https://controlled.invalid',capability:'controlled'});assert.match(JSON.stringify(definition.solution),/自然语言反馈迭代/);assert.match(JSON.stringify(definition.solution),/outcome:discussion 后结束本轮/);
  await remote.call(sessionId,'send_user_message',{kind:'progress',text:'已读取当前草稿，正在梳理可讨论的条件。',blocks:[],requestId:'creation-progress-first'});
  await remote.call(sessionId,'send_user_message',{kind:'question',text:'请选择趋势判断口径。',blocks:[{type:'choices',question:'趋势如何判断？',multiple:false,options:['均线排列','突破新高']}],requestId:'clarification'});
  await remote.call(sessionId,'submit_research',{summary:'已提出澄清问题',outcome:'discussion',artifacts:[],datasetIds:[],requestId:'creation-result'});remote.end(sessionId);await until(()=>research.get(owner.id,first.id).status==='completed');
  assert.deepEqual(conversations.get(owner.id,c.id).turns[0].messages.map(m=>m.kind),['progress','question']);
  const second=await conversations.send(owner.id,c.id,{message:'采用均线排列，用20日窗口',requestId:'creation-second'});runtime.pump();await until(()=>remote.uniqueExecutions===2);assert.equal(remote.creates,1);assert.equal(research.get(owner.id,second.id).sessionId,sessionId);assert.equal(research.get(owner.id,second.id).status,'running');
  runtime.cancel(owner.id,first.id);assert.equal(remote.stops,0);assert.equal(remote.sessions.get(sessionId).status,'running');
  const draft=await strategies.get(owner.id,c.draftId),manifest={...draft.manifest,name:'均线观察',flow:['读取日K','比较趋势','形成报告'],inputSchema:{type:'object',properties:{window:{type:'integer',default:20,minimum:1}}}};
  await remote.call(sessionId,'save_strategy',{id:draft.id,expectedRevision:draft.revision,files:[{path:'SKILL.md',content:'# 均线观察\n比较20日均线与价格，缺资料则说明。'},{path:'strategy.json',content:JSON.stringify(manifest)}],requestId:'save-actual-package'});
  await remote.call(sessionId,'send_user_message',{kind:'reply',text:'实际草稿已更新，可以检查文件与参数表单。',blocks:[],requestId:'creation-reply'});
  await remote.call(sessionId,'submit_research',{summary:'策略包已更新',outcome:'strategy_updated',artifacts:[],datasetIds:[],requestId:'creation-result'});remote.end(sessionId);await until(()=>research.get(owner.id,second.id).status==='completed');
  const current=await strategies.get(owner.id,c.draftId);assert.equal(current.manifest.name,'均线观察');assert.equal(current.files.length,2);const version=await strategies.publish(owner.id,current.id,current.revision,'publish-created-package');assert.equal(version.version,1);assert.equal(version.hash,current.hash);assert.equal(conversations.get(owner.id,c.id).turns.length,2);assert.equal(auth.quota(owner.id).used,0);assert.equal(auth.quota(owner.id).pending,0);
  await assert.rejects(strategies.get(other.id,version.id),/不存在/);assert.equal((await conversations.send(owner.id,c.id,{message:'采用均线排列，用20日窗口',requestId:'creation-second'})).id,second.id);
 }finally{await runtime.close();await market.close();store.close();await rm(directory,{recursive:true,force:true});}
});
