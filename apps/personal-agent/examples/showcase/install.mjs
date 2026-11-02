// Run inside an existing PA production package; no server or runner is started.
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { showcases, definition, layout } from './index.mjs';
const owner=process.argv[2];
if(!owner)throw Error('Usage: node examples/showcase/install.mjs <existing-user-id> [--archive-existing]');
process.argv.push('--no-listen');
const { createApp }=await import(pathToFileURL(resolve('dist/server/index.js')).href);
const {app,engine,store}=await createApp();
try {
  const identity=await engine.blade.client(owner).json('GET','/api/auth/me');
  if((identity.user?.id??identity.id)!==owner)throw Error('User identity mismatch');
  const previous=store.mods.list(owner);
  const installed=store.transaction(()=>showcases.map(sample=>{
    const existing=previous.find(mod=>mod.config.name===sample.name&&!mod.archived);
    // Re-running the installer preserves edits to the sample's business records.
    const original=existing?.config.instances[0];
    const component=store.mods.saveComponent(owner,definition(sample),original?.component);
    const dataset=original?.dataSource??store.modData.create(owner,`${sample.name} · 模拟业务`).id;
    if(!original?.dataSource){
      for(const [key,value] of Object.entries(sample.records))store.run('INSERT INTO mod_records VALUES(?,?,?,?,?)',dataset,'live','items',key,JSON.stringify(value));
    }
    const instance={id:original?.id??randomUUID(),component:component.id,version:component.version,title:sample.name,config:{sample:sample.key,description:sample.subtitle,simulated:true},dataSource:dataset};
    const config={name:sample.name,theme:'light',layout:layout(sample,instance.id),instances:[instance]};
    const mod=existing?store.mods.update(owner,existing.id,existing.revision,config):store.mods.create(owner,config);
    return {name:sample.name,id:mod.id,revision:mod.revision,instanceId:instance.id,dataSource:dataset};
  }));
  const kept=new Set(installed.map(mod=>mod.id));
  if(process.argv.includes('--archive-existing'))for(const mod of previous)if(!mod.archived&&!kept.has(mod.id))store.mods.archive(owner,mod.id,true);
  console.log(JSON.stringify({installed,archived:process.argv.includes('--archive-existing')?previous.filter(mod=>!mod.archived&&!kept.has(mod.id)).map(mod=>({id:mod.id,name:mod.config.name})):[]}));
} finally {await app.close();}
