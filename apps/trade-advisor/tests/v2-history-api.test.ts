import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {createApp} from '../server/index.js';
test('Historical prefetch requires admin, freezes bounded parameters and consumes no recommendation quota or model',async()=>{
 const path=mkdtempSync(join(tmpdir(),'trade-history-api-')),{app,store,v2}=await createApp(path);v2.engine.closed=true;
 try{
  await store.bootstrap({username:'admin',password:'test-password-123',secret:readFileSync(store.secretFile,'utf8')});const a=await store.login('admin','test-password-123');await store.createUser(a.record,{username:'other',password:'test-password-123'});const b=await store.login('other','test-password-123');
  const req=(token:string,url:string,payload?:any)=>app.inject({method:payload?'POST':'GET',url,headers:{authorization:`Bearer ${token}`},payload});
  assert.equal((await req('invalid','/api/backtests/data')).statusCode,401);assert.equal((await req(b.token,'/api/backtests/data')).statusCode,403);
  const data={code:'600000.SH',start:'2024-01-02',end:'2024-01-08',request_id:'history-valid-fixture'};
  assert.equal((await req(b.token,'/api/backtests/data-check',data)).statusCode,403);
  assert.equal((await req(a.token,'/api/backtests/data-check',{...data,end:'2099-01-01'})).statusCode,400);
  assert.equal(v2.store.jobs(a.record.id).length,0);const before=v2.store.quota(a.record.id);
  v2.engine.client=()=>{throw new Error('must not call BA');};const r=await req(a.token,'/api/backtests/data-check',{...data,owner:b.record.id});assert.equal(r.statusCode,202);const j=r.json();assert.equal(j.owner,a.record.id);assert.equal(j.model,null);assert.equal(j.input.history,true);assert.deepEqual(v2.store.quota(a.record.id),before);
  assert.equal((await req(a.token,'/api/backtests/data-check',data)).json().id,j.id);
 }finally{await app.close();assert(path.startsWith(join(tmpdir(),'trade-history-api-')));rmSync(path,{recursive:true,force:true});}
});
