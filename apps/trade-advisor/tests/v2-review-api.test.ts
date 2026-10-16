import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createApp} from '../server/index.js';import {DEFAULT_ASSUMPTIONS} from '../shared/v2.js';
test('Review freezes original scope, rejects foreign IDs and invalid dates and cannot query unrelated securities',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'trade-review-api-')),{app,store,v2}=await createApp(directory);v2.engine.closed=true;
 try{
  await store.bootstrap({username:'admin',password:'test-password-123',secret:readFileSync(store.secretFile,'utf8')});const login=await store.login('admin','test-password-123');
  const other=await store.createUser(login.record,{username:'other',password:'test-password-123'}),otherToken=(await store.login('other','test-password-123')).token;
  v2.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(login.record.id,'https://example.invalid',v2.store.encrypt('fixture'),login.record.id,v2.store.epoch(login.record.id));
  const version=v2.store.version(login.record.id,'builtin-trend-v1'),scope={mode:'industry',industries:['fixture industry']};
  const rec=v2.store.createJob(login.record.id,'recommend',{package:version.package,version_id:version.id,scope,assumptions:DEFAULT_ASSUMPTIONS},'review-original-fixture','model');
  v2.store.finish(rec.id,'completed',{summary:'fixture',picks:[{code:'600000.SH',action:'observe'}],assumptions:DEFAULT_ASSUMPTIONS},null);
  const req=(token:string,payload:any)=>app.inject({method:'POST',url:'/api/reviews',headers:{authorization:`Bearer ${token}`},payload});
  assert.equal((await req(otherToken,{recommendation_id:rec.id,request_id:'review-foreign-fixture'})).statusCode,404);
  assert.equal((await req(login.token,{recommendation_id:rec.id,as_of:'2026-02-30',request_id:'review-date-fixture'})).statusCode,400);
  const before=v2.store.quota(login.record.id);const response=await req(login.token,{recommendation_id:rec.id,owner:other.id,scope:{mode:'all',industries:[]},request_id:'review-valid-fixture'});
  assert.equal(response.statusCode,202);const j=response.json();assert.equal(j.owner,login.record.id);assert.deepEqual(j.input.scope,scope);assert.equal(j.input.version_id,version.id);assert.deepEqual(v2.store.quota(login.record.id),before);
  await assert.rejects(v2.engine.data(j,'daily',{code:'600999.SH'}),/复盘证券/);
  const originalClient=v2.engine.client;v2.engine.client=(()=>({models:{list:async()=>({models:[{id:'box22/model'}],default:'box22/model'})}})) as any;
  const intelligent=await app.inject({method:'POST',url:'/api/reviews/analyze',headers:{authorization:`Bearer ${login.token}`},payload:{recommendation_id:rec.id,owner:other.id,scope:{mode:'all'},request_id:'intelligent-review-fixture'}});
  assert.equal(intelligent.statusCode,202);const ai=intelligent.json();assert.equal(ai.kind,'review_analysis');assert.equal(ai.model,'box22/model');assert.deepEqual(ai.input.scope,scope);assert.equal(ai.owner,login.record.id);assert.deepEqual(v2.store.quota(login.record.id),before);
  await assert.rejects(v2.engine.data(ai,'daily',{code:'600999.SH'}),/复盘证券/);await assert.rejects(v2.engine.data(ai,'industry_members',{names:scope.industries}),/冻结/);
  assert.equal((await app.inject({method:'POST',url:'/api/reviews/analyze',headers:{authorization:`Bearer ${otherToken}`},payload:{recommendation_id:rec.id,request_id:'intelligent-foreign-fixture'}})).statusCode,404);
  v2.engine.client=originalClient;
  await v2.engine.cancel(login.record.id,j.id);await assert.rejects(v2.engine.data(j,'daily',{code:'600000.SH'}),/失效/);
 }finally{await app.close();assert(directory.startsWith(join(tmpdir(),'trade-review-api-')));rmSync(directory,{recursive:true,force:true});}
});
