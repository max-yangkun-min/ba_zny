// Real public SDK -> SQL queue -> owner/runner -> application RPC -> PA SQLite.
// Model replies and sandbox provisioning are local controlled peers.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';
import { BladeClient } from '../../../web/packages/agent-client/src/blade-client.js';
import { LogCursor } from '../../../web/packages/agent-client/src/session/log-cursor.js';
import { ClientProjectionBuilder, type RawEvent } from '../../../web/packages/agent-client/src/shared/projection/index.js';

const statusObservers: Array<{ close(): void }> = [];
function observeStatus() {
  const client = new BladeClient({ baseUrl, token: 'fixture' });
  const cursor = new LogCursor();
  const observerId = statusObservers.length;
  const builder = new ClientProjectionBuilder();
  const turns = new Map<string, { status: string }>();
  client.socket().on('turn:events', batch => {
    if (batch.session_id !== 'pa-wait01') return;
    appendFileSync(join(directory, `status-${observerId}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...batch }) + '\n');
    const before = cursor.subscription();
    const delivery = cursor.consume(batch.events as RawEvent[]);
    const updates = builder.processBatch(delivery.events);
    for (const update of updates) {
      if (update.kind === 'upsert' && update.turn.kind === 'compaction') turns.set(update.turn.turn_id, update.turn);
    }
    appendFileSync(join(directory, `status-projection-${observerId}.jsonl`), JSON.stringify({ at: new Date().toISOString(), before, after: cursor.subscription(), accepted: delivery.events, updates, turns: [...turns] }) + '\n');
  });
  const release = client.hub.watchStatus('pa-wait01');
  const observer = { turns, close() { release(); client.hub.disconnect(); } };
  statusObservers.push(observer);
  return observer;
}

const [baseUrl, directory, workspace] = process.argv.slice(2);
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
const store = new Store(directory, config);
store.saveUser({ id: 'u', name: 'User', avatar: null }, 'fixture');
const engine = new Engine(store, config);
engine.wake = () => {};
engine.prepareMain = () => {};
engine.blade.ensureConfiguration = async () => true;
engine.modelSettings.sendOptions = async () => ({});
const main = store.main('u');
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", main.id);
const meta = join(workspace, '.resource-meta', 'pa-wait01');
mkdirSync(meta, { recursive: true });
const route = store.providerRoute('u');
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
const caller = createRouter(engine).createCaller({ owner: 'u', engine });
const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(main.id)!);
const facts = async (sid = 'pa-wait01') => (await (await fetch(`${baseUrl}/fixture/facts?session_id=${sid}`)).json()).entries as any[];
let diagnostics = () => ({} as unknown);
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 25000;
  while (!await check()) {
    assert.ok(Date.now() < end, `${label}: ${JSON.stringify(diagnostics())}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function configure(Preference: string, Version: string, Seed = false, SessionID = 'pa-wait01', Fail = false) {
  const response = await fetch(`${baseUrl}/fixture/economical/configure`, { method: 'POST', body: JSON.stringify({ SessionID, Preference, Version, Seed, Fail }) });
  assert.equal(response.status, 204, await response.text());
}
async function submit(content: string) {
  const request = crypto.randomUUID();
  await caller.send({ requestId: request, content, attachments: [] });
  await processMain();
  const command = store.get<{ id: string; payload: string }>("SELECT id,payload FROM commands WHERE json_extract(payload,'$.messageId')=?", request)!;
  return { commandId: command.id, requestId: JSON.parse(command.payload).prepared.requestId as string };
}
try {
  const statusObserver = observeStatus();
  const session = await engine.blade.connect(main.id);
  diagnostics = () => ({ status: session.getState().status, active: session.getState().activeCompaction, pending: session.getState().compactionPending, compactionTurns: session.getState().turns.filter(t => t.kind === 'compaction') });
  let lastState = '';
  session.subscribe(() => {
    const state = JSON.stringify(diagnostics());
    if (state !== lastState) { appendFileSync(join(directory, 'compaction-states.jsonl'), state + '\n'); lastState = state; }
  });
  session.on('turnUpdated', event => { if (event.turn.kind === 'compaction') appendFileSync(join(directory, 'compaction-live.jsonl'), JSON.stringify(event) + '\n'); });

  const terminal = async (requestId: string) => {
    const receipt = await session.getDelivery(requestId);
    return receipt.queueStatus === 'consumed' && !!receipt.executionId && !!await engine.blade.client('u').sessions.getRunResult('pa-wait01', receipt.executionId);
  };
  await configure('default', 'normal', true);
  const first = await submit('economical-default-input');
  await until(() => terminal(first.requestId), 'default input consumed and terminal');
  assert.equal((await facts()).filter(e => e.kind === 'compaction').length, 0);
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('economical-default-input')), 'default PA persistent publication');
  await processMain();
  assert.ok((await fetch(`${baseUrl}/fixture/hold`, { method: 'POST' })).ok);
  await configure('economical', 'idle-existing-context');
  await until(() => !!session.getState().activeCompaction, 'configuration alone starts idle compaction');
  const activeId = session.getState().activeCompaction!.compaction_id;
  await until(() => statusObserver.turns.get(`compaction:${activeId}`)?.status === 'streaming', `status subscription passes durable start through SDK projection: expected=${activeId} observer=${JSON.stringify([...statusObserver.turns])}`);
  const reconnectObserver = observeStatus();
  await until(() => reconnectObserver.turns.get(`compaction:${activeId}`)?.status === 'streaming', 'fresh status subscription replays active durable maintenance');
  assert.equal(await session.reloadHistory(), true, 'authoritative history reload during real summary');
  assert.equal(session.getState().activeCompaction?.compaction_id, activeId, 'real ongoing summary survives history replacement');
  const during = await submit('economical-input-during-compaction');
  assert.equal((await facts()).filter(e => e.kind === 'message' && e.message?.role === 'user' && e.client_request_id === during.requestId).length, 0);
  assert.ok((await fetch(`${baseUrl}/fixture/release`, { method: 'POST' })).ok);
  await until(() => terminal(during.requestId), 'queued input consumed after compaction and terminal');
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('economical-input-during-compaction')), 'queued input PA durable publication');
  await until(() => statusObserver.turns.get(`compaction:${activeId}`)?.status === 'completed' && reconnectObserver.turns.get(`compaction:${activeId}`)?.status === 'completed', `both status subscriptions observe durable terminal through SDK ${JSON.stringify([...statusObserver.turns])} / ${JSON.stringify([...reconnectObserver.turns])}`);
  const entries = await facts();
  assert.equal(entries.filter(e => e.kind === 'message' && e.message?.role === 'user' && e.client_request_id === during.requestId).length, 1);
  const compacted = entries.find(e => e.kind === 'compaction' && e.data?.summary_range && e.data.tokens_after < e.data.tokens_before);
  assert.ok(compacted, 'successful durable compaction record uses summary_range, not a status field');
  const maintenance = entries.find(e => e.kind === 'run_start' && e.run_spec?.start_reason === 'manual-compaction');
  assert.ok(entries.some(e => e.kind === 'run_end' && e.run_id === maintenance?.run_id && e.status === 'completed'));
  await processMain();
  assert.equal(store.ledger.run(during.commandId)?.status, 'completed');
  const next = await submit('economical-next-input');
  await until(() => terminal(next.requestId), 'next input terminal');
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('economical-next-input')), 'next PA persistent publication');
  assert.equal((await facts()).filter(e => e.kind === 'run_start' && e.economical_compaction).length, 1, 'low-context completions do not create empty maintenance executions');
  const growing = await submit('economic-grow-input');
  await until(() => terminal(growing.requestId), 'growing input consumed and terminal');
  await until(async () => (await facts()).filter(e => e.kind === 'compaction' && e.data?.summary_range).length === 2, 'economic finish enqueues the same maintenance path');
  const growingMaintenance = (await facts()).filter(e => e.kind === 'run_start' && e.economical_compaction).at(-1)!;
  await until(async () => {
    const state = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
    return !state.lease && state.entries.some((e: any) => e.kind === 'run_end' && e.run_id === growingMaintenance.run_id && e.status === 'completed');
  }, 'growing maintenance has durable terminal and releases the actual owner before next configuration');
  await configure('economical', 'controlled-summary-failure', true, 'pa-wait01', true);
  await until(async () => (await facts()).some(e => e.kind === 'compaction' && e.data?.status === 'failed'), 'summary failure has a durable terminal');
  await until(async () => (await facts()).some(e => e.kind === 'run_end' && e.economical_compaction && e.status === 'failed'), 'failed maintenance execution terminal');
  assert.equal(await session.reloadHistory(), true);
  assert.equal(session.getState().activeCompaction, null, 'failed summary does not leave a live guard');
  const afterFailure = await submit('economical-next-after-summary-failure');
  await until(() => terminal(afterFailure.requestId), 'next input after summary failure consumed and terminal');
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('economical-next-after-summary-failure')), 'failure recovery PA durable publication');
  await processMain();
  assert.equal(store.ledger.run(afterFailure.commandId)?.status, 'completed', 'final manual fixture dispatch reconciles PA command terminal');
  const waiting = await engine.blade.client('u').hub.connect('economic-wait01');
  await waiting.send('ask', {requestId:crypto.randomUUID()});
  await until(() => waiting.getState().status === 'waiting_for_input', 'native question waiting');
  await configure('economical', 'waiting-native', false, 'economic-wait01');
  assert.equal((await facts('economic-wait01')).filter(e => e.kind === 'run_start' && e.run_spec?.start_reason === 'manual-compaction').length, 0);
  console.log(JSON.stringify({ first, during, next, growing, afterFailure, compactedBeforeNextInput: true, queuedConsumedOnce: true, nativeWaitingPreserved: true, statusScopeSDKReplay: true, published: true, realSandbox: false }));
} finally {
  for (const observer of statusObservers) observer.close();
  await engine.close();
  store.close();
}
