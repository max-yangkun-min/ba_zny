// Driven through the public Go gateway by tests/test_pa_wait_real_path.py.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

const [baseUrl, directory, workspace] = process.argv.slice(2);
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
const store = new Store(directory, config);
store.saveUser({ id: 'u', name: 'User', avatar: null }, 'fixture');
const main = store.main('u');
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", main.id);
const meta = join(workspace, '.resource-meta', 'pa-wait01');
mkdirSync(meta, { recursive: true });
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'pa', url: `blade-rpc://${main.id}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ pa: store.decrypt(main.capability) }));
function connectEngine() {
  const engine = new Engine(store, config);
  engine.wake = () => {};
  engine.prepareMain = () => {};
  // Only provisioning/settings and the scripted model are fixtures.
  engine.blade.ensureConfiguration = async () => true;
  engine.modelSettings.sendOptions = async () => ({});
  return engine;
}
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 20000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, label);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
let engine = connectEngine();
try {
  const session = await engine.blade.connect(main.id);
  const caller = createRouter(engine).createCaller({ owner: 'u', engine });
  const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(main.id)!);
  const goal = engine.goals.create('u', {title:'环境验收目标', description:'初始目标'}, {actor:'main',origin:'ai',conversationId:main.id}, '后端创建目标');
  await caller.goals.setStatus({id:goal.id, status:'paused'});
  const data = store.modData.create('u', '采购清单');
  const component = store.mods.saveComponent('u', {name:'清单',view:'()=>({html:"清单"})',stateFormat:'1',dataFormat:'1',actions:{add:{write:true,description:'添加',code:'({args})=>({changes:[{op:"put",collection:"items",key:args.key,value:args}]})'}}});
  const instance = {id:crypto.randomUUID(),component:component.id,version:1,title:'采购清单',config:{},dataSource:data.id};
  const mod = store.mods.create('u',{name:'采购',layout:'columns',theme:'light',instances:[instance]});
  const binding = {modId:mod.id,revision:1,instanceId:instance.id};
  await caller.modInvoke({binding,action:'add',args:{key:'milk',name:'牛奶'},requestId:crypto.randomUUID()});
  assert.equal(store.all('SELECT * FROM commands').length, 0, 'business changes do not start an execution');
  const firstId = crypto.randomUUID();
  await caller.send({requestId:firstId,content:'按照我刚才的调整，继续处理',page:'goals',mod:{id:mod.id,revision:1,states:{}},attachments:[]});
  const originalSend = session.sendPrepared.bind(session);
  let sentRequest: any;
  session.sendPrepared = async request => {
    sentRequest = JSON.parse(JSON.stringify(request));
    await originalSend(request); // Real transport succeeds, its response is deliberately lost.
    return {requestId:request.requestId,status:'unknown'};
  };
  await assert.rejects(processMain(), /未知|确认/);
  session.sendPrepared = originalSend;
  const first = store.get<any>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?",firstId)!;
  const frozen = JSON.parse(first.payload);
  assert.equal(frozen.environmentBatch.scope, `pa:u:${main.id}`);
  assert.equal(frozen.prepared.options.contextAttachments.find((item:any)=>item.id==='pa:input-interface').data.page, 'goals');
  assert.match(JSON.stringify(frozen.environmentBatch), /牛奶/);
  assert.match(JSON.stringify(frozen.environmentBatch), /用户在目标页/);
  assert.match(JSON.stringify(frozen.environmentBatch), /智能体在后端/);
  await caller.modInvoke({binding,action:'add',args:{key:'bread',name:'面包'},requestId:crypto.randomUUID()});
  engine.deliveries.retry(main.id);
  await processMain();
  assert.deepEqual(JSON.parse(store.get<any>('SELECT payload FROM commands WHERE id=?',first.id)!.payload).prepared, sentRequest);
  const executions: string[] = [];
  async function finish(request: any, commandId: string, marker: string) {
    await until(() => store.messages('u').some(message => message.role === 'assistant' && message.content.includes(marker)), 'runner -> PA tool -> persistent timeline');
    await until(async () => {
      const receipt = await session.getDelivery(request.requestId);
      return receipt.queueStatus === 'consumed' && !!receipt.executionId && !!await engine.blade.client('u').sessions.getRunResult('pa-wait01', receipt.executionId);
    }, 'specific input consumed and durable execution terminal');
    await processMain();
    const run = store.ledger.run(commandId)!;
    assert.equal(run.status,'completed');
    assert.ok(run.execution_id);
    executions.push(run.execution_id!);
  }
  await finish(frozen.prepared,first.id,'按照我刚才的调整');
  assert.doesNotMatch(JSON.stringify(frozen.environmentBatch), /面包/, 'later changes cannot mutate the frozen batch');
  const nextId = crypto.randomUUID();
  await caller.send({requestId:nextId,content:'next-environment-input',page:'chat',attachments:[]});
  await processMain();
  const next = store.get<any>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?",nextId)!;
  const nextPayload = JSON.parse(next.payload);
  assert.equal(nextPayload.environmentBatch.changes.after, frozen.environmentBatch.changes.through);
  const changes = nextPayload.environmentBatch.sources.find((item:any)=>item.id==='pa:ui-events').content;
  assert.match(changes,/面包/); assert.doesNotMatch(changes,/牛奶/);
  await finish(nextPayload.prepared,next.id,'next-environment-input');
  const askId = crypto.randomUUID();
  await caller.send({requestId:askId,content:'ask',attachments:[]});
  await processMain();
  await until(()=>session.getState().status==='waiting_for_input','native question admitted');
  engine.questions.sync(store.conversation(main.id)!, session);
  const card = store.messages('u').find(message=>message.askUserQuestion)!;
  assert.ok(card);
  await caller.modInvoke({binding,action:'add',args:{key:'yogurt',name:'酸奶'},requestId:crypto.randomUUID()});
  await caller.answerQuestion({messageId:card.id,answer:{selections:{0:[0]},custom:{}}});
  await processMain();
  const answer = store.get<any>("SELECT * FROM commands WHERE kind='answer' ORDER BY rowid DESC LIMIT 1")!;
  assert.equal(JSON.parse(answer.payload).environmentBatch,undefined,'native answers never collect a new environment');
  assert.equal(JSON.parse(answer.payload).contextAttachments.some((item:any)=>item.id==='pa:ui-events'),false);
  await until(async()=>{
    const executionId = await engine.questions.executionId(answer);
    return !!executionId && !!await engine.blade.client('u').sessions.getRunResult('pa-wait01',executionId);
  },'native answer execution has durable terminal result');
  await processMain();
  assert.equal(store.question('u',card.id)?.status,'answered');
  assert.equal(store.ledger.run(answer.id)?.status,'completed');
  const afterAnswerFacts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  assert.equal(afterAnswerFacts.entries.some((entry:any)=>entry.kind==='context'&&JSON.stringify(entry).includes('酸奶')),false,'answer resume does not read new environment');
  const finalId = crypto.randomUUID();
  await caller.send({requestId:finalId,content:'after-native-answer',attachments:[]});
  await processMain();
  const final = store.get<any>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?",finalId)!;
  const finalPayload = JSON.parse(final.payload);
  assert.match(JSON.stringify(finalPayload.environmentBatch),/酸奶/,'next user input still sees changes recorded during native wait');
  await finish(finalPayload.prepared,final.id,'after-native-answer');
  const facts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  const entries = facts.entries;
  const inputs = entries.filter((entry:any)=>entry.kind==='message' && entry.message?.role==='user' && entry.client_request_id===frozen.prepared.requestId);
  assert.equal(inputs.length,1,'retry consumes the durable input once');
  const contexts = entries.filter((entry:any)=>entry.kind==='context' && entry.source?.key==='pa:ui-events');
  assert.ok(contexts.some((entry:any)=>JSON.stringify(entry).includes('牛奶')),'real runner history projects frozen changes');
  assert.ok(contexts.some((entry:any)=>JSON.stringify(entry).includes('面包')),'next input projects remaining changes');
  assert.ok(store.messages('u').some(message=>message.role==='assistant' && message.content.includes('牛奶')),'scripted model saw the real projected context and published it through PA tool');
  assert.notEqual(executions[0],executions[1]);
  console.log(JSON.stringify({executions,requests:[frozen.prepared.requestId,nextPayload.prepared.requestId],batch:frozen.environmentBatch,nextBatch:nextPayload.environmentBatch,inputs,contexts,runs:store.all('SELECT * FROM activity_runs'),publications:store.messages('u').filter(message=>message.role==='assistant')}));
} finally { engine.close(); store.close(); }
