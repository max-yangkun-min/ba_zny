import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AgentSession,BladeClient,ConnectorAuthorization,ToolCallInfo} from '@blade-hq/agent-client';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {captureConnectorRecovery,reconcileConnectorRecoveries} from '../server/connector-recovery.js';
import {completeConnectorCard,readConnectorCard} from '../server/connector-cards.js';
import {createRouter} from '../server/router.js';
import {conversationTools} from '../server/tools.js';
import {testConfig,TEST_BA_URL,toolSource} from './support.js';

function setup(role: 'main'|'assistant' = 'main'){
 const directory=mkdtempSync(join(tmpdir(),'pa-feishu-recovery-'));
 const store=new Store(directory,{baUrl:TEST_BA_URL});
 for(const owner of ['alice','bob'])store.saveUser({id:owner,name:owner,avatar:null},'private-token');
 const engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
 const conversation=role==='assistant'?store.createConversation('alice','小 P',null,'assistant'):store.main('alice');store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-original',conversation.id);
 const source=store.conversation(conversation.id)!;
 let view:ConnectorAuthorization={phase:'ready',connection_id:'connection',app_id:'app',enabled:true,user_authorized:false,delivery_bound:false,selected_capabilities:['docs_documents_get'],capabilities:[{id:'docs_documents_get',name:'查看文档',identity:'user',status:'user_auth_required',scopes:['docx:document:readonly'],description:'',limitations:[]}]};
 const calls:unknown[][]=[];
 const sent: Array<{text:string;user_id?:string}> = [];
 engine.blade.client=owner=>({connectors:{list:async()=>({connectors:[{name:'connector.builtin.feishu',display_name:'飞书',available:true,source:'builtin',operations:1,connection:{status:view.phase==='disconnected'?'disconnected':'connected'}}]}),authorization:async()=>({...view,owner_open_id:'ou_owner',connected:true}),rules:async()=>({groups:[]}),authorize:async(...args:unknown[])=>{calls.push([owner,...args]);return view;}},feishuBots:{sendMessage:async(_id:string,payload:{text:string;user_id?:string})=>{sent.push(payload);return {ok:true,outcome:'success',reference_scope:{connection_id:view.connection_id,app_id:view.app_id},data:{status:'succeeded',message_id:'remote',chat_id:'private'}}}},json:async()=>({name:'connector.builtin.feishu',config:{state:'ready',schema:null,values:{},write_only:[],revision:'1'},connection:{status:view.phase==='disconnected'?'disconnected':'connected'}}),sessions:{setSessionPluginActivation:async(...args:unknown[])=>{calls.push([owner,...args]);}}}) as unknown as BladeClient;
 const invocation=toolSource(store,source.id);
 const requirement={mode:'automatic',identity:'user',scopes:['docx:document:readonly'],required_scopes:['docx:document:readonly'],next_action:'补充本次查看文档权限',execution_id:invocation.executionId,request_id:invocation.requestId,connector:'connector.builtin.feishu',connection_id:'connection',app_id:'app',operation:'docs_documents_get',capabilities:['docs_documents_get']};
 const tool:ToolCallInfo={id:'call-one',name:'lazy_tool_run',arguments:JSON.stringify({tool:'plugin:connector.builtin.feishu/feishu/docs_documents_get'}),status:'error',result:JSON.stringify({ok:false,connector_authorizations:[requirement]})};
 return {store,engine,source,tool,calls,sent,invocation,get view(){return view},set view(value:ConnectorAuthorization){view=value},close:async()=>{await engine.close();store.close();rmSync(directory,{recursive:true,force:true});}};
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

test('BA 网页先收到工具错误，历史补齐归属后在原时间线发布一次', async () => {
 const s=setup();try{
  const requestId='ba-web-request';
  const executionId='ba-web-execution';
  const result=JSON.parse(s.tool.result as string);
  const requirement={...result.connector_authorizations[0],request_id:requestId,execution_id:executionId};
  const state={status:'running',connection:'connected',isStreaming:true,errorMessage:null,queue:{paused:false,items:[]},messages:[
    {entry_id:'external-tool',role:'assistant',content:'',status:'completed',tool_calls:[{...s.tool,result:{...result,connector_authorizations:[requirement]}}]},
  ]};
  const session={getState:()=>state,subscribe:()=>()=>{},on:()=>()=>{}} as unknown as AgentSession;
  const client=s.engine.blade.client('alice');
  client.jsonFromInit=async <T>()=>[{kind:'message',client_request_id:requestId,input_run_id:executionId,message:{role:'user',content:'请查看飞书文档'}}] as T;
  s.engine.blade.client=()=>client;
  s.engine['observe'](s.source,session);
  const flush=()=>s.engine['observations'].get(s.source.id)!.flush();
  flush();
  assert.equal(s.store.messages('alice').length,0);
  await s.engine['adoptHistory'](s.source);
  flush();
  const [card]=s.store.messages('alice');
  assert.equal(s.store.messages('alice').length,1);
  assert.equal(card.connector?.label,'飞书补充授权');
  const run=s.store.get<{command_id:string;activity_id:string}>('SELECT command_id,activity_id FROM activity_runs WHERE conversation_id=? AND request_id=? AND execution_id=?',s.source.id,requestId,executionId)!;
  assert.ok(run);
  assert.ok(s.store.get('SELECT 1 FROM activity_publications WHERE message_id=? AND command_id=? AND activity_id=?',card.id,run.command_id,run.activity_id));
  assert.equal(s.store.messages('bob').length,0);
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
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize',capabilities:['user_send']});
  assert.deepEqual((s.calls[0][4] as {capabilities:string[]}).capabilities,['docs_documents_get']);
  s.view={...s.view,connection_id:'replacement'};
  await assert.rejects(completeConnectorCard(s.engine,'alice',messageId),/连接已更换/);
  await assert.rejects(caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize'}),/连接已更换/);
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
   const raw=JSON.parse(s.tool.result as string);raw.connector_authorizations[0].capabilities=[`reader_${i}`];raw.connector_authorizations[0].connection_id=i<5?`old-${i}`:"connection";
   captureConnectorRecovery(s.engine,s.source,{...s.tool,id:`call-${i}`,result:JSON.stringify(raw)});
  }
  s.view={...s.view,capabilities:Array.from({length:6},(_,i)=>({...s.view.capabilities![0],id:`reader_${i}`}))};
  const rows=s.store.all<{message_id:string}>('SELECT message_id FROM connector_card_requirements ORDER BY message_id');
  for(const [i,row] of rows.entries())s.store.run('UPDATE connector_card_requirements SET connection_id=? WHERE message_id=?',i<5?'replaced':'connection',row.message_id);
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


test('已有飞书连接且没有明确补授权要求时不发布普通连接卡片',async()=>{
 const s=setup();try{
  const tool=conversationTools(s.engine,s.source).find(t=>t.name==='request_connector_connection')!;
  const reply=await tool.handler({requestId:'incorrect-auth-request',name:'connector.builtin.feishu'},{sessionId:s.source.ba_id!,...toolSource(s.store,s.source.id),signal:new AbortController().signal});
  assert.ok(!reply.isError,JSON.stringify(reply));
  const response=reply.structuredContent as {status:string;authorizationRequired:boolean;messageId?:string;nextAction:string};
  assert.equal(response.status,'already_connected');assert.equal(response.authorizationRequired,false);
  assert.equal(response.messageId,undefined);assert.match(response.nextAction,/原始诊断/);
  assert.equal(s.store.messages('alice').length,0);assert.equal(s.calls.length,0);
 }finally{await s.close();}
});


test('同一会话的新活动不能借旧任务的补授权要求发卡',async()=>{
 const s=setup();try{
  captureConnectorRecovery(s.engine,s.source,s.tool);
  const original=s.store.messages('alice')[0].id;
  s.store.command('alice',s.source.id,'user',{content:'另一个不缺权限的操作'});
  const tool=conversationTools(s.engine,s.source).find(t=>t.name==='request_connector_connection')!;
  const reply=await tool.handler({requestId:'unrelated-new-activity',name:'connector.builtin.feishu'},{sessionId:s.source.ba_id!,...toolSource(s.store,s.source.id),signal:new AbortController().signal});
  assert.ok(!reply.isError,JSON.stringify(reply));
  assert.equal((reply.structuredContent as {status:string}).status,'already_connected');
  assert.deepEqual(s.store.messages('alice').filter(m=>m.connector).map(m=>m.id),[original]);
 }finally{await s.close();}
});

test('搜索部分成功的读取要求仍落卡，授权后续跑原查询',async()=>{
 const s=setup();try{
  const original=JSON.parse(s.tool.result as string).connector_authorizations[0];
  const required={...original,operation:'messages_search',capabilities:['user_read_p2p'],scopes:['im:chat:read','im:message:readonly','im:message.p2p_msg:get_as_user'],required_scopes:['im:chat:read','im:message:readonly','im:message.p2p_msg:get_as_user']};
  const result={ok:true,data:{data:{items:['om_one']},messages:[{message_id:'om_one',content_status:'reading_not_enabled'}]},connector_authorizations:[required]};
  s.view={...s.view,selected_capabilities:['user_search'],capabilities:[{id:'user_read_p2p',name:'读取本人私聊历史',identity:'user',status:'not_selected',scopes:['im:chat:read','im:message:readonly','im:message.p2p_msg:get_as_user'],description:'',limitations:[]}]};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,status:'done',arguments:JSON.stringify({tool:'plugin:connector.builtin.feishu/feishu/messages_search'}),result:JSON.stringify(result)});
  const card=s.store.messages('alice')[0];assert.ok(card.connector);assert.equal((await readConnectorCard(s.engine,'alice',card.id)).ready,false);
  const tool=conversationTools(s.engine,s.source).find(t=>t.name==='request_connector_connection')!;
  const reply=await tool.handler({requestId:'partial-search-card',name:'connector.builtin.feishu'},{sessionId:s.source.ba_id!,...s.invocation,signal:new AbortController().signal});
  assert.equal((reply.structuredContent as {messageId:string}).messageId,card.id);
  await assert.rejects(completeConnectorCard(s.engine,'alice',card.id),/权限尚未开通/);
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await completeConnectorCard(s.engine,'alice',card.id);
  const command=s.store.get<{payload:string}>('SELECT payload FROM commands ORDER BY rowid DESC LIMIT 1')!;
  assert.match(command.payload,/messages_search/);assert.match(command.payload,/user_read_p2p/);
 }finally{await s.close();}
});

test('人工处理与旧卡片缺少精确权限时不发起扫码，已连接也不能续跑',async()=>{
 const s=setup();try{
  const raw=JSON.parse(s.tool.result as string);
  raw.connector_authorizations[0].mode='manual';
  raw.connector_authorizations[0].next_action='请应用所有者开通文档权限并发布，等待企业审核后重新核验';
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify(raw)});
  const id=s.store.messages('alice')[0].id;
  const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  assert.equal((await readConnectorCard(s.engine,'alice',id)).mode,'manual');
  await assert.rejects(caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId:id,action:'authorize'}),/应用所有者/);
  assert.equal(s.calls.length,0);
  s.store.run("UPDATE connector_card_requirements SET details='{}' WHERE message_id=?",id);
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  assert.equal((await readConnectorCard(s.engine,'alice',id)).ready,false);
  await assert.rejects(caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId:id,action:'permissions'}),/精确权限信息/);
  await assert.rejects(completeConnectorCard(s.engine,'alice',id),/所需权限/);
  assert.equal(s.store.all('SELECT * FROM commands').length,0);
 }finally{await s.close();}
});

test('同一次组合调用的不同操作分别保留具体权限，部分生效不完成卡片',async()=>{
 const s=setup();try{
  const first=JSON.parse(s.tool.result as string).connector_authorizations[0];
  const second={...first,operation:'calendar_calendars_get',capabilities:['calendar_calendars_get'],scopes:['calendar:calendar:read'],required_scopes:['calendar:calendar:read']};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'code_mode_run',result:JSON.stringify({ok:true,outcome:'partial',connector_authorizations:[first,second]})});
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'code_mode_run',result:JSON.stringify({ok:true,outcome:'partial',connector_authorizations:[first,second]})});
  const cards=s.store.messages('alice');assert.equal(cards.length,1);
  s.view={...s.view,capabilities:[...s.view.capabilities!,{id:'calendar_calendars_get',name:'查看日历',identity:'user',status:'available',scopes:['calendar:calendar:read'],description:'',limitations:[]}]};
  const states=await Promise.all(cards.map(c=>readConnectorCard(s.engine,'alice',c.id)));
  assert.equal(states.filter(c=>c.ready).length,0);
  assert.equal(states.find(c=>!c.ready)?.scopes[0],'docx:document:readonly');
  s.view={...s.view,capabilities:s.view.capabilities!.map(c=>({...c,status:'available',scopes:[...c.scopes,'drive:file:download']}))};
  assert.equal((await readConnectorCard(s.engine,'alice',cards[0].id)).ready,true);
 }finally{await s.close();}
});

test('手动处理后重新读取 SW 计划，能够转入本人授权或仅启用',async()=>{
 const s=setup();try{
  const raw=JSON.parse(s.tool.result as string);const detail=raw.connector_authorizations[0];detail.mode='manual';
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify(raw)});
  const id=s.store.messages('alice')[0].id;
  const original=s.engine.blade.client.bind(s.engine.blade);
  s.engine.blade.client=owner=>{const client=original(owner);client.connectors.authorizationPlan=async()=>({recovery_requirements:[{...detail,mode:'enable',scopes:[],next_action:'仅需启用，无需扫码'}]}) as Awaited<ReturnType<BladeClient['connectors']['authorizationPlan']>>;return client;};
  const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId:id,action:'check'});
  assert.equal((await readConnectorCard(s.engine,'alice',id)).mode,'enable');
  assert.equal((await readConnectorCard(s.engine,'alice',id)).nextAction,'仅需启用，无需扫码');
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId:id,action:'authorize'});
  assert.equal(s.calls.length,2);
 }finally{await s.close();}
});

test('同一次组合调用相同操作和身份的不同权限要求不能覆盖',async()=>{
 const s=setup();try{
  const first=JSON.parse(s.tool.result as string).connector_authorizations[0];
  const second={...first,capabilities:['another_reader'],scopes:['drive:file:download'],required_scopes:['drive:file:download']};
  const tool={...s.tool,name:'code_mode_run',result:JSON.stringify({connector_authorizations:[first,second]})};
  captureConnectorRecovery(s.engine,s.source,tool);captureConnectorRecovery(s.engine,s.source,tool);
  const rows=s.store.all<{capabilities:string;details:string}>('SELECT capabilities,details FROM connector_card_requirements');
  assert.equal(rows.length,1);
  assert.deepEqual(JSON.parse(rows[0].capabilities),[...first.capabilities,...second.capabilities]);
  assert.deepEqual(JSON.parse(rows[0].details).requirements.map((r:{required_scopes:string[]})=>r.required_scopes),[first.required_scopes,second.required_scopes]);
 }finally{await s.close();}
});


test('独立助理缺权时卡片只进入自身时间线，授权后沿原活动继续且保留连接工具',async()=>{
 const s=setup('assistant');try{
  const names=conversationTools(s.engine,s.source).map(t=>t.name);
  assert.ok(names.includes('request_connector_connection'));assert.ok(names.includes('list_connectors'));
  captureConnectorRecovery(s.engine,s.source,s.tool);
  const messages=s.store.messages('alice',undefined,100,s.source.id);
  assert.equal(messages.length,1);assert.equal(s.store.messages('alice').length,0);
  s.view={...s.view,user_authorized:true,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await completeConnectorCard(s.engine,'alice',messages[0].id);
  const command=s.store.get<{conversation_id:string;payload:string}>('SELECT * FROM commands ORDER BY rowid DESC LIMIT 1')!;
  assert.equal(command.conversation_id,s.source.id);assert.match(command.payload,/docs_documents_get/);
 }finally{await s.close();}
});

for (const mode of ['all','needed','off'] as const) test(`补授权卡片飞书同步 ${mode}，同卡授权并提示过期处理`,async()=>{
 const s=setup();try{
  s.engine.feishuForwarding.set('alice',mode);
  s.view={...s.view,authorization_url:'https://accounts.feishu.cn/oauth/authorize?secret=test',authorization_result:{status:'waiting',mode:'automatic',capabilities:['docs_documents_get'],missing_permissions:[],next_action:''}};
  captureConnectorRecovery(s.engine,s.source,s.tool);
  const card=s.store.messages('alice')[0];
  await s.engine.feishuForwarding.tick();await s.engine.feishuForwarding.tick();
  assert.equal(s.sent.length,mode==='off'?0:1);
  if(mode==='off'){assert.equal(s.calls.length,0);return;}
  assert.match(s.sent[0].text,/查看文档/);assert.match(s.sent[0].text,/去授权/);
  assert.ok(s.sent[0].text.includes(s.view.authorization_url!));
  assert.match(s.sent[0].text,/链接过期.*PA.*卡片.*重新授权/);
  assert.equal(s.sent[0].user_id,'ou_owner');
  assert.doesNotMatch(s.sent[0].text,/docx:|docs_documents_get|scope|open_id/);
  assert.equal(s.store.get<{started:number}>('SELECT started FROM connector_card_requirements WHERE message_id=?',card.id)?.started,1);
  assert.equal(s.store.messages('alice').length,1);
  s.view={...s.view,authorization_url:undefined,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await reconcileConnectorRecoveries(s.engine);
  assert.equal(s.store.messages('alice')[0].connector?.completed,true);
  assert.equal(s.store.all('SELECT * FROM commands').length,1);
 }finally{await s.close();}
});
for(const state of ['manual','completed','changed','unsafe-url'] as const)test(`补授权同步边界 ${state}`,async()=>{
 const s=setup();try{
  if(state==='manual')s.tool={...s.tool,result:JSON.stringify({connector_authorizations:[{...JSON.parse(s.tool.result as string).connector_authorizations[0],mode:'manual',manual_url:'https://open.feishu.cn/app',next_action:'开通 docx:document:readonly'}]})};
  captureConnectorRecovery(s.engine,s.source,s.tool);
  if(state==='completed')s.store.run('UPDATE connector_cards SET completed=1');
  if(state==='changed')s.view={...s.view,connection_id:'replacement'};
  if(state==='unsafe-url')s.view={...s.view,authorization_url:'https://evil.example/secret'};
  await s.engine.feishuForwarding.tick();
  if(state==='completed'||state==='changed'){assert.equal(s.sent.length,0);return;}
  assert.equal(s.sent.length,1);assert.doesNotMatch(s.sent[0].text,/去授权|evil.example|docx:|docs_documents_get/);
  if(state==='manual'){assert.match(s.sent[0].text,/管理员.*飞书开放平台/);assert.match(s.sent[0].text,/查看文档/);assert.equal(s.calls.length,0);}
 }finally{await s.close();}
});

for(const change of ['completed','connection','owner','expired','send-unknown'] as const)test(`授权启动后的对抗检查 ${change}`,async()=>{
 const s=setup();try{
  s.engine.feishuForwarding.set('alice','all');
  s.view={...s.view,authorization_url:'https://accounts.feishu.cn/oauth/authorize?secret=private'};
  captureConnectorRecovery(s.engine,s.source,s.tool);
  const original=s.engine.blade.client.bind(s.engine.blade);let owner='ou_owner';let queries=0;
  s.engine.blade.client=(id)=>{
   const client=original(id);const authorize=client.connectors.authorize.bind(client.connectors);
   client.connectors.authorization=async()=>({...s.view,authorization_url:undefined,owner_open_id:owner,connected:true});
   client.connectors.authorize=async(...args)=>{
    const result=await authorize(...args);
    if(change==='completed')s.store.run('UPDATE connector_cards SET completed=1');
    if(change==='connection')s.view={...s.view,connection_id:'replacement'};
    if(change==='owner')owner='ou_other';
    return change==='expired'?{...result,expires_at:1}:result;
   };
   if(change==='send-unknown'){
    const send=client.feishuBots.sendMessage.bind(client.feishuBots);
    client.feishuBots.sendMessage=async(...args)=>{await send(...args);throw new Error(s.view.authorization_url)};
    client.feishuBots.getReceipt=async()=>{queries++;return {ok:false,outcome:'unknown',trace_id:'test',reference_scope:{connection_id:'connection',app_id:'app'}}};
   }
   return client;
  };
  await s.engine.feishuForwarding.tick();await s.engine.feishuForwarding.tick();
  if(['completed','connection','owner'].includes(change))assert.equal(s.sent.length,0);
  else {
   assert.equal(s.sent.length,1);
   if(change==='expired')assert.doesNotMatch(s.sent[0].text,/去授权|secret=/);
   else {assert.equal(queries,1);assert.doesNotMatch(s.engine.feishuForwarding.status('alice').lastError??'',/https:|private/);}
  }
 }finally{await s.close();}
});

for(const coverage of ['covered','different','unknown','expired'] as const)test(`网页与飞书保留同连接进行中授权 ${coverage}`,async()=>{
 const s=setup();try{
  const url='https://accounts.feishu.cn/oauth?user_code=original';
  s.view={...s.view,phase:'user',authorization_url:url,expires_at:coverage==='expired'?1:Date.now()/1000+600,attempt_id:'original',authorization_result:coverage==='unknown'?undefined:{status:'waiting',mode:'automatic',capabilities:coverage==='different'?['other']:['docs_documents_get','other'],missing_permissions:[],next_action:''}};
  captureConnectorRecovery(s.engine,s.source,s.tool);const messageId=s.store.messages('alice')[0].id;
  const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  const result=await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize'});
  await s.engine.feishuForwarding.tick();
  assert.equal(s.calls.filter(call=>call[2]==='authorize').length,coverage==='expired'?2:0);
  if(coverage==='covered') {assert.equal(result.authorization_url,url);assert.ok(s.sent[0].text.includes(url));}
  if(coverage==='different'||coverage==='unknown') {assert.equal(result.authorization_url,undefined);assert.match(s.sent[0].text,/先完成上一条授权/);assert.doesNotMatch(s.sent[0].text,/去授权/);}
 }finally{await s.close();}
});

test('同连接多张补授权卡合并能力，只开始一次且复用同一链接',async()=>{
 const s=setup();try{
  const first=JSON.parse(s.tool.result as string).connector_authorizations[0];
  const second={...first,capabilities:['another_reader'],scopes:['drive:file:download'],required_scopes:['drive:file:download']};
  s.view={...s.view,capabilities:[...s.view.capabilities!,{...s.view.capabilities![0],id:'another_reader',name:'下载文件',scopes:second.required_scopes}]};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'code_mode_run',result:JSON.stringify({connector_authorizations:[first,second]})});
  const original=s.engine.blade.client.bind(s.engine.blade);
  s.engine.blade.client=owner=>{const client=original(owner);const authorize=client.connectors.authorize.bind(client.connectors);client.connectors.authorize=async(...args)=>{
   await authorize(...args);
   if(args[1]==='authorize')s.view={...s.view,phase:'user',authorization_url:'https://accounts.feishu.cn/oauth?code=combined',expires_at:Date.now()/1000+600,attempt_id:'combined',authorization_result:{status:'waiting',mode:'automatic',capabilities:args[3]!.capabilities!,missing_permissions:[],next_action:''}};
   return s.view;
  };return client;};
  const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  const ids=s.store.messages('alice').map(message=>message.id);
  // Opening only one card still hands every merged card to the background check.
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId:ids[0],action:'authorize'});
  assert.deepEqual(s.store.all<{started:number}>('SELECT started FROM connector_card_requirements ORDER BY rowid').map(row=>row.started),[1]);
  await Promise.all(ids.map(messageId=>caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize'})));
  await s.engine.feishuForwarding.tick();
  const starts=s.calls.filter(call=>call[2]==='authorize');assert.equal(starts.length,1);
  assert.deepEqual(new Set((starts[0][4] as {capabilities:string[]}).capabilities),new Set(['docs_documents_get','another_reader']));
  assert.equal(s.sent.length,1);for(const sent of s.sent)assert.ok(sent.text.includes('code=combined'));
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId:s.store.messages('alice')[0].id,action:'authorize'});
  assert.equal(s.calls.filter(call=>call[2]==='authorize').length,1);
 }finally{await s.close();}
});

test('B 同执行七张卡片合并续跑，并发网页完成不重复',async()=>{
 const s=setup();try{
  const first=JSON.parse(s.tool.result as string).connector_authorizations[0];
  const requirements=Array.from({length:7},(_,i)=>({...first,operation:`read_${i}`,capabilities:[`reader_${i}`]}));
  s.view={...s.view,capabilities:requirements.map(r=>({...s.view.capabilities![0],id:r.capabilities[0],status:'available'}))};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'code_mode_run',result:JSON.stringify({connector_authorizations:requirements})});
  s.store.run('UPDATE connector_card_requirements SET started=1');
  const ids=s.store.messages('alice').map(m=>m.id);
  await Promise.all([reconcileConnectorRecoveries(s.engine),completeConnectorCard(s.engine,'alice',ids[0]),completeConnectorCard(s.engine,'alice',ids[0])]);
  assert.equal(s.store.all('SELECT * FROM connector_cards WHERE completed=1').length,1);
  const commands=s.store.all<{payload:string}>('SELECT payload FROM commands');assert.equal(commands.length,1);
  for(const r of requirements)assert.ok(commands[0].payload.includes(r.capabilities[0]));
  assert.match(commands[0].payload,/不要重复已完成/);
 }finally{await s.close();}
});

test('D 同执行与后续相同权限请求复用未完成卡片',async()=>{
 const s=setup();try{
  captureConnectorRecovery(s.engine,s.source,s.tool);
  captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'call-two'});
  const equivalent=JSON.parse(s.tool.result as string);equivalent.connector_authorizations[0].operation='another_read';
  captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'same-capability',result:JSON.stringify(equivalent)});
  assert.equal(s.store.messages('alice').length,1);
  assert.equal(s.store.all('SELECT * FROM feishu_forwards').length,1);
  const command=s.store.command('alice',s.source.id,'user',{content:'新的查询'});
  s.store.run("UPDATE commands SET kind='fixture' WHERE id=?",command);
  const next=toolSource(s.store,s.source.id);const raw=JSON.parse(s.tool.result as string);
  raw.connector_authorizations[0]={...raw.connector_authorizations[0],execution_id:next.executionId,request_id:next.requestId};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'call-three',result:JSON.stringify(raw)});
  assert.equal(s.store.messages('alice').length,1);
 }finally{await s.close();}
});

test('C PA 卡片暂时取消保留上游尝试，飞书完成后仍恢复',async()=>{
 const s=setup();try{
  s.view={...s.view,authorization_url:'https://accounts.feishu.cn/oauth?code=keep',attempt_id:'keep',authorization_result:{status:'waiting',mode:'automatic',capabilities:['docs_documents_get'],missing_permissions:[],next_action:''}};
  captureConnectorRecovery(s.engine,s.source,s.tool);const messageId=s.store.messages('alice')[0].id;
  const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize'});
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'cancel',attempt_id:'keep'});
  assert.equal(s.calls.filter(c=>c[2]==='cancel').length,0);
  s.view={...s.view,authorization_url:undefined,capabilities:s.view.capabilities!.map(c=>({...c,status:'available'}))};
  await reconcileConnectorRecoveries(s.engine);
  assert.equal(s.store.messages('alice')[0].connector?.completed,true);
 }finally{await s.close();}
});

for(const identity of ['user','bot'] as const)test(`E 弹窗说明来自实际能力与身份 ${identity}`,async()=>{
 const s=setup();try{
  const raw=JSON.parse(s.tool.result as string);raw.connector_authorizations[0].identity=identity;
  s.view={...s.view,capabilities:s.view.capabilities!.map(c=>({...c,identity,name:'查看你的飞书日历'}))};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify(raw)});
  const card=await readConnectorCard(s.engine,'alice',s.store.messages('alice')[0].id);
  const description='authorizationDescription' in card ? card.authorizationDescription : '';
  assert.equal(typeof description,'string');
  assert.match(description!,/查看你的飞书日历/);
  assert.doesNotMatch(description!,/读取消息|搜索联系人/);
  if(identity==='bot')assert.doesNotMatch(description!,/以你的身份|本人授权/);
 }finally{await s.close();}
});

test('B 不同执行与来源分别恢复，未就绪卡片稍后不漏恢复',async()=>{
 const s=setup();try{
  const first=JSON.parse(s.tool.result as string).connector_authorizations[0];
  const pending={...first,operation:'download',capabilities:['download'],required_scopes:['download:read'],scopes:['download:read']};
  s.view={...s.view,capabilities:[...s.view.capabilities!,{...s.view.capabilities![0],id:'download',scopes:['download:read']}]};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'code_mode_run',result:JSON.stringify({connector_authorizations:[first,pending]})});
  const command=s.store.command('alice',s.source.id,'user',{content:'另一个活动'});s.store.run("UPDATE commands SET kind='fixture' WHERE id=?",command);
  const other=toolSource(s.store,s.source.id);
  captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'other-execution',result:JSON.stringify({connector_authorizations:[{...first,execution_id:other.executionId,request_id:other.requestId}]})});
  const assistant=s.store.createConversation('alice','助理',null,'assistant');s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','assistant-ba',assistant.id);assistant.ba_id='assistant-ba';
  const source=toolSource(s.store,assistant.id);
  captureConnectorRecovery(s.engine,assistant,{...s.tool,id:'other-source',result:JSON.stringify({connector_authorizations:[{...first,execution_id:source.executionId,request_id:source.requestId}]})});
  s.store.run('UPDATE connector_card_requirements SET started=1');
  s.view={...s.view,capabilities:s.view.capabilities!.map(c=>c.id==='download'?c:{...c,status:'available'})};
  await reconcileConnectorRecoveries(s.engine);
  assert.equal(s.store.all('SELECT * FROM commands').length,2);
  assert.equal(s.store.all('SELECT * FROM connector_cards WHERE completed=0').length,1);
  s.view={...s.view,capabilities:s.view.capabilities!.map(c=>({...c,status:'available'}))};
  await reconcileConnectorRecoveries(s.engine);await reconcileConnectorRecoveries(s.engine);
  assert.equal(s.store.all('SELECT * FROM commands').length,3);
  assert.equal(s.store.all('SELECT * FROM connector_cards WHERE completed=0').length,0);
 }finally{await s.close();}
});

test('B 合并恢复启用失败时整组保留，重试一次恢复全部',async()=>{
 const s=setup();try{
  const first=JSON.parse(s.tool.result as string).connector_authorizations[0];
  const second={...first,operation:'download',capabilities:['download']};
  s.view={...s.view,capabilities:[...s.view.capabilities!,{...s.view.capabilities![0],id:'download'}].map(c=>({...c,status:'available'}))};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,name:'code_mode_run',result:JSON.stringify({connector_authorizations:[first,second]})});
  const original=s.engine.blade.client.bind(s.engine.blade);let fail=true;
  s.engine.blade.client=owner=>{const client=original(owner);const activate=client.sessions.setSessionPluginActivation.bind(client.sessions);client.sessions.setSessionPluginActivation=async(...args)=>{if(fail)throw new Error('offline');return activate(...args)};return client;};
  const id=s.store.messages('alice')[0].id;
  await assert.rejects(completeConnectorCard(s.engine,'alice',id),/启用尚未确认/);
  assert.equal(s.store.all('SELECT * FROM connector_cards WHERE completed=0').length,1);assert.equal(s.store.all('SELECT * FROM commands').length,0);
  fail=false;await completeConnectorCard(s.engine,'alice',id);
  assert.equal(s.store.all('SELECT * FROM connector_cards WHERE completed=1').length,1);assert.equal(s.store.all('SELECT * FROM commands').length,1);
 }finally{await s.close();}
});

for(const sameCapability of [true,false])test(`同执行追加请求保留独立活动和恢复 ${sameCapability?'相同能力':'不同能力'}`,async()=>{
 const s=setup();try{
  const first=JSON.parse(s.tool.result as string).connector_authorizations[0];
  captureConnectorRecovery(s.engine,s.source,s.tool);
  const command=s.store.command('alice',s.source.id,'user',{content:'追加一个独立要求'});
  const requestId='additional-request';s.store.ledger.prepare(command,requestId);
  const origin=s.store.ledger.bind(s.source.id,first.execution_id,requestId);
  s.store.run("UPDATE activity_runs SET status='completed',reported=1 WHERE command_id=?",command);
  s.store.run('DELETE FROM commands WHERE id=?',command);
  const second={...first,request_id:requestId,...(sameCapability?{}:{operation:'download',capabilities:['download'],required_scopes:['drive:file:download'],scopes:['drive:file:download']})};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'additional-call',result:JSON.stringify({connector_authorizations:[second]})});
  const cards=s.store.all<{message_id:string;activity_id:string}>('SELECT message_id,activity_id FROM activity_publications ORDER BY rowid');
  assert.equal(cards.length,sameCapability?1:2);
  if(!sameCapability)assert.notEqual(cards[0].activity_id,cards[1].activity_id);
  s.view={...s.view,capabilities:[...s.view.capabilities!,{...s.view.capabilities![0],id:'download',scopes:['drive:file:download']}].map(c=>({...c,status:'available'}))};
  await completeConnectorCard(s.engine,'alice',cards[0].message_id);
  assert.equal(s.store.all('SELECT * FROM connector_cards WHERE completed=0').length,sameCapability?0:1);
  if(!sameCapability)await completeConnectorCard(s.engine,'alice',cards[1].message_id);
  const resumes=s.store.all<{id:string}>('SELECT id FROM commands ORDER BY rowid');assert.equal(resumes.length,2);
  assert.equal(s.store.ledger.run(resumes[0].id)!.activity_id,cards[0].activity_id);
  assert.equal(s.store.ledger.run(resumes[1].id)!.activity_id,origin.activityId);
 }finally{await s.close();}
});

test('同一执行的机器人多项权限和手动本人权限汇入一张原卡，精确核验后只恢复一次',async()=>{
 const s=setup();try {
  const original=JSON.parse(s.tool.result as string).connector_authorizations[0];
  const requirements=[
   {...original,identity:'bot',operation:'im_chat_members_get',capabilities:['members'],required_scopes:['im:chat.members:read'],scopes:['im:chat.members:read']},
   {...original,identity:'bot',operation:'messages_search',capabilities:['history'],required_scopes:['im:message.group_msg'],scopes:['im:message.group_msg']},
   {...original,identity:'bot',operation:'users_get',capabilities:['contacts'],required_scopes:['contact:user.base:readonly'],scopes:['contact:user.base:readonly']},
   {...original,mode:'manual',operation:'profile_get',capabilities:['profile'],required_scopes:['profile:user_profile:read'],scopes:['profile:user_profile:read'],next_action:'请应用所有者发布后重新核验'},
  ];
  s.view={...s.view,capabilities:requirements.map((r,i)=>({id:r.capabilities[0],identity:r.identity as 'bot'|'user',scopes:r.required_scopes,name:['机器人查看群成员','机器人查看群消息','机器人查看通讯录','查看个人资料'][i],description:'',limitations:[],status:'permission_required'}))};
  for(const [i,r] of requirements.entries()) captureConnectorRecovery(s.engine,s.source,{...s.tool,id:`m-${i}`,result:JSON.stringify({connector_authorizations:[r]})});
  assert.equal(s.store.messages('alice').length,1);
  assert.equal(s.store.all('SELECT * FROM feishu_forwards').length,1);
  const messageId=s.store.messages('alice')[0].id;
  const card=await readConnectorCard(s.engine,'alice',messageId);
  assert.deepEqual(card.capabilities,['members','history','contacts']);
  assert.match(card.nextAction,/发布/);
  const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize'});
  assert.deepEqual((s.calls[0][4] as {capabilities:string[]}).capabilities,['members','history','contacts']);
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:cap.id==='profile'?'permission_required':'available'}))};
  assert.equal((await readConnectorCard(s.engine,'alice',messageId)).mode,'manual');
  await assert.rejects(completeConnectorCard(s.engine,'alice',messageId),/尚未开通/);
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await completeConnectorCard(s.engine,'alice',messageId);
  for(const [i,r] of requirements.entries()) captureConnectorRecovery(s.engine,s.source,{...s.tool,id:`m-${i}`,result:JSON.stringify({connector_authorizations:[r]})});
  assert.equal(s.store.messages('alice').length,1);
  assert.equal(s.store.all('SELECT * FROM commands').length,1);
 }finally{await s.close();}
});

for(const identity of ['bot','user'] as const)test(`原卡追加权限可更新自己的扫码范围，不覆盖无关授权 ${identity}`,async()=>{
 const s=setup();try{
  const first={...JSON.parse(s.tool.result as string).connector_authorizations[0],identity};
  const second={...first,operation:'members',capabilities:['members'],required_scopes:['im:chat.members:read'],scopes:['im:chat.members:read']};
  s.view={...s.view,capabilities:[{...s.view.capabilities![0],identity}, {id:'members',name:'查看群成员',identity,scopes:second.scopes,status:'permission_required',description:'',limitations:[]}]};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify({connector_authorizations:[first]})});
  const messageId=s.store.messages('alice')[0].id;
  const caller=createRouter(s.engine).createCaller({owner:'alice',engine:s.engine});
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize'});
  s.view={...s.view,phase:'permissions',authorization_url:'https://open.feishu.cn/page/launcher?user_code=old',authorization_result:{status:'waiting',mode:'automatic',capabilities:first.capabilities,missing_permissions:[],next_action:''}};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'second',result:JSON.stringify({connector_authorizations:[second]})});
  await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize'});
  assert.equal(s.store.messages('alice').length,1);
  assert.deepEqual((s.calls[1][4] as {capabilities:string[]}).capabilities,[...first.capabilities,'members']);
  s.view={...s.view,authorization_result:{...s.view.authorization_result!,capabilities:['unrelated']}};
  const result=await caller.authorizeDeviceConnector({name:'connector.builtin.feishu',messageId,action:'authorize'});
  assert.equal(result.authorization_url,undefined);
  assert.equal(result.error?.code,'AUTHORIZATION_IN_PROGRESS');
  assert.equal(s.calls.length,2);
 }finally{await s.close();}
});

test('同聊天相同机器人权限复用原卡并分别恢复各请求活动',async()=>{
 const s=setup();try{
  const first={...JSON.parse(s.tool.result as string).connector_authorizations[0],identity:'bot'};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify({connector_authorizations:[first]})});
  s.store.command('alice',s.source.id,'user',{content:'另一件飞书工作'});
  const next=toolSource(s.store,s.source.id);
  const second={...first,execution_id:next.executionId,request_id:next.requestId};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'new-request',result:JSON.stringify({connector_authorizations:[second]})});
  captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'new-request-replay',result:JSON.stringify({connector_authorizations:[second]})});
  assert.equal(s.store.messages('alice').length,1);
  assert.equal(s.store.all('SELECT * FROM feishu_forwards').length,1);
  const reopened=new Store(s.store.directory,{baUrl:TEST_BA_URL});
  assert.equal(JSON.parse(reopened.get<{details:string}>('SELECT details FROM connector_card_requirements')!.details).requirements.length,2);reopened.close();
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify({connector_authorizations:[first]})});
  const origins=[first,second].map(r=>s.store.ledger.bind(s.source.id,r.execution_id,r.request_id).activityId);
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,identity:'bot',status:'available'}))};
  const messageId=s.store.messages('alice')[0].id;
  await completeConnectorCard(s.engine,'alice',messageId);
  await completeConnectorCard(s.engine,'alice',messageId);
  const resumes=s.store.all<{id:string}>("SELECT id FROM commands WHERE kind='instruction' ORDER BY rowid");
  assert.deepEqual(resumes.map(row=>s.store.ledger.run(row.id)!.activity_id),origins);
  assert.equal(s.store.messages('bob').length,0);
 }finally{await s.close();}
});

test('完成核验途中追加机器人权限时保留原卡，不能用旧快照恢复',async()=>{
 const s=setup();try{
  const first={...JSON.parse(s.tool.result as string).connector_authorizations[0],identity:'bot'};
  const second={...first,operation:'members',capabilities:['members'],required_scopes:['im:chat.members:read'],scopes:['im:chat.members:read']};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify({connector_authorizations:[first]})});
  s.view={...s.view,capabilities:[{...s.view.capabilities![0],identity:'bot',status:'available'},{id:'members',name:'查看群成员',identity:'bot',scopes:second.scopes,status:'permission_required',description:'',limitations:[]}]};
  const messageId=s.store.messages('alice')[0].id;
  const original=s.engine.blade.client.bind(s.engine.blade);
  let appended=false;
  s.engine.blade.client=owner=>{
   const client=original(owner);const authorize=client.connectors.authorize;
   client.connectors.authorize=async(...args)=>{
    if(args[1]==='finish'&&!appended) {appended=true;captureConnectorRecovery(s.engine,s.source,{...s.tool,id:'late',result:JSON.stringify({connector_authorizations:[second]})});}
    return authorize(...args);
   };return client;
  };
  await assert.rejects(completeConnectorCard(s.engine,'alice',messageId),/权限.*更新/);
  assert.equal(s.store.messages('alice')[0].connector?.completed,false);
  assert.equal(s.store.all('SELECT * FROM commands').length,0);
  assert.equal((await readConnectorCard(s.engine,'alice',messageId)).ready,false);
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,status:'available'}))};
  await completeConnectorCard(s.engine,'alice',messageId);
  assert.equal(s.store.messages('alice').length,1);
  assert.equal(s.store.all('SELECT * FROM commands').length,1);
 }finally{await s.close();}
});

for(const mode of ['manual','automatic'] as const)test(`纯本人 ${mode} 补授权同执行只保留原卡和一条转发`,async()=>{
 const s=setup();try{
  const first={...JSON.parse(s.tool.result as string).connector_authorizations[0],mode};
  const second={...first,operation:'mail_search',capabilities:['mail_search']};
  s.view={...s.view,capabilities:[...s.view.capabilities!,{...s.view.capabilities![0],id:'mail_search',name:'搜索邮箱'}]};
  for(const [i,r] of [first,second].entries())captureConnectorRecovery(s.engine,s.source,{...s.tool,id:`mail-${i}`,result:JSON.stringify({connector_authorizations:[r]})});
  assert.equal(s.store.messages('alice').length,1);
  assert.equal(s.store.all('SELECT * FROM feishu_forwards').length,1);
  assert.deepEqual((await readConnectorCard(s.engine,'alice',s.store.messages('alice')[0].id)).capabilityNames,['查看文档','搜索邮箱']);
 }finally{await s.close();}
});

test('机器人二维码说明与飞书转发均指明应用所有者扫码',async()=>{
 const s=setup();try{
  const r={...JSON.parse(s.tool.result as string).connector_authorizations[0],identity:'bot'};
  s.view={...s.view,capabilities:s.view.capabilities!.map(cap=>({...cap,identity:'bot'}))};
  captureConnectorRecovery(s.engine,s.source,{...s.tool,result:JSON.stringify({connector_authorizations:[r]})});
  assert.match((await readConnectorCard(s.engine,'alice',s.store.messages('alice')[0].id)).authorizationDescription!,/需应用所有者扫码/);
  await s.engine.feishuForwarding.tick();assert.match(s.sent[0].text,/需应用所有者扫码/);
 }finally{await s.close();}
});
