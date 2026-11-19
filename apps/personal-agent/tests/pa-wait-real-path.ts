// Driven by tests/test_pa_wait_real_path.py against the real public Go fixture.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

const [baseUrl, directory, workspace] = process.argv.slice(2);
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
let store = new Store(directory, config);
store.saveUser({ id: 'u', name: 'User', avatar: null }, 'fixture');
let engine = new Engine(store, config);
engine.wake = () => {};
engine.prepareMain = () => {};
// This fixture owns provisioning; all send/stop/read/provider operations remain real.
engine.blade.ensureConfiguration = async () => true;
engine.modelSettings.sendOptions = async () => ({});
const main = store.main('u');
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", main.id);
const current = () => store.conversation(main.id)!;
const meta = join(workspace, '.resource-meta', 'pa-wait01');
mkdirSync(meta, { recursive: true });
const route = store.providerRoute('u');
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
const caller = createRouter(engine).createCaller({ owner: 'u', engine });
const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(current());
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 20000;
  while (!await check()) {
    assert.ok(Date.now() < end, `timeout: ${label}; debug=${JSON.stringify(store.all('SELECT * FROM debug LIMIT 10'))}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
try {
  const session = await engine.blade.connect(main.id);
  // Recover the complete accepted handoff after losing only PA's ACK. The BA
  // queue really is paused; recovery must resume it without a manual resume.
  assert.ok((await fetch(`${baseUrl}/fixture/pause?session_id=pa-wait01`, { method: 'POST' })).ok);
  const sendBeforeLostAck = session.send.bind(session);
  session.send = async (content, options = {}) => { const request = {content, options, requestId:options.requestId!};
    const accepted = await sendBeforeLostAck(content, options);
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.queueStatus, 'pending');
    return { requestId: request.requestId, status: 'unknown' };
  };
  await caller.send({ requestId: crypto.randomUUID(), content: 'recover-lost-user-ack', attachments: [] });
  await assert.rejects(processMain(), /未知|确认/);
  session.send = sendBeforeLostAck;
  const ackCommand = store.get<{ id: string; payload: string }>("SELECT id,payload FROM commands WHERE kind='user' ORDER BY rowid DESC LIMIT 1")!;
  const ackPrepared = JSON.parse(ackCommand.payload).prepared;
  await processMain();
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('recover-lost-user-ack')), 'accepted recovery resumes queue and publishes');
  await until(async () => {
    await processMain();
    return store.ledger.run(ackCommand.id)!.status === 'completed';
  }, 'lost ACK original execution completes');
  await until(() => !session.getState().isStreaming && session.getState().status !== 'running', 'lost ACK live state settles');
  const ackFacts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  assert.equal(ackFacts.entries.filter((e: any) => e.kind === 'message' && e.message?.role === 'user' && e.client_request_id === ackPrepared.requestId).length, 1);
  assert.equal((await session.getDelivery(ackPrepared.requestId)).queueStatus, 'consumed');
  assert.equal(session.getState().queue.paused, false);
  console.log('REAL_ACK_LOSS_RECOVERED', JSON.stringify({ commandId: ackCommand.id, requestId: ackPrepared.requestId, run: store.ledger.run(ackCommand.id), publications: store.all('SELECT command_id,message_id FROM activity_publications WHERE command_id=?', ackCommand.id) }));
  await caller.send({ requestId: crypto.randomUUID(), content: 'ask', attachments: [] });
  await processMain();
  await until(() => session.getState().status === 'waiting_for_input', 'native question');
  await engine.questions.sync(current(), session);
  const card = store.messages('u').find(m => m.askUserQuestion)!;
  assert.ok(card);
  const command = store.command('u', main.id, 'instruction', { content: 'organization-event' });
  await processMain(); // Actual public SDK stop, not a mocked ACK or state mutation.
  await until(async () => { const facts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json(); return facts.entries.some((e: any) => e.kind === 'run_end' && e.status === 'interrupted'); }, 'BA queue releases native wait with durable terminal');
  assert.equal(store.question('u', card.id)?.status, 'waiting');
  await processMain();
  await until(async () => { await processMain(); return store.messages('u').some(m => m.content.includes('organization-event') && m.role === 'assistant'); }, 'runner -> app RPC -> PA persistent message');
  const payload = JSON.parse(store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', command)!.payload);
  await until(async () => (await session.getDelivery(payload.prepared.requestId)).queueStatus === 'consumed', 'durable event request consumed');
  const receipt = await session.getDelivery(payload.prepared.requestId);
  assert.equal(receipt.queueStatus, 'consumed');
  const facts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  assert.ok(facts.entries.some((e: any) => e.kind === 'run_end' && e.status === 'interrupted'));
  assert.ok(facts.entries.some((e: any) => e.kind === 'message' && e.input_request_id === payload.prepared.requestId));
  assert.equal(facts.entries.some((e: any) => e.kind === 'ask_user_answer'), false);
  assert.equal(store.question('u', card.id)?.status, 'waiting');
  await until(() => !session.getState().isStreaming, 'event execution ends');
  await caller.send({ requestId: crypto.randomUUID(), content: 'next-input', attachments: [] });
  await processMain();
  await until(() => store.messages('u').some(m => m.content.includes('next-input') && m.role === 'assistant'), 'next input remains usable');
  await caller.answerQuestion({ messageId: card.id, answer: { selections: { 0: [0] }, custom: {} } });
  await processMain(); // Old card is answered as an explicitly referenced follow-up.
  await processMain();
  await until(async () => { await processMain(); return store.question('u', card.id)?.status === 'answered'; }, 'old question can still be answered by its actual consumed request');
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('Continue?') && m.content.includes('Yes')), 'old answer consumed and published');
  await until(() => !session.getState().isStreaming, 'answer execution ends');
  await until(async () => {
    await processMain();
    return !store.get("SELECT command_id FROM activity_runs WHERE conversation_id=? AND status IN ('pending','running')", main.id);
  }, 'previous durable executions settled');
  // Reproduce the observed durable sent/pending + missing receipt against the
  // local BA fixture only. This fault injection does not explain preview's loss.
  assert.ok((await fetch(`${baseUrl}/fixture/pause?session_id=pa-wait01`, { method: 'POST' })).ok);
  // Old unrelated input identities must not block reliable absence for this request.
  const journal = join(workspace, 'pa-wait01', '.blade', 'history', 'session.jsonl');
  appendFileSync(journal, JSON.stringify({ kind: 'message', id: 'legacy-user-without-run', activate_branch: false, message: { role: 'user', content: 'old unrelated input' } }) + '\n');
  const missing = store.command('u', main.id, 'result', { content: 'recover-original-result' });
  await processMain();
  const originalPrepared = JSON.parse(store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', missing)!.payload).prepared;
  assert.equal(store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', missing)!.status, 'sent');
  // Accepted input lives in BA's durable queue. PA does not turn a missing
  // delivery snapshot into a new local retry/admission lifecycle.
  await processMain();
  assert.equal(store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', missing)!.status, 'sent');
  assert.deepEqual(JSON.parse(store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', missing)!.payload).prepared, originalPrepared);
  assert.ok((await session.resumeQueue()).ok);
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('recover-original-result')), 'recovered original reaches real runner and PA publication');
  await until(async () => { await processMain(); return store.ledger.run(missing)!.status === 'completed'; }, 'recovered original durable execution ends');
  await until(() => !session.getState().isStreaming && session.getState().status !== 'running', 'recovered execution live state settles');
  const recoveredFacts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  assert.equal(recoveredFacts.entries.filter((e: any) => e.kind === 'message' && e.message?.role === 'user' && e.client_request_id === originalPrepared.requestId).length, 1, 'original request is consumed once');
  // Hide the consumed original on a rewind branch, remove only its receipt,
  // and restart PA's durable identity reconciliation. The root journal remains.
  const originalUser = recoveredFacts.entries.find((e: any) => e.kind === 'message' && e.message?.role === 'user' && e.client_request_id === originalPrepared.requestId);
  const beforeOriginal = originalUser.parent_id;
  assert.ok(beforeOriginal);
  appendFileSync(journal, JSON.stringify({ kind: 'rewind_marker', target_id: beforeOriginal }) + '\n');
  const receiptDB = new DatabaseSync(join(workspace, '.sessions.db'));
  try {
    receiptDB.prepare('DELETE FROM prepared_chat_requests WHERE session_id=? AND client_request_id=?').run('pa-wait01', originalPrepared.requestId);
    receiptDB.prepare('DELETE FROM queued_chat_messages WHERE session_id=? AND client_request_id=?').run('pa-wait01', originalPrepared.requestId);
  } finally { receiptDB.close(); }
  store.run("UPDATE activity_runs SET execution_id=NULL,status='pending' WHERE command_id=?", missing);
  const activeHistory = await engine.blade.client('u').json<any[]>('GET', '/api/sessions/pa-wait01/messages');
  assert.equal(activeHistory.some(e => e.client_request_id === originalPrepared.requestId), false);
  const evidence = await engine.blade.client('u').sessions.getRequestEvidence('pa-wait01', originalPrepared.requestId);
  assert.equal(evidence.status, 'consumed');
  let duplicateSends = 0;
  const priorSend = session.send.bind(session);
  session.send = async (content, options = {}) => { const request = {content, options, requestId:options.requestId!}; if (request.requestId === originalPrepared.requestId) duplicateSends++; return priorSend(content, options); };
  await processMain();
  assert.equal(store.ledger.run(missing)!.execution_id, originalUser.input_run_id);
  assert.equal(store.ledger.run(missing)!.status, 'completed');
  assert.equal(duplicateSends, 0);
  assert.ok(store.get('SELECT message_id FROM activity_publications WHERE command_id=?', missing));
  session.send = priorSend;
  console.log('REAL_REQUEST_EVIDENCE', JSON.stringify({ requestId: originalPrepared.requestId, evidence, duplicateSends, run: store.ledger.run(missing) }));
  // A genuine BA queue acceptance with a lost PA ACK: cancel only the original
  // unstarted queue item via the same router used by the UI, then continue.
  assert.ok((await fetch(`${baseUrl}/fixture/pause?session_id=pa-wait01`, { method: 'POST' })).ok);
  const originalSend = session.send.bind(session);
  session.send = async (content, options = {}) => { const request = {content, options, requestId:options.requestId!};
    const accepted = await originalSend(content, options);
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.queueStatus, 'pending');
    return { requestId: request.requestId, status: 'unknown' };
  };
  const cancelledCommand = store.command('u', main.id, 'result', { content: 'cancel-unstarted-result' });
  await assert.rejects(processMain(), /未知|确认/);
  session.send = originalSend;
  const frozen = JSON.parse(store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', cancelledCommand)!.payload).prepared;
  const activityId = store.ledger.run(cancelledCommand)!.activity_id;
  assert.equal(engine.snapshot('u').conversations.find(c => c.id === main.id)!.deliveryCommandId, cancelledCommand);
  await caller.cancelPendingDelivery({ conversationId: main.id, commandId: cancelledCommand });
  const cancelledReceipt = await session.getDelivery(frozen.requestId);
  assert.equal(cancelledReceipt.queueStatus, 'cancelled');
  assert.equal(store.ledger.run(cancelledCommand)!.activity_id, activityId);
  assert.match(store.ledger.run(cancelledCommand)!.output, /你已取消/);
  const reopened = new Store(directory, config);
  try { assert.equal(reopened.get<{ status: string }>('SELECT status FROM commands WHERE id=?', cancelledCommand)!.status, 'cancelled'); }
  finally { reopened.close(); }
  const afterCancel = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  assert.equal(afterCancel.entries.some((e: any) => e.input_request_id === frozen.requestId || e.client_request_id === frozen.requestId), false);
  await caller.send({ requestId: crypto.randomUUID(), content: 'after-cancel-input', attachments: [] });
  await processMain(); // The existing user path resumes the real paused BA queue.
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('after-cancel-input')), 'next input after cancellation is consumed and published');
  await until(() => !session.getState().isStreaming, 'post cancellation execution ends');
  await processMain();
  assert.equal(store.get<{ status: string }>('SELECT status FROM commands WHERE id=?', cancelledCommand)!.status, 'cancelled');
  console.log(JSON.stringify({ eventRequestId: payload.prepared.requestId, receipt, cancelledCommand, cancelledRequestId: frozen.requestId, cancelledReceipt, activityId, recoveredRequestId: originalPrepared.requestId, recoveredRun: store.ledger.run(missing), published: store.all('SELECT command_id,message_id FROM activity_publications') }));
  // Cancel reaches BA after the original request has been claimed/consumed.
  // Retain its identity across a PA restart, settle that execution, then accept
  // a new input without stopping whichever execution happens to be current.
  await until(async()=>{await processMain();return !session.getState().isStreaming;},'before cancel race');
  assert.ok((await fetch(`${baseUrl}/fixture/pause?session_id=pa-wait01`,{method:'POST'})).ok);
  const racing=store.command('u',main.id,'result',{content:'cancel-race-original'});
  const sendBeforeRace=session.send.bind(session);
  session.send=async(content,options={})=>{const accepted=await sendBeforeRace(content,options);return options.requestId===racing?{requestId:racing,status:'unknown'}:accepted;};
  await assert.rejects(processMain(),/未知|确认/);session.send=sendBeforeRace;
  const cancelBeforeRace=session.cancelQueuedMessage.bind(session);
  session.cancelQueuedMessage=async(item,version)=>{
    assert.ok((await session.resumeQueue()).ok);
    await until(async()=> (await session.getDelivery(racing)).queueStatus==='consumed','BA consumes before cancellation version check');
    return cancelBeforeRace(item,version);
  };
  await assert.rejects(caller.cancelPendingDelivery({conversationId:main.id,commandId:racing}),/取消/);
  session.cancelQueuedMessage=cancelBeforeRace;
  assert.ok(JSON.parse(store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',racing)!.payload).deliveryCancelRequested);
  const raceReceipt=await session.getDelivery(racing);assert.ok(raceReceipt.executionId);
  await until(async()=>!!await engine.blade.client('u').sessions.getRunResult('pa-wait01',raceReceipt.executionId!),'original execution reaches durable terminal');
  engine.close();store.close();
  store=new Store(directory,config);engine=new Engine(store,config);engine.wake=()=>{};engine.prepareMain=()=>{};engine.blade.ensureConfiguration=async()=>true;engine.modelSettings.sendOptions=async()=>({});
  await processMain();
  assert.equal(store.ledger.run(racing)!.execution_id,raceReceipt.executionId);assert.equal(store.ledger.run(racing)!.status,'completed');
  assert.equal(JSON.parse(store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',racing)!.payload).deliveryCancelRequested,undefined);
  const afterRace=createRouter(engine).createCaller({owner:'u',engine});
  await afterRace.send({requestId:crypto.randomUUID(),content:'after-cancel-race-next',attachments:[]});await processMain();
  await until(async()=>{await processMain();return store.messages('u').some(m=>m.role==='assistant'&&m.content.includes('after-cancel-race-next'));},'restart after failed cancel still consumes and publishes next input');
  console.log('REAL_CANCEL_CLAIM_RESTART',JSON.stringify({requestId:racing,executionId:raceReceipt.executionId,run:store.ledger.run(racing),cancelDiagnostic:store.all("SELECT kind,data FROM debug WHERE kind='cancel_already_started'")}));

} finally { engine.close(); store.close(); }
