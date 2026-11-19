// Uses the real SDK, durable queue, runner, history and PA tool publication.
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
const login = store.login('u');
const engine = new Engine(store, config);
engine.wake = () => {};
engine.prepareMain = () => {};
engine.blade.ensureConfiguration = async () => true;
engine.modelSettings.sendOptions = async () => ({});
const client = engine.blade.client('u');
store.run("INSERT INTO workspace_groups(owner,group_id) VALUES('u','fixture-group')");
function tools(sessionId: string) {
  const main = store.main('u');
  const meta = join(workspace, '.resource-meta', sessionId);
  mkdirSync(meta, { recursive: true });
  const route = store.providerRoute('u');
  writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['send_user_message'] }]));
  writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
}
const original = store.main('u');
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", original.id);
tools('pa-wait01');
// Provisioning is a fixture; the new session has separate real storage and queue.
client.sessions.createSessionWithRequest = async () => {
  tools('pa-reset02');
  return { session_id: 'pa-reset02' } as Awaited<ReturnType<typeof client.sessions.createSessionWithRequest>>;
};
const caller = createRouter(engine).createCaller({ owner: 'u', engine });
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 20000;
  while (!await check()) {
    assert.ok(Date.now() < end, `timeout: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function send(content: string) {
  const main = store.main('u');
  const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(main.id)!);
  await caller.send({ requestId: crypto.randomUUID(), content, attachments: [] });
  const command = store.get<{ id: string; payload: string }>("SELECT id,payload FROM commands WHERE kind='user' ORDER BY rowid DESC LIMIT 1")!;
  await processMain();
  const session = await engine.blade.connect(main.id);
  const prepared = JSON.parse(store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', command.id)!.payload).prepared;
  await until(async () => {
    await processMain();
    return store.ledger.run(command.id)?.status === 'completed';
  }, 'specified run completes');
  assert.ok(store.messages('u').some(m => m.role === 'assistant' && m.content.includes(content)));
  await until(async () => (await session.getDelivery(prepared.requestId)).queueStatus === 'consumed', 'specified request consumed');
  const facts = await (await fetch(`${baseUrl}/fixture/facts?session_id=${store.main('u').ba_id}`)).json() as { entries: { kind: string; message?: { role: string }; client_request_id?: string; run_id?: string; status?: string }[] };
  assert.equal(facts.entries.filter((e) => e.kind === 'message' && e.message?.role === 'user' && e.client_request_id === prepared.requestId).length, 1);
  const run = store.ledger.run(command.id)!;
  assert.ok(facts.entries.some((e) => e.kind === 'run_end' && e.run_id === run.execution_id && e.status === 'completed'));
  assert.ok(store.all('SELECT message_id FROM activity_publications WHERE command_id=?', command.id).length);
  return { requestId: prepared.requestId, executionId: run.execution_id, commandId: command.id };
}
try {
  await send('before-reset');
  await caller.reset({ conversationId: original.id });
  assert.equal(store.authenticate(login), 'u');
  assert.equal(store.token('u'), 'fixture');
  assert.equal(store.conversation(original.id), undefined);
  assert.notEqual(store.main('u').id, original.id);
  assert.equal(store.messages('u').length, 0);
  const first = await send('after-reset-first');
  const next = await send('after-reset-next');
  const reopened = new Store(directory, config);
  try {
    assert.equal(reopened.authenticate(login), 'u');
    assert.ok(reopened.messages('u').some(m => m.role === 'assistant' && m.content.includes('after-reset-next')));
  } finally { reopened.close(); }
  console.log('REAL_RESET_RECOVERED', JSON.stringify({ oldMain: original.id, newMain: store.main('u').id, first, next }));
} finally { engine.close(); store.close(); }
