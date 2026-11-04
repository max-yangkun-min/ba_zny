import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { testConfig } from './support.js';

process.argv.push('--no-listen');
const { createApp } = await import('../server/index.js');

test('切换核验主账号归属，区分 OAuth/BA 身份，刷新持久保存且不改写旧会话',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'pa-accounts-'));
  const config=testConfig({dataDir:directory});
  const {app,store,engine}=await createApp(config);
  store.saveUser({id:'parent-ba',name:'主账号',avatar:null},'parent-token');
  engine.wake=()=>{};
  engine.prepareMain=()=>{}; // This fixture verifies identity and HTTP/storage boundaries, not runner execution.
  const accounts=[{id:'child-oauth',name:'客户跟进',avatar_url:'',status:'active'}];
  const requested:string[]=[];
  engine.blade.client=(owner:string)=>{
    assert.equal(owner,'parent-ba');
    return {auth:{subaccounts:async()=>({items:accounts}),createSubaccount:async()=>accounts[0],getMe:async()=>({id:owner,display_name:'主账号'}),subaccountCredential:async(id:string)=>{
      requested.push(id);if(id!==accounts[0].id)throw new Error('not owned');
      return {account:accounts[0],access_token:'child-token'};
    }}} as unknown as BladeClient;
  };
  engine.blade.updateToken=()=>{};
  t.mock.method(globalThis,'fetch',async(_input: Parameters<typeof fetch>[0],options?: RequestInit)=>{
    assert.equal(new Headers(options?.headers).get('Authorization'),'Bearer child-token');
    return Response.json({id:'child-ba',username:'generated',display_name:'客户跟进',avatar_url:null});
  });

  try {
    const original=store.login('parent-ba');
    const call=(session:string,payload:{id:string|null})=>app.inject({method:'POST',url:'/api/accounts/switch',headers:{origin:config.publicUrl},cookies:{pa_session:session},payload});
    assert.equal((await call(original,{id:'stranger-oauth'})).statusCode,502);
    assert.equal(store.authenticate(original),'parent-ba');
    const switched=await call(original,{id:'child-oauth'});assert.equal(switched.statusCode,200,switched.body);
    assert.equal(switched.body.includes('child-token'),false);
    const selected=switched.cookies.find(c=>c.name==='pa_session')!.value;
    assert.equal(store.authenticate(original),undefined);
    assert.equal(store.authenticate(selected),'child-ba');assert.equal(store.loginActor(selected),'parent-ba');
    assert.equal(store.token('parent-ba'),'parent-token');assert.equal(store.token('child-ba'),'child-token');
    // Another document now sends the new shared cookie but its old displayed owner.
    const stale = await app.inject({method:'POST',url:'/api/trpc/send?batch=1',cookies:{pa_session:selected},headers:{origin:config.publicUrl,'x-pa-account':'parent-ba'},payload:{}});
    assert.equal(stale.statusCode,409);
    assert.equal(stale.headers['x-pa-account'],'child-ba');
    assert.equal((await app.inject({url:'/api/trpc/snapshot?account=parent-ba',cookies:{pa_session:selected}})).statusCode,409);
    const list=(await app.inject({url:'/api/accounts',cookies:{pa_session:selected}})).json();
    assert.equal(list.selectedId,'child-oauth');assert.equal(list.main.id,'parent-ba');
    const main=store.main('parent-ba');const child=store.main('child-ba');assert.notEqual(main.id,child.id);
    store.insertMessage('parent-ba','assistant','主账号资料',[]);
    store.insertMessage('child-ba','assistant','子账号资料',[]);
    assert.deepEqual(store.messages('child-ba').map(m=>m.content),['子账号资料']);
    const parentFile=await store.saveFile('parent-ba','parent.txt','text/plain',Buffer.from('private parent'),main.id);
    const childFile=await store.saveFile('child-ba','child.txt','text/plain',Buffer.from('child result'),child.id);
    assert.equal((await app.inject({url:`/api/files/${parentFile.id}`,cookies:{pa_session:selected}})).statusCode,404);
    assert.equal((await app.inject({url:`/api/files/${childFile.id}`,cookies:{pa_session:selected}})).body,'child result');
    const snapshot=(await app.inject({url:'/api/trpc/snapshot?batch=1&input=%7B%7D',cookies:{pa_session:selected}})).json()[0].result.data;
    assert.deepEqual(snapshot.messages.map((m:{content:string})=>m.content),['子账号资料']);
    assert.equal(snapshot.conversations[0].id,child.id);
    const returned=await call(selected,{id:null});assert.equal(returned.statusCode,200);
    const parentSession=returned.cookies.find(c=>c.name==='pa_session')!.value;
    assert.equal(store.authenticate(parentSession),'parent-ba');assert.equal(store.authenticate(selected),undefined);
    assert.deepEqual(requested,['stranger-oauth','child-oauth']);
    assert.equal(store.conversation(child.id)?.owner,'child-ba');
  } finally {await app.close();rmSync(directory,{recursive:true,force:true});}
});
