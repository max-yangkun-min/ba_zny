import {seedAdmin,seedUser,login as fixtureLogin} from './identity.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';
import {marketQuery} from '../server/market/contracts.js';

test('market health uses validated shared queries, persists partial source coverage and does not enqueue legacy work',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'market-health-'));let calls=0;
  const f=await createApp(directory,{startWorkers:false,marketProviders:[{id:'tdx',capabilities:['quotes','daily','calendar','industries','members','corporate_actions'],query:async q=>{
    marketQuery(q);calls++;await new Promise(r=>setTimeout(r,10));
    return {source:'controlled-source',rows:q.capability==='industries'?[{code:'controlled',name:'受控行业'}]:q.capability==='corporate_actions'?[]:[{code:'600000.SH',date:'2026-10-19'}],marketTime:'2026-10-19',fetchedAt:new Date().toISOString(),adjustment:null,classification:null,classificationVersion:null,availableAt:null,availableAtEvidence:null,pointInTimeVerified:false,missing:q.capability==='corporate_actions'?[{reason:'受控来源未覆盖公司行动'}]:[],sdkInvocations:1};
  }}]});
  try{
    seedAdmin(f.store);const admin=await fixtureLogin(f.store,'admin');await seedUser(f.store,'other','user');const other=await fixtureLogin(f.store,'other');
    const request=(method:any,token:string,payload?:any)=>f.app.inject({method,url:'/api/market/health',headers:{authorization:'Bearer '+token},payload});
    assert.equal((await request('POST',other.token,{requestId:'forbidden-health'})).statusCode,403);assert.equal((await request('POST','invalid',{requestId:'invalid-health'})).statusCode,401);
    for(const requestId of [undefined,null,{},42,''])assert.equal((await request('POST',admin.token,{requestId})).statusCode,422);
    const first=await request('POST',admin.token,{requestId:'bounded-health-check'});assert.equal(first.statusCode,202);assert.equal((await request('POST',admin.token,{requestId:'bounded-health-check'})).json().id,first.json().id);
    assert.equal((await request('POST',admin.token,{requestId:'another-running-check'})).json().id,first.json().id);
    let report:any;for(let i=0;i<100;i++){report=(await request('GET',admin.token)).json()[0];if(report.status!=='running')break;await new Promise(r=>setTimeout(r,10));}
    assert.equal(report.status,'completed');assert.equal(report.result.checks.length,20);assert.equal(calls,6);assert.equal(report.result.checks.find((r:any)=>r.key==='corporate_actions').status,'unavailable');assert.ok(report.result.checks.every((r:any)=>r.historical.status==='unverified'));assert.equal(report.result.completed,20);assert.equal(report.result.checks.find((r:any)=>r.key==='corporate_actions'&&r.source==='tdx').business,'insufficient');assert.equal(report.result.checks.find((r:any)=>r.key==='daily'&&r.source==='tdx').connection,'response');const own=f.market.catalog(admin.record.id),foreign=f.market.catalog(other.record.id);assert.ok(own.some((c:any)=>c.sources.some((s:any)=>s.verification)));assert.ok(foreign.every((c:any)=>c.sources.every((s:any)=>!s.verification)));assert.equal(f.v2.store.jobs(admin.record.id).length,0);assert.equal(f.v2.store.quota(admin.record.id).pending,0);
    const dataset=report.result.checks.find((r:any)=>r.key==='daily').datasetId;assert.equal((await f.app.inject({method:'GET',url:'/api/market/datasets/'+dataset,headers:{authorization:'Bearer '+other.token}})).statusCode,404);
    const ordinary=await f.app.inject({method:'POST',url:'/api/market/query',headers:{authorization:'Bearer '+other.token},payload:{capability:'quotes',source:'tdx',params:{codes:['600000.SH']}}});assert.equal(ordinary.statusCode,200);
    const updated=(await f.app.inject({method:'GET',url:'/api/market/capabilities',headers:{authorization:'Bearer '+other.token}})).json();const check=updated.find((c:any)=>c.capability==='quotes').sources[0].verification;
    assert.equal(check.datasetId,ordinary.json().id);assert.equal(check.connection,'cached_response');assert.equal(check.fields.rate,12.5);assert.equal(check.business,'limited');assert.notEqual(check.datasetId,f.market.catalog(admin.record.id).find(c=>c.capability==='quotes')?.sources[0].verification?.datasetId);
  }finally{await f.app.close();await rm(directory,{recursive:true,force:true});}
});

test('health starts independent checks immediately and waits only for the matching directory or calendar',async()=>{
  const {Store}=await import('../server/store.js');const {MarketHealth}=await import('../server/market/health.js');
  const directory=await mkdtemp(join(tmpdir(),'health-dependencies-')),store=new Store(directory);seedAdmin(store);const auth=await fixtureLogin(store,'admin');
  const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};};
  const tdx=deferred(),sw=deferred(),calendar=deferred(),daily=deferred(),tdxMembers=deferred(),swMembers=deferred(),minute=deferred();const calls:string[]=[];
  const planned=[['industries','tdx'],['industries','sw'],['calendar','tdx'],['daily','baostock'],['members','tdx'],['members','sw'],['minute','tdx']];
  const market={catalog:()=>planned.map(([capability,id])=>({capability,sources:[{id,state:'requires_verification'}]})),query:async(_actor:any,q:any)=>{
    calls.push(q.capability+':'+q.source);
    if(q.capability==='industries')await (q.source==='tdx'?tdx:sw).promise;
    if(q.capability==='calendar')await calendar.promise;
    if(q.capability==='daily')daily.resolve();
    if(q.capability==='members'){assert.deepEqual(q.params.names,[q.source==='tdx'?'受控行业':'850111.SI']);(q.source==='tdx'?tdxMembers:swMembers).resolve();}
    if(q.capability==='minute'){assert(q.params.date);minute.resolve();}
    return {id:'fixture',capability:q.capability,source:q.source,status:'available',rows:q.capability==='industries'?[{code:'850111.SI',name:'受控行业',level:3}]:[{date:'2025-01-02'}],missing:[],coverage:{historicalPointInTimeVerified:false},access:{cache:'miss',providerRequests:1,latencyMs:1},provenance:{request:q,fetchedAt:'2026-10-20T00:00:00Z'}};
  }};
  const health=new MarketHealth(store,market as any);
  try{
    health.start({owner:auth.record.id,credential:auth.token,assertActive:()=>{}},'independent-health-check');
    await daily.promise;assert(!calls.includes('members:tdx'));assert(!calls.includes('members:sw'));assert(!calls.includes('minute:tdx'));
    tdx.resolve();await tdxMembers.promise;assert(!calls.includes('members:sw'));assert(!calls.includes('minute:tdx'));
    calendar.resolve();await minute.promise;sw.resolve();await swMembers.promise;
    await new Promise<void>(resolve=>setImmediate(resolve));
    const report=health.list(auth.record.id)[0];assert.equal(report.status,'completed');assert.equal(report.result.completed,7);assert.equal(calls.length,7);
  }finally{tdx.resolve();sw.resolve();calendar.resolve();await health.close();store.close();await rm(directory,{recursive:true,force:true});}
});
