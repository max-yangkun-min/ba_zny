// Driven through the public Go gateway by tests/test_pa_wait_real_path.py.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentSession } from '@blade-hq/agent-client';
import { Engine } from '../server/engine.js';
import { Store, type CommandRow } from '../server/store.js';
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
const route = store.providerRoute('u');
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
function connectEngine() {
  const engine = new Engine(store, config);
  engine.wake = () => {};
  engine.prepareMain = () => {};
  engine.blade.ensureConfiguration = async () => true;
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
const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(main.id)!);
const commandFor = (message: string) => store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?", message)!;
const facts = async () => (await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json()).entries as Array<Record<string, any>>;
async function finish(session: AgentSession, command: CommandRow, marker: string) {
  await until(() => store.messages('u').some(message => message.role === 'assistant' && message.content.includes(marker)), 'runner -> original tool route -> PA durable publication');
  await until(async () => { const receipt = await session.getDelivery(command.id); return receipt.queueStatus === 'consumed' && !!receipt.executionId && !!await engine.blade.client('u').sessions.getRunResult('pa-wait01', receipt.executionId); }, 'specific input consumed and durable run_end');
  await processMain();
  assert.equal(store.ledger.run(command.id)?.status, 'completed');
}
try {
  let session = await engine.blade.connect(main.id);
  let caller = createRouter(engine).createCaller({ owner: 'u', engine });
  const settings = await engine.modelSettings.initialize('u');
  assert.ok(settings);
  const firstId = crypto.randomUUID();
  await caller.send({ requestId: firstId, content: 'model-admission-first', attachments: [] });
  await processMain();
  await finish(session, commandFor(firstId), 'model-admission-first');

  // A previously saved selection can become unavailable after provider changes.
  store.saveModelSettings({ ...settings, model: 'removed-model' });
  const unavailableId = crypto.randomUUID();
  await caller.send({ requestId: unavailableId, content: 'model-admission-rejected', attachments: [] });
  await processMain();
  const rejected = commandFor(unavailableId);
  assert.equal(rejected.status, 'failed');
  assert.match(engine.snapshot('u').messages.find(message => message.id === unavailableId)!.deliveryError!, /removed-model/);
  assert.equal((await session.getDelivery(rejected.id)).status, 'not_found');
  assert.equal((await facts()).filter(entry => entry.kind === 'message' && entry.client_request_id === rejected.id).length, 0);

  await engine.modelSettings.save('u', settings.model, settings.reasoningLevel);
  const catalogueState = async (offline: boolean) => {
    assert.equal((await fetch(`${baseUrl}/fixture/model-catalogue`, { method: 'POST', body: JSON.stringify({ offline }) })).status, 204);
  };
  await catalogueState(true);
  const pendingId = crypto.randomUUID();
  await caller.send({ requestId: pendingId, content: 'model-admission-recovered', attachments: [] });
  await assert.rejects(processMain(), /暂时无法核验/);
  const pendingCommand = commandFor(pendingId);
  assert.equal(pendingCommand.status, 'pending');
  assert.equal((await session.getDelivery(pendingCommand.id)).status, 'not_found');
  const frozen = JSON.parse(pendingCommand.payload).prepared;
  assert.match(engine.snapshot('u').messages.find(message => message.id === pendingId)!.deliveryError!, /暂时无法核验/);
  engine.close(); engine = connectEngine();
  session = await engine.blade.connect(main.id);
  caller = createRouter(engine).createCaller({ owner: 'u', engine });
  assert.match(engine.snapshot('u').messages.find(message => message.id === pendingId)!.deliveryError!, /暂时无法核验/);
  assert.match(engine.snapshot('u').messages.find(message => message.id === unavailableId)!.deliveryError!, /removed-model/);
  await catalogueState(false);
  await processMain();
  await finish(session, pendingCommand, 'model-admission-recovered');
  assert.deepEqual(JSON.parse(commandFor(pendingId).payload).prepared, frozen);
  assert.equal((await facts()).filter(entry => entry.kind === 'message' && entry.client_request_id === pendingCommand.id).length, 1);
  const afterId = crypto.randomUUID();
  await caller.send({ requestId: afterId, content: 'model-admission-next', attachments: [] });
  await processMain();
  await finish(session, commandFor(afterId), 'model-admission-next');
  console.log(JSON.stringify({ modelAdmission: { rejected: store.ledger.run(rejected.id), recovered: store.ledger.run(pendingCommand.id), after: store.ledger.run(commandFor(afterId).id) } }));
} finally { await engine.drain(); engine.close(); store.close(); }
