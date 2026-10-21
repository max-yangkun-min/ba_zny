import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {StrategyService} from '../server/strategies/service.js';
import {ResearchService,type ResearchActor} from '../server/research/service.js';
import {createResearchSession} from '../server/ba/research-session.js';
import {MarketService} from '../server/market/service.js';
import type {BladeClient,ProviderTool} from '@blade-hq/agent-client';
import {createRequire} from 'node:module';

async function setup(){
  const directory=await mkdtemp(join(tmpdir(),'research-')),store=new Store(directory);
  await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});
  const {record:a}=await store.login('admin','test-password-123'),b=await store.createUser(a,{username:'second',password:'second-password-123'});
  const strategies=new StrategyService(store,directory),service=new ResearchService(store,strategies);
  const files=[{path:'SKILL.md',content:'# 研究\n依据证据定性判断。'},{path:'strategy.json',content:JSON.stringify({format:1,name:'定性研究',description:'纯定性',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object',properties:{window:{type:'integer',minimum:1,default:20}},additionalProperties:false},deliveries:['markdown']})}];
  const draft=await strategies.save(a.id,{files,requestId:'draft-first'}),version=await strategies.publish(a.id,draft.id,draft.revision,'publish-first');
  const create=(requestId:string)=>service.create(a.id,{versionId:version.id,input:{},model:'deepseek-4.1-flash',requestId});
  return {directory,store,a,b,strategies,service,draft,version,create,close:async()=>{store.close();await rm(directory,{recursive:true,force:true});}};
}
test('research freezes published inputs and persists messages, immutable delivery revisions and completion separately',async()=>{
  const f=await setup();try{
    const r=await f.create('create-first');assert.equal(r.input.window,20);assert.equal(r.strategyHash,f.version.hash);
    assert.equal((await f.create('create-first')).id,r.id);assert.equal(f.service.list(f.a.id).length,1);
    await assert.rejects(f.service.create(f.a.id,{versionId:f.draft.id,input:{},model:r.model,requestId:'draft-research'}),/已发布/);
    await assert.rejects(f.service.create(f.a.id,{versionId:f.version.id,input:{window:0},model:r.model,requestId:'invalid-research'}),/校验/);
    f.service.bind(f.a.id,r.id,'actual-session');const actor:ResearchActor={owner:f.a.id,researchId:r.id,sessionId:'actual-session',assertActive:()=>{}};
    const message={kind:'progress' as const,text:'已读取研究范围',blocks:[],requestId:'message-first'};
    assert.equal(f.service.message(actor,message).sequence,1);assert.equal(f.service.message(actor,message).sequence,1);
    assert.throws(()=>f.service.message(actor,{...message,text:'不同内容'}),/其他内容/);
    const v1=f.service.saveArtifact(actor,{title:'研究报告',content:{type:'markdown',text:'原始判断'},datasetIds:[],requestId:'artifact-first'});
    const delivery={summary:'当前无推荐',artifacts:[{id:v1.id,revision:1}],datasetIds:[],outcome:'no_recommendation' as const,requestId:'submit-first'};
    f.service.submit(actor,delivery);assert.equal(f.service.get(f.a.id,r.id).status,'running');
    const v2=f.service.saveArtifact(actor,{id:v1.id,expectedRevision:1,title:v1.title,content:{type:'markdown',text:'补充说明'},datasetIds:[],requestId:'artifact-second'});
    assert.equal(v2.revision,2);assert.equal(f.service.get(f.a.id,r.id).delivery!.artifacts[0].revision,1);
    assert.throws(()=>f.service.saveArtifact(actor,{id:v1.id,expectedRevision:1,title:v1.title,content:v1.content,datasetIds:[],requestId:'artifact-stale'}),/已更新/);
    const reopened=new ResearchService(f.store,f.strategies);assert.equal(reopened.messages(f.a.id,r.id).length,1);assert.equal(reopened.artifact(f.a.id,r.id,v1.id,1).content.type,'markdown');
    assert.equal(reopened.finish(f.a.id,r.id).status,'completed');assert.throws(()=>reopened.submit(actor,delivery),/已结束/);
  }finally{await f.close();}
});
test('foreign IDs, session mismatch, revoked credentials and cancellation block late writes',async()=>{
  const f=await setup();try{
    const r=await f.create('create-owner');f.service.bind(f.a.id,r.id,'session-owner');
    const actor:ResearchActor={owner:f.a.id,researchId:r.id,sessionId:'session-owner',assertActive:()=>{}};
    const artifact=f.service.saveArtifact(actor,{title:'结果',content:{type:'markdown',text:'证据'},datasetIds:[],requestId:'artifact-owner'});
    assert.throws(()=>f.service.get(f.b.id,r.id),/不存在/);assert.throws(()=>f.service.artifact(f.b.id,r.id,artifact.id,1),/不存在/);
    assert.throws(()=>f.service.message({...actor,sessionId:'foreign'},{kind:'finding',text:'发现',blocks:[],requestId:'wrong-session'}),/不匹配/);
    assert.throws(()=>f.service.message({...actor,assertActive:()=>{throw new Error('revoked');}},{kind:'finding',text:'发现',blocks:[],requestId:'revoked-token'}),/revoked/);
    const other=await f.create('create-other');f.service.bind(f.a.id,other.id,'session-other');
    assert.throws(()=>f.service.message({...actor,researchId:other.id,sessionId:'session-other'},{kind:'delivery',text:'跨研究引用',blocks:[{type:'artifact',artifactId:artifact.id,revision:1}],requestId:'cross-research'}),/不存在/);
    assert.equal(f.service.messages(f.a.id,other.id).length,0);
    f.service.cancel(f.a.id,r.id);assert.throws(()=>f.service.submit(actor,{summary:'迟到',artifacts:[],datasetIds:[],outcome:'no_recommendation',requestId:'late-submit'}),/已结束/);
    assert.equal(f.service.finish(f.a.id,r.id).status,'canceled');assert.equal(f.service.finish(f.a.id,other.id).status,'failed');
  }finally{await f.close();}
});

test('public SDK adapter registers typed tools before creating a session and binds every write to that session',async()=>{
  const f=await setup(),market=new MarketService(f.store,f.directory,[]);try{
    const run=await f.create('sdk-research');let tools:ProviderTool[]=[],registered=false,disposed=false,revoked=false;
    const client={models:{list:async()=>({models:[{id:run.model}],default:run.model})},connectToolProvider:(p:any)=>{
      tools=p.tools;return {url:'blade-rpc://test-provider',ready:async()=>{registered=true;},dispose:()=>{disposed=true;}};
    },sessions:{create:async(definition:any)=>{
      assert.equal(registered,true);assert.equal(definition.config.mcpSources[0].exposure,'lazy');assert.equal(definition.config.model,run.model);
      assert.deepEqual(definition.skills[0].files,f.version.files);assert.equal(definition.config.mcpSources[0].bearer_token,'controlled-provider-capability');
      return {sessionId:'sdk-session',dispose:()=>{}};
    }}} as unknown as BladeClient;
    const connection=await createResearchSession({client,owner:f.a.id,researchId:run.id,providerId:'test-provider',capability:'controlled-provider-capability',marketCredential:'controlled-market-credential',assertActive:()=>{if(revoked)throw new Error('revoked');},strategies:f.strategies,research:f.service,market});
    const Ajv=createRequire(import.meta.url)('ajv'),ajv=new Ajv({strict:false,validateFormats:false});
    for(const t of tools){assert.ok(ajv.compile(t.inputSchema));assert.ok(ajv.compile(t.outputSchema));}
    const signal=new AbortController().signal,message=tools.find(t=>t.name==='send_user_message')!;
    const input={kind:'progress',text:'已开始研究',blocks:[],requestId:'sdk-message'};
    assert.equal((await message.handler(input,{sessionId:'foreign-session',signal})).isError,true);
    const saved=await message.handler(input,{sessionId:'sdk-session',signal});assert.ok(ajv.validate(message.outputSchema,saved.structuredContent),ajv.errorsText());
    assert.equal(f.service.messages(f.a.id,run.id).length,1);
    const context=await tools.find(t=>t.name==='read_research_context')!.handler({},{sessionId:'sdk-session',signal});
    assert.equal((context.structuredContent!.research as any).input.window,20);assert.ok(ajv.validate(tools[0].outputSchema,context.structuredContent),ajv.errorsText());
    revoked=true;await assert.rejects(message.handler({...input,requestId:'sdk-revoked'},{sessionId:'sdk-session',signal}),/revoked/);revoked=false;
    f.service.cancel(f.a.id,run.id);assert.equal((await message.handler({...input,requestId:'sdk-canceled'},{sessionId:'sdk-session',signal})).isError,true);
    connection.dispose();assert.equal(disposed,true);
  }finally{await market.close();await f.close();}
});

test('unavailable requested model never silently switches or creates a BA session',async()=>{
  const f=await setup(),market=new MarketService(f.store,f.directory,[]);try{
    const run=await f.create('unavailable-model');let connects=0;
    const client={models:{list:async()=>({models:[{id:run.model}],default:'other-model',unavailableModelIds:[run.model]})},connectToolProvider:()=>{connects++;throw new Error('must not connect');}} as unknown as BladeClient;
    await assert.rejects(createResearchSession({client,owner:f.a.id,researchId:run.id,providerId:'test-provider',capability:'controlled-provider-capability',marketCredential:'controlled-market-credential',assertActive:()=>{},strategies:f.strategies,research:f.service,market}),/模型.*不可用/);
    assert.equal(connects,0);assert.equal(f.service.get(f.a.id,run.id).status,'queued');
  }finally{await market.close();await f.close();}
});


test('strategy-owned signal limits reject unselected raw buys and allow a corrected immutable delivery',async()=>{
  const f=await setup();try{
    const manifest={...f.version.manifest,inputSchema:{type:'object',properties:{count:{type:'integer',minimum:0,default:1,'x-signal-limit':'buy'}},additionalProperties:false}};
    const files=[{path:'SKILL.md',content:'# 最终信号使用包内数量上限'},{path:'strategy.json',content:JSON.stringify(manifest)}];
    const draft=await f.strategies.save(f.a.id,{files,requestId:'limit-draft-first'}),version=await f.strategies.publish(f.a.id,draft.id,draft.revision,'limit-publish-first');
    const r=await f.service.create(f.a.id,{versionId:version.id,input:{},model:'deepseek-4.1-flash',kind:'trial',requestId:'limit-create-first'});assert.deepEqual(r.signalLimits,[{action:'buy',limit:1,parameter:'count'}]);
    f.service.bind(f.a.id,r.id,'limit-session');const actor={owner:f.a.id,researchId:r.id,sessionId:'limit-session',assertActive:()=>{}};
    const raw=f.service.saveArtifact(actor,{title:'原始计算',content:{type:'table',columns:[{key:'code',label:'证券'},{key:'action',label:'动作'}],rows:[{code:'600000.SH',action:'buy'},{code:'000001.SZ',action:'buy',selected:'否'}]},datasetIds:[],requestId:'limit-raw-table'});
    const body={summary:'只选择1只',outcome:'recommendations' as const,artifacts:[{id:raw.id,revision:1}],datasetIds:[],decisionArtifact:{id:raw.id,revision:1},requestId:'limit-submit-first'};
    assert.throws(()=>f.service.submit(actor,body),/超过策略冻结参数count=1/);assert.equal(f.service.get(f.a.id,r.id).delivery,null);
    const fixed=f.service.saveArtifact(actor,{id:raw.id,expectedRevision:1,title:'最终动作',content:{type:'table',columns:[{key:'code',label:'证券'},{key:'action',label:'动作'}],rows:[{code:'600000.SH',action:'buy'},{code:'000001.SZ',action:'observe'}]},datasetIds:[],requestId:'limit-fixed-table'});
    f.service.submit(actor,{...body,artifacts:[{id:fixed.id,revision:2}],decisionArtifact:{id:fixed.id,revision:2}});assert.equal(f.service.get(f.a.id,r.id).delivery!.decisionArtifact!.revision,2);
    const bad={...manifest,inputSchema:{type:'object',properties:{count:{type:'string','x-signal-limit':'buy'}}}};
    await assert.rejects(f.strategies.save(f.a.id,{files:[files[0],{path:'strategy.json',content:JSON.stringify(bad)}],requestId:'limit-invalid-draft'}),/x-signal-limit/);
  }finally{await f.close();}
});
