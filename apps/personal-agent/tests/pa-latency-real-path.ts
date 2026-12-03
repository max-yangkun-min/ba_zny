// Real PA SQLite -> public SDK/queue -> Python prepare -> Go runner -> HTTP model -> app RPC.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { createRouter } from '../server/router.js';
import { testConfig } from './support.js';

const [baseUrl, directory, workspace] = process.argv.slice(2);
const production = process.argv.includes('--production');
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
const store = new Store(directory, config);
store.saveUser({ id: 'u', name: 'User', avatar: null }, 'fixture');
if (production) store.saveModelSettings({ model: 'test-model', thinking: false, reasoningLevel: null });
const engine = new Engine(store, config);
if (!production) {
  engine.wake = () => {};
  engine.prepareMain = () => {};
  engine.blade.ensureConfiguration = async () => true;
  engine.modelSettings.sendOptions = async () => ({});
}
const requester = store.main('u');
const worker = process.argv.includes('--worker');
const taskId = worker ? crypto.randomUUID() : undefined;
if (taskId) {
  const stamp = new Date().toISOString();
  store.run('INSERT INTO tasks(id,owner,title,instruction,status,created_at,updated_at,requester_conversation_id) VALUES(?,?,?,?,?,?,?,?)', taskId, 'u', 'Latency worker', 'Fixture retained task', 'succeeded', stamp, stamp, requester.id);
}
const main = taskId ? store.createConversation('u', 'Latency worker', taskId) : requester;
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", main.id);
const meta = join(workspace, '.resource-meta', 'pa-wait01');
mkdirSync(meta, { recursive: true });
const route = store.providerRoute('u');
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'pa', url: `blade-rpc://${route.providerId}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ pa: route.capability }));
const caller = createRouter(engine).createCaller({ owner: 'u', engine });
const processMain = async () => {
  try { await (engine as any).process(store.conversation(main.id)!); }
  catch (error) { if (!String(error).includes('原请求待确认')) throw error; }
};
async function until(check: () => Promise<boolean>, label: string) {
  const end = Date.now() + 30_000;
  while (!await check()) {
    assert.ok(Date.now() < end, `timeout: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
try {
  const session = await engine.blade.connect(main.id);
  (engine as any).observations.get(main.id)?.flush();
  if (production) {
    assert.equal(engine.blade.configurationError(main.id), undefined);
    let started = performance.now();
    assert.equal(await engine.blade.ensureConfiguration(store.conversation(main.id)!), true);
    const ensureConfigurationMs = performance.now() - started;
    started = performance.now();
    assert.deepEqual(await engine.modelSettings.sendOptions('u'), { model: 'test-model', thinkingOverride: false });
    const sendOptionsMs = performance.now() - started;
    started = performance.now();
    if (!worker) { await caller.snapshot(); await engine.blade.connect(main.id); }
    const prepareMainViaSnapshotMs = worker ? null : performance.now() - started;
    console.log('PRODUCTION_PA_WARM_SETUP', JSON.stringify({ ensureConfigurationMs, sendOptionsMs, prepareMainViaSnapshotMs }));
    engine.start();
  }
  const samples = Number(process.argv.find(arg => arg.startsWith('--samples='))?.split('=')[1] ?? 3);
  for (let i = 0; i < samples; i++) {
    const marker = `latency-evidence-${i}-${crypto.randomUUID()}`;
    const requestId = crypto.randomUUID();
    const sdkSessionAtSend = engine.blade.peek(store.conversation(main.id)!) ? 'connected' : 'cold';
    const sentAt = Date.now();
    if (taskId) engine.delegation.append('u', taskId, marker);
    else await caller.send({ requestId, content: marker, attachments: [] });
    const command = store.get<{ id: string; payload: string }>("SELECT id,payload FROM commands WHERE conversation_id=? AND kind IN ('user','instruction') ORDER BY rowid DESC LIMIT 1", main.id)!;
    if (production) {
      await until(async () => store.ledger.run(command.id)?.status === 'completed', 'exact execution completes through production wake/dispatch');
    } else {
      await processMain();
      await until(async () => {
        await processMain();
        return store.ledger.run(command.id)?.status === 'completed';
      }, 'exact execution completes');
    }
    if (!worker) await until(async () => !session.getState().isStreaming && session.getState().status !== 'running', 'live execution settles');
    const prepared = JSON.parse(store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', command.id)!.payload).prepared;
    const evidence = await engine.blade.client('u').sessions.getRequestEvidence('pa-wait01', prepared.requestId);
    if (!worker) await until(async () => (await session.getDelivery(prepared.requestId)).queueStatus === 'consumed', 'exact queue input settles');
    assert.equal(evidence.status, 'consumed');
    assert.equal(evidence.executionId, store.ledger.run(command.id)!.execution_id);
    assert.ok(store.messages('u').some(m => m.role === 'assistant' && m.content.includes(marker)), 'tool published in PA durable timeline');
    if (taskId) assert.equal(store.task('u', taskId)?.status, 'succeeded');
    const calls: { at: number; messages: unknown }[] = await (await fetch(`${baseUrl}/fixture/latency`)).json();
    const first = calls.find(call => call.at >= sentAt && JSON.stringify(call.messages).includes(marker));
    assert.ok(first, 'actual POST /v1/chat/completions contains the exact input');
    if (process.argv.includes('--expect-memory')) {
      assert.ok(JSON.stringify(first.messages).includes('先核对付款清单'), 'first model HTTP includes recalled memory');
    }
    const result = { sample: i, role: worker ? 'worker' : 'main', sdkSessionAtSend, phase: i ? (worker ? 'warm-runtime-reconnect' : 'warm') : 'cold-prepare', ...(production ? { productionDispatch: true } : {}), bytes: statSync(join(workspace, 'pa-wait01', '.blade', 'history', 'session.jsonl')).size,
      requestId: prepared.requestId, executionId: evidence.executionId, sentAt, firstHTTPAt: first.at, elapsedMs: first.at - sentAt };
    appendFileSync(join(directory, 'latency-evidence.jsonl'), JSON.stringify(result) + '\n');
    writeFileSync(join(directory, 'latency-metrics.txt'), await (await fetch(`${baseUrl}/fixture/metrics`)).text());
    console.log('REAL_PA_FIRST_LLM_HTTP', JSON.stringify(result));
  }
} finally { if (production) await engine.drain(); engine.close(); store.close(); }
