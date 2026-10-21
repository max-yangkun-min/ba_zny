import {seedAdmin,seedUser,login as fixtureLogin} from './identity.js';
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
import {ControlledBA} from './helpers/research-ba.js';
async function until(check:()=>boolean){for(let i=0;i<100;i++){if(check())return;await new Promise(r=>setTimeout(r,30));}assert.fail('Background condition not reached');}
async function setup(limit=20){const directory=await mkdtemp(join(tmpdir(),'research-runtime-')),store=new Store(directory);seedAdmin(store);const admin=(await fixtureLogin(store,'admin')).record,owner=await seedUser(store,'researcher','user',limit);const auth=new V2Store(store,directory);
  store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(owner.id,'https://ba.invalid',auth.encrypt('controlled-account-token'),'controlled-ba-user',auth.epoch(owner.id));
  const strategies=new StrategyService(store,directory),research=new ResearchService(store,strategies),market=new MarketService(store,directory,[]),remote=new ControlledBA();
  const draft=await strategies.save(owner.id,{files:[{path:'SKILL.md',content:'# 受控策略\n不调用行情'},{path:'strategy.json',content:JSON.stringify({format:1,name:'受控策略',description:'运行恢复验证',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['markdown']})}]});const version=await strategies.publish(owner.id,draft.id,draft.revision,'publish-fixture');
  const runtimes:ResearchRuntime[]=[];const runtime=()=>{const r=new ResearchRuntime(store,auth,research,strategies,market,()=>remote.client());runtimes.push(r);return r;};
  const input=(requestId:string)=>({versionId:version.id,input:{},requestId});
  return {directory,store,auth,owner,admin,strategies,research,market,remote,runtime,input,close:async()=>{for(const r of runtimes)await r.close();await market.close();store.close();await rm(directory,{recursive:true,force:true});}};
}
test('persisted source IDs satisfy the actual BA request contract and survive runtime recovery',async()=>{
  const f=await setup();try{
    // Read the server contract in this monorepo rather than teaching the remote
    // test double a more permissive name grammar. No BA internals ship in the app.
    const schema=await readFile(new URL('../../../server/src/blade_agent/server/routes/sessions.py',import.meta.url),'utf8');
    const pattern=schema.match(/class McpSourceRequest[\s\S]*?id: str = Field\(pattern=r"([^"]+)"\)/)?.[1];
    assert.ok(pattern,'BA MCP request ID constraint must remain observable');
    const first=f.runtime(),run=await first.enqueue(f.owner.id,f.input('source-contract-first'));
    const saved=first.journal.get(run.id);
    assert.match(saved.providerId,new RegExp(pattern));
    assert.equal(saved.providerId.length,25);
    assert.equal(Buffer.from(saved.providerId.slice(3),'base64url').toString('hex'),run.id.replaceAll('-',''));
    await first.close();const recovered=f.runtime();assert.equal(recovered.journal.get(run.id).providerId,saved.providerId);
    const second=await recovered.enqueue(f.owner.id,{...f.input('source-contract-second'),kind:'trial'});
    assert.notEqual(recovered.journal.get(second.id).providerId,saved.providerId);
    recovered.pump();await until(()=>f.remote.uniqueExecutions===2);
    assert.ok(f.remote.providers.has(saved.providerId));
    recovered.cancel(f.owner.id,run.id);await until(()=>!f.remote.providers.has(saved.providerId));
  }finally{await f.close();}
});
test('new and retained V2 share atomic quota; duplicate requests and free trials do not reserve twice',async()=>{
  const f=await setup(1);try{const runtime=f.runtime();const settled=await Promise.allSettled([runtime.enqueue(f.owner.id,f.input('concurrent-first')),runtime.enqueue(f.owner.id,f.input('concurrent-second'))]);assert.equal(settled.filter(x=>x.status==='fulfilled').length,1);assert.equal((settled.find(x=>x.status==='rejected') as PromiseRejectedResult).reason.statusCode,429);
    const r=(settled.find(x=>x.status==='fulfilled') as PromiseFulfilledResult<any>).value;assert.equal(f.auth.quota(f.owner.id).pending,1);assert.equal((await runtime.enqueue(f.owner.id,f.input(r.id===((settled[0] as any).value)?.id?'concurrent-first':'concurrent-second'))).id,r.id);
    assert.throws(()=>f.auth.createJob(f.owner.id,'recommend',{},'legacy-recommend','deepseek-4.1-flash'),/额度/);
    await runtime.enqueue(f.owner.id,{...f.input('free-trial'),kind:'trial'});assert.equal(f.auth.quota(f.owner.id).pending,1);
    runtime.cancel(f.owner.id,r.id);assert.equal(f.auth.quota(f.owner.id).remaining,1);assert.equal(f.research.get(f.owner.id,r.id).status,'canceled');
  }finally{await f.close();}
});
test('background execution persists one delivery, settles quota after BA completion and rejects late market credentials',async()=>{
  const f=await setup();try{const runtime=f.runtime(),r=await runtime.enqueue(f.owner.id,f.input('background-first'));runtime.pump();await until(()=>!!f.research.get(f.owner.id,r.id).sessionId&&f.remote.uniqueExecutions===1);const id=f.research.get(f.owner.id,r.id).sessionId!,journal=runtime.journal.get(r.id);
    assert.equal(runtime.journal.marketIdentity(f.auth.decrypt(journal.marketSecret)).role,'user');
    await f.remote.call(id,'send_user_message',{kind:'progress',text:'真实领域服务记录的受控进展',blocks:[],requestId:'background-message'});
    await f.remote.call(id,'submit_research',{summary:'本次没有推荐',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'background-submit'});
    assert.equal(f.auth.quota(f.owner.id).pending,1);f.remote.end(id);await until(()=>f.research.get(f.owner.id,r.id).status==='completed');assert.equal(f.auth.quota(f.owner.id).used,1);
    assert.throws(()=>runtime.journal.marketIdentity(f.auth.decrypt(journal.marketSecret)),/已结束/);assert.equal(f.research.messages(f.owner.id,r.id).length,1);
  }finally{await f.close();}
});

test('token bursts are coalesced without losing a native question or the final delivery',async()=>{
 const f=await setup();try{
  const runtime=f.runtime(),run=await runtime.enqueue(f.owner.id,f.input('projection-burst'));runtime.pump();await until(()=>f.remote.uniqueExecutions===1);const id=f.research.get(f.owner.id,run.id).sessionId!,state=f.remote.sessions.get(id);
  let captures=0;const capture=runtime.questions.capture.bind(runtime.questions);runtime.questions.capture=(...args)=>{captures++;return capture(...args);};
  f.remote.question(id,'burst-question',[{question:'确认研究范围？',options:[{label:'确认'}]}]);
  const began=performance.now();for(let i=0;i<2000;i++)for(const listener of state.listeners)if(listener.kind==='change')listener.fn();const dispatchMs=performance.now()-began;
  await until(()=>runtime.questions.list(f.owner.id,run.id).length===1);assert(captures<10,`2000 projections triggered ${captures} captures`);assert.equal(runtime.questions.list(f.owner.id,run.id)[0].state,'pending');
  await f.remote.call(id,'submit_research',{summary:'受控结论',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'projection-submit'});f.remote.end(id);assert.equal(f.research.get(f.owner.id,run.id).status,'completed');assert.equal(f.auth.quota(f.owner.id).used,1);
  console.log(JSON.stringify({case:'projection-burst',updates:2000,dispatchMs,captures,questionPreserved:true,terminalImmediate:true}));
 }finally{await f.close();}
});

test('started workers wake on enqueue and slot release while respecting administrator concurrency',async()=>{
 const f=await setup();try{
  f.store.db.prepare('INSERT OR REPLACE INTO v2_settings VALUES(?,?)').run('@system',JSON.stringify({concurrency:1}));const runtime=f.runtime();let pumps=0;const pump=runtime.pump.bind(runtime);runtime.pump=()=>{pumps++;pump();};runtime.start();const initialPumps=pumps;
  const first=await runtime.enqueue(f.owner.id,f.input('wake-first'));assert(pumps>initialPumps,'enqueue must wake the worker before its next interval');await until(()=>f.remote.uniqueExecutions===1);
  const second=await runtime.enqueue(f.owner.id,f.input('wake-second'));assert.equal(f.remote.uniqueExecutions,1);const id=f.research.get(f.owner.id,first.id).sessionId!;
  await f.remote.call(id,'submit_research',{summary:'受控结论',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'wake-submit'});f.remote.end(id);
  await until(()=>f.remote.uniqueExecutions===2);assert(f.research.get(f.owner.id,second.id).sessionId);runtime.cancel(f.owner.id,second.id);
 }finally{await f.close();}
});

test('insufficient data saves its evidence but refunds the recommendation instead of counting a successful empty result',async()=>{
 const f=await setup();try{const runtime=f.runtime(),run=await runtime.enqueue(f.owner.id,f.input('insufficient-data'));runtime.pump();await until(()=>f.remote.uniqueExecutions===1);const session=f.research.get(f.owner.id,run.id).sessionId!;
  await f.remote.call(session,'submit_research',{summary:'历史资料缺失',outcome:'insufficient_data',artifacts:[],datasetIds:[],requestId:'insufficient-result'});f.remote.end(session);await until(()=>f.research.get(f.owner.id,run.id).status==='failed');assert.equal(f.auth.quota(f.owner.id).used,0);assert.equal(f.auth.quota(f.owner.id).pending,0);assert.equal(f.research.get(f.owner.id,run.id).delivery?.outcome,'insufficient_data');
 }finally{await f.close();}
});
test('restart resumes the same session and accepted unknown-ack request without duplicate execution or quota',async()=>{
  const f=await setup();try{f.remote.unknownAck=true;const first=f.runtime(),r=await first.enqueue(f.owner.id,f.input('restart-first'));first.pump();await until(()=>f.remote.uniqueExecutions===1);await first.close();const id=f.research.get(f.owner.id,r.id).sessionId!,requestId=first.journal.get(r.id).prepared!.requestId;
    const second=f.runtime();second.pump();await until(()=>f.remote.providers.has(second.journal.get(r.id).providerId)&&second.journal.get(r.id).receipt?.status==='accepted');assert.equal(f.remote.creates,1);assert.equal(f.remote.sendCalls,1);assert.equal(second.journal.get(r.id).prepared!.requestId,requestId);
    await f.remote.call(id,'submit_research',{summary:'恢复后的结论',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'restart-submit'});f.remote.end(id);await until(()=>f.research.get(f.owner.id,r.id).status==='completed');assert.equal(f.remote.uniqueExecutions,1);assert.equal(f.auth.quota(f.owner.id).used,1);
  }finally{await f.close();}
});
test('disabled account stops background work and refunds; unknown session creation never auto-duplicates',async()=>{
  const f=await setup();try{const runtime=f.runtime(),r=await runtime.enqueue(f.owner.id,f.input('disable-first'));runtime.pump();await until(()=>f.remote.uniqueExecutions===1);await f.store.updateUser(f.admin,f.owner.id,{disabled:true});await until(()=>{const row=f.store.db.prepare('SELECT body FROM research_runs WHERE id=?').get(r.id) as any;return JSON.parse(row.body).status==='failed';});assert.equal(f.auth.quota(f.owner.id,true).pending,0);assert.equal(f.auth.quota(f.owner.id,true).used,0);
    await f.store.updateUser(f.admin,f.owner.id,{disabled:false});/* A fresh unified login rebinds the authorization after re-enabling. */f.auth.db.prepare('UPDATE v2_bindings SET epoch=? WHERE owner=?').run(f.auth.epoch(f.owner.id),f.owner.id);const next=await runtime.enqueue(f.owner.id,f.input('ambiguous-create'));const e=runtime.journal.get(next.id);runtime.journal.save({...e,phase:'creating'});runtime.pump();await until(()=>f.research.get(f.owner.id,next.id).status==='failed');assert.equal(f.remote.creates,1);assert.match(f.research.get(f.owner.id,next.id).error!,/不重复创建/);
  }finally{await f.close();}
});

test('explicit cancellation waits for the BA stop acknowledgement before disposing the connection during shutdown',async()=>{
  const f=await setup();let release=()=>{};try{
    const runtime=f.runtime(),run=await runtime.enqueue(f.owner.id,f.input('stop-before-shutdown'));runtime.pump();await until(()=>f.remote.uniqueExecutions===1);
    f.remote.stopGate=new Promise<void>(resolve=>{release=resolve;});runtime.cancel(f.owner.id,run.id);let closed=false;const closing=runtime.close().then(()=>{closed=true;});await until(()=>f.remote.stops===1);await new Promise(r=>setTimeout(r,20));assert.equal(closed,false);
    release();await closing;assert.equal(runtime.journal.get(run.id).stop?.confirmed,true);assert.equal(f.remote.stops,1);assert.equal(f.auth.quota(f.owner.id).pending,0);
  }finally{release();await f.close();}
});

test('unconfigured research freezes the live catalog default instead of an obsolete model name',async()=>{
 const f=await setup();try{
  const client=f.remote.client();client.models.list=async()=>({default:'live-provider/current-model',models:[{id:'live-provider/current-model',label:'Current'}]});
  const runtime=new ResearchRuntime(f.store,f.auth,f.research,f.strategies,f.market,()=>client);
  try{
   const run=await runtime.enqueue(f.owner.id,f.input('live-default-model'));
   assert.equal(f.research.get(f.owner.id,run.id).model,'live-provider/current-model');
   await assert.rejects(()=>runtime.enqueue(f.owner.id,{...f.input('unavailable-explicit-model'),model:'old/model'}),/无法使用/);
   runtime.cancel(f.owner.id,run.id);
  }finally{await runtime.close();}
 }finally{await f.close();}
});
