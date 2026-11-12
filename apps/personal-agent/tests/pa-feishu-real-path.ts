import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { Store } from '../server/store.js';
import { testConfig } from './support.js';
import type { BotBinding, BotInput } from '../server/feishu-bots.js';
import type { FeishuBotConnection } from '@blade-hq/agent-client';

const [baseUrl, directory, workspace] = process.argv.slice(2);
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
const store = new Store(directory, config);
store.saveUser({ id: 'u', name: 'User', avatar: null }, 'fixture');
const assistant = store.createConversation('u', '群聊小 P', null, 'assistant');
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", assistant.id);
const meta = join(workspace, '.resource-meta', 'pa-wait01');
mkdirSync(meta, { recursive: true });
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${assistant.id}`, include_tools: ['send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': store.decrypt(assistant.capability) }));
const scope = { connection_id: 'feishu-test-bot', app_id: 'cli_test_bot' };
const authorization: FeishuBotConnection = {
  ...scope, provider: 'feishu', purpose: 'bot', reference_scope: scope, phase: 'ready',
  user_authorized: false, delivery_bound: true, subscription_state: 'enabled',
};
const sent: Array<{ messageId: string; text: string; key: string }> = [];
function connectEngine() {
  const engine = new Engine(store, config);
  engine.wake = () => {};
  engine.prepareMain = () => {};
  engine.blade.ensureConfiguration = async () => true;
  engine.modelSettings.sendOptions = async () => ({});
  const sdk = engine.blade.client('u').feishuBots;
  sdk.create = async () => authorization;
  sdk.get = async () => authorization;
  sdk.authorize = async () => authorization;
  sdk.bind = async () => authorization;
  sdk.resolveNames = async () => ({ ok: true, outcome: 'success', reference_scope: scope, trace_id: 'fixture', data: { senders: { ou_sender: '群成员' }, chats: {} } });
  sdk.getChatInfo = async (_connectionId, input) => ({ ok: true, outcome: 'success', reference_scope: scope, trace_id: 'fixture', data: { code: 0, data: { name: input.chat_id === 'oc_a' ? '群 A' : '群 B' } } });
  sdk.replyMessage = async (_connectionId, input) => {
    sent.push({ messageId: input.message_id, text: input.text, key: input.idempotency_key });
    return { ok: true, outcome: 'success', reference_scope: scope, trace_id: 'fixture', data: { operation_id: input.idempotency_key, status: 'succeeded', message_id: `reply-${input.message_id}` } };
  };
  return engine;
}
function event(chatId: string, messageId: string, text: string) {
  return { platform: 'feishu', recipient_type: 'bot', ...scope, reference_scope: scope,
    chat_id: chatId, chat_type: 'group', message_id: messageId, sender_id: 'ou_sender', mentions_bot: true,
    raw: { message_id: messageId, chat_id: chatId, chat_type: 'group', message_type: 'text', content: JSON.stringify({ text }), create_time: String(Date.now()) } };
}
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 20000;
  while (!await check()) {
    if (Date.now() >= deadline) { console.error('REAL_BOT_FACTS', JSON.stringify(await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json())); assert.fail(`${label}: ${JSON.stringify(store.all('SELECT status,error FROM feishu_bot_inputs'))}`); }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
let engine = connectEngine();
try {
  await engine.feishuBots.create('u', assistant.id, crypto.randomUUID());
  await engine.feishuBots.authorize('u', assistant.id, 'finish');
  const binding = engine.feishuBots.binding('u', assistant.id) as BotBinding;
  assert.equal(binding.status, 'active');
  const token = store.decrypt(binding.token_secret);
  const first = event('oc_a', 'om_first', 'first-bot-input');
  assert.equal((await engine.feishuBots.receive(token, first)).stored, 1);
  assert.equal((await engine.feishuBots.receive(token, first)).duplicates, 1);
  await engine.feishuBots.receive(token, event('oc_b', 'om_second', 'second-bot-input'));
  const runs: Array<{ requestId: string; executionId: string }> = [];
  for (const remoteId of ['om_first', 'om_second']) {
    await engine.feishuBots.tick();
    const input = store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?', remoteId)!;
    assert.ok(input.command_id);
    const session = await engine.blade.connect(assistant.id);
    await (engine as unknown as { process(c: typeof assistant): Promise<void> }).process(store.conversation(assistant.id)!);
    const payload = JSON.parse(store.get<{ payload: string }>('SELECT payload FROM commands WHERE id=?', input.command_id)!.payload);
    const requestId = payload.prepared.requestId;
    await until(() => !!store.get('SELECT p.message_id FROM activity_publications p WHERE p.command_id=?', input.command_id!), 'runner publishes for exact Feishu input');
    await until(async () => (await session.getDelivery(requestId)).queueStatus === 'consumed' && session.getState().lastRun?.status === 'completed', 'exact request consumed and execution ends');
    const receipt = await session.getDelivery(requestId);
    assert.ok(receipt.executionId);
    runs.push({ requestId, executionId: receipt.executionId });
    engine.close();
    engine = connectEngine();
  }
  await engine.feishuBots.tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].messageId, 'om_first');
  assert.ok(sent[0].text.includes('first-bot-input'));
  assert.equal(sent[1].messageId, 'om_second');
  assert.ok(sent[1].text.includes('second-bot-input'));
  assert.equal(new Set(sent.map(item => item.key)).size, 2);
  await engine.feishuBots.tick();
  assert.equal(sent.length, 2);
  assert.equal(store.get<{ count: number }>("SELECT count(*) AS count FROM commands WHERE conversation_id=? AND kind='user'", assistant.id)!.count, 2);
  const facts = await (await fetch(`${baseUrl}/fixture/facts?session_id=pa-wait01`)).json();
  for (const run of runs) assert.ok(facts.entries.some((entry: { kind: string; input_request_id?: string }) => entry.kind === 'message' && entry.input_request_id === run.requestId));
  assert.equal(store.get<{ count: number }>("SELECT count(*) AS count FROM feishu_bot_outputs WHERE status='sent'")!.count, 2);
  assert.ok(store.all<{ source: string }>("SELECT source FROM messages WHERE role='assistant'").every(message => message.source === assistant.id));
  console.log(JSON.stringify({ scope: 'real PA SQLite, SDK, Go runner and publication; Feishu transport fixture', runs, sent }));
} finally { engine.close(); store.close(); }
