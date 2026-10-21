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
    await f.store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(f.store.secretFile,'utf8')});const admin=await f.store.login('admin','test-password-123');await f.store.createUser(admin.record,{username:'other',password:'test-password-123'});const other=await f.store.login('other','test-password-123');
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
