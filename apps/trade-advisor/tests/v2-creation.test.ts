import {V2Engine} from '../server/v2-engine.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';

test('Creation cannot consume data, failed samples count, and cached data keeps its original timestamp',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'trade-creation-')),{app,store,v2}=await createApp(directory);const engine=new V2Engine(v2.store);engine.closed=true;
  const originalFetch=globalThis.fetch;
  try{
    await store.bootstrap({username:'admin',password:'test-password-123',secret:readFileSync(store.secretFile,'utf8')});
    const {token,record:user}=await store.login('admin','test-password-123');
    v2.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(user.id,'https://example.invalid',v2.store.encrypt('test-only-secret'),user.id,v2.store.epoch(user.id));
    const version=v2.store.version(user.id,'builtin-trend-v1');
    const creation=v2.store.createJob(user.id,'generate',{intent:'edit',package:version.package},'creation-no-data-fixture','model');
    let calls=0;globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({source:'unit fixture',data:[{date:'2026-10-14',close:10}],fetched_at:'original-time'}));};
    await assert.rejects(engine.data(creation,'daily',{code:'600000.SH'}),/创作不读取行情/);
    await assert.rejects(engine.dataBatch(creation,[{key:'daily',params:{code:'600000.SH'}}]),/创作不读取行情/);assert.equal(calls,0);
    const validation=v2.store.createJob(user.id,'validate',{package:version.package,scope:{mode:'all',industries:[]}},'creation-cache-fixture','model');
    const first=await engine.data(validation,'daily',{code:'600000.SH'}),again=await engine.data(validation,'daily',{code:'600000.SH',force:true});
    assert.equal(calls,1);assert.equal(again.reused,true);assert.equal(first.fetched_at,again.fetched_at);
    globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({error:'fixture unavailable'}),{status:503});};
    await assert.rejects(engine.data(validation,'daily',{code:'600001.SH'}),/fixture unavailable/);
    const atFailure=calls;await assert.rejects(engine.data(validation,'daily',{code:'600001.SH'}),/冷却期/);assert.equal(calls,atFailure);
    for(const code of ['600002.SH','600003.SH','600004.SH'])await assert.rejects(engine.data(validation,'daily',{code}),/fixture unavailable/);
    const beforeLimit=calls;await assert.rejects(engine.data(validation,'daily',{code:'600005.SH'}),/最多读取5只/);assert.equal(calls,beforeLimit);
    assert.equal(v2.store.quota(user.id).used,0);
    // Archived generation routes cannot create new jobs, regardless of the previous model configuration.
    assert.equal((await app.inject({method:'POST',url:'/api/strategies/generate',headers:{authorization:`Bearer ${token}`},payload:{intent:'edit',request_id:'retired-generation'}})).statusCode,410);
  }finally{globalThis.fetch=originalFetch;await app.close();assert(directory.startsWith(join(tmpdir(),'trade-creation-')));rmSync(directory,{recursive:true,force:true});}
});
