// Driven by tests/test_pa_wait_real_path.py against the real public Go fixture.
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
const engine = new Engine(store, config);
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
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'pa', url: `blade-rpc://${main.id}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ pa: store.decrypt(main.capability) }));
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
  await caller.send({ requestId: crypto.randomUUID(), content: 'ask', attachments: [] });
  await processMain();
  await until(() => session.getState().status === 'waiting_for_input', 'native question');
  await engine.questions.sync(current(), session);
  const card = store.messages('u').find(m => m.askUserQuestion)!;
  assert.ok(card);
  const command = store.command('u', main.id, 'instruction', { content: 'organization-event' });
  await processMain(); // Actual public SDK stop, not a mocked ACK or state mutation.
  await until(() => session.getState().status === 'interrupted', 'public stop releases native wait');
  assert.equal(store.question('u', card.id)?.status, 'waiting');
  await processMain();
  await until(() => store.messages('u').some(m => m.content.includes('organization-event') && m.role === 'assistant'), 'runner -> app RPC -> PA persistent message');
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
  await until(() => store.question('u', card.id)?.status === 'answered', 'old question can still be answered');
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('Continue?') && m.content.includes('Yes')), 'old answer consumed and published');
  await until(() => !session.getState().isStreaming, 'answer execution ends');
  console.log(JSON.stringify({ eventRequestId: payload.prepared.requestId, receipt, question: store.question('u', card.id), messages: store.messages('u') }));
} finally { engine.close(); store.close(); }
