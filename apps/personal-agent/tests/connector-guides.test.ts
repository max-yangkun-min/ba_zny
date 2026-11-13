import { offlineActionOrigins } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { Engine } from '../server/engine.js';
import { BladeRuntime } from '../server/blade.js';
import { conversationTools } from '../server/tools.js';
import { connectorGuide, observeConnector, restartConnectorGuide, FEISHU } from '../server/connector-guides.js';
import { TEST_BA_URL, testConfig, toolSource } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-connector-guide-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  store.saveUser({ id: 'alice', name: 'Alice', avatar: null }, 'token');
  store.saveUser({ id: 'bob', name: 'Bob', avatar: null }, 'other-token');
  return { directory, store, config: testConfig({ dataDir: directory }), close() { store.close(); rmSync(directory, {recursive:true,force:true}); } };
}
function connected(store: Store) {
  observeConnector(store, 'alice', FEISHU, false);
  observeConnector(store, 'alice', FEISHU, true);
  return connectorGuide(store, 'alice')!;
}

test('老用户只登记；新连接原子记录一个可靠输入；重复轮询、关闭、重开与来源规则持久保存', () => {
  const s = setup();
  try {
    observeConnector(s.store, 'bob', FEISHU, true);
    assert.equal(connectorGuide(s.store, 'bob')?.pending_id, null);
    assert.equal(s.store.all('SELECT * FROM commands WHERE owner=?','bob').length, 0);
    const guide = connected(s.store);
    const rule = s.store.addRule('alice', '自然简洁地回复', FEISHU);
    s.store.updateRule('alice', rule.id, '正式回复');
    for (let i=0;i<3;i++) observeConnector(s.store, 'alice', FEISHU, true);
    assert.equal(restartConnectorGuide(s.store, 'alice', FEISHU).pending_id, guide.pending_id);
    assert.equal(s.store.all('SELECT * FROM commands WHERE owner=?','alice').length, 1);
    assert.ok(s.store.get('SELECT command_id FROM activity_runs WHERE command_id=?',guide.command_id));
    assert.equal(s.store.rules('alice')[0].source, FEISHU);
    observeConnector(s.store, 'alice', FEISHU, false);
    assert.equal(connectorGuide(s.store,'alice')?.pending_id, guide.pending_id);
    assert.throws(()=>restartConnectorGuide(s.store,'alice',FEISHU), /先连接/);
    const reopened = new Store(s.directory, {baUrl: TEST_BA_URL});
    try {
      assert.equal(reopened.rules('alice')[0].source, FEISHU);
      assert.equal(connectorGuide(reopened,'alice')?.pending_id,guide.pending_id);
      observeConnector(reopened,'alice',FEISHU,true);
      assert.equal(reopened.all('SELECT * FROM commands WHERE owner=?','alice').length,1);
    } finally {reopened.close();}
    assert.equal(s.store.rules('bob').length,0);
  } finally {s.close();}
});

test('旧 rules 表按列迁移，来源不改变普通规则正文，更新省略来源时保持原值', () => {
  const s=setup();
  try {
    s.store.addRule('alice','我的习惯');
    const before=s.store.rulesMarkdown('alice');
    s.store.db.exec('ALTER TABLE rules DROP COLUMN source');
    const reopened=new Store(s.directory,{baUrl:TEST_BA_URL});
    try {
      assert.equal(reopened.rules('alice')[0].source,null);
      assert.equal(reopened.rulesMarkdown('alice'),before);
      const rule=reopened.addRule('alice','用自然语气',FEISHU);
      reopened.updateRule('alice',rule.id,'用正式语气');
      assert.equal(reopened.rules('alice')[1].source,FEISHU);
      assert.equal(reopened.updateRule('bob',rule.id,'不应修改',FEISHU),undefined);
      assert.ok(!reopened.rulesMarkdown('alice').includes(FEISHU));
    } finally {reopened.close();}
  } finally {s.close();}
});

test('引导从 SDK 小节进入 main solution，保留会话身份；读失败不阻断普通配置，断开撤下且重连重读', async () => {
  const s=setup();
  try {
    const guide=connected(s.store);
    const main=s.store.main('alice');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-main',main.id);
    const conversation=s.store.conversation(main.id)!;
    let reads=0; let unavailable=true; let version:string|null=null;let revision=0;
    const applied:any[]=[];
    const runtime=new BladeRuntime(s.store,s.config,()=>{});
    runtime.client=()=>({connectors:{guide:async(name:string,section:string)=>{
      reads++;assert.equal(name,FEISHU);assert.equal(section,'first-connection');
      if(unavailable)throw new Error('offline');return {content:'说明书的首次连接引导内容',description:'飞书'};
    }},sessions:{getSessionConfiguration:async()=>({version,revision}),getSession:async()=>({status:'completed'}),updateSessionConfiguration:async(id:string,request:any)=>{
      assert.equal(id,'ba-main');applied.push(request);version=request.version;revision++;return{version,revision};
    }}} as unknown as BladeClient);
    assert.equal(await runtime.ensureConfiguration(conversation),true);
    assert.equal(await runtime.prepareConnectorGuide(conversation),false);
    assert.ok(!JSON.stringify(applied.at(-1)).includes('说明书的首次连接引导内容'));
    unavailable=false;
    runtime.retryConnectorGuide('alice');
    assert.equal(await runtime.prepareConnectorGuide(conversation),true);
    assert.equal(await runtime.ensureConfiguration(conversation),true);
    const root=applied.at(-1).session_solution_files.find((f:any)=>f.path==='AGENTS.md.j2').content;
    assert.match(root,/说明书的首次连接引导内容/);assert.match(root,new RegExp(guide.pending_id!));
    assert.ok(!applied.at(-1).disable_tools.includes('lazy:run'));
    const count=reads;
    await runtime.prepareConnectorGuide(conversation);assert.equal(reads,count);
    const command=s.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',guide.command_id)!;
    assert.ok(!command.payload.includes('说明书的首次连接引导内容'));
    assert.equal(s.store.all('SELECT * FROM messages WHERE owner=?','alice').length,0);
    observeConnector(s.store,'alice',FEISHU,false);
    await runtime.ensureConfiguration(conversation);
    assert.ok(!JSON.stringify(applied.at(-1)).includes('说明书的首次连接引导内容'));
    observeConnector(s.store,'alice',FEISHU,true);
    await runtime.ensureConfiguration(conversation);assert.equal(reads,count+1);
  }finally{s.close();}
});

test('引导输入不与其他后台输入合并，持久请求标识保持独立',()=>{
  const s=setup();
  try{
    const guide=connected(s.store);
    s.store.command('alice',s.store.main('alice').id,'instruction',{content:'另一个事件'});

    assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',guide.command_id)?.status,'pending');
    assert.equal(JSON.parse(s.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',guide.command_id)!.payload).connectorGuide,FEISHU);
  }finally{s.close();}
});

for(const reaction of ['yes','no','skip',undefined] as const) test(`完成工具 ${reaction ?? '未选'}：真实 SQLite 回执、失败保留、重试与重新设置不叠加`,async()=>{
  const s=setup(); const engine=new Engine(s.store,s.config); offlineActionOrigins(engine);engine.wake=()=>{};
  try{
    let guide=connected(s.store);
    const main=s.store.main('alice');s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-main',main.id);
    const conversation=s.store.conversation(main.id)!;
    const writes:unknown[]=[];let fail=true;
    const token=s.store.ensureManagedPushToken('alice','guide-sw',FEISHU,'feishu');s.store.markManagedPushBound('alice','guide-sw',token.id);let ack=reaction==='no';
    engine.blade.client=()=>({connectors:{updateRules:async()=>{throw new Error('must not change reaction tool rules')},authorization:async()=>({phase:'ready',connection_id:'guide-sw',connected:true,delivery_bound:true,subscription_state:'enabled'}),pushSettings:async()=>({available:true,connection_id:'guide-sw',items:[],ack_reaction:ack,ack_reaction_available:false}),setPushSettings:async(name:string,set:any)=>{assert.equal(name,FEISHU);if(fail)throw new Error('暂时不可用');writes.push(set);ack=set.ack_reaction;return {available:true,connection_id:'guide-sw',items:[],ack_reaction:ack,ack_reaction_available:false};}}} as unknown as BladeClient);
    const tools=new Map(conversationTools(engine,conversation).map(tool=>[tool.name,tool]));
    const source=toolSource(s.store,main.id);
    const call=(name:string,input:Record<string,unknown>)=>tools.get(name)!.handler(input as never,{sessionId:'ba-main',...source,signal:new AbortController().signal} as never);
    const added=await call('add_rule',{requestId:'add-feishu-rule',text:'自然回复',source:FEISHU});assert.ok(!added.isError);
    const rule=s.store.rules('alice')[0];assert.equal(rule.source,FEISHU);
    const input={requestId:'finish-guide',guideId:guide.pending_id,...(reaction?{reaction}:{})};
    if(reaction==='yes'||reaction==='no'){
      assert.equal((await call('complete_connector_guide',input)).isError,true);
      assert.equal(connectorGuide(s.store,'alice')?.pending_id,guide.pending_id);
      assert.equal(s.store.rules('alice').length,1);
    }
    fail=false;
    const result=await call('complete_connector_guide',input);assert.ok(!result.isError,JSON.stringify(result));
    assert.equal(connectorGuide(s.store,'alice')?.pending_id,null);
    assert.deepEqual(await call('complete_connector_guide',input),result);
    assert.deepEqual(writes,reaction==='yes'?[{ack_reaction:true}]:reaction==='no'?[{ack_reaction:false}]:[]);
    guide=restartConnectorGuide(s.store,'alice',FEISHU);
    assert.notEqual(guide.pending_id,input.guideId);
    const updated=await call('update_rule',{requestId:'update-feishu-rule',ruleId:rule.id,text:'正式回复'});assert.ok(!updated.isError);
    assert.equal(s.store.rules('alice').length,1);assert.equal(s.store.rules('alice')[0].source,FEISHU);
    assert.equal((await call('complete_connector_guide',{...input,requestId:'stale-guide'})).isError,true);
  }finally{await engine.drain();engine.close();s.close();}
});

test('引导读取失败不打断原生等待；后续用户输入照常沿可靠投递，重试保留同一 requestId',async()=>{
  const s=setup();const engine=new Engine(s.store,s.config); offlineActionOrigins(engine);engine.wake=()=>{};
  try{
    const guide=connected(s.store);const main=s.store.main('alice');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-main',main.id);
    const conversation=s.store.conversation(main.id)!;
    let status='waiting_for_input',stops=0;let unknown=true;const requests:any[]=[];
    const state=()=>({status,isStreaming:false,queue:{items:[]},messages:[],errorMessage:null});
    engine.blade.connect=async()=>({getState:state,stop:async()=>{stops++;},getDelivery:async()=>({status:'not_found'}),send: async (content: string, options: any = {}) => { const { signal: _signal, requestId, ...intent } = options; const request = { sessionId: 'main-ba', requestId, content, options: intent }; requests.push(request);return{status:unknown?'unknown':'accepted'}; }} as never);
    engine.blade.client=()=>({sessions:{getRequestEvidence:async()=>({status:'not_found'})}} as unknown as BladeClient);
    engine.blade.ensureConfiguration=async()=>true;
    engine.blade.prepareConnectorGuide=async()=>false;
    engine.modelSettings.sendOptions=async()=>({});
    // Isolate delivery from result queries; SQLite commands/ledger and prepare/deliver remain real.
    (engine as any).settleLedger=async()=>{};
    engine.questions.sync=()=>{};
    const question = s.store.insertMessage('alice','assistant','',[],{source:main.id,askUserQuestion:{toolCallId:'existing-question',status:'waiting',answer:null,questions:[{question:'保留这个问题？',multiSelect:false,options:[{label:'是',description:'继续'},{label:'否',description:'跳过'}]}]}});
    await (engine as any).process(conversation);
    assert.equal(stops,0);assert.equal(requests.length,0);
    assert.equal(s.store.get<{status:string}>('SELECT status FROM ask_user_questions WHERE message_id=?',question)?.status,'waiting');
    status='completed';
    const command=s.store.command('alice',main.id,'user',{content:'先处理我现在的问题'});
    await assert.rejects((engine as any).process(conversation),/未知|确认/);
    assert.equal(connectorGuide(s.store,'alice')?.pending_id,guide.pending_id);
    assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',command)?.status,'pending');
    unknown=false;
    await (engine as any).process(conversation);
    assert.equal(requests.length,2);assert.deepEqual(requests[0],requests[1]);
    assert.equal(requests[0].content,'先处理我现在的问题');
    assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',command)?.status,'sent');
    assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',guide.command_id)?.status,'pending');
  }finally{await engine.drain();engine.close();s.close();}
});


test('设备完成入口先记录真实旧状态，轮询幂等；只有显式重新设置能在已结束引导后再次唤醒',async()=>{
  const s=setup();const engine=new Engine(s.store,s.config); offlineActionOrigins(engine);engine.wake=()=>{};
  try{
    let online=false;
    engine.blade.client=()=>({connectors:{authorization:async()=>({connected:online,enabled:online}),authorize:async()=>{online=true;return{connected:true,enabled:true};},read:async()=>({connection:{status:online?'connected':'disconnected'}})}} as unknown as BladeClient);
    const caller=createRouter(engine).createCaller({owner:'alice',engine});
    await caller.authorizeDeviceConnector({name:FEISHU,action:'finish'});
    const guide=connectorGuide(s.store,'alice')!;assert.ok(guide.pending_id);
    await caller.connectorDeviceAuthorization({name:FEISHU});
    await caller.authorizeDeviceConnector({name:FEISHU,action:'poll'});
    assert.equal(s.store.all('SELECT * FROM commands WHERE owner=?','alice').length,1);
    s.store.run("UPDATE commands SET status='sent' WHERE id=?",guide.command_id);
    s.store.run("UPDATE activity_runs SET status='interrupted' WHERE command_id=?",guide.command_id);
    await caller.connectorDeviceAuthorization({name:FEISHU});
    assert.equal(connectorGuide(s.store,'alice')?.pending_id,guide.pending_id);
    const restarted=await caller.restartConnectorGuide({name:FEISHU});
    assert.notEqual(restarted.guideId,guide.pending_id);
    assert.equal((await caller.restartConnectorGuide({name:FEISHU})).guideId,restarted.guideId);
    assert.equal(s.store.all('SELECT * FROM commands WHERE owner=?','alice').length,2);
  }finally{await engine.drain();engine.close();s.close();}
});

test('说明书 Promise 仍未返回时，真实 process 已把普通用户输入交给唯一 send',async()=>{
  const s=setup();const engine=new Engine(s.store,s.config);offlineActionOrigins(engine);engine.wake=()=>{};
  let release!: (value:{content:string;description:string})=>void;
  let started!: ()=>void;
  const reading=new Promise<void>(resolve=>{started=resolve;});
  const section=new Promise<{content:string;description:string}>(resolve=>{release=resolve;});
  let processing:Promise<void>|undefined;
  try{
    connected(s.store);const main=s.store.main('alice');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-main',main.id);
    const conversation=s.store.conversation(main.id)!;
    const user=s.store.command('alice',main.id,'user',{content:'先处理我现在的问题'});
    const sent:string[]=[];
    engine.blade.client=()=>({connectors:{guide:()=>{started();return section;}}} as unknown as BladeClient);
    engine.blade.connect=async()=>({getState:()=>({status:'running',isStreaming:true,messages:[],queue:{items:[]}}),send: async (content: string, options: any = {}) => { const { signal: _signal, requestId, ...intent } = options; const request = { sessionId: 'main-ba', requestId, content, options: intent }; sent.push(request.content);return{status:'accepted'}; }} as never);
    engine.blade.ensureConfiguration=async()=>true;
    engine.modelSettings.sendOptions=async()=>({});engine.questions.sync=()=>{};
    (engine as any).settleLedger=async()=>{};
    processing=(engine as any).process(conversation);
    await reading;
    // Drain one event-loop turn; the guide deliberately remains unresolved.
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual([...sent],['先处理我现在的问题']);
    assert.equal(s.store.get<{status:string}>('SELECT status FROM commands WHERE id=?',user)?.status,'sent');
  }finally{
    release({content:'延迟的说明书',description:'飞书'});
    await processing;await engine.drain();engine.close();s.close();
  }
});

test('普通配置不等待在途说明书；并发准备只读一次，就绪唤醒后才应用引导配置',async()=>{
  const s=setup();let finish!:(value:{content:string;description:string})=>void;
  const section=new Promise<{content:string;description:string}>(resolve=>{finish=resolve;});
  let wakes=0,reads=0;const runtime=new BladeRuntime(s.store,s.config,()=>{},undefined,()=>{wakes++;});
  try{
    connected(s.store);const main=s.store.main('alice');s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-main',main.id);
    const conversation=s.store.conversation(main.id)!;let version:string|null=null;let revision=0;const applied:any[]=[];
    runtime.client=()=>({connectors:{guide:async(_name:string,_section:string,init:RequestInit)=>{assert.ok(init.signal instanceof AbortSignal);reads++;return section;}},sessions:{getSessionConfiguration:async()=>({version,revision}),getSession:async()=>({status:'completed'}),updateSessionConfiguration:async(_id:string,value:any)=>{applied.push(value);version=value.version;revision++;return{version,revision};}}} as unknown as BladeClient);
    let configured=false;
    const configuration=runtime.ensureConfiguration(conversation).then(value=>{configured=value;});
    const first=runtime.prepareConnectorGuide(conversation),second=runtime.prepareConnectorGuide(conversation);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(configured,true);assert.equal(reads,1);assert.equal(wakes,0);
    assert.ok(!JSON.stringify(applied).includes('独立准备的内容'));
    finish({content:'独立准备的内容',description:'飞书'});
    assert.deepEqual(await Promise.all([first,second]),[true,true]);await configuration;
    assert.equal(wakes,1);assert.equal(runtime.connectorGuideReady(conversation),true);
    await runtime.ensureConfiguration(conversation);
    assert.match(JSON.stringify(applied.at(-1)),/独立准备的内容/);assert.equal(reads,1);
  }finally{finish({content:'',description:''});runtime.dispose();s.close();}
});

test('说明书超时发出取消，保留 pending 后可重试；关闭时取消在途请求',async(context)=>{
  const s=setup();const runtime=new BladeRuntime(s.store,s.config,()=>{});
  context.mock.timers.enable({apis:['Date','setTimeout']});
  try{
    const guide=connected(s.store);const conversation=s.store.main('alice');const signals:AbortSignal[]=[];
    runtime.client=()=>({connectors:{guide:(_name:string,_section:string,init:RequestInit)=>{signals.push(init.signal!);return new Promise(()=>{});}}} as unknown as BladeClient);
    const first=runtime.prepareConnectorGuide(conversation);
    assert.equal(signals.length,1);context.mock.timers.tick(1500);
    assert.equal(await first,false);assert.equal(signals[0].aborted,true);
    assert.equal(connectorGuide(s.store,'alice')?.pending_id,guide.pending_id);
    assert.match(runtime.connectorGuideError('alice')!,/已保留/);
    context.mock.timers.tick(30000);
    const retry=runtime.prepareConnectorGuide(conversation);assert.equal(signals.length,2);
    runtime.dispose();assert.equal(await retry,false);assert.equal(signals[1].aborted,true);
    assert.equal(connectorGuide(s.store,'alice')?.pending_id,guide.pending_id);
  }finally{runtime.dispose();s.close();}
});

test('多 tick 悬挂超时后在冷却期不重读，退避翻倍并有上限，身份变化和重新设置立即重试',async(context)=>{
  const s=setup();const engine=new Engine(s.store,s.config); offlineActionOrigins(engine);engine.wake=()=>{};
  context.mock.timers.enable({apis:['Date','setTimeout']});
  try{
    connected(s.store);const main=s.store.main('alice');
    s.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-main',main.id);
    const conversation=s.store.conversation(main.id)!;let reads=0;
    engine.blade.client=()=>({connectors:{guide:()=>{reads++;return new Promise(()=>{});},read:async()=>({connection:{status:'connected'}})}} as unknown as BladeClient);
    engine.blade.connect=async()=>({getState:()=>({status:'completed',isStreaming:false,messages:[],queue:{items:[]}})} as never);
    engine.blade.ensureConfiguration=async()=>true;engine.questions.sync=()=>{};
    (engine as any).settleLedger=async()=>{};
    const process=()=> (engine as any).process(conversation) as Promise<void>;
    const timeout=async()=>{const pending=engine.blade.prepareConnectorGuide(conversation);context.mock.timers.tick(1500);assert.equal(await pending,false);};
    await process();assert.equal(reads,1);await timeout();
    for(let tick=0;tick<4;tick++){context.mock.timers.tick(3000);await process();}
    assert.equal(reads,1,'冷却期内重复 process 不产生新读取');
    context.mock.timers.tick(18000);await process();assert.equal(reads,2);await timeout();
    // Subsequent failures back off 60,120,240,480 seconds, then cap at ten minutes.
    for(const delay of [60000,120000,240000,480000,600000,600000]){
      const before:number=reads;context.mock.timers.tick(delay-1);await process();assert.equal(reads,before);
      context.mock.timers.tick(1);await process();assert.equal(reads,before+1);await timeout();
    }
    const before:number=reads;
    observeConnector(s.store,'alice',FEISHU,false);observeConnector(s.store,'alice',FEISHU,true);
    await process();assert.equal(reads,before+1,'连接观察修订变化立即重试');await timeout();
    const caller=createRouter(engine).createCaller({owner:'alice',engine});
    await caller.restartConnectorGuide({name:FEISHU});await process();
    assert.equal(reads,before+2,'显式重新设置立即重试');await timeout();
    engine.blade.retryConfiguration(conversation.id);await process();
    assert.equal(reads,before+3,'显式配置重试立即重读');await timeout();
  }finally{await engine.drain();engine.close();s.close();}
});

for (const columns of [['actor','source'],['actor'],['source']] as string[][]) test(`子账号与规则存储列迁移可同时升级并重开：缺少 ${columns.join('/')}`,()=>{
  const s=setup();
  try {
    const login=s.store.login('alice');
    const guide=connected(s.store);
    const rule=s.store.addRule('alice','保留我的规则',FEISHU);
    if(columns.includes('actor')) s.store.db.exec('ALTER TABLE logins DROP COLUMN actor');
    if(columns.includes('source')) s.store.db.exec('ALTER TABLE rules DROP COLUMN source');
    for(let i=0;i<2;i++){
      const reopened=new Store(s.directory,{baUrl:TEST_BA_URL});
      try {
        assert.equal(reopened.authenticate(login),'alice');
        assert.equal(reopened.loginActor(login),'alice');
        assert.equal(reopened.rules('alice')[0].id,rule.id);
        assert.equal(reopened.rules('alice')[0].source,columns.includes('source')?null:FEISHU);
        assert.equal(connectorGuide(reopened,'alice')?.pending_id,guide.pending_id);
        assert.equal(connectorGuide(reopened,'bob'),undefined);
        const childLogin=reopened.login('bob','alice');
        assert.equal(reopened.authenticate(childLogin),'bob');
        assert.equal(reopened.loginActor(childLogin),'alice');
      }finally{reopened.close();}
    }
  }finally{s.close();}
});
