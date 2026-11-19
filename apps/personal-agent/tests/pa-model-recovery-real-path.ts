// Driven by test_pa_model_recovery_real_path against the public gateway and runner.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../server/engine.js';
import { Store, type CommandRow } from '../server/store.js';
import { createRouter } from '../server/router.js';
import type { LedgerEntry } from '../server/ledger.js';
import { testConfig } from './support.js';
import type { BotInput } from '../server/feishu-bots.js';
import type { FeishuBotConnection } from '@blade-hq/agent-client';

const [baseUrl, directory, workspace] = process.argv.slice(2);
const config = testConfig({ dataDir: directory, baUrl: baseUrl });
const store = new Store(directory, config);
store.saveUser({ id: 'u', name: 'User', avatar: null }, 'fixture');
const main = store.main('u');
store.run("UPDATE conversations SET ba_id='pa-wait01' WHERE id=?", main.id);
const meta = join(workspace, '.resource-meta', 'pa-wait01');
mkdirSync(meta, { recursive: true });
const route = store.providerRoute('u');
writeFileSync(join(meta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['record_activity', 'set_feishu_forwarding', 'send_user_message'] }]));
writeFileSync(join(meta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
const engine = new Engine(store, config);
engine.wake = () => {};
engine.prepareMain = () => {};
engine.blade.ensureConfiguration = async () => true; // Fixture owns provisioning only.
const caller = createRouter(engine).createCaller({ owner: 'u', engine, sourceVerified: true });
const processMain = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(main.id)!);
const facts = async (sessionId = 'pa-wait01') => (await (await fetch(`${baseUrl}/fixture/facts?session_id=${sessionId}`)).json()).entries as Array<LedgerEntry & { model: string; finish_reason?: string }>;
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 25000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, `${label}; debug=${JSON.stringify(store.debugEntries('u', main.id))}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const failure = async (enabled: boolean) => assert.equal((await fetch(`${baseUrl}/fixture/model-stream-failure`, { method: 'POST', body: JSON.stringify({ enabled }) })).status, 204);
try {
  const session = await engine.blade.connect(main.id);
  await failure(true);
  const messageId = crypto.randomUUID();
  await caller.send({ requestId: messageId, content: 'model-recovery-probe', attachments: [] });
  await processMain();
  const original = store.get<CommandRow>("SELECT * FROM commands WHERE json_extract(payload,'$.messageId')=?", messageId)!;
  await until(async () => { await processMain(); return store.ledger.run(original.id)?.status === 'failed'; }, 'real truncated SSE produces failed run');
  const old = store.ledger.run(original.id)!;
  const requestId = JSON.parse(original.payload).prepared.requestId;
  const before = await facts();
  const terminal = before.find(e => e.kind === 'run_end' && e.run_id === old.execution_id)!;
  assert.equal(terminal.finish_reason, 'model_error');
  await failure(false);
  assert.equal(await session.selectModel(terminal.model), true);
  await until(async () => { await processMain(); return store.messages('u').some(m => m.content === 'model-recovery-probe restored'); }, 'recovered tools publish to real PA storage');
  await until(async () => { await processMain(); return !!store.get("SELECT command_id FROM activity_runs WHERE conversation_id=? AND command_id!=? AND status='completed'", main.id, original.id); }, 'exact recovery execution completes');
  const continuation = store.get<{ command_id: string; execution_id: string; activity_id: string }>('SELECT * FROM activity_runs WHERE conversation_id=? AND command_id!=?', main.id, original.id)!;
  assert.equal(continuation.activity_id, old.activity_id);
  assert.notEqual(continuation.execution_id, old.execution_id);
  assert.equal(store.ledger.run(original.id)!.status, 'failed');
  assert.equal(store.ledger.activity('u', old.activity_id)!.title, '恢复验证', 'record_activity cannot use untracked publish fallback');
  assert.equal(engine.feishuForwarding.status('u').mode, 'needed', 'owner-only setting remains authorized through recovery');
  const after = await facts();
  assert.deepEqual(after.find(e => e.kind === 'run_end' && e.run_id === old.execution_id), terminal);
  assert.equal(after.filter(e => e.kind === 'message' && e.message?.role === 'user' && e.client_request_id === requestId).length, 1);
  assert.ok(after.some(e => e.kind === 'run_start' && e.run_id === continuation.execution_id && e.model_recovery_from === old.execution_id));
  const results = after.filter(e => e.kind === 'message' && e.input_run_id === continuation.execution_id && e.message?.role === 'tool');
  assert.equal(results.length, 3);
  assert.ok(results.every(e => !e.message?._error), JSON.stringify(results));
  const reopened = new Store(directory, config);
  try { assert.equal(reopened.ledger.activity('u', old.activity_id)!.messageSequences.length, 1); } finally { reopened.close(); }
  await until(() => !session.getState().isStreaming, 'live recovery settles');
  await caller.send({ requestId: crypto.randomUUID(), content: 'next-input-after-recovery', attachments: [] });
  await processMain();
  const next = store.get<CommandRow>("SELECT * FROM commands WHERE kind='user' ORDER BY rowid DESC LIMIT 1")!;
  await until(async () => { await processMain(); return store.ledger.run(next.id)?.status === 'completed'; }, 'next input consumed and completed');
  assert.ok(store.messages('u').some(m => m.role === 'assistant' && m.content.includes('next-input-after-recovery')));
  writeFileSync(join(directory, 'model-recovery-evidence.json'), JSON.stringify({ original: store.ledger.run(original.id), continuation: store.ledger.run(continuation.command_id), next: store.ledger.run(next.id), timeline: store.messages('u'), history: await facts(), results }, null, 2));
  console.log('REAL_MODEL_RECOVERY_PASSED', JSON.stringify({ old, continuation, evidence: join(directory, 'model-recovery-evidence.json') }));

  // A second real interruption covers a bot-backed assistant. Only the remote
  // Feishu transport is replaced; receive -> outbox -> runner -> tools is real.
  await until(() => !session.getState().isStreaming, 'next input live state settles');
  const assistant = store.createConversation('u', '恢复验证机器人', null, 'assistant');
  const botSessionId = 'pa-bot-recovery01';
  store.run('UPDATE conversations SET ba_id=? WHERE id=?', botSessionId, assistant.id);
  const botMeta = join(workspace, '.resource-meta', botSessionId);
  mkdirSync(botMeta, { recursive: true });
  writeFileSync(join(botMeta, 'mcp-sources.json'), JSON.stringify([{ id: 'personal-assistant', url: `blade-rpc://${route.providerId}`, include_tools: ['read_feishu_source_messages', 'send_user_message'] }]));
  writeFileSync(join(botMeta, 'mcp-credentials.json'), JSON.stringify({ 'personal-assistant': route.capability }));
  const scope = { connection_id: 'recovery-bot', app_id: 'recovery-app' };
  const authorization: FeishuBotConnection = { ...scope, provider: 'feishu', purpose: 'bot', reference_scope: scope, phase: 'ready', user_authorized: false, delivery_bound: true, subscription_state: 'enabled' };
  const sdk = engine.blade.client('u').feishuBots;
  sdk.create = sdk.get = sdk.authorize = sdk.bind = async () => authorization;
  sdk.resolveNames = async () => ({ ok: true, outcome: 'success', reference_scope: scope, trace_id: 'fixture', data: { senders: {}, chats: {} } });
  sdk.getChatInfo = async () => ({ ok: true, outcome: 'success', reference_scope: scope, trace_id: 'fixture', data: { code: 0, data: { name: '原群' } } });
  const reads: string[] = [];
  const replies: string[] = [];
  sdk.getHistory = async (_id, input) => {
    reads.push(input.chat_id);
    return { ok: true, outcome: 'success', reference_scope: scope, trace_id: 'fixture', data: { code: 0, data: { items: [], has_more: false } } };
  };
  sdk.replyMessage = async (_id, input) => {
    replies.push(input.message_id);
    return { ok: true, outcome: 'success', reference_scope: scope, trace_id: 'fixture', data: { operation_id: input.idempotency_key, status: 'succeeded', message_id: 'recovered-bot-reply' } };
  };
  await engine.feishuBots.create('u', assistant.id, crypto.randomUUID());
  await engine.feishuBots.authorize('u', assistant.id, 'finish');
  const binding = engine.feishuBots.binding('u', assistant.id)!;
  await engine.feishuBots.receive(store.decrypt(binding.token_secret), { platform: 'feishu', recipient_type: 'bot', ...scope, reference_scope: scope,
    chat_id: 'original-group', chat_type: 'group', message_id: 'original-bot-message', sender_id: 'ou_sender', mentions_bot: true,
    raw: { message_id: 'original-bot-message', chat_id: 'original-group', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'bot-model-recovery-probe' }), create_time: String(Date.now()) } });
  await engine.feishuBots.tick();
  const botInput = store.get<BotInput>("SELECT * FROM feishu_bot_inputs WHERE message_id='original-bot-message'")!;
  assert.ok(botInput.command_id);
  const processAssistant = () => (engine as unknown as { process(c: typeof main): Promise<void> }).process(store.conversation(assistant.id)!);
  await failure(true);
  await processAssistant();
  await until(async () => { await processAssistant(); return store.ledger.run(botInput.command_id!)?.status === 'failed'; }, 'bot input fails at real upstream stream');
  const botSession = await engine.blade.connect(assistant.id);
  await failure(false);
  assert.equal(await botSession.selectModel(terminal.model), true);
  await until(async () => {
    await processAssistant();
    await engine.feishuBots.tick();
    return replies.includes('original-bot-message') && !!store.get("SELECT command_id FROM activity_runs WHERE conversation_id=? AND command_id!=? AND status='completed'", assistant.id, botInput.command_id!);
  }, 'bot recovery reads original source and actually delivers reply');
  assert.deepEqual(reads, ['original-group']);
  const botRecovery = store.get<{command_id:string}>('SELECT command_id FROM activity_runs WHERE conversation_id=? AND command_id!=?', assistant.id, botInput.command_id!)!;
  assert.notEqual(botRecovery.command_id, botInput.command_id);
  assert.equal(engine.feishuBots.input('u', assistant.id, botRecovery.command_id)?.id, botInput.id);
  assert.equal(store.ledger.run(botInput.command_id!)!.status, 'failed');
  await engine.feishuBots.tick();
  assert.equal(replies.length, 1);
  writeFileSync(join(directory, 'bot-model-recovery-evidence.json'), JSON.stringify({ input: botInput.id, original: store.ledger.run(botInput.command_id!), continuation: store.ledger.run(botRecovery.command_id), reads, replies, outputs: store.all('SELECT * FROM feishu_bot_outputs'), history: await facts(botSessionId) }, null, 2));
  console.log('REAL_BOT_MODEL_RECOVERY_PASSED', JSON.stringify({ reads, replies, continuation: store.ledger.run(botRecovery.command_id) }));
} finally { await engine.drain(); engine.close(); store.close(); }
