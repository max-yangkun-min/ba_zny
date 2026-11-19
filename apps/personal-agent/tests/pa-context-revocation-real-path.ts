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
const route = store.providerRoute('u');
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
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
  const executions = [];
  for (const content of ['first-input', 'next-input']) {
    const session = await engine.blade.connect(main.id);
    const caller = createRouter(engine).createCaller({ owner: 'u', engine });
    const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(main.id)!);
    await caller.send({ requestId: crypto.randomUUID(), content, attachments: [] });
    await processMain();
    const command = store.get<{ payload: string }>("SELECT payload FROM commands WHERE conversation_id=? AND kind='user' ORDER BY rowid DESC LIMIT 1", main.id)!;
    const request = JSON.parse(command.payload).prepared;
    assert.ok(request.options.contextAttachments.some((item: any) => item.id === 'pa:whiteboard' && item.action === 'remove'));
    await until(() => store.messages('u').some(message => message.role === 'assistant' && message.content.includes(content)), 'runner tool publishes to persistent PA timeline');
    await until(async () => (await session.getDelivery(request.requestId)).queueStatus === 'consumed' && session.getState().lastRun?.status === 'completed', 'specific input consumed and execution completed');
    const receipt = await session.getDelivery(request.requestId);
    assert.ok(receipt.executionId);
    executions.push(receipt.executionId);
    await processMain();
    engine.close(); // Reconnect from durable state before the next input.
    engine = connectEngine();
  }
  assert.notEqual(executions[0], executions[1]);
  const facts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  const board = facts.entries.filter((entry: any) => entry.kind === 'context' && entry.source?.key === 'pa:whiteboard');
  assert.equal(board.length, 2, 'old history plus a single durable revocation, with no rehydration');
  assert.equal(board[0].data.full_content, 'retired-whiteboard-value');
  assert.equal(board[1].data.action, 'removed');
  assert.equal(board[1].data.full_content, undefined);
  console.log(JSON.stringify({ executions, board, published: store.messages('u').filter(message => message.role === 'assistant').length }));
} finally { engine.close(); store.close(); }
