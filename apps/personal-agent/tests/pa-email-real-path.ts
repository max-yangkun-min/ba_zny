// Real queue/runner/lazy tools/provider HTTP and PA publication, driven by Python.
// The model, provider and sandbox provisioning are controlled local test peers.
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
engine.blade.ensureConfiguration = async () => true;
engine.modelSettings.sendOptions = async () => ({});
const main = store.main('u');
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", main.id);
const meta = join(workspace, '.resource-meta', 'pa-wait01');
mkdirSync(meta, { recursive: true });
const route = store.providerRoute('u');
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
for (const sid of ['pa-wait01', 'web-mail01']) {
  const uploads = join(workspace, sid, 'workspace', 'uploads');
  mkdirSync(uploads, { recursive: true });
  writeFileSync(join(uploads, 'report.txt'), `attachment for ${sid}`);
}
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 25000;
  while (!await check()) {
    assert.ok(Date.now() < end, label);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(main.id)!);
try {
  const setup = await fetch(`${baseUrl}/fixture/email/setup`, { method: 'POST' });
  assert.ok(setup.ok, await setup.text());
  const session = await engine.blade.connect(main.id);
  const caller = createRouter(engine).createCaller({ owner: 'u', engine });
  const userRequest = crypto.randomUUID();
  await caller.send({ requestId: userRequest, content: 'email-real-path-pa', attachments: [] });
  await processMain();
  const command = store.get<{ id: string; payload: string }>("SELECT id,payload FROM commands WHERE json_extract(payload,'$.messageId')=?", userRequest)!;
  const input = JSON.parse(command.payload).prepared;
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('email-real-path: provider accepted')), 'runner -> lazy mail -> PA persistent publication');
  await until(async () => {
    const receipt = await session.getDelivery(input.requestId);
    return receipt.queueStatus === 'consumed' && !!receipt.executionId && !!await engine.blade.client('u').sessions.getRunResult('pa-wait01', receipt.executionId);
  }, 'specific PA input consumed and execution terminal');
  await processMain();
  assert.equal(store.ledger.run(command.id)?.status, 'completed');
  // The built-in Web uses this same public SDK/hub against an independent BA
  // session. This verifies its SDK consumption, not a rendered browser screen.
  const web = await engine.blade.client('u').hub.connect('web-mail01');
  const webInput = { content: 'email-real-path-web', requestId: crypto.randomUUID() };
  await web.send(webInput.content, { requestId: webInput.requestId });
  await until(async () => {
    const receipt = await web.getDelivery(webInput.requestId);
    return receipt.queueStatus === 'consumed' && !!receipt.executionId && !!await engine.blade.client('u').sessions.getRunResult('web-mail01', receipt.executionId);
  }, 'second SDK consumer input consumed and execution terminal');
  const facts = await (await fetch(`${baseUrl}/fixture/email/facts`)).json();
  assert.equal(facts.provider_submissions, 2);
  const history = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  assert.ok(history.entries.some((entry: any) => entry.kind === 'message' && entry.message?.role === 'tool' && entry.message?.name === 'lazy:run' && JSON.stringify(entry.message).includes('accepted')));
  // A subsequent ordinary input must still traverse the original PA path.
  await caller.send({ requestId: crypto.randomUUID(), content: 'after-email-input', attachments: [] });
  await processMain();
  await until(() => store.messages('u').some(m => m.role === 'assistant' && m.content.includes('after-email-input')), 'next PA input continues');
  console.log(JSON.stringify({ inputRequestId: input.requestId, webInputRequestId: webInput.requestId, providerSubmissions: facts.provider_submissions, published: true, nextInput: true, realSandbox: false }));
} finally {
  await engine.close();
  store.close();
}
