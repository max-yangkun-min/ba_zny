import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {conversationTools} from '../server/tools.js';
const directory=mkdtempSync(join(tmpdir(),'pa-management-catalog-'));
const config={dataDir:directory,baUrl:'http://ba.test',publicUrl:'http://pa.test',port:3100};
const store=new Store(directory,config),engine=new Engine(store,config);engine.wake=()=>{};
try{
 store.saveUser({id:'alice',name:'Alice',avatar:null},'fixture-token');
 const roles=Object.fromEntries((['main'] as const).map(role=>{
  const conversation=store.createConversation('alice',role,null,role);
  return [role,conversationTools(engine,conversation).map(({name,description,inputSchema,annotations})=>({name,description,inputSchema,annotations}))];
 }));
 process.stdout.write(JSON.stringify(roles));
}finally{engine.close();store.close();rmSync(directory,{recursive:true,force:true});}
