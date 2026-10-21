import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {StrategyService,checkFiles} from '../server/strategies/service.js';
import {validateSchema} from '../server/strategies/schema.js';

const files=(name='观察策略')=>[
  {path:'SKILL.md',content:'# '+name+'\n结合证据进行定性研究，缺少资料时说明原因。'},
  {path:'strategy.json',content:JSON.stringify({format:1,name,description:'定性分析，不要求固定计算脚本',conditions:[],dataRequirements:[],flow:['读取输入','形成研究报告'],inputSchema:{type:'object',properties:{window:{type:'integer',minimum:1,default:20}},additionalProperties:false},deliveries:['markdown']})},
];
async function setup(){const directory=await mkdtemp(join(tmpdir(),'strategy-packages-')),store=new Store(directory);await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});const a=await store.login('admin','test-password-123');const b=await store.createUser(a.record,{username:'second',password:'second-password-123'});return {directory,store,a,b,service:new StrategyService(store,directory),close:async()=>{store.close();await rm(directory,{recursive:true,force:true});}};}

test('file packages support qualitative strategies, immutable publication, revisions and owner isolation',async()=>{
  const f=await setup();try{
    const draft=await f.service.save(f.a.record.id,{files:files(),requestId:'create-first'});
    assert.equal(draft.version,null);assert.equal(draft.files.length,2);
    await assert.rejects(f.service.get(f.b.id,draft.id),(e:any)=>e.statusCode===404);
    const version=await f.service.publish(f.a.record.id,draft.id,draft.revision,'publish-first');assert.equal(version.version,1);
    const edited=await f.service.save(f.a.record.id,{id:draft.id,expectedRevision:draft.revision,files:files('新策略'),requestId:'edit-first'});
    assert.equal((await f.service.get(f.a.record.id,version.id)).hash,version.hash);
    assert.equal((await f.service.get(f.a.record.id,draft.id,draft.revision)).hash,draft.hash);
    await assert.rejects(f.service.save(f.a.record.id,{id:version.id,expectedRevision:version.revision,files:files()}),(e:any)=>e.statusCode===409);
    await assert.rejects(f.service.save(f.a.record.id,{id:draft.id,expectedRevision:draft.revision,files:files()}),(e:any)=>e.statusCode===409);
    const copy=await f.service.copy(f.b.id,version.id,'copy-private').catch(e=>e);assert.equal(copy.statusCode,404);
    assert.notEqual(edited.hash,draft.hash);
    await writeFile(join(f.directory,'research/strategies',f.a.record.id,version.id,version.revision,'SKILL.md'),'tampered',{mode:0o600}).then(()=>assert.rejects(f.service.get(f.a.record.id,version.id),/hash/)).catch((e:any)=>{if(e.code!=='EACCES'&&e.code!=='EPERM')throw e;});
  }finally{await f.close();}
});

test('concurrent identical saves and publications replay one receipt without duplicate versions',async()=>{
  const f=await setup();try{
    const owner=f.a.record.id;
    const [a,b]=await Promise.all([f.service.save(owner,{files:files(),requestId:'same-create'}),f.service.save(owner,{files:files(),requestId:'same-create'})]);assert.equal(a.id,b.id);
    const [v,w]=await Promise.all([f.service.publish(owner,a.id,a.revision,'same-publish'),f.service.publish(owner,a.id,a.revision,'same-publish')]);assert.equal(v.id,w.id);
    assert.equal(f.service.list(owner).length,2);
    await assert.rejects(f.service.save(owner,{files:files('different'),requestId:'same-create'}),(e:any)=>e.statusCode===409);
    const changed=await f.service.save(owner,{id:a.id,expectedRevision:a.revision,files:files('changed')});
    assert.notEqual(changed.revision,a.revision);
    assert.equal((await f.service.save(owner,{files:files(),requestId:'same-create'})).revision,a.revision);
  }finally{await f.close();}
});

test('schema validation applies defaults, rejects invalid input, async schemas and escaping paths',async()=>{
  const checked=await checkFiles(files());assert.deepEqual(await validateSchema(checked.manifest.inputSchema,{}),{window:20});
  await assert.rejects(validateSchema(checked.manifest.inputSchema,{window:0}),(e:any)=>e.statusCode===422);
  await assert.rejects(validateSchema({type:'object',$async:true},undefined,true),/Asynchronous/);
  await assert.rejects(checkFiles([...files(),{path:'../escape',content:'x'}]),(e:any)=>e.statusCode===422);
  const f=await setup();try{let guards=0;await assert.rejects(f.service.save(f.a.record.id,{files:files()},()=>{if(++guards>1)throw new Error('revoked');}),/revoked/);assert.equal(f.service.list(f.a.record.id).length,0);}finally{await f.close();}
});
