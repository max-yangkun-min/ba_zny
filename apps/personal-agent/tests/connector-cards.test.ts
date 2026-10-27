import { toolSource } from './support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BladeClient } from '@blade-hq/agent-client';
import { Store, type ConversationRow } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { conversationTools } from '../server/tools.js';
import { createRouter } from '../server/router.js';
import { testConfig, TEST_BA_URL } from './support.js';

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-connector-cards-'));
  const store = new Store(directory, { baUrl: TEST_BA_URL });
  for (const owner of ['alice', 'bob']) store.saveUser({ id: owner, name: owner, avatar: null }, 'private-ba-token');
  const engine = new Engine(store, testConfig({ dataDir: directory })); engine.wake = () => {};
  let status = 'disconnected'; let unavailable = false; let failure = false; let activationFailure = false;
  const activations: unknown[][] = [];
  const name = 'connector.personal.example';
  engine.blade.client = owner => ({
    connectors: { list: async () => ({ connectors: [{ name, display_name: '示例应用', available: !unavailable, source: 'personal', operations: 1, connection: { status }, credentials: 'not-for-tool' }] }) },
    json: async () => {
      if (failure) throw new Error('private-upstream-secret');
      return { name, config: { state: 'ready', schema: null, values: { password: 'not-for-card' }, write_only: ['/password'], revision: '1' }, connection: { status } };
    },
    sessions: { setSessionPluginActivation: async (...args: unknown[]) => { if (activationFailure) throw new Error('private-upstream-secret'); activations.push([owner, ...args]); } },
  }) as unknown as BladeClient;
  const caller = (owner?: string) => createRouter(engine).createCaller({ owner, engine });
  function source(worker = false) {
    const c = worker ? store.get<ConversationRow>('SELECT * FROM conversations WHERE task_id=?', engine.delegation.delegate('alice', { title: '测试任务', instruction: '原始任务' }).id)! : store.main('alice');
    store.run('UPDATE conversations SET ba_id=? WHERE id=?', `ba-${c.id}`, c.id);
    return store.conversation(c.id)!;
  }
  async function tool(c: ConversationRow, toolName: string, input: unknown, signal = new AbortController().signal) {
    return conversationTools(engine, c).find(t => t.name === toolName)!.handler(input as Record<string, unknown>, { sessionId: c.ba_id!, ...toolSource(store, c.id), signal });
  }
  async function publish(c: ConversationRow, requestId = 'request-001') {
    const result = await tool(c, 'request_connector_connection', { requestId, name });
    assert.ok(!result.isError, JSON.stringify(result));
    return (result.structuredContent as { messageId: string }).messageId;
  }
  return { store, engine, caller, source, publish, tool, name, activations, directory,
    status: (value: string) => { status = value; }, unavailable: () => { unavailable = true; }, failure: () => { failure = true; }, activationFailure: (v: boolean) => { activationFailure = v; },
    close: async () => { await engine.close(); store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('发现与卡片发布只含展示信息，重试幂等；快照、历史、重启和重置一致', async () => {
  const s = setup();
  try {
    const c = s.source();
    const discovered = await s.tool(c, 'list_connectors', {});
    assert.equal(JSON.stringify(discovered).includes('not-for-tool'), false);
    const first = await s.publish(c); assert.equal(await s.publish(c), first);
    assert.deepEqual(s.store.messages('alice')[0].connector, { name: s.name, label: '示例应用', completed: false });
    assert.deepEqual(s.store.snapshot('alice').messages, s.store.messages('alice'));
    assert.equal(s.store.messages('alice', s.store.message('alice', first).sequence + 1)[0].connector?.name, s.name);
    const reopened = new Store(s.directory, { baUrl: TEST_BA_URL });
    assert.deepEqual(reopened.messages('alice'), s.store.messages('alice')); reopened.close();
    assert.equal(s.store.messages('bob').length, 0);
    const conflict = await s.tool(c, 'request_connector_connection', { requestId: 'request-001', name: 'connector.personal.other' });
    assert.equal(conflict.isError, true);
    assert.equal(JSON.stringify(await s.caller('alice').connectorCard({ messageId: first })).includes('not-for-card'), false);
    await s.store.reset('alice');
    assert.equal(s.store.get('SELECT 1 FROM connector_cards'), undefined);
    await assert.rejects(s.caller('alice').completeConnectorCard({ messageId: first }), /不存在/);
  } finally { await s.close(); }
});

test('只有权威连接成功才启用并继续原任务一次，失败可重试', async () => {
  const s = setup();
  try {
    const c = s.source(true); const messageId = await s.publish(c);
    const goal = s.engine.goals.create('alice', { title: '核查行业信息' }, { actor: 'main', origin: 'user', conversationId: null }, '持续关注');
    const action = s.engine.goals.requestAction('alice', goal.id, '通过连接器核查事实');
    s.engine.goals.bindAction('alice', action.id, c.task_id!, c.id);
    const commandCount = () => s.store.get<{ n: number }>('SELECT count(*) n FROM commands WHERE conversation_id=?', c.id)!.n;
    const before = commandCount();
    await assert.rejects(s.caller().completeConnectorCard({ messageId }));
    await assert.rejects(s.caller('bob').completeConnectorCard({ messageId }), /不存在/);
    await assert.rejects(s.caller('bob').connectorCard({ messageId }), /不存在/);
    await assert.rejects(s.caller('alice').completeConnectorCard({ messageId }), /尚未确认/);
    assert.equal(s.activations.length, 0); assert.equal(commandCount(), before);
    s.status('connected'); s.activationFailure(true);
    await assert.rejects(s.caller('alice').completeConnectorCard({ messageId }), /启用尚未确认/);
    assert.equal(s.store.messages('alice')[0].connector?.completed, false);
    s.activationFailure(false);
    await Promise.all([s.caller('alice').completeConnectorCard({ messageId }), s.caller('alice').completeConnectorCard({ messageId })]);
    assert.equal(commandCount(), before + 1);
    assert.deepEqual(s.activations[0], ['alice', c.ba_id, s.name, true]);
    assert.equal(s.store.messages('alice')[0].connector?.completed, true);
    assert.equal(s.store.task('alice', c.task_id!)?.status, 'queued');
    assert.equal(s.engine.goals.taskActionId('alice', c.task_id!), action.id);
    assert.deepEqual(s.engine.goals.action('alice', action.id).attempts.map(attempt => attempt.generation), [1, 2]);
    await s.caller('alice').completeConnectorCard({ messageId }); assert.equal(commandCount(), before + 1);
    s.status('disconnected'); assert.equal((await s.caller('alice').connectorCard({ messageId })).status, 'disconnected');
  } finally { await s.close(); }
});

test('主助手成功后接收内部继续指令，停任务、取消、无效来源与失效连接器不发布或续跑', async () => {
  const s = setup();
  try {
    const main = s.source(); const messageId = await s.publish(main); s.status('connected');
    await s.caller('alice').completeConnectorCard({ messageId });
    assert.match(s.store.get<{ payload: string }>('SELECT payload FROM commands WHERE conversation_id=?', main.id)!.payload, /原来授权/);
    const c = s.source(true); const stopped = await s.publish(c, 'worker-request');
    s.engine.delegation.stop('alice', c.task_id!);
    await assert.rejects(s.caller('alice').completeConnectorCard({ messageId: stopped }), /已停止/);
    assert.equal((await s.tool(c, 'request_connector_connection', { requestId: 'after-stop', name: s.name })).isError, true);
    assert.equal((await s.tool(main, 'request_connector_connection', { requestId: 'cancel-request', name: s.name }, AbortSignal.abort())).isError, true);
    s.unavailable(); assert.equal((await s.tool(main, 'request_connector_connection', { requestId: 'unavailable-request', name: s.name })).isError, true);
    s.failure(); await assert.rejects(s.caller('alice').connectorCard({ messageId }), error => !String(error).includes('private-upstream-secret'));
    assert.equal(s.store.messages('alice').length, 2);
    const display = s.store.createConversation('alice', '展示', null, 'display');
    assert.equal(conversationTools(s.engine, display).some(t => t.name === 'request_connector_connection'), false);
  } finally { await s.close(); }
});

test('授权卡片与浏览器、历史确认和原生问卷共存，分页和重启保留各自投影', async () => {
  const s = setup();
  try {
    const c = s.source(); const connectorId = await s.publish(c);
    const browserId = s.store.insertMessage('alice', 'assistant', '', [], { source: c.id });
    s.store.run('INSERT INTO browser_cards(conversation_id,message_id,tab_id,title,host) VALUES(?,?,?,?,?)', c.id, browserId, 'tab-one', '测试页面', 'example.test');
    const confirmation = { title: '历史确认', options: [{ value: 'yes', label: '确认' }] };
    const confirmationId = s.store.insertMessage('alice', 'assistant', '保留历史确认', [], { source: c.id, confirmation });
    const question = { questions: [{ question: '继续哪个方案？', multiSelect: false, options: [{ label: '方案一', description: '继续方案一。' }] }] };
    const answer = { selections: { 0: [0] }, custom: {} };
    const questionId = s.store.insertMessage('alice', 'assistant', '', [], { source: c.id, askUserQuestion: { ...question, toolCallId: 'question-one', status: 'answered', answer } });
    const messages = s.store.messages('alice');
    assert.deepEqual(messages.map(message => message.id), [connectorId, browserId, confirmationId, questionId]);
    assert.deepEqual(messages[0].connector, { name: s.name, label: '示例应用', completed: false });
    assert.equal(messages[1].browser?.tabId, 'tab-one');
    assert.deepEqual(messages[2].confirmation, { ...confirmation, response: null });
    assert.deepEqual(messages[3].askUserQuestion, { ...question, toolCallId: 'question-one', status: 'answered', answer });
    assert.ok(messages.slice(1).every(message => !message.connector));
    assert.equal(messages[0].askUserQuestion, undefined);
    assert.deepEqual(s.store.snapshot('alice').messages, messages);
    assert.deepEqual(s.store.messages('alice', messages[3].sequence, 2), messages.slice(1, 3));
    const reopened = new Store(s.directory, { baUrl: TEST_BA_URL });
    assert.deepEqual(reopened.messages('alice'), messages); reopened.close();
    await s.store.reset('alice');
    for (const table of ['connector_cards', 'browser_cards', 'confirmation_cards', 'ask_user_questions']) assert.equal(s.store.get(`SELECT 1 FROM ${table}`), undefined);
  } finally { await s.close(); }
});
