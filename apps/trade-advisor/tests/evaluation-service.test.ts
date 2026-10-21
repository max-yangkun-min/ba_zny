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
import {EvaluationService} from '../server/evaluation/service.js';
import {ControlledBA} from './helpers/research-ba.js';
import type {MarketProvider,ProviderResult} from '../providers/gateway.js';
import type {MarketQuery} from '../shared/market.js';
const days=['2026-09-01','2026-09-02','2026-09-03','2026-09-04'];
const code='600000.SH';
async function until(check:()=>boolean){for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,30));}assert.fail('Evaluation did not reach expected state');}
async function setup(verified=true){const directory=await mkdtemp(join(tmpdir(),'evaluation-service-')),store=new Store(directory);await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});const owner=(await store.login('admin','test-password-123')).record,other=await store.createUser(owner,{username:'other',password:'test-password-123'}),auth=new V2Store(store,directory);
  store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(owner.id,'https://controlled.invalid',auth.encrypt('controlled-token'),'controlled-user',auth.epoch(owner.id));
  let upstream=0;
  const provider=(id:MarketProvider['id'],capabilities:MarketProvider['capabilities']):MarketProvider=>({id,capabilities,query:async(q:MarketQuery):Promise<ProviderResult>=>{
    upstream++;let rows:any[]=[];if(q.capability==='calendar')rows=days.map(date=>({date}));
    if(q.capability==='industries')rows=[{code:'801010.SI',name:'受控行业',classification:'sw'}];
    if(q.capability==='members')rows=[{code,name:'受控证券',industry_code:'801010.SI',industry_name:'受控行业',classification:'sw',effectiveFrom:days[0],effectiveTo:null}];
    if(q.capability==='daily')rows=(q.params.codes as string[]).flatMap(code=>days.map((date,i)=>({code,date,open:10,close:10+i,high:14,low:9,volume:1000,amount:10000,limit_up:20,limit_down:5,tradestatus:'1',listedAt:'2010-01-01',delistedAt:null,availableAt:date+'T18:00:00+08:00',availableAtEvidence:'controlled-archive-receipt'})));
    return {source:'Controlled '+id,rows,marketTime:days.at(-1)!,fetchedAt:new Date().toISOString(),adjustment:q.capability==='daily'?'none':null,classification:q.capability==='members'?'sw':null,classificationVersion:q.capability==='members'?'2021':null,availableAt:'2026-08-31T12:00:00+08:00',availableAtEvidence:'controlled-archive-receipt',pointInTimeVerified:verified,missing:[],sdkInvocations:0};
  }});
  const market=new MarketService(store,directory,[provider('baostock',['daily','calendar']),provider('sw',['industries','members']),provider('cninfo',['corporate_actions'])]),strategies=new StrategyService(store,directory),research=new ResearchService(store,strategies),remote=new ControlledBA(),runtime=new ResearchRuntime(store,auth,research,strategies,market,()=>remote.client()),evaluation=new EvaluationService(store,auth,strategies,market,research,runtime);
  const draft=await strategies.save(owner.id,{files:[{path:'SKILL.md',content:'# 历史研究\n按冻结截点形成决策表。'},{path:'strategy.json',content:JSON.stringify({format:1,name:'受控历史研究',description:'只用于测试',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['table']})}]});const version=await strategies.publish(owner.id,draft.id,draft.revision,'publish-history');
  const actor={owner:owner.id,credential:'controlled',assertActive:()=>{auth.actor(owner.id);}},range={start:days[0],end:days.at(-1)!};
  await market.query(actor,{capability:'calendar',source:'baostock',params:range});await market.query(actor,{capability:'members',source:'sw',params:{names:['受控行业']}});await market.query(actor,{capability:'daily',source:'baostock',params:{...range,codes:[code,'000300.SH']}});await market.query(actor,{capability:'corporate_actions',source:'cninfo',params:{...range,code}});
  const request={versionId:version.id,input:{},...range,scope:{classification:'sw',version:'2021',industries:['801010.SI']},assumptions:{entry:'open',holdDays:2,position:60,cost:0.2,benchmark:'000300.SH',adjustment:'point-in-time'}};
  return {store,auth,owner,other,market,strategies,research,remote,runtime,evaluation,request,upstream:()=>upstream,close:async()=>{await evaluation.close();await runtime.close();await market.close();store.close();await rm(directory,{recursive:true,force:true});}};
}
test('historical preflight rejects unproven sources without models, quota or a backtest task',async()=>{
  const f=await setup(false);try{const report=await f.evaluation.preflight(f.owner.id,f.request);assert.equal(report.ready,false);assert(report.issues.some(i=>i.capability==='calendar'));assert(report.issues.some(i=>i.capability==='members'));await assert.rejects(f.evaluation.start(f.owner.id,report.id,'blocked-start'),/预检未通过/);assert.equal(f.evaluation.list(f.owner.id).length,0);assert.equal(f.remote.creates,0);assert.equal(f.auth.quota(f.owner.id).pending,0);assert.equal(f.upstream(),4);}finally{await f.evaluation.close();await f.close();}
});

test('snapshot mode prepares ordinary sources in background, freezes non-PIT data and completes the same research/ledger chain',async()=>{
  const f=await setup(false);try{
    const report=await f.evaluation.preflight(f.owner.id,{...f.request,mode:'snapshot-price'},undefined,'controlled');
    assert.equal(report.status,'preparing');assert.equal(f.remote.creates,0);
    await until(()=>f.evaluation.preflightResult(f.owner.id,report.id).status!=='preparing');
    const ready=f.evaluation.preflightResult(f.owner.id,report.id);assert.equal(ready.ready,true,JSON.stringify(ready.issues));assert(ready.warnings!.length>=4);
    assert.throws(()=>f.evaluation.preflightResult(f.other.id,report.id),/不存在/);
    const job=await f.evaluation.start(f.owner.id,report.id,'snapshot-history');f.evaluation.pump();
    for(let i=0;i<days.length;i++){
      const date=days[i];await until(()=>!!f.evaluation.get(f.owner.id,job.id).researchIds[date]);const id=f.evaluation.get(f.owner.id,job.id).researchIds[date];f.runtime.pump();
      await until(()=>!!f.research.get(f.owner.id,id).sessionId&&f.remote.uniqueExecutions===i+1);const child=f.research.get(f.owner.id,id),session=child.sessionId!;assert.equal(child.dataMode,'snapshot-price');assert.deepEqual(child.backtestUniverse,{classification:'sw',industries:['801010.SI'],codes:[code]});
      const data=await f.remote.call(session,'market_daily',{source:'baostock',codes:[code],start:days[0],end:days.at(-1)!});
      assert.equal((data.structuredContent as any).coverage.historicalPointInTimeVerified,false);assert((data.structuredContent as any).rows.every((row:any)=>row.date<=date));
      const a=await f.remote.call(session,'save_artifact',{title:'策略自己的交易信号表',content:{type:'table',columns:[{key:'code',label:'证券'},{key:'action',label:'动作'}],rows:i===0?[{code,action:'buy'}]:[]},datasetIds:child.datasetIds,requestId:'snapshot-table'});
      const ref=a.structuredContent as any,body={summary:'受控价格研究',outcome:i===0?'recommendations':'no_recommendation',artifacts:[{id:ref.id,revision:ref.revision}],datasetIds:child.datasetIds,requestId:'snapshot-submit'};
      if(i===0){
        await assert.rejects(f.remote.call(session,'submit_research',body),/decisionArtifact/);assert.equal(f.research.get(f.owner.id,id).delivery,null);
        const bad=(await f.remote.call(session,'save_artifact',{title:'范围错误的草稿表',content:{type:'table',columns:[{key:'code',label:'证券'},{key:'action',label:'动作'}],rows:[{code:'600999.SH',action:'buy'}]},datasetIds:child.datasetIds,requestId:'bad-scope-table'})).structuredContent as any;
        await assert.rejects(f.remote.call(session,'submit_research',{...body,artifacts:[{id:bad.id,revision:1}],decisionArtifact:{id:bad.id,revision:1},requestId:'bad-scope-submit'}),/冻结行业范围/);
        await assert.rejects(f.remote.call(session,'submit_research',{...body,artifacts:[],decisionArtifact:{id:ref.id,revision:ref.revision}}),/artifacts/);
      }
      await f.remote.call(session,'submit_research',{...body,decisionArtifact:{id:ref.id,revision:ref.revision}});
      if(i===0){await f.remote.call(session,'save_artifact',{id:ref.id,expectedRevision:1,title:'后续草稿版本',content:{type:'table',columns:[{key:'code',label:'证券'},{key:'action',label:'动作'}],rows:[{code,action:'avoid'}]},datasetIds:child.datasetIds,requestId:'after-delivery-table'});assert.equal(f.research.get(f.owner.id,id).delivery!.decisionArtifact!.revision,1);}
      f.remote.end(session);
      await until(()=>f.evaluation.get(f.owner.id,job.id).completedDays===i+1);
    }
    await until(()=>f.evaluation.get(f.owner.id,job.id).status==='completed');const result=f.evaluation.get(f.owner.id,job.id).result!;
    assert.equal(result.mode,'snapshot-price');assert(result.orders.some((o:any)=>o.status==='filled'));assert(result.limitations.some((s:string)=>s.includes('幸存者')));assert.equal(f.auth.quota(f.owner.id).used,0);
  }finally{await f.close();}
});
test('backtest uses real domain services and worker ledger, freezes daily research and resumes without duplicate decisions',async()=>{
  const f=await setup();try{const report=await f.evaluation.preflight(f.owner.id,f.request);assert.deepEqual(report.issues,[]);assert.equal(report.ready,true);assert.equal(report.days.length,4);
    const job=await f.evaluation.start(f.owner.id,report.id,'start-history');assert.equal((await f.evaluation.start(f.owner.id,report.id,'start-history')).id,job.id);await assert.rejects(f.evaluation.start(f.other.id,report.id,'foreign-start'),/不存在/);f.evaluation.pump();
    for(let i=0;i<days.length;i++){
      const date=days[i];await until(()=>!!f.evaluation.get(f.owner.id,job.id).researchIds[date]);const researchId=f.evaluation.get(f.owner.id,job.id).researchIds[date];f.runtime.pump();await until(()=>!!f.research.get(f.owner.id,researchId).sessionId&&f.remote.uniqueExecutions===i+1);const child=f.research.get(f.owner.id,researchId),sessionId=child.sessionId!;assert.equal(child.cutoff,date+'T23:59:59+08:00');
      const data=await f.remote.call(sessionId,'market_daily',{source:'baostock',codes:[code],start:days[0],end:days.at(-1)!});const rows=(data.structuredContent as any).rows;assert(rows.every((row:any)=>row.date<=date));assert.equal((data.structuredContent as any).access.providerRequests,0);
      if(i===0){const artifact=await f.remote.call(sessionId,'save_artifact',{title:'策略自己的交易信号表',content:{type:'table',columns:[{key:'code',label:'证券'},{key:'action',label:'动作'}],rows:[{code,action:'buy'}]},datasetIds:child.datasetIds,requestId:'history-table'});const a=artifact.structuredContent as any;await f.remote.call(sessionId,'submit_research',{summary:'受控历史买入判断',outcome:'recommendations',artifacts:[{id:a.id,revision:a.revision}],decisionArtifact:{id:a.id,revision:a.revision},datasetIds:child.datasetIds,requestId:'history-submit'});}else await f.remote.call(sessionId,'submit_research',{summary:'受控无新增判断',outcome:'no_recommendation',artifacts:[],datasetIds:child.datasetIds,requestId:'history-submit'});
      f.remote.end(sessionId);await until(()=>f.evaluation.get(f.owner.id,job.id).completedDays===i+1); if(i===0){await f.evaluation.close();f.evaluation=new EvaluationService(f.store,f.auth,f.strategies,f.market,f.research,f.runtime);f.evaluation.pump();}
    }
    await until(()=>f.evaluation.get(f.owner.id,job.id).status==='completed');const result=f.evaluation.get(f.owner.id,job.id).result!;assert.equal(result.curve.length,4);assert.equal(result.orders.filter((o:any)=>o.status==='filled').length,2);assert(result.fees>0);assert.equal(f.auth.quota(f.owner.id).used,0);assert.equal(f.upstream(),4);assert.equal(f.remote.uniqueExecutions,4);assert.throws(()=>f.evaluation.get(f.other.id,job.id),/不存在/);
  }finally{await f.evaluation.close();await f.close();}
});

test('canceling a backtest cancels the active historical child and rejects late formal delivery',async()=>{
 const f=await setup();try{
  const report=await f.evaluation.preflight(f.owner.id,f.request),job=await f.evaluation.start(f.owner.id,report.id,'cancel-history');f.evaluation.pump();await until(()=>!!f.evaluation.get(f.owner.id,job.id).researchIds[days[0]]);
  const child=f.evaluation.get(f.owner.id,job.id).researchIds[days[0]];f.runtime.pump();await until(()=>f.remote.uniqueExecutions===1);const session=f.research.get(f.owner.id,child).sessionId!;
  f.evaluation.cancel(f.owner.id,job.id);assert.equal(f.research.get(f.owner.id,child).status,'canceled');
  await assert.rejects(f.remote.call(session,'submit_research',{summary:'迟到的历史判断',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'late-history-result'}));f.remote.end(session);
  await f.evaluation.close();assert.equal(f.evaluation.get(f.owner.id,job.id).status,'canceled');assert.equal(f.evaluation.get(f.owner.id,job.id).result,null);assert.equal(f.research.get(f.owner.id,child).delivery,null);assert.equal(f.auth.quota(f.owner.id).used,0);
 }finally{await f.evaluation.close();await f.close();}
});
