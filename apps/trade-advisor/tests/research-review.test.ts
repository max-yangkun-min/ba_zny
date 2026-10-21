import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createApp} from '../server/index.js';
import {ControlledBA} from './helpers/research-ba.js';
async function until(check:()=>boolean){for(let i=0;i<100;i++){if(check())return;await new Promise(r=>setTimeout(r,30));}assert.fail('Review state not reached');}
test('review HTTP and tools keep the original judgment, reject other owners, use no quota and save a separate report',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'research-review-')),remote=new ControlledBA(),f=await createApp(dir,{clientFactory:()=>remote.client(),marketProviders:[],startWorkers:false});
 try{
  await f.store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(f.store.secretFile,'utf8')});const a=await f.store.login('admin','test-password-123');await f.store.createUser(a.record,{username:'other',password:'test-password-123'});const b=await f.store.login('other','test-password-123');
  f.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(a.record.id,'https://controlled.invalid',f.v2.store.encrypt('controlled-token'),'controlled',f.v2.store.epoch(a.record.id));
  const draft=await f.strategies.save(a.record.id,{files:[{path:'SKILL.md',content:'# 受控策略\n使用真实证据。'},{path:'strategy.json',content:JSON.stringify({format:1,name:'复盘测试',description:'领域测试',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['markdown']})}]});const version=await f.strategies.publish(a.record.id,draft.id,draft.revision,'review-publish');
  const original=await f.research.create(a.record.id,{versionId:version.id,input:{scope:'原始范围'},model:'deepseek-4.1-flash',requestId:'review-original'});f.research.bind(a.record.id,original.id,'original-session');const actor={owner:a.record.id,researchId:original.id,sessionId:'original-session',assertActive:()=>{}};
  const artifact=f.research.saveArtifact(actor,{title:'原始判断',content:{type:'markdown',text:'原条件与观察计划'},datasetIds:[],requestId:'original-artifact'});f.research.submit(actor,{summary:'待下一交易日观察',outcome:'analysis',artifacts:[{id:artifact.id,revision:1}],datasetIds:[],requestId:'original-submit'});f.research.finish(a.record.id,original.id);
  const body={originalResearchId:original.id,asOf:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),requestId:'review-start'};
  const post=(token:string,payload:any)=>f.app.inject({method:'POST',url:'/api/workspace/reviews',headers:{authorization:'Bearer '+token},payload});
  assert.equal((await post(b.token,body)).statusCode,404);assert.equal((await post(a.token,{...body,asOf:'2026-99-99'})).statusCode,422);assert.equal((await post(a.token,{...body,owner:b.record.id})).statusCode,422);
  const response=await post(a.token,body);assert.equal(response.statusCode,202);const run=response.json();assert.equal((await post(a.token,body)).json().id,run.id);assert.equal(f.v2.store.quota(a.record.id).pending,0);assert.equal(run.strategyHash,original.strategyHash);assert.deepEqual(run.input,original.input);
  f.runtime.pump();await until(()=>!!f.research.get(a.record.id,run.id).sessionId);const session=f.research.get(a.record.id,run.id).sessionId!;await until(()=>remote.uniqueExecutions===1);
  const progress=await f.app.inject({method:'GET',url:`/api/workspace/research/${run.id}/progress`,headers:{authorization:'Bearer '+a.token}});assert.equal(progress.statusCode,200);assert.equal(progress.json().run.timeoutSeconds,f.runtime.journal.get(run.id).timeout);
  assert.equal((await f.app.inject({method:'GET',url:`/api/workspace/research/${run.id}/progress`,headers:{authorization:'Bearer '+b.token}})).statusCode,404);
  const context=(await remote.call(session,'read_original_research',{})).structuredContent as any;assert.equal(context.original.delivery.summary,'待下一交易日观察');assert.equal(context.artifacts[0].content.text,'原条件与观察计划');
  await assert.rejects(remote.call(session,'market_daily',{source:'baostock',codes:['600000.SH'],end:'2099-01-01'}),/不能晚于/);
  const report=(await remote.call(session,'save_artifact',{title:'复盘报告',content:{type:'markdown',text:'尚不可评估：没有成交证据。保留原条件，等待下一交易日。'},datasetIds:[],requestId:'review-artifact'})).structuredContent as any;
  await remote.call(session,'submit_research',{summary:'等待成交，尚不可评估',outcome:'analysis',artifacts:[{id:report.id,revision:1}],datasetIds:[],requestId:'review-submit'});remote.end(session);await until(()=>f.research.get(a.record.id,run.id).status==='completed');assert.equal(f.v2.store.quota(a.record.id).used,1);assert.equal(f.research.get(a.record.id,original.id).delivery?.summary,'待下一交易日观察');assert.equal(f.research.artifact(a.record.id,original.id,artifact.id,1).content.type,'markdown');
 }finally{await f.app.close();await rm(dir,{recursive:true,force:true});}
});
