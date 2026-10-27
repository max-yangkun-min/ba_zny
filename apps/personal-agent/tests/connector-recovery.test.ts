import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {BladeClient,ConnectorAuthorization,ToolCallInfo} from '@blade-hq/agent-client';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {captureConnectorRecovery,reconcileConnectorRecoveries} from '../server/connector-recovery.js';
import {completeConnectorCard,readConnectorCard} from '../server/connector-cards.js';
import {createRouter} from '../server/router.js';
import {conversationTools} from '../server/tools.js';
import {testConfig,TEST_BA_URL,toolSource} from './support.js';

function setup(){
 const directory=mkdtempSync(join(tmpdir(),'pa-feishu-recovery-'));
 const store=new Store(directory,{baUrl:TEST_BA_URL});
 for(const owner of ['alice','bob'])store.saveUser({id:owner,name:owner,avatar:null},'private-token');
 const engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
 const conversation=store.main('alice');store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-original',conversation.id);
 const source=store.conversation(conversation.id)!;
 let view:ConnectorAuthorization={phase:'ready',connection_id:'connection',app_id:'app',enabled:true,user_authorized:false,delivery_bound:false,selected_capabilities:['docs_documents_get'],capabilities:[{id:'docs_documents_get',name:'查看文档',identity:'user',status:'user_auth_required',scopes:['docx:document:readonly'],description:'',limitations:[]}]};
 const calls:unknown[][]=[];
 engine.blade.client=owner=>({connectors:{list:async()=>({connectors:[{name:'connector.builtin.feishu',display_name:'飞书',available:true,source:'builtin',operations:1,connection:{status:view.phase==='disconnected'?'disconnected':'connected'}}]}),authorization:async()=>view,authorize:async(...args:unknown[])=>{calls.push([owner,...args]);return view;}},json:async()=>({name:'connector.builtin.feishu',config:{state:'ready',schema:null,values:{},write_only:[],revision:'1'},connection:{status:view.phase==='disconnected'?'disconnected':'connected'}}),sessions:{setSessionPluginActivation:async(...args:unknown[])=>{calls.push([owner,...args]);}}}) as unknown as BladeClient;
 const invocation=toolSource(store,source.id);
 const requirement={execution_id:invocation.executionId,request_id:invocation.requestId,connector:'connector.builtin.feishu',connection_id:'connection',app_id:'app',operation:'docs_documents_get',capabilities:['docs_documents_get']};
 const tool:ToolCallInfo={id:'call-one',name:'lazy_tool_run',arguments:JSON.stringify({tool:'plugin:connector.builtin.feishu/feishu/docs_documents_get'}),status:'error',result:JSON.stringify({ok:false,connector_authorizations:[requirement]})};
 return {store,engine,source,tool,calls,invocation,get view(){return view},set view(value:ConnectorAuthorization){view=value},close:async()=>{await engine.close();store.close();rmSync(directory,{recursive:true,force:true});}};
}

test('真实工具错误自动落卡，实时/重放去重，用户隔离，重启保留',async()=>{
 const s=setup();try{
  captureConnectorRecovery(s.engine,s.source,s.tool);captureConnectorRecovery(s.engine,s.source,s.tool);
  const messages=s.store.messages('alice');assert.equal(messages.length,1);assert.equal(s.store.messages('bob').length,0);
  assert.equal(messages[0].connector?.label,'飞书补充授权');
  const messageId=messages[0].id;
  assert.equal((await readConnectorCard(s.engine,'alice',messageId)).ready,false);
  await assert.rejects(readConnectorCard(s.engine,'bob',messageId),/不存在/);
  const reopened=new Store(s.store.directory,{baUrl:TEST_BA_URL});assert.equal(reopened.get<{n:number}>('SELECT count(*) n FROM connector_card_requirements')?.n,1);reopened.close();
 }finally{await s.close();}
});

test('不把其他连接器、文档内容、普通报错或程序打印内容当授权请求',async()=>{
 const s=setup();try{
  captureConnectorRecovery(s.engine,s.source,{...s.tool,arguments:JSON.stringify({tool:'plugin:untrusted/server/tool'})});
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'Read'});
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify({error:'forbidden'})});
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'code_mode_run',result:JSON.stringify({outputs:[JSON.parse(s.tool.result as string)]})});
  assert.equal(s.store.messages('alice').length,0);
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'code_mode_run'});assert.equal(s.store.messages('alice').length,1);
 }finally{await s.close();}
});

test('已连接不等于操作已授权；扫码核验后只继续原会话一次',async()=>{
 const s=setup();try{
  captureConnectorRecovery(s.engine,s.source,s.tool);const messageId=s.store.messages('alice')[0].id;
  await assert.rejects(completeConnectorCard(s.engine,'alice',messageId),/所需权限/);
  const before=s.store.all('SELECT * FROM commands').length;
  s.view={...s.view,user_authorized:true,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await Promise.all([completeConnectorCard(s.engine,'alice',messageId),completeConnectorCard(s.engine,'alice',messageId)]);
  assert.equal(s.store.all('SELECT * FROM commands').length,before+1);
  const command=s.store.get<{conversation_id:string;payload:string}>('SELECT * FROM commands ORDER BY rowid DESC LIMIT 1')!;
  assert.equal(command.conversation_id,s.source.id);assert.match(command.payload,/docs_documents_get/);assert.match(command.payload,/幂等/);
 }finally{await s.close();}
});

test('更换连接、停用、跨用户不推进授权；卡片开始授权不接受客户端伪造能力',async()=>{
 const s=setup();try{
  captureConnectorRecovery(s.engine,s.source,s.tool);const messageId=s.store.messages('alice')[0].id;
  const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  await caller.authorizeDeviceConnector({messageId,action:'authorize',capabilities:['user_send']});
  assert.deepEqual((s.calls[0][4] as {capabilities:string[]}).capabilities,['docs_documents_get']);
  s.view={...s.view,connection_id:'replacement'};
  await assert.rejects(completeConnectorCard(s.engine,'alice',messageId),/连接已更换/);
  await assert.rejects(caller.authorizeDeviceConnector({messageId,action:'authorize'}),/连接已更换/);
  s.view={...s.view,connection_id:'connection',enabled:false};
  await assert.rejects(completeConnectorCard(s.engine,'alice',messageId),/停用/);
 }finally{await s.close();}
});

test('关闭授权弹窗后仍能核验并续跑，未开始的卡片不会后台自动授权',async()=>{
 const s=setup();try{
  captureConnectorRecovery(s.engine,s.source,s.tool);const messageId=s.store.messages('alice')[0].id;
  await reconcileConnectorRecoveries(s.engine);assert.equal(s.calls.length,0);
  s.store.run('UPDATE connector_card_requirements SET started=1 WHERE message_id=?',messageId);
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await reconcileConnectorRecoveries(s.engine);await reconcileConnectorRecoveries(s.engine);
  assert.equal(s.store.messages('alice')[0].connector?.completed,true);
  assert.equal(s.store.all('SELECT * FROM commands').length,1);
 }finally{await s.close();}
});


test('多张旧连接卡片不阻塞后续有效卡片后台核验',async()=>{
 const s=setup();try{
  for(let i=0;i<6;i++) {
   captureConnectorRecovery(s.engine,s.source,{...s.tool,id:`call-${i}`});
  }
  const rows=s.store.all<{message_id:string}>('SELECT message_id FROM connector_card_requirements ORDER BY message_id');
  for(const row of rows.slice(0,5))s.store.run('UPDATE connector_card_requirements SET connection_id=? WHERE message_id=?','replaced',row.message_id);
  s.store.run('UPDATE connector_card_requirements SET started=1');
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await reconcileConnectorRecoveries(s.engine);
  assert.equal(s.store.all('SELECT * FROM commands').length,0);
  await reconcileConnectorRecoveries(s.engine);
  assert.equal(s.store.all('SELECT * FROM commands').length,1);
  assert.equal(s.store.messages('alice').filter(m=>m.connector?.completed).length,1);
 }finally{await s.close();}
});


test('模型请求连接时复用同一任务与当前连接的补授权卡片',async()=>{
 const s=setup();try{
  captureConnectorRecovery(s.engine,s.source,s.tool);
  const messageId=s.store.messages('alice')[0].id;
  const tool=conversationTools(s.engine,s.source).find(t=>t.name==='request_connector_connection')!;
  const reply=await tool.handler({requestId:'request-duplicate',name:'connector.builtin.feishu'},{sessionId:s.source.ba_id!,...toolSource(s.store,s.source.id),signal:new AbortController().signal});
  assert.equal(reply.isError,undefined);
  assert.equal((reply.structuredContent as {messageId:string}).messageId,messageId);
  assert.equal(s.store.messages('alice').length,1);
 }finally{await s.close();}
});


test('补授权卡片与续跑始终归属原执行，不能借同会话的新活动',async()=>{
 const s=setup();try{
  const original=s.store.get<{activity_id:string;command_id:string}>('SELECT * FROM activity_runs WHERE conversation_id=? AND execution_id=?',s.source.id,s.invocation.executionId)!;
  const later=s.store.command('alice',s.source.id,'user',{content:'另一件事'});
  const laterActivity=s.store.ledger.run(later)!.activity_id;
  captureConnectorRecovery(s.engine,s.source,s.tool);
  const card=s.store.messages('alice')[0];
  assert.equal(s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_publications WHERE message_id=?',card.id)!.activity_id,original.activity_id);
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await completeConnectorCard(s.engine,'alice',card.id);
  const resume=s.store.get<{id:string}>('SELECT id FROM commands WHERE kind=? ORDER BY rowid DESC LIMIT 1','instruction')!;
  assert.equal(s.store.ledger.run(resume.id)!.activity_id,original.activity_id);
  s.store.ledger.finish(resume.id,'resumed',[{kind:'message',input_run_id:'resumed',message:{tool_calls:[{id:'read-document',function:{arguments:JSON.stringify({description:'读取文档'})}}]}},{kind:'run_end',run_id:'resumed',status:'completed',output:'原查询完成'}]);
  const file=await s.store.saveFile('alice','查询结果.txt','text/plain',Buffer.from('完成'),s.source.id);
  s.store.ledger.source.run({activityId:original.activity_id,commandId:resume.id},()=>s.store.insertMessage('alice','assistant','查询结果',[file],{source:s.source.id}));
  assert.deepEqual(s.store.ledger.activity('alice',original.activity_id)!.fileIds,[file.id]);
  assert.deepEqual(s.store.ledger.activity('alice',laterActivity)!.fileIds,[]);
  assert.match(s.store.ledger.activity('alice',original.activity_id)!.markdown,/原查询完成/);
  assert.equal(s.store.ledger.steps('alice',original.activity_id).length,1);
  assert.equal(s.store.ledger.steps('alice',laterActivity).length,0);
  assert.equal(s.store.all('SELECT id FROM activity_threads').length,2);
 }finally{await s.close();}
});

test('无法核实原执行的权限错误不借用最新活动发卡',async()=>{
 const s=setup();try{
  const raw=JSON.parse(s.tool.result as string);raw.connector_authorizations[0].execution_id='other-execution';
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify(raw)});
  assert.equal(s.store.messages('alice').length,0);
 }finally{await s.close();}
});


test('首次飞书连接可由聊天发卡并在完成后继续原活动',async()=>{
 const s=setup();try{
  s.view={...s.view,phase:'disconnected',app_id:undefined,connection_id:undefined};
  const original=s.store.get<{activity_id:string}>('SELECT activity_id FROM activity_runs WHERE execution_id=?',s.invocation.executionId)!;
  const tool=conversationTools(s.engine,s.source).find(t=>t.name==='request_connector_connection')!;
  const reply=await tool.handler({requestId:'first-feishu-connection',name:'connector.builtin.feishu'},{sessionId:s.source.ba_id!,...s.invocation,signal:new AbortController().signal});
  assert.ok(!reply.isError,JSON.stringify(reply));
  const messageId=(reply.structuredContent as {messageId:string}).messageId;
  assert.equal(s.store.messages('alice')[0].connector?.label,'飞书');
  assert.equal(s.calls.length,0,'发卡本身不代替用户授权');
  assert.equal((await readConnectorCard(s.engine,'alice',messageId)).ready,false);
  await assert.rejects(completeConnectorCard(s.engine,'alice',messageId),/尚未确认连接成功/);
  s.view={...s.view,phase:'ready',app_id:'app',connection_id:'connection'};
  await completeConnectorCard(s.engine,'alice',messageId);
  const next=s.store.get<{id:string}>('SELECT id FROM commands WHERE kind=? ORDER BY rowid DESC LIMIT 1','instruction')!;
  assert.equal(s.store.ledger.run(next.id)!.activity_id,original.activity_id);
 }finally{await s.close();}
});


test('执行助手补授权继续原任务并保持原活动',async()=>{
 const s=setup();try{
  const parent=s.store.ledger.run(s.store.get<{command_id:string}>('SELECT command_id FROM activity_runs WHERE execution_id=?',s.invocation.executionId)!.command_id)!;
  const task=s.store.ledger.source.run({activityId:parent.activity_id,commandId:parent.command_id},()=>s.engine.delegation.delegate('alice',{title:'查询文档',instruction:'读文档'}));
  const worker=s.store.get<import('../server/store.js').ConversationRow>('SELECT * FROM conversations WHERE task_id=?',task.id)!;
  s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','worker-ba',worker.id);worker.ba_id='worker-ba';
  const invocation=toolSource(s.store,worker.id);const result=JSON.parse(s.tool.result as string);
  result.connector_authorizations[0].execution_id=invocation.executionId;result.connector_authorizations[0].request_id=invocation.requestId;
  captureConnectorRecovery(s.engine,worker,{...s.tool,result:JSON.stringify(result)});
  const card=s.store.messages('alice')[0];s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await completeConnectorCard(s.engine,'alice',card.id);
  const resume=s.store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1',worker.id)!;
  assert.equal(s.store.ledger.run(resume.id)!.activity_id,parent.activity_id);
  assert.equal(s.store.ledger.run(resume.id)!.task_id,task.id);
 }finally{await s.close();}
});
