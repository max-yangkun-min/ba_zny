import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {V2Store} from '../server/v2-store.js';
import {EmailService,EMAIL_FOOTER} from '../server/email.js';
import {emailTools} from '../server/email-tools.js';
import {createApp} from '../server/index.js';
import {ControlledBA} from './helpers/research-ba.js';
import {seedAdmin,seedUser} from './identity.js';

const input={requestId:'email-first',to:['recipient@example.com'],subject:'研究报告',body:'见附件',html:'<html><body>见附件</body></html>'};
const guard=()=>{};
async function setup(){
  const directory=await mkdtemp(join(tmpdir(),'trade-email-'));
  let store=new Store(directory);seedAdmin(store);seedUser(store,'alice');seedUser(store,'bob');
  let auth=new V2Store(store,directory),time=Date.now();
  const calls:{url:string;options:RequestInit}[]=[];
  let respond=async()=>Response.json({id:'provider-email',last_event:'delivered'});
  const fetcher=(async(url,options)=>{calls.push({url:String(url),options:options!});return respond();}) as typeof fetch;
  let email=new EmailService(auth,fetcher,()=>time);
  return {get store(){return store;},get email(){return email;},calls,
    respond:(fn:typeof respond)=>{respond=fn;},advance:(ms:number)=>{time+=ms;},
    restart:()=>{store.close();store=new Store(directory);auth=new V2Store(store,directory);email=new EmailService(auth,fetcher,()=>time);},
    close:async()=>{store.close();await rm(directory,{recursive:true,force:true});}};
}

test('identities and encrypted configuration survive restart; accepted retries do not resubmit or cross owners',async()=>{
  const f=await setup();try{
    await assert.rejects(f.email.send('test-alice',input,async()=>[],guard),/未启用/);
    f.email.configure(true,'private-mail-key');const identity=await f.email.identity('test-alice');
    assert.notEqual(identity.address,(await f.email.identity('test-bob')).address);
    const original={...input,attachments:[{name:'report.txt',content:'report'}]};
    const reordered={attachments:[{content:'report',name:'report.txt'}],html:input.html,body:input.body,subject:input.subject,to:input.to,requestId:input.requestId};
    const results=await Promise.all([original,reordered].map(args=>f.email.send('test-alice',args,async()=>[{filename:'report.txt',content:Buffer.from('report').toString('base64'),content_type:'text/plain'}],guard)));
    assert.equal(results[0].status,'accepted');assert.deepEqual(results[0],results[1]);assert.equal(f.calls.length,1);
    const message=JSON.parse(f.calls[0].options.body as string);
    assert.ok(message.from.includes(identity.address));assert.ok(message.text.endsWith(EMAIL_FOOTER));assert.ok(message.html.includes(EMAIL_FOOTER+'</p></body>'));
    assert.equal(Buffer.from(message.attachments[0].content,'base64').toString(),'report');
    const row=f.store.db.prepare('SELECT payload FROM email_deliveries').get() as any;
    assert.ok(!row.payload.includes('private-mail-key'));assert.ok(!row.payload.includes('研究报告'));
    assert.ok(!(f.store.db.prepare('SELECT value FROM email_settings').get() as any).value.includes('private-mail-key'));
    f.restart();assert.deepEqual(await f.email.identity('test-alice'),identity);
    await f.email.send('test-alice',reordered,async()=>{throw new Error('must use snapshot');},guard);assert.equal(f.calls.length,1);
    await assert.rejects(f.email.send('test-alice',{...original,subject:'改写'},async()=>[],guard),/另一封/);
    await assert.rejects(f.email.delivery('test-bob',input.requestId),/找不到/);
    assert.equal((await f.email.delivery('test-alice',input.requestId)).status,'delivered');
    f.store.deleteUser(f.store.user('test-admin')!,'test-alice');assert.equal(f.store.db.prepare('SELECT * FROM email_deliveries').get(),undefined);
  }finally{await f.close();}
});

test('uncertain requests retain frozen payload and provider key across restart and reject expired retries',async()=>{
  const f=await setup();try{
    f.email.configure(true,'private-mail-key');f.respond(async()=>{throw new Error('network');});
    await assert.rejects(f.email.send('test-alice',input,async()=>[],guard),/待确认/);
    const original=f.calls[0].options;
    f.restart();f.email.configure(true,'replacement-key');f.respond(async()=>Response.json({error:'denied'},{status:403}));
    const reordered={body:input.body,html:input.html,subject:input.subject,to:input.to,requestId:input.requestId};
    await assert.rejects(f.email.send('test-alice',reordered,async()=>[],guard));
    assert.deepEqual(f.calls[1].options.headers,original.headers);assert.equal(f.calls[1].options.body,original.body);
    assert.equal((await f.email.delivery('test-alice',input.requestId)).status,'uncertain');
    f.advance(23*3600_000);await assert.rejects(f.email.send('test-alice',input,async()=>[],guard),/安全重试期限/);assert.equal(f.calls.length,2);
  }finally{await f.close();}
});

test('explicit rejection permits retry with corrected configuration; guard is rechecked after attachment IO',async()=>{
  const f=await setup();try{
    f.email.configure(true,'wrong-key');f.respond(async()=>Response.json({error:'denied'},{status:403}));
    await assert.rejects(f.email.send('test-alice',input,async()=>[],guard),/明确未发送/);
    assert.equal((await f.email.delivery('test-alice',input.requestId)).status,'rejected');
    f.email.configure(true,'corrected-key');f.respond(async()=>Response.json({id:'fixed'}));
    assert.equal((await f.email.send('test-alice',input,async()=>[],guard)).emailId,'fixed');
    assert.notDeepEqual(f.calls[0].options.headers,f.calls[1].options.headers);
    let active=true;
    await assert.rejects(f.email.send('test-alice',{...input,requestId:'cancelled-send'},async()=>{active=false;return [];},()=>{if(!active)throw new Error('cancelled');}),/cancelled/);
    assert.equal(f.calls.length,2);
  }finally{await f.close();}
});

async function until(check:()=>boolean){for(let i=0;i<100;i++){if(check())return;await new Promise(r=>setTimeout(r,20));}assert.fail('Background condition not reached');}
test('configuration API and actual Runtime enforce mail authorization, attachment ownership and cancellation',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'trade-email-api-')),remote=new ControlledBA(),client=remote.client();
  const calls:RequestInit[]=[];
  const create=client.sessions.create.bind(client.sessions);
  client.sessions.create=async definition=>{assert.ok(definition&&'skills' in definition);assert.ok(definition.skills?.some(s=>s.name==='trade/email'));return create(definition);};
  t.mock.method(globalThis,'fetch',async(_url:unknown,options:RequestInit)=>{calls.push(options);return Response.json({id:'runtime-email',last_event:'delivered'});});
  let path='',cancelRead=false,run:any;
  const f=await createApp(directory,{clientFactory:()=>client,marketProviders:[],startWorkers:false});
  const {app,store,v2,email,strategies,research,runtime}=f;
  const admin=seedAdmin(store),alice=seedUser(store,'alice'),bob=seedUser(store,'bob');
  client.responseFromInit=async p=>{path=p;if(cancelRead)research.cancel(alice.id,run.id);return new Response('private report');};
  const tokens=new Map([admin,alice,bob].map(u=>[u.id,store.createLogin(u.id).token]));
  const request=(owner:string,method:any,url:string,payload?:any)=>app.inject({method,url,payload,headers:{authorization:'Bearer '+tokens.get(owner)}});
  try{
    assert.equal((await request('unknown','GET','/api/email/identity')).statusCode,401);
    assert.equal((await request(alice.id,'GET','/api/email/settings')).statusCode,403);
    assert.equal((await request(alice.id,'PATCH','/api/email/settings',{enabled:true,apiKey:'secret'})).statusCode,403);
    const configured=await request(admin.id,'PATCH','/api/email/settings',{enabled:true,apiKey:'private-mail-key'});
    assert.equal(configured.statusCode,200);assert.ok(!configured.body.includes('private-mail-key'));
    assert.equal((await request(admin.id,'PATCH','/api/email/settings',{enabled:false,apiKey:''})).json().keyConfigured,true);
    await request(admin.id,'PATCH','/api/email/settings',{enabled:true});
    for(const u of [alice,bob])store.db.prepare('INSERT INTO v2_bindings VALUES(?,?,?,?,NULL,?)').run(u.id,'https://ba.invalid',v2.store.encrypt('controlled-token'),u.id,v2.store.epoch(u.id));
    const draft=await strategies.save(alice.id,{files:[{path:'SKILL.md',content:'# 研究'},{path:'strategy.json',content:JSON.stringify({format:1,name:'邮件研究',description:'受控验证',conditions:[],dataRequirements:[],flow:[],inputSchema:{type:'object'},deliveries:['file']})}]});
    const version=await strategies.publish(alice.id,draft.id,draft.revision,'publish-email');
    run=await runtime.enqueue(alice.id,{versionId:version.id,input:{},requestId:'email-research'});runtime.pump();await until(()=>remote.uniqueExecutions===1);
    const session=research.get(alice.id,run.id).sessionId!,provider=remote.providers.get(remote.sessions.get(session).provider)!;
    const call=(name:string,p:Record<string,unknown>)=>remote.call(session,name,p);
    assert.equal((await call('get_email_identity',{})).structuredContent!.address,(await email.identity(alice.id)).address);
    const saved=await research.files.capture({owner:alice.id,researchId:run.id,sessionId:session,assertActive:guard},'/workspace/report.txt','file-for-email',client,new AbortController().signal);
    await call('send_email',{...input,attachments:[{name:'report.txt',fileId:saved.fileId}]});
    assert.equal(Buffer.from(JSON.parse(calls[0].body as string).attachments[0].content,'base64').toString(),'private report');
    await call('send_email',{...input,requestId:'path-email',attachments:[{name:'report.txt',path:'/workspace/new.txt'}]});
    assert.equal(path,`/api/sessions/${session}/files/%2Fworkspace%2Fnew.txt`);
    assert.equal((await call('get_email_delivery',{requestId:input.requestId})).structuredContent!.status,'delivered');
    await assert.rejects(call('send_email',{...input,requestId:'ambiguous-source',attachments:[{name:'x',content:'x',path:'/x'}]}),/只能/);
    await assert.rejects(call('send_email',{...input,requestId:'spoofed-from',from:'spoof@example.com'}),/参数无效/);
    const forged=await provider.find(p=>p.name==='send_email')!.handler({...input,requestId:'forged-session'},{sessionId:'forged',signal:new AbortController().signal});assert.equal(forged.isError,true);
    const bobTools=emailTools(email,research,()=>({owner:bob.id,researchId:run.id,sessionId:session,assertActive:guard}),client);
    await assert.rejects(bobTools.find(p=>p.name==='send_email')!.handler({...input,requestId:'foreign-file',attachments:[{name:'x',fileId:saved.fileId}]},{sessionId:session,signal:new AbortController().signal}),/不存在/);
    const abort=new AbortController();abort.abort();await assert.rejects(provider.find(p=>p.name==='send_email')!.handler({...input,requestId:'aborted-email'},{sessionId:session,signal:abort.signal}));
    cancelRead=true;await assert.rejects(call('send_email',{...input,requestId:'cancelled-path',attachments:[{name:'late.txt',path:'/workspace/late.txt'}]}),/结束/);assert.equal(calls.filter(c=>c.method==='POST').length,2);
    store.updateUser(admin,bob.id,{disabled:true});assert.equal((await request(bob.id,'GET','/api/email/identity')).statusCode,401);
  }finally{await app.close();await rm(directory,{recursive:true,force:true});}
});
