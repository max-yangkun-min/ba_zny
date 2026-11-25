// Runs with the real BA gateway, queue, runner and tool provider. A localhost
// HTTP gate stalls only PA's background evidence request.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Engine } from '../server/engine.js';
import type { LedgerEntry } from '../server/ledger.js';
import { createRouter } from '../server/router.js';
import { Store, type CommandRow } from '../server/store.js';
import { testConfig } from './support.js';

const [baseUrl, directory, workspace, , phase] = process.argv.slice(2);
assert.ok(phase === 'inputs' || phase === 'predecessor');
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
const store = new Store(directory, config);
const owner = 'u';
const sessionId = 'pa-wait01';
store.saveUser({ id: owner, name: 'User', avatar: null }, 'fixture');
const main = store.main(owner);
store.run('UPDATE conversations SET ba_id=? WHERE id=?', sessionId, main.id);
const meta = join(workspace, '.resource-meta', sessionId);
mkdirSync(meta, { recursive: true });
const route = store.providerRoute(owner);
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
const engine = new Engine(store, config);
engine.prepareMain = () => {};
engine.blade.ensureConfiguration = async () => true; // The fixture provisions the real provider route.
const caller = createRouter(engine).createCaller({ owner, engine, sourceVerified: true });
const realFetch = globalThis.fetch;
let heldAt = 0;
let abortedAt = 0;
let predecessor: string | null = null;
let gateEnabled = false;
const eventLoop = monitorEventLoopDelay({ resolution: 10 });
eventLoop.enable();
const scanSignals = new WeakSet<AbortSignal>();
const gate = createServer((_request, response) => {
  if (heldAt) {
    response.writeHead(503).end('evidence gate still closed');
    return;
  }
  heldAt = performance.now();
  response.on('close', () => { abortedAt = performance.now(); });
});
await new Promise<void>(resolve => gate.listen(0, '127.0.0.1', resolve));
const address = gate.address();
assert.ok(address && typeof address !== 'string');

const facts = async () => (await (await realFetch(`${baseUrl}/fixture/facts?session_id=${sessionId}`)).json()).entries as Array<LedgerEntry & { model: string }>;
const commandFor = (messageId: string) => store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?", messageId)!;
const terminal = (entries: LedgerEntry[], executionId: string | null) => entries.find(entry => entry.kind === 'run_end' && entry.run_id === executionId);
const until = async (check: () => boolean | Promise<boolean>, label: string) => {
  const deadline = performance.now() + 12_000;
  while (!await check()) {
    assert.ok(performance.now() < deadline, `${phase}: ${label}; debug=${JSON.stringify(store.debugEntries(owner, main.id))}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
const setFailure = async (enabled: boolean) => assert.equal((await fetch(`${baseUrl}/fixture/model-stream-failure`, { method: 'POST', body: JSON.stringify({ enabled }) })).status, 204);

globalThis.fetch = (input, init) => {
  const url = new URL(String(input));
  if (gateEnabled && init?.signal && url.origin === baseUrl && init.method === 'GET') {
    const scope = url.pathname === `/api/sessions/${sessionId}/messages` && url.searchParams.get('scope') === 'inputs';
    if (scope) scanSignals.add(init.signal);
    if (phase === 'inputs' ? scope : scanSignals.has(init.signal) && url.pathname === `/api/sessions/${sessionId}/runs/${predecessor}`) {
      return realFetch(`http://127.0.0.1:${address.port}/evidence`, init);
    }
  }
  return realFetch(input, init);
};

try {
  const session = await engine.blade.connect(main.id);
  let originalCommandId: string | undefined;
  let recoveredExecution: string | undefined;

  if (phase === 'predecessor') {
    // Start with a real incomplete SSE, leaving a failed predecessor in the BA journal.
    await setFailure(true);
    const source = await caller.send({ requestId: crypto.randomUUID(), content: 'history-preemption-source', attachments: [] });
    originalCommandId = commandFor(source.messageId).id;
    await until(() => {
      engine.wake();
      return store.ledger.run(originalCommandId!)?.status === 'failed';
    }, 'original execution fails and settles');
    predecessor = store.ledger.run(originalCommandId)?.execution_id ?? null;
    assert.ok(predecessor);
    const failedRun = (await facts()).find(entry => entry.kind === 'run_end' && entry.run_id === predecessor)!;
    assert.ok(failedRun.model);
    await setFailure(false);
    gateEnabled = true;
    engine.start();
    assert.equal(await session.selectModel(failedRun.model), true);
    await until(async () => {
      const entries = await facts();
      recoveredExecution = entries.find(entry => entry.kind === 'run_start' && entry.model_recovery_from === predecessor)?.run_id;
      return !!recoveredExecution && terminal(entries, recoveredExecution)?.status === 'completed';
    }, 'runner completes the actual recovery execution');
  } else {
    gateEnabled = true;
    engine.start();
  }

  await until(() => heldAt > 0, 'PA background evidence request reaches the gate');
  // Repeated ordinary wakes do not abort the request.
  engine.wake();
  engine.wake();
  assert.equal(abortedAt, 0);
  const content = `next-after-stalled-history-${phase}`;
  const queuedAt = performance.now();
  const { messageId } = await caller.send({ requestId: crypto.randomUUID(), content, attachments: [] });
  const next = commandFor(messageId);
  await until(() => abortedAt > 0, 'stalled evidence request closes at the HTTP server');
  let consumed: Awaited<ReturnType<typeof session.getDelivery>>;
  await until(async () => {
    consumed = await session.getDelivery(next.id);
    return consumed.status === 'accepted' && consumed.queueStatus === 'consumed';
  }, 'BA consumes the new input while the evidence gate remains closed');
  const consumedAt = performance.now();
  assert.ok(store.debugEntries(owner, main.id).filter(row => row.kind === 'history_recovery')
    .every(row => !JSON.stringify(row).includes('aborted')), 'preemption does not count as recovery failure');
  await until(() => store.messages(owner).some(message => message.role === 'assistant' && message.content.includes(content)), 'runner publishes via actual PA provider');
  gateEnabled = false;
  await until(() => store.ledger.run(next.id)?.status === 'completed', 'PA settles the exact newer run');
  if (recoveredExecution) {
    await until(() => !!store.get('SELECT 1 FROM activity_runs WHERE conversation_id=? AND execution_id=? AND status=?', main.id, recoveredExecution!, 'completed'), 'deferred recovery later settles');
    const continuations = store.all<{ activity_id: string }>('SELECT activity_id FROM activity_runs WHERE conversation_id=? AND execution_id=?', main.id, recoveredExecution);
    assert.deepEqual(continuations.map(row => row.activity_id), [store.ledger.run(originalCommandId!)!.activity_id]);
    assert.notEqual(continuations[0].activity_id, store.ledger.run(next.id)!.activity_id);
  }
  const entries = await facts();
  const receipt = await session.getDelivery(next.id);
  assert.equal(receipt.queueStatus, 'consumed');
  const executionId = store.ledger.run(next.id)!.execution_id;
  assert.equal(receipt.executionId, executionId);
  assert.equal(entries.filter(entry => entry.kind === 'message' && entry.message?.role === 'user' && entry.client_request_id === next.id).length, 1);
  assert.equal(terminal(entries, executionId)?.status, 'completed');
  const reopened = new Store(directory, config);
  try {
    const timeline = reopened.messages(owner);
    assert.equal(timeline.filter(message => message.role === 'assistant' && message.content.includes(content)).length, 1);
    const attachments = timeline.flatMap(message => message.attachments).filter(file => file.name === 'preemption-note.txt');
    assert.equal(attachments.length, 1);
    assert.equal((await reopened.fileBytes(attachments[0].id)).toString(), 'persisted after history preemption');
    assert.equal(reopened.all('SELECT message_id FROM activity_publications WHERE owner=? AND command_id=?', owner, next.id).length, 2);
  } finally { reopened.close(); }
  console.log('REAL_HISTORY_PREEMPTION_PASSED', JSON.stringify({
    phase, request: next.id, execution: executionId, predecessor, recoveredExecution,
    abortMs: Math.round(abortedAt - queuedAt), consumedMs: Math.round(consumedAt - queuedAt), eventLoopP95Ms: eventLoop.percentile(95) / 1e6,
  }));
} finally {
  eventLoop.disable();
  await engine.drain();
  engine.close();
  store.close();
  globalThis.fetch = realFetch;
  gate.closeAllConnections();
  await new Promise<void>(resolve => gate.close(() => resolve()));
}
