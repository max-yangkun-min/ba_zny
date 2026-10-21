import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {V2Store} from '../server/v2-store.js';
import {StrategyService} from '../server/strategies/service.js';
import {installBuiltinStrategies} from '../server/strategies/builtin.js';
import {ResearchService} from '../server/research/service.js';
import {ResearchRuntime} from '../server/ba/runtime.js';
import {MarketService} from '../server/market/service.js';
import {researchCapabilities,evaluationGuidance} from '../server/ba/research-guidance.js';
import {researchDefinition} from '../server/ba/research-session.js';
import {ControlledBA} from './helpers/research-ba.js';

async function waitForRun(read:()=>ReturnType<ResearchService['get']>,ready:(run:ReturnType<ResearchService['get']>)=>boolean){
 const deadline=Date.now()+15000;
 while(Date.now()<deadline){
  const run=read();if(ready(run))return run;
  assert.ok(!['failed','canceled'].includes(run.status),`unexpected terminal run: ${run.error||run.status}`);
  await new Promise(resolve=>setTimeout(resolve,25));
 }
 assert.fail(`run did not reach expected state: ${JSON.stringify(read())}`);
}

test('all builtin research sessions expose the frozen budget and preserve capability limits without sample payloads',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'research-budget-')),store=new Store(directory);
 await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});
 const owner=(await store.login('admin','test-password-123')).record,auth=new V2Store(store,directory);
 store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(owner.id,'https://controlled.invalid',auth.encrypt('controlled-token'),'controlled-user',auth.epoch(owner.id));
 const strategies=new StrategyService(store,directory),research=new ResearchService(store,strategies),market=new MarketService(store,directory,[]),remote=new ControlledBA(),runtime=new ResearchRuntime(store,auth,research,strategies,market,()=>remote.client());
 try{
  await installBuiltinStrategies(strategies);
  runtime.start();
  for(const slug of ['gap-up','trend-pullback','event-study']){
   const strategy=strategies.list(owner.id).find(s=>s.strategyId==='builtin-'+slug)!;
   const run=await runtime.enqueue(owner.id,{versionId:strategy.id,input:{},requestId:'budget-test-'+slug});
   const started=await waitForRun(()=>research.get(owner.id,run.id),r=>!!r.sessionId);
   const sid=started.sessionId!;assert.ok(sid);
   const context=(await remote.call(sid,'read_research_context',{})).structuredContent as any;
   for(const kind of ['review','backtest'] as const){const task={...research.get(owner.id,run.id),kind};const definition=researchDefinition(await strategies.get(owner.id,strategy.id),task,{id:'controlled-source',url:'https://controlled.invalid',capability:'controlled'});assert.ok(JSON.stringify(definition.solution).includes(evaluationGuidance(task)));}
   assert.equal(context.execution.timeoutSeconds,auth.global().timeout);
   assert.ok(context.execution.remainingSeconds>0&&context.execution.remainingSeconds<=context.execution.timeoutSeconds);
   assert.ok(context.execution.elapsedSeconds>=0);
   assert.equal(context.capabilities.length,market.catalog(owner.id).length);
   const tool=remote.providers.get(remote.sessions.get(sid).provider)!.find(t=>t.name==='read_research_context')!;
   assert.equal((tool.outputSchema as any).properties.execution.additionalProperties,false);
   for(const name of ['send_user_message','save_artifact','submit_research']){
    const schema=remote.providers.get(remote.sessions.get(sid).provider)!.find(t=>t.name===name)!.inputSchema as any;
    const pattern=new RegExp(schema.properties.requestId.pattern);
    assert.equal(schema.additionalProperties,false);assert.equal(schema.properties.description,undefined);
    assert.equal(pattern.test('x'),false);assert.equal(pattern.test('valid-request-123'),true);assert.equal(pattern.test('x'.repeat(161)),false);
   }
   await remote.call(sid,'send_user_message',{kind:'progress',text:'已读取真实任务预算，准备研究。',blocks:[],requestId:'progress-'+slug});
   await remote.call(sid,'submit_research',{summary:'受控任务无推荐，测试预算与交付。',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'result-'+slug});remote.end(sid);
   await waitForRun(()=>research.get(owner.id,run.id),r=>r.status==='completed');
   assert.equal(research.get(owner.id,run.id).status,'completed');assert.equal(research.messages(owner.id,run.id).length,1);
  }
 }finally{await runtime.close();await market.close();store.close();await rm(directory,{recursive:true,force:true});}
});

test('model capability view omits request samples and latency details while retaining business and historical restrictions',()=>{
 const verification={connection:'response',business:'limited',checked_at:'2026-10-20',reason:'支付时间不足',datasetId:'evidence',historical:{status:'unverified',declaredVerified:false,reason:'历史覆盖未核验'},request:{params:{huge:'x'.repeat(20000)}},fields:{missing:Array(100).fill({field:'paymentDate',count:1})}};
 const sample:any=[{capability:'corporate_actions',name:'公司行动',sources:[{id:'tdx',name:'通达信',state:'requires_verification',historicalPointInTimeVerified:false,reason:'仅有原始记录',verification}]}];
 const projected=researchCapabilities(sample);assert.ok(JSON.stringify(projected).length<JSON.stringify(sample).length/10);
 assert.equal(projected[0].sources[0].verification?.business,'limited');assert.equal(projected[0].sources[0].verification?.historical.status,'unverified');assert.equal(projected[0].sources[0].historicalPointInTimeVerified,false);
 assert.equal((projected[0].sources[0].verification as any).request,undefined);assert.equal(sample[0].sources[0].verification.request.params.huge.length,20000);
});
