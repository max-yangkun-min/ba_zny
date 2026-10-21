import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createApp} from '../server/index.js';
import {ControlledBA} from './helpers/research-ba.js';
import {researchTools} from '../server/research/tools.js';

test('file tool captures only its bound session, pins bytes across retries, enforces revisions and owner-only attachment downloads',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'file-artifacts-')),remote=new ControlledBA();let body='first-version',reads=0,lastPath='';
  const client=remote.client();client.responseFromInit=async(path)=>{reads++;lastPath=path;return new Response(body);};
  const {app,store,strategies,research,runtime}=await createApp(directory,{clientFactory:()=>client,marketProviders:[],startWorkers:false});
  try{
    await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});
    const a=await store.login('admin','test-password-123');await store.createUser(a.record,{username:'other',password:'test-password-123'});const b=await store.login('other','test-password-123');
    // The controlled client owns no credentials; only the app's authenticated actor is exercised.
    const draft=await strategies.save(a.record.id,{files:[{path:'SKILL.md',content:'# 文件研究'},{path:'strategy.json',content:JSON.stringify({format:1,name:'文件研究',description:'受控测试',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['file']})}]});
    const run=await research.create(a.record.id,{versionId:draft.id,input:{},model:'deepseek-4.1-flash',kind:'trial',requestId:'create-file-trial'});
    research.bind(a.record.id,run.id,'owned-session');
    const actor={owner:a.record.id,researchId:run.id,sessionId:'owned-session',assertActive:()=>research.get(a.record.id,run.id)};
    const args={path:'/workspace/report.csv',requestId:'capture-first'};
    const file=await research.files.capture(actor,args.path,args.requestId,client,new AbortController().signal);
    assert.equal(lastPath,'/api/sessions/owned-session/files/%2Fworkspace%2Freport.csv');assert.equal(file.sha256,createHash('sha256').update(body).digest('hex'));
    const first=research.saveArtifact(actor,{title:'CSV结果',content:file,datasetIds:[],requestId:'file-artifact-first'});
    body='second-version';assert.deepEqual(await research.files.capture(actor,args.path,args.requestId,client,new AbortController().signal),file);assert.equal(reads,1);
    await assert.rejects(research.files.capture(actor,'/workspace/other.csv',args.requestId,client,new AbortController().signal),/其他文件/);
    await assert.rejects(research.files.capture(actor,'../secret','invalid-path',client,new AbortController().signal));assert.equal(reads,1);
    assert.throws(()=>research.saveArtifact(actor,{title:'伪造元数据',content:{...file,size:0},datasetIds:[],requestId:'forged-artifact'}),/元数据/);
    const tool=researchTools(research,()=>actor,client).find(t=>t.name==='save_file_artifact')!;
    const receipt=await tool.handler({path:args.path,id:first.id,expectedRevision:1,title:'CSV结果',datasetIds:[],requestId:'file-artifact-second'},{sessionId:actor.sessionId,signal:new AbortController().signal});
    const second=receipt.structuredContent as any;
    assert.equal(second.revision,2);assert.equal(research.artifact(a.record.id,run.id,first.id,1).content.type,'file');
    const url=`/api/workspace/research/${run.id}/artifacts/${first.id}/1/download`;
    const response=await app.inject({url,headers:{authorization:'Bearer '+a.token}});assert.equal(response.statusCode,200);assert.equal(response.body,'first-version');assert.match(response.headers['content-disposition'] as string,/attachment/);assert.equal(response.headers['x-content-type-options'],'nosniff');
    assert.equal((await app.inject({url,headers:{authorization:'Bearer '+b.token}})).statusCode,404);
    assert.equal((await app.inject({url:`/api/workspace/research/${run.id}/files/${file.fileId}`,headers:{authorization:'Bearer '+b.token}})).statusCode,404);
    // A cancelled run rejects a late file even after the SDK response arrived.
    client.responseFromInit=async()=>{research.cancel(a.record.id,run.id);return new Response('late');};
    const guarded={...actor,assertActive:()=>research.assertSession(actor)};
    await assert.rejects(research.files.capture(guarded,args.path,'capture-cancelled',client,new AbortController().signal),/已结束/);
    assert.equal((store.db.prepare('SELECT COUNT(*) n FROM research_files').get() as any).n,2);
  }finally{await runtime.close();await app.close();await rm(directory,{recursive:true,force:true});}
});
