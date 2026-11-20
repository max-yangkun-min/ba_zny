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
  let caller = createRouter(engine).createCaller({ owner: 'u', engine, sourceVerified: true });
  const dataset = store.modData.create('u', '原业务范围');
  const other = store.modData.create('u', '后来界面范围');
  const component = store.mods.saveComponent('u', { name: '清单', view: '()=>({html:"清单"})', stateFormat: '1', dataFormat: '1', actions: { add: { write: true, description: '添加', code: '({args})=>({changes:[{op:"put",collection:"items",key:args.key,value:args}]})' } } });
  const instance = { id: crypto.randomUUID(), component: component.id, version: 1, title: '清单', config: {}, dataSource: dataset.id };
  const mod = store.mods.create('u', { name: '采购', layout: 'columns', theme: 'light', instances: [instance] });
  const binding = { modId: mod.id, revision: 1, instanceId: instance.id };
  await caller.modInvoke({ binding, action: 'add', args: { key: 'milk', name: '牛奶' }, requestId: crypto.randomUUID() });
  const seedId = crypto.randomUUID();
  await caller.send({ requestId: seedId, content: 'context-probe-seed: 记忆来源', attachments: [] });
  await processMain();
  const seed = commandFor(seedId);
  await finish(session, seed, 'context-probe-seed');
  store.memory.replace('u', main.id, seed.id, 0, '旧记忆');

  assert.ok((await fetch(`${baseUrl}/fixture/pause?session_id=pa-wait01`, { method: 'POST' })).ok);
  const messageId = crypto.randomUUID();
  await caller.send({ requestId: messageId, content: 'context-probe-queued: 读取原关联界面', page: 'schedules', mod: { id: mod.id, revision: 1, states: {} }, attachments: [] });
  const client = engine.blade.client('u');
  const transport = client.options.commandTransport;
  let committed!: () => void;
  const acceptedButLost = new Promise<void>(resolve => { committed = resolve; });
  client.options.commandTransport = async (event, payload, fallback, metadata) => {
    const reply = transport ? await transport(event, payload, fallback, metadata) : await fallback();
    if (event === 'chat:append') {
      assert.equal((reply.delivery as {status:string})?.status, 'accepted');
      committed(); return await new Promise(() => {});
    }
    return reply;
  };
  const processing = processMain().catch(error => error);
  await acceptedButLost;
  await engine.drain();
  assert.ok(await processing instanceof Error);
  engine.close();
  const queued = commandFor(messageId);
  const saved = JSON.parse(queued.payload);
  const original = JSON.parse(JSON.stringify(saved.prepared));
  assert.equal(saved.environmentBatch, undefined);
  assert.ok(original.options.contextSources.some((source: { source: string }) => source.source === 'session:personal-assistant'));
  assert.ok(!original.options.contextAttachments.some((item: { id: string; action?: string }) => item.action !== 'remove' && ['pa:user-memory', 'pa:current-matters', 'pa:ui-events', 'pa:interface-business-data'].includes(item.id)));
  assert.ok(original.options.contextAttachments.some((item: { id: string; content: string }) => item.id === 'pa:input-interface' && item.content.includes('定时任务') && item.content.includes(dataset.id)));
  assert.equal((await facts()).filter(entry => entry.kind === 'message' && entry.client_request_id === queued.id).length, 0, 'ACK or Context is not consumption');

  // Change data after acceptance, while the same persistent input is queued.
  store.memory.replace('u', main.id, seed.id, 1, '执行时新记忆');
  await caller.modInvoke({ binding, action: 'add', args: { key: 'bread', name: '执行时面包' }, requestId: crypto.randomUUID() });
  store.mods.update('u', mod.id, 1, { ...mod.config, name: '后来版本', instances: [{ ...instance, dataSource: other.id }] });
  engine = connectEngine();
  session = await engine.blade.connect(main.id);
  caller = createRouter(engine).createCaller({ owner: 'u', engine });
  // A fresh SDK process only has the application's original ID/content/options.
  assert.equal((await session.send(original.content, { ...original.options, requestId: original.requestId })).status, 'accepted');
  await processMain();
  await finish(session, queued, 'context-probe-queued');
  assert.deepEqual(JSON.parse(store.get<CommandRow>('SELECT * FROM commands WHERE id=?', queued.id)!.payload).prepared, original);
  const entries = await facts();
  const users = entries.filter(entry => entry.kind === 'message' && entry.client_request_id === queued.id);
  assert.equal(users.length, 1);
  const contexts = entries.filter(entry => entry.kind === 'context' && entry.source?.data?.input_request_id === queued.id);
  assert.ok(contexts.some(entry => entry.source.key === 'session:personal-assistant/pa:user-memory' && JSON.stringify(entry).includes('执行时新记忆')));
  assert.ok(contexts.some(entry => entry.source.key === 'session:personal-assistant/pa:interface-business-data' && JSON.stringify(entry).includes('执行时面包')));
  const selected = contexts.find(entry => entry.source.key === 'pa:input-interface')!;
  assert.match(JSON.stringify(selected), /定时任务/);
  assert.match(JSON.stringify(selected), new RegExp(dataset.id));
  assert.doesNotMatch(JSON.stringify(selected), new RegExp(other.id));
  assert.equal(store.mods.get('u', mod.id).revision, 2);
  const publication = store.messages('u').find(message => message.role === 'assistant' && message.content.includes('context-probe-queued'))!;
  assert.match(publication.content, /执行时新记忆/);
  assert.match(publication.content, /执行时面包/);
  const nextId = crypto.randomUUID();
  await caller.send({ requestId: nextId, content: 'context-probe-next: 下一条仍可继续', attachments: [] });
  await processMain();
  await finish(session, commandFor(nextId), 'context-probe-next');
  console.log(JSON.stringify({ requestId: queued.id, executionId: users[0].input_run_id, original, users, contexts, publication, next: store.ledger.run(commandFor(nextId).id) }));
} finally { await engine.drain(); engine.close(); store.close(); }
