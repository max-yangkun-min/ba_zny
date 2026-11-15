import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {BladeClient} from '@blade-hq/agent-client';
import {Store} from '../server/store.js';
import {Engine} from '../server/engine.js';
import {createRouter,context} from '../server/router.js';
import {FEISHU, type Questionnaire} from '../server/connector-questionnaire.js';
import {MAIN_TOOLS} from '../server/tools.js';
import {TEST_BA_URL,testConfig} from './support.js';
const definition:Questionnaire=JSON.parse(readFileSync('../../builtin/connectors/feishu/guide.json','utf8'));
function setup() {
 const directory=mkdtempSync(join(tmpdir(),'pa-connector-settings-'));const store=new Store(directory,{baUrl:TEST_BA_URL});
 for(const id of ['alice','bob']) store.saveUser({id,name:id,avatar:null},'token');
 const engine=new Engine(store,testConfig({dataDir:directory}));engine.wake=()=>{};
 let ack=false;let fail=false;let writes=0;
 const token=store.ensureManagedPushToken('alice','alice-connection',FEISHU,'feishu');store.markManagedPushBound('alice','alice-connection',token.id);
 const settings=()=>({available:true,connection_id:'alice-connection',items:[],ack_reaction:ack,ack_reaction_available:false});
 engine.blade.client=()=>({connectors:{guide:async()=>({questionnaire:definition}),authorization:async()=>({phase:'ready',connected:true,connection_id:'alice-connection',delivery_bound:true,subscription_state:'enabled'}),pushSettings:async()=>settings(),setPushSettings:async(_name:string,changes:{ack_reaction:boolean})=>{writes++;if(fail)throw new Error('fixture failure');ack=changes.ack_reaction;return settings();}}}) as unknown as BladeClient;
 const caller=(actor='alice',sourceVerified=true)=>createRouter(engine).createCaller({owner:'alice',actor,sourceVerified,engine});
 return {store,engine,caller,ack:()=>ack,writes:()=>writes,fail:(value:boolean)=>{fail=value;},close:async()=>{await engine.close();store.close();rmSync(directory,{recursive:true,force:true});}};
}
const answers={response:{value:'passive'},style:{value:'formal'},reaction:{value:'on'},priority:{value:'custom',text:'财务部群'},sync:{value:'needed'}};
test('本人页面提交按主题改写、去重复和旧主题；设置分开保存，重试幂等且隔离其他用户和来源',async()=>{
 const s=setup();try {
  s.store.addRule('alice','群里被 @ 时：旧规则',FEISHU);s.store.addRule('alice','回复风格：旧风格',FEISHU);s.store.addRule('alice','回复风格：重复',FEISHU);
  s.store.addRule('bob','群里被 @ 时：保留',FEISHU);s.store.addRule('alice','群里被 @ 时：自己的规则');
  const result=await s.caller().saveConnectorQuestionnaire({name:FEISHU,answers});assert.deepEqual(result.failures,[]);assert.equal(s.ack(),true);
  assert.equal(s.store.rules('alice').filter(r=>r.source===FEISHU).length,3);assert.equal(s.store.rules('alice').filter(r=>r.text.startsWith('群里被 @ 时') && r.source===FEISHU).length,0);
  assert.equal(s.store.rules('bob').length,1);assert.equal(s.store.rules('alice').filter(r=>!r.source).length,1);
  assert.equal(s.store.userPreferences('alice').feishuMessageSync,'needed');assert.equal(s.store.userPreferences('bob').feishuMessageSync,undefined);
  const next=await s.caller().connectorQuestionnaire({name:FEISHU});assert.equal(next.answers.response.value,'passive');assert.equal(next.answers.style.value,'formal');assert.equal(next.answers.reaction.value,'on');assert.equal(next.answers.sync.value,'needed');assert.deepEqual(next.answers.priority,{value:'custom',text:'财务部群'});
  await s.caller().saveConnectorQuestionnaire({name:FEISHU,answers});assert.equal(s.store.rules('alice').filter(r=>r.source===FEISHU).length,3);assert.equal(s.writes(),1);
  assert.equal(s.store.all('SELECT * FROM commands').length,0);assert.equal((MAIN_TOOLS as readonly string[]).includes('complete_connector_guide'),false);
 } finally {await s.close();}
});
test('已登录网页非法表单无副作用；部分失败保留成功项并可补交',async()=>{
 const s=setup();try {

  await assert.rejects(s.caller().saveConnectorQuestionnaire({name:FEISHU,answers:{...answers,response:{value:'invalid'}}}),/请选择/);
  assert.equal(s.store.rules('alice').length,0);assert.equal(s.writes(),0);
  s.fail(true);const partial=await s.caller().saveConnectorQuestionnaire({name:FEISHU,answers});assert.deepEqual(partial.failures.map(f=>f.id),['reaction']);assert.equal(s.store.rules('alice').length,3);assert.equal(s.store.userPreferences('alice').feishuMessageSync,'needed');assert.equal(s.ack(),false);
  s.fail(false);assert.deepEqual((await s.caller().saveConnectorQuestionnaire({name:FEISHU,answers})).failures,[]);assert.equal(s.ack(),true);
 } finally {await s.close();}
});
test('自写偏好预填保留当前值，关闭或读取不写规则',async()=>{
 const s=setup();try {
  const rule=s.store.addRule('alice','回复风格：请用我自己的语气',FEISHU);
  const view=await s.caller().connectorQuestionnaire({name:FEISHU});assert.equal(view.answers.style.value,'current');assert.equal(s.store.rules('alice').length,1);
  await s.caller().saveConnectorQuestionnaire({name:FEISHU,answers:{...answers,style:{value:'current'}}});assert.equal(s.store.rules('alice').find(r=>r.id===rule.id)?.text,rule.text);
 } finally {await s.close();}
});

test('父账号切换子账号可以提交问卷，与既有设置写入口一致',async()=>{
 const s=setup();try {
  const cookie=s.store.login('alice','bob',true);
  const switched=context({cookies:{pa_session:cookie}} as unknown as Parameters<typeof context>[0],s.engine);
  assert.equal(switched.owner,'alice');assert.equal(switched.actor,'bob');
  const result=await createRouter(s.engine).createCaller(switched).saveConnectorQuestionnaire({name:FEISHU,answers});
  assert.deepEqual(result.failures,[]);assert.equal(s.store.rules('alice').length,3);
  assert.equal(s.store.userPreferences('alice').feishuMessageSync,'needed');
  assert.equal(s.store.rules('bob').length,0);
  const caller=createRouter(s.engine).createCaller(switched);
  const requestId=crypto.randomUUID();
  await caller.send({requestId,content:'修改我的规则',attachments:[]});
  const command=s.store.get<{id:string}>("SELECT id FROM commands WHERE owner=? AND json_extract(payload,'$.messageId')=?",'alice',requestId)!;
  assert.doesNotThrow(()=>s.store.origins.requireOwnerInput('alice',s.store.main('alice').id,command.id));
 }finally{await s.close()}
});

test('问卷预告并清理所有非当前主题的飞书来源旧规则，保留用户自写和其他来源',async()=>{
 const s=setup();try{
  const old=['飞书群里有人 @ 我时直接回复，尽量帮我处理','飞书回复用轻松语气，多用表情','已退役主题：旧值'];
  const obsolete=old.map(text=>s.store.addRule('alice',text,FEISHU));
  const own=s.store.addRule('alice',old[0]);const other=s.store.addRule('alice',old[1],'connector.other');
  const bob=s.store.addRule('bob',old[0],FEISHU);
  const current=s.store.addRule('alice','回复风格：请保留我的当前写法',FEISHU);
  const view=await s.caller().connectorQuestionnaire({name:FEISHU});
  assert.deepEqual(view.obsoleteRules.map(r=>r.id),obsolete.map(r=>r.id));assert.equal(s.store.rules('alice').length,6);
  await assert.rejects(s.caller().saveConnectorQuestionnaire({name:FEISHU,answers:{...answers,response:{value:'invalid'}}}));
  assert.equal(s.store.rules('alice').length,6);
  s.fail(true);
  const result=await s.caller().saveConnectorQuestionnaire({name:FEISHU,answers:{...answers,style:{value:'current'}}});
  assert.deepEqual(result.removedRules.map(r=>r.text),old);assert.deepEqual(result.failures.map(f=>f.id),['reaction']);
  const rules=s.store.rules('alice');assert.ok(obsolete.every(old=>!rules.some(r=>r.id===old.id)));
  for(const keep of [own,other,current])assert.equal(rules.find(r=>r.id===keep.id)?.text,keep.text);
  assert.equal(s.store.rules('bob')[0].id,bob.id);
  s.fail(false);const retry=await s.caller().saveConnectorQuestionnaire({name:FEISHU,answers:{...answers,style:{value:'current'}}});
  assert.deepEqual(retry.removedRules,[]);assert.deepEqual(retry.failures,[]);
 }finally{await s.close()}
});
