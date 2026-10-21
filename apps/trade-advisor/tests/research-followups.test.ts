import AjvModule from 'ajv';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';
import {ControlledBA} from './helpers/research-ba.js';
async function until(check:()=>boolean){for(let i=0;i<150;i++){if(check())return;await new Promise(r=>setTimeout(r,30));}assert.fail('Run did not reach expected state');}
async function setup(){
  const directory=await mkdtemp(join(tmpdir(),'research-followups-')),remote=new ControlledBA(),f=await createApp(directory,{startWorkers:false,clientFactory:()=>remote.client(),marketProviders:[]});
  await f.store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(f.store.secretFile,'utf8')});
  const login=await f.store.login('admin','test-password-123'),owner=login.record,other=await f.store.createUser(owner,{username:'other',password:'test-password-123'}),otherLogin=await f.store.login('other','test-password-123');
  for(const user of [owner,other])f.store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(user.id,'https://controlled.invalid',f.v2.store.encrypt('controlled-token'),'controlled-user',f.v2.store.epoch(user.id));
  const draft=await f.strategies.save(owner.id,{files:[{path:'SKILL.md',content:'# 研究\n受控测试，不声称真实行情'},{path:'strategy.json',content:JSON.stringify({format:1,name:'受控方法',description:'验证迭代关系',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object',properties:{window:{type:'integer'}},additionalProperties:false},deliveries:['markdown']})}]});
  const version=await f.strategies.publish(owner.id,draft.id,draft.revision,'publish-fixture'),original=await f.research.create(owner.id,{versionId:version.id,input:{window:20},model:'deepseek-4.1-flash',requestId:'original-fixture'});
  f.research.bind(owner.id,original.id,'original-fixture');f.research.submit({owner:owner.id,researchId:original.id,sessionId:'original-fixture',assertActive:()=>{}},{summary:'原始判断与证据不可改写',outcome:'analysis',artifacts:[],datasetIds:[],requestId:'original-submit'});f.research.finish(owner.id,original.id);
  const request=async(path:string,body:any,token=login.token)=>{const r=await f.app.inject({method:'POST',url:path,payload:body,headers:{authorization:'Bearer '+token}});return {status:r.statusCode,body:r.json()};};
  return {...f,owner,other,remote,version,original,login,otherLogin,request,close:async()=>{await f.app.close();await rm(directory,{recursive:true,force:true});}};
}

test('explanation and improvement preserve original evidence, survive replay and remain private',async()=>{
  const f=await setup();try{
    const before=f.research.get(f.owner.id,f.original.id),url='/api/workspace/research/'+before.id;
    assert.equal((await f.request(url+'/explain',{question:'为什么？',requestId:'foreign-explain'},f.otherLogin.token)).status,404);
    assert.equal((await f.request(url+'/improve',{requestId:'foreign-improve'},f.otherLogin.token)).status,404);
    const first=await f.request(url+'/explain',{question:'主要依据是什么？',requestId:'explain-fixture'});assert.equal(first.status,202);assert.equal(first.body.kind,'explanation');assert.deepEqual(first.body.input,before.input);
    assert.equal((await f.request(url+'/explain',{question:'主要依据是什么？',requestId:'explain-fixture'})).body.id,first.body.id);
    assert.equal((await f.request(url+'/explain',{question:'另一个问题',requestId:'explain-fixture'})).status,409);
    assert.equal(f.v2.store.quota(f.owner.id).pending,0);
    f.runtime.pump();await until(()=>!!f.research.get(f.owner.id,first.body.id).sessionId);const session=f.research.get(f.owner.id,first.body.id).sessionId!;
    const context=(await f.remote.call(session,'read_research_context',{})).structuredContent as any;assert.equal(context.research.explanation.question,'主要依据是什么？');
    const source=(await f.remote.call(session,'read_original_research',{})).structuredContent as any;assert.equal(source.original.delivery.summary,before.delivery!.summary);
    await f.remote.call(session,'submit_research',{summary:'解释是新报告',outcome:'analysis',artifacts:[],datasetIds:[],requestId:'explain-submit'});f.remote.end(session);await until(()=>f.research.get(f.owner.id,first.body.id).status==='completed');
    const improved=await f.request(url+'/improve',{requestId:'improve-fixture'});assert.equal(improved.status,201);assert.deepEqual((await f.request(url+'/improve',{requestId:'improve-fixture'})).body,improved.body);
    const conversation=f.conversations.get(f.owner.id,improved.body.id);assert.equal(conversation.originalResearchId,before.id);assert.equal((await f.strategies.get(f.owner.id,conversation.draftId)).version,null);
    const turn=await f.conversations.send(f.owner.id,conversation.id,{message:'请增加流动性过滤，先解释改动',requestId:'improvement-turn'});assert.deepEqual(turn.creationOrigin,{originalResearchId:before.id});
    f.runtime.pump();await until(()=>!!f.research.get(f.owner.id,turn.id).sessionId);const creation=f.research.get(f.owner.id,turn.id).sessionId!;assert.equal(((await f.remote.call(creation,'read_original_research',{})).structuredContent as any).original.id,before.id);
    f.runtime.cancel(f.owner.id,turn.id);assert.deepEqual(f.research.get(f.owner.id,before.id),before);assert.equal((await f.strategies.get(f.owner.id,f.version.id)).hash,f.version.hash);
  }finally{await f.close();}
});

test('application lazy tools enforce owner, confirmation, revisions, idempotency and canceled session invalidation',async()=>{
  const f=await setup();try{
    const run=await f.runtime.enqueue(f.owner.id,{versionId:f.version.id,input:{window:20},kind:'trial',requestId:'tool-session-fixture'});f.runtime.pump();await until(()=>!!f.research.get(f.owner.id,run.id).sessionId);const session=f.research.get(f.owner.id,run.id).sessionId!;
    const registered=[...f.remote.providers.values()].flat(),ajv=new (AjvModule as any)({strict:false,validateFormats:false});for(const tool of registered.filter(t=>['save_observation','prepare_backtest','start_research_review','read_evaluation','improve_research_strategy'].includes(t.name))){assert.ok((tool.outputSchema as any).properties?.id,tool.name);assert.ok(ajv.compile(tool.inputSchema));assert.ok(ajv.compile(tool.outputSchema));}
    const schedule={versionId:f.version.id,input:{window:20},model:'deepseek-4.1-flash',time:'14:30',enabled:true,requestId:'tool-observation'};
    await assert.rejects(f.remote.call(session,'save_observation',{schedule,confirmed:false}),/明确确认/);
    const saved=(await f.remote.call(session,'save_observation',{schedule,confirmed:true})).structuredContent as any;
    assert.equal(((await f.remote.call(session,'save_observation',{schedule,confirmed:true})).structuredContent as any).id,saved.id);
    const schema=registered.find(t=>t.name==='save_observation')!.outputSchema;assert.equal(ajv.validate(schema,saved),true,JSON.stringify(ajv.errors));
    const paused=(await f.remote.call(session,'set_observation_enabled',{id:saved.id,enabled:false,expectedRevision:saved.revision,requestId:'pause-observation',confirmed:true})).structuredContent as any;assert.equal(paused.enabled,false);
    await assert.rejects(f.remote.call(session,'set_observation_enabled',{id:saved.id,enabled:true,expectedRevision:saved.revision,requestId:'stale-observation',confirmed:true}),/已修改/);
    assert.equal(f.observations.list(f.other.id).length,0);
    await assert.rejects(f.remote.call(session,'read_evaluation',{id:'nonexistent'}),/不存在/);
    const review=(await f.remote.call(session,'start_research_review',{originalResearchId:f.original.id,asOf:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'}),requestId:'tool-review-fixture',confirmed:true})).structuredContent as any;assert.equal(review.kind,'review');
    f.runtime.cancel(f.owner.id,run.id);await assert.rejects(f.remote.call(session,'list_observations',{}),/失效|结束|停止|不可用/);
    assert.equal(f.v2.store.quota(f.owner.id).pending,0);
  }finally{await f.close();}
});

test('version comparison separates draft revisions and refuses performance attribution across different assumptions',async()=>{
  const f=await setup();try{
    const draft=await f.strategies.editVersion(f.owner.id,f.version.id,'comparison-draft');
    const trial=await f.research.create(f.owner.id,{versionId:draft.id,input:{window:20},model:'deepseek-4.1-flash',kind:'trial',requestId:'comparison-trial'});
    const changed=await f.strategies.save(f.owner.id,{id:draft.id,expectedRevision:draft.revision,files:draft.files.map(file=>file.path==='SKILL.md'?{...file,content:file.content+'\n新增流动性条件'}:file)});
    let comparison=await f.strategies.compare(f.owner.id,f.version.id,changed.id);assert.equal(comparison.evidence.right.runCount,0);assert.equal(comparison.evidence.left.completed,1);assert.equal(comparison.changes.length,1);
    assert.equal(f.research.get(f.owner.id,trial.id).strategyHash,draft.hash);
    const version=await f.strategies.publish(f.owner.id,changed.id,changed.revision,'comparison-publish');
    const next=await f.research.create(f.owner.id,{versionId:version.id,input:f.original.input,model:'deepseek-4.1-flash',requestId:'comparison-run'});f.research.bind(f.owner.id,next.id,'comparison-session');f.research.submit({owner:f.owner.id,researchId:next.id,sessionId:'comparison-session',assertActive:()=>{}},{summary:'受控新判断',outcome:'no_recommendation',artifacts:[],datasetIds:[],requestId:'comparison-submit'});f.research.finish(f.owner.id,next.id);
    comparison=await f.strategies.compare(f.owner.id,f.version.id,version.id);assert.equal(comparison.evidence.decisions.length,1);assert.equal(comparison.evidence.decisions[0].comparable,false);assert.equal(comparison.evidence.decisions[0].outcomeChanged,true);
    const seed={mode:'snapshot-price',input:{},start:'2025-01-02',end:'2025-01-03',frequency:'daily',scope:{classification:'sw',version:'native',industries:['controlled']},model:'deepseek-4.1-flash',initialCapital:1000000,slippageBps:0,signal:{title:'决策',codeField:'code',actionField:'action'}};
    for(const [i,v] of [f.version,version].entries()){
      const job={id:'comparison-job-'+i,status:'completed',preflightId:'controlled',request:{...seed,versionId:v.id,assumptions:{entry:'open',holdDays:i?10:5,position:10,cost:0.2,benchmark:'000300.SH',adjustment:'none'}},strategyHash:v.hash,datasetIds:['controlled-shared-dataset'],days:[],researchIds:{},completedDays:0,result:{return_pct:i?15:10,max_drawdown_pct:2,benchmark_return_pct:1},error:null,created:new Date().toISOString(),updated:new Date().toISOString()};
      f.store.db.prepare('INSERT INTO research_backtests(id,owner,request_id,epoch,authorization,body,decisions) VALUES(?,?,?,?,?,?,?)').run(job.id,f.owner.id,job.id,'controlled','controlled',JSON.stringify(job),'[]');
    }
    comparison=await f.strategies.compare(f.owner.id,f.version.id,version.id);assert.equal(comparison.evidence.performance[0].comparable,false);assert.equal(comparison.evidence.performance[0].returnDifference,null);
    await assert.rejects(f.strategies.compare(f.other.id,f.version.id,version.id),/不存在/);
  }finally{await f.close();}
});
