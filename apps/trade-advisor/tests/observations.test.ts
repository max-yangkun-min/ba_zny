import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {V2Store} from '../server/v2-store.js';
import {StrategyService} from '../server/strategies/service.js';
import {ResearchService} from '../server/research/service.js';
import {MarketService} from '../server/market/service.js';
import {ResearchRuntime} from '../server/ba/runtime.js';
import {ObservationService} from '../server/observations/service.js';
import {ControlledBA} from './helpers/research-ba.js';
async function until(check:()=>boolean){for(let i=0;i<100;i++){if(check())return;await new Promise(r=>setTimeout(r,30));}assert.fail('Observation condition not reached');}
async function setup(){const directory=await mkdtemp(join(tmpdir(),'observations-')),store=new Store(directory);await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});const owner=(await store.login('admin','test-password-123')).record,other=await store.createUser(owner,{username:'other',password:'test-password-123'}),auth=new V2Store(store,directory);store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(owner.id,'https://controlled.invalid',auth.encrypt('controlled-token'),'controlled-user',auth.epoch(owner.id));
 const strategies=new StrategyService(store,directory),research=new ResearchService(store,strategies),market=new MarketService(store,directory,[{id:'baostock',capabilities:['calendar'],query:async q=>({source:'Controlled calendar',rows:[{date:q.params.start}],marketTime:String(q.params.start),fetchedAt:new Date().toISOString(),adjustment:null,classification:null,classificationVersion:null,availableAt:null,availableAtEvidence:null,pointInTimeVerified:false,missing:[],sdkInvocations:0})}]),remote=new ControlledBA(),runtime=new ResearchRuntime(store,auth,research,strategies,market,()=>remote.client());
 const draft=await strategies.save(owner.id,{files:[{path:'SKILL.md',content:'# 受控观察\n根据冻结输入研究'},{path:'strategy.json',content:JSON.stringify({format:1,name:'观察样例',description:'隔离测试',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['markdown']})}]});const version=await strategies.publish(owner.id,draft.id,draft.revision,'publish-observation');let time=new Date('2026-09-01T14:30:00+08:00');const services:ObservationService[]=[];const service=()=>{const s=new ObservationService(store,auth,strategies,market,research,runtime,()=>time);services.push(s);return s;};
 return {store,auth,owner,other,research,market,remote,runtime,service,time:(next:string)=>{time=new Date(next);},body:(requestId:string)=>({versionId:version.id,input:{},model:'deepseek-4.1-flash',time:'14:30',enabled:true,requestId}),close:async()=>{for(const s of services)await s.close();await runtime.close();await market.close();store.close();await rm(directory,{recursive:true,force:true});}};
}
test('browser-independent observation survives service restart, runs once and delivers one private notification',async()=>{
 const f=await setup();try{const first=f.service(),o=await first.save(f.owner.id,f.body('create-observation'));assert.equal((await first.save(f.owner.id,f.body('create-observation'))).id,o.id);
   await first.pump();const tick=first.history(f.owner.id,o.id)[0] as any;assert.equal(tick.state,'started');assert.equal(f.auth.quota(f.owner.id).pending,1);await first.close();
   const second=f.service();await second.pump();assert.equal(f.research.list(f.owner.id).length,1);f.runtime.pump();await until(()=>f.remote.uniqueExecutions===1);const id=f.research.get(f.owner.id,tick.run_id).sessionId!;
   await f.remote.call(id,'submit_research',{summary:'观察无推荐',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'observation-submit'});f.remote.end(id);await until(()=>f.research.get(f.owner.id,tick.run_id).status==='completed');
   await second.pump();await second.pump();assert.equal(second.notifications(f.owner.id).length,1);assert.equal(second.notifications(f.other.id).length,0);assert.equal(f.auth.quota(f.owner.id).used,1);
   const notice=second.notifications(f.owner.id)[0];assert.throws(()=>second.read(f.other.id,notice.id),/不存在/);second.read(f.owner.id,notice.id);assert.equal(second.notifications(f.owner.id)[0].read,true);assert.throws(()=>second.history(f.other.id,o.id),/不存在/);
 }finally{await f.close();}
});
test('missed schedules skip, paused observations never run and version changes are explicit',async()=>{
 const f=await setup();try{const s=f.service(),o=await s.save(f.owner.id,f.body('create-missed'));f.time('2026-09-01T14:31:00+08:00');await s.pump();assert.equal((s.history(f.owner.id,o.id)[0] as any).state,'skipped');assert.equal(f.research.list(f.owner.id).length,0);assert.equal(f.auth.quota(f.owner.id).pending,0);
  const paused=await s.save(f.owner.id,{...f.body('pause-observation'),enabled:false,expectedRevision:o.revision},o.id);f.time('2026-09-02T14:30:00+08:00');await s.pump();assert.equal(s.history(f.owner.id,o.id).length,1);
  await assert.rejects(s.save(f.owner.id,{...f.body('stale-observation'),expectedRevision:o.revision},o.id),/已修改/);await s.save(f.owner.id,{...f.body('resume-observation'),expectedRevision:paused.revision},o.id);await s.pump();assert.equal((s.history(f.owner.id,o.id)[0] as any).state,'started');assert.equal(f.research.list(f.owner.id).length,1);
 }finally{await f.close();}
});
test('delivery failure retries independently without rerunning research or charging quota twice',async()=>{
 const f=await setup();try{const s=f.service(),o=await s.save(f.owner.id,f.body('create-delivery'));await s.pump();const tick=s.history(f.owner.id,o.id)[0] as any;f.runtime.pump();await until(()=>f.remote.uniqueExecutions===1);const id=f.research.get(f.owner.id,tick.run_id).sessionId!;await f.remote.call(id,'submit_research',{summary:'已保存观察结论',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'delivery-result'});f.remote.end(id);await until(()=>f.research.get(f.owner.id,tick.run_id).status==='completed');
  f.store.db.exec("CREATE TRIGGER controlled_delivery_failure BEFORE INSERT ON research_notifications BEGIN SELECT RAISE(ABORT,'controlled failure'); END");await s.pump();assert.equal((s.history(f.owner.id,o.id)[0] as any).delivery,'failed');f.store.db.exec('DROP TRIGGER controlled_delivery_failure');s.retry(f.owner.id,tick.id);await s.pump();await s.pump();assert.equal(s.notifications(f.owner.id).length,1);assert.equal(f.remote.uniqueExecutions,1);assert.equal(f.auth.quota(f.owner.id).used,1);
 }finally{await f.close();}
});

test('explicit execution retry keeps the original snapshot and reserves quota once for the new attempt',async()=>{
 const f=await setup();try{const s=f.service(),o=await s.save(f.owner.id,f.body('retry-observation'));await s.pump();const tick=s.history(f.owner.id,o.id)[0] as any;
  f.runtime.cancel(f.owner.id,tick.run_id);await s.pump();assert.equal(f.auth.quota(f.owner.id).pending,0);
  await s.save(f.owner.id,{...f.body('modify-observation'),input:{changed:true},expectedRevision:o.revision},o.id);
  await assert.rejects(s.retryExecution(f.other.id,tick.id,'foreign-attempt'),/不存在/);
  const attempt=await s.retryExecution(f.owner.id,tick.id,'manual-attempt');assert.deepEqual(attempt.input,{});assert.equal((await s.retryExecution(f.owner.id,tick.id,'manual-attempt')).id,attempt.id);assert.equal(f.auth.quota(f.owner.id).pending,1);
  await assert.rejects(s.retryExecution(f.owner.id,tick.id,'another-attempt'),/只能单独重试/);
  f.runtime.pump();await until(()=>!!f.research.get(f.owner.id,attempt.id).sessionId);const session=f.research.get(f.owner.id,attempt.id).sessionId!;
  await f.remote.call(session,'submit_research',{summary:'重试完成',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'retry-completion'});f.remote.end(session);await until(()=>f.research.get(f.owner.id,attempt.id).status==='completed');await s.pump();assert.equal(f.auth.quota(f.owner.id).used,1);assert.equal(s.notifications(f.owner.id).length,1);
 }finally{await f.close();}
});

test('weekly observation retains original conditions through execution and retry, and rejects a foreign original research',async()=>{
 const f=await setup();try{
   const s=f.service(),original=await f.research.create(f.owner.id,{versionId:f.body('original').versionId,input:{},model:'deepseek-4.1-flash',kind:'trial',requestId:'original-research'});
   f.research.bind(f.owner.id,original.id,'original-session');
   f.research.submit({owner:f.owner.id,researchId:original.id,sessionId:'original-session',assertActive:()=>{}},{summary:'原条件：趋势持续',outcome:'analysis',artifacts:[],datasetIds:[],requestId:'original-delivery'});f.research.finish(f.owner.id,original.id);
   const origin={originalResearchId:original.id,objects:['600000.SH'],conditions:'MA20高于MA60',goal:'核验是否转弱'};
   await assert.rejects(s.save(f.other.id,{...f.body('foreign-origin'),frequency:'weekly',origin}),/不存在/);
   const observation=await s.save(f.owner.id,{...f.body('weekly-original'),frequency:'weekly',origin});
   // Tuesday is not the first session in this controlled calendar week.
   await s.pump();assert.equal(f.research.list(f.owner.id).length,1);
   f.time('2026-09-07T14:30:00+08:00');await s.pump();const tick=s.history(f.owner.id,observation.id)[0] as any;
   assert.equal(tick.state,'started');assert.deepEqual(f.research.get(f.owner.id,tick.run_id).observation,origin);
   f.runtime.pump();await until(()=>f.remote.uniqueExecutions===1);const session=f.research.get(f.owner.id,tick.run_id).sessionId!;
   const context=await f.remote.call(session,'read_research_context',{});assert.deepEqual((context.structuredContent as any).research.observation,origin);
   const source=await f.remote.call(session,'read_original_research',{});assert.equal((source.structuredContent as any).original.delivery.summary,'原条件：趋势持续');
   f.runtime.cancel(f.owner.id,tick.run_id);await s.pump();
   const retry=await s.retryExecution(f.owner.id,tick.id,'retry-weekly-original');assert.deepEqual(retry.observation,origin);
   const changed=await s.save(f.owner.id,{...f.body('edit-weekly-original'),frequency:'daily',time:'15:00',origin:{...origin,conditions:'新观察条件'},expectedRevision:observation.revision},observation.id);
   assert.equal(changed.frequency,'daily');assert.equal(changed.time,'15:00');assert.equal(changed.origin?.conditions,'新观察条件');
   assert.equal(f.research.get(f.owner.id,retry.id).observation?.conditions,'MA20高于MA60');
 }finally{await f.close();}
});
