import {seedAdmin,seedUser,login as fixtureLogin} from './identity.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';

test('workspace routes derive ownership from login, preserve versions and enforce credential revocation',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'workspace-api-')),f=await createApp(dir);
  const request=async(method:any,url:string,payload:any,token:string)=>{const r=await f.app.inject({method,url,payload,headers:{authorization:'Bearer '+token}});return {status:r.statusCode,body:r.json()};};
  try{
    seedAdmin(f.store);
    const a=await fixtureLogin(f.store,'admin');await seedUser(f.store,'second','user');const b=await fixtureLogin(f.store,'second');
    assert.equal((await request('GET','/api/workspace/strategies',undefined,'invalid')).status,401);
    const files=[{path:'SKILL.md',content:'# 研究\n用可获得资料回答问题。'},{path:'strategy.json',content:JSON.stringify({format:1,name:'研究',description:'只做定性研究',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['markdown']})}];
    assert.equal((await request('POST','/api/workspace/strategies',{files,owner:b.record.id,requestId:'foreign-owner'},a.token)).status,422);
    const saved=await request('POST','/api/workspace/strategies',{files,requestId:'create-package'},a.token);assert.equal(saved.status,200);
    assert.equal((await request('GET','/api/workspace/strategies/'+saved.body.id,undefined,b.token)).status,404);
    assert.deepEqual((await request('GET','/api/workspace/strategies',undefined,b.token)).body.filter((s:any)=>s.source!=='builtin'),[]);
    const published=await request('POST','/api/workspace/strategies/'+saved.body.id+'/publish',{revision:saved.body.revision,requestId:'publish-package'},a.token);assert.equal(published.status,200);assert.equal(published.body.version,1);
    const research=await f.research.create(a.record.id,{versionId:published.body.id,input:{},model:'deepseek-4.1-flash',requestId:'create-research'},()=>{f.store.authenticate(a.token);});
    f.research.bind(a.record.id,research.id,'controlled-session');
    const researchActor={owner:a.record.id,researchId:research.id,sessionId:'controlled-session',assertActive:()=>{f.store.authenticate(a.token);}};
    const artifact=f.research.saveArtifact(researchActor,{title:'研究依据',content:{type:'markdown',text:'受控测试资料'},datasetIds:[],requestId:'api-artifact'});
    f.research.message(researchActor,{kind:'finding',text:'已形成报告',blocks:[{type:'artifact',artifactId:artifact.id,revision:1}],requestId:'api-message'});
    assert.equal((await request('GET','/api/workspace/research/'+research.id,undefined,a.token)).status,200);
    assert.equal((await request('GET','/api/workspace/research/'+research.id,undefined,b.token)).status,404);
    assert.deepEqual((await request('GET','/api/workspace/research',undefined,b.token)).body,[]);
    assert.equal((await request('GET','/api/workspace/research/'+research.id+'/messages',undefined,a.token)).body.length,1);
    assert.equal((await request('GET','/api/workspace/research/'+research.id+'/messages?after=1',undefined,a.token)).body.length,0);
    assert.equal((await request('GET','/api/workspace/research/'+research.id+'/messages?after=NaN',undefined,a.token)).status,422);
    assert.equal((await request('GET','/api/workspace/research/'+research.id+'/artifacts/'+artifact.id+'/1',undefined,b.token)).status,404);
    assert.equal((await request('PATCH','/api/workspace/strategies/'+published.body.id,{files,expectedRevision:published.body.revision,requestId:'overwrite-version'},a.token)).status,409);
    assert.equal((await request('POST','/api/market/batch',{queries:[{capability:'daily',source:'tdx',params:{codes:['invalid']}}]},a.token)).status,422);
    const blocked=await request('POST','/api/market/query',{capability:'daily',source:'tdx',params:{codes:['600000.SH']},asOf:'2021-01-04T15:00:00+08:00'},a.token);assert.equal(blocked.status,200);assert.equal(blocked.body.status,'unavailable');assert.equal(blocked.body.access.providerRequests,0);
    assert.equal((await request('GET','/api/market/datasets/'+blocked.body.id,undefined,b.token)).status,404);
    f.store.logout(a.token);assert.equal((await request('GET','/api/workspace/strategies/'+saved.body.id,undefined,a.token)).status,401);
    assert.equal((await request('GET','/api/workspace/research/'+research.id+'/messages',undefined,a.token)).status,401);
    // Newly added evidence must not prevent the existing account-deletion operation.
    const fresh=await fixtureLogin(f.store,'admin');const ordinary=await f.strategies.save(b.record.id,{files});assert.ok(ordinary.id);
    f.store.deleteUser(fresh.record,b.record.id);assert.equal(f.store.user(b.record.id),null);
  }finally{await f.app.close();await rm(dir,{recursive:true,force:true});}
});
