import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';
import {ControlledBA} from './helpers/research-ba.js';
async function until(check:()=>boolean){for(let i=0;i<100;i++){if(check())return;await new Promise(r=>setTimeout(r,30));}assert.fail('Restart condition not reached');}
test('complete application and SQLite reopen recover an acknowledged background run without resending or charging twice',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'research-reopen-')),remote=new ControlledBA();remote.unknownAck=true;
 const open=async()=>{const app=await createApp(dir,{clientFactory:()=>remote.client(),marketProviders:[],startWorkers:false});return app;};let f=await open();
 try{
  await f.store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(f.store.secretFile,'utf8')});const login=await f.store.login('admin','test-password-123'),owner=login.record.id;
  f.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(owner,'https://controlled.invalid',f.v2.store.encrypt('controlled-token'),'controlled',f.v2.store.epoch(owner));
  const draft=await f.strategies.save(owner,{files:[{path:'SKILL.md',content:'# 重启恢复\n测试用策略'},{path:'strategy.json',content:JSON.stringify({format:1,name:'重启恢复',description:'隔离测试',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['markdown']})}]});const version=await f.strategies.publish(owner,draft.id,draft.revision,'restart-publish');
  const headers={authorization:'Bearer '+login.token},payload={versionId:version.id,input:{},requestId:'restart-http'};
  const response=await f.app.inject({method:'POST',url:'/api/workspace/research',headers,payload});assert.equal(response.statusCode,202);const run=response.json();f.runtime.pump();await until(()=>remote.uniqueExecutions===1);for(let i=0;i<220;i++)f.runtime.journal.event(run.id,'progress-test-'+i,'tool','真实测试事件'+i);
  assert.equal((await f.app.inject({method:'GET',url:'/api/workspace/research/'+run.id+'/progress'})).statusCode,401);
  const progress=await f.app.inject({method:'GET',url:'/api/workspace/research/'+run.id+'/progress',headers});assert.equal(progress.statusCode,200);assert.equal(progress.json().events.length,8);assert.equal(progress.json().events.at(-1).text,'真实测试事件219');assert.equal(progress.json().run.hasDelivery,false);assert(!JSON.stringify(progress.json()).includes('marketSecret'));
  const outsider=await f.store.createUser(login.record,{username:'progress_other',password:'test-password-123'}),otherLogin=await f.store.login(outsider.username,'test-password-123');assert.equal((await f.app.inject({method:'GET',url:'/api/workspace/research/'+run.id+'/progress',headers:{authorization:'Bearer '+otherLogin.token}})).statusCode,404);
  const before=f.runtime.journal.get(run.id),sessionId=f.research.get(owner,run.id).sessionId!;await f.app.close();
  f=await open();assert.equal(f.store.authenticate(login.token).id,owner);assert.equal(f.v2.store.quota(owner).pending,1);f.runtime.pump();await until(()=>remote.providers.has(f.runtime.journal.get(run.id).providerId)&&f.runtime.journal.get(run.id).receipt?.status==='accepted');assert.equal(remote.sendCalls,1);assert.equal(remote.creates,1);assert.equal(f.runtime.journal.get(run.id).prepared?.requestId,before.prepared?.requestId);
  await remote.call(sessionId,'submit_research',{summary:'恢复后完成，无重复发送',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'restart-result'});remote.end(sessionId);await until(()=>f.research.get(owner,run.id).status==='completed');assert.equal(f.v2.store.quota(owner).used,1);
  const duplicate=await f.app.inject({method:'POST',url:'/api/workspace/research',headers,payload});assert.equal(duplicate.json().id,run.id);assert.equal(f.v2.store.quota(owner).used,1);
 }finally{await f.app.close();await rm(dir,{recursive:true,force:true});}
});
