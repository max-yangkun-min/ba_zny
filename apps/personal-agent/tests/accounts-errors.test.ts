import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import {BladeClient} from '@blade-hq/agent-client';
import {registerAccounts} from '../server/accounts.js';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {testConfig} from './support.js';

async function setup() {
 const directory=mkdtempSync(join(tmpdir(),'pa-accounts-errors-'));
 const logs:string[]=[];
 const app=Fastify({logger:{level:'error',stream:{write:(line:string)=>logs.push(line)}}});
 await app.register(cookie);
 const config=testConfig({dataDir:directory});
 const store=new Store(directory,config);store.saveUser({id:'parent',name:'主账号',avatar:null},'private-parent-token');
 const engine=new Engine(store,config);const client=new BladeClient({baseUrl:config.baUrl,token:'private-parent-token',tokenStorage:'memory'});
 engine.blade.client=()=>client;registerAccounts(app,engine);
 const session=store.login('parent');
 return {app,store,logs,call:()=>app.inject({url:'/api/accounts',cookies:{pa_session:session}}),close:async()=>{await app.close();client.hub.disposeAll();client.socket().disconnect();await engine.close();store.close();rmSync(directory,{recursive:true,force:true})}};
}

test('HTTP 200 HTML from BA is diagnosed as a remote JSON parse failure, not a local database failure',async t=>{
 const s=await setup();try{
  t.mock.method(globalThis,'fetch',async()=>new Response('<!doctype html><title>Blade Auth</title><p>private-upstream-token</p>',{status:200,headers:{'content-type':'application/json'}}));
  const response=await s.call();assert.equal(response.statusCode,502);
  assert.match(response.json().error,/账号服务/);
  const entry=s.logs.map(line=>JSON.parse(line)).find(log=>log.msg==='account list failed');
  assert.equal(entry.stage,'ba');assert.equal(entry.step,'fetch');assert.equal(entry.errorName,'SyntaxError');
  assert.doesNotMatch(s.logs.join(''),/private-parent-token|private-upstream-token|<!doctype|Bearer/);
 }finally{await s.close()}
});

test('HTTP errors from BA are logged by status without SDK response bodies or credentials',async t=>{
 const s=await setup();try{
  t.mock.method(globalThis,'fetch',async()=>Response.json({detail:'private-upstream-token Bearer private-parent-token'},{status:503}));
  assert.equal((await s.call()).statusCode,502);
  const entry=s.logs.map(line=>JSON.parse(line)).find(log=>log.msg==='account list failed');
  assert.equal(entry.stage,'ba');assert.equal(entry.upstreamStatus,503);
  assert.doesNotMatch(s.logs.join(''),/private-parent-token|private-upstream-token|Bearer/);
 }finally{await s.close()}
});

test('local account projection failures are logged separately and return 500, not an upstream 502',async t=>{
 const s=await setup();try{
  t.mock.method(globalThis,'fetch',async()=>Response.json({items:[]}));
  const original=s.store.profile.bind(s.store);t.mock.method(s.store,'profile',()=>{throw new Error('private-local-token')});
  const response=await s.call();assert.equal(response.statusCode,500);assert.match(response.json().error,/资料/);
  const entry=s.logs.map(line=>JSON.parse(line)).find(log=>log.msg==='account list failed');
  assert.equal(entry.stage,'local');assert.equal(entry.step,'profile');assert.equal(entry.errorName,'Error');assert.equal(entry.upstreamStatus,undefined);
  assert.doesNotMatch(s.logs.join(''),/private-parent-token|private-local-token|Bearer/);
  t.mock.method(s.store,'profile',original);
 }finally{await s.close()}
});

test('a valid empty list from the real SDK still returns the main account and no selected child',async t=>{
 const s=await setup();try{
  t.mock.method(globalThis,'fetch',async()=>Response.json({items:[]}));
  const response=await s.call();assert.equal(response.statusCode,200);assert.deepEqual(response.json(),{main:s.store.profile('parent'),accounts:[],selectedId:null});assert.equal(s.logs.length,0);
 }finally{await s.close()}
});
