import {seedAdmin,seedUser,login as fixtureLogin} from './identity.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {MarketService,type MarketActor} from '../server/market/service.js';
import type {MarketProvider,ProviderResult} from '../providers/gateway.js';
import {marketQuery} from '../server/market/contracts.js';
import {GatewayProvider,ProviderUnavailable} from '../providers/gateway.js';

test('directory warm-up exposes only a fixed safe status rather than a raw upstream error',async()=>{
  const original=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({code:'security_directory_warming',error:'private upstream text must not escape'}),{status:422});
  try{const gateway=new GatewayProvider('baostock',['securities']);await assert.rejects(gateway.query(marketQuery({capability:'securities',source:'baostock',params:{search:'600000'}}),'controlled'),e=>e instanceof ProviderUnavailable&&e.message.includes('后台加载')&&!e.message.includes('private'));}finally{globalThis.fetch=original;}
});

const query={capability:'quotes',source:'tdx',params:{codes:['600000.SH']}};
test('exchange news permits market scope while securities and industry classification stay explicit',()=>{
  assert.deepEqual(marketQuery({capability:'news',source:'sse',params:{start:'2026-01-01',end:'2026-10-19'}}).params,{start:'2026-01-01',end:'2026-10-19'});
  assert.equal(marketQuery({capability:'news',source:'sse',params:{code:'600000'}}).params.code,'600000.SH');
  assert.throws(()=>marketQuery({capability:'financials',source:'baostock',params:{start:'2025-08-01',end:'2025-08-31'}}),/请选择证券/);
  assert.equal(marketQuery({capability:'members',source:'sw',params:{names:['850111.SI']}}).source,'sw');
});
test('security lookup keeps the source explicit and rejects malformed queries before provider effects',()=>{
  assert.deepEqual(marketQuery({capability:'securities',source:'baostock',params:{search:' 浦发 '}}).params,{search:'浦发',limit:20});
  assert.throws(()=>marketQuery({capability:'securities',source:'baostock',params:{search:''}}),/证券代码或名称/);
  assert.throws(()=>marketQuery({capability:'securities',source:'baostock',params:{search:'浦发',limit:101}}),/1至100/);
  assert.throws(()=>marketQuery({capability:'securities',source:'baostock',params:{search:'浦发',owner:'other'}}),/不接受/);
});
const response=():ProviderResult=>({rows:[{code:'600000.SH',last:10}],source:'通达信',marketTime:'2026-10-16T10:00:00+08:00',fetchedAt:'2026-10-16T02:00:01Z',adjustment:null,classification:null,classificationVersion:null,availableAt:null,availableAtEvidence:null,pointInTimeVerified:false,missing:[],sdkInvocations:3});
async function setup(){const dir=await mkdtemp(join(tmpdir(),'research-market-')),store=new Store(dir);seedAdmin(store);const auth=await fixtureLogin(store,'admin');const user=await seedUser(store,'second','user'),other=await fixtureLogin(store,user.username);const actor=(a:typeof auth):MarketActor=>({owner:a.record.id,credential:a.token,assertActive:()=>{store.authenticate(a.token);}});return {dir,store,a:actor(auth),b:actor(other),cleanup:async()=>{store.close();await rm(dir,{recursive:true,force:true});}};}

test('market coalesces public requests, preserves source time and isolates durable evidence',async()=>{
  const f=await setup();let calls=0;const provider:MarketProvider={id:'tdx',capabilities:['quotes'],query:async()=>{calls++;await new Promise(r=>setTimeout(r,15));return response();}};
  let time=1000;let service=new MarketService(f.store,f.dir,[provider],()=>time);
  try{
    const [a,b]=await Promise.all([service.query(f.a,query),service.query(f.b,query)]);
    assert.equal(calls,1);assert.equal(a.access.providerRequests,1);assert.equal(b.access.providerRequests,0);assert.equal(b.access.cache,'coalesced');
    await assert.rejects(service.dataset(f.b,a.id),/不存在/);
    assert.deepEqual((await service.dataset(f.a,a.id)).rows,a.rows);
    await service.close();service=new MarketService(f.store,f.dir,[provider],()=>time+1);
    const c=await service.query(f.a,query);assert.equal(calls,1);assert.equal(c.access.cache,'hit');assert.equal(c.access.sdkInvocations,0);assert.equal(c.provenance.fetchedAt,a.provenance.fetchedAt);assert.notEqual(c.provenance.retrievedAt,a.provenance.retrievedAt);
    await writeFile(join(f.dir,'research/datasets',f.a.owner,a.id+'.json'),'tampered');await assert.rejects(service.dataset(f.a,a.id),/校验失败/);
    service.invalidate();await service.query(f.a,query);assert.equal(calls,2);
  }finally{await service.close();await f.cleanup();}
});

test('market blocks unproven historical cutoffs without upstream calls; batch validates before effects',async()=>{
  const f=await setup();let calls=0;const service=new MarketService(f.store,f.dir,[{id:'tdx',capabilities:['quotes'],query:async()=>{calls++;return response();}}]);
  try{
    const historical=await service.query(f.a,{...query,asOf:'2021-01-04T15:00:00+08:00'});
    assert.equal(historical.status,'unavailable');assert.equal(historical.access.providerRequests,0);assert.equal(historical.provenance.fetchedAt,null);assert.equal(calls,0);
    await assert.rejects(service.batch(f.a,[query,{...query,params:{codes:['../escape']}}]),/证券代码/);assert.equal(calls,0);
    assert.throws(()=>marketQuery({...query,asOf:'2021-01-01T15:00:00'}),/时区/);
    assert.throws(()=>marketQuery({...query,owner:f.b.owner}),/未知字段/);
  }finally{await service.close();await f.cleanup();}
});

test('revocation while fetching never saves late evidence; unavailable source is negative cached',async()=>{
  const f=await setup();let release!:()=>void,calls=0;const gate=new Promise<void>(r=>release=r);
  const service=new MarketService(f.store,f.dir,[{id:'tdx',capabilities:['quotes'],query:async()=>{calls++;await gate;return response();}}]);
  try{
    const pending=service.query(f.a,query);await new Promise(r=>setTimeout(r,5));f.store.logout(f.a.credential);release();await assert.rejects(pending,(error:any)=>error.statusCode===401);
    assert.equal((f.store.db.prepare('SELECT count(*) n FROM research_datasets WHERE owner=?').get(f.a.owner) as any).n,0);
    const result=await service.query(f.b,query);assert.equal(result.status,'available');assert.equal(calls,1);
    const noSource=await service.query(f.b,{capability:'financials',source:'tdx',params:{code:'600000.SH'}});assert.equal(noSource.status,'unavailable');assert.equal(noSource.access.providerRequests,0);assert.equal(calls,1);
  }finally{await service.close();await f.cleanup();}
});

test('upstream failure is not retried or presented as successful zero data',async()=>{
  const f=await setup();let calls=0;const service=new MarketService(f.store,f.dir,[{id:'tdx',capabilities:['quotes'],query:async()=>{calls++;throw new Error('sensitive-provider-detail');}}]);
  try{const first=await service.query(f.a,query),second=await service.query(f.a,query);assert.equal(calls,1);assert.equal(first.status,'unavailable');assert.equal(first.access.sdkInvocations,null);assert.equal(second.access.providerRequests,0);assert.equal(second.access.sdkInvocations,0);assert(!JSON.stringify(first).includes('sensitive-provider-detail'));}finally{await service.close();await f.cleanup();}
});

test('free providers run in three shared slots and coalesce identical requests',async()=>{
  const f=await setup();let release!:()=>void,started!:()=>void,calls=0,active=0,maximum=0;
  const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
  const provider:MarketProvider={id:'baostock',capabilities:['daily'],query:async()=>{calls++;maximum=Math.max(maximum,++active);if(active===3)started();await held;active--;return {...response(),source:'BaoStock'};}};
  const service=new MarketService(f.store,f.dir,[provider]);
  const daily=(code:string)=>({capability:'daily',source:'baostock',params:{codes:[code],start:'2025-01-01',end:'2025-01-03'}});
  const pending=['600000','600001','600002','600003','600004','600000'].map(code=>service.query(f.a,daily(code)));
  try{
    await entered;assert.equal(calls,3);assert.equal(maximum,3);release();
    const results=await Promise.all(pending);assert.equal(calls,5);assert.equal(maximum,3);
    assert.equal(results[5].access.cache,'coalesced');assert.equal(results[5].access.providerRequests,0);
  }finally{release();await Promise.allSettled(pending);await service.close();await f.cleanup();}
});

test('failed source requests stay cached through the provider cooldown then recover',async()=>{
  const f=await setup();let calls=0,time=1000;
  const service=new MarketService(f.store,f.dir,[{id:'tdx',capabilities:['quotes'],query:async()=>{if(++calls===1)throw new Error('offline');return response();}}],()=>time);
  try{
    assert.equal((await service.query(f.a,query)).status,'unavailable');
    time+=16000;assert.equal((await service.query(f.a,query)).access.providerRequests,0);
    time+=44001;assert.equal((await service.query(f.a,query)).status,'available');assert.equal(calls,2);
  }finally{await service.close();await f.cleanup();}
});

test('a slow source does not block another source, while calls to the same SDK remain serial',async()=>{
  const f=await setup();let release!:()=>void,started!:()=>void;const held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);let calls=0,concurrent=0,max=0;
  const service=new MarketService(f.store,f.dir,[{id:'tdx',capabilities:['quotes'],query:async()=>{calls++;max=Math.max(max,++concurrent);started();await held;concurrent--;return response();}},{id:'baostock',capabilities:['calendar'],query:async()=>({...response(),rows:[{date:'2025-01-02'}],source:'BaoStock'})}]);
  try{const first=service.query(f.a,query);await entered;const second=service.query(f.a,{...query,params:{codes:['600001.SH']}});
    const other=await service.query(f.a,{capability:'calendar',source:'baostock',params:{start:'2025-01-01',end:'2025-01-03'}});assert.equal(other.rows.length,1);assert.equal(calls,1);release();await Promise.all([first,second]);assert.equal(calls,2);assert.equal(max,1);
  }finally{release();await service.close();await f.cleanup();}
});

test('warm evidence is isolated from caller mutations and still checks ownership and file integrity',async()=>{
  const f=await setup(),service=new MarketService(f.store,f.dir,[{id:'tdx',capabilities:['quotes'],query:async()=>response()}]);
  try{const d=await service.query(f.a,query),first=await service.dataset(f.a,d.id);first.rows[0].last=999;assert.equal((await service.dataset(f.a,d.id)).rows[0].last,10);await assert.rejects(service.dataset(f.b,d.id),/不存在/);
    const file=join(f.dir,'research/datasets',f.a.owner,d.id+'.json');const original=await readFile(file,'utf8');await writeFile(file,original.replace('"last":10','"last":11'));await assert.rejects(service.dataset(f.a,d.id),/校验失败/);
  }finally{await service.close();await f.cleanup();}
});

test('historical reads open only matching frozen capabilities, preserve cutoffs and never fetch upstream',async()=>{
  const f=await setup();let calls=0;const service=new MarketService(f.store,f.dir,[{id:'baostock',capabilities:['daily','calendar'],query:async q=>{calls++;return {...response(),source:'BaoStock',rows:q.capability==='calendar'?[{date:'2025-01-02'}]:[{code:'600000.SH',date:'2025-01-02',close:10},{code:'600000.SH',date:'2025-01-03',close:11}]};}}]);
  try{const params={start:'2025-01-01',end:'2025-01-03'},daily=await service.query(f.a,{capability:'daily',source:'baostock',params:{...params,codes:['600000.SH']}}),calendar=await service.query(f.a,{capability:'calendar',source:'baostock',params});
    await rm(join(f.dir,'research/datasets',f.a.owner,calendar.id+'.json'));const actor={...f.a,dataMode:'snapshot-price' as const,cutoff:'2025-01-02T23:59:59+08:00',datasetIds:[daily.id,calendar.id]};
    const first=await service.query(actor,{capability:'daily',source:'baostock',params:{...params,codes:['600000.SH']}});assert.equal(first.rows.length,1);assert.equal(first.rows[0].close,10);first.rows[0].close=999;
    const next=await service.query(actor,{capability:'daily',source:'baostock',params:{...params,codes:['600000.SH']}});assert.equal(next.rows[0].close,10);assert.equal(next.access.providerRequests,0);assert.equal(calls,2);assert.equal(next.coverage.historicalPointInTimeVerified,false);
    await assert.rejects(service.query({...actor,owner:f.b.owner},{capability:'daily',source:'baostock',params:{...params,codes:['600000.SH']}}),/不存在/);
  }finally{await service.close();await f.cleanup();}
});
