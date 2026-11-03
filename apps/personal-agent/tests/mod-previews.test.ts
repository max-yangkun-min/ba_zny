import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testConfig,toolSource } from './support.js';
import {conversationTools} from '../server/tools.js';

test('preview capability exposes only one draft/test namespace, cannot authenticate PA or retarget writes',async()=>{
  process.argv.push('--no-listen');const{createApp}=await import('../server/index.js');
  const dir=mkdtempSync(join(tmpdir(),'pa-preview-'));const config=testConfig({dataDir:dir});const{app,engine,store}=await createApp(config);
  try{
    store.saveUser({id:'a',name:'A',avatar:null},'token');const dataset=store.modData.create('a','数据');
    engine.wake=()=>{};const task=engine.delegation.delegate('a',{title:'开发 Mod',instruction:'验证预览'});const main=store.get<import('../server/store.js').ConversationRow>('SELECT * FROM conversations WHERE task_id=?',task.id)!;store.run('UPDATE conversations SET ba_id=? WHERE id=?','preview-ba',main.id);
    const tools=new Map(conversationTools(engine,store.conversation(main.id)!).map(t=>[t.name,t]));
    const call=(name:string,input:Record<string,unknown>)=>tools.get(name)!.handler(input as never,{sessionId:'preview-ba',...toolSource(store,main.id),signal:new AbortController().signal} as never);
    const savedComponent=await call('mod_component_save',{requestId:crypto.randomUUID(),definition:{name:'依赖真实输入',view:'({config,data})=>({html:config.title.toUpperCase()+Object.keys(data.records).length,state:{}})',actions:{}}});
    assert.equal(savedComponent.isError,undefined);const configured=(savedComponent.structuredContent as {component:{id:string}}).component;
    const configuredMod=store.mods.create('a',{name:'配置预览',layout:'columns',theme:'light',instances:[{id:crypto.randomUUID(),component:configured.id,version:1,title:'面板',config:{title:'Configured'},dataSource:dataset.id}]});
    const configuredDraft=store.mods.saveDraft('a',configuredMod.id,1,configuredMod.config);const checked=await call('mod_preview',{draftId:configuredDraft.id});assert.equal(checked.isError,undefined);
    const component=store.mods.saveComponent('a',{name:'测试',view:'()=>({html:"ok",state:{}})',stateFormat:'1',dataFormat:'1',actions:{save:{description:'',write:true,code:'()=>({result:"ok",changes:[{op:"put",collection:"rows",key:"one",value:1}]})'}}});
    const instance={id:crypto.randomUUID(),component:component.id,version:1,title:'面板',config:{},dataSource:dataset.id};
    const mod=store.mods.create('a',{name:'测试',layout:'columns',theme:'light',instances:[instance]});const draft=store.mods.saveDraft('a',mod.id,1,mod.config);
    const ticket=store.mods.previewTicket('a',draft.id);const headers={authorization:`Bearer ${ticket}`,origin:config.publicUrl};
    const preview=await app.inject({url:'/api/mod-preview',headers});assert.equal(preview.statusCode,200);assert.equal(preview.json().draft.id,draft.id);
    assert.ok(!JSON.stringify(preview.json()).includes('token'));
    const history=await app.inject({url:'/api/trpc/snapshot',headers});assert.equal(history.statusCode,401,'preview token does not authenticate main API');
    const input={instanceId:instance.id,action:'save',args:{},requestId:crypto.randomUUID()};
    const wrong=await app.inject({method:'POST',url:'/api/mod-preview/action',headers,payload:{...input,binding:{modId:mod.id}}});assert.equal(wrong.statusCode,403);
    const saved=await app.inject({method:'POST',url:'/api/mod-preview/action',headers,payload:input});assert.equal(saved.statusCode,200);
    assert.equal(Object.keys(store.modData.read('a',dataset.id).records).length,0);
    assert.equal(store.modData.read('a',dataset.id,`preview:${draft.id}`).records.rows.one,1);
    const stale=await app.inject({method:'POST',url:'/api/mod-preview/action',headers,payload:{...input,requestId:crypto.randomUUID(),expectedRevision:0}});assert.equal(stale.statusCode,403);assert.match(stale.json().error,/已变化/);
    const retried=await app.inject({method:'POST',url:'/api/mod-preview/action',headers,payload:input});assert.deepEqual(retried.json(),saved.json(),'retry returns the original receipt after the data revision changed');
    store.run('UPDATE mod_preview_tickets SET expires=0');
    assert.equal((await app.inject({url:'/api/mod-preview',headers})).statusCode,403);
  }finally{await app.close();rmSync(dir,{recursive:true,force:true});}
});
