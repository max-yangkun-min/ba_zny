import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BladeApiError, type BladeClient } from '@blade-hq/agent-client';
import { conversationTools } from '../server/tools.js';
import { testConfig, toolSource } from './support.js';

process.argv.push('--no-listen');
const { createApp } = await import('../server/index.js');

test('邮箱凭据按当前用户透传，聊天卡片核对归属、连接器、原任务和完成状态，错误不记录授权码', async () => {
 const directory=mkdtempSync(join(tmpdir(),'pa-mail-credentials-'));
 const {app,engine,store}=await createApp(testConfig({dataDir:directory,publicUrl:'http://pa.test'}));
 engine.wake=()=>{};
 const name='connector.builtin.qq-mail';
 let connected=false;
 const calls:unknown[][]=[];
 const errors:unknown[]=[];
 app.log.error=(...args:unknown[])=>{errors.push(args)};
 for(const owner of ['alice','bob']) store.saveUser({id:owner,name:owner,avatar:null},'test-ba-token');
 engine.blade.client=owner=>({
  connectors:{list:async()=>({connectors:[{name,display_name:'QQ 邮箱',available:true,source:'builtin',operations:1,connection:{status:'disconnected'}}]}),
   authorize:async(...args:unknown[])=>{
    calls.push([owner,...args]);
    const options=args[3] as {authorization_code?:string};
    if(options.authorization_code==='wrong-card-secret') throw new BladeApiError(Response.json({detail:'邮件服务拒绝授权，请核对客户端授权码'},{status:400}),'邮件服务拒绝授权，请核对客户端授权码');
    if(options.authorization_code==='raw-card-secret') throw new Error('原始错误 raw-card-secret');
    connected=true;return {provider:'qq-mail',phase:'connected',connected:true,enabled:true,label:'alice@qq.com',user_authorized:false,delivery_bound:false};
   }},
  json:async()=>({name,config:{state:'not_required',schema:null,values:{},write_only:[],revision:null},connection:{status:connected?'connected':'disconnected'}}),
  sessions:{setSessionPluginActivation:async()=>{}},
 }) as unknown as BladeClient;
 try {
  const source=store.main('alice');store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-mail-source',source.id);
  const conversation=store.conversation(source.id)!;
  const tool=conversationTools(engine,conversation).find(item=>item.name==='request_connector_connection')!;
  const reply=await tool.handler({requestId:'mail-card',name},{sessionId:conversation.ba_id!,...toolSource(store,source.id),signal:new AbortController().signal});
  assert.ok(!reply.isError,JSON.stringify(reply));
  const messageId=(reply.structuredContent as {messageId:string}).messageId;
  const input={name,messageId,action:'credentials',email:'alice@qq.com',authorization_code:'mail-card-secret'};
  const send=async(owner:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url:'/api/trpc/authorizeDeviceConnector',headers:{origin:'http://pa.test',cookie:`pa_session=${store.login(owner)}`},payload});
  assert.equal((await send('bob',input)).statusCode,404);
  assert.equal((await send('alice',{...input,name:'connector.builtin.netease-mail'})).statusCode,400);
  assert.equal((await send('alice',{...input,authorization_code:'x'.repeat(257)})).statusCode,400);
  assert.equal(calls.length,0);
  for(const code of ['wrong-card-secret','raw-card-secret']) {
   const response=await send('alice',{...input,authorization_code:code});
   assert.equal(response.statusCode,400);
   assert.ok(!response.body.includes(code));
   assert.match(response.body,code==='wrong-card-secret'?/邮件服务拒绝授权/:/邮箱连接未完成/);
  }
  const response=await send('alice',input);
  assert.equal(response.statusCode,200,response.body);
  assert.deepEqual(calls.at(-1),['alice',name,'credentials',undefined,{email:'alice@qq.com',authorization_code:'mail-card-secret'}]);
  assert.ok(!response.body.includes('mail-card-secret'));
  store.run('UPDATE connector_cards SET completed=1 WHERE message_id=?',messageId);
  assert.equal((await send('alice',input)).statusCode,409);
  store.run('UPDATE connector_cards SET completed=0 WHERE message_id=?',messageId);
  store.run('UPDATE conversations SET ba_id=NULL WHERE id=?',source.id);
  assert.equal((await send('alice',input)).statusCode,404);
  const malformed=await app.inject({method:'POST',url:'/api/trpc/authorizeDeviceConnector',headers:{origin:'http://pa.test',cookie:`pa_session=${store.login('alice')}`,'content-type':'application/json'},payload:'{"authorization_code":"malformed-card-secret", invalid}'});
  assert.equal(malformed.statusCode,400);
  assert.ok(!malformed.body.includes('malformed-card-secret'),'JSON 解析错误不能回显原始凭据');
  assert.equal(errors.length,0,'凭据错误不得进入内部异常日志');
  assert.ok(!JSON.stringify(store.messages('alice')).includes('card-secret'));
  // 服务端会话与调试存储中也不能留下授权码，SQLite WAL 一并检查。
  for(const suffix of ['', '-wal']) {
   try {assert.ok(!readFileSync(join(directory,'assistant.sqlite')+suffix).includes(Buffer.from('card-secret')))} catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;}
  }
 } finally {await app.close();rmSync(directory,{recursive:true,force:true});}
});
