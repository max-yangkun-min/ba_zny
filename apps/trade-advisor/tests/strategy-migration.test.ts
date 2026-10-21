import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {V2Store} from '../server/v2-store.js';
import {StrategyService} from '../server/strategies/service.js';
import {LegacyStrategyImport} from '../server/strategies/legacy.js';

test('explicit legacy import is an idempotent private draft with preserved source and no inherited validation',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'strategy-import-')),store=new Store(directory);
  try{
    await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});
    const owner=(await store.login('admin','test-password-123')).record,other=await store.createUser(owner,{username:'other',password:'test-password-123'});
    const legacy=new V2Store(store,directory),strategies=new StrategyService(store,directory),imports=new LegacyStrategyImport(store,legacy,strategies),version=legacy.strategies(owner.id)[0].latest;
    const count=(store.db.prepare('SELECT COUNT(*) n FROM v2_versions').get() as any).n;
    const [a,b]=await Promise.all([imports.import(owner.id,version.id,'import-original-a',()=>{}),imports.import(owner.id,version.id,'import-original-b',()=>{})]);
    assert.equal(a.id,b.id);assert.equal(a.version,null);assert.equal(a.source,'legacy');
    assert(a.files.find(f=>f.path==='SKILL.md')!.content.includes(version.package.principles));
    assert.equal(a.files.find(f=>f.path==='compute.py')!.content,version.package.files.find(f=>f.path==='compute.py')!.content);
    assert.equal(legacy.version(owner.id,version.id).hash,version.hash);assert.equal((store.db.prepare('SELECT COUNT(*) n FROM v2_versions').get() as any).n,count);
    await assert.rejects(strategies.get(other.id,a.id),/不存在/);
    assert.notEqual((await imports.import(other.id,version.id,'import-other-owner',()=>{})).id,a.id);
    await assert.rejects(imports.import(owner.id,version.id,'bad',()=>{}),/请求标识/);
    const edited=await strategies.save(owner.id,{id:a.id,expectedRevision:a.revision,files:a.files.map(f=>f.path==='SKILL.md'?{...f,content:f.content+'\n私有修改'}:f)});
    assert.equal((await imports.import(owner.id,version.id,'import-original-c',()=>{})).revision,edited.revision);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('iterating a private published version preserves its strategy family and shows immutable file changes',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'strategy-diff-')),store=new Store(directory);
  try{
    await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});const owner=(await store.login('admin','test-password-123')).record,other=await store.createUser(owner,{username:'other',password:'test-password-123'});
    const strategies=new StrategyService(store,directory),files=[{path:'SKILL.md',content:'# 方法一'},{path:'strategy.json',content:JSON.stringify({format:1,name:'研究',description:'方法比较',conditions:[],flow:[],dataRequirements:[],deliveries:['markdown'],inputSchema:{type:'object'}})}];
    const draft=await strategies.save(owner.id,{files}),first=await strategies.publish(owner.id,draft.id,draft.revision,'publish-diff-first'),edit=await strategies.editVersion(owner.id,first.id,'edit-diff-version');
    assert.equal(edit.strategyId,first.strategyId);assert.equal(edit.version,null);
    const changed=await strategies.save(owner.id,{id:edit.id,expectedRevision:edit.revision,files:edit.files.map(f=>f.path==='SKILL.md'?{...f,content:'# 方法二'}:f)}),second=await strategies.publish(owner.id,changed.id,changed.revision,'publish-diff-second');
    assert.equal(second.version,2);assert.equal((await strategies.get(owner.id,first.id)).hash,first.hash);
    const diff=await strategies.compare(owner.id,first.id,second.id);assert.deepEqual(diff.changes,[{path:'SKILL.md',kind:'modified',before:'# 方法一',after:'# 方法二'}]);
    await assert.rejects(strategies.compare(other.id,first.id,second.id),/不存在/);
    assert.notEqual((await strategies.copy(owner.id,second.id,'fork-diff-version')).strategyId,first.strategyId);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});
