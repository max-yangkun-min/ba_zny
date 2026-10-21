import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server/index.js';
import {defaultConfig} from '../server/config.js';
import {userClient} from '../server/ba/client.js';
import {dataClient} from '../src/data-client.js';

test('unified login binds state, browser and origin, stores credentials privately and isolates identities',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'trade-login-')),config={...defaultConfig,publicUrl:'https://trade.example',adminUserIds:['admin-id'],dataDir:directory};
 let current=await createApp(directory,{config,startWorkers:false,marketProviders:[]});
 const original=globalThis.fetch;let calls=0,fail=false;
 globalThis.fetch=async(input,init)=>{
   calls++;assert.equal(String(input),config.baUrl+'/api/auth/sdk/token');
   assert.equal(new Headers(init?.headers).get('Origin'),config.publicUrl);
   if(fail)return new Response('{}',{status:503});
   const request=JSON.parse(String(init?.body));
   return Response.json({access_token:'private-'+request.code,user:{id:request.code,username:'same-name',display_name:'同名用户',avatar_url:''}});
 };
 const headers={origin:config.publicUrl};
 async function start(){const r=await current.app.inject({method:'POST',url:'/api/auth/start',headers,payload:{}});assert.equal(r.statusCode,200);assert.match(String(r.headers['set-cookie']),/HttpOnly/);assert.match(String(r.headers['set-cookie']),/Secure/);return {body:r.json(),cookie:String(r.headers['set-cookie']).split(';')[0]};}
 async function complete(p:Awaited<ReturnType<typeof start>>,code:string,cookie=p.cookie,state=p.body.state){return current.app.inject({method:'POST',url:'/api/auth/complete',headers:{...headers,cookie},payload:{code,state}});}
 const sessionCookie=(r:any)=>String(r.headers['set-cookie']).split(',').find((s:string)=>s.trim().startsWith('ta_session='))!.trim().split(';')[0];
 try{
   assert.equal(existsSync(join(directory,'bootstrap.secret')),false);
   for(const url of ['/api/auth/login','/api/app/bootstrap','/api/settings/password'])assert.equal((await current.app.inject({method:'POST',url,payload:{}})).statusCode,404);
   assert.equal((await current.app.inject({method:'POST',url:'/api/auth/start',headers:{origin:'https://other.example'},payload:{}})).statusCode,403);
   const p=await start();assert.equal(new URL(p.body.url).searchParams.get('client_origin'),config.publicUrl);
   assert.equal((await complete(p,'admin-id','')).statusCode,400);
   assert.equal((await complete(p,'admin-id',p.cookie,'wrong')).statusCode,400);assert.equal(calls,0);
   assert.equal((await current.app.inject({method:'POST',url:'/api/auth/complete',headers:{origin:'https://other.example',cookie:p.cookie},payload:{state:p.body.state,code:'admin-id'}})).statusCode,403);assert.equal(calls,0);
   const granted=await complete(p,'admin-id');assert.equal(granted.statusCode,200);assert.equal(granted.json().record.role,'admin');
   assert.doesNotMatch(granted.body,/private-|token|baUrl/);assert.match(String(granted.headers['set-cookie']),/HttpOnly/);assert.match(String(granted.headers['set-cookie']),/Secure/);
   const adminCookie=sessionCookie(granted),owner='admin-id';
   assert.equal((await complete(p,owner)).statusCode,400);assert.equal(calls,1);
   const binding=current.v2.store.binding(owner),epoch=current.v2.store.authorizationEpoch(owner);assert.notEqual(binding.token,'private-admin-id');assert.equal(current.v2.store.decrypt(binding.token),'private-admin-id');
   const again=await complete(await start(),owner);assert.equal(again.statusCode,200);assert.equal(current.v2.store.authorizationEpoch(owner),epoch);
   const other=await complete(await start(),'other-id');assert.equal(other.statusCode,200);assert.equal(other.json().record.role,'user');
   const otherCookie=sessionCookie(other);
   current.store.save(current.store.user(owner)!,'recommendations',{summary:'private'});
   const get=(url:string,cookie:string)=>current.app.inject({method:'GET',url,headers:{cookie}});
   assert.deepEqual((await get('/api/records/recommendations',otherCookie)).json(),[]);
   assert.equal((await get('/api/records/users',otherCookie)).statusCode,403);
   const settings=await get('/api/settings',adminCookie);assert.doesNotMatch(settings.body,/baUrl|publicUrl|bladeai|connected/);
   assert.equal((await current.app.inject({method:'PATCH',url:'/api/settings',headers:{...headers,cookie:adminCookie},payload:{baUrl:'https://attacker.invalid'}})).statusCode,400);
   const failed=await start();fail=true;assert.equal((await complete(failed,'failed-id')).statusCode,502);assert.equal(current.store.user('failed-id'),null);fail=false;
   current.store.updateUser(current.store.user(owner)!,'other-id',{disabled:true});assert.equal((await get('/api/auth/me',otherCookie)).statusCode,401);
   assert.equal((await complete(await start(),'other-id')).statusCode,403);
   current.store.updateUser(current.store.user(owner)!,'other-id',{disabled:false});assert.equal((await get('/api/auth/me',otherCookie)).statusCode,401);
   const newLogin=await complete(await start(),'other-id');assert.equal(newLogin.statusCode,200);
   const currentCookie=sessionCookie(newLogin);
   const upstreamFetch=globalThis.fetch;
   globalThis.fetch=async(input,init)=>{
     const requestHeaders=Object.fromEntries(new Headers(init?.headers).entries());
     const response=await current.app.inject({method:init?.method as 'POST',url:String(input),headers:{...requestHeaders,...headers,cookie:currentCookie},...(init?.body!==undefined?{payload:String(init.body)}:{})});
     assert.equal(response.statusCode,200);
     assert.match(String(response.headers['set-cookie']),/ta_session=;/);
     return new Response(response.body,{status:response.statusCode});
   };
   try{assert.deepEqual(await dataClient.send('/api/auth/logout',{method:'POST'}),{ok:true});}
   finally{globalThis.fetch=upstreamFetch;}
   assert.equal((await get('/api/auth/me',currentCookie)).statusCode,401);assert.ok(current.v2.store.binding('other-id'));
   await current.app.close();current=await createApp(directory,{config,startWorkers:false,marketProviders:[]});
   assert.equal((await get('/api/auth/me',adminCookie)).json().record.id,owner);assert.equal(current.v2.store.decrypt(current.v2.store.binding(owner).token),'private-admin-id');
   await current.app.close();current=await createApp(directory,{config:{...config,adminUserIds:[]},startWorkers:false,marketProviders:[]});
   assert.equal((await get('/api/auth/me',adminCookie)).json().record.role,'user');assert.equal((await get('/api/records/users',adminCookie)).statusCode,403);
 }finally{globalThis.fetch=original;await current.app.close();rmSync(directory,{recursive:true,force:true});}
});

test('first login is ordinary; authorization expiry and replay cannot create a user or expose upstream errors',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'trade-login-expiry-')),config={...defaultConfig,publicUrl:'https://trade.example',dataDir:directory};
 const f=await createApp(directory,{config,startWorkers:false,marketProviders:[]}),original=globalThis.fetch,clock=Date.now;let calls=0;
 globalThis.fetch=async()=>{calls++;return Response.json({access_token:'private',user:{id:'ordinary',username:'ordinary'}});};
 try{
   const headers={origin:config.publicUrl},r=await f.app.inject({method:'POST',url:'/api/auth/start',headers,payload:{}}),cookie=String(r.headers['set-cookie']).split(';')[0],payload={state:r.json().state,code:'one'};
   Date.now=()=>clock()+300001;
   assert.equal((await f.app.inject({method:'POST',url:'/api/auth/complete',headers:{...headers,cookie},payload})).statusCode,400);assert.equal(calls,0);Date.now=clock;
   const s=await f.app.inject({method:'POST',url:'/api/auth/start',headers,payload:{}}),sc=String(s.headers['set-cookie']).split(';')[0];
   const completed=await f.app.inject({method:'POST',url:'/api/auth/complete',headers:{...headers,cookie:sc},payload:{state:s.json().state,code:'two'}});
   assert.equal(completed.json().record.role,'user');
   const client=userClient(f.v2.store,'ordinary');globalThis.fetch=async()=>new Response('{}',{status:401});
   await assert.rejects(()=>client.models.list(),/登录已过期/);
   assert.equal((f.store.db.prepare('SELECT count(*) n FROM logins').get() as any).n,0);
 }finally{Date.now=clock;globalThis.fetch=original;await f.app.close();rmSync(directory,{recursive:true,force:true});}
});
