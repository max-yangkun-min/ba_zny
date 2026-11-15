// Production HTTP ingress, pinned converter, SQLite reload and frozen Engine
// projection. The Go test feeds these exact options to normalizeSendOptions.
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type {BladeClient} from '@blade-hq/agent-client';
import {Engine} from '../server/engine.js';
import {Store, type CommandRow} from '../server/store.js';
import {registerPush} from '../server/push.js';
import {planPushes} from '../server/push-delivery.js';
import {testConfig} from './support.js';
const directory=process.argv[2];
const config=testConfig({dataDir:directory});
const store=new Store(directory,config);
const engine=new Engine(store,config);
const app=Fastify({logger:false});
store.saveUser({id:'alice',name:'Alice',avatar:null},'fixture');engine.wake=()=>{};
const scope={connection_id:'office',app_id:'cli_office'};
const raw=(id:string,text:string)=>({message_id:id,chat_id:'oc_chat',msg_type:'text',body:{content:JSON.stringify({text})},sender:{id:'ou_sender',id_type:'open_id',sender_type:'user',tenant_key:''},create_time:'1',update_time:'1'});
const response=(data:unknown)=>({ok:true,outcome:'success',reference_scope:scope,data:{code:0,data}});
engine.blade.client=(()=>({connectors:{authorization:async()=>({...scope,enabled:true,connected:true,delivery_bound:true,subscription_state:'enabled',push_identity:{platform:'feishu',...scope}})},feishuBots:{
 getUserInfo:async()=>response({user:{name:'发送者'}}),
 getForwardedMessages:async()=>response({items:Array.from({length:10},(_,i)=>raw(`child-${i}`,'x'.repeat(30000)))}),
 listChatMembers:async()=>response({items:[{member_id:'ou_sender',name:'发送者'}]}),
}})) as unknown as (owner:string)=>BladeClient;
registerPush(app,engine);
try{
 const token=store.ensureManagedPushToken('alice','office','connector.builtin.feishu','feishu');store.markManagedPushBound('alice','office',token.id);
 const merged={source:'sw',platform:'feishu',...scope,chat_id:'oc_chat',chat_type:'p2p',sender_id:'ou_sender',message_id:'merged',type:'message.personal',content:'[合并转发原文]',raw:{...raw('merged',''),msg_type:'merge_forward',body:{content:'{}'}}};
 const digest={...merged,message_id:'digest',type:'message.personal_digest',raw:undefined,chat_id:'superwork_digest',content:'[群 财务群] 张三（消息 a）：预算\n[群 法务群] 李四（消息 b）：合同',items:['a','b'].map(id=>({message_id:id,chat_id:'oc_chat',chat_type:'p2p',sender_id:'ou_sender',content:'原文',raw:{...raw(id,''),msg_type:'merge_forward',body:{content:'{}'}}}))};
 const items=Array.from({length:120},(_,i)=>({message_id:`om_${i}`,chat_id:`oc_${i}`,sender_id:`ou_${i}`,chat_type:'group',chat_name:'群'.repeat(190),sender_name:'名'.repeat(190),content:'文'.repeat(120),raw_omitted:'too_large'}));
 const original=`本次汇总\n${items.map(item=>`[群 ${item.chat_name}] ${item.sender_name}（消息 ${item.message_id}）：${item.content}\n`).join('')}`;
 assert.ok(original.length<64000);
 const oversized={...digest,message_id:'oversized',content:original,items};
 const escaped={...merged,message_id:'escaped',raw:undefined,content:'\u0001'.repeat(63000)};
 for(const payload of [merged,digest,oversized,escaped]){
  const result=await app.inject({method:'POST',url:`/api/push/${token.token}`,payload});assert.equal(result.statusCode,200,result.body);
 }
 const pending=store.pendingPushes('alice',1000);
 assert.equal(pending.find(row=>row.event.messageId==='merged')!.event.content,merged.content);
 assert.equal(pending.find(row=>row.event.messageId==='digest')!.event.content,digest.content);
 const parts=pending.filter(row=>row.event.fragment?.messageId==='oversized');assert.ok(parts.length>1);
 const sourced=items.map(item=>`[群 ${item.chat_name}] ${item.sender_name}（消息 ${item.message_id}）：${item.content}`).join('');
 assert.equal(parts.map(part=>part.event.content).join(''),original+sourced);
 for(const item of items)assert.ok(parts.some(part=>part.event.personalMessages?.some(source=>source.messageId===item.message_id && source.chatId===item.chat_id && source.senderId===item.sender_id)));
 const escapedParts=pending.filter(row=>row.event.fragment?.messageId==='escaped');assert.ok(escapedParts.length>1);assert.equal(escapedParts.map(part=>part.event.content).join(''),escaped.content);
 const replay=await app.inject({method:'POST',url:`/api/push/${token.token}`,payload:oversized});assert.equal(replay.json().duplicates,1);
 const main=store.main('alice');
 const options=planPushes('alice',main.id,pending,Date.now()+3000).map(turn=>({context_attachments:engine.inputContext(main,{id:'fixture'} as CommandRow,[...turn.contextAttachments,{id:'pa:event-work',label:'事件关联工作',content:JSON.stringify({taskId:'x'.repeat(36),activityId:'x'.repeat(36),waitId:'x'.repeat(36)})}]).contextAttachments}));
 assert.ok(options.length>1);console.log(JSON.stringify(options));
}finally{await app.close();await engine.close();store.close()}
