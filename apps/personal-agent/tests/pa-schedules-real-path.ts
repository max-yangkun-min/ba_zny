// Real SQLite -> SDK -> public Go queue/runner/history -> PA tool RPC.
// The surrounding Python fixture supplies a fixed model and sandbox preparation.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';
const [baseUrl,directory,workspace]=process.argv.slice(2);
const config=testConfig({dataDir:directory,baUrl:baseUrl});
let store=new Store(directory,config);
store.saveUser({id:'u',name:'User',avatar:null},'fixture');
const main=store.main('u');store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?",main.id);
const meta=join(workspace,'.resource-meta','pa-wait01');mkdirSync(meta,{recursive:true});
const route = store.providerRoute('u');
writeFileSync(join(meta,'mcp-sources.json'),JSON.stringify([{id:'personal-assistant',url:`blade-rpc://${route.providerId}`,include_tools:['send_user_message']}]));
writeFileSync(join(meta,'mcp-credentials.json'),JSON.stringify({'personal-assistant':route.capability}));
function connect(){const e=new Engine(store,config);e.wake=()=>{};e.prepareMain=()=>{};e.blade.ensureConfiguration=async()=>true;e.modelSettings.sendOptions=async()=>({});return e;}
let engine=connect();
const processMain=()=> (engine as unknown as {process(c:typeof main):Promise<void>}).process(store.conversation(main.id)!);
async function until(check:()=>boolean|Promise<boolean>,label:string){const deadline=Date.now()+20000;while(!await check()){assert.ok(Date.now()<deadline,label);await new Promise(r=>setTimeout(r,20));}}
try{
  engine.attention.save('u',{quietStart:'00:00',quietEnd:'00:00'});
  const start=new Date(Date.now()-120000),at=new Date(Date.now()-60000);
  const schedule=engine.schedules.create('u',{title:'定时核对',instruction:'scheduled-real-marker',dueAt:at.toISOString()},start);
  await engine.schedules.tick(new Date());await engine.schedules.wait();
  const run=engine.schedules.runs('u',schedule.id)[0];assert.ok(run.command_id);
  const before=store.messages('u');assert.equal(before.length,1);assert.equal(before[0].scheduleRun!.runs[0].status,'running');
  const recordId=before[0].id;
  await processMain();
  await until(()=>store.messages('u').some(m=>m.content.includes('scheduled-real-marker')),'runner tool durably publishes scheduled result');
  await until(async()=>{await processMain();return store.ledger.run(run.command_id!)?.status==='completed';},'specific scheduled command reaches terminal');
  const prepared=JSON.parse(store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',run.command_id!)!.payload).prepared;
  const client=engine.blade.client('u');const session=await engine.blade.connect(main.id);
  await until(async()=>{const receipt=await session.getDelivery(prepared.requestId);return receipt.queueStatus==='consumed'&&!!receipt.executionId&&!!await client.sessions.getRunResult('pa-wait01',receipt.executionId);},'scheduled input durable consumption and result');
  const receipt=await session.getDelivery(prepared.requestId);assert.equal(receipt.queueStatus,'consumed');assert.ok(receipt.executionId);assert.ok(await client.sessions.getRunResult('pa-wait01',receipt.executionId!));
  const published=store.all<{command_id:string}>('SELECT command_id FROM activity_publications WHERE owner=\'u\'');assert.ok(published.some(p=>p.command_id===run.command_id));
  const completed=store.messages('u');assert.equal(completed[0].id,recordId);assert.equal(completed[0].scheduleRun!.runs[0].status,'completed');
  engine.close();store.close();store=new Store(directory,config);engine=connect();
  assert.deepEqual(store.messages('u'),completed,'restart/history use the same durable projection');
  const caller=createRouter(engine).createCaller({owner:'u',engine});
  assert.deepEqual(await caller.history({before:Number.MAX_SAFE_INTEGER}),completed);
  await until(async()=>{const current=await engine.blade.connect(main.id);return !current.getState().isStreaming&&current.getState().status!=='running';},'live runtime settles');
  const questionStart=new Date(Date.now()-120000),questionAt=new Date(Date.now()-60000);
  const questionSchedule=engine.schedules.create('u',{title:'定时确认',instruction:'ask-twice',dueAt:questionAt.toISOString()},questionStart);
  await engine.schedules.tick(new Date());await engine.schedules.wait();
  const questionRun=engine.schedules.runs('u',questionSchedule.id)[0];await processMain();
  const questionSession=await engine.blade.connect(main.id);
  await until(()=>questionSession.getState().status==='waiting_for_input','scheduled execution asks a native question');
  await engine.questions.sync(store.conversation(main.id)!,questionSession);
  const card=store.messages('u').find(message=>message.askUserQuestion)!;assert.ok(card);
  await caller.answerQuestion({messageId:card.id,answer:{selections:{0:[0]},custom:{}}});await processMain();
  let answer=store.get<{id:string}>("SELECT id FROM commands WHERE kind='answer' ORDER BY rowid DESC LIMIT 1")!;
  assert.equal(store.get<{schedule_run_id:string}>('SELECT schedule_run_id FROM activity_runs WHERE command_id=?',answer.id)!.schedule_run_id,questionRun.id,'native answer keeps the exact schedule run');
  const firstAnswer=answer.id;
  await until(async()=>{await processMain();return store.messages('u').some(message=>message.askUserQuestion?.status==='waiting'&&message.id!==card.id);},'answer execution publishes a second native question');
  const secondCard=store.messages('u').find(message=>message.askUserQuestion?.status==='waiting'&&message.id!==card.id)!;
  assert.notEqual(secondCard.askUserQuestion!.toolCallId,card.askUserQuestion!.toolCallId);
  assert.equal((await engine.questions.publicationSource('u',store.conversation(main.id)!,secondCard.askUserQuestion!.toolCallId)).commandId,firstAnswer,'second question belongs to the first answer request');
  await caller.answerQuestion({messageId:secondCard.id,answer:{selections:{0:[0]},custom:{}}});await processMain();
  answer=store.get<{id:string}>("SELECT id FROM commands WHERE kind='answer' ORDER BY rowid DESC LIMIT 1")!;
  assert.notEqual(answer.id,firstAnswer);
  for(const id of [firstAnswer,answer.id])assert.equal(store.ledger.run(id)!.request_id,id,'both answer IDs are registered before delivery');
  await until(async()=>{await processMain();return store.ledger.run(answer.id)?.status==='completed';},'scheduled second answer durable terminal result');
  assert.equal(store.ledger.run(firstAnswer)!.status,'resumed');
  assert.equal(store.question('u',card.id)!.status,'answered');assert.equal(store.question('u',secondCard.id)!.status,'answered');

  assert.equal(store.scheduleRun('u',questionRun.id).status,'completed','resumed root is settled by the actual answer execution');
  const answerPublications=store.all<{command_id:string}>('SELECT command_id FROM activity_publications WHERE command_id=?',answer.id);assert.ok(answerPublications.length);
  assert.ok(engine.schedules.execution('u',questionRun.id).output);
  await until(()=>!questionSession.getState().isStreaming&&questionSession.getState().status!=='running','answer runtime settles');
  const next=crypto.randomUUID();await caller.send({requestId:next,content:'next-schedule-user-marker',attachments:[]});await processMain();
  const nextCommand=store.get<{id:string}>('SELECT id FROM commands WHERE json_extract(payload,\'$.messageId\')=?',next)!;
  await until(async()=>{await processMain();return store.messages('u').some(m=>m.role==='assistant'&&m.content.includes('next-schedule-user-marker'))&&store.ledger.run(nextCommand.id)?.status==='completed';},'next user input consumed, publishes and terminates');
  assert.equal(store.get<{schedule_run_id:string|null}>('SELECT schedule_run_id FROM activity_runs WHERE command_id=?',nextCommand.id)!.schedule_run_id,null);
  console.log('REAL_SCHEDULE_PATH',JSON.stringify({scheduleId:schedule.id,runId:run.id,commandId:run.command_id,requestId:prepared.requestId,executionId:receipt.executionId,recordId,nextCommand:nextCommand.id,questionRunId:questionRun.id,answerCommand:answer.id,answerPublications,publications:published}));
}finally{engine.close();store.close();}
