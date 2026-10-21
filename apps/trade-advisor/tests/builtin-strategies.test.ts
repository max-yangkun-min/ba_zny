import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {StrategyService} from '../server/strategies/service.js';
import {installBuiltinStrategies} from '../server/strategies/builtin.js';
import {validateSchema} from '../server/strategies/schema.js';

test('three real builtin packages are shared immutable publications and copy to a private draft',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'builtin-strategies-')),store=new Store(directory);
  try{
    await store.bootstrap({username:'admin',password:'test-password-123',secret:await readFile(store.secretFile,'utf8')});
    const owner=(await store.login('admin','test-password-123')).record,other=await store.createUser(owner,{username:'other',password:'test-password-123'});
    const service=new StrategyService(store,directory);await installBuiltinStrategies(service);await installBuiltinStrategies(service);
    const list=service.list(owner.id);assert.equal(list.length,3);assert(list.every(p=>p.source==='builtin'&&p.version===1));
    for(const p of list){assert.deepEqual((await validateSchema(p.manifest.inputSchema,{securities:['600000.SH','300130.SZ']})).securities,['600000.SH','300130.SZ']);await assert.rejects(validateSchema(p.manifest.inputSchema,{securities:['invalid']}),/契约校验失败/);}
    assert.deepEqual(service.list(other.id).map(p=>p.id).sort(),list.map(p=>p.id).sort());
    const python=list.find(p=>p.manifest.name==='趋势回踩观察')!,qualitative=list.find(p=>p.manifest.name==='事件与公告研究')!;
    const pack=await service.get(owner.id,python.id);assert(pack.files.some(f=>f.path==='mcp.json'));assert(pack.files.some(f=>f.path==='python/compute.py'));assert(pack.files.some(f=>f.path==='python/launch.py'));
    assert(!(await service.get(owner.id,qualitative.id)).files.some(f=>f.path==='mcp.json'));
    await assert.rejects(service.save(owner.id,{id:pack.id,expectedRevision:pack.revision,files:pack.files}),/不可编辑/);
    const copy=await service.copy(other.id,pack.id,'copy-builtin-first');assert.equal(copy.source,'private');assert.equal(copy.version,null);assert.equal(copy.hash,pack.hash);
    await assert.rejects(service.get(owner.id,copy.id),/不存在/);
    const next=pack.files.map(f=>f.path==='SKILL.md'?{...f,content:f.content+'\n新的方法修订\n'}:f);
    await service.installBuiltin('trend-pullback',next);
    assert.equal((await service.get(owner.id,pack.id)).hash,pack.hash);
    assert.deepEqual(service.list(owner.id).filter(p=>p.strategyId===pack.strategyId).map(p=>p.version).sort(),[1,2]);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});
