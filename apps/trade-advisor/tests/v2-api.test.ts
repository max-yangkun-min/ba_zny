import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';
import {DEFAULT_ASSUMPTIONS} from '../shared/v2.js';
import {createHash} from 'node:crypto';

test('Browser and MCP identities cannot cross; scripts require platform receipts; notifications deduplicate',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'trade-v2-api-'));
  const {app,store,v2}=await createApp(directory);v2.engine.closed=true;
  const request=async(method:any,url:string,payload:any,token:string)=>{const r=await app.inject({method,url,payload,headers:{authorization:`Bearer ${token}`}});return {status:r.statusCode,body:r.json()};};
  try{
    await store.bootstrap({username:'admin',password:'test-password-123',secret:readFileSync(store.secretFile,'utf8')});
    const admin=(await store.login('admin','test-password-123')).record;
    const one=await store.createUser(admin,{username:'first',password:'test-password-123'});
    const two=await store.createUser(admin,{username:'second',password:'test-password-123'});
    const a=(await store.login('first','test-password-123')).token,b=(await store.login('second','test-password-123')).token;
    assert.equal((await request('GET','/api/backtests/capabilities',undefined,'invalid')).status,401);
    const availability=await request('GET','/api/backtests/capabilities',undefined,a);
    assert.equal(availability.body.available,false);assert.equal(availability.body.requirements.length,3);
    // Unavailable historical evaluation must not call a model or reserve a task.
    const beforeJobs=v2.store.jobs(one.id).length,originalNetwork=globalThis.fetch;
    try{
      globalThis.fetch=async()=>{throw new Error('network must not be called');};
      const unavailable=await request('POST','/api/backtests',{request_id:'blocked-backtest-fixture'},a);
      assert.equal(unavailable.status,422);assert.match(unavailable.body.error,/完整回测计算流程仍待完成/);
      assert.equal(v2.store.jobs(one.id).length,beforeJobs);assert.equal(v2.store.quota(one.id).pending,0);
    }finally{globalThis.fetch=originalNetwork;}
    for(const u of [one,two])v2.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(u.id,'https://example.invalid',v2.store.encrypt('test-only-secret'),u.id,v2.store.epoch(u.id));
    assert.equal((await request('PATCH','/api/settings',{baUrl:'https://example.invalid',model:'model'},a)).status,200);
    assert.equal((await request('GET','/api/settings',undefined,a)).body.ba.connected,true);
    const version=v2.store.version(one.id,'builtin-trend-v1');
    const draft=(await request('POST','/api/strategies/drafts',{package:version.package,owner:two.id},a)).body;
    assert.equal(draft.owner,one.id);
    assert.equal((await request('GET',`/api/strategies/drafts/${draft.id}`,undefined,b)).status,404);
    const job=v2.store.createJob(one.id,'recommend',{package:version.package,version_id:version.id,scope:{mode:'all',industries:[]},assumptions:DEFAULT_ASSUMPTIONS,subscription_id:'fixture-subscription'},'fixture-request','model');
    const cap=v2.store.capability(job.id);
    v2.store.db.prepare('INSERT INTO v2_questions(job_id,tool_id,body) VALUES(?,?,?)').run(job.id,'fixture-question',JSON.stringify({questions:[{question:'Choose',options:[{label:'A'}]}]}));
    assert.equal((await request('GET',`/api/runs/${job.id}/questions`,undefined,b)).status,404);
    assert.equal((await request('POST',`/api/runs/${job.id}/answer`,{question_id:'fixture-question',request_id:'reply-fixture',selections:{0:[0]}},b)).status,404);
    assert.equal((await request('POST',`/api/runs/${job.id}/answer`,{question_id:'fixture-question',request_id:'reply-fixture',selections:{0:[999]}},a)).status,400);
    assert.equal((await request('GET',`/api/runs/${job.id}`,undefined,b)).status,404);
    assert.equal((await request('GET','/api/strategies',undefined,cap)).status,401);
    const rpc=(name:string,args:any={})=>request('POST','/api/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},cap);
    assert.equal((await rpc('get_data',{key:'invalid'})).body.result.isError,true);
    assert.match((v2.store.db.prepare("SELECT message FROM v2_events WHERE job_id=? AND stage='data_error'").get(job.id) as any).message,/未接入/);
    assert.equal((await rpc('task_context',{owner:two.id,job_id:'other'})).body.result.structuredContent.job_id,job.id);
    assert.equal((await request('POST','/api/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},a)).status,401);
    for(const key of version.package.requirements)v2.store.db.prepare('INSERT INTO v2_evidence VALUES(?,?,?)').run(job.id,key,JSON.stringify({key,data:[],source:'test fixture'}));
    v2.store.db.prepare('INSERT INTO v2_evidence VALUES(?,?,?)').run(job.id,'fixture-connectivity',JSON.stringify({key:'sandbox_connectivity',source:'test fixture'}));
    const payload={request_id:'result-fixture',result:{summary:'No candidates',picks:[],limitations:[],market_time:'2026-10-14',source:'通达信'}};
    assert.equal((await rpc('submit_result',payload)).body.result.isError,true);
    // Explicit unit fixture, not evidence of a real BA run.
    v2.store.db.prepare('INSERT INTO v2_tool_events VALUES(?,?,?,?)').run(job.id,'fixture-tool','result',JSON.stringify({executes_script:true,status:'done'}));
    const wrongSource=await rpc('submit_result',{request_id:'wrong-source-fixture',result:{...payload.result,source:'tdx'}});
    assert.equal(wrongSource.body.result.isError,true);assert.match(wrongSource.body.result.content[0].text,/source.*通达信/);
    assert.equal(v2.store.requireJob(one.id,job.id).status,'queued');assert.equal(v2.store.quota(one.id).used,0);
    const wrongLimitations=await rpc('submit_result',{request_id:'wrong-limits-fixture',result:{...payload.result,limitations:'none'}});
    assert.match(wrongLimitations.body.result.content[0].text,/limitations/);
    assert.equal((await rpc('submit_result',payload)).body.result.structuredContent.saved,true);
    const full=(await request('GET',`/api/runs/${job.id}`,undefined,a)).body;
    const summary=(await request('GET',`/api/runs/${job.id}?view=summary`,undefined,a)).body;
    assert.equal(summary.result.summary,full.result.summary);assert.equal(summary.input.package.files,undefined);assert.equal(summary.result.data_evidence,undefined);
    assert(full.result.data_evidence.length>0);assert.deepEqual(v2.store.requireJob(one.id,job.id).input.package.files,version.package.files);
    assert.equal((await request('GET',`/api/runs/${job.id}?view=summary`,undefined,b)).status,404);
    assert.equal(v2.store.quota(one.id).used,1);
    const scoped=v2.store.createJob(one.id,'validate',{package:version.package,scope:{mode:'industry',industries:['元器件']}},'batch-scope-fixture','model');
    const params={names:['元器件']};const membershipId=createHash('sha256').update(JSON.stringify({key:'industry_members',p:params})).digest('hex');
    v2.store.db.prepare('INSERT INTO v2_evidence VALUES(?,?,?)').run(scoped.id,membershipId,JSON.stringify({key:'industry_members',params,data:{元器件:{members:{'600000':'fixture'}}}}));
    const batchFetch=globalThis.fetch;let fetchCount=0;
    try{
      globalThis.fetch=async()=>{fetchCount++;return new Response(JSON.stringify({source:'unit fixture',data:[{date:'2026-10-14',close:10}]}));};
      const batch=await v2.engine.dataBatch(scoped,[{key:'daily',params:{code:'600000.SH'}},{key:'daily',params:{code:'600001.SH'}}]);
      assert.equal(batch.succeeded,1);assert.equal(batch.failed,1);assert.match(batch.results[1].error!,/冻结行业/);assert.equal(fetchCount,1);
      await assert.rejects(v2.engine.dataBatch(scoped,Array.from({length:21},()=>({key:'daily'}))),/1至20/);
      const reused=await v2.engine.data(scoped,'industry_members',params);assert.equal(reused.reused,true);assert.equal(fetchCount,1);
    }finally{globalThis.fetch=batchFetch;}
    assert.equal((await rpc('report_progress',{stage:'save',message:'late'})).status,401);
    const completed=v2.store.requireJob(one.id,job.id);v2.store.deliver(completed);v2.store.deliver(completed);
    assert.equal((v2.store.db.prepare('SELECT COUNT(*) n FROM v2_notifications WHERE owner=?').get(one.id) as any).n,1);
    assert.deepEqual((await request('GET','/api/notifications',undefined,b)).body,[]);
    v2.store.db.prepare('UPDATE v2_versions SET validated=1 WHERE id=?').run(version.id);
    const originalFetch=globalThis.fetch;
    try{
      globalThis.fetch=async()=>new Response(JSON.stringify({nodes:[{name:'元器件',code:'881333.SH'}]}),{status:200});
      const rejected=await request('POST','/api/runs',{version_id:version.id,scope:{mode:'industry',industries:['元件']},request_id:'invalid-industry-fixture'},a);
      assert.equal(rejected.status,422);assert.match(rejected.body.error,/元件/);
      assert.equal(v2.store.jobs(one.id).length,2);
      assert.equal(v2.store.quota(one.id).pending,0);
    }finally{globalThis.fetch=originalFetch;}
    const validation=v2.store.createJob(one.id,'validate',{package:version.package,scope:{mode:'all',industries:[]}},'validation-sampling-fixture','model');
    await assert.rejects(v2.engine.data(validation,'industry_members',{code:'881123'}),/params.names/);
    for(let i=0;i<5;i++)v2.store.db.prepare('INSERT INTO v2_evidence VALUES(?,?,?)').run(validation.id,`sample-${i}`,JSON.stringify({key:'daily',params:{code:`60000${i}.SH`}}));
    await assert.rejects(v2.engine.data(validation,'daily',{code:'600005.SH'}),/最多读取5只真实样本/);
    assert.equal(v2.store.quota(one.id).used,1);
    const passwordChange=await request('POST','/api/settings/password',{current:'test-password-123',password:'changed-password-123'},a);
    assert.equal(passwordChange.status,200);
    assert.equal((await request('GET','/api/settings',undefined,a)).status,401);
    assert.equal((await store.login('first','changed-password-123')).record.id,one.id);
  }finally{await app.close();rmSync(directory,{recursive:true,force:true});}
});
