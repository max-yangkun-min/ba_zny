import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createApp} from '../server/index.js';

test('legacy writes and MCP are retired while owned records, accounts and configuration remain readable',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'legacy-archive-')),f=await createApp(directory,{startWorkers:false,marketProviders:[]});
  try{
    await f.store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(f.store.secretFile,'utf8')});const a=await f.store.login('admin','test-password-123');await f.store.createUser(a.record,{username:'other',password:'test-password-123'});const b=await f.store.login('other','test-password-123');
    f.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(a.record.id,'https://controlled.invalid',f.v2.store.encrypt('controlled-token'),'controlled-user',f.v2.store.epoch(a.record.id));
    const version=f.v2.store.version(a.record.id,'builtin-trend-v1'),job=f.v2.store.createJob(a.record.id,'recommend',{package:version.package,scope:{mode:'all',industries:[]}},'archived-run','controlled');f.v2.store.finish(job.id,'failed',null,'旧错误记录');
    const request=(method:any,url:string,token=a.token,payload?:any)=>f.app.inject({method,url,headers:{authorization:'Bearer '+token},payload});
    const routes:[string,string][]=[['POST','/api/runs'],['POST','/api/runs/'+job.id+'/retry'],['POST','/api/strategies/generate'],['POST','/api/strategies/drafts'],['POST','/api/creation-chats'],['POST','/api/backtests'],['POST','/api/backtests/data-check'],['POST','/api/reviews'],['POST','/api/reviews/analyze'],['POST','/api/subscriptions'],['PATCH','/api/subscriptions/missing'],['POST','/api/mcp'],['GET','/api/mcp'],['POST','/api/integrations/tdx/probes'],['POST','/api/records/recommendations'],['POST','/api/gap-up/rules-config']];
    for(const [method,url] of routes){const response=await request(method,url,a.token,method==='GET'?undefined:{});assert.equal(response.statusCode,410,url+': '+response.body);}
    assert.equal((await request('GET','/api/runs/'+job.id)).json().error,'旧错误记录');assert.equal((await request('GET','/api/runs/'+job.id,b.token)).statusCode,404);
    assert.equal((await request('GET','/api/strategies')).statusCode,200);assert.equal((await request('GET','/api/settings')).statusCode,200);assert.equal((await request('PATCH','/api/settings',a.token,{displayName:'保留配置'})).statusCode,200);
    const cap=f.v2.store.capability(job.id);assert.equal((await request('GET','/api/auth/me',cap)).statusCode,401);
    assert.equal(f.v2.store.jobs(a.record.id).length,1);assert.equal(f.v2.store.quota(a.record.id).pending,0);
  }finally{await f.app.close();await rm(directory,{recursive:true,force:true});}
});

test('restart archives old pending jobs and releases reservations without altering completed historical results',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'legacy-retirement-'));let f=await createApp(directory,{startWorkers:false,marketProviders:[]});
  try{
    await f.store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(f.store.secretFile,'utf8')});const {record:owner}=await f.store.login('admin','test-password-123');
    f.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(owner.id,'https://controlled.invalid',f.v2.store.encrypt('controlled-token'),'controlled-user',f.v2.store.epoch(owner.id));
    const pending=f.v2.store.createJob(owner.id,'recommend',{},'legacy-pending','controlled'),finished=f.v2.store.createJob(owner.id,'probe',{},'legacy-finished',null);f.v2.store.finish(finished.id,'completed',{source:'controlled archival fixture'},null);const before=f.v2.store.requireJob(owner.id,finished.id);
    assert.equal(f.v2.store.quota(owner.id).pending,1);await f.app.close();f=await createApp(directory,{startWorkers:false,marketProviders:[]});assert.equal(f.v2.store.requireJob(owner.id,pending.id).status,'canceled');assert.equal(f.v2.store.quota(owner.id).pending,0);assert.deepEqual(f.v2.store.requireJob(owner.id,finished.id),before);
  }finally{await f.app.close();await rm(directory,{recursive:true,force:true});}
});
